"""One call, as it is told to the collector."""
import itertools
import os
import sys
from binascii import b2a_base64

from . import START, link, quiet
from .context import current, origin
from .mocks import action_of

#: Bytes of each body that are passed on. Of the rest only their number is.
LIMIT = int(os.environ.get('NETBRIDGE_BODY_LIMIT') or 256 * 1024)
#: Milliseconds between two messages that have nothing but that number.
_COUNT_EVERY = 100

_RANDOM = os.urandom(4).hex()
_counter = itertools.count(1)


def new_id():
    # A forked process has the rest from its parent, and an interpreter within this process has the pid.
    return '%d-%s-%d' % (os.getpid(), _RANDOM, next(_counter))


def base64(data):
    return b2a_base64(data, newline=False).decode('ascii')


def text(value):
    return value.decode('latin-1') if isinstance(value, (bytes, bytearray)) else str(value)


def pairs(headers):
    """Headers as a list of names and values, from a list of pairs or a mapping."""
    items = headers.items() if hasattr(headers, 'items') else headers
    return [(text(name), text(value)) for name, value in items]


class Call(object):
    """Every method sends a message. After the last one they do nothing. Only
    the first, which is when the object is made, may raise an error.
    """

    def __init__(self, method, url, headers=(), rule=None, stack=None, source=None, **more):
        self.id = new_id()
        self.clock = link.Clock()
        self.over = False
        #: What the app was already dealing with is not why this call fails.
        self.earlier = id(sys.exc_info()[1])
        #: For each side, the bytes that may still be passed on, and those that are only counted but not told yet.
        self.room = {'request': LIMIT, 'body': LIMIT}
        self.counted = {'request': 0, 'body': 0}
        self.told_at = 0.0
        message = {
            'pid': os.getpid(),
            'method': text(method),
            'url': text(url),
            'headers': pairs(headers),
            'stack': stack if stack is not None else app_lines(),
        }
        if source:
            message['source'] = source
        if source != 'inbound' and current():
            message['parentId'] = current().id
        if rule:
            message['mocked'] = rule['id']
            message['mockAction'] = action_of(rule)
        message.update(more)
        self.tell('start', message)

    def tell(self, phase, message):
        if self.over:
            return
        message['id'] = self.id
        message['phase'] = phase
        message['ts'] = self.told_at = self.clock.now()
        link.send(message)

    @quiet
    def request_headers(self, headers):
        """The headers as they go out."""
        self.tell('request', {'headers': pairs(headers)})

    @quiet
    def request_url(self, url):
        """The url turned out to be another one."""
        self.tell('request', {'url': url})

    @quiet
    def request_body(self, data):
        self.piece('request', data)

    @quiet
    def response(self, status, reason, headers, decoded=False, http2=False):
        """`decoded`: the body comes without its content-encoding."""
        message = {'status': status, 'statusText': text(reason or ''), 'headers': pairs(headers)}
        if decoded:
            message['decoded'] = True
        if http2:
            message['http2'] = True
        self.tell('response', message)

    @quiet
    def response_body(self, data):
        self.piece('body', data)

    def piece(self, phase, data, **more):
        """`more`: what else there is to say of it. Then it counts even if it is empty."""
        size = len(data)
        if self.over or not (size or more):
            return
        part = bytes(data[:self.room[phase]])
        self.room[phase] -= len(part)
        size += self.counted[phase]
        if size and not part and self.clock.now() - self.told_at < _COUNT_EVERY:
            self.counted[phase] = size
            return
        self.counted[phase] = 0
        message = more
        if part or not size:
            message['body'] = base64(part)
        if size > len(part):
            message['size'] = size
        self.tell(phase, message)

    @quiet
    def end(self, cancelled=False):
        """`cancelled`: the app didn't want the rest of the body."""
        self.finish('end', {'cancelled': True} if cancelled else {})

    @quiet
    def fail(self, error):
        self.finish('error', {'error': error if isinstance(error, str) else describe(error, self.earlier)})

    def finish(self, phase, message):
        if self.counted['request']:
            self.tell('request', {'size': self.counted['request']})
        if self.counted['body']:
            message['size'] = self.counted['body']
        self.tell(phase, message)
        self.over = True


def describe(error, earlier=None):
    """An exception the way Python prints it. Clients wrap the one that tells the reason in others."""
    reason = error
    for _ in range(10):
        inner = [error.__cause__, error.__context__] + [arg for arg in error.args if isinstance(arg, BaseException)]
        error = next((e for e in inner if isinstance(e, OSError) and id(e) != earlier), None)
        if error is None:
            break
        reason = error if str(error) else reason
    name = type(reason).__name__
    message = str(reason)
    return '%s: %s' % (name, message) if message else name


# ---------------------------------------------------------------------------
# The lines of code a call is made from
# ---------------------------------------------------------------------------

#: Levels of the stack to look at, and lines of the app to keep.
_MAX_FRAMES = 100
_MAX_LINES = 5

_OURS = os.path.dirname(os.path.abspath(__file__)) + os.sep
_STDLIB = os.path.dirname(os.path.abspath(os.__file__)) + os.sep
_PACKAGES = (os.sep + 'site-packages' + os.sep, os.sep + 'dist-packages' + os.sep)
#: Where the programs of packages are: `uvicorn`, `flask`, …
_SCRIPTS = tuple(os.path.join(prefix, folder) + os.sep for prefix in {sys.prefix, sys.exec_prefix, sys.base_prefix} for folder in ('bin', 'Scripts'))
#: Packages that send what others ask them to.
_CLIENTS = frozenset((
    'requests', 'urllib3', 'httpx', 'httpx2', 'httpcore', 'httpcore2', 'aiohttp', 'botocore', 'boto3', 's3transfer',
    'grpc', 'anyio', 'sniffio', 'trio', 'h11', 'h2', 'requests_toolbelt', 'tenacity', 'backoff', 'urllib3_future', 'niquests',
))
_IMPORT = '<frozen importlib'
#: Coroutines are run by an event loop: what is below them on the stack didn't call them.
_COROUTINE = 0x80 | 0x100 | 0x200
_GENERATOR = 0x20

_APP, _PACKAGE, _OTHER = 1, 2, 3
_kinds = {}


def _path_of(file):
    """Python names some files as it was given them."""
    return os.path.normpath(os.path.join(START, file))


def _kind_of(file):
    kind = _kinds.get(file)
    if kind is None:
        path = _path_of(file)
        if file.startswith('<') or path.startswith(_OURS):
            kind = _OTHER
        elif any(folder in path for folder in _PACKAGES):
            after = max((path.rfind(folder) + len(folder) for folder in _PACKAGES if folder in path))
            kind = _OTHER if path[after:].split(os.sep)[0].split('.')[0] in _CLIENTS else _PACKAGE
        elif path.startswith(_STDLIB) or path.startswith(_SCRIPTS):
            kind = _OTHER
        else:
            kind = _APP
        _kinds[file] = kind
    return kind


def is_of_app(code):
    return _kind_of(code.co_filename) == _APP


def _line(frame):
    code = frame.f_code
    line = {'file': _path_of(code.co_filename), 'line': frame.f_lineno}
    # `create_app.<locals>.index`, `Users.find`; and `<module>`, `<lambda>`
    name = getattr(code, 'co_qualname', code.co_name).rpartition('<locals>.')[2]
    if '<' not in name:
        line['name'] = name
    return line


def app_lines(guests=True):
    """The app's lines on the way to a call, the innermost first. Without any, that of a package."""
    own = []
    guest = None
    in_task = False
    frame = sys._getframe(1)
    for _ in range(_MAX_FRAMES):
        if frame is None or len(own) == _MAX_LINES:
            break
        code = frame.f_code
        if code.co_flags & _COROUTINE:
            in_task = True
        elif in_task and not code.co_flags & _GENERATOR:
            break
        kind = _kind_of(code.co_filename)
        if kind == _APP:
            line = _line(frame)
            # Up to Python 3.11 `[get(url) for url in urls]` is a function within one, both at that line.
            if own and dict(line, name=None) == dict(own[-1], name=None):
                own.pop()
            own.append(line)
        elif kind == _PACKAGE:
            guest = guest or _line(frame)
        elif own and code.co_filename.startswith(_IMPORT):
            break  # below is who imported the module, not who made the call
        frame = frame.f_back
    return own or origin() or ([guest] if guest and guests else [])
