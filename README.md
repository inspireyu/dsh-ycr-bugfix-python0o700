# dsh-ycr-bugfix-python0o700

DeepSeek Harness 的 **Windows** 兼容插件：修复 workspace-write 沙箱中 Python 的 os.mkdir(0o700) 切断 ACL 继承所导致的 tempfile.mkdtemp()、pip 解包与安装报 PermissionError / WinError 5 的问题；同时规避 pip 默认 HTTP 缓存触发的 CPython 空转，并让 venv 的 ensurepip 子进程也获得修复。通过 PYTHONPATH 与 sitecustomize.py 注入，不改 DSH 核心，也不放宽写入边界。

**中文** | [English](#english)

## 中文

### 功能

在 DSH 宿主进程中，把本包的 `python/` 目录放到 Python 子进程 `PYTHONPATH` 的最前面，并设置 `PYTHON_0O700_COMPAT=1`。CPython 启动时自动导入目录中的 `sitecustomize.py`，在进程内**全局改写 `os.mkdir`**：凡是 `mode == 0o700` 的调用都改用 `0o777`。Windows 对非 `0o700` 的 mode 不作 ACL 解释，于是新目录继承父目录和令牌的默认权限，而不是自带一份切断继承的显式 DACL。宿主还会在用户未显式配置 pip 缓存时设置 `PIP_NO_CACHE_DIR=1`，避免 pip 写工作区外的默认 HTTP 缓存。同一 `sitecustomize.py` 在 Python 3.12+ 还会按需包装 `venv.EnvBuilder._call_new_python`，使其 `ensurepip` 子进程重新拿到仅含本插件 hook 目录的 `PYTHONPATH`，从而加载同一 `0o700` 修复。

安装即生效，无配置项、无界面、无状态文件、无网络访问。

### 原理

1. DSH 在 Windows 的 `workspace-write` 下用写入受限令牌启动子进程。令牌的 restricting SID 包含工作区写 SID 和本次会话的临时写 SID；对象 DACL 必须授予这些 SID 才能通过写检查。
2. DSH 正常工作区（或私有临时目录）的 DACL 带有这些可继承 ACE，Low 完整性标签也可继承。普通子目录照常可写。
3. Python 3.13+（以及带同款行为的 3.12 更新版；本机 3.12.14、3.14.0 实测）在 Windows 上把 `os.mkdir(path, 0o700)` 翻译成一份显式、受保护的 DACL：只有 `SYSTEM`、`Administrators`、`OWNER RIGHTS`。`tempfile.mkdtemp()` 正是调用它，所以 pip 的 `pip-unpack-*`、`pip-install-*` 等目录不继承父目录的 DSH 写 SID；受限进程随后写入就得到 `PermissionError` / `WinError 5`。换 `TEMP`、补当前用户的 Full Control 都不能把能力 SID 加进去。
4. 本插件在子 Python 解释器启动时把 `0o700` 改成 `0o777`。Windows 随即走默认 `CreateDirectoryW` 安全路径：新目录得到父目录的可继承 ACE（以及令牌默认 DACL 里的能力 SID），同时继续继承父目录的 Low 标签。`os.mkdir`、`pathlib.Path.mkdir(mode=0o700)`、`os.makedirs(mode=0o700)` 等 Python 层调用因此一次成功，无需修改任何既有 ACL。
5. Windows 上 pip 的默认 HTTP 缓存位于 `%LOCALAPPDATA%\pip\cache`，在工作区之外。`workspace-write` 拒绝写入后，`tempfile._mkstemp_inner` 会因为 Windows 的 `os.access(..., W_OK)` 误报可写而持续重试，表现为单线程 CPU 空转。宿主在 `PIP_NO_CACHE_DIR` 与 `PIP_CACHE_DIR` 都未显式配置时注入 `PIP_NO_CACHE_DIR=1`，使 pip 跳过这一步缓存。
6. CPython 的 `venv._call_new_python()` 为保证 venv 隔离，会从子 Python 环境中删掉 `PYTHONPATH`（Python 3.12 与 3.14 都如此），因此 `ensurepip` 子进程原本不加载 `sitecustomize.py`。插件用 `sys.meta_path` 惰性观察 `venv` 的导入，包装 `EnvBuilder._call_new_python`：保留 `VIRTUAL_ENV`、`PYTHONHOME`、`cwd`、`executable` 与 `stderr` 规则，只在子进程环境中放回本插件的 hook 目录。
7. 插件不参与 DSH 的沙箱授权，也不放宽写入边界；它只是让 Python 创建目录时不再主动切断继承，并让 pip 不去写沙箱外部的默认缓存。

### 安装

要求 Windows、DSH `^0.3.0-rc.4`。在 DSH 的 **Plugins → Add plugin** 中选择本目录即可本地安装。

启用或热重载后，对之后启动的 DSH 子进程生效；此前已在运行的进程不受影响。停用或卸载插件时，宿主会恢复原有环境变量。不修改系统/用户环境变量，不写项目或 venv，也不需要管理员权限。

> 本地目录安装会在 profile 中建立指向所选目录的链接（link），不会复制运行文件。若之后可能清理或移动所选目录，请先把仓库放到稳定位置再安装，例如 `%USERPROFILE%\.dsh\plugins\dsh-ycr-bugfix-python0o700`。

### 范围与限制

- **仅 Windows**；其他平台插件只记录一条日志。
- 只覆盖 Python 层的 `os.mkdir` 调用。不覆盖 `python -S`、`python -E`、`python -I`（不加载 `site` 或不读 `PYTHONPATH`）、嵌入式解释器、`ctypes` 直接调用 `CreateDirectoryW` 等绕过 `os.mkdir` 的代码，也不覆盖非 Python 程序。
- `venv` 兼容补丁仅对 Python 3.12+ 的 CPython `venv` 生效，不覆盖 `uv`、`virtualenv` 等第三方工具。
- 只影响从已启用本插件的 DSH 宿主启动、且继承了环境的 Python 子进程。未从 DSH 启动的终端、已运行的 Python 进程不受影响。
- 仅改变新建目录的 ACL 来源，不修改已有 ACL，不改变 DSH 的读写边界；工作区外仍会被拒绝。对完全访问会话中的 DSH 子 Python 也同样生效。
- pip 缓存规避只在 `PIP_NO_CACHE_DIR`、`PIP_CACHE_DIR` 都没有显式非空值时设置 `PIP_NO_CACHE_DIR=1`；如果用户显式把 `PIP_CACHE_DIR` 指向不可写的外部目录，仍可能触发 CPython 的空转。该变量只影响 pip，不处理其他程序的缓存。
- **安全取舍**：Python 的 `0o700` 行为是对 CVE-2024-4030 的加固，使 `mkdtemp` 目录仅创建者可访问。本插件恢复 Python 3.13 之前的“继承父目录权限”语义，访问范围由父目录 ACL 决定。只应对 DSH 的受控工作区/私有临时目录使用；不要把它安装到系统 Python 全局 site-packages。
- 保留已有的 `PYTHONPATH` 条目；`sitecustomize.py` 打完补丁后会继续执行 `sys.path` 后续位置里原有的 `sitecustomize`，不遮蔽 venv/发行版自带副本。

### 目录

| 路径 | 作用 |
| --- | --- |
| `lib/index.js` | 宿主插件：仅 Windows 生效，注入并恢复子进程环境 |
| `python/sitecustomize.py` | Python 启动钩子：改写 `os.mkdir`、按需补丁 `venv` 并串联原有 `sitecustomize` |
| `cordis.patch.yml` | DSH bundle patch，注册宿主插件 |
| `locale/*.json`、`icon.svg` | 插件管理器的中英文显示信息与图标 |
| `test/` | Node + Python 回归测试 |
| `scripts/verify-dsh-restricted.mjs` | 可选的 DSH 受限沙箱实测脚本（维护者用） |

### 测试

```sh
npm test
```

使用 Node 内置测试运行器；Windows 下的用例会检查 `0o700` 与 `0o777` 的 DACL 保护标志差异、补丁是否启用、宿主环境注入与恢复（含 pip 缓存变量及显式配置不被覆盖）、`venv` 惰性补丁与子进程环境传递，以及原有 `sitecustomize` 的串联。需要 Python 3.12+（DACL 对比用例要求 3.13+），找不到 `python` 时相关用例会跳过。

`scripts/verify-dsh-restricted.mjs` 使用 DSH 自带的 Windows ACL 后端启动真实的受限令牌进程：先确认未加载钩子时 `tempfile.mkdtemp()` 在工作区和私有临时目录中都写入失败，再确认加载钩子后两者都成功；并在同一受限令牌内用 pip 做了一次本地 wheel 的 `--target` 实际安装，同时验证未加载钩子时 `python -m venv` 的 `ensurepip` 失败、加载后成功且新 venv 的 pip 可用。

本机验证结果（Windows，DSH `0.3.0-rc.4`，Python `3.14.0`，pip `25.2`）：上述受限令牌对照通过；插件启用后 DSH 子进程能看到 `PYTHONPATH`、`PYTHON_0O700_COMPAT=1` 与 `PIP_NO_CACHE_DIR=1`，`pip install --no-index --find-links ... --target ...` 退出码为 0 且目标文件就位；`python -m venv` 基线 `ensurepip` 失败、加载钩子后成功并可运行新 venv 的 pip 25.2。`venv` hook 相关单元测试在 Python `3.12.14` 与 `3.14.0` 均通过。

## English

### What it does

A **Windows** compatibility plugin for DeepSeek Harness. It fixes `os.mkdir(0o700)` cutting off ACL inheritance in the workspace-write sandbox, which makes `tempfile.mkdtemp()`, pip unpacking, and installs fail with `PermissionError` / `WinError 5`. It also avoids a CPython retry spin caused by pip's default HTTP cache and carries the same fix into venv's `ensurepip` child process. The hook is injected through `PYTHONPATH` and `sitecustomize.py` without changing DSH core or widening write boundaries.

Active once installed. No configuration, UI, state files, or network access.

### How it works

1. In `workspace-write` on Windows, DSH starts child processes with a write-restricted token. Its restricting SIDs include the workspace write SID and this session's private-temp write SID. A directory's DACL must grant those SIDs for writes to pass.
2. DSH's workspace and private temp roots already carry inheritable ACEs for those SIDs, and the Low integrity label is inherited as well. Ordinary subdirectories stay writable.
3. Python 3.13+ on Windows, as well as newer 3.12 builds with the same behavior (3.12.14 and 3.14.0 verified here), translates `os.mkdir(path, 0o700)` into an explicit, protected DACL containing only `SYSTEM`, `Administrators`, and `OWNER RIGHTS`. `tempfile.mkdtemp()` uses that call, so pip's `pip-unpack-*` and `pip-install-*` directories do not inherit DSH's capability SID. Writes from the restricted process then fail with `PermissionError` / `WinError 5`. Changing `TEMP` or adding Full Control for the current user cannot add the missing capability SID.
4. At interpreter startup the hook changes `0o700` to `0o777`. Windows then takes the default `CreateDirectoryW` security path: the directory inherits its parent's ACEs (and the token's default capability SID) while still inheriting the Low label. Python-level calls such as `os.mkdir`, `pathlib.Path.mkdir(mode=0o700)`, and `os.makedirs(mode=0o700)` succeed without editing any existing ACL.
5. pip's default HTTP cache is under `%LOCALAPPDATA%\pip\cache`, outside the workspace on Windows. When `workspace-write` denies the cache write, `tempfile._mkstemp_inner` keeps retrying because Windows `os.access(..., W_OK)` reports the directory writable, which shows up as single-thread CPU spin. The host sets `PIP_NO_CACHE_DIR=1` when neither `PIP_NO_CACHE_DIR` nor `PIP_CACHE_DIR` is explicitly configured, so pip skips that cache.
6. CPython's `venv._call_new_python()` removes `PYTHONPATH` from the child environment to keep a venv isolated (true on both Python 3.12 and 3.14), so the `ensurepip` child did not load `sitecustomize.py`. The plugin lazily observes imports of `venv` via `sys.meta_path` and wraps `EnvBuilder._call_new_python`, keeping the `VIRTUAL_ENV`, `PYTHONHOME`, `cwd`, `executable`, and `stderr` rules while putting only the plugin's hook directory back into the child's `PYTHONPATH`.
7. The plugin does not take part in DSH sandbox authorization and does not widen the write boundary; it stops Python from cutting off ACL inheritance when it creates a directory and keeps pip from writing its default cache outside the sandbox.

### Installation

Requires Windows and DSH `^0.3.0-rc.4`. In DSH, use **Plugins → Add plugin** and select this directory for a local install.

After it is enabled or hot-reloaded, newly started DSH child processes get the hook; processes already running are unaffected. Disabling or uninstalling restores the host's original environment. It does not modify system or user environment variables, write to projects or venvs, or require administrator rights.

> A local-directory install records a `link:` to the selected directory in the profile; it does not copy runtime files. If that directory may later be cleaned or moved, put the repository in a stable location first, for example `%USERPROFILE%\.dsh\plugins\dsh-ycr-bugfix-python0o700`.

### Scope and limitations

- **Windows only**; other platforms log one message and remain inactive.
- Covers Python-level `os.mkdir` calls only. It does not cover `python -S`, `python -E`, `python -I` (no `site` or no `PYTHONPATH`), embedded interpreters, code calling `CreateDirectoryW` through `ctypes` with its own security descriptor, or non-Python programs.
- The `venv` compatibility patch applies only to CPython `venv` on Python 3.12+; it does not cover `uv`, `virtualenv`, or other third-party tools.
- Applies only to Python children of an enabled DSH host that inherit its environment. Terminals not started from DSH and already-running Python processes are untouched.
- Changes only where a new directory's ACL comes from; existing ACLs and DSH write boundaries are unchanged. Writes outside the workspace are still denied. The hook is also active in Python children of a full-access DSH session.
- The pip cache workaround sets `PIP_NO_CACHE_DIR=1` only when both `PIP_NO_CACHE_DIR` and `PIP_CACHE_DIR` are absent or empty. An explicitly configured, unwritable `PIP_CACHE_DIR` can still trigger the CPython spin. The variable only affects pip, not other tools' caches.
- **Security trade-off**: Python's `0o700` behavior is a CVE-2024-4030 hardening that makes `mkdtemp` directories owner-only. This plugin restores the pre-3.13 "inherit parent permissions" behavior, so access is determined by the parent ACL. Use it only with DSH's controlled workspace/private-temp roots; do not install it globally into a system Python.
- Existing `PYTHONPATH` entries are preserved; after patching, `sitecustomize.py` delegates to any later `sitecustomize` on `sys.path` so a venv or distribution copy is not shadowed.

### Layout

| Path | Purpose |
| --- | --- |
| `lib/index.js` | Host plugin: Windows guard, injects and restores child-process environment |
| `python/sitecustomize.py` | Python startup hook: wraps `os.mkdir`, patches `venv` lazily, and chains the next `sitecustomize` |
| `cordis.patch.yml` | DSH bundle patch that registers the host plugin |
| `locale/*.json`, `icon.svg` | Plugin Manager display metadata and icon |
| `test/` | Node + Python regression tests |
| `scripts/verify-dsh-restricted.mjs` | Optional live check against DSH's restricted sandbox (maintainers) |

### Tests

```sh
npm test
```

Runs with Node's built-in test runner. On Windows the tests check the DACL protection difference between `0o700` and `0o777`, that the patch activates only with its flag, host environment injection/restore (including pip cache variables and preservation of explicit pip settings), the lazy `venv` patch and its child environment, and that an existing `sitecustomize` still executes. Requires Python 3.12+ (the DACL comparison requires 3.13+); Python-specific tests skip when no `python` is found.

`scripts/verify-dsh-restricted.mjs` launches real restricted-token processes through DSH's own Windows ACL backend: it first confirms that without the hook `tempfile.mkdtemp()` fails when writing in both the workspace and the private temp directory, then confirms that both succeed with the hook; it also performs an actual pip `--target` install of a local wheel and verifies that `python -m venv` fails in `ensurepip` without the hook, succeeds with it, and yields a working pip inside the new venv.

Verified locally (Windows, DSH `0.3.0-rc.4`, Python `3.14.0`, pip `25.2`): the restricted-token comparisons passed. With the plugin enabled, DSH child processes see `PYTHONPATH`, `PYTHON_0O700_COMPAT=1`, and `PIP_NO_CACHE_DIR=1`; `pip install --no-index --find-links ... --target ...` exits with code 0 with the target file in place; `python -m venv` fails in baseline `ensurepip` and succeeds with the hook, and pip 25.2 works inside the new venv. The venv hook tests also pass on Python `3.12.14` and `3.14.0`.

## License

MIT
