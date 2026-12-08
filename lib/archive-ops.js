/**
 * Archive operations: ZIP compression and multi-format extraction/listing
 * (`.zip`, `.tar`, `.tar.gz`, `.tgz`, `.7z`).
 *
 * Uses the OS-native `bsdtar` (`C:\Windows\System32\tar.exe` on Windows,
 * `tar` / `zip` / `unzip` on POSIX) so zero third-party npm dependencies are
 * needed. Every extraction runs a strict Zip Slip validation pass before
 * touching disk and stages into a temporary directory so aborts/errors leave
 * no partial artifacts behind.
 */
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { createAbortError, isAbortError, rawFsp as fsp } from './raw-fs.js'

export const ARCHIVE_EXTENSIONS = Object.freeze(['zip', 'tar', 'tgz', '7z'])
const ENCRYPTED_ARCHIVE_RE = /passphrase|password|encrypted|unsupported.*encrypt|wrong\s+password/i

function resolveTarCommand() {
  if (process.platform === 'win32') {
    const sysRoot = process.env.SystemRoot || 'C:\\Windows'
    return path.join(sysRoot, 'System32', 'tar.exe')
  }
  return 'tar'
}

export function isArchiveName(name) {
  const lower = String(name || '')
    .trim()
    .toLowerCase()
  if (!lower) return false
  if (lower.endsWith('.tar.gz')) return true
  const dot = lower.lastIndexOf('.')
  if (dot <= 0) return false
  return ARCHIVE_EXTENSIONS.includes(lower.slice(dot + 1))
}

export function stripArchiveSuffix(name) {
  const raw = path.basename(String(name || '').trim())
  if (!raw) return '归档'
  const lower = raw.toLowerCase()
  if (lower.endsWith('.tar.gz')) return raw.slice(0, -7) || '归档'
  const dot = raw.lastIndexOf('.')
  if (dot > 0) return raw.slice(0, dot) || '归档'
  return raw
}

/**
 * Validate archive member paths against Zip Slip (`..`, absolute paths,
 * Windows drive prefixes, NUL bytes).
 */
export function validateArchiveEntries(entries) {
  const cleaned = []
  for (const raw of Array.isArray(entries) ? entries : []) {
    const line = String(raw || '').trim()
    if (!line) continue
    if (line.indexOf('\0') >= 0) {
      return { ok: false, unsafeEntry: line, reason: '包含空字节' }
    }
    const normalized = line.replace(/\\/g, '/')
    if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) {
      return { ok: false, unsafeEntry: line, reason: '包含绝对路径或盘符' }
    }
    const parts = normalized.split('/').filter(Boolean)
    if (parts.some((seg) => seg === '..')) {
      return { ok: false, unsafeEntry: line, reason: '包含路径穿越 (..)' }
    }
    cleaned.push(normalized)
  }
  return { ok: true, entries: cleaned }
}

function runCommand(command, args, options = {}) {
  const signal = options.signal || null
  const cwd = options.cwd || undefined
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(createAbortError())
      return
    }
    let settled = false
    let child = null
    const finish = (err, value) => {
      if (settled) return
      settled = true
      if (signal && onAbort) {
        try {
          signal.removeEventListener('abort', onAbort)
        } catch {
          /* ignore */
        }
      }
      if (err) reject(err)
      else resolve(value)
    }
    const onAbort = () => {
      if (child && !child.killed) {
        try {
          child.kill()
        } catch {
          /* ignore */
        }
      }
      finish(createAbortError())
    }
    if (signal) signal.addEventListener('abort', onAbort, { once: true })

    try {
      child = spawn(command, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      finish(error)
      return
    }

    const outChunks = []
    const errChunks = []
    child.stdout.on('data', (chunk) => outChunks.push(chunk))
    child.stderr.on('data', (chunk) => errChunks.push(chunk))
    child.on('error', (error) => finish(error))
    child.on('close', (code) => {
      const stdout = Buffer.concat(outChunks).toString('utf8')
      const stderr = Buffer.concat(errChunks).toString('utf8')
      if (signal && signal.aborted) {
        finish(createAbortError())
        return
      }
      if (code !== 0) {
        const detail = (stderr || stdout || `exit ${code}`).trim()
        if (ENCRYPTED_ARCHIVE_RE.test(detail)) {
          finish(new Error('该压缩包已加密，暂不支持带密码解压'))
          return
        }
        finish(new Error(detail))
        return
      }
      finish(null, { stdout, stderr })
    })
  })
}

async function pathExists(target) {
  try {
    await fsp.lstat(target)
    return true
  } catch {
    return false
  }
}

export async function uniqueArchiveDest(dir, baseName, ext = '') {
  const cleanBase = String(baseName || '归档').trim() || '归档'
  const first = path.join(dir, cleanBase + ext)
  if (!(await pathExists(first))) return first
  for (let i = 2; i < 1000; i += 1) {
    const candidate = path.join(dir, `${cleanBase} ${i}${ext}`)
    if (!(await pathExists(candidate))) return candidate
  }
  throw new Error('无法生成不冲突的目标名称')
}

export async function listArchiveEntries(archivePath, options = {}) {
  const full = path.resolve(String(archivePath || ''))
  if (!full) throw new Error('缺少压缩包路径')
  const stat = await fsp.stat(full)
  if (!stat.isFile()) throw new Error('目标不是文件')
  const maxEntries = Number.isFinite(Number(options.maxEntries)) ? Math.max(1, Number(options.maxEntries)) : 500
  const signal = options.signal || null

  let stdout = ''
  const lower = full.toLowerCase()
  if (process.platform !== 'win32' && lower.endsWith('.zip')) {
    try {
      const res = await runCommand('unzip', ['-Z1', full], { signal })
      stdout = res.stdout
    } catch (error) {
      if (isAbortError(error) || /加密/.test(String(error.message || ''))) throw error
      const res = await runCommand(resolveTarCommand(), ['-tf', full], { signal })
      stdout = res.stdout
    }
  } else {
    const res = await runCommand(resolveTarCommand(), ['-tf', full], { signal })
    stdout = res.stdout
  }

  const rawLines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  const check = validateArchiveEntries(rawLines)
  if (!check.ok) {
    throw new Error(`压缩包包含不安全路径（Zip Slip）：${check.unsafeEntry}`)
  }
  return {
    path: full,
    name: path.basename(full),
    size: Number(stat.size) || 0,
    totalEntries: check.entries.length,
    truncated: check.entries.length > maxEntries,
    entries: check.entries.slice(0, maxEntries),
  }
}

export async function inspectExtractConflicts(archivePath, destDir, options = {}) {
  const listed = await listArchiveEntries(archivePath, Object.assign({}, options, { maxEntries: 10000 }))
  const targetDir = path.resolve(String(destDir || path.dirname(listed.path)))
  const topSet = new Set()
  for (const entry of listed.entries) {
    const first = entry.split('/').filter((seg) => seg && seg !== '.')[0]
    if (first) topSet.add(first)
  }
  const topLevelNames = Array.from(topSet)
  const conflicts = []
  for (const name of topLevelNames) {
    if (await pathExists(path.join(targetDir, name))) conflicts.push(name)
  }
  return {
    path: listed.path,
    name: listed.name,
    totalEntries: listed.totalEntries,
    topLevelNames,
    conflicts,
  }
}

export async function compressToZip(sources, options = {}) {
  const list = (Array.isArray(sources) ? sources : sources ? [sources] : [])
    .map((item) => path.resolve(String(item || '')))
    .filter(Boolean)
  if (list.length === 0) throw new Error('请至少选择一个要压缩的项目')

  for (const item of list) {
    await fsp.lstat(item)
  }

  const destDir = path.resolve(String(options.destDir || path.dirname(list[0])))
  let stem = '归档'
  if (typeof options.name === 'string' && options.name.trim()) {
    const rawName = options.name.trim().replace(/[\\/:*?"<>|]/g, '_')
    stem = rawName.toLowerCase().endsWith('.zip') ? rawName.slice(0, -4) || '归档' : rawName
  } else if (list.length === 1) {
    const st = await fsp.lstat(list[0])
    const base = path.basename(list[0])
    if (st.isDirectory()) {
      stem = base
    } else {
      const dot = base.lastIndexOf('.')
      stem = dot > 0 ? base.slice(0, dot) : base
    }
  }

  const destZip = await uniqueArchiveDest(destDir, stem, '.zip')
  // Keep `.zip` suffix on the temp archive so `bsdtar -a` infers ZIP format!
  const tmpZip = path.join(destDir, `.dsh-zip-${randomUUID().slice(0, 8)}.zip`)
  const signal = options.signal || null

  try {
    if (process.platform === 'win32') {
      const args = ['-a', '-cf', tmpZip]
      for (const src of list) {
        const rel = path.relative(destDir, src)
        if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
          args.push('-C', destDir, rel)
        } else {
          args.push('-C', path.dirname(src), path.basename(src))
        }
      }
      await runCommand(resolveTarCommand(), args, { signal })
    } else {
      // POSIX: prefer `zip -r` when all entries share destDir, fallback to `tar -a -cf` (macOS bsdtar).
      const allUnderDest = list.every((src) => {
        const rel = path.relative(destDir, src)
        return rel && !rel.startsWith('..') && !path.isAbsolute(rel)
      })
      if (allUnderDest) {
        const rels = list.map((src) => path.relative(destDir, src))
        try {
          await runCommand('zip', ['-r', '-q', tmpZip, ...rels], { cwd: destDir, signal })
        } catch (error) {
          if (isAbortError(error)) throw error
          await runCommand(resolveTarCommand(), ['-a', '-cf', tmpZip, '-C', destDir, ...rels], { signal })
        }
      } else {
        const args = ['-a', '-cf', tmpZip]
        for (const src of list) args.push('-C', path.dirname(src), path.basename(src))
        await runCommand(resolveTarCommand(), args, { signal })
      }
    }
    await fsp.rename(tmpZip, destZip)
    const st = await fsp.stat(destZip)
    return {
      path: destZip,
      name: path.basename(destZip),
      size: Number(st.size) || 0,
      count: list.length,
    }
  } catch (error) {
    await fsp.unlink(tmpZip).catch(() => {})
    throw error
  }
}

export async function extractArchive(archivePath, options = {}) {
  const full = path.resolve(String(archivePath || ''))
  if (!full) throw new Error('缺少压缩包路径')
  const mode = options.mode === 'here' ? 'here' : 'folder'
  const destDir = path.resolve(String(options.destDir || path.dirname(full)))
  const conflict = options.conflict === 'skip' || options.conflict === 'overwrite' ? options.conflict : 'rename'
  const signal = options.signal || null
  const copyTree = options.copyTree
  const safeRemove = options.safeRemove

  // Preflight: list & check Zip Slip before touching disk.
  const listed = await listArchiveEntries(full, { signal, maxEntries: 10000 })

  const stageDir = path.join(destDir, `.dsh-extract-${randomUUID().slice(0, 8)}`)
  await fsp.mkdir(stageDir, { recursive: true })

  const removeStage = async () => {
    if (typeof safeRemove === 'function') await safeRemove(stageDir).catch(() => {})
    else await fsp.rm(stageDir, { recursive: true, force: true }).catch(() => {})
  }

  try {
    const lower = full.toLowerCase()
    if (process.platform !== 'win32' && lower.endsWith('.zip')) {
      try {
        await runCommand('unzip', ['-q', '-o', full, '-d', stageDir], { signal })
      } catch (error) {
        if (isAbortError(error) || /加密/.test(String(error.message || ''))) throw error
        await runCommand(resolveTarCommand(), ['-xf', full, '-C', stageDir], { signal })
      }
    } else {
      await runCommand(resolveTarCommand(), ['-xf', full, '-C', stageDir], { signal })
    }

    if (signal && signal.aborted) throw createAbortError()

    if (mode === 'folder') {
      const targetFolder = await uniqueArchiveDest(destDir, stripArchiveSuffix(full), '')
      await fsp.rename(stageDir, targetFolder)
      return {
        archivePath: full,
        mode,
        destination: targetFolder,
        createdPaths: [targetFolder],
        totalEntries: listed.totalEntries,
      }
    }

    // mode === 'here': move each top-level extracted entry into destDir using conflict policy.
    const topNames = await fsp.readdir(stageDir)
    const createdPaths = []
    for (const name of topNames) {
      if (signal && signal.aborted) throw createAbortError()
      const srcPath = path.join(stageDir, name)
      if (typeof copyTree === 'function') {
        const res = await copyTree(srcPath, destDir, { mode: 'move', conflict, signal })
        if (res && res.destination && !res.skipped) createdPaths.push(res.destination)
      } else {
        const dstPath = path.join(destDir, name)
        await fsp.rename(srcPath, dstPath)
        createdPaths.push(dstPath)
      }
    }
    await removeStage()
    return {
      archivePath: full,
      mode,
      destination: destDir,
      createdPaths,
      totalEntries: listed.totalEntries,
    }
  } catch (error) {
    await removeStage()
    throw error
  }
}
