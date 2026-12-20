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
_VENV_HOOK_MARK = "__dsh_ycr_venv_hook__"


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


def _patch_venv_module(module) -> None:
    """Keep our hook in the environment of venv's child Python commands.

    CPython's venv removes PYTHONPATH before running ensurepip so user paths
    cannot override venv resolution. Re-add only this hook's directory; the
    other venv environment rules stay unchanged.
    """
    cls = getattr(module, "EnvBuilder", None)
    if cls is None:
        return
    original = getattr(cls, "_call_new_python", None)
    if original is None or getattr(original, _VENV_HOOK_MARK, False):
        return
    hook_dir = os.path.dirname(os.path.realpath(__file__))

    def call_new_python(self, context, *py_args, **kwargs):
        import subprocess

        env = os.environ.copy()
        env["VIRTUAL_ENV"] = context.env_dir
        env.pop("PYTHONHOME", None)
        env["PYTHONPATH"] = hook_dir
        options = dict(kwargs)
        options.pop("env", None)
        options.pop("cwd", None)
        options.pop("executable", None)
        subprocess.check_output(
            [context.env_exec_cmd, *py_args],
            env=env,
            cwd=context.env_dir,
            executable=context.env_exec_cmd,
            **options,
        )

    call_new_python.__name__ = getattr(original, "__name__", "_call_new_python")
    call_new_python.__doc__ = getattr(original, "__doc__", None)
    setattr(call_new_python, _VENV_HOOK_MARK, True)
    cls._call_new_python = call_new_python


class _VenvLoader:
    """Wrap venv's loader so EnvBuilder is patched as soon as it is imported."""

    def __init__(self, loader):
        self._loader = loader

    def create_module(self, spec):
        create = getattr(self._loader, "create_module", None)
        if create is None:
            return None
        return create(spec)

    def exec_module(self, module):
        self._loader.exec_module(module)
        _patch_venv_module(module)

    def __getattr__(self, name):
        return getattr(self._loader, name)


class _VenvImportHook:
    """Lazily patch CPython's venv module without importing it at startup."""

    def __init__(self):
        self._finding = False

    def find_spec(self, fullname, path=None, target=None):
        if fullname != "venv" or self._finding:
            return None
        self._finding = True
        try:
            spec = importlib.machinery.PathFinder.find_spec(fullname, path, target)
        finally:
            self._finding = False
        if spec is None or spec.loader is None:
            return spec
        spec.loader = _VenvLoader(spec.loader)
        return spec


def _install_venv_compat() -> None:
    """Patch venv lazily for Python versions affected by the 0o700 DACL."""
    if sys.version_info < (3, 12):
        return
    module = sys.modules.get("venv")
    if module is not None:
        _patch_venv_module(module)
        return
    if any(isinstance(finder, _VenvImportHook) for finder in sys.meta_path):
        return
    sys.meta_path.insert(0, _VenvImportHook())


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
    _install_venv_compat()

_run_next_sitecustomize()
