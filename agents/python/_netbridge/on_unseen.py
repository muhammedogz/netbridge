"""Clients whose calls the agent can't tell about: some are written in C or Rust, and others do all of HTTP on their
own. The collector hears which of them the app uses, once it makes a call with one. Else its list would just stay empty.
"""
from . import like, link, quiet

#: The class of each module that has the calls go through one of its methods.
_USED_BY = {
    'curl_cffi.curl': ('curl_cffi', 'Curl', 'perform'),
    'curl_cffi.aio': ('curl_cffi', 'AsyncCurl', 'add_handle'),
    'grpclib.client': ('grpclib', 'Channel', 'request'),
    'tornado.simple_httpclient': ("Tornado's AsyncHTTPClient", 'SimpleAsyncHTTPClient', 'fetch_impl'),
    'twisted.web._newclient': ("Twisted's Agent", 'HTTP11ClientProtocol', 'request'),
}
#: Nothing in these can be patched so that the app wouldn't notice. Who imports one is about to use it.
_IMPORTED = ('primp', 'pycurl')

_told = set()


@quiet
def _tell(client):
    if client not in _told:
        _told.add(client)
        link.send({'kind': 'unseen', 'client': client})


def _watch(owner, name, client):
    original = owner.__dict__[name]

    @like(original)
    def once(*args, **kwargs):
        __tracebackhide__ = __traceback_hide__ = True
        # That was all: the app gets its own back, unless someone else has patched it since.
        if owner.__dict__.get(name) is once:
            setattr(owner, name, original)
        _tell(client)
        return original(*args, **kwargs)
    setattr(owner, name, once)


def patch(module):
    name = module.__name__
    if name in _IMPORTED:
        _tell(name)
    elif name == 'niquests.adapters':
        for owner in ('HTTPAdapter', 'AsyncHTTPAdapter'):
            if hasattr(module, owner):
                _watch(getattr(module, owner), 'send', 'niquests')
    else:
        client, owner, method = _USED_BY[name]
        _watch(getattr(module, owner), method, client)
