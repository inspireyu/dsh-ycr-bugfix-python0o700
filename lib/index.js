/**
 * dsh-ycr-bugfix-python0o700 — host half.
 *
 * On Windows, expose `python/sitecustomize.py` to every Python child process
 * launched by this DSH host. That module replaces `os.mkdir(path, 0o700)` with
 * an ordinary create so the new directory inherits its parent's ACL.
 */
import { existsSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Cordis row id; keep in sync with cordis.patch.yml. */
export const name = 'ycr-bugfix-python0o700'

/** Non-secret enabling flag read by python/sitecustomize.py. */
export const MARKER_ENV = 'PYTHON_0O700_COMPAT'
export const MARKER_VALUE = '1'

/** pip cache controls inherited by DSH child processes. */
export const PIP_NO_CACHE_ENV = 'PIP_NO_CACHE_DIR'
export const PIP_CACHE_DIR_ENV = 'PIP_CACHE_DIR'

/** Directory placed at the front of child processes' PYTHONPATH. */
export const HOOK_DIR = fileURLToPath(new URL('../python', import.meta.url))
export const HOOK_FILE = join(HOOK_DIR, 'sitecustomize.py')

function normalizeEntry(entry) {
  return entry.replaceAll('/', '\\').replace(/\\+$/, '').toLowerCase()
}

/**
 * Return a PYTHONPATH with HOOK_DIR first, preserving every existing entry
 * byte-for-byte after it. An existing empty/trailing entry is left intact.
 *
 * @param {string | undefined} existing
 * @returns {string}
 */
export function withPythonPath(existing) {
  if (typeof existing !== 'string' || existing.length === 0) return HOOK_DIR
  const first = existing.split(delimiter)[0]
  if (normalizeEntry(first) === normalizeEntry(HOOK_DIR)) return existing
  return HOOK_DIR + delimiter + existing
}

/**
 * @param {object} ctx - Cordis context supplied by the DSH host.
 */
export function apply(ctx) {
  const logger = ctx.logger

  if (process.platform !== 'win32') {
    logger.info('[dsh-ycr-bugfix-python0o700] Windows only; inactive on this platform')
    return
  }
  if (!existsSync(HOOK_FILE)) {
    logger.warn(`[dsh-ycr-bugfix-python0o700] hook is missing: ${HOOK_FILE}`)
    return
  }

  ctx.effect(() => {
    const previousPythonPath = process.env.PYTHONPATH
    const previousMarker = process.env[MARKER_ENV]
    const previousPipNoCache = process.env[PIP_NO_CACHE_ENV]
    const previousPipCacheDir = process.env[PIP_CACHE_DIR_ENV]
    const injectedPythonPath = withPythonPath(previousPythonPath)
    // In workspace-write, pip's default cache (%LOCALAPPDATA%\pip\cache) is
    // outside the writable roots. A failed cache write makes CPython's
    // tempfile loop on Windows, so disable pip caching unless the user has
    // already made an explicit pip cache choice.
    const injectedPipNoCache = !previousPipNoCache && !previousPipCacheDir

    process.env.PYTHONPATH = injectedPythonPath
    process.env[MARKER_ENV] = MARKER_VALUE
    if (injectedPipNoCache) process.env[PIP_NO_CACHE_ENV] = '1'
    logger.info(`[dsh-ycr-bugfix-python0o700] active; Python hook directory: ${HOOK_DIR}`)

    return () => {
      // Restore only values that are still ours; never clobber a later writer.
      if (process.env.PYTHONPATH === injectedPythonPath) {
        if (previousPythonPath === undefined) delete process.env.PYTHONPATH
        else process.env.PYTHONPATH = previousPythonPath
      }
      if (process.env[MARKER_ENV] === MARKER_VALUE) {
        if (previousMarker === undefined) delete process.env[MARKER_ENV]
        else process.env[MARKER_ENV] = previousMarker
      }
      if (injectedPipNoCache && process.env[PIP_NO_CACHE_ENV] === '1') {
        if (previousPipNoCache === undefined) delete process.env[PIP_NO_CACHE_ENV]
        else process.env[PIP_NO_CACHE_ENV] = previousPipNoCache
      }
      logger.info('[dsh-ycr-bugfix-python0o700] inactive; Python child environment restored')
    }
  }, 'ycr-bugfix-python0o700: Python child environment')
}
