import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
// This file lives in lib/, so the marker sits one level up at the package root.
const MARKER = path.join(here, '..', '.selftest')
const PREFIX = 'dsh-fm-selftest-'

let activeDir = null

/** The self-test only runs when a marker file exists in the package. */
export function selftestEnabled() {
  try {
    return fs.existsSync(MARKER)
  } catch (error) {
    return false
  }
}

/**
 * Build a throwaway directory with known contents.
 * Never touches real user files: everything lives under the OS temp dir.
 */
export function selftestPrepare() {
  selftestCleanup()
  const dir = path.join(os.tmpdir(), PREFIX + Date.now())
  fs.mkdirSync(dir, { recursive: true })
  fs.mkdirSync(path.join(dir, 'sub'), { recursive: true })
  for (const name of ['alpha.txt', 'beta.txt', 'gamma.txt']) {
    fs.writeFileSync(path.join(dir, name), 'selftest ' + name + '\n', 'utf8')
  }
  fs.writeFileSync(path.join(dir, 'sub', 'nested.txt'), 'selftest nested\n', 'utf8')
  activeDir = dir
  return { dir }
}

/** Remove the throwaway directory and any leftovers from earlier runs. */
export function selftestCleanup() {
  const targets = []
  if (activeDir) targets.push(activeDir)
  activeDir = null
  try {
    for (const name of fs.readdirSync(os.tmpdir())) {
      if (name.startsWith(PREFIX)) targets.push(path.join(os.tmpdir(), name))
    }
  } catch (error) {
    /* Temp dir listing is best effort. */
  }
  const removed = []
  for (const target of targets) {
    try {
      fs.rmSync(target, { recursive: true, force: true })
      removed.push(target)
    } catch (error) {
      /* Ignore a locked leftover; the next run retries. */
    }
  }
  return { removed }
}

/** Drop the marker so the suite runs once per invocation. */
export function selftestDisarm() {
  try {
    fs.rmSync(MARKER, { force: true })
    return true
  } catch (error) {
    return false
  }
}
