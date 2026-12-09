/**
 * Deterministic Host-side scanner, 4-tier default-deny file allowlist,
 * canonical exclusion/budget resolver, and read-only Git/Diff extractor
 * for M9.8 Prism ("dirty work in code, semantics in model").
 *
 * Zero module-level mutable state.
 */
import { execFile, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import path from 'node:path'
import { rawFsp } from './raw-fs.js'
import { rtfToText } from './rtf.js'

export const DEFAULT_SCAN_LIMITS = Object.freeze({
  maxDepth: 64,
  softWarnEntries: 1200,
  maxEntries: 200000,
  maxLeafFilesPerDir: 200,
  maxGitTimelineCommits: 100,
  maxGitTimelineCommitsInitialized: 20,
  maxGitTimelineCommitsHard: 200,
  maxGitPromptCommits: 3,
  recentSampleCount: 5,
  maxImages: 3,
  maxRichDocBytes: 32 * 1024 * 1024,
  maxImageBytes: 10 * 1024 * 1024,
  maxTextWarnBytes: 64 * 1024,
  maxTextReadBytes: 128 * 1024,
  tokenBudgetLimit: 32000,
  maxDiffFiles: 200,
  maxDiffBytes: 256 * 1024,
})

export const GAZETTE_FULL_READ_LIMITS = Object.freeze({
  tier1Bytes: 128 * 1024,
  tier2Bytes: 15 * 1024 * 1024,
  tier3Bytes: 10 * 1024 * 1024,
  minPressPhotoBytes: 4 * 1024,
})

/**
 * Full-read size eligibility gate for Gazette (no slicing: once admitted, file is read in full).
 */
export function isFullReadEligible(file, limits = GAZETTE_FULL_READ_LIMITS) {
  if (!file || typeof file !== 'object') return { eligible: false, reason: '无效文件' }
  const tier = Number(file.tier) || 4
  const size = Math.max(0, Number(file.sizeBytes) || 0)
  if (tier === 4 || file.readable === false) {
    return { eligible: false, reason: '该格式不支持读取正文（仅元数据）' }
  }
  const lim = Object.assign({}, GAZETTE_FULL_READ_LIMITS, limits || {})
  if (tier === 1) {
    if (size > lim.tier1Bytes) {
      return { eligible: false, reason: `纯文本超过 ${Math.round(lim.tier1Bytes / 1024)} KB 上限，不支持全文投入` }
    }
    return { eligible: true, reason: '' }
  }
  if (tier === 2) {
    if (size > lim.tier2Bytes) {
      return {
        eligible: false,
        reason: `富文档超过 ${Math.round(lim.tier2Bytes / (1024 * 1024))} MB 上限，不支持全文投入`,
      }
    }
    return { eligible: true, reason: '' }
  }
  if (tier === 3) {
    if (size > lim.tier3Bytes) {
      return {
        eligible: false,
        reason: `图片超过 ${Math.round(lim.tier3Bytes / (1024 * 1024))} MB 上限，不支持全文投入`,
      }
    }
    return { eligible: true, reason: '' }
  }
  return { eligible: false, reason: '该格式不支持读取正文' }
}

/** Whether a Tier 3 image is large enough to serve as a real newspaper press photo (filters tiny UI icons). */
export function isPressPhotoCandidate(file, limits = GAZETTE_FULL_READ_LIMITS) {
  if (!file || Number(file.tier) !== 3 || file.readable === false) return false
  const lim = Object.assign({}, GAZETTE_FULL_READ_LIMITS, limits || {})
  const size = Math.max(0, Number(file.sizeBytes) || 0)
  return size >= lim.minPressPhotoBytes && size <= lim.tier3Bytes
}

export const NOISE_DIR_NAMES = new Set([
  '.git',
  'node_modules',
  'cache',
  '.venv',
  'venv',
  '.next',
  '.turbo',
  '.trash',
  '$recycle.bin',
  '__pycache__',
])

const LOCK_FILE_NAMES = new Set([
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'cargo.lock',
  'poetry.lock',
  'composer.lock',
  'gemfile.lock',
])

const TIER1_EXACT_NAMES = new Set(['makefile', 'dockerfile', 'rakefile', 'gemfile', 'procfile'])

const TIER1_EXTENSIONS = new Set([
  '.md',
  '.markdown',
  '.txt',
  '.rst',
  '.adoc',
  '.tex',
  '.org',
  '.rtf',
  '.json',
  '.jsonc',
  '.yaml',
  '.yml',
  '.toml',
  '.ini',
  '.cfg',
  '.conf',
  '.xml',
  '.csv',
  '.tsv',
  '.js',
  '.mjs',
  '.cjs',
  '.ts',
  '.mts',
  '.cts',
  '.tsx',
  '.jsx',
  '.py',
  '.go',
  '.rs',
  '.java',
  '.kt',
  '.c',
  '.h',
  '.cpp',
  '.hpp',
  '.cs',
  '.php',
  '.rb',
  '.lua',
  '.swift',
  '.dart',
  '.vue',
  '.svelte',
  '.html',
  '.htm',
  '.css',
  '.scss',
  '.less',
  '.sql',
  '.sh',
  '.bash',
  '.zsh',
  '.ps1',
  '.bat',
  '.cmd',
  '.map',
])

const TIER2_EXTENSIONS = new Set(['.pdf', '.docx', '.doc', '.xlsx', '.xls', '.pptx', '.ppt', '.odt', '.ods', '.odp'])

const TIER3_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.svg'])

export const MEDIA_EXTENSIONS = new Set([
  // Video (keep .ts in Tier 1 TypeScript)
  '.mp4',
  '.mkv',
  '.mov',
  '.avi',
  '.webm',
  '.flv',
  '.wmv',
  '.m4v',
  '.mpg',
  '.mpeg',
  '.3gp',
  '.3g2',
  '.m2ts',
  '.vob',
  '.ogv',
  '.rm',
  '.rmvb',
  '.asf',
  '.f4v',
  '.divx',
  // Audio
  '.mp3',
  '.wav',
  '.flac',
  '.m4a',
  '.aac',
  '.ogg',
  '.oga',
  '.opus',
  '.wma',
  '.ape',
  '.alac',
  '.aiff',
  '.aif',
  '.amr',
  '.mid',
  '.midi',
  '.mka',
  '.dsf',
  '.dff',
  '.ac3',
  '.dts',
  // Subtitles & lyrics
  '.srt',
  '.ass',
  '.ssa',
  '.vtt',
  '.lrc',
  '.sub',
  '.sbv',
  '.smi',
  '.sami',
  '.ttml',
  '.dfxp',
  '.scc',
  '.sup',
  '.idx',
])

const DOC_EXTENSIONS = new Set(['.md', '.markdown', '.txt', '.rst', '.adoc', '.tex', '.org', '.rtf'])
const CONFIG_EXTENSIONS = new Set([
  '.json',
  '.jsonc',
  '.yaml',
  '.yml',
  '.toml',
  '.ini',
  '.cfg',
  '.conf',
  '.xml',
  '.csv',
  '.tsv',
])

const ANCHOR_PREFIXES = ['roadmap', 'readme', 'todo', 'changelog', 'plan', 'spec']
const ANCHOR_EXACT = new Set(['package.json', 'pyproject.toml', 'cargo.toml', 'go.mod'])

function toRelSlash(value) {
  return String(value == null ? '' : value)
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/^\/+|\/+$/g, '')
}

function normalizeRelKey(value) {
  return toRelSlash(value).toLowerCase()
}

export function isDriveRootPath(targetPath) {
  const value = String(targetPath || '').trim()
  if (!value) return false
  return (
    /^[A-Za-z]:[\\/]*$/.test(value) || /^[\\/]+$/.test(value) || /^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+[\\/]*$/.test(value)
  )
}

function spectrumCategoryFor(ext, tier) {
  if (tier === 2) return 'richDoc'
  if (tier === 3) return 'image'
  if (tier === 1) {
    if (DOC_EXTENSIONS.has(ext)) return 'docs'
    if (CONFIG_EXTENSIONS.has(ext)) return 'config'
    return 'code'
  }
  return 'other'
}

export const SPECTRUM_META = Object.freeze({
  code: { label: '代码与脚本', color: '#58a6ff' },
  docs: { label: '文档与笔记', color: '#34d399' },
  config: { label: '配置与数据', color: '#a78bfa' },
  richDoc: { label: 'Office / PDF', color: '#fbbf24' },
  image: { label: '图片素材', color: '#38bdf8' },
  media: { label: '多媒体', color: '#f472b6' },
  other: { label: '二进制与归档', color: '#6b7280' },
})

/**
 * Enforce the 4-tier default-deny allowlist before preflight or LLM dispatch.
 */
export function classifyPrismFile(filePath, sizeBytes = 0) {
  const name = path.basename(String(filePath || ''))
  const lower = name.toLowerCase()
  const ext = path.extname(lower)
  const size = Math.max(0, Number(sizeBytes) || 0)

  if (TIER1_EXACT_NAMES.has(lower) || TIER1_EXTENSIONS.has(ext)) {
    const isMinOrMap = lower.endsWith('.min.js') || lower.endsWith('.min.css') || lower.endsWith('.map')
    const isNoise = LOCK_FILE_NAMES.has(lower) || isMinOrMap
    const warnOversize = !isNoise && size > DEFAULT_SCAN_LIMITS.maxTextWarnBytes
    return {
      tier: 1,
      kind: ext === '.rtf' ? 'rtf' : 'text',
      category: spectrumCategoryFor(ext, 1),
      readable: true,
      isNoise,
      warnOversize,
      skipReason: isNoise ? '自动跳过构建/锁文件' : warnOversize ? '文本大于 64 KB' : '',
    }
  }

  if (TIER2_EXTENSIONS.has(ext)) {
    const withinLimit = size <= DEFAULT_SCAN_LIMITS.maxRichDocBytes
    return {
      tier: 2,
      kind: 'rich-doc',
      category: 'richDoc',
      readable: withinLimit,
      isNoise: false,
      warnOversize: !withinLimit,
      skipReason: withinLimit ? '' : '超过 32 MB 上限',
    }
  }

  if (TIER3_EXTENSIONS.has(ext)) {
    const withinLimit = size <= DEFAULT_SCAN_LIMITS.maxImageBytes
    return {
      tier: 3,
      kind: 'image',
      category: 'image',
      readable: withinLimit,
      isNoise: false,
      warnOversize: !withinLimit,
      skipReason: withinLimit ? '' : '图片超过 10 MB 上限',
    }
  }

  if (MEDIA_EXTENSIONS.has(ext)) {
    return {
      tier: 4,
      kind: 'media',
      category: 'media',
      readable: false,
      isNoise: false,
      warnOversize: false,
      skipReason: '不支持读取（仅元数据）',
    }
  }

  return {
    tier: 4,
    kind: 'denied',
    category: 'other',
    readable: false,
    isNoise: false,
    warnOversize: false,
    skipReason: '不支持读取（仅元数据）',
  }
}

function isAnchorFileName(name) {
  const lower = String(name || '').toLowerCase()
  if (ANCHOR_EXACT.has(lower)) return true
  return ANCHOR_PREFIXES.some((prefix) => lower.startsWith(prefix))
}

function bucketForTimestamp(ms, nowMs) {
  const ts = Number(ms) || 0
  if (ts <= 0) return 'earlier'
  const startOfToday = new Date(nowMs)
  startOfToday.setHours(0, 0, 0, 0)
  const todayMs = startOfToday.getTime()
  if (ts >= todayMs) return 'today'
  if (ts >= nowMs - 7 * 86400 * 1000) return 'week'
  if (ts >= nowMs - 30 * 86400 * 1000) return 'month'
  return 'earlier'
}

const SAFE_READONLY_GIT_ARGS = Object.freeze([
  '-c',
  'core.quotepath=false',
  '-c',
  'diff.external=',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.pager=cat',
])

const GIT_DIFF_READONLY_FLAGS = Object.freeze(['--no-ext-diff', '--no-textconv'])

const WINDOWS_GIT_CANDIDATES = Object.freeze(
  [
    'git',
    'C:\\Program Files\\Git\\cmd\\git.exe',
    'C:\\Program Files\\Git\\bin\\git.exe',
    'C:\\Program Files (x86)\\Git\\cmd\\git.exe',
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'Git', 'cmd', 'git.exe') : '',
    process.env.ProgramW6432 ? path.join(process.env.ProgramW6432, 'Git', 'cmd', 'git.exe') : '',
  ].filter(Boolean),
)

function execOneGitBinary(bin, rootPath, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    try {
      execFile(
        bin,
        args,
        {
          cwd: rootPath,
          timeout: timeoutMs,
          maxBuffer: 2 * 1024 * 1024,
          windowsHide: true,
        },
        (error, stdout, stderr) => {
          if (error) {
            error.stdout = stdout
            error.stderr = stderr
            reject(error)
            return
          }
          resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') })
        },
      )
    } catch (error) {
      reject(error)
    }
  })
}

async function defaultExecGit(rootPath, args, timeoutMs = 5000) {
  const fullArgs = [...SAFE_READONLY_GIT_ARGS, ...(Array.isArray(args) ? args : [])]
  const candidates = process.platform === 'win32' ? WINDOWS_GIT_CANDIDATES : ['git']
  let lastError = null
  for (const bin of candidates) {
    try {
      return await execOneGitBinary(bin, rootPath, fullArgs, timeoutMs)
    } catch (error) {
      lastError = error
      if (error && error.code === 'ENOENT') continue
      throw error
    }
  }
  throw lastError || new Error('git executable not found')
}

export function trimUtf8ToByteLimit(raw, maxBytes = DEFAULT_SCAN_LIMITS.maxDiffBytes) {
  if (raw == null) return { text: null, truncated: false }
  const str = String(raw)
  const cap = Math.max(256, Math.floor(Number(maxBytes) || DEFAULT_SCAN_LIMITS.maxDiffBytes))
  if (Buffer.byteLength(str, 'utf8') <= cap) return { text: str, truncated: false }
  const buf = Buffer.from(str, 'utf8').subarray(0, cap)
  let end = buf.length
  while (end > 0 && (buf[end - 1] & 0xc0) === 0x80) end -= 1
  if (end > 0 && buf[end - 1] >= 0xc0) end -= 1
  let text = buf.subarray(0, end > 0 ? end : buf.length).toString('utf8')
  const lastNl = text.lastIndexOf('\n')
  if (lastNl > Math.max(256, Math.floor(text.length * 0.5))) {
    text = text.slice(0, lastNl)
  }
  return { text, truncated: true }
}

function spawnOneGitCapped(bin, rootPath, args, { maxBytes, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const cap = Math.max(256, Math.floor(Number(maxBytes) || DEFAULT_SCAN_LIMITS.maxDiffBytes))
    const hardReadLimit = cap + 4096
    let child
    try {
      child = spawn(bin, args, {
        cwd: rootPath,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      reject(error)
      return
    }

    let settled = false
    let capped = false
    let stdoutBytes = 0
    let stderrBytes = 0
    const stdoutChunks = []
    const stderrChunks = []

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try {
        if (child.stdout) child.stdout.destroy()
      } catch {
        /* ignore */
      }
      try {
        if (child.stderr) child.stderr.destroy()
      } catch {
        /* ignore */
      }
      try {
        child.kill()
      } catch {
        /* ignore */
      }
      const err = new Error('读取 Git Diff 超时')
      err.code = 'ETIMEDOUT'
      reject(err)
    }, timeoutMs)

    if (child.stdout) {
      child.stdout.on('data', (chunk) => {
        if (settled || capped) return
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        if (stdoutBytes + buf.length >= hardReadLimit) {
          const remain = Math.max(0, hardReadLimit - stdoutBytes)
          if (remain > 0) stdoutChunks.push(buf.subarray(0, remain))
          stdoutBytes = hardReadLimit
          capped = true
          settled = true
          clearTimeout(timer)
          try {
            child.stdout.destroy()
          } catch {
            /* ignore */
          }
          try {
            if (child.stderr) child.stderr.destroy()
          } catch {
            /* ignore */
          }
          try {
            child.kill()
          } catch {
            /* ignore */
          }
          const rawOut = Buffer.concat(stdoutChunks).toString('utf8')
          const rawErr = Buffer.concat(stderrChunks).toString('utf8')
          const trimmed = trimUtf8ToByteLimit(rawOut, cap)
          resolve({ stdout: trimmed.text || '', stderr: rawErr, truncated: true })
          return
        }
        stdoutChunks.push(buf)
        stdoutBytes += buf.length
      })
    }

    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        if (stderrBytes >= 16384) return
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        stderrChunks.push(buf)
        stderrBytes += buf.length
      })
    }

    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(error)
    })

    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const rawOut = Buffer.concat(stdoutChunks).toString('utf8')
      const rawErr = Buffer.concat(stderrChunks).toString('utf8')
      if (code && code !== 0 && !capped) {
        const err = new Error(rawErr.trim() || `git exited with code ${code}`)
        err.code = code
        err.stdout = rawOut
        err.stderr = rawErr
        reject(err)
        return
      }
      const trimmed = trimUtf8ToByteLimit(rawOut, cap)
      resolve({
        stdout: trimmed.text || '',
        stderr: rawErr,
        truncated: Boolean(capped || trimmed.truncated),
      })
    })
  })
}

async function defaultExecGitCapped(
  rootPath,
  args,
  { maxBytes = DEFAULT_SCAN_LIMITS.maxDiffBytes, timeoutMs = 12000 } = {},
) {
  const fullArgs = [...SAFE_READONLY_GIT_ARGS, ...(Array.isArray(args) ? args : [])]
  const candidates = process.platform === 'win32' ? WINDOWS_GIT_CANDIDATES : ['git']
  let lastError = null
  for (const bin of candidates) {
    try {
      return await spawnOneGitCapped(bin, rootPath, fullArgs, { maxBytes, timeoutMs })
    } catch (error) {
      lastError = error
      if (error && error.code === 'ENOENT') continue
      throw error
    }
  }
  throw lastError || new Error('git executable not found')
}

async function resolveGitMetaDir(gitRoot) {
  const dotGit = path.join(gitRoot, '.git')
  try {
    const stat = await rawFsp.stat(dotGit)
    if (stat && stat.isDirectory()) return dotGit
    if (stat && stat.isFile()) {
      const content = await rawFsp.readFile(dotGit, 'utf8')
      const m = /^gitdir:\s*(.+)$/im.exec(String(content || ''))
      if (m && m[1]) {
        const raw = m[1].trim()
        return path.isAbsolute(raw) ? raw : path.resolve(gitRoot, raw)
      }
    }
  } catch {
    /* ignore */
  }
  return ''
}

async function readGitHeadFallback(gitRoot) {
  const gitDir = await resolveGitMetaDir(gitRoot)
  if (!gitDir) return { branch: '', headSha: '' }
  try {
    const headRaw = String(await rawFsp.readFile(path.join(gitDir, 'HEAD'), 'utf8')).trim()
    if (!headRaw) return { branch: '', headSha: '' }
    const refMatch = /^ref:\s*(.+)$/i.exec(headRaw)
    if (!refMatch) {
      return { branch: 'HEAD', headSha: headRaw.slice(0, 40) }
    }
    const refPath = refMatch[1].trim()
    const branch = refPath.replace(/^refs\/heads\//i, '')
    let headSha = ''
    try {
      headSha = String(await rawFsp.readFile(path.join(gitDir, ...refPath.split('/')), 'utf8')).trim()
    } catch {
      /* may be packed-refs or unborn */
    }
    return { branch, headSha }
  } catch {
    return { branch: '', headSha: '' }
  }
}

async function detectGitRoot(rootPath, runGit = null) {
  let cursor = path.resolve(rootPath)
  for (let i = 0; i < 64; i += 1) {
    try {
      const stat = await rawFsp.stat(path.join(cursor, '.git'))
      if (stat && (stat.isDirectory() || stat.isFile())) return cursor
    } catch {
      /* keep walking up */
    }
    const parent = path.dirname(cursor)
    if (!parent || parent === cursor) break
    cursor = parent
  }
  if (typeof runGit === 'function') {
    try {
      const top = await runGit(['rev-parse', '--show-toplevel'])
      const candidate = String((top && top.stdout) || '').trim()
      if (candidate) return path.resolve(candidate)
    } catch {
      /* not a git repo */
    }
  }
  return ''
}

function parseGitLogOutput(stdout, maxCommits = DEFAULT_SCAN_LIMITS.maxGitTimelineCommits) {
  const raw = String(stdout || '')
  if (!raw.trim()) return []
  const limit = Math.max(1, Number(maxCommits) || DEFAULT_SCAN_LIMITS.maxGitTimelineCommits)
  const commits = []
  const lines = raw.split(/\r?\n/)
  let current = null
  for (const line of lines) {
    if (line.includes('\x1f')) {
      if (current) commits.push(current)
      const [hash, date, author, ...rest] = line.split('\x1f')
      current = {
        hash: String(hash || '').trim(),
        shortHash: String(hash || '')
          .trim()
          .slice(0, 7),
        date: String(date || '').trim(),
        author: String(author || '').trim(),
        subject: rest.join('\x1f').trim(),
        files: 0,
        added: 0,
        removed: 0,
      }
    } else if (current && line.trim()) {
      const filesMatch = /(\d+)\s+files?\s+changed/i.exec(line)
      const insMatch = /(\d+)\s+insertions?\(\+\)/i.exec(line)
      const delMatch = /(\d+)\s+deletions?\(-\)/i.exec(line)
      if (filesMatch) current.files = Number(filesMatch[1]) || 0
      if (insMatch) current.added = Number(insMatch[1]) || 0
      if (delMatch) current.removed = Number(delMatch[1]) || 0
    }
  }
  if (current) commits.push(current)
  return commits.slice(0, limit)
}

function parseNumstatOutput(stdout, maxDiffFiles) {
  const changes = []
  let truncated = false
  const lines = String(stdout || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  for (const line of lines) {
    const parts = line.split('\t')
    if (parts.length < 3) continue
    if (changes.length >= maxDiffFiles) {
      truncated = true
      break
    }
    const added = parts[0] === '-' ? 0 : Number(parts[0]) || 0
    const removed = parts[1] === '-' ? 0 : Number(parts[1]) || 0
    const relPath = toRelSlash(parts.slice(2).join('\t'))
    if (!relPath) continue
    changes.push({ relPath, added, removed })
  }
  return { changes, truncated }
}

export function buildGitTimelineItems(commits = [], nowMs = Date.now()) {
  const out = { today: [], week: [], month: [], earlier: [] }
  for (const commit of Array.isArray(commits) ? commits : []) {
    if (!commit || !commit.hash) continue
    const commitMs = Date.parse(commit.date) || nowMs
    const bucketKey = bucketForTimestamp(commitMs, nowMs)
    out[bucketKey].push({
      id: `git:${commit.hash}`,
      eventKind: 'git',
      commitHash: commit.hash,
      shortHash: commit.shortHash || String(commit.hash).slice(0, 7),
      author: commit.author || '',
      subject: commit.subject || '',
      filesCount: Number(commit.files) || 0,
      diffAdded: Number(commit.added) || 0,
      diffRemoved: Number(commit.removed) || 0,
      mtimeMs: commitMs,
    })
  }
  return out
}

export async function sniffGitSummary(rootPath, opts = {}) {
  const maxDiffFiles = Math.max(1, Number(opts.maxDiffFiles) || DEFAULT_SCAN_LIMITS.maxDiffFiles)
  const hardCap = Math.max(1, Number(opts.hardCap) || DEFAULT_SCAN_LIMITS.maxGitTimelineCommitsHard)
  const runGit =
    typeof opts.execGit === 'function'
      ? (args) => opts.execGit(args, { cwd: rootPath })
      : (args) => defaultExecGit(rootPath, args)
  const gitRoot = opts.execGit ? rootPath : await detectGitRoot(rootPath, runGit)
  if (!gitRoot) {
    return {
      present: false,
      gitRoot: '',
      branch: '',
      headSha: '',
      commits: [],
      loadedCommitCount: 0,
      hasMoreCommits: false,
      workingChanges: [],
      workingTruncated: false,
      error: '',
    }
  }
  if (opts.includeGit === false) {
    return {
      present: true,
      gitRoot,
      branch: '',
      headSha: '',
      commits: [],
      loadedCommitCount: 0,
      hasMoreCommits: false,
      workingChanges: [],
      workingTruncated: false,
      error: '',
    }
  }

  let branch = ''
  let headSha = ''
  let commits = []
  let hasMoreCommits = false
  let workingChanges = []
  let workingTruncated = false
  let gitError = ''

  const [revBranchRes, revShaRes] = await Promise.allSettled([
    runGit(['rev-parse', '--abbrev-ref', 'HEAD']),
    runGit(['rev-parse', 'HEAD']),
  ])
  if (revBranchRes.status === 'fulfilled') {
    const branchParts = String((revBranchRes.value && revBranchRes.value.stdout) || '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
    branch = branchParts[0] || ''
  } else {
    const err = revBranchRes.reason
    gitError = String((err && (err.stderr || err.message)) || err || '')
      .trim()
      .slice(0, 160)
  }
  if (revShaRes.status === 'fulfilled') {
    const shaParts = String((revShaRes.value && revShaRes.value.stdout) || '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
    headSha = shaParts.length > 1 ? shaParts[1] : shaParts[0] || ''
  }

  if (!branch || !headSha) {
    const fallbackHead = await readGitHeadFallback(gitRoot)
    if (!branch) branch = fallbackHead.branch
    if (!headSha) headSha = fallbackHead.headSha
  }

  const maxCommits = Math.max(
    1,
    Math.min(hardCap, Number(opts.maxCommits) || DEFAULT_SCAN_LIMITS.maxGitTimelineCommits),
  )

  let cacheHit = null
  if (headSha && typeof opts.resolveCachedCommits === 'function') {
    try {
      const hit = opts.resolveCachedCommits({ gitRoot, headSha, maxCommits })
      if (hit && Array.isArray(hit.commits) && (hit.commits.length >= maxCommits || hit.hasMoreCommits === false)) {
        cacheHit = hit
      }
    } catch {
      cacheHit = null
    }
  }

  const diffPromise = runGit(['diff', '--numstat', '--relative', 'HEAD', '--', '.'])
    .then((numRes) => ({ ok: true, res: numRes }))
    .catch((err) => ({ ok: false, err }))

  let logOutcome = null
  if (cacheHit) {
    commits = cacheHit.commits.slice(0, hardCap)
    hasMoreCommits = Boolean(cacheHit.hasMoreCommits) && commits.length < hardCap
  } else {
    logOutcome = await runGit([
      'log',
      '-n',
      String(maxCommits),
      '--shortstat',
      '--date=iso-strict',
      '--pretty=format:%H%x1f%ad%x1f%an%x1f%s',
      '--',
      '.',
    ])
      .then((logRes) => ({ ok: true, res: logRes }))
      .catch((err) => ({ ok: false, err }))
  }

  const diffOutcome = await diffPromise

  if (logOutcome) {
    if (logOutcome.ok) {
      commits = parseGitLogOutput(logOutcome.res.stdout, maxCommits)
      hasMoreCommits = commits.length >= maxCommits && commits.length < hardCap
      if (headSha && typeof opts.onCommitsLoaded === 'function') {
        try {
          opts.onCommitsLoaded({ gitRoot, headSha, commits, hasMoreCommits })
        } catch {
          /* best effort */
        }
      }
    } else {
      const err = logOutcome.err
      if (!gitError) {
        gitError = String((err && (err.stderr || err.message)) || err || '')
          .trim()
          .slice(0, 160)
      }
      commits = []
      hasMoreCommits = false
    }
  }

  if (diffOutcome.ok) {
    const parsed = parseNumstatOutput(diffOutcome.res.stdout, maxDiffFiles)
    workingChanges = parsed.changes
    workingTruncated = parsed.truncated
  } else {
    const err = diffOutcome.err
    if (!gitError) {
      gitError = String((err && (err.stderr || err.message)) || err || '')
        .trim()
        .slice(0, 160)
    }
    workingChanges = []
  }

  return {
    present: true,
    gitRoot,
    branch,
    headSha,
    commits,
    loadedCommitCount: commits.length,
    hasMoreCommits,
    workingChanges,
    workingTruncated,
    error: gitError,
  }
}

export async function fetchGitCommitPage(rootPath, opts = {}) {
  const hardCap = Math.max(1, Number(opts.hardCap) || DEFAULT_SCAN_LIMITS.maxGitTimelineCommitsHard)
  const skip = Math.max(0, Math.min(hardCap, Math.floor(Number(opts.skip) || 0)))
  const remaining = Math.max(0, hardCap - skip)
  const limit = Math.max(
    1,
    Math.min(50, Math.floor(Number(opts.limit) || DEFAULT_SCAN_LIMITS.maxGitTimelineCommitsInitialized)),
  )
  if (remaining <= 0) {
    return { ok: true, headSha: '', commits: [], hasMore: false, skip, limit: 0 }
  }
  const effectiveLimit = Math.min(limit, remaining)
  const runGit =
    typeof opts.execGit === 'function'
      ? (args) => opts.execGit(args, { cwd: rootPath })
      : (args) => defaultExecGit(rootPath, args)
  const gitRoot = opts.execGit ? rootPath : await detectGitRoot(rootPath, runGit)
  if (!gitRoot) {
    return { ok: false, error: '当前目录不是 Git 仓库', headSha: '', commits: [], hasMore: false }
  }
  const [shaRes, logRes] = await Promise.allSettled([
    runGit(['rev-parse', 'HEAD']),
    runGit([
      'log',
      '--skip',
      String(skip),
      '-n',
      String(effectiveLimit + 1),
      '--shortstat',
      '--date=iso-strict',
      '--pretty=format:%H%x1f%ad%x1f%an%x1f%s',
      '--',
      '.',
    ]),
  ])
  let headSha = ''
  if (shaRes.status === 'fulfilled') {
    const shaParts = String((shaRes.value && shaRes.value.stdout) || '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean)
    headSha = shaParts.length > 1 ? shaParts[1] : shaParts[0] || ''
  }
  if (!headSha) {
    const fb = await readGitHeadFallback(gitRoot)
    headSha = fb.headSha || ''
  }
  if (logRes.status !== 'fulfilled') {
    const err = logRes.reason
    return {
      ok: false,
      error: String((err && (err.stderr || err.message)) || err || '读取 Git 提交失败')
        .trim()
        .slice(0, 160),
      headSha,
      commits: [],
      hasMore: false,
    }
  }
  const parsed = parseGitLogOutput(logRes.value.stdout, effectiveLimit + 1)
  const commits = parsed.slice(0, effectiveLimit)
  const hasMore = parsed.length > effectiveLimit && skip + commits.length < hardCap
  return {
    ok: true,
    gitRoot,
    headSha,
    commits,
    hasMore,
    skip,
    limit: effectiveLimit,
  }
}

function normalizeNumstatPath(rawPath) {
  let clean = String(rawPath || '').trim()
  if (clean.startsWith('"') && clean.endsWith('"') && clean.length >= 2) {
    clean = clean.slice(1, -1)
  }
  if (clean.includes(' => ')) {
    const braceRe = /\{([^{}]*?)\s+=>\s+([^{}]*?)\}/g
    if (braceRe.test(clean)) {
      clean = clean.replace(braceRe, '$2').replace(/\/+/g, '/')
    } else {
      const parts = clean.split(' => ')
      clean = parts[parts.length - 1]
    }
  }
  return toRelSlash(clean)
}

function detectPureAddOrDeleteFromPatch(patchText) {
  const text = String(patchText || '')
  if (!text) return false
  return (
    /^new file mode /m.test(text) ||
    /^deleted file mode /m.test(text) ||
    /^--- \/dev\/null$/m.test(text) ||
    /^\+\+\+ \/dev\/null$/m.test(text)
  )
}

export function parseDiffManifestOutput(numstatStdout, nameStatusStdout, maxFiles = 500) {
  const statusByFile = new Map()
  const orderedStatusFiles = []
  for (const rawLine of String(nameStatusStdout || '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const parts = line.split('\t')
    if (parts.length < 2) continue
    const code = String(parts[0] || '')
      .trim()
      .charAt(0)
      .toUpperCase()
    if (!/^[AMDRC]$/.test(code)) continue
    let file = ''
    let oldFile = ''
    if ((code === 'R' || code === 'C') && parts.length >= 3) {
      oldFile = toRelSlash(parts[1])
      file = toRelSlash(parts[2])
    } else {
      file = toRelSlash(parts[1])
    }
    if (!file) continue
    if (!statusByFile.has(file)) orderedStatusFiles.push(file)
    statusByFile.set(file, { status: code, oldFile })
  }

  const entryByFile = new Map()
  const rawOrder = []
  for (const rawLine of String(numstatStdout || '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const parts = line.split('\t')
    if (parts.length < 3) continue
    const addStr = String(parts[0] || '').trim()
    const delStr = String(parts[1] || '').trim()
    const file = normalizeNumstatPath(parts.slice(2).join('\t'))
    if (!file) continue
    const binary = addStr === '-' || delStr === '-'
    const added = binary ? 0 : Math.max(0, Number(addStr) || 0)
    const removed = binary ? 0 : Math.max(0, Number(delStr) || 0)
    const meta = statusByFile.get(file) || null
    const existing = entryByFile.get(file)
    if (existing) {
      existing.added += added
      existing.removed += removed
      existing.binary = existing.binary || binary
      continue
    }
    rawOrder.push(file)
    entryByFile.set(file, {
      file,
      oldFile: meta ? meta.oldFile : '',
      status: meta ? meta.status : removed === 0 && added > 0 ? 'A' : 'M',
      added,
      removed,
      binary,
      generated: isGeneratedOrLockPath(file),
    })
  }

  for (const file of orderedStatusFiles) {
    if (entryByFile.has(file)) continue
    const meta = statusByFile.get(file)
    rawOrder.push(file)
    entryByFile.set(file, {
      file,
      oldFile: meta ? meta.oldFile : '',
      status: meta ? meta.status : 'M',
      added: 0,
      removed: 0,
      binary: false,
      generated: isGeneratedOrLockPath(file),
    })
  }

  const handwritten = []
  const generated = []
  for (const file of rawOrder) {
    const item = entryByFile.get(file)
    if (!item) continue
    if (item.generated) generated.push(item)
    else handwritten.push(item)
  }
  const all = handwritten.concat(generated)
  const cap = Math.max(1, Math.floor(Number(maxFiles) || 500))
  return {
    files: all.slice(0, cap),
    totalFileCount: all.length,
    truncated: all.length > cap,
  }
}

export async function extractGitDiff({
  rootPath,
  relPath,
  commit,
  fromCommit,
  toCommit,
  mode = '',
  pathScope = '',
  execGit,
  maxDiffBytes = DEFAULT_SCAN_LIMITS.maxDiffBytes,
} = {}) {
  const dir = String(rootPath || '').trim()
  if (!dir || isDriveRootPath(dir)) {
    return {
      ok: false,
      path: '',
      commit: commit || toCommit || '',
      oldText: null,
      newText: null,
      isPureAddOrDelete: false,
      unifiedDiff: '',
      truncated: false,
      error: '目录路径无效',
    }
  }
  const rawRelStr = String(relPath || '').trim()
  const cleanRel = toRelSlash(relPath)
  const hasUnsafeRelSegment =
    Boolean(cleanRel) &&
    (/[\x00-\x1f\x7f]/.test(rawRelStr) ||
      /[\x00-\x1f\x7f]/.test(cleanRel) ||
      /^[/\\]{2}/.test(rawRelStr) ||
      /^file:/i.test(rawRelStr) ||
      /^[a-z]:/i.test(cleanRel) ||
      path.isAbsolute(cleanRel) ||
      cleanRel.startsWith('-') ||
      cleanRel.split('/').some((seg) => seg === '..'))
  if (hasUnsafeRelSegment) {
    return {
      ok: false,
      path: cleanRel,
      commit: commit || toCommit || '',
      oldText: null,
      newText: null,
      isPureAddOrDelete: false,
      unifiedDiff: '',
      truncated: false,
      error: '非法相对路径',
    }
  }
  const cleanCommit = commit ? String(commit).trim() : ''
  const cleanFrom = fromCommit ? String(fromCommit).trim() : ''
  const cleanTo = toCommit ? String(toCommit).trim() : ''
  const cleanMode = String(mode || '')
    .trim()
    .toLowerCase()
  const cleanPathScope = String(pathScope || '')
    .trim()
    .toLowerCase()
  for (const sha of [cleanCommit, cleanFrom, cleanTo]) {
    if (sha && !/^[0-9a-f]{4,40}$/i.test(sha)) {
      return {
        ok: false,
        path: cleanRel,
        commit: sha,
        oldText: null,
        newText: null,
        isPureAddOrDelete: false,
        unifiedDiff: '',
        truncated: false,
        error: '无效 commit hash',
      }
    }
  }
  const useRange = Boolean(cleanFrom && cleanTo && cleanFrom.toLowerCase() !== cleanTo.toLowerCase())

  const runGitMeta =
    typeof execGit === 'function'
      ? (args, cwd = dir) => execGit(args, { cwd })
      : (args, cwd = dir) => defaultExecGit(cwd, args, 8000)
  const runGitPatch =
    typeof execGit === 'function'
      ? (args, cwd = dir) => execGit(args, { cwd })
      : (args, cwd = dir) => defaultExecGitCapped(cwd, args, { maxBytes: maxDiffBytes, timeoutMs: 12000 })
  const gitRoot = await detectGitRoot(dir, typeof execGit === 'function' ? null : runGitMeta)
  const effectiveCwd = gitRoot || dir
  const repoRel = (() => {
    if (!cleanRel) return ''
    if (cleanPathScope === 'repo' || !gitRoot) return cleanRel
    const relFromRoot = toRelSlash(path.relative(gitRoot, path.resolve(dir, cleanRel)))
    return relFromRoot && !relFromRoot.startsWith('..') ? relFromRoot : cleanRel
  })()

  const clipText = (text) => trimUtf8ToByteLimit(text, maxDiffBytes)

  // Lightweight manifest mode: return full sorted changed-file list without pulling any patch bodies.
  if (cleanMode === 'manifest' && !cleanRel && (useRange || cleanCommit)) {
    const labelPath = useRange ? `${cleanFrom.slice(0, 7)}..${cleanTo.slice(0, 7)}` : cleanCommit
    try {
      let numstatRes
      let nameStatusRes
      if (useRange) {
        try {
          ;[numstatRes, nameStatusRes] = await Promise.all([
            runGitMeta(
              ['diff', '--no-color', ...GIT_DIFF_READONLY_FLAGS, '--numstat', `${cleanFrom}^..${cleanTo}`],
              effectiveCwd,
            ),
            runGitMeta(
              ['diff', '--no-color', ...GIT_DIFF_READONLY_FLAGS, '--name-status', `${cleanFrom}^..${cleanTo}`],
              effectiveCwd,
            ).catch(() => ({
              stdout: '',
            })),
          ])
        } catch {
          ;[numstatRes, nameStatusRes] = await Promise.all([
            runGitMeta(
              ['diff', '--no-color', ...GIT_DIFF_READONLY_FLAGS, '--numstat', `${cleanFrom}..${cleanTo}`],
              effectiveCwd,
            ),
            runGitMeta(
              ['diff', '--no-color', ...GIT_DIFF_READONLY_FLAGS, '--name-status', `${cleanFrom}..${cleanTo}`],
              effectiveCwd,
            ).catch(() => ({
              stdout: '',
            })),
          ])
        }
      } else {
        ;[numstatRes, nameStatusRes] = await Promise.all([
          runGitMeta(
            [
              'show',
              '--no-color',
              ...GIT_DIFF_READONLY_FLAGS,
              '--format=',
              '-m',
              '--first-parent',
              '--numstat',
              cleanCommit,
            ],
            effectiveCwd,
          ),
          runGitMeta(
            [
              'show',
              '--no-color',
              ...GIT_DIFF_READONLY_FLAGS,
              '--format=',
              '-m',
              '--first-parent',
              '--name-status',
              cleanCommit,
            ],
            effectiveCwd,
          ).catch(() => ({ stdout: '' })),
        ])
      }
      const parsed = parseDiffManifestOutput(
        numstatRes && numstatRes.stdout,
        nameStatusRes && nameStatusRes.stdout,
        500,
      )
      return {
        ok: true,
        mode: 'manifest',
        path: labelPath,
        gitRoot: effectiveCwd,
        pathScope: 'repo',
        commit: useRange ? cleanTo : cleanCommit,
        fromCommit: useRange ? cleanFrom : '',
        toCommit: useRange ? cleanTo : '',
        files: parsed.files,
        totalFileCount: parsed.totalFileCount,
        truncated: parsed.truncated,
        oldText: null,
        newText: null,
        isPureAddOrDelete: false,
        unifiedDiff: '',
      }
    } catch (error) {
      return {
        ok: false,
        mode: 'manifest',
        path: labelPath,
        commit: useRange ? cleanTo : cleanCommit,
        fromCommit: useRange ? cleanFrom : '',
        toCommit: useRange ? cleanTo : '',
        files: [],
        totalFileCount: 0,
        oldText: null,
        newText: null,
        isPureAddOrDelete: false,
        unifiedDiff: '',
        truncated: false,
        error: String((error && error.message) || error || '读取 Git 变更清单失败'),
      }
    }
  }

  if (useRange && !cleanRel) {
    try {
      let res
      try {
        res = await runGitPatch(
          ['diff', '--no-color', ...GIT_DIFF_READONLY_FLAGS, '--stat', '--patch', `${cleanFrom}^..${cleanTo}`],
          effectiveCwd,
        )
      } catch {
        res = await runGitPatch(
          ['diff', '--no-color', ...GIT_DIFF_READONLY_FLAGS, '--stat', '--patch', `${cleanFrom}..${cleanTo}`],
          effectiveCwd,
        )
      }
      const clipped = clipText(res.stdout || '')
      return {
        ok: true,
        path: `${cleanFrom.slice(0, 7)}..${cleanTo.slice(0, 7)}`,
        commit: cleanTo,
        fromCommit: cleanFrom,
        toCommit: cleanTo,
        oldText: null,
        newText: null,
        isPureAddOrDelete: false,
        unifiedDiff: clipped.text || '',
        truncated: Boolean(res.truncated || clipped.truncated),
      }
    } catch (error) {
      return {
        ok: false,
        path: `${cleanFrom.slice(0, 7)}..${cleanTo.slice(0, 7)}`,
        commit: cleanTo,
        oldText: null,
        newText: null,
        isPureAddOrDelete: false,
        unifiedDiff: '',
        truncated: false,
        error: String((error && error.message) || error || '读取 Git 范围差异失败'),
      }
    }
  }

  if (cleanCommit && !cleanRel) {
    try {
      const res = await runGitPatch(
        ['show', '--no-color', ...GIT_DIFF_READONLY_FLAGS, '--stat', '-m', '--first-parent', '--patch', cleanCommit],
        effectiveCwd,
      )
      const clipped = clipText(res.stdout || '')
      return {
        ok: true,
        path: cleanCommit,
        commit: cleanCommit,
        oldText: null,
        newText: null,
        isPureAddOrDelete: false,
        unifiedDiff: clipped.text || '',
        truncated: Boolean(res.truncated || clipped.truncated),
      }
    } catch (error) {
      return {
        ok: false,
        path: cleanCommit,
        commit: cleanCommit,
        oldText: null,
        newText: null,
        isPureAddOrDelete: false,
        unifiedDiff: '',
        truncated: false,
        error: String((error && error.message) || error || '读取 Git 提交失败'),
      }
    }
  }

  if (!cleanRel) {
    return {
      ok: false,
      path: '',
      commit: cleanCommit,
      oldText: null,
      newText: null,
      isPureAddOrDelete: false,
      unifiedDiff: '',
      truncated: false,
      error: '缺少文件路径',
    }
  }

  const targetPathArg = repoRel || cleanRel

  // Single-file commit or range diff: 1 streaming git command only (no redundant oldText/newText blob pulls).
  if (useRange || cleanCommit) {
    let patchRes = { stdout: '', truncated: false }
    try {
      if (useRange) {
        try {
          patchRes = await runGitPatch(
            ['diff', '--no-color', ...GIT_DIFF_READONLY_FLAGS, `${cleanFrom}^..${cleanTo}`, '--', targetPathArg],
            effectiveCwd,
          )
        } catch {
          patchRes = await runGitPatch(
            ['diff', '--no-color', ...GIT_DIFF_READONLY_FLAGS, `${cleanFrom}..${cleanTo}`, '--', targetPathArg],
            effectiveCwd,
          )
        }
      } else {
        patchRes = await runGitPatch(
          [
            'show',
            '--no-color',
            ...GIT_DIFF_READONLY_FLAGS,
            '--format=',
            '-m',
            '--first-parent',
            '--patch',
            cleanCommit,
            '--',
            targetPathArg,
          ],
          effectiveCwd,
        )
      }
    } catch (error) {
      return {
        ok: false,
        mode: 'patch',
        path: cleanRel,
        commit: useRange ? cleanTo : cleanCommit,
        fromCommit: useRange ? cleanFrom : '',
        toCommit: useRange ? cleanTo : '',
        oldText: null,
        newText: null,
        isPureAddOrDelete: false,
        binary: false,
        unifiedDiff: '',
        truncated: false,
        error: String((error && error.message) || error || '读取单文件 Diff 失败'),
      }
    }
    const cPatch = clipText(patchRes.stdout || '')
    const patchText = cPatch.text || ''
    const binary = /(?:^Binary files .+ differ$|^GIT binary patch$)/m.test(patchText)
    return {
      ok: true,
      mode: 'patch',
      path: cleanRel,
      commit: useRange ? cleanTo : cleanCommit,
      fromCommit: useRange ? cleanFrom : '',
      toCommit: useRange ? cleanTo : '',
      oldText: null,
      newText: null,
      isPureAddOrDelete: detectPureAddOrDeleteFromPatch(patchText),
      binary,
      unifiedDiff: patchText,
      truncated: Boolean(patchRes.truncated || cPatch.truncated),
    }
  }

  // Working-tree single-file diff: streaming patch first; skip redundant HEAD blob pull when mode === 'patch'.
  let oldText = null
  let newText = null
  let unifiedDiff = ''
  let patchTruncated = false

  try {
    const diffRes = await runGitPatch(
      ['diff', '--no-color', ...GIT_DIFF_READONLY_FLAGS, 'HEAD', '--', targetPathArg],
      effectiveCwd,
    )
    unifiedDiff = String(diffRes.stdout || '')
    patchTruncated = Boolean(diffRes.truncated)
  } catch {
    unifiedDiff = ''
  }

  const needTextFallback = cleanMode !== 'patch' || (!unifiedDiff.trim() && !patchTruncated)
  if (needTextFallback) {
    try {
      const prev = await runGitPatch(['show', `HEAD:${targetPathArg}`], effectiveCwd)
      oldText = String(prev.stdout || '')
      if (prev.truncated) patchTruncated = true
    } catch {
      oldText = null
    }
    try {
      // Untracked working-tree fallback must never traverse outside the workspace dir or across symlinks.
      const baseRoot = path.resolve(dir)
      const realBase = await rawFsp.realpath(baseRoot)
      const absTarget = path.resolve(baseRoot, cleanRel)
      const lexicalRel = path.relative(baseRoot, absTarget)
      if (
        lexicalRel &&
        lexicalRel !== '..' &&
        !lexicalRel.startsWith('..' + path.sep) &&
        !path.isAbsolute(lexicalRel)
      ) {
        const stat = await rawFsp.lstat(absTarget)
        if (stat && !stat.isSymbolicLink() && stat.isFile() && stat.size <= maxDiffBytes * 2) {
          const realTarget = await rawFsp.realpath(absTarget)
          const realRel = path.relative(realBase, realTarget)
          if (realRel && realRel !== '..' && !realRel.startsWith('..' + path.sep) && !path.isAbsolute(realRel)) {
            newText = await rawFsp.readFile(realTarget, 'utf8')
          }
        }
      }
    } catch {
      newText = null
    }
  }

  const cOld = clipText(oldText)
  const cNew = clipText(newText)
  const cPatch = clipText(unifiedDiff)
  const truncated = Boolean(patchTruncated || cOld.truncated || cNew.truncated || cPatch.truncated)
  const isPureAddOrDelete =
    detectPureAddOrDeleteFromPatch(cPatch.text || '') ||
    (cOld.text === null && cNew.text !== null) ||
    (cOld.text !== null && cNew.text === null)
  const binary = /(?:^Binary files .+ differ$|^GIT binary patch$)/m.test(cPatch.text || '')

  return {
    ok: true,
    mode: cleanMode || 'patch',
    path: cleanRel,
    commit: '',
    fromCommit: '',
    toCommit: '',
    oldText: cOld.text,
    newText: cNew.text,
    isPureAddOrDelete,
    binary,
    unifiedDiff: cPatch.text || '',
    truncated,
  }
}

const GENERATED_OR_LOCK_FILE_RE =
  /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb|composer\.lock|cargo\.lock|poetry\.lock|client-[a-z0-9-]+\.js|client(?:\.[a-z0-9-]+)?\.next\.js|[^/]+\.min\.(?:js|css)|[^/]+\.map)$|(?:^|\/)(?:dist|build|release)\//i
const BUNDLE_CLIENT_JS_RE = /(?:^|\/)client\.js$/i
const HANDWRITTEN_SRC_DIR_RE = /(?:^|\/)(?:src|lib|test|tests)\//i

/**
 * Classify generated bundles / lockfiles that should be summarized by size delta
 * rather than assigned full source reading or dedicated editorial columns.
 */
export function isGeneratedOrLockPath(relPath) {
  const clean = toRelSlash(relPath)
  if (!clean) return false
  if (GENERATED_OR_LOCK_FILE_RE.test(clean)) return true
  if (BUNDLE_CLIENT_JS_RE.test(clean) && !HANDWRITTEN_SRC_DIR_RE.test(clean)) return true
  return false
}

function isDocRelPath(relPath) {
  const clean = toRelSlash(relPath).toLowerCase()
  return (
    clean.endsWith('.md') ||
    clean.endsWith('.mdx') ||
    clean.endsWith('.txt') ||
    clean.startsWith('docs/') ||
    clean.includes('/docs/')
  )
}

function isTestRelPath(relPath) {
  const clean = toRelSlash(relPath).toLowerCase()
  return (
    clean.startsWith('test/') ||
    clean.includes('/test/') ||
    clean.includes('/tests/') ||
    /\.(?:unit|smoke|spec|test)\.[a-z]+$/.test(clean)
  )
}

/**
 * Extract the complete per-file manifest (`--numstat` + status + commit message body)
 * across one or more selected commits, scoped relative to `rootPath`.
 */
export async function extractCommitFileManifest({ rootPath, commits = [], execGit } = {}) {
  const dir = String(rootPath || '').trim()
  const cleanShas = Array.from(
    new Set(
      (Array.isArray(commits) ? commits : [])
        .map((s) => String(s || '').trim())
        .filter((s) => /^[0-9a-f]{4,40}$/i.test(s)),
    ),
  )
  if (!dir || isDriveRootPath(dir) || cleanShas.length === 0) {
    return { ok: false, commits: [], files: [], handwrittenFiles: [], generatedFiles: [] }
  }
  const runGit =
    typeof execGit === 'function' ? (args) => execGit(args, { cwd: dir }) : (args) => defaultExecGit(dir, args)
  const gitRoot = await detectGitRoot(dir, typeof execGit === 'function' ? null : runGit)
  const absDir = path.resolve(dir)
  const dirPrefixFromGitRoot = (() => {
    if (!gitRoot) return ''
    const rel = toRelSlash(path.relative(gitRoot, absDir))
    if (!rel || rel === '.' || rel.startsWith('..')) return ''
    return rel.endsWith('/') ? rel : `${rel}/`
  })()

  const toLocalRel = (gitRelPath) => {
    const clean = toRelSlash(gitRelPath)
    if (!clean) return ''
    if (!dirPrefixFromGitRoot) return clean
    if (clean.toLowerCase().startsWith(dirPrefixFromGitRoot.toLowerCase())) {
      return clean.slice(dirPrefixFromGitRoot.length)
    }
    return ''
  }

  const byFile = new Map()
  const commitDetails = []

  for (const sha of cleanShas) {
    let metaOut = ''
    let statusOut = ''
    try {
      const r1 = await runGit([
        'show',
        '--no-color',
        '--numstat',
        '--format=%H%x1f%h%x1f%aI%x1f%an%x1f%s%x1f%b%x1e',
        sha,
      ])
      metaOut = String(r1.stdout || '')
    } catch {
      continue
    }
    try {
      const r2 = await runGit(['show', '--no-color', '--name-status', '--format=', sha])
      statusOut = String(r2.stdout || '')
    } catch {
      statusOut = ''
    }

    const statusByRel = new Map()
    for (const rawLine of statusOut.split(/\r?\n/)) {
      const line = rawLine.trim()
      if (!line) continue
      const parts = line.split('\t')
      if (parts.length < 2) continue
      const code = parts[0].trim().charAt(0).toUpperCase() || 'M'
      const rawPath = parts.length >= 3 ? parts[2] : parts[1]
      const localRel = toLocalRel(rawPath)
      if (localRel) statusByRel.set(localRel.toLowerCase(), code)
    }

    const sepIdx = metaOut.indexOf('\x1e')
    const headerPart = sepIdx >= 0 ? metaOut.slice(0, sepIdx) : ''
    const bodyPart = sepIdx >= 0 ? metaOut.slice(sepIdx + 1) : metaOut
    const fields = headerPart.split('\x1f')
    const fullHash = String(fields[0] || sha).trim()
    const shortHash = String(fields[1] || fullHash.slice(0, 7)).trim()
    const date = String(fields[2] || '').trim()
    const author = String(fields[3] || '').trim()
    const subject = String(fields[4] || '').trim()
    const body = String(fields[5] || '').trim()

    const commitFiles = []
    for (const rawLine of bodyPart.split(/\r?\n/)) {
      const line = rawLine.trim()
      if (!line) continue
      const parts = line.split('\t')
      if (parts.length < 3) continue
      const added = parts[0] === '-' ? 0 : Math.max(0, Number(parts[0]) || 0)
      const removed = parts[1] === '-' ? 0 : Math.max(0, Number(parts[1]) || 0)
      let rawPath = parts.slice(2).join('\t').trim()
      // Handle rename syntax `{old => new}` or `old => new`
      if (rawPath.includes(' => ')) {
        rawPath = rawPath.replace(/\{[^{}]* => ([^{}]*)\}/g, '$1')
        const arrowIdx = rawPath.lastIndexOf(' => ')
        if (arrowIdx >= 0) rawPath = rawPath.slice(arrowIdx + 4).trim()
      }
      const localRel = toLocalRel(rawPath)
      if (!localRel) continue
      const key = localRel.toLowerCase()
      const status = statusByRel.get(key) || 'M'
      commitFiles.push({ relPath: localRel, added, removed, status })
      const existing = byFile.get(key)
      if (existing) {
        existing.added += added
        existing.removed += removed
        if (!existing.commits.includes(fullHash)) existing.commits.push(fullHash)
        if (status !== 'M') existing.status = status
      } else {
        byFile.set(key, {
          relPath: localRel,
          added,
          removed,
          status,
          commits: [fullHash],
          isGenerated: isGeneratedOrLockPath(localRel),
          isDoc: isDocRelPath(localRel),
          isTest: isTestRelPath(localRel),
        })
      }
    }

    commitDetails.push({
      hash: fullHash,
      shortHash,
      date,
      author,
      subject,
      body: body.slice(0, 1200),
      files: commitFiles,
    })
  }

  const files = Array.from(byFile.values()).sort((a, b) => b.added + b.removed - (a.added + a.removed))
  return {
    ok: commitDetails.length > 0,
    commits: commitDetails,
    files,
    handwrittenFiles: files.filter((f) => !f.isGenerated),
    generatedFiles: files.filter((f) => f.isGenerated),
  }
}

/**
 * Read verbatim 1-based inclusive line range `[startLine..endLine]` from either a
 * specific Git commit (`git show <commit>:<relPath>`) or the live working tree.
 * Never returns invented or paraphrased text.
 */
export async function readSourceLineRange({
  rootPath,
  relPath,
  startLine,
  endLine,
  commit = '',
  execGit,
  maxLines = 40,
  maxBytes = 256 * 1024,
} = {}) {
  const dir = String(rootPath || '').trim()
  const cleanRel = toRelSlash(relPath)
  if (!dir || isDriveRootPath(dir) || !cleanRel) {
    return { ok: false, error: '无效文件路径' }
  }
  if (cleanRel.startsWith('..') || cleanRel.includes('/../') || cleanRel.startsWith('-')) {
    return { ok: false, error: '非法相对路径' }
  }
  const cleanCommit = commit ? String(commit).trim() : ''
  if (cleanCommit && !/^[0-9a-f]{4,40}$/i.test(cleanCommit)) {
    return { ok: false, error: '无效 commit hash' }
  }
  const start = Math.max(1, Math.floor(Number(startLine) || 0))
  const rawEnd = Math.floor(Number(endLine) || start)
  if (!Number.isFinite(start) || start < 1 || rawEnd < start) {
    return { ok: false, error: '无效行号范围' }
  }
  const clampedEnd = Math.min(rawEnd, start + Math.max(1, Math.floor(Number(maxLines) || 40)) - 1)

  let rawText = null
  if (cleanCommit) {
    const runGit =
      typeof execGit === 'function' ? (args) => execGit(args, { cwd: dir }) : (args) => defaultExecGit(dir, args)
    const gitRoot = await detectGitRoot(dir, typeof execGit === 'function' ? null : runGit)
    const repoRel = (() => {
      if (!gitRoot) return cleanRel
      const relFromRoot = toRelSlash(path.relative(gitRoot, path.resolve(dir, cleanRel)))
      return relFromRoot && !relFromRoot.startsWith('..') ? relFromRoot : cleanRel
    })()
    try {
      const shown = await runGit(['show', `${cleanCommit}:${repoRel}`])
      rawText = String(shown.stdout || '')
    } catch {
      return { ok: false, error: `提交 ${cleanCommit.slice(0, 7)} 中不存在文件 ${cleanRel}` }
    }
  } else {
    const absDir = path.resolve(dir)
    const absTarget = path.resolve(absDir, cleanRel)
    if (!absTarget.toLowerCase().startsWith(absDir.toLowerCase())) {
      return { ok: false, error: '越界路径' }
    }
    try {
      const st = await rawFsp.lstat(absTarget)
      if (!st || !st.isFile() || st.size > maxBytes) {
        return { ok: false, error: '文件不可读或超出上限' }
      }
      rawText = await rawFsp.readFile(absTarget, 'utf8')
    } catch {
      return { ok: false, error: `文件不存在：${cleanRel}` }
    }
  }

  const allLines = String(rawText).replace(/\r\n?/g, '\n').split('\n')
  if (start > allLines.length) {
    return { ok: false, error: `起始行 ${start} 超出总行数 ${allLines.length}` }
  }
  const actualEnd = Math.min(clampedEnd, allLines.length)
  const slice = allLines.slice(start - 1, actualEnd)
  return {
    ok: true,
    relPath: cleanRel,
    commit: cleanCommit,
    startLine: start,
    endLine: actualEnd,
    totalLines: allLines.length,
    lines: slice,
    snippet: slice.join('\n'),
  }
}

export async function readTier1FileText(absPath, maxBytes = DEFAULT_SCAN_LIMITS.maxTextReadBytes) {
  const target = String(absPath || '').trim()
  if (!target) return ''
  const stat = await rawFsp.lstat(target)
  const cap = Math.min(Number(stat.size) || 0, Math.max(1024, Number(maxBytes) || DEFAULT_SCAN_LIMITS.maxTextReadBytes))
  const handle = await rawFsp.open(target, 'r')
  try {
    const buf = Buffer.alloc(cap)
    const { bytesRead } = await handle.read(buf, 0, cap, 0)
    const slice = buf.subarray(0, bytesRead)
    const ext = path.extname(target).toLowerCase()
    let text = ext === '.rtf' ? rtfToText(slice) : slice.toString('utf8')
    if (stat.size > cap) {
      text += `\n\n[...文件过大已截断，仅读取前 ${Math.round(cap / 1024)} KB...]`
    }
    return text
  } finally {
    await handle.close().catch(() => {})
  }
}

function roleBadgeForFile(file, isAnchor, isRecent) {
  if (file.tier === 4) return 'denied'
  if (!file.readable) return 'normal'
  if (file.isNoise) return 'noise'
  if (isAnchor) return 'anchor'
  if (isRecent) return 'recent'
  if (file.tier === 2) return 'rich'
  if (file.tier === 3) return 'image'
  return 'normal'
}

export async function scanDirectoryForPrism(rootPath, opts = {}) {
  const rawRoot = String(rootPath || '').trim()
  if (!rawRoot) {
    return { ok: false, blockedReason: 'empty-path', error: '目录路径为空' }
  }
  if (isDriveRootPath(rawRoot)) {
    return {
      ok: false,
      blockedReason: 'drive-root',
      error: '暂不支持直接分析盘符根目录，请选择具体项目或资料文件夹',
    }
  }
  let resolvedRoot = path.resolve(rawRoot)
  let rootStat = null
  try {
    rootStat = await rawFsp.lstat(resolvedRoot)
  } catch (error) {
    return {
      ok: false,
      blockedReason: 'unreadable',
      error: String((error && error.message) || error || '无法读取目录'),
    }
  }
  if (!rootStat || !rootStat.isDirectory()) {
    return { ok: false, blockedReason: 'not-directory', error: '目标不是文件夹' }
  }

  const maxDepth = Math.max(1, Number(opts.maxDepth) || DEFAULT_SCAN_LIMITS.maxDepth)
  const maxEntries = Math.max(1, Number(opts.maxEntries) || DEFAULT_SCAN_LIMITS.maxEntries)
  const softWarnEntries =
    opts.softWarnEntries !== undefined
      ? Math.max(1, Number(opts.softWarnEntries) || DEFAULT_SCAN_LIMITS.softWarnEntries)
      : Math.min(maxEntries, DEFAULT_SCAN_LIMITS.softWarnEntries)
  const maxLeafFilesPerDir =
    opts.maxLeafFilesPerDir !== undefined
      ? Math.max(1, Number(opts.maxLeafFilesPerDir) || DEFAULT_SCAN_LIMITS.maxLeafFilesPerDir)
      : DEFAULT_SCAN_LIMITS.maxLeafFilesPerDir
  const recentSampleCount =
    opts.recentSampleCount !== undefined
      ? Math.max(0, Number(opts.recentSampleCount) || 0)
      : DEFAULT_SCAN_LIMITS.recentSampleCount
  const nowMs = typeof opts.now === 'function' ? opts.now() : Date.now()

  const files = []
  let totalDirs = 0
  let entryCount = 0
  let overflow = false
  let hardLimitHit = false

  async function buildDirNode(absDir, relDir, name, depth) {
    const dirNode = {
      type: 'dir',
      name,
      relPath: relDir,
      absPath: absDir,
      fileCount: 0,
      totalBytes: 0,
      omittedFileCount: 0,
      omittedFileBytes: 0,
      expanded: depth === 0,
      hasHighlight: false,
      children: [],
    }
    if (hardLimitHit || depth > maxDepth) {
      if (depth > maxDepth) overflow = true
      return dirNode
    }

    let entries = []
    try {
      entries = await rawFsp.readdir(absDir, { withFileTypes: true })
    } catch {
      return dirNode
    }
    entries.sort((a, b) => {
      const ad = a.isDirectory() ? 0 : 1
      const bd = b.isDirectory() ? 0 : 1
      if (ad !== bd) return ad - bd
      return a.name.localeCompare(b.name)
    })

    for (const entry of entries) {
      if (entryCount >= maxEntries) {
        overflow = true
        hardLimitHit = true
        break
      }
      if (entry.isSymbolicLink()) continue
      const entryName = entry.name
      const absChild = path.join(absDir, entryName)
      const relChild = relDir ? `${relDir}/${entryName}` : entryName

      if (entry.isDirectory()) {
        if (NOISE_DIR_NAMES.has(entryName.toLowerCase())) continue
        entryCount += 1
        if (entryCount >= softWarnEntries) overflow = true
        totalDirs += 1
        const sub = await buildDirNode(absChild, relChild, entryName, depth + 1)
        dirNode.fileCount += sub.fileCount
        dirNode.totalBytes += sub.totalBytes
        dirNode.children.push(sub)
        continue
      }

      if (!entry.isFile()) continue
      let st = null
      try {
        st = await rawFsp.lstat(absChild)
      } catch {
        continue
      }
      if (!st || st.isSymbolicLink() || !st.isFile()) continue
      entryCount += 1
      if (entryCount >= softWarnEntries) overflow = true
      const sizeBytes = Number(st.size) || 0
      const mtimeMs = Number(st.mtimeMs) || 0
      const birthtimeMs = Number(st.birthtimeMs) || mtimeMs
      const cls = classifyPrismFile(entryName, sizeBytes)
      const fileRecord = {
        type: 'file',
        name: entryName,
        relPath: relChild,
        absPath: absChild,
        ext: path.extname(entryName).toLowerCase(),
        sizeBytes,
        mtimeMs,
        birthtimeMs,
        ...cls,
        isAnchor: cls.readable && !cls.isNoise && isAnchorFileName(entryName),
        isRecent: false,
        roleBadge: 'normal',
      }
      files.push(fileRecord)
      dirNode.fileCount += 1
      dirNode.totalBytes += sizeBytes
      dirNode.children.push(fileRecord)
    }

    return dirNode
  }

  const rootName = path.basename(resolvedRoot) || resolvedRoot
  const tree = await buildDirNode(resolvedRoot, '', rootName, 0)

  const anchorRelPaths = files.filter((f) => f.isAnchor).map((f) => f.relPath)
  const anchorSet = new Set(anchorRelPaths)
  const recentCandidates = files
    .filter((f) => f.readable && !f.isNoise && !anchorSet.has(f.relPath))
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
  const recentRelPaths = recentCandidates.slice(0, recentSampleCount).map((f) => f.relPath)
  const recentSet = new Set(recentRelPaths)

  for (const file of files) {
    file.isRecent = recentSet.has(file.relPath)
    file.roleBadge = roleBadgeForFile(file, file.isAnchor, file.isRecent)
  }

  function foldDirLeafFiles(node) {
    if (!node || node.type !== 'dir') return
    const subDirs = []
    const leafFiles = []
    for (const child of node.children) {
      if (child.type === 'dir') {
        foldDirLeafFiles(child)
        subDirs.push(child)
      } else {
        leafFiles.push(child)
      }
    }
    if (leafFiles.length > maxLeafFilesPerDir) {
      const priorityOf = (f) => (f.isAnchor || f.isRecent || f.tier === 2 || f.tier === 3 || f.warnOversize ? 0 : 1)
      const ranked = leafFiles.slice().sort((a, b) => {
        const pa = priorityOf(a)
        const pb = priorityOf(b)
        if (pa !== pb) return pa - pb
        if ((b.mtimeMs || 0) !== (a.mtimeMs || 0)) return (b.mtimeMs || 0) - (a.mtimeMs || 0)
        return a.name.localeCompare(b.name)
      })
      const kept = ranked.slice(0, maxLeafFilesPerDir).sort((a, b) => a.name.localeCompare(b.name))
      const omitted = ranked.slice(maxLeafFilesPerDir)
      node.omittedFileCount = omitted.length
      node.omittedFileBytes = omitted.reduce((sum, f) => sum + (Number(f.sizeBytes) || 0), 0)
      node.children = subDirs.concat(kept)
    }
  }
  foldDirLeafFiles(tree)

  function markHighlightDirs(node) {
    if (!node || node.type !== 'dir') return false
    let hit = false
    for (const child of node.children) {
      if (child.type === 'dir') {
        if (markHighlightDirs(child)) hit = true
      } else if ((child.isAnchor || child.isRecent) && Boolean(child.warnOversize)) {
        hit = true
      }
    }
    node.hasHighlight = hit
    if (hit) node.expanded = true
    return hit
  }
  markHighlightDirs(tree)

  const git = await sniffGitSummary(resolvedRoot, {
    includeGit: opts.includeGit !== false,
    execGit: opts.execGit,
    maxDiffFiles: opts.maxDiffFiles,
    maxCommits: opts.maxCommits,
    resolveCachedCommits: opts.resolveCachedCommits,
    onCommitsLoaded: opts.onCommitsLoaded,
  })

  const workingDiffByRel = new Map()
  if (git && Array.isArray(git.workingChanges)) {
    for (const ch of git.workingChanges) {
      workingDiffByRel.set(normalizeRelKey(ch.relPath), ch)
    }
  }

  let totalBytes = 0
  let earliestMs = 0
  let latestMs = 0
  const categoryStats = new Map()
  const timelineBuckets = { today: [], week: [], month: [], earlier: [] }

  for (const file of files) {
    totalBytes += file.sizeBytes
    if (file.mtimeMs > 0) {
      if (!earliestMs || file.mtimeMs < earliestMs) earliestMs = file.mtimeMs
      if (!latestMs || file.mtimeMs > latestMs) latestMs = file.mtimeMs
    }
    const cat = file.category || 'other'
    const entry = categoryStats.get(cat) || { category: cat, count: 0, bytes: 0 }
    entry.count += 1
    entry.bytes += file.sizeBytes
    categoryStats.set(cat, entry)

    const diffStats = workingDiffByRel.get(normalizeRelKey(file.relPath)) || null
    const bucketKey = bucketForTimestamp(file.mtimeMs, nowMs)
    const isCreated = file.birthtimeMs > 0 && Math.abs(file.mtimeMs - file.birthtimeMs) <= 120 * 1000
    timelineBuckets[bucketKey].push({
      id: `file:${file.relPath}`,
      eventKind: isCreated ? 'created' : 'modified',
      relPath: file.relPath,
      absPath: file.absPath,
      name: file.name,
      sizeBytes: file.sizeBytes,
      mtimeMs: file.mtimeMs,
      birthtimeMs: file.birthtimeMs,
      tier: file.tier,
      diffAdded: diffStats ? diffStats.added : null,
      diffRemoved: diffStats ? diffStats.removed : null,
    })
  }

  if (git && git.present && Array.isArray(git.commits)) {
    const gitBuckets = buildGitTimelineItems(git.commits, nowMs)
    for (const bk of Object.keys(gitBuckets)) {
      timelineBuckets[bk].push(...gitBuckets[bk])
    }
  }

  for (const key of Object.keys(timelineBuckets)) {
    timelineBuckets[key].sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0))
  }

  const totalCount = Math.max(1, files.length)
  const spectrum = Array.from(categoryStats.values())
    .map((item) => {
      const meta = SPECTRUM_META[item.category] || SPECTRUM_META.other
      return {
        category: item.category,
        label: meta.label,
        color: meta.color,
        count: item.count,
        bytes: item.bytes,
        ratio: item.count / totalCount,
      }
    })
    .sort((a, b) => b.count - a.count)

  const hash = crypto.createHash('sha1')
  const sortedForFp = files.map((f) => `${f.relPath}|${f.sizeBytes}|${Math.round(f.mtimeMs)}`).sort()
  for (const line of sortedForFp) hash.update(line + '\n')
  if (git && git.headSha) hash.update(`HEAD:${git.headSha}\n`)
  const fingerprint = hash.digest('hex')

  return {
    ok: true,
    rootPath: resolvedRoot,
    overflow,
    stats: {
      totalFiles: files.length,
      totalDirs,
      totalBytes,
      earliestMs,
      latestMs,
    },
    spectrum,
    timelineBuckets,
    tree,
    files,
    allRelPaths: files.map((f) => f.relPath),
    anchorRelPaths,
    recentRelPaths,
    git,
    fingerprint,
  }
}

function isExcludedBySet(relPath, excludedSet) {
  const key = normalizeRelKey(relPath)
  if (!key) return false
  if (excludedSet.has(key)) return true
  const parts = key.split('/')
  let prefix = ''
  for (let i = 0; i < parts.length - 1; i += 1) {
    prefix = prefix ? `${prefix}/${parts[i]}` : parts[i]
    if (excludedSet.has(prefix)) return true
  }
  return false
}

/**
 * Single canonical selection filter shared across UI preflight, token estimation,
 * prompt construction, and Tier 2/3 tool allowlist.
 */
export function resolveEffectiveSelection(scanResult, config = {}) {
  const files = scanResult && Array.isArray(scanResult.files) ? scanResult.files : []
  const excludedSet = new Set(
    (Array.isArray(config && config.excludedPaths) ? config.excludedPaths : []).map(normalizeRelKey).filter(Boolean),
  )
  const explicitAnchors =
    config && (config.explicitAnchors === true || (Array.isArray(config.anchorPaths) && config.anchorPaths.length > 0))
  const anchorKeys = new Set(
    (explicitAnchors ? config.anchorPaths || [] : scanResult.anchorRelPaths || []).map(normalizeRelKey).filter(Boolean),
  )
  const extraKeys = new Set(
    (Array.isArray(config && config.extraIncludePaths) ? config.extraIncludePaths : [])
      .map(normalizeRelKey)
      .filter(Boolean),
  )
  const recentLimit =
    config && config.recentSampleCount !== undefined
      ? Math.max(0, Number(config.recentSampleCount) || 0)
      : DEFAULT_SCAN_LIMITS.recentSampleCount
  const maxImages =
    config && config.maxImages !== undefined
      ? Math.max(0, Number(config.maxImages) || 0)
      : DEFAULT_SCAN_LIMITS.maxImages

  const excludedRelPaths = []
  const activeFiles = []
  for (const file of files) {
    if (isExcludedBySet(file.relPath, excludedSet)) {
      excludedRelPaths.push(file.relPath)
      continue
    }
    activeFiles.push(file)
  }

  const chosen = []
  const chosenKeys = new Set()
  const truncatedNotes = []
  let imageCount = 0

  const trySelect = (file) => {
    const key = normalizeRelKey(file.relPath)
    if (chosenKeys.has(key)) return
    if (file.tier === 4 || !file.readable || file.isNoise) return
    if (file.tier === 3) {
      if (imageCount >= maxImages) {
        truncatedNotes.push(`图片 ${file.relPath} 超出单次最多 ${maxImages} 张上限，已降级为仅元数据`)
        return
      }
      imageCount += 1
    }
    chosenKeys.add(key)
    chosen.push(file)
  }

  // 1. Anchors & explicit includes first
  for (const file of activeFiles) {
    const key = normalizeRelKey(file.relPath)
    if (anchorKeys.has(key) || extraKeys.has(key)) {
      trySelect(file)
    }
  }

  // 2. Top-N recent readable non-noise candidates (excluding already selected)
  const recentPool = activeFiles
    .filter((f) => f.readable && !f.isNoise && !chosenKeys.has(normalizeRelKey(f.relPath)))
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
  let addedRecent = 0
  for (const file of recentPool) {
    if (addedRecent >= recentLimit) break
    const beforeLen = chosen.length
    trySelect(file)
    if (chosen.length > beforeLen) addedRecent += 1
  }

  return {
    activeFiles,
    readFiles: chosen,
    excludedRelPaths,
    truncatedNotes,
    hasRichDocs: chosen.some((f) => f.tier === 2),
    hasImages: chosen.some((f) => f.tier === 3),
  }
}

/**
 * Pure pre-flight input token budget estimate (never stored in token_usage_logs).
 */
export function estimateTokenBudget(selection, gitSummary = null, opts = {}) {
  const limit = Math.max(1000, Number(opts.limit) || DEFAULT_SCAN_LIMITS.tokenBudgetLimit)
  const activeCount = selection && Array.isArray(selection.activeFiles) ? selection.activeFiles.length : 0
  const readFiles = selection && Array.isArray(selection.readFiles) ? selection.readFiles : []

  const metadataTokens = Math.round(280 + activeCount * 12)
  let contentTokens = 0
  for (const file of readFiles) {
    if (file.tier === 1) {
      const cappedBytes = Math.min(file.sizeBytes || 0, DEFAULT_SCAN_LIMITS.maxTextReadBytes)
      contentTokens += Math.max(40, Math.round(cappedBytes / 3.2))
    } else if (file.tier === 2) {
      contentTokens += 1800
    } else if (file.tier === 3) {
      contentTokens += 1100
    }
  }
  const gitCommits =
    gitSummary && Array.isArray(gitSummary.commits)
      ? Math.min(gitSummary.commits.length, DEFAULT_SCAN_LIMITS.maxGitPromptCommits)
      : 0
  const gitChanges = gitSummary && Array.isArray(gitSummary.workingChanges) ? gitSummary.workingChanges.length : 0
  const gitTokens = gitSummary && gitSummary.present ? Math.round(gitCommits * 120 + Math.min(gitChanges, 40) * 14) : 0
  const totalTokens = metadataTokens + contentTokens + gitTokens

  return {
    totalTokens,
    metadataTokens,
    contentTokens,
    gitTokens,
    limit,
    overBudget: totalTokens > limit,
  }
}
