/**
 * File manager kernel seam.
 *
 * Every filesystem operation the plugin performs goes through this module.
 * The RPC layer and the future agent tool call these functions and nothing
 * else, so replacing `node:fs` with a native (Rust) sidecar means rewriting
 * this one file — the protocol stays line-delimited JSON in, JSON out.
 *
 * Contract:
 *   roots()                          browse roots: platform, home, desktop, drives
 *   listTree(path, opts)             one directory's direct children
 *   copyTree(src, dst, opts)         copy or move, with conflict policy
 *   thumb(path, opts)                raw image bytes (the browser scales them)
 *   index(root, opts)                bounded recursive walk, optional name query
 *   archive(path, opts)              archive read/write — not implemented yet
 */
import path from 'node:path'
import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { createAbortError, isAbortError, rawFs as fs, rawFsp as fsp } from './raw-fs.js'
import { compressToZip, extractArchive, inspectExtractConflicts, listArchiveEntries } from './archive-ops.js'

const SKIP = new Set(['$RECYCLE.BIN', 'System Volume Information', 'pagefile.sys', 'hiberfil.sys', 'swapfile.sys'])
const SHORTCUT_APP_EXTS = new Set([
  'exe',
  'msi',
  'bat',
  'cmd',
  'com',
  'msc',
  'app',
  'appx',
  'msix',
  'vbs',
  'ps1',
  'scr',
  'cpl',
  'lnk',
  'url',
])
const CHUNK_COPY_THRESHOLD = 2 * 1024 * 1024
const CHUNK_COPY_SIZE = 1024 * 1024

// Raw-byte previews are a latent memory risk (8MB file -> ~10.7MB base64), so the
// ceiling is low; the UI uses lib/thumbs.js instead of this path.
const MAX_THUMB_BYTES = 2 * 1024 * 1024
const MAX_INDEX_ENTRIES = 20000
const DEFAULT_MAX_DEPTH = 8

const IMAGE_MIME = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  avif: 'image/avif',
  ico: 'image/x-icon',
}

function resolveKnownSubdir(home, candidates) {
  for (const name of candidates) {
    const candidate = path.join(home, name)
    try {
      if (fs.statSync(candidate).isDirectory()) return candidate
    } catch {
      // Try next candidate.
    }
  }
  return ''
}

function resolveDesktop(home) {
  return resolveKnownSubdir(home, ['Desktop', '桌面']) || home
}

function normalizeDriveType(kind) {
  const k = String(kind || '').toLowerCase()
  if (k === 'network') return 'network'
  if (k === 'removable' || k === 'cdrom') return 'removable'
  return 'fixed'
}

function listDrives() {
  const drives = []
  if (process.platform === 'win32') {
    for (const letter of 'CDEFGHIJKLMNOPQRSTUVWXYZ') {
      const root = `${letter}:\\`
      try {
        if (fs.existsSync(root)) drives.push({ name: `${letter}:`, path: root, label: '', driveType: 'fixed' })
      } catch {
        // An unreadable or empty drive letter is simply not offered.
      }
    }
  }
  if (drives.length === 0)
    drives.push({ name: '/', path: path.parse(os.homedir()).root, label: '', driveType: 'fixed' })
  return drives
}

/** Parse PowerShell `[System.IO.DriveInfo]::GetDrives()` JSON output into normalized drive records. */
export function parseDriveInfoJson(rawText) {
  const text = String(rawText || '').trim()
  if (!text) return []
  let parsed = null
  try {
    parsed = JSON.parse(text)
  } catch {
    return []
  }
  const rows = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' ? [parsed] : []
  const out = []
  const seen = new Set()
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    const rawPath = String(row.path || row.Name || '').trim()
    if (!rawPath) continue
    const key = rawPath.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const name = String(row.name || rawPath.replace(/\\+$/, '')).trim() || rawPath
    const label = String(row.label || row.VolumeLabel || '').trim()
    const driveType = normalizeDriveType(row.kind || row.driveType || row.DriveType)
    out.push({ name, path: rawPath, label, driveType })
  }
  return out
}

/**
 * Async drive discovery with real Windows volume labels and drive types
 * (`fixed` / `network` / `removable`), gracefully falling back to sync `listDrives()`.
 */
export async function listDrivesDetailed() {
  const fallback = listDrives()
  if (process.platform !== 'win32') return fallback
  const psScript =
    "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; [System.IO.DriveInfo]::GetDrives() | Where-Object { $_.IsReady } | ForEach-Object { [PSCustomObject]@{ name=$_.Name.TrimEnd('\\'); path=$_.Name; label=$_.VolumeLabel; kind=$_.DriveType.ToString() } } | ConvertTo-Json -Compress"
  const detailed = await new Promise((resolve) => {
    try {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psScript],
        { timeout: 2200, maxBuffer: 1024 * 1024, windowsHide: true, encoding: 'utf8' },
        (error, stdout) => {
          if (error || !stdout) return resolve([])
          resolve(parseDriveInfoJson(stdout))
        },
      )
    } catch {
      resolve([])
    }
  })
  if (detailed.length === 0) return fallback
  const byKey = new Map(detailed.map((d) => [d.path.toLowerCase(), d]))
  const merged = detailed.slice()
  for (const item of fallback) {
    const key = item.path.toLowerCase()
    if (!byKey.has(key)) merged.push(item)
  }
  merged.sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }))
  return merged
}

/** Browse roots for this machine. */
export function roots() {
  const home = os.homedir()
  return {
    platform: process.platform,
    home,
    desktop: resolveDesktop(home),
    downloads: resolveKnownSubdir(home, ['Downloads', '下载']),
    documents: resolveKnownSubdir(home, ['Documents', '文档']),
    drives: listDrives(),
  }
}

/**
 * Bounded direct-children summary of a folder for the Space preview panel.
 * Scans up to `maxScan` entries so huge directories return instantaneously.
 */
export async function previewDirectorySummary(target, options = {}) {
  const dir = path.resolve(String(target || ''))
  const childLimit = Number.isFinite(Number(options.childLimit)) ? Math.max(1, Number(options.childLimit)) : 8
  const maxScan = Number.isFinite(Number(options.maxScan)) ? Math.max(childLimit, Number(options.maxScan)) : 2000
  const rootStat = await fsp.lstat(dir)
  const dirents = await fsp.readdir(dir, { withFileTypes: true })
  const truncated = dirents.length > maxScan
  const slice = truncated ? dirents.slice(0, maxScan) : dirents

  let dirCount = 0
  let fileCount = 0
  let totalBytes = 0
  const items = []

  await Promise.all(
    slice.map(async (dirent) => {
      if (SKIP.has(dirent.name)) return
      const full = path.join(dir, dirent.name)
      const isDir = dirent.isDirectory()
      let size = 0
      if (isDir) {
        dirCount += 1
      } else {
        fileCount += 1
        try {
          const st = await fsp.lstat(full)
          size = Number(st.size) || 0
          totalBytes += size
        } catch {
          /* ignore vanished/unreadable entry */
        }
      }
      items.push({ name: dirent.name, path: full, dir: isDir, size })
    }),
  )

  items.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name, 'zh', { numeric: true }) : a.dir ? -1 : 1))
  const name = path.basename(dir) || dir
  return {
    kind: 'dir',
    name,
    path: dir,
    mtime: Number(rootStat.mtimeMs) || 0,
    dirCount,
    fileCount,
    totalBytes,
    truncated,
    children: items.slice(0, childLimit),
    hasMoreChildren: items.length > childLimit || truncated,
  }
}

/** Parse batched Windows `.lnk` target resolution JSON into a Map keyed by lowercase filename. */
export function parseShortcutMetaJson(rawText) {
  const map = new Map()
  const text = String(rawText || '').trim()
  if (!text) return map
  let parsed = null
  try {
    parsed = JSON.parse(text)
  } catch {
    return map
  }
  const rows = Array.isArray(parsed) ? parsed : parsed && typeof parsed === 'object' ? [parsed] : []
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    const name = String(row.name || '').trim()
    if (!name) continue
    const target = String(row.target || '').trim()
    const isDir = row.isDir === true
    if (isDir) {
      map.set(name.toLowerCase(), { kind: 'dir', targetExt: '' })
      continue
    }
    const base = target.replace(/[\\/]+$/, '')
    const dot = base.lastIndexOf('.')
    const sep = Math.max(base.lastIndexOf('\\'), base.lastIndexOf('/'))
    const ext = dot > sep && dot > 0 ? base.slice(dot + 1).toLowerCase() : ''
    if (!ext || SHORTCUT_APP_EXTS.has(ext)) {
      map.set(name.toLowerCase(), { kind: 'app', targetExt: ext })
    } else {
      map.set(name.toLowerCase(), { kind: 'file', targetExt: ext })
    }
  }
  return map
}

async function resolveWindowsShortcuts(dir, lnkNames, options = {}) {
  if (process.platform !== 'win32' || !Array.isArray(lnkNames) || lnkNames.length === 0) return new Map()
  if (options && options.signal && options.signal.aborted) return new Map()
  const psScript =
    "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; $d=$env:DSH_LNK_DIR; $sh=New-Object -ComObject WScript.Shell; Get-ChildItem -LiteralPath $d -Filter '*.lnk' -File -ErrorAction SilentlyContinue | ForEach-Object { try { $s=$sh.CreateShortcut($_.FullName); $tp=[string]$s.TargetPath; $isDir=$false; if($tp -and (Test-Path -LiteralPath $tp -PathType Container)){ $isDir=$true }; [PSCustomObject]@{ name=$_.Name; target=$tp; isDir=$isDir } } catch {} } | ConvertTo-Json -Compress"
  return new Promise((resolve) => {
    try {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', psScript],
        {
          timeout: 1600,
          maxBuffer: 1024 * 1024,
          windowsHide: true,
          encoding: 'utf8',
          env: Object.assign({}, process.env, { DSH_LNK_DIR: dir }),
        },
        (error, stdout) => {
          if (error || !stdout) return resolve(new Map())
          resolve(parseShortcutMetaJson(stdout))
        },
      )
    } catch {
      resolve(new Map())
    }
  })
}

/** One directory's direct children, directories first, in stable name order. */
export async function listTree(target, options = {}) {
  const dir = path.resolve(String(target && String(target).length ? target : roots().desktop))
  const dirents = await fsp.readdir(dir, { withFileTypes: true, signal: options.signal })
  const filtered = dirents.filter((dirent) => !SKIP.has(dirent.name))
  const entries = new Array(filtered.length)
  const concurrency = Math.min(16, Math.max(1, filtered.length))
  let cursor = 0
  const worker = async () => {
    while (cursor < filtered.length) {
      if (options && options.signal && options.signal.aborted) break
      const idx = cursor++
      const dirent = filtered[idx]
      const full = path.join(dir, dirent.name)
      let size = 0
      let mtime = 0
      let birthtime = 0
      let isDir = dirent.isDirectory()
      try {
        const stat = await fsp.stat(full)
        isDir = stat.isDirectory()
        size = isDir ? 0 : stat.size
        mtime = stat.mtimeMs
        birthtime = Number(stat.birthtimeMs) || 0
      } catch {
        // A vanished or unreadable entry still lists by name.
      }
      entries[idx] = { name: dirent.name, path: full, dir: isDir, size, mtime, birthtime }
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker))
  const resolvedEntries = entries.filter(Boolean)
  const lnkEntries = resolvedEntries.filter((entry) => !entry.dir && /\.lnk$/i.test(entry.name))
  if (lnkEntries.length > 0 && process.platform === 'win32') {
    const shortcutMap = await resolveWindowsShortcuts(
      dir,
      lnkEntries.map((entry) => entry.name),
      options,
    )
    for (const entry of lnkEntries) {
      const meta = shortcutMap.get(entry.name.toLowerCase())
      if (meta) entry.shortcut = meta
    }
  }
  resolvedEntries.sort((a, b) =>
    a.dir === b.dir ? a.name.localeCompare(b.name, 'zh', { numeric: true }) : a.dir ? -1 : 1,
  )
  return { path: dir, parent: path.dirname(dir), entries: resolvedEntries }
}

async function freePath(target) {
  const dir = path.dirname(target)
  const ext = path.extname(target)
  const base = path.basename(target, ext)
  for (let attempt = 1; attempt < 1000; attempt += 1) {
    const candidate = path.join(dir, `${base} (${attempt})${ext}`)
    try {
      await fsp.access(candidate)
    } catch {
      return candidate
    }
  }
  throw new Error('copyTree: 无法生成不冲突的目标名')
}

async function exists(target) {
  try {
    await fsp.lstat(target)
    return true
  } catch {
    return false
  }
}

function throwIfAborted(signal) {
  if (signal && signal.aborted) throw createAbortError()
}

/**
 * Remove a file, symlink or directory tree using raw unpatched fs.
 * On Windows, read-only files inside folders (e.g. `.git` or app resources) can
 * reject `unlink`/`rm` with EPERM/EACCES; relax permissions and retry once.
 */
export async function safeRemove(target, options = {}) {
  const full = path.resolve(String(target || ''))
  if (!full) return
  try {
    await fsp.rm(full, { recursive: true, force: true, maxRetries: 3, retryDelay: 60 })
    return
  } catch (error) {
    if (!error || (error.code !== 'EPERM' && error.code !== 'EACCES')) throw error
  }
  const relax = async (entryPath) => {
    let stat
    try {
      stat = await fsp.lstat(entryPath)
    } catch {
      return
    }
    if (stat.isDirectory()) {
      let names = []
      try {
        names = await fsp.readdir(entryPath)
      } catch {
        names = []
      }
      for (const name of names) await relax(path.join(entryPath, name))
      await fsp.chmod(entryPath, 0o777).catch(() => {})
    } else if (!stat.isSymbolicLink()) {
      await fsp.chmod(entryPath, 0o666).catch(() => {})
    }
  }
  await relax(full)
  await fsp.rm(full, { recursive: true, force: true, maxRetries: 3, retryDelay: 60 })
}

/**
 * Fast bounded pre-scan counting files and bytes for progress reporting.
 * Stops early if `maxMs` or `maxEntries` is reached so huge directories never stall start.
 */
export async function measureTree(paths, options = {}) {
  const list = Array.isArray(paths) ? paths : paths ? [paths] : []
  const signal = options.signal || null
  const maxEntries = Number.isFinite(Number(options.maxEntries)) ? Math.max(1, Number(options.maxEntries)) : 100000
  const maxMs = Number.isFinite(Number(options.maxMs)) ? Math.max(20, Number(options.maxMs)) : 1200
  const startedAt = Date.now()
  let files = 0
  let bytes = 0
  let visited = 0
  let complete = true

  async function walk(entryPath) {
    throwIfAborted(signal)
    if (visited >= maxEntries || Date.now() - startedAt > maxMs) {
      complete = false
      return
    }
    let stat
    try {
      stat = await fsp.lstat(entryPath)
    } catch {
      return
    }
    visited += 1
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      files += 1
      bytes += Number(stat.size) || 0
      return
    }
    let dirents
    try {
      dirents = await fsp.readdir(entryPath, { withFileTypes: true })
    } catch {
      return
    }
    for (const dirent of dirents) {
      if (visited >= maxEntries || Date.now() - startedAt > maxMs) {
        complete = false
        return
      }
      await walk(path.join(entryPath, dirent.name))
    }
  }

  for (const item of list) {
    if (!item) continue
    await walk(path.resolve(String(item)))
    if (!complete) break
  }
  return { files, bytes, complete }
}

async function copySingleFile(src, dst, stat, options) {
  const signal = options && options.signal ? options.signal : null
  const onProgress = options && typeof options.onProgress === 'function' ? options.onProgress : null
  const size = Number(stat && stat.size) || 0
  throwIfAborted(signal)

  if ((!signal && !onProgress) || size <= CHUNK_COPY_THRESHOLD) {
    await fsp.copyFile(src, dst)
    if (onProgress) onProgress({ filesDelta: 1, bytesDelta: size, currentPath: src })
    return
  }

  let srcHandle = null
  let dstHandle = null
  const buffer = Buffer.allocUnsafe(Math.min(CHUNK_COPY_SIZE, Math.max(65536, size)))
  try {
    srcHandle = await fsp.open(src, 'r')
    dstHandle = await fsp.open(dst, 'w')
    let position = 0
    while (true) {
      throwIfAborted(signal)
      const { bytesRead } = await srcHandle.read(buffer, 0, buffer.length, position)
      if (bytesRead <= 0) break
      let written = 0
      while (written < bytesRead) {
        const res = await dstHandle.write(buffer, written, bytesRead - written, position + written)
        written += res.bytesWritten
      }
      position += bytesRead
      if (onProgress) onProgress({ filesDelta: 0, bytesDelta: bytesRead, currentPath: src })
    }
    if (onProgress) onProgress({ filesDelta: 1, bytesDelta: 0, currentPath: src })
  } catch (error) {
    if (dstHandle) {
      await dstHandle.close().catch(() => {})
      dstHandle = null
    }
    await fsp.unlink(dst).catch(() => {})
    throw error
  } finally {
    if (srcHandle) await srcHandle.close().catch(() => {})
    if (dstHandle) await dstHandle.close().catch(() => {})
  }
  if (stat && stat.atime && stat.mtime) {
    await fsp.utimes(dst, stat.atime, stat.mtime).catch(() => {})
  }
}

async function copyEntryRecursive(src, dst, options) {
  const signal = options && options.signal ? options.signal : null
  const onProgress = options && typeof options.onProgress === 'function' ? options.onProgress : null
  throwIfAborted(signal)

  const stat = await fsp.lstat(src)
  if (stat.isSymbolicLink()) {
    const linkTarget = await fsp.readlink(src)
    await fsp.symlink(linkTarget, dst)
    if (onProgress) onProgress({ filesDelta: 1, bytesDelta: 0, currentPath: src })
    return
  }
  if (!stat.isDirectory()) {
    await copySingleFile(src, dst, stat, options)
    return
  }

  await ensureDirectory(dst)
  const dirents = await fsp.readdir(src, { withFileTypes: true })
  for (const dirent of dirents) {
    throwIfAborted(signal)
    await copyEntryRecursive(path.join(src, dirent.name), path.join(dst, dirent.name), options)
  }
}

/**
 * Make sure a directory exists without ever calling mkdir on one that is
 * already there: on Windows `mkdir('D:\\', { recursive: true })` fails with
 * EPERM even though the volume root obviously exists.
 */
export async function ensureDirectory(directory) {
  if (!directory) return
  try {
    if ((await fsp.stat(directory)).isDirectory()) return
  } catch {
    // Missing: create it below.
  }
  try {
    await fsp.mkdir(directory, { recursive: true })
  } catch (error) {
    // Losing the race to another creator, or a volume root that already
    // exists, is success as long as the directory is there now.
    try {
      if ((await fsp.stat(directory)).isDirectory()) return
    } catch {
      /* Report the original failure. */
    }
    throw error
  }
}

const CASE_FOLD_FS = process.platform === 'win32' || process.platform === 'darwin'
const WINDOWS_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i

function foldPath(targetPath) {
  const resolved = path.resolve(String(targetPath || ''))
  const trimmed = resolved.replace(/[\\/]+$/, '')
  const root = path.parse(resolved).root.replace(/[\\/]+$/, '')
  const normalized = trimmed || root || resolved
  return CASE_FOLD_FS ? normalized.toLowerCase() : normalized
}

function isSameOrDescendant(parentPath, childPath) {
  const p = foldPath(parentPath)
  const c = foldPath(childPath)
  if (!p || !c) return false
  if (p === c) return true
  const prefix = p.endsWith(path.sep) ? p : p + path.sep
  return c.startsWith(prefix)
}

export function validateSingleEntryName(rawName, label = '文件名') {
  const name = String(rawName === undefined || rawName === null ? '' : rawName).trim()
  if (!name) throw new Error(`${label}: 名称不能为空`)
  if (name === '.' || name === '..') throw new Error(`${label}: 名称非法`)
  if (/[\x00-\x1f\\/:*?"<>|]/.test(name)) {
    throw new Error(`${label}: 名称包含非法字符 \\ / : * ? " < > |`)
  }
  if (/[. ]$/.test(name)) {
    throw new Error(`${label}: 名称不能以点或空格结尾`)
  }
  if (WINDOWS_RESERVED_NAME_RE.test(name)) {
    throw new Error(`${label}: 名称使用了 Windows 系统保留名称 "${name}"`)
  }
  return name
}

/**
 * Copy or move one file or directory.
 *
 * `destination` is either an existing directory to put the source inside, or
 * the final target path. `conflict` decides what an existing target means:
 * `skip`, `rename` (default, appends " (n)") or `overwrite`.
 */
export async function copyTree(source, destination, options = {}) {
  const rawSrc = String(source || '').trim()
  const rawDst = String(destination || '').trim()
  if (!rawSrc || !rawDst) throw new Error('copyTree: 源或目标路径不能为空')
  const src = path.resolve(rawSrc)
  const dstInput = path.resolve(rawDst)
  const mode = options.mode === 'move' ? 'move' : 'copy'
  const conflict = options.conflict === 'skip' || options.conflict === 'overwrite' ? options.conflict : 'rename'
  const exactTarget = options.exactTarget === true
  const signal = options.signal || null
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null

  throwIfAborted(signal)
  const info = await fsp.lstat(src)
  let target = dstInput
  if (!exactTarget) {
    try {
      if ((await fsp.stat(dstInput)).isDirectory()) target = path.join(dstInput, path.basename(src))
    } catch {
      // The destination does not exist yet: it is the final path.
    }
  }

  const sameAsSelf = foldPath(target) === foldPath(src)
  if (info.isDirectory() && isSameOrDescendant(src, target) && !sameAsSelf) {
    throw new Error('copyTree: 不能将文件夹复制或移动到其自身子目录')
  }
  if (sameAsSelf && !(mode === 'copy' && conflict === 'rename')) {
    throw new Error('copyTree: 源与目标是同一个路径')
  }

  if (sameAsSelf || (await exists(target))) {
    if (conflict === 'skip') {
      return { source: src, destination: target, skipped: true, moved: false }
    }
    if (conflict === 'rename') {
      target = await freePath(target)
    } else {
      await safeRemove(target, { signal })
    }
  }

  throwIfAborted(signal)
  if (mode === 'move') {
    try {
      await fsp.rename(src, target)
      if (onProgress) {
        const weight = info.isFile() ? Number(info.size) || 0 : 0
        onProgress({ filesDelta: 1, bytesDelta: weight, currentPath: src })
      }
      return { source: src, destination: target, skipped: false, moved: true }
    } catch (error) {
      if (!error || error.code !== 'EXDEV') throw error
      // Across volumes: fall through to raw-fs recursive copy + remove.
    }
  }

  await ensureDirectory(path.dirname(target))
  try {
    await copyEntryRecursive(src, target, { signal, onProgress })
  } catch (error) {
    // Never leave a half-copied destination behind on abort or copy error.
    await safeRemove(target).catch(() => {})
    throw error
  }

  if (mode === 'move') {
    if (signal && signal.aborted) {
      await safeRemove(target).catch(() => {})
      throw createAbortError()
    }
    try {
      await safeRemove(src)
    } catch (error) {
      // Keep the error surfaced; if removal was aborted or failed before deletion finished, do not silently swallow.
      if (isAbortError(error)) {
        await safeRemove(target).catch(() => {})
      }
      throw error
    }
  }

  return { source: src, destination: target, skipped: false, moved: mode === 'move' }
}

/**
 * Rename one file or directory in place.
 *
 * The name is a single path component: separators and Windows-reserved
 * characters are rejected rather than silently mangled.
 */
export async function renameTree(source, newName, options = {}) {
  const rawSource = String(source || '').trim()
  if (!rawSource) throw new Error('renameTree: 源路径不能为空')
  const src = path.resolve(rawSource)
  const name = validateSingleEntryName(newName, 'renameTree')

  const target = path.join(path.dirname(src), name)
  if (path.resolve(target) === src) return { source: src, destination: target, unchanged: true }

  // A case-only rename compares equal on Windows even though the strings
  // differ, so it must not be treated as "target already exists".
  const caseOnly = CASE_FOLD_FS && foldPath(target) === foldPath(src)
  if (!caseOnly && (await exists(target))) {
    if (options.conflict === 'overwrite') await safeRemove(target)
    else throw new Error('renameTree: 目标名称已存在')
  }

  await fsp.rename(src, target)
  return { source: src, destination: target, unchanged: false }
}

/**
 * Raw bytes of one image, for the browser to decode and scale.
 *
 * The kernel deliberately does not resample: a GPU decode in the page is
 * faster than any server-side thumbnailer and costs no extra copy.
 */
export async function thumb(target, options = {}) {
  const file = path.resolve(String(target || ''))
  const maxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : MAX_THUMB_BYTES
  const info = await fsp.stat(file)
  if (!info.isFile()) throw new Error('thumb: 不是文件')
  if (info.size > maxBytes) throw new Error(`thumb: 文件超过 ${maxBytes} 字节上限`)
  const bytes = await fsp.readFile(file)
  const ext = path.extname(file).slice(1).toLowerCase()
  return {
    path: file,
    name: path.basename(file),
    mime: IMAGE_MIME[ext] || 'application/octet-stream',
    size: info.size,
    bytes: bytes.toString('base64'),
  }
}

/**
 * Bounded recursive walk. Without `query` it lists everything under `root`;
 * with one it keeps only names containing it (case-insensitive).
 */
export async function index(rootPath, options = {}) {
  const start = path.resolve(String(rootPath || ''))
  const maxDepth = Number(options.maxDepth) >= 0 ? Number(options.maxDepth) : DEFAULT_MAX_DEPTH
  const maxEntries = Number(options.maxEntries) > 0 ? Number(options.maxEntries) : MAX_INDEX_ENTRIES
  const maxScanned = Number(options.maxScanned) > 0 ? Number(options.maxScanned) : 200000
  const signal = options.signal || null
  const query = typeof options.query === 'string' ? options.query.trim().toLowerCase() : ''

  const entries = []
  let scanned = 0
  let truncated = false

  async function walk(dir, depth) {
    if (truncated) return
    if (signal && signal.aborted) {
      truncated = true
      return
    }
    let dirents
    try {
      dirents = await fsp.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const dirent of dirents) {
      if (truncated || (signal && signal.aborted)) {
        truncated = true
        return
      }
      if (SKIP.has(dirent.name)) continue
      if (scanned >= maxScanned) {
        truncated = true
        return
      }
      const full = path.join(dir, dirent.name)
      const isDir = dirent.isDirectory()
      scanned += 1
      if (!query || dirent.name.toLowerCase().includes(query)) {
        if (entries.length >= maxEntries) {
          truncated = true
          return
        }
        let size = 0
        let mtime = 0
        try {
          const stat = await fsp.stat(full)
          size = stat.size
          mtime = stat.mtimeMs
        } catch {
          // Still list the name.
        }
        entries.push({ name: dirent.name, path: full, dir: isDir, size, mtime, depth })
      }
      if (isDir && depth < maxDepth) await walk(full, depth + 1)
    }
  }

  await walk(start, 0)
  return { root: start, scanned, truncated, entries }
}

/**
 * Open a path with the platform's default application.
 * Detached: the launched app outlives the request.
 * @param {string} target absolute path
 * @returns {Promise<void>}
 */
export async function openPath(target) {
  const { spawn } = await import('node:child_process')
  const { resolve } = await import('node:path')
  const raw = String(target || '').trim()
  if (!raw) throw new Error('路径为空')
  const full = resolve(raw)
  const stat = await fsp.lstat(full)

  const launch = (command, args) => {
    const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true })
    child.unref()
  }

  if (process.platform === 'win32') {
    if (stat.isDirectory()) {
      const child = spawn('explorer.exe', [full], { detached: true, stdio: 'ignore', windowsHide: false })
      child.unref()
      return
    }
    // Encode path in UTF-8 Base64 so PowerShell receives it literally with zero shell metacharacter parsing (`&`, `|`, etc.).
    const encoded = Buffer.from(full, 'utf8').toString('base64')
    const script =
      `$p = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${encoded}')); ` +
      'Start-Process -LiteralPath $p'
    launch('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script])
    return
  }
  if (process.platform === 'darwin') {
    launch('open', [full])
    return
  }
  launch('xdg-open', [full])
}

/**
 * Reveal a file or folder in the platform file manager.
 * @param {string} target absolute path
 * @returns {Promise<void>}
 */
export async function revealPath(target) {
  const { spawn } = await import('node:child_process')
  const { dirname, resolve } = await import('node:path')
  const full = resolve(String(target || ''))
  if (!full) throw new Error('路径为空')
  await fsp.lstat(full)

  const launch = (command, args) => {
    const child = spawn(command, args, { detached: true, stdio: 'ignore', windowsHide: true })
    child.unref()
  }

  if (process.platform === 'win32') {
    const child = spawn('explorer.exe', ['/select,"' + full + '"'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
      windowsVerbatimArguments: true,
    })
    child.unref()
    return
  }
  if (process.platform === 'darwin') {
    launch('open', ['-R', full])
    return
  }
  launch('xdg-open', [dirname(full)])
}

/**
 * Move a file or folder into the operating system's native Recycle Bin / Trash.
 * @param {string} target absolute path
 * @returns {Promise<void>}
 */
export async function moveToSystemTrash(target) {
  const { execFile } = await import('node:child_process')
  const { resolve } = await import('node:path')
  const full = resolve(String(target || ''))
  if (!full) throw new Error('路径为空')
  await fsp.lstat(full)

  const run = (command, args) =>
    new Promise((resolvePromise, rejectPromise) => {
      try {
        execFile(command, args, { windowsHide: true, timeout: 15000 }, (error, _stdout, stderr) => {
          if (error) {
            const detail = String(stderr || (error && error.message) || error || '').trim()
            rejectPromise(new Error(detail || '移入系统回收站失败'))
            return
          }
          resolvePromise()
        })
      } catch (error) {
        rejectPromise(error)
      }
    })

  if (process.platform === 'win32') {
    const encoded = Buffer.from(full, 'utf8').toString('base64')
    const script =
      'Add-Type -AssemblyName Microsoft.VisualBasic; ' +
      `$p = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String('${encoded}')); ` +
      'if (Test-Path -LiteralPath $p -PathType Container) { ' +
      "[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($p, 'OnlyErrorDialogs', 'SendToRecycleBin') " +
      '} elseif (Test-Path -LiteralPath $p) { ' +
      "[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, 'OnlyErrorDialogs', 'SendToRecycleBin') " +
      '}'
    await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', script])
    return
  }
  if (process.platform === 'darwin') {
    const escaped = full.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
    await run('osascript', ['-e', `tell application "Finder" to delete POSIX file "${escaped}"`])
    return
  }
  try {
    await run('gio', ['trash', full])
  } catch {
    await run('trash-put', [full])
  }
}

/**
 * Query available and total disk space for the volume containing `targetPath`.
 * Uses Node's native `fs.promises.statfs` with graceful null fallback.
 */
export async function diskSpace(targetPath) {
  let candidate = path.resolve(String(targetPath || roots().desktop || os.homedir()))
  for (let hop = 0; hop < 8; hop += 1) {
    try {
      const st = await fsp.stat(candidate)
      if (!st.isDirectory()) candidate = path.dirname(candidate)
      break
    } catch {
      const parent = path.dirname(candidate)
      if (parent === candidate) break
      candidate = parent
    }
  }
  if (typeof fsp.statfs !== 'function') {
    return { path: candidate, freeBytes: null, totalBytes: null }
  }
  try {
    const info = await fsp.statfs(candidate)
    const bsize = Number(info.bsize) || 0
    const bavail = Number(info.bavail)
    const blocks = Number(info.blocks)
    const freeBytes = Number.isFinite(bavail) && bsize > 0 ? Math.max(0, bavail * bsize) : null
    const totalBytes = Number.isFinite(blocks) && bsize > 0 ? Math.max(0, blocks * bsize) : null
    return { path: candidate, freeBytes, totalBytes }
  } catch {
    return { path: candidate, freeBytes: null, totalBytes: null }
  }
}

/** Stat metadata (size, mtime, birthtime, dir) for one or more paths. */
export async function statMeta(targets) {
  const list = (Array.isArray(targets) ? targets : targets ? [targets] : [])
    .map((p) => path.resolve(String(p || '')))
    .filter(Boolean)
  const items = []
  for (const full of list) {
    try {
      const st = await fsp.lstat(full)
      const isSymlink = st.isSymbolicLink()
      let isDir = !isSymlink && st.isDirectory()
      let size = isDir ? 0 : Number(st.size) || 0
      if (isSymlink) {
        try {
          const targetStat = await fsp.stat(full)
          isDir = targetStat.isDirectory()
          size = isDir ? 0 : Number(targetStat.size) || 0
        } catch {
          /* broken symlink */
        }
      }
      items.push({
        path: full,
        name: path.basename(full) || full,
        dir: isDir,
        isSymlink,
        size,
        mtime: Number(st.mtimeMs) || 0,
        birthtime: Number(st.birthtimeMs) || 0,
      })
    } catch {
      /* skip missing */
    }
  }
  return { items }
}

/** Generate a Finder-style duplicate sibling path (`名称 副本.ext`, `名称 副本 2.ext`, ...). */
export async function uniqueDuplicatePath(sourcePath) {
  const full = path.resolve(String(sourcePath || ''))
  const st = await fsp.lstat(full)
  const dir = path.dirname(full)
  const baseName = path.basename(full)
  let stem = baseName
  let ext = ''
  if (!st.isDirectory()) {
    const dot = baseName.lastIndexOf('.')
    if (dot > 0) {
      stem = baseName.slice(0, dot)
      ext = baseName.slice(dot)
    }
  }
  const first = path.join(dir, `${stem} 副本${ext}`)
  if (!(await exists(first))) return first
  for (let i = 2; i < 1000; i += 1) {
    const candidate = path.join(dir, `${stem} 副本 ${i}${ext}`)
    if (!(await exists(candidate))) return candidate
  }
  throw new Error('duplicate: 无法生成不冲突的副本名称')
}

/** Generate an auto-incremented non-colliding folder path (`新建文件夹`, `新建文件夹 2`, ...). */
export async function uniqueFolderPath(parentDir, baseName = '新建文件夹') {
  const rawDir = String(parentDir || '').trim()
  if (!rawDir) throw new Error('uniqueFolderPath: 缺少目标目录')
  const dir = path.resolve(rawDir)
  const clean = validateSingleEntryName(baseName || '新建文件夹', 'uniqueFolderPath')
  const first = path.join(dir, clean)
  if (!(await exists(first))) return first
  for (let i = 2; i < 1000; i += 1) {
    const candidate = path.join(dir, `${clean} ${i}`)
    if (!(await exists(candidate))) return candidate
  }
  throw new Error('uniqueFolderPath: 无法生成不冲突的文件夹名')
}

/**
 * Atomic 2-phase batch rename supporting circular / overlapping renames
 * (e.g. `a.txt -> b.txt`, `b.txt -> a.txt`). Rolls back every completed step
 * if any rename fails.
 * @param {Array<{from: string, to: string}>} rawPairs
 */
export async function batchRenamePairs(rawPairs) {
  const list = Array.isArray(rawPairs) ? rawPairs : []
  const normalized = []
  const caseFold = CASE_FOLD_FS
  const foldKey = (p) => (caseFold ? p.toLowerCase() : p)

  const srcSet = new Set()
  const dstSet = new Set()

  for (const item of list) {
    if (!item || !item.from || !item.to) continue
    const from = path.resolve(String(item.from))
    const to = path.resolve(String(item.to))
    if (foldKey(path.dirname(from)) !== foldKey(path.dirname(to))) {
      throw new Error(`batchRename: 禁止跨目录重命名 "${path.basename(to)}"`)
    }
    const toName = validateSingleEntryName(path.basename(to), 'batchRename')
    if (from === to) continue
    const srcKey = foldKey(from)
    const dstKey = foldKey(to)
    if (srcSet.has(srcKey)) throw new Error('batchRename: 存在重复的源路径')
    if (dstSet.has(dstKey)) throw new Error(`batchRename: 目标名称冲突 "${toName}"`)
    srcSet.add(srcKey)
    dstSet.add(dstKey)
    normalized.push({ from, to })
  }

  for (let i = 0; i < normalized.length; i += 1) {
    for (let j = i + 1; j < normalized.length; j += 1) {
      if (
        isSameOrDescendant(normalized[i].from, normalized[j].from) ||
        isSameOrDescendant(normalized[j].from, normalized[i].from)
      ) {
        throw new Error('batchRename: 不支持同时重命名父目录及其子项')
      }
    }
  }

  if (normalized.length === 0) return { renamed: [] }

  // Pre-validate every source exists and no external (non-source) target collides.
  for (const pair of normalized) {
    if (!(await exists(pair.from))) {
      throw new Error(`batchRename: 找不到源文件 "${path.basename(pair.from)}"`)
    }
    const dstKey = foldKey(pair.to)
    const isSelfOrSwapped = srcSet.has(dstKey)
    if (!isSelfOrSwapped && (await exists(pair.to))) {
      throw new Error(`batchRename: 目标名称已存在 "${path.basename(pair.to)}"`)
    }
  }

  const token = randomUUID().slice(0, 8)
  const staged = []
  const finalized = []

  try {
    // Phase 1: move every source to a unique temporary sibling name.
    for (let i = 0; i < normalized.length; i += 1) {
      const pair = normalized[i]
      const temp = path.join(path.dirname(pair.from), `.__dsh_br_${token}_${i}`)
      await fsp.rename(pair.from, temp)
      staged.push({ from: pair.from, temp, to: pair.to })
    }
    // Phase 2: move every temporary path to its final destination.
    for (const item of staged) {
      await fsp.rename(item.temp, item.to)
      finalized.push(item)
    }
    return { renamed: normalized }
  } catch (error) {
    // Roll back finalized items back to temp, then all staged items back to `from`.
    for (const item of finalized.slice().reverse()) {
      await fsp.rename(item.to, item.temp).catch(() => {})
    }
    for (const item of staged.slice().reverse()) {
      await fsp.rename(item.temp, item.from).catch(() => {})
    }
    throw error
  }
}

export async function archive(target, options = {}) {
  const opts = options && typeof options === 'object' ? options : {}
  const op = String(opts.op || 'compress')
  if (op === 'list') return listArchiveEntries(target, opts)
  if (op === 'inspect') return inspectExtractConflicts(target, opts.destDir, opts)
  if (op === 'extract') {
    return extractArchive(target, Object.assign({}, opts, { copyTree, safeRemove }))
  }
  const sources = Array.isArray(opts.sources) && opts.sources.length > 0 ? opts.sources : target ? [target] : []
  return compressToZip(sources, opts)
}
