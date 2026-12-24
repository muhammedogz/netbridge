"""httpcore, which sends what httpx is asked to, and with it the libraries of
OpenAI, Anthropic and many others. httpcore2 and httpx2 have carried on with
the same classes.
"""
import time
from functools import wraps

from . import link, quiet, trouble
from .calls import Call
from .mocks import action_of, delay_of, headers_for_collector, path_of, refused, rule_for


def _url_of(pool, url):
    host = url.host.decode('latin-1')
    if ':' in host and not host.startswith('['):
        host = '[%s]' % host
    scheme, target = url.scheme.decode('latin-1'), url.target.decode('latin-1')
    if getattr(pool, '_uds', None):
        return '%s://unix:%s:%s' % (scheme, pool._uds, target)
    port = '' if url.port in (None, {'http': 80, 'https': 443}.get(scheme)) else ':%d' % url.port
    return '%s://%s%s%s' % (scheme, host, port, target)


class _Sent(object):
    """The body of a request. Shows what is taken from it."""

    def __init__(self, stream, call):
        self.stream = stream
        self.call = call


class _SentParts(_Sent):
    def __iter__(self):
        return self

    def __next__(self):
        part = next(self.stream)
        self.call.request_body(part)
        return part

    def __aiter__(self):
        return self

    async def __anext__(self):
        part = await self.stream.__anext__()
        self.call.request_body(part)
        return part


class _SentSync(_Sent):
    def __iter__(self):
        return _SentParts(iter(self.stream), self.call)


class _SentAsync(_Sent):
    def __aiter__(self):
        return _SentParts(self.stream.__aiter__(), self.call)


class _Received(object):
    """The body of a response. Shows what is read from it."""

    def __init__(self, stream, call):
        self.stream = stream
        self.call = call
        self.parts = None

    def __getattr__(self, name):
        return getattr(self.stream, name)

    def __del__(self):
        try:
            self.dropped()
        except Exception:
            pass  # Python is ending, and takes its modules apart

    def dropped(self):
        """The app has no more use for it. Only what it had begun to read was cancelled."""
        self.call.end(cancelled=self.parts is not None)


class _ReceivedSync(_Received):
    def __iter__(self):
        self.parts = iter(self.stream)
        return self

    def __next__(self):
        try:
            part = next(self.parts)
        except StopIteration:
            self.call.end()
            raise
        except BaseException as error:
            self.call.fail(error)
            raise
        self.call.response_body(part)
        return part

    def close(self):
        self.dropped()
        self.stream.close()


class _ReceivedAsync(_Received):
    def __aiter__(self):
        self.parts = self.stream.__aiter__()
        return self

    async def __anext__(self):
        try:
            part = await self.parts.__anext__()
        except StopAsyncIteration:
            self.call.end()
            raise
        except BaseException as error:
            self.call.fail(error)
            raise
        self.call.response_body(part)
        return part

    async def aclose(self):
        self.dropped()
        await self.stream.aclose()


def _begin(pool, request, sent_class):
    """The call for a request, and the rule there is for it. None for one that is not to be told, or if that goes wrong."""
    try:
        method, url = request.method.decode('latin-1'), _url_of(pool, request.url)
        if not link.is_own(url):
            rule = rule_for(method, url)
            call = Call(method, url, request.headers, rule)
            request.stream = sent_class(request.stream, call)
            return call, rule
    except Exception:
        trouble()
    return None, None


@quiet
def _answered(call, response, received_class):
    is_http2 = response.extensions.get('http_version') == b'HTTP/2'
    call.response(response.status, response.extensions.get('reason_phrase'), response.headers, http2=is_http2)
    if response.status == 101:
        call.end()  # what follows is not HTTP
    else:
        response.stream = received_class(response.stream, call)


def _wait_for(rule, request):
    """Seconds until the answer that a rule holds back, and whether the app gives up before that."""
    delay = delay_of(rule)
    timeout = request.extensions.get('timeout', {}).get('read')
    return (delay, False) if timeout is None or delay <= timeout else (timeout, True)


def patch(httpcore):
    def refuse(rule):
        error = refused(rule)
        raise httpcore.ConnectError(str(error)) from error

    def for_collector(request, rule):
        return httpcore.Request(
            request.method,
            'http://127.0.0.1:%d%s' % (link.PORT, path_of(rule)),
            headers=headers_for_collector(request.headers),
            content=request.stream,
            extensions={'timeout': request.extensions.get('timeout', {})},
        )

    handle_request = httpcore.ConnectionPool.handle_request

    @wraps(handle_request)
    def patched_handle_request(self, request):
        __tracebackhide__ = __traceback_hide__ = True
        call, rule = _begin(self, request, _SentSync)
        if call is None:
            return handle_request(self, request)
        action = rule and action_of(rule)
        try:
            if action == 'response':
                response = handle_request(httpcore.ConnectionPool(), for_collector(request, rule))
            elif action == 'fail':
                time.sleep(delay_of(rule))
                refuse(rule)
            else:
                response = handle_request(self, request)
            if action == 'delay':
                seconds, too_long = _wait_for(rule, request)
                time.sleep(seconds)
                if too_long:
                    response.close()
                    raise httpcore.ReadTimeout('timed out')
        except BaseException as error:
            call.fail(error)
            raise
        _answered(call, response, _ReceivedSync)
        return response

    handle_async_request = httpcore.AsyncConnectionPool.handle_async_request

    @wraps(handle_async_request)
    async def patched_handle_async_request(self, request):
        __tracebackhide__ = __traceback_hide__ = True
        call, rule = _begin(self, request, _SentAsync)
        if call is None:
            return await handle_async_request(self, request)
        action = rule and action_of(rule)
        try:
            if action == 'response':
                response = await handle_async_request(httpcore.AsyncConnectionPool(), for_collector(request, rule))
            elif action == 'fail':
                await self._network_backend.sleep(delay_of(rule))
                refuse(rule)
            else:
                response = await handle_async_request(self, request)
            if action == 'delay':
                seconds, too_long = _wait_for(rule, request)
                await self._network_backend.sleep(seconds)
                if too_long:
                    await response.aclose()
                    raise httpcore.ReadTimeout('timed out')
        except BaseException as error:
            call.fail(error)
            raise
        _answered(call, response, _ReceivedAsync)
        return response

    httpcore.ConnectionPool.handle_request = patched_handle_request
    httpcore.AsyncConnectionPool.handle_async_request = patched_handle_async_request
