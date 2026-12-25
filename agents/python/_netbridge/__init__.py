"""netbridge in a Python process: tells the collector about its HTTP calls, in
the way that docs/agents.md describes.

One rule goes for everything in here: the app must not notice. Whatever goes
wrong in this code, a call is made as if it weren't there.
"""
import atexit
import os
import sys

#: What is to be patched once the app has imported it, and the module of ours that does.
HOOKS = {
    'http.client': 'on_http_client',
    'urllib3.connectionpool': 'on_urllib3',
    'httpcore': 'on_httpcore',
    'httpcore2': 'on_httpcore',
    'aiohttp': 'on_aiohttp',
    'grpc': 'on_grpc',
    'grpc._channel': 'on_grpc',
    'grpc._server': 'on_grpc',
    'grpc.aio': 'on_grpc_aio',
    'curl_cffi.curl': 'on_unseen',
    'curl_cffi.aio': 'on_unseen',
    'grpclib.client': 'on_unseen',
    'niquests.adapters': 'on_unseen',
    'primp': 'on_unseen',
    'pycurl': 'on_unseen',
    'tornado.simple_httpclient': 'on_unseen',
    'twisted.web._newclient': 'on_unseen',
    'os': 'on_processes',
    'subprocess': 'on_processes',
    'threading': 'on_tasks',
    'concurrent.futures.thread': 'on_tasks',
    'asyncio.tasks': 'on_tasks',
    'asyncio.taskgroups': 'on_tasks',
    'asyncio.threads': 'on_tasks',
    'anyio.to_thread': 'on_tasks',
    'wsgiref.handlers': 'on_servers',
    'werkzeug.serving': 'on_servers',
    'waitress.server': 'on_servers',
    'gunicorn.workers.sync': 'on_servers',
    'gunicorn.workers.gthread': 'on_servers',
    'gunicorn.workers.base_async': 'on_servers',
    'gevent.pywsgi': 'on_servers',
    'uvicorn.config': 'on_servers',
    'hypercorn.app_wrappers': 'on_servers',
    'flask.app': 'on_servers',
    'django.core.handlers.wsgi': 'on_servers',
    'django.core.handlers.asgi': 'on_servers',
    'starlette.applications': 'on_servers',
    'quart.app': 'on_servers',
    'litestar.app': 'on_servers',
    'aiohttp.web_app': 'on_servers',
    'tornado.web': 'on_servers',
    'sanic.server.protocols.http_protocol': 'on_servers',
}


try:
    #: The folder that the process started in. The app may go to another one later.
    START = os.getcwd()
except OSError:
    START = ''  # it is gone


def trouble():
    """Called in place of an error, which would be the app's to handle."""
    if os.environ.get('NETBRIDGE_DEBUG'):
        import traceback
        sys.stderr.write('[netbridge] error in the Python agent\n')
        traceback.print_exc()


def quiet(function, otherwise=None):
    """A function that does the same, but returns `otherwise` where that one raises an error."""
    def run(*args, **kwargs):
        try:
            return function(*args, **kwargs)
        except Exception:
            trouble()
            return otherwise
    return run


def like(original):
    """What functools.wraps does. To import that takes longer than all else that happens when Python starts."""
    def dress(function):
        for name in ('__module__', '__name__', '__qualname__', '__doc__'):
            setattr(function, name, getattr(original, name, None))
        function.__wrapped__ = original
        return function
    return dress


@quiet
def _patch(module, hook):
    __import__('%s.%s' % (__name__, hook), fromlist=['patch']).patch(module)


class _Loader(object):
    """Loads a module like its own loader does, then patches it."""

    def __init__(self, loader, hook):
        self.loader = loader
        self.hook = hook

    def __getattr__(self, name):
        return getattr(self.loader, name)

    def create_module(self, spec):
        return self.loader.create_module(spec)

    def exec_module(self, module):
        # From here on nobody can tell that there was another one.
        module.__spec__.loader = module.__loader__ = self.loader
        self.loader.exec_module(module)
        _patch(module, self.hook)


class _Finder(object):
    """Stands before all others, to have a look at what they find."""

    def find_spec(self, name, path=None, target=None):
        hook = HOOKS.get(name)
        if hook is None:
            return None
        for finder in sys.meta_path:
            find_spec = None if finder is self else getattr(finder, 'find_spec', None)
            spec = find_spec and find_spec(name, path, target)
            if spec is not None:
                if hasattr(spec.loader, 'exec_module') and hasattr(spec.loader, 'create_module'):
                    spec.loader = _Loader(spec.loader, hook)
                return spec
        return None


@quiet
def _close():
    link = sys.modules.get(__name__ + '.link')
    if link:
        link.close()


def start():
    # What is registered first runs last: the app may make calls in handlers of its own.
    atexit.register(_close)
    sys.meta_path.insert(0, _Finder())
    # Python runs the .pth files of installed packages first, and they may have imported anything.
    for name, hook in HOOKS.items():
        if name in sys.modules:
            _patch(sys.modules[name], hook)
