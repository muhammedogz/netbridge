"""What a call belongs to, wherever in the app it is made: the request that is
being handled, and the lines of code that had a thread or a task make it.
"""
from contextvars import ContextVar

_request = ContextVar('netbridge_request', default=None)
_lines = ContextVar('netbridge_lines', default=())

#: The request, or None. It may be over: work that it has started can go on.
current = _request.get
#: The lines that started the thread or task, if it has none of its own.
origin = _lines.get


class during(object):
    """What is done in here is done for that request, and began at those lines."""

    def __init__(self, request, lines=()):
        self.request = request
        self.lines = lines

    def __enter__(self):
        self.before = _request.get(), _lines.get()
        _request.set(self.request)
        _lines.set(self.lines)

    def __exit__(self, *_):
        # Not reset(), which insists on the very context that it was set in.
        _request.set(self.before[0])
        _lines.set(self.before[1])
