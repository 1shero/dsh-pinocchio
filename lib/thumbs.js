// Thumbnail generation. Uses sharp when available:
//   1. our own dependency (npm i sharp)
//   2. the copy DSH itself ships (no install needed)
//   3. otherwise reports "unavailable" and the UI keeps glyph icons
//
// Nothing here spawns a process per file, which is what made the old path crash.

import { thumbsKilled } from './thumbs-switch.js'
import { keyFor, readThumb, writeThumb } from './cache.js'
import { IMAGE_LIMIT } from './preview.js'

let active = false
let sharpPromise = null
let lastError = ''

/** Whether the thumbnails component is mounted. */
export function thumbsActive() {
  return active
}

/** Mount/unmount hook used by the component entry. */
export function setThumbsActive(value) {
  active = Boolean(value)
}

/** Last resolution or generation error, for diagnostics. */
export function thumbsError() {
  return lastError
}

/** Candidate bases that may contain a ususable `sharp`. */
function candidateBases() {
  const bases = []
  // The host main module lives inside the app bundle; reuse its node_modules.
  for (const arg of process.argv) {
    if (typeof arg !== 'string') continue
    const asar = arg.indexOf('app.asar')
    if (asar > 0) {
      const root = arg.slice(0, asar + 'app.asar'.length)
      bases.push(root, root.replace(/app\.asar$/, 'app.asar.unpacked'))
    }
  }
  const execDir = process.execPath ? process.execPath.slice(0, process.execPath.lastIndexOf('\\') + 1) : ''
  if (execDir) bases.push(execDir + 'resources\\app.asar', execDir + 'resources\\app.asar.unpacked')
  return bases
}

/** Resolve a `sharp` module without assuming our own node_modules has it. */
async function loadSharp() {
  const { createRequire } = await import('node:module')
  const attempts = []

  try {
    const own = createRequire(import.meta.url)
    return own('sharp')
  } catch (error) {
    attempts.push('own: ' + String((error && error.message) || error).slice(0, 120))
  }

  for (const base of candidateBases()) {
    for (const suffix of ['dsh\\node_modules\\anchor.cjs', 'node_modules\\anchor.cjs']) {
      try {
        const probe = createRequire(base.replace(/[\\/]+$/, '') + '\\' + suffix)
        const sharp = probe('sharp')
        if (sharp) return sharp
      } catch (error) {
        attempts.push(base + ': ' + String((error && error.message) || error).slice(0, 80))
      }
    }
  }

  lastError = attempts.join(' | ').slice(0, 400)
  return null
}

/** Whether a usable sharp module resolved (for diagnostics). */
export async function thumbsReady() {
  return Boolean(await getSharp())
}

/** Encode raw RGBA pixels (e.g. a rendered PDF page) to PNG. */
export async function pngFromRaw(buffer, width, height) {
  const sharp = await getSharp()
  if (!sharp) return null
  return sharp(buffer, { raw: { width, height, channels: 4 } })
    .png()
    .toBuffer()
}

/** Zero-dependency PNG / GIF / JPEG header dimension probe used as fallback when sharp is unavailable. */
function probeImageHeaderDimensions(input) {
  if (!input || input.length < 10) return null
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input)
  // PNG: 8-byte signature + IHDR chunk (width @ 16, height @ 20)
  if (
    buf.length >= 24 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a &&
    buf.toString('ascii', 12, 16) === 'IHDR'
  ) {
    const width = buf.readUInt32BE(16)
    const height = buf.readUInt32BE(20)
    if (width > 0 && height > 0) return { width, height }
  }
  // GIF87a / GIF89a: width @ 6, height @ 8 (LE uint16)
  if (buf.length >= 10 && (buf.toString('ascii', 0, 6) === 'GIF87a' || buf.toString('ascii', 0, 6) === 'GIF89a')) {
    const width = buf.readUInt16LE(6)
    const height = buf.readUInt16LE(8)
    if (width > 0 && height > 0) return { width, height }
  }
  // JPEG: scan SOF0..SOF3 / SOF5..SOF7 / SOF9..SOF11 / SOF13..SOF15 markers
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let offset = 2
    while (offset + 4 <= buf.length) {
      if (buf[offset] !== 0xff) break
      while (offset < buf.length && buf[offset] === 0xff) offset += 1
      if (offset >= buf.length) break
      const marker = buf[offset]
      offset += 1
      if (marker === 0xd9 || marker === 0xda) break
      if (offset + 2 > buf.length) break
      const segLen = buf.readUInt16BE(offset)
      if (segLen < 2 || offset + segLen > buf.length) break
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf)
      if (isSof && segLen >= 7) {
        const height = buf.readUInt16BE(offset + 3)
        const width = buf.readUInt16BE(offset + 5)
        if (width > 0 && height > 0) return { width, height }
        break
      }
      offset += segLen
    }
  }
  return null
}

/** Probe an image buffer's pixel dimensions via sharp (with pure-Node header fallback). */
export async function probeImageDimensions(buffer) {
  if (!buffer) return null
  const sharp = await getSharp()
  if (sharp) {
    try {
      const meta = await sharp(buffer, { failOn: 'none' }).metadata()
      if (meta && Number(meta.width) > 0 && Number(meta.height) > 0) {
        return { width: Math.round(Number(meta.width)), height: Math.round(Number(meta.height)) }
      }
    } catch {
      /* fall through to header probe */
    }
  }
  return probeImageHeaderDimensions(buffer)
}

/**
 * Auto-trim blank page margins on a rendered PDF/Office PNG and optionally focus a
 * vertical region (`top` | `middle` | `bottom`) with clean breathing padding.
 * Returns null gracefully if sharp is unavailable or input is not a valid image.
 */
export async function cropAndTrimPng(pngBuffer, options = {}) {
  const opts = options && typeof options === 'object' ? options : {}
  const sharp = typeof opts._sharp === 'function' ? opts._sharp : await getSharp()
  if (!sharp || !pngBuffer) return null
  const trimWhitespace = opts.trimWhitespace !== false
  const region = String(opts.region || 'full')
    .trim()
    .toLowerCase()
  const rawPad = opts.padding === undefined || opts.padding === null ? 12 : Number(opts.padding)
  const padding = Number.isFinite(rawPad) ? Math.max(0, Math.min(32, Math.round(rawPad))) : 12

  try {
    let working = Buffer.from(pngBuffer)
    let meta = await sharp(working, { failOn: 'none' }).metadata()
    if (!meta || !meta.width || !meta.height) return null

    if (trimWhitespace && meta.width >= 60 && meta.height >= 60) {
      try {
        const trimmed = await sharp(working, { failOn: 'none' })
          .trim({ threshold: 14 })
          .png()
          .toBuffer({ resolveWithObject: true })
        if (trimmed && trimmed.info && trimmed.info.width >= 40 && trimmed.info.height >= 40) {
          working = trimmed.data
          meta = trimmed.info
        }
      } catch {
        /* keep original if image is solid/uniform */
      }
    }

    if ((region === 'top' || region === 'middle' || region === 'bottom') && meta.height >= 200) {
      const h = meta.height
      const w = meta.width
      let top = 0
      let sliceH = h
      if (region === 'top') {
        top = 0
        sliceH = Math.max(120, Math.round(h * 0.54))
      } else if (region === 'middle') {
        top = Math.round(h * 0.23)
        sliceH = Math.max(120, Math.min(h - top, Math.round(h * 0.54)))
      } else {
        sliceH = Math.max(120, Math.round(h * 0.54))
        top = Math.max(0, h - sliceH)
      }
      const extracted = await sharp(working, { failOn: 'none' })
        .extract({ left: 0, top, width: w, height: sliceH })
        .png()
        .toBuffer({ resolveWithObject: true })
      if (extracted && extracted.info && extracted.info.width >= 40 && extracted.info.height >= 40) {
        working = extracted.data
        meta = extracted.info
        if (trimWhitespace) {
          try {
            const retrimmed = await sharp(working, { failOn: 'none' })
              .trim({ threshold: 14 })
              .png()
              .toBuffer({ resolveWithObject: true })
            if (retrimmed && retrimmed.info && retrimmed.info.width >= 40 && retrimmed.info.height >= 40) {
              working = retrimmed.data
              meta = retrimmed.info
            }
          } catch {
            /* ignore */
          }
        }
      }
    }

    if (padding > 0) {
      const padded = await sharp(working, { failOn: 'none' })
        .extend({
          top: padding,
          bottom: padding,
          left: padding,
          right: padding,
          background: { r: 255, g: 255, b: 255, alpha: 1 },
        })
        .png()
        .toBuffer({ resolveWithObject: true })
      return { buffer: padded.data, width: padded.info.width, height: padded.info.height }
    }
    return { buffer: working, width: meta.width, height: meta.height }
  } catch {
    return null
  }
}

function getSharp() {
  // sharp caches decoded input by default; a file manager does not benefit.

  if (!sharpPromise)
    sharpPromise = loadSharp().then((sharp) => {
      try {
        if (sharp && sharp.cache) sharp.cache(false)
      } catch (error) {
        /* older sharp */
      }
      return sharp
    })
  return sharpPromise
}

const SIZE = 64

/**
 * Produce a small JPEG preview.
 * @param {string} file absolute path
 * @returns {Promise<{mime: string, bytes: string} | null>} base64 payload
 */
export async function makeThumb(file) {
  return makeImage(file, SIZE, 72)
}

/**
 * Render one image at an arbitrary size, reusing the thumbnail pipeline.
 * @param {string} file absolute path
 * @param {number} size longest edge in pixels
 * @param {number} quality JPEG quality
 */
export async function makeImage(file, size = SIZE, quality = 72) {
  if (!active) return null
  if (thumbsKilled()) return null
  const sharp = await getSharp()
  if (!sharp) return null

  const fs = await import('node:fs/promises')
  const path = await import('node:path')
  const full = path.resolve(String(file || ''))
  let info = null
  try {
    info = await fs.stat(full)
  } catch (error) {
    return null
  }
  // The byte ceiling is owned by lib/preview.js: the pane refuses the same files
  // that classifyPreview reports as too large, so a thumbnailer must agree.
  if (!info.isFile() || info.size > IMAGE_LIMIT) return null

  const key = full + '|' + info.mtimeMs + '|' + size + '|' + quality

  // Disk only: cache/thumb (200 entries) survives restarts; no in-memory copy.
  const diskKey = keyFor(key)
  const stored = await readThumb(diskKey)
  if (stored && stored.length > 0) {
    return { mime: 'image/jpeg', bytes: stored.toString('base64') }
  }

  try {
    const buffer = await sharp(full, { limitInputPixels: 64000000, sequentialRead: true, failOn: 'none' })
      .rotate()
      .resize(size, size, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality, chromaSubsampling: '4:2:0' })
      .toBuffer()
    const value = { mime: 'image/jpeg', bytes: buffer.toString('base64') }
    // Write through: the next start (or a revisit) skips decoding entirely.
    writeThumb(diskKey, buffer).catch(() => {})
    return value
  } catch (error) {
    lastError = String((error && error.message) || error).slice(0, 200)
    // sharp cannot decode .ico, but the file already *is* the picture and Chromium
    // renders it in an <img>. Hand back the original bytes instead of nothing, so
    // an icon file shows its own artwork rather than a generic shell icon.
    if (/\.ico$/i.test(full) && info.size <= 512 * 1024) {
      try {
        const raw = await fs.readFile(full)
        const value = { mime: 'image/x-icon', bytes: raw.toString('base64') }
        return value
      } catch (readError) {
        lastError = String((readError && readError.message) || readError).slice(0, 200)
      }
    }
    return null
  }
}
