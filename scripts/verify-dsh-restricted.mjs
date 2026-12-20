#!/usr/bin/env node
/**
 * Live verification against the installed DSH Windows ACL sandbox backend.
 *
 * Run after installing and enabling this bundle, using a Node-compatible
 * runtime that can read the DSH installation. A source launch can use
 * `node scripts/verify-dsh-restricted.mjs`; a packaged Desktop launch uses
 * DSH_NODE_EXECUTABLE with ELECTRON_RUN_AS_NODE=1.
 *
 * Requires DSH_INSTALL_DIR (provided by DSH shells) and an installed
 * @deepseek-ai/dsh-sandbox-windows-acl. This intentionally uses a DSH-internal
 * class, so it is a maintainer smoke test rather than part of `npm test`.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

if (process.platform !== 'win32') {
  console.error('This verification is Windows-only.')
  process.exit(2)
}
if (!process.env.DSH_INSTALL_DIR) {
  console.error('DSH_INSTALL_DIR is not set. Run this from a DSH shell.')
  process.exit(2)
}

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const hookDir = join(repoRoot, 'python')
const marker = 'PYTHON_0O700_COMPAT'
const dshPackages = dirname(process.env.DSH_INSTALL_DIR)
const aclEntry = join(dshPackages, 'dsh-sandbox-windows-acl', 'lib', 'index.js')
let dshVersion = null
try {
  dshVersion = JSON.parse(readFileSync(join(process.env.DSH_INSTALL_DIR, 'package.json'), 'utf8')).version
} catch {
  // The version is informative only.
}
if (!existsSync(aclEntry)) {
  console.error(`DSH sandbox backend is not available at ${aclEntry}`)
  process.exit(2)
}
const { AclSandbox, tempWriteSid, workspaceWriteSid } = await import(
  pathToFileURL(aclEntry).href
)

const python = process.env.PYTHON || 'python'
const probe = spawnSync(python, ['-B', '-c', 'import sys; print(sys.executable)'], {
  encoding: 'utf8',
  windowsHide: true,
})
if (probe.status !== 0) {
  console.error(`Python is not available: ${probe.error?.message ?? probe.stderr}`)
  process.exit(2)
}
const pythonExe = probe.stdout.trim().split(/\r?\n/).at(-1)

const base = mkdtempSync(join(tmpdir(), 'dsh-ycr-acl-e2e-'))
const workspace = join(base, 'workspace')
const tempRoot = join(base, 'temp')
mkdirSync(workspace)
mkdirSync(tempRoot)

const savedPythonPath = process.env.PYTHONPATH
const savedMarker = process.env[marker]
const savedTemp = process.env.TEMP
const savedTmp = process.env.TMP

function withoutHook(value) {
  if (typeof value !== 'string' || value.length === 0) return undefined
  const kept = value
    .split(delimiter)
    .filter((entry) => entry.replaceAll('/', '\\').replace(/\\+$/, '').toLowerCase()
      !== hookDir.replaceAll('/', '\\').replace(/\\+$/, '').toLowerCase())
  return kept.length > 0 ? kept.join(delimiter) : undefined
}

function setHook(active) {
  const existing = withoutHook(savedPythonPath)
  if (active) {
    process.env.PYTHONPATH = existing === undefined ? hookDir : hookDir + delimiter + existing
    process.env[marker] = '1'
  } else {
    if (existing === undefined) delete process.env.PYTHONPATH
    else process.env.PYTHONPATH = existing
    delete process.env[marker]
  }
}

const childCode = `
import json, os, sys, tempfile
workspace, temp_root, label = sys.argv[1:4]
result = {"label": label, "patched": bool(getattr(os.mkdir, "__dsh_ycr_0o700_compat__", False)), "cases": {}}
for name, base in (("workspace", workspace), ("temp", temp_root)):
    try:
        d = tempfile.mkdtemp(prefix=label + "-", dir=base)
        with open(os.path.join(d, "probe.txt"), "w", encoding="utf-8") as fh:
            fh.write("ok")
        os.remove(os.path.join(d, "probe.txt"))
        os.rmdir(d)
        result["cases"][name] = {"ok": True}
    except Exception as exc:
        result["cases"][name] = {"ok": False, "error": type(exc).__name__ + ": " + str(exc)}
print("RESULT " + json.dumps(result))
`

const wheelCode = [
  'import base64, hashlib, os, sys, zipfile',
  'root = sys.argv[1]',
  'os.makedirs(root, exist_ok=True)',
  'wheel = os.path.join(root, "dsh_ycr_probe-0.0.1-py3-none-any.whl")',
  'dist = "dsh_ycr_probe-0.0.1.dist-info"',
  'files = {',
  '    "dsh_ycr_probe/__init__.py": b"VALUE = 1\\n",',
  '    dist + "/METADATA": b"Metadata-Version: 2.1\\nName: dsh-ycr-probe\\nVersion: 0.0.1\\nSummary: DSH ACL probe\\n",',
  '    dist + "/WHEEL": b"Wheel-Version: 1.0\\nGenerator: dsh-ycr-probe\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n",',
  '}',
  'lines = []',
  'for path, data in files.items():',
  '    digest = base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(b"=").decode("ascii")',
  '    lines.append(path + ",sha256=" + digest + "," + str(len(data)))',
  'lines.append(dist + "/RECORD,,")',
  'files[dist + "/RECORD"] = ("\\n".join(lines) + "\\n").encode("utf-8")',
  'with zipfile.ZipFile(wheel, "w", zipfile.ZIP_DEFLATED) as z:',
  '    for path, data in files.items():',
  '        z.writestr(path, data)',
  'print(wheel)',
].join('\n')

const sandbox = new AclSandbox({
  writableDirs: [workspace],
  tempDir: tempRoot,
  writeSid: workspaceWriteSid(workspace),
  tempWriteSid: tempWriteSid(tempRoot),
  mode: 'workspace-write',
})

let baseline
let patched
let pip
let venvBaseline
let venvPatched
try {
  await sandbox.init()

  const wheelhouse = join(base, 'wheelhouse')
  const wheelBuild = spawnSync(pythonExe, ['-B', '-c', wheelCode, wheelhouse], {
    encoding: 'utf8',
    windowsHide: true,
  })
  if (wheelBuild.status !== 0) throw new Error(`Could not build probe wheel: ${wheelBuild.stderr}`)

  setHook(false)
  const baselineChild = sandbox.spawn({
    command: pythonExe,
    args: ['-B', '-X', 'utf8', '-c', childCode, workspace, tempRoot, 'baseline'],
    cwd: workspace,
  })
  const baselineResult = await baselineChild.wait()
  baseline = {
    exitCode: baselineResult.exitCode,
    stderr: baselineResult.stderr.toString('utf8').trim(),
    output: JSON.parse(
      baselineResult.stdout.toString('utf8').split(/\r?\n/).find((line) => line.startsWith('RESULT ')).slice(7),
    ),
  }

  setHook(true)
  const patchedChild = sandbox.spawn({
    command: pythonExe,
    args: ['-B', '-X', 'utf8', '-c', childCode, workspace, tempRoot, 'patched'],
    cwd: workspace,
  })
  const patchedResult = await patchedChild.wait()
  patched = {
    exitCode: patchedResult.exitCode,
    stderr: patchedResult.stderr.toString('utf8').trim(),
    output: JSON.parse(
      patchedResult.stdout.toString('utf8').split(/\r?\n/).find((line) => line.startsWith('RESULT ')).slice(7),
    ),
  }

  // CPython's venv removes PYTHONPATH before running ensurepip. Without the
  // venv compat patch, a fresh environment fails under workspace-write.
  const baselineVenvDir = join(workspace, 'venv-baseline')
  const patchedVenvDir = join(workspace, 'venv-patched')
  setHook(false)
  const baselineVenvChild = sandbox.spawn({
    command: pythonExe,
    args: ['-B', '-X', 'utf8', '-m', 'venv', baselineVenvDir],
    cwd: workspace,
  })
  const baselineVenvResult = await baselineVenvChild.wait()
  venvBaseline = {
    exitCode: baselineVenvResult.exitCode,
    stderrTail: baselineVenvResult.stderr.toString('utf8').trim().split(/\r?\n/).slice(-5),
  }

  setHook(true)
  const patchedVenvChild = sandbox.spawn({
    command: pythonExe,
    args: ['-B', '-X', 'utf8', '-m', 'venv', patchedVenvDir],
    cwd: workspace,
  })
  const patchedVenvResult = await patchedVenvChild.wait()
  const patchedVenvPython = join(patchedVenvDir, 'Scripts', 'python.exe')
  let venvPipVersion = null
  if (patchedVenvResult.exitCode === 0 && existsSync(patchedVenvPython)) {
    const check = sandbox.spawn({
      command: patchedVenvPython,
      args: ['-B', '-X', 'utf8', '-m', 'pip', '--version'],
      cwd: workspace,
    })
    const checkResult = await check.wait()
    venvPipVersion = {
      exitCode: checkResult.exitCode,
      stdout: checkResult.stdout.toString('utf8').trim().split(/\r?\n/)[0] ?? '',
    }
  }
  venvPatched = {
    exitCode: patchedVenvResult.exitCode,
    stderrTail: patchedVenvResult.stderr.toString('utf8').trim().split(/\r?\n/).slice(-5),
    pip: venvPipVersion,
  }

  const pipVersion = spawnSync(pythonExe, ['-B', '-m', 'pip', '--version'], {
    encoding: 'utf8',
    windowsHide: true,
  })
  if (pipVersion.status === 0) {
    // pip's TempDirectory uses tempfile.mkdtemp under TEMP. Point it at the
    // sandbox's private temp capability to exercise the real pip path.
    process.env.TEMP = tempRoot
    process.env.TMP = tempRoot
    const target = join(workspace, 'pip-target')
    const pipChild = sandbox.spawn({
      command: pythonExe,
      args: [
        '-B', '-X', 'utf8', '-m', 'pip', 'install',
        '--no-index', '--no-deps', '--no-cache-dir', '--disable-pip-version-check',
        '--no-input', '--progress-bar', 'off',
        '--find-links', wheelhouse, '--target', target,
        'dsh-ycr-probe==0.0.1',
      ],
      cwd: workspace,
    })
    const pipResult = await pipChild.wait()
    const stdout = pipResult.stdout.toString('utf8').trim()
    const stderr = pipResult.stderr.toString('utf8').trim()
    const installedInit = join(target, 'dsh_ycr_probe', '__init__.py')
    pip = {
      exitCode: pipResult.exitCode,
      installed: existsSync(installedInit)
        && readFileSync(installedInit, 'utf8').includes('VALUE = 1'),
      stdoutTail: stdout.split(/\r?\n/).slice(-5),
      stderrTail: stderr.split(/\r?\n/).filter(Boolean).slice(-8),
    }
  } else {
    pip = { skipped: 'pip is not installed for this Python interpreter' }
  }
} finally {
  try {
    sandbox.dispose()
  } finally {
    if (savedPythonPath === undefined) delete process.env.PYTHONPATH
    else process.env.PYTHONPATH = savedPythonPath
    if (savedMarker === undefined) delete process.env[marker]
    else process.env[marker] = savedMarker
    if (savedTemp === undefined) delete process.env.TEMP
    else process.env.TEMP = savedTemp
    if (savedTmp === undefined) delete process.env.TMP
    else process.env.TMP = savedTmp
    try {
      rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    } catch {
      // The report below is still useful; leave the temp directory for manual cleanup.
    }
  }
}

console.log(JSON.stringify({ python: pythonExe, dshVersion, baseline, patched, pip, venvBaseline, venvPatched }, null, 2))
const baselineFailed = baseline?.output.patched === false
  && baseline.output.cases.workspace?.ok === false
  && baseline.output.cases.temp?.ok === false
const patchedOk = patched?.output.patched === true
  && patched.output.cases.workspace?.ok === true
  && patched.output.cases.temp?.ok === true
const pipOk = pip?.skipped !== undefined || (pip.exitCode === 0 && pip.installed === true)
const venvOk = venvBaseline?.exitCode !== 0
  && venvPatched?.exitCode === 0
  && venvPatched?.pip?.exitCode === 0
if (!baselineFailed || !patchedOk || !pipOk || !venvOk) {
  console.error('Unexpected result: expected the baseline to fail and the patched run to pass.')
  process.exit(1)
}
console.log('PASS: restricted-token mkdtemp/pip/venv failed without the hook and succeeded with it.')
