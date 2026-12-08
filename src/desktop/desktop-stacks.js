// Pure Desktop Stacks (叠放) grouping & in-place grid expansion model (Layer 2).
// Zero DOM access, zero module-level mutable state.
import { fileCategoryForName } from '../ui/chrome-icons.js'

export const STACK_CATEGORIES = Object.freeze(['images', 'documents', 'code', 'media', 'archives', 'other'])

export const STACK_LABELS = Object.freeze({
  images: '图片',
  documents: '文档',
  code: '代码',
  media: '音视频',
  archives: '压缩包',
  other: '其他',
})

export const DESKTOP_APP_EXTENSIONS = Object.freeze([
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
  'url',
])

const isDesktopAppExt = (ext) => Boolean(ext) && DESKTOP_APP_EXTENSIONS.includes(ext)

function lowerExt(name) {
  const raw = String(name || '')
  const dot = raw.lastIndexOf('.')
  return dot > 0 ? raw.slice(dot + 1).toLowerCase() : ''
}

/**
 * Entries that must stay unstacked directly on the desktop (never folded into "其他"):
 *   - folders (`entry.dir === true`),
 *   - standalone apps & web-app shortcuts (`.exe`, `.msi`, `.bat`, `.url`, etc.),
 *   - folder shortcuts (`.lnk` with `shortcut.kind === 'dir'`),
 *   - app shortcuts (`.lnk` with `shortcut.kind === 'app'` or unresolved Windows `.lnk`).
 * File shortcuts (`.lnk` with `shortcut.kind === 'file'` & non-app `targetExt`) DO stack
 * under their target file's category (images / documents / code / media / archives).
 */
export function isUnstackedDesktopEntry(entry) {
  if (!entry || typeof entry !== 'object') return false
  if (entry.dir === true) return true
  const ext = lowerExt(entry.name)
  if (isDesktopAppExt(ext)) return true
  if (ext === 'lnk') {
    const sc = entry.shortcut
    if (sc && sc.kind === 'file' && sc.targetExt) {
      const targetExt = String(sc.targetExt).replace(/^\.+/, '').toLowerCase()
      if (targetExt && !isDesktopAppExt(targetExt)) return false
    }
    return true
  }
  return false
}

/** Classify a stackable desktop file (or file shortcut) into one of the 6 stack categories. */
export function classifyDesktopFile(entry) {
  const name = entry && typeof entry === 'object' ? entry.name : String(entry || '')
  if (entry && typeof entry === 'object' && lowerExt(name) === 'lnk') {
    const sc = entry.shortcut
    if (sc && sc.kind === 'file' && sc.targetExt) {
      const targetExt = String(sc.targetExt).replace(/^\.+/, '').toLowerCase()
      if (targetExt) return fileCategoryForName('item.' + targetExt)
    }
  }
  return fileCategoryForName(name)
}

/**
 * Group loose desktop files by type into macOS-style Desktop Stacks:
 *   - Directories, apps, app shortcuts & folder shortcuts NEVER stack and stay flat first;
 *   - Loose files & file shortcuts group by target type; categories with >= 2 items form a Stack pile;
 *   - Single-item categories stay flat (never a pointless 1-file stack);
 *   - When `expandedCategory` matches a valid >= 2-item category, expands in-place
 *     as a collapsible header cell followed immediately by its child entries;
 *   - If an expanded category drops below 2 items (e.g., after delete/rename),
 *     `activeExpanded` resolves cleanly to `null` with zero orphaned header.
 */
export function buildDesktopStacks(entries, expandedCategory = null) {
  const list = Array.isArray(entries) ? entries.filter((e) => e && e.path) : []
  const unstacked = []
  const buckets = new Map()
  for (const cat of STACK_CATEGORIES) buckets.set(cat, [])

  for (const entry of list) {
    if (isUnstackedDesktopEntry(entry)) {
      unstacked.push(entry)
      continue
    }
    const cat = classifyDesktopFile(entry)
    buckets.get(cat).push(entry)
  }

  const wanted = typeof expandedCategory === 'string' ? expandedCategory : null
  const validExpanded = wanted && buckets.has(wanted) && buckets.get(wanted).length >= 2 ? wanted : null

  const nodes = []
  for (const flatEntry of unstacked) {
    nodes.push({
      key: flatEntry.path,
      kind: 'entry',
      entry: flatEntry,
      stackCategory: null,
    })
  }

  for (const cat of STACK_CATEGORIES) {
    const items = buckets.get(cat)
    if (!items || items.length === 0) continue
    if (items.length === 1) {
      nodes.push({
        key: items[0].path,
        kind: 'entry',
        entry: items[0],
        stackCategory: null,
      })
      continue
    }
    if (validExpanded === cat) {
      nodes.push({
        key: 'stack-head:' + cat,
        kind: 'stack-header',
        category: cat,
        label: STACK_LABELS[cat] || cat,
        items,
      })
      for (const child of items) {
        nodes.push({
          key: child.path,
          kind: 'entry',
          entry: child,
          stackCategory: cat,
        })
      }
      continue
    }
    nodes.push({
      key: 'stack:' + cat,
      kind: 'stack',
      category: cat,
      label: STACK_LABELS[cat] || cat,
      items,
    })
  }

  return { nodes, activeExpanded: validExpanded }
}
