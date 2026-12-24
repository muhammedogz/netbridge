"""gRPC with asyncio: the part of grpcio that is called grpc.aio."""
import gc
import inspect
import weakref
from functools import partial, wraps

from . import quiet
from .calls import app_lines
from .context import current, during
from .on_grpc import OK, UNKNOWN, Rpc, Served, Writer, note_ports, patch_server, served_by, url_of

#: Where channels go to, and whether they encrypt. By the id of their part in C, which is all that a call gets of them.
_channels = {}


def _now(function):
    """What a coroutine function returns that has nothing to wait for, or None."""
    coroutine = function()
    try:
        coroutine.send(None)
    except StopIteration as result:
        return result.value
    coroutine.close()
    return None


class _Reader(object):
    """What makes the messages of one call out of bytes."""

    def __init__(self, rpc, read):
        self.rpc = rpc
        self.read = read
        #: The part of the call that is written in C. Not all of it: the app's object has this one, and is to be gone as soon as the app lets go of it.
        self.call = None

    def __call__(self, data):
        message = None
        try:
            message = data if self.read is None else self.read(data)
            return message
        finally:
            self.arrived(message, data)

    @quiet
    def arrived(self, message, data):
        self.rpc.answered(_now(self.call.initial_metadata))
        self.rpc.received(message, data)

    @quiet
    def follow(self, call, loop):
        self.call = call._cython_call
        self.call.add_done_callback(partial(self.done, loop))
        if hasattr(call, '_invocation_task'):
            call._invocation_task.add_done_callback(self.tried)

    @quiet
    def tried(self, task):
        """A call that can't be started, as with metadata that makes no sense, may not come to an end."""
        # Not exception(): asyncio logs an error unless someone has asked for it.
        if task._exception:
            self.call = None
            self.rpc.fail(task._exception)

    @quiet
    def done(self, loop):
        if loop.is_closed():
            self.end()
        else:
            # The last message may not have been read yet. It will be before the loop comes to this.
            loop.call_soon(self.end)

    @quiet
    def end(self):
        call, self.call = self.call, None
        if call is None:
            return
        status = _now(call.status)
        metadata = _now(call.initial_metadata)
        if metadata:
            self.rpc.answered(metadata)
        self.rpc.ended(status.code(), status.details(), status.trailing_metadata(), status.debug_error_string(), call.cancelled())


@quiet
def _watch(args, streams):
    """The arguments that a call is made with, with what reads and writes its messages replaced."""
    request, deadline, metadata, credentials, wait_for_ready, channel, method, write, read, loop, *others = args
    rpc = Rpc(url_of(*_channels[id(channel)], method), metadata, *streams)
    reader = _Reader(rpc, read)
    return [request, deadline, metadata, credentials, wait_for_ready, channel, method, Writer(rpc, write), reader, loop, *others], reader, loop


def _patch_call(call_class, *streams):
    init = call_class.__init__

    @wraps(init)
    def patched_init(self, *args, **kwargs):
        __tracebackhide__ = __traceback_hide__ = True
        watched = _watch(args, streams)
        if watched is None:
            return init(self, *args, **kwargs)
        args, reader, loop = watched
        try:
            init(self, *args, **kwargs)
        except BaseException as error:
            reader.rpc.fail(error)
            raise
        reader.follow(self, loop)
    call_class.__init__ = patched_init


def _patch_intercepted(call_class):
    """The call is made in a task, once the interceptors have been asked. That one doesn't have the app's lines."""
    init = call_class.__init__
    lines = quiet(partial(app_lines, guests=False), ())

    @wraps(init)
    def patched_init(self, *args, **kwargs):
        with during(current(), lines()):
            init(self, *args, **kwargs)
    call_class.__init__ = patched_init


def _note_channels(channel_class):
    init = channel_class.__init__

    @quiet
    def note(channel, target, credentials):
        key = id(channel._channel)
        _channels[key] = target, credentials is not None
        weakref.finalize(channel, _channels.pop, key, None).atexit = False

    @wraps(init)
    def patched_init(self, target, options, credentials, *args, **kwargs):
        init(self, target, options, credentials, *args, **kwargs)
        note(self, target, credentials)
    channel_class.__init__ = patched_init


# ---------------------------------------------------------------------------
# Servers. Each request has a task of its own.
# ---------------------------------------------------------------------------


class _Served(Served):
    def watch(self, context):
        if not hasattr(context, 'add_done_callback'):
            # A plain function gets one that can only be told things. It passes them on to the other kind.
            context = next(other for other in gc.get_referents(context) if hasattr(other, 'add_done_callback'))
        self.context = context
        context.add_done_callback(self.end)

    @quiet
    def failed(self, error, doing=''):
        if self.request and not self.context.done():
            self.error = (UNKNOWN, 'Unexpected %s: %s' % (type(error), error))

    def answer(self):
        context = self.context
        if not context.done():
            return None
        code, details = context.code(), context.details()
        if self.error:
            code, details = code or self.error[0], self.error[1]
        return code or OK, details, context.trailing_metadata()


def _around(function, served):
    if inspect.isasyncgenfunction(function):
        @wraps(function)
        async def patched(request, context):
            __tracebackhide__ = __traceback_hide__ = True
            messages = function(request, context)
            with during(served.begin(context) or current()):
                try:
                    async for message in messages:
                        yield message
                except Exception as error:
                    served.failed(error)
                    raise
                finally:
                    await messages.aclose()
    elif inspect.iscoroutinefunction(function):
        @wraps(function)
        async def patched(request, context):
            __tracebackhide__ = __traceback_hide__ = True
            with during(served.begin(context) or current()):
                try:
                    return await function(request, context)
                except Exception as error:
                    served.failed(error)
                    raise
    else:
        return served_by(function, served)  # in a thread
    return patched


def patch(aio):
    _note_channels(aio._channel.Channel)
    for name, streams in (('UnaryUnary', (False, False)), ('UnaryStream', (False, True)), ('StreamUnary', (True, False)), ('StreamStream', (True, True))):
        _patch_call(getattr(aio._call, name + 'Call'), *streams)
        _patch_intercepted(getattr(aio._interceptor, 'Intercepted%sCall' % name))

    if not hasattr(aio.ServicerContext, 'add_done_callback'):
        return  # before version 1.42 there is no telling when a request is over

    class Interceptor(aio.ServerInterceptor):
        def __init__(self, watched):
            self.watched = watched
            self.ports = {}

        async def intercept_service(self, continuation, handler_call_details):
            handler = await continuation(handler_call_details)
            return self.watched(self, handler, handler_call_details) or handler
    note_ports(aio._server.Server)
    patch_server(aio, Interceptor, _Served, _around)
    aio._server.server = aio.server
