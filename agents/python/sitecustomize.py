"""Loads netbridge into a Python process. Its command puts this folder into PYTHONPATH.

Python imports a module of this name whenever it starts. So this has to be
quick, and to run on every version there is, also on Python 2. In the end it
imports the sitecustomize that Python would have found without it.
"""
import os
import sys


def _netbridge_start():
    here = os.path.dirname(os.path.abspath(__file__))
    try:
        if sys.version_info >= (3, 8) and os.environ.get('NETBRIDGE_PORT'):
            import _netbridge
            _netbridge.start()
    except Exception:
        if os.environ.get('NETBRIDGE_DEBUG'):
            import traceback
            traceback.print_exc()
    # The app is not to see this folder, nor to import anything from it.
    sys.path[:] = [folder for folder in sys.path if os.path.abspath(folder) != here]
    ours = sys.modules.pop('sitecustomize', None)
    try:
        import sitecustomize  # noqa: F401
    except ImportError as error:
        if 'sitecustomize' not in str(error):
            raise
    finally:
        # Python takes it amiss if there is none after the import.
        sys.modules.setdefault('sitecustomize', ours)


_netbridge_start()
