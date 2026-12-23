"""What an app in Python does that netbridge has a hand in. Each case returns
what the app gets to see of it, so that this can be compared.

    python cases.py [name…]

The cases of packages that aren't installed are left out. The url of a call
has the name of its case in it.
"""
import asyncio
import http.client
import importlib
import io
import json
import os
import subprocess
import sys
import threading
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from functools import partial
from urllib.parse import urlsplit

ORIGIN = os.environ['ORIGIN']
HOST = urlsplit(ORIGIN).netloc
NOBODY = 'http://127.0.0.1:9/'  # no server is there
CASES = {}


def package(name):
    try:
        return importlib.import_module(name)
    except ImportError:
        return None


requests, httpx, aiohttp, flask, starlette, uvicorn, anyio = map(
    package, ('requests', 'httpx', 'aiohttp', 'flask', 'starlette.applications', 'uvicorn', 'anyio.to_thread')
)


def case(*needs):
    """A function that makes calls. It gets a function for the url of one."""
    def add(function):
        if all(needs):
            name = function.__name__
            CASES[name] = partial(function, lambda path, of=name: '%s%s%scase=%s' % (ORIGIN, path, '&' if '?' in path else '?', of))
        return function
    return add


def coroutine(function):
    def run(url):
        return asyncio.run(function(url))
    run.__name__ = function.__name__
    return run


# ---------------------------------------------------------------------------
# http.client and urllib
# ---------------------------------------------------------------------------


@case()
def http_client(url):
    connection = http.client.HTTPConnection(HOST)
    connection.request('POST', url('/echo')[len(ORIGIN):], b'one', {'X-Mine': 'yes'})
    first = connection.getresponse()
    seen = [first.status, first.reason, first.getheader('content-type'), first.read()]
    connection.request('POST', url('/echo')[len(ORIGIN):], iter([b'tw', b'o']))
    seen.append(connection.getresponse().read())
    connection.close()
    return seen


@case()
def urlopen(url):
    with urllib.request.urlopen(url('/json')) as response:
        return response.status, response.read(5), response.read(), response.url.endswith('case=urlopen')


@case()
def a_file(url):
    request = urllib.request.Request(url('/echo'), data=io.BytesIO(b'from a file'), headers={'content-length': '11'})
    return urllib.request.urlopen(request).read()


@case()
def a_buffer(url):
    data = bytearray(b'some of it')
    first = urllib.request.urlopen(urllib.request.Request(url('/echo'), data=data, headers={'content-length': '10'})).read()
    data += b' and more'  # nobody else may hold on to it
    return first, data


@case()
def not_found(url):
    return urllib.request.urlopen(url('/nowhere')).read()


@case()
def refused(url):
    return urllib.request.urlopen(NOBODY + '?case=refused').read()


@case()
def closed_by_the_server(url):
    return urllib.request.urlopen(url('/boom')).read()


@case()
def given_up(url):
    with urllib.request.urlopen(url('/slow')) as response:
        return response.read(1)


@case()
def no_such_program(url):
    own = dict(os.environ, PYTHONPATH='of its own')
    ways = [
        lambda: subprocess.Popen(['/nowhere'], env=own),
        lambda: subprocess.run(['/nowhere'], env=5),
        lambda: os.execve('/nowhere', ['nowhere'], own),
        lambda: os.execve('/nowhere', ['nowhere'], 5),
        lambda: os.execv('/nowhere'),
    ]
    return [error_of(way) for way in ways] + [os.execve in os.supports_fd, own['PYTHONPATH']]


# ---------------------------------------------------------------------------
# requests, httpx and aiohttp
# ---------------------------------------------------------------------------


@case(requests)
def requests_post(url):
    response = requests.post(url('/echo'), json={'a': [1, 'ü']})
    return response.status_code, response.reason, response.json()


@case(requests)
def requests_session(url):
    with requests.Session() as session:
        first, second = session.get(url('/json')), session.get(url('/gzip'), stream=True)
        return first.text, b''.join(second.iter_content(10))


@case(requests)
def requests_refused(url):
    return requests.get(NOBODY + '?case=requests_refused').status_code


@case(httpx)
def httpx_post(url):
    with httpx.Client(verify=False) as client:
        response = client.post(url('/echo'), json={'a': [1, 'ü']})
        return response.status_code, response.reason_phrase, response.json()


@case(httpx)
def httpx_stream(url):
    with httpx.Client(verify=False) as client:
        with client.stream('POST', url('/echo'), content=iter([b'tw', b'o'])) as response:
            return b''.join(response.iter_bytes())


@case(httpx)
def httpx_refused(url):
    with httpx.Client(verify=False) as client:
        return client.get(NOBODY + '?case=httpx_refused').status_code


@case(httpx)
@coroutine
async def httpx_async(url):
    async with httpx.AsyncClient(verify=False) as client:
        responses = await asyncio.gather(client.get(url('/json')), client.get(url('/gzip')))
        return [response.text for response in responses]


@case(aiohttp)
@coroutine
async def aiohttp_post(url):
    async def parts():
        yield b'tw'
        yield b'o'
    async with aiohttp.ClientSession() as session:
        async with session.post(url('/echo'), json={'a': [1, 'ü']}) as response:
            first = response.status, response.reason, await response.json()
        async with session.post(url('/echo'), data=parts()) as response:
            return first, await response.text()


@case(aiohttp)
@coroutine
async def aiohttp_get(url):
    async with aiohttp.ClientSession() as session, session.get(url('/gzip')) as response:
        return response.headers['content-encoding'], await response.text()


@case(aiohttp)
@coroutine
async def aiohttp_refused(url):
    async with aiohttp.ClientSession() as session, session.get(NOBODY + '?case=aiohttp_refused') as response:
        return response.status


# ---------------------------------------------------------------------------
# Threads and tasks
# ---------------------------------------------------------------------------


def names(*args, **kwargs):
    return args, sorted(kwargs.items())


@case()
def in_threads(url):
    found = []
    thread = threading.Thread(target=lambda **kwargs: found.append(kwargs), kwargs={'run': 1, 'function': 2, 'self': 3})
    thread.start()
    thread.join()
    with ThreadPoolExecutor(2) as pool:
        # Whatever the app calls its arguments, they are its own.
        found.append(pool.submit(names, 1, function=2, request=3, lines=4, self=5, args=6).result())
        found.append(pool.submit(urllib.request.urlopen, url('/json')).result().read())
        found += [response.status for response in pool.map(urllib.request.urlopen, [url('/json')] * 2)]
    return found


@case(hasattr(asyncio, 'to_thread'))
@coroutine
async def to_thread(url):
    response = await asyncio.to_thread(urllib.request.urlopen, url('/json'))
    return response.read(), await asyncio.to_thread(names, 1, func=2, request=3)


@case(anyio)
@coroutine
async def anyio_thread(url):
    response = await anyio.run_sync(urllib.request.urlopen, url('/json'))
    return response.read(), await anyio.run_sync(func=names)


# ---------------------------------------------------------------------------
# Servers. What they are asked for has them make a call.
# ---------------------------------------------------------------------------


def ask(port, *paths):
    return [urllib.request.urlopen('http://127.0.0.1:%d%s' % (port, path)).read() for path in paths]


def served_by_wsgiref(app, *paths):
    from wsgiref.simple_server import WSGIRequestHandler, make_server

    class Handler(WSGIRequestHandler):
        def log_message(self, *_):
            pass
    server = make_server('127.0.0.1', 0, app, handler_class=Handler)
    thread = threading.Thread(target=server.serve_forever, args=(0.01,))
    thread.start()
    try:
        return ask(server.server_port, *paths)
    finally:
        server.shutdown()
        server.server_close()
        thread.join()


@case()
def wsgi(url):
    def app(environ, start_response):
        start_response('200 OK', [('content-type', 'text/plain')])
        if environ['PATH_INFO'] == '/later':
            return (urllib.request.urlopen(url(path)).read() for path in ('/json', '/terse'))
        return [urllib.request.urlopen(url('/json')).read()]
    return served_by_wsgiref(app, '/now?in=wsgi', '/later?in=wsgi')


@case(flask)
def flask_app(url):
    app = flask.Flask('app')

    @app.route('/users/<name>')
    def user(name):
        return {name: json.load(urllib.request.urlopen(url('/json')))}
    return served_by_wsgiref(app, '/users/a%20b?in=flask')


@case(starlette, uvicorn)
@coroutine
async def asgi(url):
    import socket

    from starlette.responses import PlainTextResponse
    from starlette.routing import Route

    async def first(request):
        return PlainTextResponse((await asyncio.get_running_loop().run_in_executor(None, urllib.request.urlopen, url('/json'))).read())

    def second(request):
        return PlainTextResponse(urllib.request.urlopen(url('/terse')).read())
    listener = socket.socket()
    listener.bind(('127.0.0.1', 0))
    app = starlette.Starlette(routes=[Route('/async', first), Route('/sync', second)])
    server = uvicorn.Server(uvicorn.Config(app, log_level='error', lifespan='off'))
    task = asyncio.ensure_future(server.serve([listener]))
    try:
        while not server.started:
            await asyncio.sleep(0.01)
        return await asyncio.get_running_loop().run_in_executor(None, ask, listener.getsockname()[1], '/async?in=asgi', '/sync?in=asgi')
    finally:
        server.should_exit = True
        await task


@case(aiohttp)
@coroutine
async def aiohttp_web(url):
    from aiohttp import web

    async def handle(request):
        async with aiohttp.ClientSession() as session, session.get(url('/json')) as response:
            return web.Response(text=await response.text())
    app = web.Application()
    app.router.add_get('/', handle)
    runner = web.AppRunner(app)
    await runner.setup()
    try:
        site = web.TCPSite(runner, '127.0.0.1', 0)
        await site.start()
        async with aiohttp.ClientSession() as session, session.get('http://127.0.0.1:%d/?in=aiohttp_web' % runner.addresses[0][1]) as response:
            return response.status, await response.text()
    finally:
        await runner.cleanup()


def error_of(function):
    try:
        function()
    except Exception as error:
        return [type(error).__name__, str(error)]


def seen_in(name):
    """What the app sees in a case, or the error it gets."""
    try:
        seen = CASES[name]()
    except Exception as error:
        seen = [type(error).__name__, str(error)]
    # Another port each time, and addresses of objects.
    return json.dumps(seen, default=repr).replace(HOST, 'HOST').partition(' object at 0x')[0]


if __name__ == '__main__':
    for name in sys.argv[1:] or CASES:
        print(name, seen_in(name), flush=True)
