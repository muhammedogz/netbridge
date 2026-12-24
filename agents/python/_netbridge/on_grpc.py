"""gRPC: the calls that an app makes with the package grpcio, and those that its
own servers get. The package has two of everything. What works with threads is
in here, and what works with asyncio in on_grpc_aio.
"""
import re
import sys
from copy import copy
from functools import wraps

from . import link, quiet
from .calls import Call, app_lines, base64, text
from .context import current, during
from .inbound import begin, is_handled

#: Where channels and methods keep what there is to know of them.
NAME = '_netbridge'
_HEADERS = (('content-type', 'application/grpc'),)
#: How a call ends that the app gave up, or for which there was no time or no connection. A server can say the same, and grpcio doesn't tell which it was.
_WITHOUT_ANSWER = frozenset((1, 4, 14))
OK, UNKNOWN, INTERNAL = 0, 2, 13


def _pairs_of(metadata):
    """Metadata as headers. Values that are bytes go over the wire in base64."""
    if not hasattr(metadata, '__len__'):
        return []  # nothing, or something that can be read only once
    return [(text(name), base64(value) if isinstance(value, bytes) else str(value)) for name, value in metadata]


#: Without any if they make no sense. grpcio tells the app so.
pairs_of = quiet(_pairs_of, [])

#: dns:shop:50051, dns://8.8.8.8/shop:50051, ipv4:10.0.0.1:50051, unix:/run/shop.sock, shop:50051
_TARGET = re.compile(r'(?:(dns|ipv[46]|unix|\w[\w+.-]*(?=://)):)?(.*)', re.S)


def url_of(target, is_secure, method):
    """The url that a call has over HTTP/2."""
    scheme, port = ('https', ':443') if is_secure else ('http', ':80')
    kind, host = _TARGET.match(text(target)).groups()
    if kind == 'unix':
        host = 'unix:%s:' % re.sub('^//(?=/)', '', host)
    else:
        # There can be a server in front of it to ask for the address, and there can be several addresses.
        host = re.sub('^//([^/]*/)?', '', host).partition(',')[0]
        host = host[:-len(port)] if host.endswith(port) else host
    return '%s://%s%s' % (scheme, host, text(method))


def outcome(code, details, trailers):
    """How a call ended. `code` is one of grpc.StatusCode, or what an app takes for one."""
    value = getattr(code, 'value', code)
    number = value[0] if isinstance(value, tuple) else value
    message = {'code': number if isinstance(number, int) and 0 <= number <= 16 else UNKNOWN}
    if details:
        message['message'] = details.decode('utf-8', 'replace') if isinstance(details, bytes) else str(details)
    return {'grpc': message, 'trailers': pairs_of(trailers)}


class Rpc(Call):
    """A call that the app makes."""

    def __init__(self, url, metadata, request_stream, response_stream):
        self.lines = app_lines()
        self.parent = current()
        self.is_answered = False
        headers = [*_HEADERS, *pairs_of(metadata)]
        super().__init__('POST', url, headers, stack=self.lines, source='grpc', requestStream=request_stream, responseStream=response_stream)

    def message(self, phase, message, data):
        """One message, as the app has it and as it is on the wire. The collector finds the names of its fields in the .proto file."""
        # Those of proto-plus, which the libraries of Google Cloud use, have the real one inside.
        type_of = getattr(getattr(message, '_pb', message), 'DESCRIPTOR', None)
        name = getattr(type_of, 'full_name', '')
        if name:
            link.send_files(type_of.file)
        self.piece(phase, data, type=name)

    @quiet
    def sent(self, message, data):
        self.message('request', message, data)

    @quiet
    def received(self, message, data):
        self.answered(())
        self.message('body', message, data)

    @quiet
    def answered(self, metadata):
        """The headers of the answer are in."""
        if not self.is_answered:
            self.is_answered = True
            self.tell('response', {'status': 200, 'headers': pairs_of(metadata)})

    @quiet
    def ended(self, code, details, trailers, reason, cancelled=False):
        """`reason`: the debug_error_string. grpcio has none for the errors that it finds itself, such as a message that can't be written."""
        message = outcome(code, details, trailers)
        code = message['grpc']['code']
        if self.is_answered or message['trailers'] or code == OK or reason and code not in _WITHOUT_ANSWER:
            if cancelled:
                message['cancelled'] = True
            self.finish('end', message)
        else:
            self.finish('error', dict(message, error=str(details)))


class Writer(object):
    """What turns the messages of one call into bytes."""

    def __init__(self, rpc, write):
        self.rpc = rpc
        self.write = write

    def __call__(self, message):
        data = message if self.write is None else self.write(message)
        self.rpc.sent(message, data)
        return data


# ---------------------------------------------------------------------------
# Calls of the app
# ---------------------------------------------------------------------------


class _Reader(object):
    """What makes the messages of one call out of bytes."""

    def __init__(self, rpc, read):
        self.rpc = rpc
        self.read = read
        self.new = []

    def __call__(self, data):
        message = None
        try:
            message = data if self.read is None else self.read(data)
            return message
        finally:
            # Also if the app can't read it. Then it is worth a look.
            self.new.append((message, data))

    @quiet
    def look_at(self, state):
        """Something has happened to the call. grpcio keeps what it knows of it in that object."""
        if state.initial_metadata:
            self.rpc.answered(state.initial_metadata)
        new, self.new = self.new, []
        for message, data in new:
            self.rpc.received(message, data)
        if state.code is not None:
            self.rpc.ended(state.code, state.details, state.trailing_metadata, state.debug_error_string, state.cancelled)


class _Callback(object):
    """What the app wants done at the end of a call. That is done in a thread which may have been started for another one."""

    def __init__(self, callback, rpc):
        self.callback = callback
        self.rpc = rpc

    def __getattr__(self, name):
        return getattr(self.callback, name)

    def __call__(self):
        with during(self.rpc.parent, self.rpc.lines):
            return self.callback()


@quiet
def _watch(method, metadata, *streams):
    """The method for one call, with what reads and writes its messages replaced."""
    rpc = Rpc(method.__dict__[NAME], metadata, *streams)
    watched = copy(method)
    watched._request_serializer = Writer(rpc, method._request_serializer)
    watched._response_deserializer = _Reader(rpc, method._response_deserializer)
    return watched


@quiet
def _failed(rpc, error):
    """Nothing has gone out: the message couldn't be written, or the channel is closed."""
    if hasattr(error, 'code') and hasattr(error, 'details'):
        rpc.finish('error', dict(outcome(error.code(), error.details(), ()), error=str(error.details())))
    else:
        rpc.fail(error)


def _patch_method(owner, name, *streams):
    call = getattr(owner, name)

    @wraps(call)
    def patched(self, *args, **kwargs):
        __tracebackhide__ = __traceback_hide__ = True
        # A request, or an iterator of them; then the timeout and the metadata.
        watched = _watch(self, args[2] if len(args) > 2 else kwargs.get('metadata'), *streams)
        if watched is None:
            return call(self, *args, **kwargs)
        try:
            return call(watched, *args, **kwargs)
        except BaseException as error:
            _failed(watched._request_serializer.rpc, error)
            raise
    setattr(owner, name, patched)


def _note_target(channel_class):
    """Where a channel goes to, and whether it encrypts. To ask a closed one ends the process in old versions of grpcio."""
    init = channel_class.__init__

    @quiet
    def note(channel, target, credentials):
        channel.__dict__[NAME] = target, credentials is not None

    @wraps(init)
    def patched_init(self, target, options, credentials, *args, **kwargs):
        note(self, target, credentials)
        init(self, target, options, credentials, *args, **kwargs)
    channel_class.__init__ = patched_init


def _note_url(channel_class, name):
    create = getattr(channel_class, name)

    @quiet
    def note(channel, method):
        method.__dict__[NAME] = url_of(*channel.__dict__[NAME], method._method)

    @wraps(create)
    def patched(self, *args, **kwargs):
        method = create(self, *args, **kwargs)
        note(self, method)
        return method
    setattr(channel_class, name, patched)


def _patch_end(stream_class, name):
    """A stream that the app reads in a thread of its own. Once it has given that up, there are no more events."""
    end = getattr(stream_class, name)

    @quiet
    def look(stream):
        with stream._state.condition:
            if isinstance(stream._response_deserializer, _Reader):
                stream._response_deserializer.look_at(stream._state)

    @wraps(end)
    def patched(self):
        result = end(self)
        look(self)
        return result
    setattr(stream_class, name, patched)


def _calls(module):
    handle_event = module._handle_event

    @quiet
    def look(reader, state, callbacks):
        if isinstance(reader, _Reader):
            reader.look_at(state)
            return [_Callback(callback, reader.rpc) for callback in callbacks]

    @wraps(handle_event)
    def patched_handle_event(event, state, response_deserializer):
        callbacks = handle_event(event, state, response_deserializer)
        return look(response_deserializer, state, callbacks) or callbacks
    module._handle_event = patched_handle_event

    _note_target(module.Channel)
    for name in ('unary_unary', 'unary_stream', 'stream_unary', 'stream_stream'):
        _note_url(module.Channel, name)
    for owner, streams in (
        ('_UnaryUnaryMultiCallable', (False, False)),
        ('_UnaryStreamMultiCallable', (False, True)),
        ('_SingleThreadedUnaryStreamMultiCallable', (False, True)),
        ('_StreamUnaryMultiCallable', (True, False)),
        ('_StreamStreamMultiCallable', (True, True)),
    ):
        for name in ('__call__', 'with_call', 'future'):
            if name in getattr(getattr(module, owner, None), '__dict__', ()):
                _patch_method(getattr(module, owner), name, *streams)
    if hasattr(module, '_SingleThreadedRendezvous'):
        for name in ('cancel', '__del__'):
            _patch_end(module._SingleThreadedRendezvous, name)


# ---------------------------------------------------------------------------
# Servers of the app
# ---------------------------------------------------------------------------


class Served(object):
    """A request that a server got, from when it looks for the function of the app until the answer is out."""

    def __init__(self, server, details):
        self.server = server
        self.method = details.method
        self.metadata = details.invocation_metadata
        self.context = None
        self.request = None
        #: Those of the answer, if there is a way to know them.
        self.headers = None
        #: The code and the text that the client gets when the app has raised an error.
        self.error = None

    @quiet
    def begin(self, context):
        """Returns the request, unless it is already being looked after."""
        if is_handled():
            return None
        port, host, is_secure = self.arrival(context)
        self.request = begin('POST', url_of(host, is_secure, self.method), [*_HEADERS, *pairs_of(self.metadata)], port, http2=True)
        self.watch(context)
        return self.request

    def arrival(self, context):
        """The port that the request came in at, the host with that port, and whether it encrypts."""
        ports = self.server.ports
        event = getattr(context, '_rpc_event', None)
        # What the client asked for. Not every version of grpcio has it.
        host = text(event and event.call_details.host or '')
        named = re.search(r':(\d+)$', host)
        port = int(named.group(1)) if named else None
        if port not in ports:
            # With several, there is no telling which one it was.
            port = next(iter(ports)) if len(ports) == 1 else None
        if not port:
            return None, 'localhost', bool(ports) and all(ports.values())
        return port, host or 'localhost:%d' % port, ports[port]

    def watch(self, context):
        self.context = context
        self.headers = []
        send = context.send_initial_metadata

        @quiet
        def note(metadata):
            self.headers = pairs_of(metadata)

        def patched_send(initial_metadata):
            send(initial_metadata)
            note(initial_metadata)
        context.send_initial_metadata = patched_send
        if context.add_callback(self.end) is False:
            self.end()  # the client is already gone

    @quiet
    def failed(self, error, doing=''):
        """The app has raised an error. Without `doing` its answer was no message."""
        if self.request and not self.context._state.aborted:
            self.error = (UNKNOWN, 'Exception %s: %s' % (doing, error)) if doing else (INTERNAL, 'Failed to serialize response!')

    def answer(self):
        """The code, the text and the trailers that the client got, or None if it was gone before."""
        state = self.context._state
        if state.client == 'cancelled':
            return None
        code, details = state.code, state.details
        if code is not None and not hasattr(code, 'value'):
            code = UNKNOWN  # to this kind of server a number is no code
        if self.error:
            code, details = code or self.error[0], self.error[1] if details is None else details
        return code or OK, details, state.trailing_metadata

    @quiet
    def end(self, *_):
        answer = self.answer()
        if answer is None:
            self.request.fail('closed before the response was complete')
            return
        message = outcome(*answer)
        if self.headers is not None:
            message['headers'] = self.headers
        self.request.finish('end', message)

    def writer(self, write):
        """What turns the answers of the app into bytes."""
        def patched(message):
            __tracebackhide__ = __traceback_hide__ = True
            try:
                return write(message)
            except Exception as error:
                self.failed(error)
                raise
        return write and patched


class Responses(object):
    """The messages that the app answers with. It may only make its calls while the server asks for them."""

    def __init__(self, messages, served):
        self.messages = messages
        self.served = served

    def __getattr__(self, name):
        return getattr(self.messages, name)

    def __iter__(self):
        return self

    def __next__(self):
        __tracebackhide__ = __traceback_hide__ = True
        try:
            with during(self.served.request):
                return next(self.messages)
        except Exception as error:
            if not isinstance(error, StopIteration):
                self.served.failed(error, 'iterating responses')
            raise


def served_by(function, served):
    """The function of the app that answers, with what goes on around it."""
    @wraps(function)
    def patched(request, context, *args):
        __tracebackhide__ = __traceback_hide__ = True
        if served.begin(context) is None:
            return function(request, context, *args)
        try:
            with during(served.request):
                answer = function(request, context, *args)
        except Exception as error:
            served.failed(error, 'calling application')
            raise
        return Responses(answer, served) if hasattr(answer, '__next__') else answer
    return patched


def patch_server(module, interceptor_class, served_class, around):
    """Servers get an interceptor, which is what grpcio has for this. It comes before those of the app."""
    server = module.server

    @quiet
    def watched(ours, handler, details):
        if handler is None:
            return None  # the server has no such method
        served = served_class(ours, details)
        kind = '%s_%s' % tuple('stream' if streams else 'unary' for streams in (handler.request_streaming, handler.response_streaming))
        create = getattr(sys.modules['grpc'], kind + '_rpc_method_handler')
        return create(around(getattr(handler, kind), served), handler.request_deserializer, served.writer(handler.response_serializer))

    @quiet
    def added(ours, args, kwargs):
        # The interceptors are the third, if they come without their name.
        if len(args) > 2:
            return (*args[:2], (ours, *(args[2] or ())), *args[3:]), kwargs
        return args, dict(kwargs, interceptors=(ours, *(kwargs.get('interceptors') or ())))

    @quiet
    def note(made, ours):
        made.__dict__[NAME] = ours

    @wraps(server)
    def patched_server(*args, **kwargs):
        ours = interceptor_class(watched)
        args, kwargs = added(ours, args, kwargs) or (args, kwargs)
        made = server(*args, **kwargs)
        note(made, ours)
        return made
    module.server = patched_server


def note_ports(server_class):
    def patch(name, is_secure):
        add = getattr(server_class, name)

        @quiet
        def note(server, port):
            if port:
                # For a Unix socket it is 1.
                server.__dict__[NAME].ports[port if port > 1 else None] = is_secure

        @wraps(add)
        def patched(self, *args, **kwargs):
            port = add(self, *args, **kwargs)
            note(self, port)
            return port
        setattr(server_class, name, patched)
    patch('add_insecure_port', False)
    patch('add_secure_port', True)


def _servers(grpc):
    class Interceptor(grpc.ServerInterceptor):
        def __init__(self, watched):
            self.watched = watched
            #: Those of the server, and whether they encrypt.
            self.ports = {}

        def intercept_service(self, continuation, handler_call_details):
            handler = continuation(handler_call_details)
            return self.watched(self, handler, handler_call_details) or handler
    patch_server(grpc, Interceptor, Served, served_by)


_PATCHES = {
    'grpc': _servers,
    'grpc._channel': _calls,
    'grpc._server': lambda module: note_ports(module._Server),
}


def patch(module):
    _PATCHES[module.__name__](module)
