"""Programs that the app starts. One that is given a PYTHONPATH of its own, as
Pipenv, honcho and Hatch do with what stands in their settings, has netbridge
added to it. src/children.ts does the same for what a program on Node starts.
"""
import os
from functools import wraps

from . import quiet

#: The one with our sitecustomize.py.
_FOLDER = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


@quiet
def _with_ours(env):
    """The variables `env`, or those of this process, with netbridge in them. None if they are fine as they are."""
    given = os.environ if env is None else env
    value = given.get('PYTHONPATH')
    # One that was emptied or taken out stays so.
    if not value or not given.get('NETBRIDGE_PORT'):
        return None
    if any(folder and os.path.isdir(os.path.join(folder, '_netbridge')) for folder in value.split(os.pathsep)):
        return None
    return dict(given, PYTHONPATH=_FOLDER + os.pathsep + value)


def _popen(subprocess):
    init = subprocess.Popen.__init__

    @wraps(init)
    def patched_init(*args, **kwargs):
        # It can also be the twelfth without a name, but who counts that far?
        env = _with_ours(kwargs.get('env')) if len(args) < 12 else None
        if env:
            kwargs['env'] = env
        return init(*args, **kwargs)
    subprocess.Popen.__init__ = patched_init


def _exec(module):
    # Whatever else is in there to start a program calls one of these two.
    execv, execve = module.execv, module.execve

    @wraps(execv)
    def patched_execv(*args):
        env = _with_ours(None) if len(args) == 2 else None
        return execve(*args, env) if env else execv(*args)

    @wraps(execve)
    def patched_execve(*args, **kwargs):
        if len(args) == 3:
            args = (*args[:2], _with_ours(args[2]) or args[2])
        return execve(*args, **kwargs)
    module.execv, module.execve = patched_execv, patched_execve
    if execve in module.supports_fd:
        module.supports_fd.add(patched_execve)


def patch(module):
    (_exec if module is os else _popen)(module)
