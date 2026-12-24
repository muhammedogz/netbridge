"""The connection to the collector: one POST to /ingest that stays open, with a
line of JSON for each message. The answer to it is the list of mock rules, and
again that list whenever it changes.

- Messages go out as they come, so what a process did right before it crashed
  is known. When the process ends, so does the connection: that tells the
  collector that calls which are still open won't finish.
- The app waits for the collector twice at most, and not for long: with the
  first call, as there may be a mock rule for it, and when it ends. If the
  collector is slow to answer, or to take in what there is, a thread writes the
  rest. There is one only for that long: a process with threads can't fork
  without a warning.
- It is made with what Python has at the start, before gevent and the like put
  something of their own in its place.
"""
import _socket
import json
import os
import sys
import time
from _thread import allocate_lock, start_new_thread
from binascii import b2a_base64
from collections import deque

from . import quiet

PORT = int(os.environ.get('NETBRIDGE_PORT') or 0)
TOKEN = os.environ.get('NETBRIDGE_TOKEN') or ''

_HEAD = '\r\n'.join([
    'POST /ingest HTTP/1.1',
    'host: 127.0.0.1:%d' % PORT,
    'content-type: application/x-ndjson',
    'x-netbridge-token: ' + TOKEN,
    # This request lasts as long as the process does.
    'x-netbridge-live: 1',
    'x-netbridge-agent: python',
    'transfer-encoding: chunked',
    # Once it has taken in the last of it, the collector is to close the connection: close() waits for that.
    'connection: close',
    '\r\n',
]).encode('latin-1')

_ITS_URLS = tuple('http://%s:%d/' % (host, PORT) for host in ('127.0.0.1', 'localhost'))

#: Seconds that connecting may take, and that a message waits for the first answer before a thread does.
_PATIENCE = 0.3
#: Seconds that a call waits for the first list of rules, and the end of the process for all to be told.
_LONG_PATIENCE = 2.0
#: Seconds until the next try, once the collector is gone. Twice as many after each that failed.
_RETRY = 1.0
_MAX_RETRY = 60.0
#: Bytes that may wait for a slow collector. Past it messages go without their
#: bodies, past twice that not at all: a tool for debugging must never be the
#: reason why the app runs out of memory.
_MAX_UNSENT = 32 * 1024 * 1024

# The app may have set SIGPIPE back to what it does by default. Writing to a
# collector that is gone would then end the process.
_MACOS = sys.platform == 'darwin'
_NO_SIGPIPE = 0 if _MACOS else getattr(_socket, 'MSG_NOSIGNAL', 0)
_SO_NOSIGPIPE = 0x1022  # what macOS has for that

#: What a socket raises if the collector has nothing to say yet, or can't take any more.
_NOT_YET = (BlockingIOError, InterruptedError, _socket.timeout)

# As defaults of functions and not as globals: freezegun looks for the clock in
# all modules, and replaces it.
_encode = json.JSONEncoder(separators=(',', ':')).encode


def is_own(url):
    """Whether that is netbridge itself. An app may read the list of its calls, or change the mock rules."""
    return url.startswith(_ITS_URLS)


def _file_of(socket, fstat=os.fstat):
    """What the system knows a socket by, whatever its number is. Windows can't tell."""
    if os.name == 'nt':
        return None
    try:
        stat = fstat(socket.fileno())
        return stat.st_dev, stat.st_ino
    except OSError:
        return None


class Clock(object):
    """Milliseconds since 1970. The time never jumps, as that of the system does whenever it is set."""

    def __init__(self, today=time.time, ticks=time.monotonic):
        self.start = today() - ticks()

    def now(self, ticks=time.monotonic):
        return (self.start + ticks()) * 1000


class _Link(object):
    def __init__(self):
        self.lock = allocate_lock()
        self.socket = None
        #: What the system knows it by.
        self.file = None
        #: Whether the first list of rules has come. Only the collector sends one, and nobody else is told anything.
        self.is_known = False
        #: The app doesn't wait for the collector any longer than until then.
        self.wait_until = 0.0
        self.retry = _RETRY
        self.retry_at = 0.0
        #: Messages from any thread, and the bytes that go out next.
        self.queue = deque()
        self.unsent = bytearray()
        self.waiting = 0
        self.received = b''
        self.rules = []
        #: The .proto files that the collector has got over this connection.
        self.files = set()
        self.over = False

    def send(self, message):
        """Returns False if that is one too many."""
        if self.waiting > _MAX_UNSENT:
            if self.waiting > 2 * _MAX_UNSENT:
                return False
            message['size'] = max(message.get('size', 0), len(message.pop('body', '')) * 3 // 4)
        line = _encode(message).encode('ascii')
        frame = b'%x\r\n%b\n\r\n' % (len(line) + 1, line)
        self.waiting += len(frame)
        self.queue.append(frame)
        self.flush()
        return True

    def flush(self):
        # Whoever has the lock also takes what others put into the queue. So no
        # thread waits here, and a signal handler can make calls at any point.
        while self.queue and self.lock.acquire(False):
            passed_on = False
            try:
                passed_on = self.write()
            finally:
                if not passed_on:
                    self.lock.release()
            if passed_on:
                return

    def write(self):
        """Write what the system takes. True if a thread has the rest, and the lock with it."""
        if not self.is_connected() and not self.connect():
            self.discard()
            return False
        try:
            self.take()  # flush() goes on until the queue is empty, also if nothing can be written
            self.meet(min(_PATIENCE, self.patience()))
            while self.take():
                self.wrote(self.socket.send(self.unsent, _NO_SIGPIPE))
        except _NOT_YET:
            try:
                start_new_thread(quiet(self.write_rest), ())
                return True
            except RuntimeError:
                pass  # Python is about to end: see close()
        except OSError:
            self.disconnect()
        return False

    def write_rest(self):
        try:
            # However long that takes. What comes up in the meantime is in the queue.
            self.meet(None)
            self.write_all(None)
        except OSError:
            self.disconnect()
        except Exception:  # Python is ending, and takes its modules apart
            pass
        finally:
            self.lock.release()
        self.flush()

    def write_all(self, patience):
        self.socket.settimeout(patience)
        try:
            while self.take():
                self.wrote(self.socket.send(self.unsent[:65536], _NO_SIGPIPE))
        finally:
            self.socket.settimeout(0)  # or the next one that looks for new rules waits forever

    def take(self):
        while self.queue:
            self.unsent += self.queue.popleft()
        if not self.unsent:
            self.waiting = 0  # threads that count at the same time may have got it wrong
        return bool(self.unsent)

    def wrote(self, count):
        del self.unsent[:count]
        self.waiting = max(0, self.waiting - count)

    def discard(self):
        self.queue.clear()
        self.unsent = bytearray()
        self.waiting = 0

    def is_connected(self):
        # Programs that go on in the background may close all files. What the app
        # opens next gets the number of ours: that one is not to be written to, nor closed.
        if self.socket and self.file != _file_of(self.socket):
            self.socket.detach()
            self.socket = None
            self.is_known = False
        return self.socket is not None

    def connect(self, clock=time.monotonic):
        if self.over or not PORT or clock() < self.retry_at:
            return False
        link = _socket.socket(_socket.AF_INET, _socket.SOCK_STREAM)
        try:
            link.settimeout(_PATIENCE)
            link.connect(('127.0.0.1', PORT))
            link.setsockopt(_socket.IPPROTO_TCP, _socket.TCP_NODELAY, 1)
            if _MACOS:
                link.setsockopt(_socket.SOL_SOCKET, _SO_NOSIGPIPE, 1)
            link.sendall(_HEAD)
            link.settimeout(0)
        except OSError:
            link.close()
            self.disconnect()
            return False
        self.received = b''
        self.files = set()
        self.wait_until = clock() + _LONG_PATIENCE
        self.file = _file_of(link)
        self.socket = link
        return True

    def disconnect(self, clock=time.monotonic):
        if self.is_connected():
            self.socket.close()
        self.socket = None
        self.rules = []  # nobody is there who could answer for them
        if self.is_known:
            self.retry = _RETRY
        self.retry_at = clock() + self.retry
        self.retry = min(2 * self.retry, _MAX_RETRY)
        self.is_known = False
        self.discard()

    def patience(self, clock=time.monotonic):
        """Seconds that the app may still wait for the collector."""
        return max(0, self.wait_until - clock())

    def meet(self, patience):
        """Wait for the first list of rules, if it hasn't come yet."""
        if self.is_known:
            return
        self.socket.settimeout(patience)
        try:
            while not self.read():
                pass
        finally:
            self.socket.settimeout(0)
        self.is_known = True
        _announce()

    def read(self):
        """Take in what the collector sent. True if it was the list of rules."""
        data = self.socket.recv(65536)
        if not data:
            raise OSError('the collector is gone')
        lines = (self.received + data).split(b'\n')
        self.received = lines.pop()
        found = False
        for line in lines:
            if line.startswith(b'['):
                self.rules = json.loads(line)
                found = True
            elif line.startswith(b'HTTP/') and b' 200 ' not in line:
                raise OSError('that is not the collector')
        return found

    def current_rules(self):
        """The mock rules as they are now."""
        # The first list is waited for, by all threads that make a call.
        if self.lock.acquire(True, 0 if self.is_known else self.patience() if self.socket else _LONG_PATIENCE):
            try:
                if self.is_connected() or self.connect():
                    self.meet(self.patience())
                    while True:
                        self.read()
            except _NOT_YET:
                pass
            except OSError:
                self.disconnect()
            finally:
                self.lock.release()
            self.flush()
        return self.rules

    def close(self, clock=time.monotonic):
        """The process ends. Write what is left, and close without cutting anything off."""
        self.wait_until = clock() + _LONG_PATIENCE
        if not self.lock.acquire(True, _LONG_PATIENCE):
            return
        self.over = True
        try:
            if self.is_connected():
                self.meet(self.patience())
                self.write_all(self.patience())
                self.socket.settimeout(self.patience())
                self.socket.sendall(b'0\r\n\r\n', _NO_SIGPIPE)
                while self.socket.recv(65536):
                    pass
        except OSError:
            pass
        finally:
            self.disconnect()
            self.lock.release()


_link = _Link()


def _start_over():
    """In a process that was forked: the connection is the one of its parent."""
    inherited = _link.socket if _link.is_connected() else None
    _link.__init__()
    if inherited:
        inherited.close()


@quiet
def _announce():
    # For a person at a terminal only: a program that runs this one may read what it prints.
    if os.environ.get('NETBRIDGE_QUIET') != '1' and os.isatty(2):
        arrow = '->' if os.name == 'nt' else '\u2192'
        os.write(2, ('[netbridge] capturing HTTP in pid %d %s http://localhost:%d\n' % (os.getpid(), arrow, PORT)).encode('utf-8'))


def send_files(file):
    """Tell the collector what the types in a .proto file look like, and in those that it imports, unless it knows."""
    if file.name in _link.files:
        return
    files = {}
    todo = [file]
    while todo:
        file = todo.pop()
        if file.name not in files and file.name not in _link.files:
            files[file.name] = b2a_base64(file.serialized_pb, newline=False).decode('ascii')
            todo.extend(file.dependencies)
    if _link.send({'kind': 'types', 'files': list(files.values())}):
        _link.files.update(files)


#: Tell the collector something.
send = quiet(_link.send)
#: The mock rules as they are now.
rules = quiet(_link.current_rules, [])
#: The process ends.
close = _link.close

if hasattr(os, 'register_at_fork'):
    os.register_at_fork(after_in_child=_start_over)
