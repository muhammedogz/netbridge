"""urllib3 is built on http.client. But it opens a connection with TLS before it
says what the request is: when that fails, http.client hears of no request.
"""
import sys
import time
from functools import wraps

from . import link, trouble
from .calls import Call
from .exchange import NAME
from .mocks import action_of, delay_of, refused
from .on_http_client import prepare


def _stand_in(connection_class, exchange):
    """A connection to the collector, for a request that a rule answers."""
    connection = connection_class('127.0.0.1', link.PORT)
    connection.__dict__[NAME] = exchange
    # It has no TLS, which urllib3 would warn of.
    connection.is_verified = connection.proxy_is_verified = True
    return connection


def patch(connectionpool):
    pool_class = connectionpool.HTTPConnectionPool
    connection_class = pool_class.ConnectionCls
    make_request = pool_class._make_request
    prepare_proxy = connectionpool.HTTPSConnectionPool._prepare_proxy

    @wraps(make_request)
    def patched_make_request(self, conn, method, url, *args, **kwargs):
        __tracebackhide__ = __traceback_hide__ = True
        exchange = prepare(conn, method, url)
        if exchange is None:
            return make_request(self, conn, method, url, *args, **kwargs)
        rule = exchange.rule
        if exchange.diverted and action_of(rule) == 'fail':
            exchange.begin(kwargs.get('headers') or ())
            time.sleep(delay_of(rule))
            error = refused(rule)
            exchange.failed(error)
            raise connectionpool.NewConnectionError(conn, 'Failed to establish a new connection: %s' % error) from error
        try:
            if exchange.diverted:
                conn = _stand_in(connection_class, exchange)
            elif conn.sock is None and conn.default_port == 443:
                exchange.begin(kwargs.get('headers') or ())
            return make_request(self, conn, method, url, *args, **kwargs)
        except BaseException as error:
            exchange.failed(error)
            raise

    @wraps(prepare_proxy)
    def patched_prepare_proxy(self, conn):
        __tracebackhide__ = __traceback_hide__ = True
        try:
            return prepare_proxy(self, conn)
        except BaseException as error:
            try:
                # The request was not begun yet: only the one who asked knows of it.
                asked = sys._getframe(1).f_locals
                url = 'https://%s:%s%s' % (self.host, self.port, asked['url'])
                Call(asked['method'], url.replace(':443/', '/', 1), asked.get('headers') or ()).fail(error)
            except Exception:
                trouble()
            raise

    pool_class._make_request = patched_make_request
    connectionpool.HTTPSConnectionPool._prepare_proxy = patched_prepare_proxy
