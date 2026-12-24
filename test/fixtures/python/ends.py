"""Makes a call, and then ends in the way that is asked for: python ends.py <way>"""
import atexit
import os
import signal
import sys
import threading
import time

ORIGIN = os.environ['ORIGIN']


def call(name):
    return urllib.request.urlopen('%s/json?%s' % (ORIGIN, name)).read()


# This runs after all that is registered later. `logging` has one like it.
if 'with_a_call_at_the_end' in sys.argv:
    atexit.register(call, 'at-the-very-end')

import urllib.request  # noqa: E402


def by_an_error():
    raise ValueError('not handled')


def by_exit():
    sys.exit(5)


def by_a_text():
    sys.exit('good bye')


def at_once():
    os._exit(3)


def by_ctrl_c():
    raise KeyboardInterrupt


def by_a_signal():
    os.kill(os.getpid(), signal.SIGTERM)
    time.sleep(10)


def by_a_crash():
    signal.signal(signal.SIGSEGV, signal.SIG_DFL)
    os.kill(os.getpid(), signal.SIGSEGV)
    time.sleep(10)


def with_a_call_at_the_end():
    atexit.register(call, 'at-the-end')


def with_a_call_that_goes_on():
    answered = threading.Event()

    def go_on():
        response = urllib.request.urlopen(ORIGIN + '/slow?goes-on')
        answered.set()
        response.read()
    threading.Thread(target=go_on, daemon=True).start()
    answered.wait(30)


def with_children():
    """Which are copies of this process, or start anew."""
    import multiprocessing
    for method in multiprocessing.get_all_start_methods():
        process = multiprocessing.get_context(method).Process(target=call, args=(method,))
        process.start()
        process.join()
        print(method, process.exitcode)
    if hasattr(os, 'fork'):
        pid = os.fork()
        call('child' if pid == 0 else 'parent')
        if pid:
            print(os.waitpid(pid, 0)[1])


if __name__ == '__main__':
    call('before')
    globals()[sys.argv[1]]()
