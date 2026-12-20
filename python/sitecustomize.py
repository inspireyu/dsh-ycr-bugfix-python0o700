"""DSH Python 0o700 compatibility hook.

CPython imports this module from the directory that dsh-ycr-bugfix-python0o700
prepends to PYTHONPATH. On Windows with PYTHON_0O700_COMPAT=1, replace
``os.mkdir(path, 0o700)`` with an ordinary create so Windows gives the new
directory the default, inheritable security descriptor instead of an explicit
owner-only DACL.
"""

from __future__ import annotations

import importlib.machinery
import importlib.util
import os
import sys

_FLAG_NAME = "PYTHON_0O700_COMPAT"
_FLAG_VALUE = "1"
_WRAPPER_MARK = "__dsh_ycr_0o700_compat__"
_ORIGINAL_ATTR = "__dsh_ycr_original_mkdir__"


def _install_mkdir_compat() -> None:
    """Make every os.mkdir(..., 0o700) call on Windows use the default ACL."""
    original = os.mkdir
    if getattr(original, _WRAPPER_MARK, False):
        return

    def mkdir(path, mode=0o777, *, dir_fd=None):
        if mode == 0o700:
            mode = 0o777
        return original(path, mode, dir_fd=dir_fd)

    mkdir.__name__ = "mkdir"
    mkdir.__qualname__ = "mkdir"
    mkdir.__doc__ = getattr(original, "__doc__", None)
    setattr(mkdir, _WRAPPER_MARK, True)
    setattr(mkdir, _ORIGINAL_ATTR, original)
    os.mkdir = mkdir


def _run_next_sitecustomize() -> None:
    """Delegate to the next sitecustomize on sys.path, if one exists.

    site imports only the first module named sitecustomize. Loading ours from
    PYTHONPATH must not hide a copy that belongs to a venv or the stdlib.
    """
    hook_dir = os.path.dirname(os.path.realpath(__file__))
    search_path = []
    for entry in sys.path:
        if isinstance(entry, str):
            try:
                resolved = os.path.realpath(entry or os.getcwd())
                if os.path.normcase(resolved) == os.path.normcase(hook_dir):
                    continue
            except (OSError, TypeError, ValueError):
                pass
        search_path.append(entry)

    spec = importlib.machinery.PathFinder.find_spec("sitecustomize", search_path)
    if spec is None or spec.loader is None:
        return
    origin = getattr(spec, "origin", None)
    if origin and os.path.normcase(os.path.realpath(origin)) == os.path.normcase(
        os.path.realpath(__file__)
    ):
        return

    module = importlib.util.module_from_spec(spec)
    previous = sys.modules.get("sitecustomize")
    sys.modules["sitecustomize"] = module
    try:
        spec.loader.exec_module(module)
    except BaseException:
        if previous is None:
            sys.modules.pop("sitecustomize", None)
        else:
            sys.modules["sitecustomize"] = previous
        raise


if sys.platform == "win32" and os.environ.get(_FLAG_NAME) == _FLAG_VALUE:
    _install_mkdir_compat()

_run_next_sitecustomize()
