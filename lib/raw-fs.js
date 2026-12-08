/**
 * Unpatched filesystem access (`original-fs` under Electron, `node:fs` in plain Node).
 *
 * Electron monkey-patches `node:fs` so any path ending in `.asar` is intercepted as
 * a read-only virtual archive. File manager operations (listing, copying, moving,
 * trashing, restoring, indexing) must treat `.asar` files as ordinary opaque binary
 * files; otherwise deleting or moving folders containing Electron apps fails with
 * `Error: Invalid package ...app.asar`.
 *
 * Loading `original-fs` avoids mutating global `process.noAsar`, so unrelated Host
 * plugins that legitimately read inside their own `.asar` bundles are unaffected.
 */
import nodeFs from 'node:fs'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

function loadRawFs() {
  if (typeof process !== 'undefined' && process && process.versions && process.versions.electron) {
    try {
      const original = require('original-fs')
      if (original && original.promises) return original
    } catch {
      // Fall back to node:fs when original-fs is unavailable.
    }
  }
  return nodeFs
}

export const rawFs = loadRawFs()
export const rawFsp = rawFs.promises

/** Create a standard AbortError recognized across core, trash, and file-ops. */
export function createAbortError(message = '操作已取消') {
  const error = new Error(message)
  error.name = 'AbortError'
  error.code = 'ABORT_ERR'
  return error
}

/** True when `error` represents an intentional cancellation. */
export function isAbortError(error) {
  return Boolean(error && (error.name === 'AbortError' || error.code === 'ABORT_ERR'))
}
