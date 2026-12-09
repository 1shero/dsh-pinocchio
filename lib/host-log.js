/**
 * Async, serialized, default-quiet JSONL logger for the file manager Host half.
 *
 * Normal runtime persists only `host-apply` and error/rejection/failure events,
 * keeping steady-state disk I/O at zero. Enabling `DSH_FM_DEBUG_LOG=1` or creating
 * `<DATA_DIR>/debug-log` turns on full event logging.
 */
import { rawFsp } from './raw-fs.js'

const IMPORTANT_EVENT_RE = /(error|rejected|failed|crash)/i

/**
 * Decide whether one diagnostic record should be written to `log.jsonl`.
 * @param {object} record
 * @param {boolean} debugEnabled
 * @returns {boolean}
 */
export function shouldWriteLogEvent(record, debugEnabled) {
  if (debugEnabled) return true
  if (!record || typeof record !== 'object') return false
  const event = String(record.event || '')
  if (event === 'host-apply') return true
  if (record.payload && typeof record.payload === 'object' && record.payload.urgent === true) return true
  return IMPORTANT_EVENT_RE.test(event)
}

/**
 * Create a serialized non-blocking JSONL logger with automatic single-backup rotation.
 * @param {{
 *   dataDir: string,
 *   logFile: string,
 *   limitBytes?: number,
 *   isDebugEnabled?: () => boolean,
 *   fsp?: { mkdir: Function, appendFile: Function, stat: Function, rename: Function },
 *   now?: () => number,
 * }} options
 */
export function createHostLogger(options) {
  const dataDir = options.dataDir
  const logFile = options.logFile
  const limitBytes = Number(options.limitBytes) > 0 ? Number(options.limitBytes) : 16 * 1024 * 1024
  const isDebugEnabled = typeof options.isDebugEnabled === 'function' ? options.isDebugEnabled : () => false
  const fsp = options.fsp || rawFsp
  const now = typeof options.now === 'function' ? options.now : () => Date.now()

  let dirReady = false
  let sizeReady = false
  let logBytes = 0
  let writeChain = Promise.resolve()

  async function ensureDirAndSize() {
    if (!dirReady) {
      await fsp.mkdir(dataDir, { recursive: true })
      dirReady = true
    }
    if (!sizeReady) {
      sizeReady = true
      try {
        const st = await fsp.stat(logFile)
        logBytes = Number(st && st.size) || 0
      } catch {
        logBytes = 0
      }
    }
  }

  function appendLog(record) {
    let debug = false
    try {
      debug = Boolean(isDebugEnabled())
    } catch {
      debug = false
    }
    if (!shouldWriteLogEvent(record, debug)) return
    let line = ''
    try {
      line = JSON.stringify({ t: now(), ...record }) + '\n'
    } catch {
      return
    }
    const bytes = Buffer.byteLength(line)
    writeChain = writeChain
      .then(async () => {
        await ensureDirAndSize()
        await fsp.appendFile(logFile, line, 'utf8')
        logBytes += bytes
        if (logBytes > limitBytes) {
          try {
            await fsp.rename(logFile, logFile + '.1')
          } catch {
            /* Keep appending if rename fails (e.g. open viewer on Windows). */
          }
          logBytes = 0
        }
      })
      .catch(() => {
        /* Logging must never break a request. */
      })
  }

  function flush() {
    return writeChain
  }

  return { appendLog, flush }
}
