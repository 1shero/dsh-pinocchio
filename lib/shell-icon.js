// Client for the long-lived shell-icon worker.
//
// One process for the whole session: spawning PowerShell per file was slow
// (~318ms cold, ~67MB each). Requests are serialised, each has a timeout, and a
// dead or unready worker simply reports "unavailable" so the UI keeps its glyph.

import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const SCRIPT = path.join(here, 'shell-icon.ps1')
const TIMEOUT_MS = 4000
const MAX_RESTARTS = 50
// Paths whose icon handler crashed the worker; retrying them would loop.

const CACHE = new Map()
// The disk tier in lib/icon-cache.js carries the long tail; this map only keeps the
// handful of icons a folder view is currently asking for.
const MAX_CACHE = 20

let worker = null
// The worker is a full PowerShell process (~80 MB). Icons are bursty: a folder open
// asks for many, then nothing for minutes. Stop it when idle and start it again on
// the next request, so the process cost is only paid while it is being used.
let idleTimer = null

function touchIdle() {
  if (idleTimer) clearTimeout(idleTimer)
  idleTimer = setTimeout(() => {
    idleTimer = null
    stopShellIconWorker()
  }, 120000)
  if (idleTimer.unref) idleTimer.unref()
}

let nextId = 1
let pending = new Map()
let readyWaiters = []
let ready = false
let restarts = 0
let lastError = ''
let buffer = ''
let inFlightPath = ''
const POISONED = new Set()
const CRASHES = new Map()

/** Last failure, for diagnostics. */
export function shellIconError() {
  return lastError
}

function settleReady(value) {
  const waiters = readyWaiters
  readyWaiters = []
  for (const resolve of waiters) resolve(value)
}

function failAll(reason) {
  for (const entry of pending.values()) {
    clearTimeout(entry.timer)
    entry.resolve(null)
  }
  pending = new Map()
  lastError = String(reason || '').slice(0, 200)
  // A crash is not proof the in-flight path is guilty, so require two strikes.
  if (inFlightPath) {
    const strikes = (CRASHES.get(inFlightPath) || 0) + 1
    CRASHES.set(inFlightPath, strikes)
    if (strikes >= 2) POISONED.add(inFlightPath)
    inFlightPath = ''
  }
}

import { existsSync } from 'node:fs'

/** Prefer PowerShell 7: 5.1 intermittently crashes with AMSA/AMSI violations. */
function pickShell() {
  const candidates = [
    'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  ]
  for (const candidate of candidates) {
    try {
      if (existsSync(candidate)) return candidate
    } catch (error) {
      /* keep looking */
    }
  }
  return 'powershell'
}

function startWorker() {
  if (worker) return worker
  if (restarts > MAX_RESTARTS) return null
  restarts += 1
  try {
    const shell = pickShell()
    // `-File` makes Windows PowerShell 5.1 run AMSI's script-file scan, which
    // intermittently crashes with 0xFFFD0000 on the installed 5.1 build. Dot-
    // sourcing through `-Command` keeps the same stdin/stdout contract without
    // that scan. Quote the path for PowerShell (single quotes double inside).
    const scriptPath = "'" + SCRIPT.replace(/'/g, "''") + "'"
    worker = spawn(
      shell,
      ['-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-Command', '& { . ' + scriptPath + ' }'],
      {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'ignore'],
      },
    )
  } catch (error) {
    lastError = String((error && error.message) || error).slice(0, 200)
    worker = null
    return null
  }

  buffer = ''
  ready = false
  worker.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8')
    let index = buffer.indexOf('\n')
    while (index >= 0) {
      const line = buffer.slice(0, index).trim()
      buffer = buffer.slice(index + 1)
      if (line) handleLine(line)
      index = buffer.indexOf('\n')
    }
  })
  worker.on('error', (error) => {
    ready = false
    lastError = String((error && error.message) || error).slice(0, 200)
    settleReady(false)
    failAll(lastError)
    worker = null
  })
  worker.on('exit', (code) => {
    ready = false
    settleReady(false)
    failAll('worker exited: ' + code)
    worker = null
  })
  return worker
}

function handleLine(line) {
  let reply
  try {
    reply = JSON.parse(line)
  } catch (error) {
    return
  }
  // The worker prints this once Add-Type finished compiling.
  if (reply.ready) {
    ready = true
    settleReady(true)
    return
  }
  const entry = pending.get(reply.id)
  if (!entry) return
  pending.delete(reply.id)
  clearTimeout(entry.timer)
  inFlightPath = ''
  entry.resolve(reply.png ? { mime: 'image/png', bytes: reply.png } : null)
}

function waitReady() {
  if (ready) return Promise.resolve(true)
  return new Promise((resolve) => {
    readyWaiters.push(resolve)
    setTimeout(() => resolve(false), TIMEOUT_MS)
  })
}

function request(file) {
  const child = worker
  if (!child || !child.stdin.writable) return Promise.resolve(null)
  return new Promise((resolve) => {
    const id = nextId
    nextId += 1
    const timer = setTimeout(() => {
      pending.delete(id)
      resolve(null)
    }, TIMEOUT_MS)
    pending.set(id, { resolve, timer })
    inFlightPath = file
    try {
      child.stdin.write(JSON.stringify({ id, path: file }) + '\n')
    } catch (error) {
      clearTimeout(timer)
      pending.delete(id)
      lastError = String((error && error.message) || error).slice(0, 200)
      resolve(null)
    }
  })
}

/**
 * Ask the worker for a file's shell icon.
 * @param {string} target absolute path
 * @returns {Promise<{mime: string, bytes: string} | null>}
 */
export async function shellIcon(target) {
  const file = String(target || '')
  if (!file) return null

  if (POISONED.has(file)) return null

  const cached = CACHE.get(file)
  if (cached) return cached

  const child = startWorker()
  if (!child) return null
  if (!(await waitReady())) return null

  const value = await request(file)
  if (value) {
    CACHE.set(file, value)
    if (CACHE.size > MAX_CACHE) CACHE.delete(CACHE.keys().next().value)
  }
  touchIdle()
  return value
}

/** Stop the worker (plugin unload). */
export function stopShellIconWorker() {
  if (idleTimer) {
    clearTimeout(idleTimer)
    idleTimer = null
  }
  if (!worker) return
  try {
    worker.stdin.end()
    worker.kill()
  } catch (error) {
    /* already gone */
  }
  worker = null
  ready = false
}
