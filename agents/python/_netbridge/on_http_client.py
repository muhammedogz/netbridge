"""http.client, and all that is built on it: urllib, requests, urllib3, boto3, …

What goes over the connection is looked at right there. Clients differ in how
they read a response, and some leave out a part of http.client to do so. The
bytes that come from the connection are the same for all of them.
"""
import errno
import io
import socket
import sys
import time
from functools import partial, wraps

from . import link, quiet, trouble
from .exchange import NAME, OVER, REQUEST, RESPONSE, Exchange
from .mocks import action_of, delay_of, refused

#: The server closed the connection while the request was sent. It may have answered before that.
_CUT_OFF = frozenset(getattr(errno, name, None) for name in ('EPIPE', 'ECONNRESET', 'EPROTOTYPE', 'ESHUTDOWN'))


def url_of(connection, target):
    """The url that a request on this connection is for."""
    if '://' in target.partition('?')[0]:
        return target  # it goes to a proxy, which is told the whole url
    host, port = connection.host, connection.port
    if connection._tunnel_host:
        host, port = connection._tunnel_host, connection._tunnel_port
    if ':' in host and not host.startswith('['):
        host = '[%s]' % host
    default = connection.default_port
    port = '' if port in (None, default) else ':%s' % port
    return '%s://%s%s%s' % ('https' if default == 443 else 'http', host, port, target)


#: PyPy and others give back a view of a buffer when they get to it. Until then nobody can resize that buffer.
_KEEPS_VIEWS = sys.implementation.name != 'cpython'


def _bytes_in(data):
    """What is about to be sent, if that is bytes of some kind. They are only copied if they have to be."""
    if isinstance(data, bytes):
        return data
    try:
        if not _KEEPS_VIEWS:
            return memoryview(data).cast('B')
        with memoryview(data) as view, view.cast('B') as flat:
            return bytes(flat)
    except (TypeError, ValueError):
        return None


class _Watched(object):
    """A file that is sent as it is. Shows what is read from it."""

    def __init__(self, file, seen):
        self.file = file
        self.seen = seen

    def __getattr__(self, name):
        return getattr(self.file, name)

    def read(self, *args):
        data = self.file.read(*args)
        self.seen(data)
        return data


def _watched(parts, seen):
    for part in parts:
        seen(part)
        yield part


class _HttpClientExchange(Exchange):
    def __init__(self, method, url, target):
        super().__init__(method, url)
        self.target = target
        #: Set while the connection sends: it may have to open a tunnel through a proxy first.
        self.sending = False
        #: What went wrong with the request, as long as there may be an answer to it.
        self.error = None

    def __del__(self):
        # The app dropped the connection without closing it.
        try:
            self.dropped()
        except Exception:
            pass  # Python is ending, and takes its modules apart

    def outgoing(self, data):
        """Look at what is about to be sent. Returns what to send."""
        known = _bytes_in(data)
        if known is not None:
            return self.sent(known) or data
        if isinstance(data, io.TextIOBase):
            return data  # http.client asks for this very type, to encode it
        if hasattr(data, 'read'):
            return _Watched(data, self.watched)
        if hasattr(data, '__iter__') and not isinstance(data, str):
            return _watched(data, self.watched)
        return data

    def watched(self, part):
        part = _bytes_in(part)
        if part is not None:
            self.sent(part)

    def divert(self, connection):
        """Have the connection go to the collector, or fail, in place of reaching the backend."""
        if connection.sock is not None:
            connection.sock.close()
            connection.sock = None
        if action_of(self.rule) == 'fail':
            time.sleep(delay_of(self.rule))
            raise refused(self.rule)
        connection.sock = socket.create_connection(('127.0.0.1', link.PORT), connection.timeout)

    @quiet
    def connected(self, sock):
        """The connection is up. Only now can one tell that it goes through a file, like Docker's."""
        if self.call and getattr(sock.family, 'name', '') == 'AF_UNIX':
            self.call.request_url('http://unix:%s:%s' % (sock.getpeername(), self.target))

    def recorded(self, response_class, sock, *args, **kwargs):
        """The response, which reads from the connection through a recorder."""
        response = response_class(sock, *args, **kwargs)
        self.response_head = b''
        try:
            response.fp = io.BufferedReader(_Recorder(response.fp.detach(), self))
        except Exception:
            pass  # no connection behind it, but something a test has put there
        return response

    @quiet
    def answered_with(self, response):
        self.answered(response.status, response.reason, response.headers, response.length, response.chunked)

    def hold_back(self, timeout):
        """A rule wants the answer to come later than it did."""
        delay = delay_of(self.rule)
        time.sleep(delay if timeout is None else min(delay, timeout))
        if timeout is not None and delay > timeout:
            raise socket.timeout('timed out')

    @quiet
    def dropped(self):
        if self.at == REQUEST and not self.sending:
            self.failed(self.error or 'closed before a response came')
        else:
            super().dropped()


class _Recorder(io.RawIOBase):
    """What a response reads from. It shows what comes from the connection."""

    def __init__(self, raw, exchange):
        self._raw = raw
        self._exchange = exchange

    def __getattr__(self, name):
        return getattr(self._raw, name)

    def readable(self):
        return True

    def fileno(self):
        return self._raw.fileno()

    def readinto(self, buffer):
        exchange = self._exchange
        if exchange.at == OVER:
            return self._raw.readinto(buffer)
        try:
            count = self._raw.readinto(buffer)
        except BaseException as error:
            # One that says there is nothing yet, on a connection that doesn't wait, is none.
            if not type(error).__name__.startswith('SSLWant'):
                exchange.failed(error)
            raise
        if count:
            with memoryview(buffer) as view, view[:count] as part:
                data = bytes(part)
            exchange.received(data)
        elif count == 0:
            exchange.cut_off()
        return count

    def close(self):
        if not self.closed:
            try:
                super().close()
            finally:
                self._raw.close()
                self._exchange.dropped()


def exchange_of(connection):
    return connection.__dict__.get(NAME)


def prepare(connection, method, target):
    """The exchange for a request that is about to be made. None for one that is not to be told, or if that goes wrong."""
    exchange = None
    try:
        url = url_of(connection, target)
        if not link.is_own(url):
            exchange = _HttpClientExchange(method, url, target)
    except Exception:
        trouble()
    connection.__dict__[NAME] = exchange
    return exchange


def patch(http_client):
    connection_class = http_client.HTTPConnection
    putrequest = connection_class.putrequest
    send = connection_class.send
    getresponse = connection_class.getresponse
    close = connection_class.close

    @wraps(putrequest)
    def patched_putrequest(self, method, url, *args, **kwargs):
        __tracebackhide__ = __traceback_hide__ = True
        exchange = exchange_of(self)
        # on_urllib3 prepares one before the connection is up.
        if exchange is None or exchange.at != REQUEST or exchange.request_head != b'':
            exchange = prepare(self, method, url)
        try:
            return putrequest(self, method, url, *args, **kwargs)
        except BaseException as error:
            if exchange:
                exchange.failed(error)
            raise

    @wraps(send)
    def patched_send(self, data):
        __tracebackhide__ = __traceback_hide__ = True
        exchange = exchange_of(self)
        if exchange is None or exchange.at != REQUEST or exchange.sending:
            return send(self, data)
        first = exchange.request_head == b''
        connects = self.sock is None
        exchange.sending = True
        try:
            data = exchange.outgoing(data)
            if exchange.diverted and first:
                exchange.divert(self)
            send(self, data)
            if connects:
                exchange.connected(self.sock)
        except BaseException as error:
            if getattr(error, 'errno', None) in _CUT_OFF:
                exchange.error = error
            else:
                exchange.failed(error)
            raise
        finally:
            exchange.sending = False

    @wraps(getresponse)
    def patched_getresponse(self):
        __tracebackhide__ = __traceback_hide__ = True
        exchange = exchange_of(self)
        if exchange is None or exchange.at != REQUEST:
            return getresponse(self)
        exchange.at = RESPONSE
        timeout = self.sock.gettimeout() if self.sock else None
        own = self.__dict__.get('response_class')
        self.response_class = partial(exchange.recorded, self.response_class)
        try:
            response = getresponse(self)
            if exchange.rule and not exchange.diverted:
                exchange.hold_back(timeout)
        except BaseException as error:
            exchange.failed(error)
            raise
        finally:
            if own is None:
                del self.response_class
            else:
                self.response_class = own
        exchange.answered_with(response)
        return response

    @wraps(close)
    def patched_close(self):
        __tracebackhide__ = __traceback_hide__ = True
        exchange = exchange_of(self)
        if exchange and exchange.at == REQUEST:
            exchange.dropped()
        return close(self)

    connection_class.putrequest = patched_putrequest
    connection_class.send = patched_send
    connection_class.getresponse = patched_getresponse
    connection_class.close = patched_close
