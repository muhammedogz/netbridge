"""Requests that the app's own server receives. The app is called in the
context of the request, so that the collector can tell which calls it made for it.

There are two kinds of apps in Python, WSGI and ASGI. Both are called with one
request at a time. That may be seen by the server, and then once more by the
framework: the first one counts.
"""
import os
from urllib.parse import quote

from . import link, quiet
from .calls import Call
from .context import current, during

_told = set()


def _tell_port(port):
    """The collector wants to know which ports the app listens on."""
    if port and (os.getpid(), port) not in _told:
        _told.add((os.getpid(), port))
        link.send({'kind': 'listen', 'pid': os.getpid(), 'port': int(port)})


def is_handled():
    """Whether a request is already being looked after."""
    request = current()
    return request is not None and not request.over


def begin(method, url, headers, port, http2=False):
    _tell_port(port)
    return Call(method, url, headers, stack=(), source='inbound', http2=http2)


# ---------------------------------------------------------------------------
# WSGI
# ---------------------------------------------------------------------------


@quiet
def _begin_wsgi(environ):
    if is_handled():
        return None
    get = environ.get
    port = get('SERVER_PORT')
    # Some servers have the url as it came. The path is without its escapes, one character for each byte.
    path = get('RAW_URI') or get('REQUEST_URI')
    if not path:
        path = quote((get('SCRIPT_NAME', '') + get('PATH_INFO', '')).encode('latin-1'), "/:@!$&'()*+,;=~")
        path += '?' + get('QUERY_STRING') if get('QUERY_STRING') else ''
    if '://' not in path.partition('?')[0]:
        path = '%s://%s%s' % (get('wsgi.url_scheme', 'http'), get('HTTP_HOST') or '%s:%s' % (get('SERVER_NAME'), port), path)
    headers = [(name[5:].replace('_', '-').lower(), value) for name, value in environ.items() if name.startswith('HTTP_')]
    headers += [(name.replace('_', '-').lower(), get(name)) for name in ('CONTENT_TYPE', 'CONTENT_LENGTH') if get(name)]
    return begin(get('REQUEST_METHOD', 'GET'), path, headers, port, get('SERVER_PROTOCOL', '').startswith('HTTP/2'))


class _Body(object):
    """What the app has returned. It may only make its calls while the server reads that."""

    def __init__(self, result, request):
        self.result = result
        self.request = request
        self.parts = None

    def __getattr__(self, name):
        return getattr(self.result, name)

    def __iter__(self):
        with during(self.request):
            self.parts = iter(self.result)
        return self

    def __next__(self):
        try:
            with during(self.request):
                return next(self.parts)
        except StopIteration:
            self.request.end()
            raise
        except BaseException as error:
            self.request.fail(error)
            raise

    def close(self):
        try:
            if hasattr(self.result, 'close'):
                with during(self.request):
                    self.result.close()
        finally:
            self.request.fail('closed before the response was complete')


class _SizedBody(_Body):
    def __len__(self):
        return len(self.result)


def _body_of(result, environ, request):
    """What the server gets. It may treat lists and files in its own way, so these stay what they are."""
    if isinstance(result, (list, tuple, bytes)) or hasattr(result, 'read'):
        request.end()
        return result
    wrapper = environ.get('wsgi.file_wrapper')
    if isinstance(wrapper, type) and isinstance(result, wrapper):
        request.end()
        return result
    return (_SizedBody if hasattr(result, '__len__') else _Body)(result, request)


def call_wsgi(app, environ, start_response):
    __tracebackhide__ = __traceback_hide__ = True
    request = _begin_wsgi(environ)
    if request is None:
        return app(environ, start_response)

    @quiet
    def answered(status, headers, *_):
        code, _, reason = status.partition(' ')
        request.response(int(code), reason, headers)

    def patched_start_response(*args, **kwargs):
        answered(*args)
        return start_response(*args, **kwargs)

    try:
        with during(request):
            result = app(environ, patched_start_response)
    except BaseException as error:
        request.fail(error)
        raise
    return _body_of(result, environ, request)


def wsgi_app(app):
    """An app for a server to call, which calls that one."""
    def patched_app(environ, start_response):
        __tracebackhide__ = __traceback_hide__ = True
        return call_wsgi(app, environ, start_response)
    return patched_app


# ---------------------------------------------------------------------------
# ASGI
# ---------------------------------------------------------------------------


@quiet
def _begin_asgi(scope):
    if scope['type'] != 'http' or is_handled():
        return None
    headers = [(name.decode('latin-1'), value.decode('latin-1')) for name, value in scope.get('headers') or ()]
    host, port = (tuple(scope.get('server') or ()) + (None, None))[:2]
    host = next((value for name, value in headers if name.lower() in ('host', ':authority')), None) or '%s:%s' % (host, port)
    path = (scope.get('raw_path') or quote(scope['path'], "/:@!$&'()*+,;=~").encode('ascii')).decode('latin-1')
    query = scope.get('query_string', b'').decode('latin-1')
    url = '%s://%s%s%s' % (scope.get('scheme', 'http'), host, path, '?' + query if query else '')
    return begin(scope.get('method', 'GET'), url, headers, port, scope.get('http_version', '').startswith('2'))


#: Messages that end a response, unless they say that there is more. The others are for servers that send files themselves.
_LAST = ('http.response.body', 'http.response.pathsend', 'http.response.zerocopysend')


async def call_asgi(app, scope, receive, send):
    __tracebackhide__ = __traceback_hide__ = True
    request = _begin_asgi(scope)
    if request is None:
        return await app(scope, receive, send)

    @quiet
    def sent(message):
        if message['type'] == 'http.response.start':
            request.response(message['status'], '', message.get('headers') or ())
        elif message['type'] in _LAST and not message.get('more_body'):
            request.end()

    async def patched_send(message):
        await send(message)
        sent(message)

    try:
        with during(request):
            result = await app(scope, receive, patched_send)
    except BaseException as error:
        request.fail(error)
        raise
    request.fail('closed before the response was complete')
    return result


def asgi_app(app):
    """An app for a server to call, which calls that one."""
    async def patched_app(scope, receive, send):
        __tracebackhide__ = __traceback_hide__ = True
        return await call_asgi(app, scope, receive, send)
    return patched_app


# ---------------------------------------------------------------------------
# Frameworks that are a server themselves
# ---------------------------------------------------------------------------


@quiet
def _begin_handler(arrival):
    return None if is_handled() else begin(*arrival())


@quiet
def _end_handler(request, response, error):
    if response:
        request.response(*response)
        request.end()
    request.fail(error or 'closed before the response was complete')


async def call_handler(handler, arrival, outcome):
    """Call a handler that is a coroutine. `arrival()` returns what begin() wants
    to know, and `outcome(result, error)` the status, reason and headers of the
    response, or None without one.
    """
    __tracebackhide__ = __traceback_hide__ = True
    request = _begin_handler(arrival)
    if request is None:
        return await handler()
    result = failure = None
    try:
        with during(request):
            result = await handler()
        return result
    except BaseException as error:
        failure = error
        raise
    finally:
        _end_handler(request, quiet(outcome)(result, failure), failure)
