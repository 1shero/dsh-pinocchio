/**
 * Prototype-stage full diagnostics logger for Mainline B1 Upstream Evidence Board.
 *
 * Strictly isolated from public `<DATA_DIR>/log.jsonl`:
 * - Persists full run telemetry (prompts, tool calls, raw replies, SpecGuard
 *   grounding breakdowns, real usage, step timings) into `<DATA_DIR>/upstream/diagnostics.jsonl`
 * - Keeps an in-memory ring buffer of the latest 50 runs (0ms read; lazily restores
 *   tail from disk after Host restart)
 * - Soft-rotates at 20 MB (`diagnostics.1.jsonl`) and wipes completely on `clearAll()`
 *
 * Zero module-level mutable state.
 */
import fsp from 'node:fs/promises'
import path from 'node:path'

const DEFAULT_MAX_MEMORY_RUNS = 50
const DEFAULT_MAX_FILE_BYTES = 20 * 1024 * 1024

export function createUpstreamDiag(deps = {}) {
  const dataDir = String(deps.dataDir || '').trim()
  if (!dataDir) throw new Error('createUpstreamDiag: dataDir 不能为空')
  const maxMemoryRuns = Math.max(1, Math.min(200, Math.round(Number(deps.maxMemoryRuns) || DEFAULT_MAX_MEMORY_RUNS)))
  const maxFileBytes = Math.max(1024, Math.round(Number(deps.maxFileBytes) || DEFAULT_MAX_FILE_BYTES))
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()

  const upstreamDir = path.join(dataDir, 'upstream')
  const logPath = path.join(upstreamDir, 'diagnostics.jsonl')
  const rotatedPath = path.join(upstreamDir, 'diagnostics.1.jsonl')

  let ring = [] // newest first
  let hydrated = false
  let writeChain = Promise.resolve()

  function runSerialized(task) {
    const next = writeChain.then(task, task)
    writeChain = next.catch(() => {})
    return next
  }

  async function readTailFromFile(filePath, limit) {
    let raw = ''
    try {
      raw = await fsp.readFile(filePath, 'utf8')
    } catch (error) {
      if (error && error.code === 'ENOENT') return []
      return []
    }
    if (!raw) return []
    const lines = raw.split(/\r?\n/).filter((line) => line.trim())
    const tail = lines.slice(-limit)
    const parsed = []
    for (let i = tail.length - 1; i >= 0; i -= 1) {
      try {
        const obj = JSON.parse(tail[i])
        if (obj && typeof obj === 'object') parsed.push(obj)
      } catch {
        /* ignore partial line */
      }
    }
    return parsed
  }

  async function ensureHydrated() {
    if (hydrated) return
    const fromPrimary = await readTailFromFile(logPath, maxMemoryRuns)
    if (fromPrimary.length < maxMemoryRuns) {
      const need = maxMemoryRuns - fromPrimary.length
      const fromRotated = await readTailFromFile(rotatedPath, need)
      ring = fromPrimary.concat(fromRotated).slice(0, maxMemoryRuns)
    } else {
      ring = fromPrimary.slice(0, maxMemoryRuns)
    }
    hydrated = true
  }

  async function totalLogBytes() {
    let bytes = 0
    for (const file of [logPath, rotatedPath]) {
      try {
        const st = await fsp.stat(file)
        if (st.isFile()) bytes += st.size
      } catch {
        /* ignore missing */
      }
    }
    return bytes
  }

  async function recordRun(record = {}) {
    const entry = Object.assign({ tsRecorded: now() }, record)
    return runSerialized(async () => {
      await ensureHydrated()
      ring.unshift(entry)
      if (ring.length > maxMemoryRuns) ring.length = maxMemoryRuns

      await fsp.mkdir(upstreamDir, { recursive: true })
      const line = JSON.stringify(entry) + '\n'
      try {
        const st = await fsp.stat(logPath)
        if (st.isFile() && st.size + Buffer.byteLength(line, 'utf8') > maxFileBytes) {
          await fsp.rm(rotatedPath, { force: true }).catch(() => {})
          await fsp.rename(logPath, rotatedPath).catch(() => {})
        }
      } catch {
        /* log file not created yet */
      }
      await fsp.appendFile(logPath, line, 'utf8')
    })
  }

  async function getRuns(options = {}) {
    const snapshot = await runSerialized(async () => {
      await ensureHydrated()
      return ring.slice()
    })
    const boardId = String((options && options.boardId) || '').trim()
    const limit = Math.max(1, Math.min(maxMemoryRuns, Math.round(Number(options && options.limit) || maxMemoryRuns)))
    const filtered = boardId ? snapshot.filter((r) => r && String(r.boardId || '') === boardId) : snapshot
    const logBytes = await totalLogBytes()
    return {
      runs: filtered.slice(0, limit),
      logPath,
      logBytes,
      totalInBuffer: snapshot.length,
    }
  }

  async function getLogStatus() {
    const runCount = await runSerialized(async () => {
      await ensureHydrated()
      return ring.length
    })
    const sizeBytes = await totalLogBytes()
    let exists = false
    try {
      const st = await fsp.stat(logPath)
      exists = st.isFile()
    } catch {
      exists = false
    }
    return {
      logPath,
      exists,
      sizeBytes,
      runCount,
    }
  }

  async function clearAll() {
    return runSerialized(async () => {
      const clearedBytes = await totalLogBytes()
      const clearedRuns = ring.length
      ring = []
      hydrated = true
      try {
        const entries = await fsp.readdir(upstreamDir)
        for (const name of entries) {
          if (name === 'diagnostics.jsonl' || /^diagnostics\.\d+\.jsonl$/.test(name)) {
            await fsp.rm(path.join(upstreamDir, name), { force: true }).catch(() => {})
          }
        }
      } catch {
        /* directory might not exist */
      }
      return { clearedBytes, clearedRuns }
    })
  }

  return {
    getLogPath: () => logPath,
    recordRun,
    getRuns,
    getLogStatus,
    clearAll,
  }
}
