"""Has the functions of the agent fail, one after the other, and compares what
the app sees in the cases of cases.py with what it sees otherwise.

    python faults.py [part] [of parts]
"""
import _socket
import _thread
import faulthandler
import importlib
import os
import sys
import time
import types

import _netbridge
import cases
from _netbridge import link

# If something hangs, say where. The test waits for longer than that.
faulthandler.dump_traceback_later(90, exit=True)

MODULES = (
    'calls', 'context', 'exchange', 'link', 'mocks', 'wire', 'inbound', 'on_http_client', 'on_urllib3', 'on_httpcore',
    'on_aiohttp', 'on_servers', 'on_tasks', 'on_processes', 'on_grpc', 'on_grpc_aio',
)

#: The app's own way leads through these. They pass on what they are given, and leave all else to others.
IN_THE_WAY = {
    'context': ('during.',),
    'inbound': ('_Body.', '_body_of', 'call_wsgi', 'wsgi_app', 'call_asgi', 'asgi_app', 'call_handler'),
    'on_http_client': ('_Watched.', '_watched', '_Recorder.', '_bytes_in', 'exchange_of', 'prepare', '_HttpClientExchange.'),
    'on_urllib3': ('_stand_in',),
    'on_httpcore': ('_Sent', '_Received', '_begin'),
    'on_aiohttp': ('_exchange_of',),
    'on_tasks': ('_carried',),
    'on_grpc': ('Writer.', '_Reader.__call__', '_Callback.__call__', '_Callback.__getattr__', 'Responses.'),
    'on_grpc_aio': ('_Reader.__call__',),
}


class Fault(Exception):
    pass


class Busy(_socket.socket):
    """A connection that takes nothing at once, so that a thread has to write everything. On Windows that happens by itself."""

    def send(self, data, flags=0):
        if self.gettimeout() == 0:
            raise BlockingIOError
        return super().send(data, flags)


SOCKETS = {False: _socket, True: types.SimpleNamespace(**dict(vars(_socket), socket=Busy))}


def functions():
    """Every function there is: its name, and a way to put another one in its place."""
    for name in MODULES:
        module = importlib.import_module('_netbridge.' + name)
        for key, value in sorted(vars(module).items()):
            if isinstance(value, types.FunctionType) and value.__module__ in (module.__name__, '_netbridge') and value.__name__ != 'quiet':
                yield name, key, value, None
            elif isinstance(value, type) and value.__module__ == module.__name__:
                for method, function in sorted(vars(value).items()):
                    if isinstance(function, types.FunctionType):
                        yield name, '%s.%s' % (key, method), function, value


def replace(function, by, owner):
    cells = dict(zip(function.__code__.co_freevars, function.__closure__ or ()))
    if 'otherwise' in cells:
        cells['function'].cell_contents = by  # what quiet() guards
    elif owner:
        setattr(owner, function.__name__, by)
    else:
        for name, module in list(sys.modules.items()):
            for key, value in list(vars(module).items()) if name.startswith('_netbridge') else ():
                if value is function:
                    setattr(module, key, by)


def guarded(function):
    cells = dict(zip(function.__code__.co_freevars, function.__closure__ or ()))
    return cells['function'].cell_contents if 'otherwise' in cells else function


def native_threads():
    """The names of all threads, also of those that aren't Python's, such as gRPC's."""
    names = []
    for thread in os.listdir('/proc/self/task') if os.path.isdir('/proc/self/task') else ():
        try:
            with open('/proc/self/task/%s/comm' % thread) as file:
                names.append(file.read().strip())
        except OSError:
            pass  # it has ended
    return names


def more_on(case, begun):
    """For whoever has to find out why: how soon it went wrong, and whether it always does."""
    took = (time.monotonic() - begun) * 1000
    native = native_threads()
    right = sum(cases.seen_in(case) == expected[case] for _ in range(5))
    return 'after %d ms with %d threads and %s, then right %d times out of 5' % (took, _thread._count(), native, right)


hits = 0


def fail(*_, **__):
    global hits
    hits += 1
    raise Fault


def concerned(module):
    """The cases that a module can do harm to."""
    if module.startswith('on_grpc'):
        return [name for name in CASES if name.startswith('grpc')]
    return [name for name in CASES if not module.startswith('on_') or not name.startswith('grpc')]


#: Two of them take seconds, which is too long for a hundred times. The other is slow on Windows
#: only, which tries a port that nobody listens on for that long.
CASES = [name for name in cases.CASES if name != 'grpc_too_late' and (sys.platform != 'win32' or not name.endswith('refused'))]

part, parts = (int(arg) for arg in sys.argv[1:3]) if len(sys.argv) > 2 else (0, 1)
_netbridge.trouble = lambda: None
expected = {name: cases.seen_in(name) for name in CASES}
tried = idle = 0
jobs = [(*one, is_busy) for one in functions() for is_busy in ((False, True) if one[0] == 'link' else (False,))]
for module, name, function, owner, is_busy in jobs[part::parts]:
    if name.startswith(IN_THE_WAY.get(module, ())) or function.__name__ == 'trouble':
        continue
    if module == 'link':
        link._link.lock.acquire(True, 1)  # by now a thread may be writing
        link._socket = SOCKETS[is_busy]
        link._start_over()
    original, hits = guarded(function), 0
    replace(function, fail, owner)
    if original is function and not owner:
        restore = lambda: replace(fail, function, None)
    else:
        restore = lambda: replace(function, original, owner)
    seen, more = {}, {}
    try:
        for case in concerned(module):
            begun = time.monotonic()
            seen[case] = cases.seen_in(case)
            if seen[case] != expected[case]:
                more[case] = more_on(case, begun)
    finally:
        restore()
    tried += 1
    idle += not hits
    seen['urlopen'] = cases.seen_in('urlopen')  # once more, with nothing broken
    for case in seen:
        if seen[case] != expected[case]:
            print('%s.%s fails: %s is %s, not %s (%s)' % (module, name, case, seen[case][:200], expected[case][:200], more.get(case, 'with nothing broken')))
again = {name: cases.seen_in(name) for name in CASES}
print('tried %d functions, %d of them are not called in the cases%s' % (tried, idle, '' if again == expected else ', and left something broken'))
