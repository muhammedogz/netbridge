"""A request on a connection and the response to it, from the bytes that go over
that connection. Clients differ in how they send and read, but not in those.
"""
from . import quiet, wire
from .calls import Call
from .mocks import action_of, headers_for_collector, path_of, rule_for

#: Where the object that stands for a connection has its exchange.
NAME = '_netbridge'

#: What an exchange is at: the request, waiting for the response, its body, nothing more.
REQUEST, RESPONSE, BODY, OVER = range(4)


class Exchange(object):
    def __init__(self, method, url):
        self.method = method
        self.url = url
        self.rule = rule_for(method, url)
        #: Whether a rule keeps the request from the real backend.
        self.diverted = self.rule is not None and action_of(self.rule) != 'delay'
        self.call = None
        self.at = REQUEST
        #: The header blocks, as long as there is more to come of them.
        self.request_head = b''
        self.response_head = b''
        #: What takes the sizes out of a body in chunks.
        self.request_chunks = None
        self.response_chunks = None
        #: Bytes that the response still has, if it says how many.
        self.left = None
        #: Whether any of its body has come.
        self.has_body = False
        #: Whether the server has closed the connection.
        self.is_cut_off = False

    @quiet
    def begin(self, headers):
        self.call = Call(self.method, self.url, headers, self.rule)

    # The request

    @quiet
    def sent(self, data):
        """Look at bytes of the request. Returns what to send in their place, if anything."""
        if self.request_head is None:
            self.sent_body(data)
            return None
        self.request_head += data
        end = wire.after_headers(self.request_head)
        if end is None:
            return None
        headers, body = wire.header_pairs(self.request_head[:end]), self.request_head[end:]
        self.request_head = None
        self.request_chunks = wire.Dechunker() if wire.is_chunked(headers) else None
        if self.call:
            self.call.request_headers(headers)
        else:
            self.begin(headers)
        self.sent_body(body)
        return self.for_collector(headers) + body if self.diverted else None

    @quiet
    def sent_body(self, data):
        self.call.request_body(self.request_chunks.feed(bytes(data)) if self.request_chunks else data)

    def for_collector(self, headers):
        """The header block that asks the collector for the answer a rule has."""
        lines = ['{} {} HTTP/1.1'.format(self.method, path_of(self.rule)).encode('latin-1')]
        lines += [b'%b: %b' % header for header in headers_for_collector(headers)]
        return b'\r\n'.join(lines + [b'', b''])

    # The response

    @quiet
    def answered(self, status, reason, headers, length, chunked=False):
        """The client has read the headers. Without a length, the body ends when the connection does."""
        head = self.response_head
        self.response_head = b''
        end = wire.after_headers(head)
        # Clients skip those that only tell to wait for another.
        while end and head[9:12] != b'%d' % status:
            head = head[end:]
            end = wire.after_headers(head)
        if not self.call:
            self.begin(())
        self.call.response(status, reason, headers)
        self.at = BODY
        self.left = length
        self.response_chunks = wire.Dechunker() if chunked else None
        if length == 0 or status == 101:
            self.end()
        elif end:
            self.received(head[end:])
        if self.is_cut_off:
            self.cut_off()

    @quiet
    def received(self, data):
        """Look at bytes that came in."""
        if self.at == OVER or not len(data):
            return
        if self.at != BODY:
            self.response_head += data
            return
        self.has_body = True
        if self.response_chunks:
            self.call.response_body(self.response_chunks.feed(bytes(data)))
            if self.response_chunks.done:
                self.end()
        elif self.left:
            self.call.response_body(data[:self.left])
            self.left = max(0, self.left - len(data))
            if self.left == 0:
                self.end()
        else:
            self.call.response_body(data)

    # The end

    def end(self, cancelled=False):
        self.at = OVER
        self.call.end(cancelled)

    @quiet
    def failed(self, error):
        """The app gets this error."""
        if self.at == OVER:
            return
        self.at = OVER
        if self.call:
            self.call.fail(error)

    @quiet
    def cut_off(self):
        """The server closed the connection."""
        self.is_cut_off = True
        if self.at == BODY:
            if self.response_chunks or self.left:
                self.failed('the connection closed before the response was complete')
            else:
                self.end()

    @quiet
    def dropped(self):
        """The app has no more use for the connection."""
        if self.at == BODY:
            self.end(cancelled=self.has_body)
