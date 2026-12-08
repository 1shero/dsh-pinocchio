// Scan / repair DSH session logs whose header `isSeeded` disagrees with the
// inherited fork marker (`session/end-seed {inherited:true}`) or whose first
// Zstandard frame is not strictly one header JSON line (DSH expects Frame 0 to
// contain solely the header line and rejects single-frame logs on reopen).
//
// Requires Node >= 22.15 (zlib zstd). DSH ships one:
//   %USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe
//
// Usage (quit DSH completely before `repair`):
//   node scripts/repair-seeded-sessions.mjs scan [sessionsRoot]
//   node scripts/repair-seeded-sessions.mjs repair <sessionDir> [...]
//
// `scan` is read-only. `repair` backs each log up to
// %LOCALAPPDATA%\dsh-pinocchio\session-repair-backups\ (never inside the
// DSH session tree), writes Frame 0 as an independent checksummed Zstd frame
// containing strictly the updated header line, preserves original event frames
// byte-for-byte when intact (or re-encodes them as a separate checksummed frame
// when recovering a single-frame log), and re-verifies the result.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'

const LOG_NAME = 'session.v4.jsonl.zstd'
const ZSTD_MAGIC = 0xfd2fb528
const ZSTD_CHECKSUM_OPTIONS = {
  params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 },
}

if (typeof zlib.zstdDecompressSync !== 'function' || typeof zlib.zstdCompressSync !== 'function') {
  console.error('[repair-seeded] this Node has no zlib zstd support; run with Node >= 22.15 (DSH bundled node)')
  process.exit(2)
}

/**
 * Locate complete Zstandard frames per RFC 8878 (matching DSH's `scanZstdFrames`).
 * Invalid framing throws; EOF inside a final frame reports `tornStart`.
 */
function scanZstdFrames(buffer) {
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) return { frames, tornStart: start }
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw new Error(`invalid Zstandard frame magic at byte ${offset}`)
    }
    offset += 4
    if (offset === buffer.length) return { frames, tornStart: start }
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    if ((descriptor & 0x18) !== 0) {
      throw new Error(`reserved Zstandard frame-header bit at byte ${offset - 1}`)
    }
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 0x20) !== 0
    const checksum = (descriptor & 0x04) !== 0
    const dictionaryFlag = descriptor & 0x03
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
    const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    if (buffer.length - offset < remainingHeaderBytes) return { frames, tornStart: start }
    offset += remainingHeaderBytes
    for (;;) {
      if (buffer.length - offset < 3) return { frames, tornStart: start }
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 3
      const blockSize = blockHeader >>> 3
      if (blockType === 3) throw new Error(`reserved Zstandard block type at byte ${offset - 3}`)
      const payloadBytes = blockType === 1 ? 1 : blockSize
      if (buffer.length - offset < payloadBytes) return { frames, tornStart: start }
      offset += payloadBytes
      if (lastBlock) break
    }
    if (checksum) {
      if (buffer.length - offset < 4) return { frames, tornStart: start }
      offset += 4
    }
    frames.push({ start, end: offset, checksum })
  }
  return { frames, tornStart: undefined }
}

function isIndependentHeaderFrame(plaintext) {
  return plaintext.length > 0 && plaintext.indexOf(10) === plaintext.length - 1
}

function inspect(dir) {
  const file = path.join(dir, LOG_NAME)
  if (!fs.existsSync(file)) return null
  const raw = fs.readFileSync(file)
  const { frames, tornStart } = scanZstdFrames(raw)
  if (frames.length === 0) {
    throw new Error('empty or header-less Zstandard session log')
  }
  const frame0Plain = zlib.zstdDecompressSync(raw.subarray(frames[0].start, frames[0].end))
  const headerFrameValid = isIndependentHeaderFrame(frame0Plain)
  const lines = []
  for (const line of frame0Plain.toString('utf8').split('\n')) {
    if (line.length > 0) lines.push(line)
  }
  for (let i = 1; i < frames.length; i += 1) {
    const plain = zlib.zstdDecompressSync(raw.subarray(frames[i].start, frames[i].end)).toString('utf8')
    for (const line of plain.split('\n')) {
      if (line.length > 0) lines.push(line)
    }
  }
  if (lines.length === 0) return null
  const header = JSON.parse(lines[0])
  let lastInherited = -1
  for (const line of lines.slice(1)) {
    const ev = JSON.parse(line)
    if (ev.type === 'session/end-seed' && ev.data && ev.data.inherited === true) lastInherited = ev.seq
  }
  const seedMismatch = (!header.isSeeded && lastInherited >= 0) || (header.isSeeded === true && lastInherited < 0)
  const reasons = []
  if (seedMismatch) reasons.push('isSeeded-mismatch')
  if (!headerFrameValid) reasons.push('header-frame-not-single-line')
  if (tornStart !== undefined) reasons.push('torn-final-frame')
  return {
    file,
    raw,
    frames,
    tornStart,
    headerFrameValid,
    header,
    lines,
    lastInherited,
    events: lines.length - 1,
    seedMismatch,
    reasons,
    corrupt: reasons.length > 0,
  }
}

function scan(root) {
  let found = 0
  for (const wsDir of fs.readdirSync(root)) {
    const wsPath = path.join(root, wsDir)
    if (!fs.statSync(wsPath).isDirectory()) continue
    for (const sid of fs.readdirSync(wsPath)) {
      const dir = path.join(wsPath, sid)
      try {
        const info = inspect(dir)
        if (info && info.corrupt) {
          found += 1
          console.log(
            JSON.stringify({
              dir,
              reasons: info.reasons,
              frames: info.frames.length,
              headerFrameValid: info.headerFrameValid,
              isSeeded: info.header.isSeeded,
              lastInheritedMarker: info.lastInherited,
              events: info.events,
            }),
          )
        }
      } catch (error) {
        found += 1
        console.log(JSON.stringify({ dir, error: String((error && error.message) || error) }))
      }
    }
  }
  console.log(`[repair-seeded] scan done: ${found} corrupt session(s)`)
}

function encodeRepairedBuffer(info) {
  const header = Object.assign({}, info.header, { isSeeded: info.lastInherited >= 0 })
  const headerPlain = Buffer.from(`${JSON.stringify(header)}\n`, 'utf8')
  const headerFrame = zlib.zstdCompressSync(headerPlain, ZSTD_CHECKSUM_OPTIONS)

  // Preserve intact event frames byte-for-byte when the original multi-frame layout is valid.
  if (info.headerFrameValid && info.tornStart === undefined && info.frames.length > 1) {
    return Buffer.concat([headerFrame, info.raw.subarray(info.frames[1].start)])
  }
  if (info.lines.length <= 1) return headerFrame
  const eventsPlain = Buffer.from(`${info.lines.slice(1).join('\n')}\n`, 'utf8')
  const eventsFrame = zlib.zstdCompressSync(eventsPlain, ZSTD_CHECKSUM_OPTIONS)
  return Buffer.concat([headerFrame, eventsFrame])
}

function repair(dirs) {
  const base = process.env.LOCALAPPDATA || process.env.APPDATA || path.join(os.homedir(), '.local', 'share')
  const backupDir = path.join(base, 'dsh-pinocchio', 'session-repair-backups')
  fs.mkdirSync(backupDir, { recursive: true })
  for (const dir of dirs) {
    const info = inspect(dir)
    if (!info || !info.corrupt) {
      console.log('[repair-seeded] skip (consistent):', dir)
      continue
    }
    const backup = path.join(backupDir, `${path.basename(dir)}.${LOG_NAME}.bak-${Date.now()}`)
    fs.copyFileSync(info.file, backup)
    const outBuf = encodeRepairedBuffer(info)
    const tmp = `${info.file}.tmp-${process.pid}`
    fs.writeFileSync(tmp, outBuf)
    fs.renameSync(tmp, info.file)
    const verify = inspect(dir)
    if (!verify || verify.corrupt || !verify.headerFrameValid || verify.events !== info.events) {
      throw new Error(`post-repair verification failed for ${dir}: ${JSON.stringify(verify && verify.reasons)}`)
    }
    console.log(
      JSON.stringify({
        repaired: dir,
        backup,
        reasonsFixed: info.reasons,
        frames: verify.frames.length,
        headerFrameValid: verify.headerFrameValid,
        isSeeded: verify.header.isSeeded,
        corrupt: verify.corrupt,
        events: verify.events,
      }),
    )
  }
}

const [mode, ...rest] = process.argv.slice(2)
if (mode === 'scan') scan(rest[0] || path.join(os.homedir(), '.dsh', 'sessions'))
else if (mode === 'repair' && rest.length > 0) repair(rest)
else {
  console.log('usage: node scripts/repair-seeded-sessions.mjs scan [sessionsRoot] | repair <sessionDir...>')
  process.exit(2)
}
