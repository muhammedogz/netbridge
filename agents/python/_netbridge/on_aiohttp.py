"""The client of aiohttp."""
import asyncio
import sys
from functools import partial, wraps

from . import link, quiet, trouble
from .exchange import BODY, NAME, OVER, REQUEST, RESPONSE, Exchange
from .mocks import action_of, delay_of, refused


def _url_of(connector, request):
    file = getattr(connector, 'path', None)  # of a UnixConnector
    return 'http://unix:%s:%s' % (file, request.url.raw_path_qs) if isinstance(file, str) else str(request.url)


class _AiohttpExchange(Exchange):
    @quiet
    def answered_with(self, response):
        headers = response.headers
        # None if only the end of the connection tells.
        length = int(headers['Content-Length']) if headers.get('Content-Length', '').isdigit() else None
        if self.method == 'HEAD' or response.status < 200 or response.status in (204, 304):
            length = 0
        is_chunked = 'chunked' in headers.get('Transfer-Encoding', '').lower()
        self.answered(response.status, response.reason, response.raw_headers, length, is_chunked)

    @quiet
    def dropped(self):
        if self.at == RESPONSE:
            return  # start() tells what became of it
        # Its timeouts end the task that reads, which then drops the connection.
        error = sys.exc_info()[1]
        if isinstance(error, (asyncio.TimeoutError, asyncio.CancelledError)) and self.call and id(error) != self.call.earlier:
            self.failed(error)
        elif self.at == REQUEST:
            self.failed(error or 'closed before a response came')
        else:
            super().dropped()


@quiet
def _attach(exchange, protocol):
    protocol.__dict__[NAME] = exchange


def _exchange_of(protocol):
    return getattr(protocol, '__dict__', {}).get(NAME)


def patch(aiohttp):
    connector_class = aiohttp.connector.BaseConnector
    protocol_class = aiohttp.client_proto.ResponseHandler
    response_class = aiohttp.ClientResponse
    writer_class = aiohttp.http_writer.StreamWriter

    async def to_collector(connector, request):
        """A connection to the collector, for a request that a rule answers."""
        loop = asyncio.get_running_loop()
        _, protocol = await loop.create_connection(partial(protocol_class, loop=loop), '127.0.0.1', link.PORT)
        protocol.force_close()  # none that another request could use
        connector._acquired.add(protocol)
        return aiohttp.connector.Connection(connector, request.connection_key, protocol, loop)

    async def hold_back(response, protocol, seconds):
        """A rule wants the answer to come later than it did."""
        limit = getattr(protocol, '_read_timeout', None)
        with response._timer:
            await asyncio.sleep(min(seconds, limit or seconds))
        if limit and seconds > limit:
            raise aiohttp.ServerTimeoutError('Timeout on reading data from socket')

    connect = connector_class.connect

    @wraps(connect)
    async def patched_connect(self, req, *args, **kwargs):
        __tracebackhide__ = __traceback_hide__ = True
        exchange = None
        try:
            url = _url_of(self, req)
            if not link.is_own(url):
                exchange = _AiohttpExchange(req.method, url)
                exchange.begin(req.headers)
        except Exception:
            trouble()
            exchange = None
        if exchange is None:
            return await connect(self, req, *args, **kwargs)
        rule = exchange.rule
        try:
            if not exchange.diverted:
                connection = await connect(self, req, *args, **kwargs)
            elif action_of(rule) == 'response':
                connection = await to_collector(self, req)
            else:
                await asyncio.sleep(delay_of(rule))
                raise aiohttp.ClientConnectorError(req.connection_key, refused(rule))
        except BaseException as error:
            exchange.failed(error)
            raise
        _attach(exchange, connection.protocol)
        return connection

    start = response_class.start

    @wraps(start)
    async def patched_start(self, connection):
        __tracebackhide__ = __traceback_hide__ = True
        exchange = _exchange_of(connection.protocol)
        if exchange is None or exchange.at != REQUEST:
            return await start(self, connection)
        exchange.at = RESPONSE
        protocol = connection.protocol
        try:
            result = await start(self, connection)
            if exchange.rule and not exchange.diverted:
                await hold_back(self, protocol, delay_of(exchange.rule))
        except BaseException as error:
            exchange.failed(error)
            raise
        exchange.answered_with(self)
        return result

    # The bytes on the wire

    write = writer_class._write
    writelines = getattr(writer_class, '_writelines', None)
    data_received = protocol_class.data_received
    connection_lost = protocol_class.connection_lost
    set_exception = protocol_class.set_exception

    @wraps(write)
    def patched_write(self, chunk):
        exchange = _exchange_of(getattr(self, '_protocol', None))
        return write(self, exchange and exchange.sent(chunk) or chunk)

    @wraps(writelines)
    def patched_writelines(self, chunks):
        exchange = _exchange_of(getattr(self, '_protocol', None))
        return writelines(self, [exchange.sent(chunk) or chunk for chunk in chunks] if exchange else chunks)

    @wraps(data_received)
    def patched_data_received(self, data):
        exchange = _exchange_of(self)
        if exchange and exchange.at != OVER:
            exchange.received(data)
        return data_received(self, data)

    @wraps(connection_lost)
    def patched_connection_lost(self, exc):
        exchange = _exchange_of(self)
        if exchange:
            exchange.cut_off()
        return connection_lost(self, exc)

    @wraps(set_exception)
    def patched_set_exception(self, exc, *args, **kwargs):
        exchange = _exchange_of(self)
        if exchange and exchange.at == BODY:
            exchange.failed(exc)
        return set_exception(self, exc, *args, **kwargs)

    def dropping(method):
        @wraps(method)
        def patched(self, *args, **kwargs):
            exchange = _exchange_of(self)
            if exchange:
                exchange.dropped()
            return method(self, *args, **kwargs)
        return patched

    connector_class.connect = patched_connect
    response_class.start = patched_start
    writer_class._write = patched_write
    if writelines:
        writer_class._writelines = patched_writelines
    protocol_class.data_received = patched_data_received
    protocol_class.connection_lost = patched_connection_lost
    protocol_class.set_exception = patched_set_exception
    for name in ('close', 'abort'):
        if name in protocol_class.__dict__:
            setattr(protocol_class, name, dropping(protocol_class.__dict__[name]))
