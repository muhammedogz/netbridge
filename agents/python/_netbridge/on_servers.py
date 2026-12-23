"""Where servers and frameworks call the app. Servers do so for any app, but not
all of them are written in Python. The frameworks make up for that.
"""
from functools import partial, wraps

from . import quiet
from .inbound import asgi_app, call_asgi, call_handler, call_wsgi, wsgi_app


def _wsgi_method(owner, name='__call__'):
    original = getattr(owner, name)

    @wraps(original)
    def patched(self, environ, start_response):
        __tracebackhide__ = __traceback_hide__ = True
        return call_wsgi(partial(original, self), environ, start_response)
    setattr(owner, name, patched)


def _asgi_method(owner, name='__call__'):
    original = getattr(owner, name)

    @wraps(original)
    async def patched(self, scope, receive, send):
        __tracebackhide__ = __traceback_hide__ = True
        return await call_asgi(partial(original, self), scope, receive, send)
    setattr(owner, name, patched)


def _app_in(owner, method, attribute, wrapped, before=False):
    """The server has the app to call in that attribute, once that method has run or even before."""
    original = getattr(owner, method)

    @quiet
    def wrap(server):
        setattr(server, attribute, wrapped(getattr(server, attribute)))

    @wraps(original)
    def patched(self, *args, **kwargs):
        if before:
            wrap(self)
        result = original(self, *args, **kwargs)
        if not before:
            wrap(self)
        return result
    setattr(owner, method, patched)


def _wsgiref(module):
    run = module.BaseHandler.run

    @wraps(run)
    def patched_run(self, application):
        return run(self, wsgi_app(application))
    module.BaseHandler.run = patched_run


def _hypercorn(module):
    _app_in(module.ASGIWrapper, '__init__', 'app', asgi_app)
    _app_in(module.WSGIWrapper, '__init__', 'app', wsgi_app)


def _aiohttp(module):
    handle = module.Application._handle

    def arrival(request):
        address = request.transport and request.transport.get_extra_info('sockname')
        url = '%s://%s%s' % (request.scheme, request.host, request.raw_path)
        return request.method, url, request.raw_headers, address[1] if isinstance(address, tuple) else None

    def outcome(response, error):
        # HTTPFound and the like are both: errors to raise, and responses.
        response = error if isinstance(error, module.StreamResponse) else response
        return response is not None and (response.status, response.reason, response.headers)

    @wraps(handle)
    async def patched_handle(self, request):
        __tracebackhide__ = __traceback_hide__ = True
        return await call_handler(partial(handle, self, request), partial(arrival, request), outcome)
    module.Application._handle = patched_handle


def _tornado(module):
    execute = module.RequestHandler._execute

    def arrival(request):
        address = request.connection.stream.socket.getsockname()
        return request.method, request.full_url(), request.headers.get_all(), address[1] if isinstance(address, tuple) else None

    def outcome(handler, *_):
        return handler.get_status(), handler._reason, handler._headers.get_all()

    @wraps(execute)
    async def patched_execute(self, *args, **kwargs):
        __tracebackhide__ = __traceback_hide__ = True
        return await call_handler(partial(execute, self, *args, **kwargs), partial(arrival, self.request), partial(outcome, self))
    module.RequestHandler._execute = patched_execute


def _sanic(module):
    def arrival(request):
        return request.method, request.url, request.headers, request.server_port

    def outcome(request, *_):
        response = getattr(request.stream, 'response', None)
        return response is not None and (response.status, '', response.headers)

    def wrapped(handler):
        async def patched_handler(request):
            __tracebackhide__ = __traceback_hide__ = True
            return await call_handler(partial(handler, request), partial(arrival, request), partial(outcome, request))
        return patched_handler
    # Not the method of the app: Sanic compiles that again when it starts, without what was done to it.
    _app_in(module.HttpProtocol, '__init__', 'request_handler', wrapped)


_PATCHES = {
    # Servers
    'wsgiref.handlers': _wsgiref,
    'werkzeug.serving': lambda module: _app_in(module.BaseWSGIServer, '__init__', 'app', wsgi_app),
    'waitress.server': lambda module: _app_in(module.BaseWSGIServer, '__init__', 'application', wsgi_app),
    'gunicorn.workers.sync': lambda module: _app_in(module.SyncWorker, 'load_wsgi', 'wsgi', wsgi_app),
    'gunicorn.workers.gthread': lambda module: _app_in(module.ThreadWorker, 'load_wsgi', 'wsgi', wsgi_app),
    'gunicorn.workers.base_async': lambda module: _app_in(module.AsyncWorker, 'load_wsgi', 'wsgi', wsgi_app),
    'gevent.pywsgi': lambda module: _app_in(module.WSGIHandler, 'run_application', 'application', wsgi_app, before=True),
    'uvicorn.config': lambda module: _app_in(module.Config, 'load', 'loaded_app', asgi_app),
    'hypercorn.app_wrappers': _hypercorn,
    # Frameworks
    'flask.app': lambda module: _wsgi_method(module.Flask),
    'django.core.handlers.wsgi': lambda module: _wsgi_method(module.WSGIHandler),
    'django.core.handlers.asgi': lambda module: _asgi_method(module.ASGIHandler),
    'starlette.applications': lambda module: _asgi_method(module.Starlette),
    'quart.app': lambda module: _asgi_method(module.Quart),
    'litestar.app': lambda module: _asgi_method(module.Litestar),
    # Both in one
    'aiohttp.web_app': _aiohttp,
    'tornado.web': _tornado,
    'sanic.server.protocols.http_protocol': _sanic,
}


def patch(module):
    _PATCHES[module.__name__](module)
