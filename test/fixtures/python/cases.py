"""What an app in Python does that netbridge has a hand in. Each case returns
what the app gets to see of it, so that this can be compared.

    python cases.py [name…]

The cases of packages that aren't installed are left out. The url of a call
has the name of its case in it, and for gRPC the metadata has.
"""
import asyncio
import http.client
import importlib
import io
import json
import logging
import os
import signal
import subprocess
import sys
import threading
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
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


requests, httpx, aiohttp, flask, starlette, uvicorn, anyio, grpc_tools = map(
    package, ('requests', 'httpx', 'aiohttp', 'flask', 'starlette.applications', 'uvicorn', 'anyio.to_thread', 'grpc_tools')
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


def started(*args, **kwargs):
    """Starts a program and says how it ended.

    On macOS one in a thousand crashes before it gets to run, once the app has used gRPC, with or
    without netbridge: https://github.com/grpc/grpc/issues/43062
    """
    while True:
        try:
            status = subprocess.Popen(*args, **kwargs).wait()
        except subprocess.SubprocessError:  # it crashed while it told of its error
            status = -signal.SIGABRT
        if sys.platform != 'darwin' or status != -signal.SIGABRT:
            return status


@case()
def no_such_program(url):
    own = dict(os.environ, PYTHONPATH='of its own')
    ways = [
        lambda: started(['/nowhere'], env=own),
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


# ---------------------------------------------------------------------------
# gRPC, with a server in this process
# ---------------------------------------------------------------------------

if grpc_tools:
    import grpc
    import grpc.aio

    sys.path.append(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    shop_pb2, shop_pb2_grpc = grpc.protos_and_services('shop.proto')
    Product, Price, Wanted = shop_pb2.Product, shop_pb2.Price, shop_pb2.ProductRequest
    SHOE = Product(
        id='7', name='Shoe \u00fc', price=Price(cents=9007199254740993, currency='EUR'), tags=['new', 'red'],
        kind='SHOE', weight=0.5, image=b'\x00\xff', sizes={'m': 3},
    )
    # It prints the errors of the app, with the lines of code they came through.
    logging.getLogger('grpc').addHandler(logging.NullHandler())
    logging.getLogger('grpc').propagate = False


def status_of(call):
    try:
        return call()
    except grpc.RpcError as error:
        return error.code().name, error.details()


async def status_of_async(call):
    try:
        return await call
    except grpc.RpcError as error:
        return error.code().name, error.details()


def until_gone(context):
    """Wait for the client to go away."""
    gone = threading.Event()
    if context.add_callback(gone.set):
        gone.wait(10)


class Bug(object):
    """A callback that fails. grpcio logs which one that was."""

    def __repr__(self):
        return 'Bug'

    def __call__(self, *_):
        raise ValueError('in the callback')


@contextmanager
def logged():
    """What grpcio logs. Its old versions do that under no name."""
    texts = []
    handler = logging.Handler()
    handler.emit = lambda record: texts.append(record.getMessage())
    loggers = logging.getLogger(), logging.getLogger('grpc')
    for logger in loggers:
        logger.addHandler(handler)
    try:
        yield texts
    finally:
        for logger in loggers:
            logger.removeHandler(handler)


def start_shop(servicer, server):
    shop_pb2_grpc.add_ShopServicer_to_server(servicer, server)
    port = server.add_insecure_port('127.0.0.1:0')
    return '127.0.0.1:%d' % port, server.start()


@case(grpc_tools)
def grpc_threads(url):
    awaited, done = threading.Event(), threading.Event()

    class Shop(shop_pb2_grpc.ShopServicer):
        def GetProduct(self, request, context):
            urllib.request.urlopen(url('/json')).read()
            if request.id == '8':
                awaited.wait(10)
            if request.id == 'none':
                context.set_trailing_metadata((('x-reason', 'unknown'),))
                context.abort(grpc.StatusCode.NOT_FOUND, 'no such product: \u00fc')
            if request.id == 'nothing':
                return None
            context.send_initial_metadata((('x-server', 'one'), ('x-bin', b'\x00\xff')))
            context.set_trailing_metadata((('x-took', '3ms'),))
            return SHOE

        def ListProducts(self, request, context):
            for i in ('1', '2'):
                urllib.request.urlopen(url('/terse')).read()
                yield Product(id=i)
                if request.id == 'all':
                    return until_gone(context)

        def Chat(self, products, context):
            yield from products

    server = grpc.server(thread_pool=ThreadPoolExecutor(4))
    address, _ = start_shop(Shop(), server)
    mine = {'metadata': (('x-case', 'grpc_threads'), ('x-bin', b'\x00\xff'))}
    try:
        with grpc.insecure_channel(address) as channel:
            shop = shop_pb2_grpc.ShopStub(channel)
            product, call = shop.GetProduct.with_call(Wanted(id='7'), **mine)
            seen = [str(product), sorted(call.initial_metadata()), sorted(call.trailing_metadata())]
            seen += [status_of(lambda id=id: shop.GetProduct(Wanted(id=id), **mine)) for id in ('none', 'nothing')]
            seen.append(status_of(lambda: shop.GetProduct('no message', **mine)))
            seen.append([product.id for product in shop.ListProducts(Wanted(), **mine)])
            stream = shop.ListProducts(Wanted(id='all'), **mine)
            seen.append([next(stream).id, stream.cancel()])
            seen.append([product.id for product in shop.Chat(iter([Product(id='1'), Product(id='2')]), **mine)])
            with logged() as texts:
                future = shop.GetProduct.future(Wanted(id='8'), **mine)
                future.add_done_callback(Bug())
                future.add_done_callback(lambda _: (urllib.request.urlopen(url('/gzip')).read(), done.set()))
                awaited.set()
                seen += [future.result().id, done.wait(10), texts]
    finally:
        server.stop(None).wait()
    return seen


@case(grpc_tools)
def grpc_half_way(url):
    """Calls that fail on their way to a server with two ports, and answers that the app can't read."""
    class Shop(shop_pb2_grpc.ShopServicer):
        def GetProduct(self, request, context):
            urllib.request.urlopen(url('/json')).read()
            if request.id == 'none':
                context.abort(grpc.StatusCode.INTERNAL, '')
            return Product(id=request.id)

        def AddProducts(self, products, context):
            return shop_pb2.Summary(count=sum(1 for _ in products))

    def broken():
        yield Product(id='1')
        raise KeyError('a bug of the app')

    def read(data):
        raise ValueError('something else')

    def shop_on(channel):
        shop = shop_pb2_grpc.ShopStub(channel)
        shop.unreadable = channel.unary_unary('/shop.v1.Shop/GetProduct', Wanted.SerializeToString, read)
        return shop

    server = grpc.server(ThreadPoolExecutor(2))
    server.add_insecure_port('127.0.0.1:0')
    address, _ = start_shop(Shop(), server)
    mine = {'metadata': (('x-case', 'grpc_half_way'),)}

    async def with_asyncio():
        async with grpc.aio.insecure_channel(address) as channel:
            shop = shop_on(channel)
            return await shop.unreadable(Wanted(id='8'), **mine)
    try:
        with grpc.insecure_channel(address) as channel:
            shop = shop_on(channel)
            seen = [
                status_of(lambda: shop.GetProduct(Wanted(id='none'), **mine)),
                status_of(lambda: shop.AddProducts(broken(), **mine)),
                status_of(lambda: shop.unreadable(Wanted(id='7'), **mine)),
                asyncio.run(with_asyncio()),
            ]
        shop = shop_on(channel)
        return seen + error_of(lambda: shop.GetProduct(Wanted(id='9'), **mine))
    finally:
        server.stop(None).wait()


@case(grpc_tools)
def grpc_bad_metadata(url):
    """The names in there have to be in lower case."""
    mine = {'metadata': (('x-case', 'grpc_bad_metadata'), ('X-Upper', 'no'))}

    async def with_asyncio():
        async with grpc.aio.insecure_channel(NOBODY[7:-1]) as channel:
            shop = shop_pb2_grpc.ShopStub(channel)
            try:
                await shop.GetProduct(Wanted(id='8'), **mine)
            except Exception as error:
                return type(error).__name__
    with grpc.insecure_channel(NOBODY[7:-1]) as channel:
        shop = shop_pb2_grpc.ShopStub(channel)
        first = error_of(lambda: shop.GetProduct(Wanted(id='7'), **mine))[0]
    return first, asyncio.run(with_asyncio())


@case(grpc_tools)
@coroutine
async def grpc_asyncio(url):
    async def fetch(path):
        await asyncio.get_running_loop().run_in_executor(None, urllib.request.urlopen, url(path))

    class Shop(shop_pb2_grpc.ShopServicer):
        async def GetProduct(self, request, context):
            await fetch('/json')
            if request.id == 'none':
                context.set_trailing_metadata((('x-reason', 'unknown'),))
                await context.abort(grpc.StatusCode.NOT_FOUND, 'no such product: \u00fc')
            if request.id == 'oops':
                raise ValueError('oops')
            await context.send_initial_metadata((('x-server', 'one'), ('x-bin', b'\x00\xff')))
            context.set_trailing_metadata((('x-took', '3ms'),))
            return SHOE

        async def ListProducts(self, request, context):
            for i in ('1', '2'):
                await fetch('/terse')
                yield Product(id=i)
                if request.id == 'all':
                    await asyncio.sleep(10)

        def AddProducts(self, products, context):  # runs in a thread
            urllib.request.urlopen(url('/gzip')).read()
            context.set_code(grpc.StatusCode.ALREADY_EXISTS)
            context.set_details('%d products' % sum(1 for _ in products))

        async def Chat(self, products, context):
            async for product in products:
                await context.write(product)

    server = grpc.aio.server(migration_thread_pool=ThreadPoolExecutor(4))
    address, started = start_shop(Shop(), server)
    await started
    mine = {'metadata': (('x-case', 'grpc_asyncio'), ('x-bin', b'\x00\xff'))}
    try:
        async with grpc.aio.insecure_channel(address) as channel:
            shop = shop_pb2_grpc.ShopStub(channel)
            call = shop.GetProduct(Wanted(id='7'), **mine)
            seen = [str(await call), sorted(await call.initial_metadata()), sorted(await call.trailing_metadata())]
            seen += [await status_of_async(shop.GetProduct(Wanted(id=id), **mine)) for id in ('none', 'oops')]
            seen.append([product.id async for product in shop.ListProducts(Wanted(), **mine)])
            stream = shop.ListProducts(Wanted(id='all'), **mine)
            seen.append([(await stream.read()).id, stream.cancel()])
            seen.append(await status_of_async(shop.AddProducts(iter([Product(id='1'), Product(id='2')]), **mine)))
            seen.append([product.id async for product in shop.Chat(iter([Product(id='1'), Product(id='2')]), **mine)])
            return seen
    finally:
        await server.stop(None)


@case(grpc_tools)
def grpc_too_late(url):
    mine = {'metadata': (('x-case', 'grpc_too_late'),), 'timeout': 1}

    class Shop(shop_pb2_grpc.ShopServicer):
        def GetProduct(self, request, context):
            urllib.request.urlopen(url('/json')).read()
            until_gone(context)

    class AsyncShop(shop_pb2_grpc.ShopServicer):
        async def GetProduct(self, request, context):
            urllib.request.urlopen(url('/json')).read()
            await asyncio.sleep(10)

    def with_threads():
        server = grpc.server(ThreadPoolExecutor(1))
        address, _ = start_shop(Shop(), server)
        with grpc.insecure_channel(address) as channel:
            shop = shop_pb2_grpc.ShopStub(channel)
            seen = status_of(lambda: shop.GetProduct(Wanted(id='7'), **mine))
        server.stop(10).wait()
        return seen[0]

    async def with_asyncio():
        server = grpc.aio.server()
        address, started = start_shop(AsyncShop(), server)
        await started
        async with grpc.aio.insecure_channel(address) as channel:
            shop = shop_pb2_grpc.ShopStub(channel)
            seen = await status_of_async(shop.GetProduct(Wanted(id='8'), **mine))
        await server.stop(10)
        return seen[0]
    return with_threads(), asyncio.run(with_asyncio())


@case(grpc_tools)
def grpc_refused(url):
    mine = {'metadata': (('x-case', 'grpc_refused'),)}

    async def with_asyncio():
        async with grpc.aio.insecure_channel(NOBODY[7:-1]) as channel:
            shop = shop_pb2_grpc.ShopStub(channel)
            return (await status_of_async(shop.GetProduct(Wanted(id='8'), **mine)))[0]
    with grpc.insecure_channel(NOBODY[7:-1]) as channel:
        shop = shop_pb2_grpc.ShopStub(channel)
        first = status_of(lambda: shop.GetProduct(Wanted(id='7'), **mine))[0]
    return first, asyncio.run(with_asyncio())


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
