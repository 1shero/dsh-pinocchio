/**
 * Pure Layer-2 macOS Finder-style multi-select Batch Rename planner.
 *
 * Modes:
 *   1. `replace` — Replace text (`find`, `replace`, `matchCase`, `includeExt`)
 *   2. `add`     — Add prefix or suffix (`text`, `position: 'before'|'after'`, `includeExt`)
 *   3. `format`  — Format sequence (`formatKind: 'name-index'|'name-counter'|'name-date'`,
 *                  `customText`, `startNumber`, `location: 'after'|'before'`, `dateText`)
 *
 * Protects file extensions by default (directories & dotfiles treat full name as stem),
 * detects illegal characters, empty names, internal duplicates, and collisions with
 * unselected sibling names.
 */

export const ILLEGAL_FILENAME_RE = /[\\/:*?"<>|\x00-\x1f]/
const RESERVED_WINDOWS_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i

export function splitNameExt(name, isDir = false) {
  const raw = String(name || '')
  if (isDir) return { stem: raw, ext: '' }
  const dot = raw.lastIndexOf('.')
  if (dot <= 0) return { stem: raw, ext: '' }
  return { stem: raw.slice(0, dot), ext: raw.slice(dot) }
}

function formatDateStamp(nowMs) {
  const d = new Date(Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now())
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function replaceAllText(source, find, replace, matchCase) {
  if (!find) return source
  if (matchCase) return source.split(find).join(replace)
  const escaped = find.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return source.replace(new RegExp(escaped, 'gi'), () => replace)
}

function joinSibling(originalPath, newName) {
  const raw = String(originalPath || '')
  const sepIdx = Math.max(raw.lastIndexOf('\\'), raw.lastIndexOf('/'))
  if (sepIdx < 0) return newName
  return raw.slice(0, sepIdx + 1) + newName
}

function dirKeyOf(originalPath) {
  const raw = String(originalPath || '')
  const sepIdx = Math.max(raw.lastIndexOf('\\'), raw.lastIndexOf('/'))
  return sepIdx < 0 ? '' : raw.slice(0, sepIdx).replace(/\//g, '\\').toLowerCase()
}

/**
 * Compute full batch rename preview & validation plan.
 *
 * @param {Array<{path: string, name: string, dir?: boolean}>} entries
 * @param {string[]} siblingNames names of all entries in the same directory (optional)
 * @param {object} config
 */
export function computeBatchRenamePlan(entries, siblingNames = [], config = {}) {
  const list = Array.isArray(entries) ? entries.filter((e) => e && e.path && e.name) : []
  const mode = config.mode === 'add' || config.mode === 'format' ? config.mode : 'replace'
  const includeExt = config.includeExt === true
  const startNumber = Number.isFinite(Number(config.startNumber))
    ? Math.max(0, Math.floor(Number(config.startNumber)))
    : 1
  const padWidth = Math.max(5, String(startNumber + list.length).length)
  const dateText = String(config.dateText || formatDateStamp(config.now))

  const selectedKeys = new Set(list.map((e) => `${dirKeyOf(e.path)}::${String(e.name).toLowerCase()}`))
  const externalSiblings = new Set()
  const siblingsMap =
    config && config.siblingsByDir && typeof config.siblingsByDir === 'object' ? config.siblingsByDir : null
  const primaryDirKey = list.length > 0 ? dirKeyOf(list[0].path) : ''
  if (siblingsMap) {
    for (const dirKey of Object.keys(siblingsMap)) {
      const normalizedDir = String(dirKey || '')
        .replace(/\//g, '\\')
        .replace(/\\+$/, '')
        .toLowerCase()
      for (const name of Array.isArray(siblingsMap[dirKey]) ? siblingsMap[dirKey] : []) {
        const clean = String(name || '').trim()
        if (!clean) continue
        const key = `${normalizedDir}::${clean.toLowerCase()}`
        if (!selectedKeys.has(key)) externalSiblings.add(key)
      }
    }
  }
  for (const name of Array.isArray(siblingNames) ? siblingNames : []) {
    const clean = String(name || '').trim()
    if (!clean) continue
    const key = `${primaryDirKey}::${clean.toLowerCase()}`
    if (!selectedKeys.has(key)) externalSiblings.add(key)
  }

  const items = list.map((entry, idx) => {
    const oldName = String(entry.name)
    const { stem, ext } = splitNameExt(oldName, entry.dir === true)
    let newName = oldName

    if (mode === 'replace') {
      const find = String(config.find || '')
      const replace = String(config.replace || '')
      const matchCase = config.matchCase === true
      if (includeExt || entry.dir === true) {
        newName = replaceAllText(oldName, find, replace, matchCase)
      } else {
        newName = replaceAllText(stem, find, replace, matchCase) + ext
      }
    } else if (mode === 'add') {
      const text = String(config.text || '')
      const position = config.position === 'before' ? 'before' : 'after'
      if (includeExt || entry.dir === true) {
        newName = position === 'before' ? text + oldName : oldName + text
      } else {
        newName = position === 'before' ? text + stem + ext : stem + text + ext
      }
    } else if (mode === 'format') {
      const formatKind =
        config.formatKind === 'name-counter' || config.formatKind === 'name-date' ? config.formatKind : 'name-index'
      const customText = String(config.customText || '')
      const location = config.location === 'before' ? 'before' : 'after'
      const seqNum = startNumber + idx
      const token =
        formatKind === 'name-counter'
          ? String(seqNum).padStart(padWidth, '0')
          : formatKind === 'name-date'
            ? `${dateText}${list.length > 1 ? ' ' + seqNum : ''}`
            : String(seqNum)
      const built =
        location === 'before'
          ? customText
            ? `${token} ${customText}`
            : token
          : customText
            ? `${customText} ${token}`
            : token
      newName = built + ext
    }

    const rawNewName = String(newName || '')
    const trimmed = rawNewName.trim()
    let error = ''
    if (!trimmed) error = '名称不能为空'
    else if (trimmed === '.' || trimmed === '..') error = '名称非法'
    else if (ILLEGAL_FILENAME_RE.test(trimmed)) error = '包含非法字符 \\ / : * ? " < > |'
    else if (/[. ]$/.test(trimmed)) error = '名称不能以句点或空格结尾'
    else if (RESERVED_WINDOWS_NAME_RE.test(trimmed)) error = '不能使用 Windows 系统保留名称'

    return {
      from: entry.path,
      oldName,
      newName: trimmed,
      to: joinSibling(entry.path, trimmed),
      dirKey: dirKeyOf(entry.path),
      changed: trimmed !== oldName,
      error,
    }
  })

  // Check duplicate target names within the batch (case-insensitive per directory).
  const targetCounts = new Map()
  for (const item of items) {
    if (item.error) continue
    const key = `${item.dirKey}::${item.newName.toLowerCase()}`
    targetCounts.set(key, (targetCounts.get(key) || 0) + 1)
  }

  for (const item of items) {
    if (item.error) continue
    const key = `${item.dirKey}::${item.newName.toLowerCase()}`
    if ((targetCounts.get(key) || 0) > 1) {
      item.error = '批量重命名结果存在重名冲突'
    } else if (externalSiblings.has(key)) {
      item.error = '与目录中现有项目重名'
    }
  }

  const errorCount = items.filter((item) => Boolean(item.error)).length
  const changedCount = items.filter((item) => item.changed && !item.error).length
  const valid = items.length > 0 && errorCount === 0 && changedCount > 0

  return {
    items,
    valid,
    changedCount,
    errorCount,
    pairs: items.filter((item) => item.changed && !item.error).map((item) => ({ from: item.from, to: item.to })),
  }
}
