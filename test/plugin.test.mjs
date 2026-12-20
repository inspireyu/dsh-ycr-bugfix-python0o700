import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import test from 'node:test'

import {
  HOOK_DIR,
  HOOK_FILE,
  MARKER_ENV,
  MARKER_VALUE,
  PIP_CACHE_DIR_ENV,
  PIP_NO_CACHE_ENV,
  apply,
  withPythonPath,
} from '../lib/index.js'

const IS_WINDOWS = process.platform === 'win32'
const PYTHON = process.env.PYTHON || 'python'
const PYTHON_FLAGS = ['-B', '-X', 'utf8']

function cleanEnv(overrides = {}) {
  const env = { ...process.env }
  delete env.PYTHONPATH
  delete env[MARKER_ENV]
  delete env[PIP_NO_CACHE_ENV]
  delete env[PIP_CACHE_DIR_ENV]
  env.PYTHONDONTWRITEBYTECODE = '1'
  return { ...env, ...overrides }
}

function runPython(code, env, args = []) {
  return spawnSync(PYTHON, [...PYTHON_FLAGS, '-c', code, ...args], {
    encoding: 'utf8',
    env,
    windowsHide: true,
  })
}

function probePython() {
  const result = spawnSync(
    PYTHON,
    [...PYTHON_FLAGS, '-c', 'import json,sys; print(json.dumps(list(sys.version_info[:3])))'],
    { encoding: 'utf8', env: cleanEnv(), windowsHide: true },
  )
  if (result.error || result.status !== 0) return null
  try {
    return JSON.parse(result.stdout.trim())
  } catch {
    return null
  }
}

function isDaclProtected(target) {
  const scratch = mkdtempSync(join(tmpdir(), 'dsh-ycr-acl-save-'))
  const aclFile = join(scratch, 'acl.txt')
  try {
    // icacls 自身是独立 exe，不依赖 PowerShell 模块加载。
    // /save 只保存 DACL，不保存 SACL/owner/integrity label；
    // 这里只需要 DACL 的 protected 标志。
    const result = spawnSync('icacls.exe', [target, '/save', aclFile], {
      encoding: 'utf8',
      windowsHide: true,
    })
    if (result.error || result.status !== 0) {
      throw new Error(
        `icacls /save failed for ${target}: ${result.error?.message ?? result.stderr}`,
      )
    }

    // /save 写出的是 UTF-16LE：第一行通常是相对路径，第二行是 SDDL。
    // 不要用 utf8 读取，否则会得到 NUL 字符。
    const text = readFileSync(aclFile, 'utf16le')
    const sddl = text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => /^D:[A-Z]*\(/.test(line))
    if (sddl === undefined) {
      throw new Error(`No DACL SDDL returned by icacls for ${target}`)
    }

    // D:P(...) 中的 P = SE_DACL_PROTECTED，
    // 等价于 Get-Acl 的 AreAccessRulesProtected。
    const flags = sddl.slice(2, sddl.indexOf('('))
    return flags.includes('P')
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}

function removeTree(target) {
  rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
}

test('bundle declares a host plugin with its Python hook packaged', () => {
  assert.equal(existsSync(HOOK_FILE), true)
  assert.match(HOOK_DIR.replaceAll('\\', '/'), /\/python$/)
})

test('withPythonPath prepends the hook and preserves the existing value', { skip: !IS_WINDOWS }, () => {
  assert.equal(withPythonPath(undefined), HOOK_DIR)
  assert.equal(withPythonPath(''), HOOK_DIR)

  const existing = 'C:\\existing-python-path;'
  assert.equal(withPythonPath(existing), HOOK_DIR + delimiter + existing)
  assert.equal(withPythonPath(HOOK_DIR + delimiter + existing), HOOK_DIR + delimiter + existing)
})

test('host apply injects child environment and restores it on dispose', { skip: !IS_WINDOWS }, () => {
  const savedPythonPath = process.env.PYTHONPATH
  const savedMarker = process.env[MARKER_ENV]
  const savedPipNoCache = process.env[PIP_NO_CACHE_ENV]
  const savedPipCacheDir = process.env[PIP_CACHE_DIR_ENV]
  try {
    process.env.PYTHONPATH = 'C:\\preexisting-python-path'
    delete process.env[MARKER_ENV]
    delete process.env[PIP_NO_CACHE_ENV]
    delete process.env[PIP_CACHE_DIR_ENV]

    let dispose
    const logs = []
    apply({
      logger: { info: (message) => logs.push(message), warn: (message) => logs.push(message) },
      effect: (callback) => {
        dispose = callback()
      },
    })

    assert.equal(
      process.env.PYTHONPATH,
      HOOK_DIR + delimiter + 'C:\\preexisting-python-path',
    )
    assert.equal(process.env[MARKER_ENV], MARKER_VALUE)
    assert.equal(process.env[PIP_NO_CACHE_ENV], '1')
    assert.equal(process.env[PIP_CACHE_DIR_ENV], undefined)
    assert.equal(typeof dispose, 'function')

    dispose()
    assert.equal(process.env.PYTHONPATH, 'C:\\preexisting-python-path')
    assert.equal(process.env[MARKER_ENV], undefined)
    assert.equal(process.env[PIP_NO_CACHE_ENV], undefined)
    assert.equal(process.env[PIP_CACHE_DIR_ENV], undefined)
  } finally {
    if (savedPythonPath === undefined) delete process.env.PYTHONPATH
    else process.env.PYTHONPATH = savedPythonPath
    if (savedMarker === undefined) delete process.env[MARKER_ENV]
    else process.env[MARKER_ENV] = savedMarker
    if (savedPipNoCache === undefined) delete process.env[PIP_NO_CACHE_ENV]
    else process.env[PIP_NO_CACHE_ENV] = savedPipNoCache
    if (savedPipCacheDir === undefined) delete process.env[PIP_CACHE_DIR_ENV]
    else process.env[PIP_CACHE_DIR_ENV] = savedPipCacheDir
  }
})

test('host apply preserves explicit pip cache configuration', { skip: !IS_WINDOWS }, () => {
  const savedPythonPath = process.env.PYTHONPATH
  const savedMarker = process.env[MARKER_ENV]
  const savedPipNoCache = process.env[PIP_NO_CACHE_ENV]
  const savedPipCacheDir = process.env[PIP_CACHE_DIR_ENV]
  const makeContext = () => {
    let dispose
    const logs = []
    apply({
      logger: { info: (message) => logs.push(message), warn: (message) => logs.push(message) },
      effect: (callback) => {
        dispose = callback()
      },
    })
    return () => dispose()
  }
  try {
    process.env.PYTHONPATH = 'C:\\preexisting-python-path'
    delete process.env[MARKER_ENV]

    process.env[PIP_NO_CACHE_ENV] = '0'
    delete process.env[PIP_CACHE_DIR_ENV]
    let dispose = makeContext()
    assert.equal(process.env[PIP_NO_CACHE_ENV], '0')
    assert.equal(process.env[PIP_CACHE_DIR_ENV], undefined)
    dispose()
    assert.equal(process.env[PIP_NO_CACHE_ENV], '0')

    delete process.env[PIP_NO_CACHE_ENV]
    process.env[PIP_CACHE_DIR_ENV] = 'C:\\preexisting-pip-cache'
    dispose = makeContext()
    assert.equal(process.env[PIP_NO_CACHE_ENV], undefined)
    assert.equal(process.env[PIP_CACHE_DIR_ENV], 'C:\\preexisting-pip-cache')
    dispose()
    assert.equal(process.env[PIP_NO_CACHE_ENV], undefined)
    assert.equal(process.env[PIP_CACHE_DIR_ENV], 'C:\\preexisting-pip-cache')
  } finally {
    if (savedPythonPath === undefined) delete process.env.PYTHONPATH
    else process.env.PYTHONPATH = savedPythonPath
    if (savedMarker === undefined) delete process.env[MARKER_ENV]
    else process.env[MARKER_ENV] = savedMarker
    if (savedPipNoCache === undefined) delete process.env[PIP_NO_CACHE_ENV]
    else process.env[PIP_NO_CACHE_ENV] = savedPipNoCache
    if (savedPipCacheDir === undefined) delete process.env[PIP_CACHE_DIR_ENV]
    else process.env[PIP_CACHE_DIR_ENV] = savedPipCacheDir
  }
})

test('Python hook activates only on Windows with the flag set', async (t) => {
  if (!IS_WINDOWS) return t.skip('Windows-only behavior')
  const version = probePython()
  if (version === null) return t.skip('Python is not available')

  const code = [
    'import json, os, sys',
    'print(json.dumps({',
    '  "patched": bool(getattr(os.mkdir, "__dsh_ycr_0o700_compat__", False)),',
    '  "version": list(sys.version_info[:3]),',
    '}))',
  ].join('\n')

  const active = runPython(code, cleanEnv({ PYTHONPATH: HOOK_DIR, [MARKER_ENV]: MARKER_VALUE }))
  assert.equal(active.status, 0, active.stderr)
  const activeResult = JSON.parse(active.stdout.trim())
  assert.equal(activeResult.patched, true)
  assert.deepEqual(activeResult.version, version)

  const unflagged = runPython(code, cleanEnv({ PYTHONPATH: HOOK_DIR }))
  assert.equal(unflagged.status, 0, unflagged.stderr)
  assert.equal(JSON.parse(unflagged.stdout.trim()).patched, false)
})

test('venv hook is installed lazily and only with the flag set', async (t) => {
  if (!IS_WINDOWS) return t.skip('Windows-only behavior')
  const version = probePython()
  if (version === null) return t.skip('Python is not available')
  if (version[0] < 3 || (version[0] === 3 && version[1] < 12)) {
    return t.skip('venv compatibility is enabled on Python 3.12+')
  }

  const code = [
    'import json, sys, venv',
    'print(json.dumps({',
    '  "hooked": bool(getattr(venv.EnvBuilder._call_new_python, "__dsh_ycr_venv_hook__", False)),',
    '  "finder": any(type(f).__name__ == "_VenvImportHook" for f in sys.meta_path),',
    '}))',
  ].join('\n')

  const active = runPython(code, cleanEnv({ PYTHONPATH: HOOK_DIR, [MARKER_ENV]: MARKER_VALUE }))
  assert.equal(active.status, 0, active.stderr)
  assert.deepEqual(JSON.parse(active.stdout.trim()), { hooked: true, finder: true })

  const unflagged = runPython(code, cleanEnv({ PYTHONPATH: HOOK_DIR }))
  assert.equal(unflagged.status, 0, unflagged.stderr)
  assert.deepEqual(JSON.parse(unflagged.stdout.trim()), { hooked: false, finder: false })
})

test('venv helper passes the hook directory to its child Python', async (t) => {
  if (!IS_WINDOWS) return t.skip('Windows-only behavior')
  const version = probePython()
  if (version === null) return t.skip('Python is not available')
  if (version[0] < 3 || (version[0] === 3 && version[1] < 12)) {
    return t.skip('venv compatibility is enabled on Python 3.12+')
  }

  const root = mkdtempSync(join(tmpdir(), 'dsh-ycr-venv-hook-'))
  const code = [
    'import json, os, sys, types, venv',
    'root, sentinel = sys.argv[1], sys.argv[2]',
    'child = """import json, os, pathlib, sys',
    'pathlib.Path(sys.argv[1]).write_text(json.dumps({',
    '    "pythonpath": os.environ.get("PYTHONPATH"),',
    '    "marker": os.environ.get("PYTHON_0O700_COMPAT"),',
    '    "patched": bool(getattr(os.mkdir, "__dsh_ycr_0o700_compat__", False)),',
    '}), encoding="utf-8")"""',
    'context = types.SimpleNamespace(env_exec_cmd=sys.executable, env_dir=root)',
    'venv.EnvBuilder(with_pip=False)._call_new_python(context, "-B", "-c", child, sentinel)',
    'print(json.dumps(json.loads(open(sentinel, encoding="utf-8").read())))',
  ].join('\n')

  try {
    const sentinel = join(root, 'probe.json')
    const result = runPython(
      code,
      cleanEnv({ PYTHONPATH: HOOK_DIR, [MARKER_ENV]: MARKER_VALUE }),
      [root, sentinel],
    )
    assert.equal(result.status, 0, result.stderr)
    const observed = JSON.parse(result.stdout.trim())
    assert.equal(observed.marker, MARKER_VALUE)
    assert.equal(observed.patched, true)
    assert.equal(
      observed.pythonpath.toLowerCase().replaceAll('/', '\\').replace(/\\+$/, ''),
      HOOK_DIR.toLowerCase().replaceAll('/', '\\').replace(/\\+$/, ''),
    )
  } finally {
    removeTree(root)
  }
})

test('patched mkdtemp inherits parent DACL; unpatched 0o700 stays protected', async (t) => {
  if (!IS_WINDOWS) return t.skip('Windows-only behavior')
  const version = probePython()
  if (version === null) return t.skip('Python is not available')
  if (version[0] < 3 || (version[0] === 3 && version[1] < 13)) {
    return t.skip('0o700 DACL special handling starts in Python 3.13')
  }

  const root = mkdtempSync(join(tmpdir(), 'dsh-ycr-0o700-test-'))
  const code = [
    'import json, os, pathlib, sys, tempfile',
    'root, label = sys.argv[1], sys.argv[2]',
    'd = tempfile.mkdtemp(prefix=label + "-", dir=root)',
    'with open(os.path.join(d, "probe.txt"), "w", encoding="utf-8") as fh:',
    '    fh.write("ok")',
    'with tempfile.TemporaryDirectory(prefix="td-", dir=d) as td:',
    '    with open(os.path.join(td, "nested.txt"), "w", encoding="utf-8") as fh:',
    '        fh.write("ok")',
    'os.makedirs(os.path.join(d, "makedirs", "child"), mode=0o700)',
    'pathlib.Path(d, "pathlib-mode").mkdir(mode=0o700)',
    'print(json.dumps({"dir": d, "patched": bool(getattr(os.mkdir, "__dsh_ycr_0o700_compat__", False))}))',
  ].join('\n')

  try {
    const baseline = runPython(code, cleanEnv(), [root, 'baseline'])
    assert.equal(baseline.status, 0, baseline.stderr)
    const baselineResult = JSON.parse(baseline.stdout.trim())
    assert.equal(baselineResult.patched, false)

    const patched = runPython(
      code,
      cleanEnv({ PYTHONPATH: HOOK_DIR, [MARKER_ENV]: MARKER_VALUE }),
      [root, 'patched'],
    )
    assert.equal(patched.status, 0, patched.stderr)
    const patchedResult = JSON.parse(patched.stdout.trim())
    assert.equal(patchedResult.patched, true)

    assert.equal(existsSync(join(patchedResult.dir, 'probe.txt')), true)
    assert.equal(isDaclProtected(baselineResult.dir), true)
    assert.equal(isDaclProtected(patchedResult.dir), false)
    assert.equal(isDaclProtected(join(patchedResult.dir, 'makedirs', 'child')), false)
    assert.equal(isDaclProtected(join(patchedResult.dir, 'pathlib-mode')), false)
  } finally {
    removeTree(root)
  }
})

test('a later sitecustomize on sys.path still runs after the hook', async (t) => {
  if (!IS_WINDOWS) return t.skip('Windows-only behavior')
  if (probePython() === null) return t.skip('Python is not available')

  const fixture = mkdtempSync(join(tmpdir(), 'dsh-ycr-sitecustomize-'))
  try {
    writeFileSync(
      join(fixture, 'sitecustomize.py'),
      [
        'import builtins, os',
        'builtins.__YCR_SECOND_SITECUSTOMIZE__ = True',
        'builtins.__YCR_SECOND_SAW_PATCH__ = bool(getattr(os.mkdir, "__dsh_ycr_0o700_compat__", False))',
        '',
      ].join('\n'),
    )
    const code = [
      'import builtins, json, os',
      'print(json.dumps({',
      '  "secondRan": bool(getattr(builtins, "__YCR_SECOND_SITECUSTOMIZE__", False)),',
      '  "secondSawPatch": bool(getattr(builtins, "__YCR_SECOND_SAW_PATCH__", False)),',
      '  "patched": bool(getattr(os.mkdir, "__dsh_ycr_0o700_compat__", False)),',
      '}))',
    ].join('\n')
    const result = runPython(
      code,
      cleanEnv({
        PYTHONPATH: HOOK_DIR + delimiter + fixture,
        [MARKER_ENV]: MARKER_VALUE,
      }),
    )
    assert.equal(result.status, 0, result.stderr)
    assert.deepEqual(JSON.parse(result.stdout.trim()), {
      secondRan: true,
      secondSawPatch: true,
      patched: true,
    })
  } finally {
    removeTree(fixture)
  }
})
