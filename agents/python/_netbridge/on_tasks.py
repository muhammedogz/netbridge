"""Threads, pools of them, and tasks: what the app has others do for it.

A thread knows nothing of the one that started it, so it is told here for which
request it works. And when it only runs a function of some package, as in
`pool.submit(requests.get, url)`, no line of the app is on its stack. Then the
line that handed the function over is the one that made the call.
"""
from functools import partial, wraps

from . import quiet
from .calls import app_lines, is_of_app
from .context import current, during


def _lines_for(functions):
    """The lines to remember with functions or coroutines that will be run, if one of them doesn't show any itself."""
    for function in functions:
        while isinstance(function, partial):
            function = function.func
        code = getattr(function, 'cr_code', None) or getattr(function, '__code__', None)
        if not code or not is_of_app(code):
            return app_lines(guests=False)
    return ()


_lines_for = quiet(_lines_for, ())


def _carried(function, shown=None):
    """A function that does the same, for the request and from the lines of now. `shown`: what it only calls."""
    request, lines = current(), _lines_for([shown or function])
    if request is None and not lines:
        return function

    # The names in here are none of the app's, whatever it hands over.
    def run(*args, **kwargs):
        __tracebackhide__ = __traceback_hide__ = True
        with during(request, lines):
            return function(*args, **kwargs)
    return run


@quiet
def _carry_into(thread):
    target = getattr(thread, '_target', None)
    # The threads of a pool outlive the request, and work for others too.
    if getattr(target, '__module__', '') == 'concurrent.futures.thread':
        return
    own = thread.__dict__.get('run')
    run = thread.run
    carried = _carried(run, target)
    if carried is run:
        return

    def patched_run():
        __tracebackhide__ = __traceback_hide__ = True
        # From here on the thread is as the app made it.
        if own is None:
            del thread.run
        else:
            thread.run = own
        carried()
    thread.run = patched_run


def _threads(threading):
    start = threading.Thread.start

    @wraps(start)
    def patched_start(self):
        _carry_into(self)
        return start(self)
    threading.Thread.start = patched_start


def _pools(module):
    submit = module.ThreadPoolExecutor.submit

    @wraps(submit)
    def patched_submit(*args, **kwargs):
        if len(args) > 1:
            args = (args[0], _carried(args[1]), *args[2:])
        return submit(*args, **kwargs)
    module.ThreadPoolExecutor.submit = patched_submit


def _starts_tasks(owner, name):
    """A task gets a copy of the context as it is when it starts."""
    function = getattr(owner, name)

    @wraps(function)
    def patched(*args, **kwargs):
        lines = _lines_for([arg for arg in args if hasattr(arg, 'cr_code')])
        if not lines:
            return function(*args, **kwargs)
        with during(current(), lines):
            return function(*args, **kwargs)
    setattr(owner, name, patched)


def _starts_thread(module, name):
    """And so does what a task has a thread do."""
    function = getattr(module, name)

    @wraps(function)
    async def patched(*args, **kwargs):
        __tracebackhide__ = __traceback_hide__ = True
        with during(current(), _lines_for(args[:1])):
            return await function(*args, **kwargs)
    setattr(module, name, patched)


def _tasks(module):
    for name in ('gather', 'create_task', 'ensure_future'):
        _starts_tasks(module, name)


_PATCHES = {
    'threading': _threads,
    'concurrent.futures.thread': _pools,
    'asyncio.tasks': _tasks,
    'asyncio.taskgroups': lambda module: _starts_tasks(module.TaskGroup, 'create_task'),
    'asyncio.threads': lambda module: _starts_thread(module, 'to_thread'),
    'anyio.to_thread': lambda module: _starts_thread(module, 'run_sync'),
}


def patch(module):
    _PATCHES[module.__name__](module)
