// Pure path breadcrumb segmentation and Finder sidebar location builder.
// Zero DOM access and zero module-level mutable state.
import { baseName } from '../core/paths.js'
import { formatDiskBytes } from '../core/format.js'

function normKey(value) {
  const raw = String(value || '')
    .replace(/\//g, '\\')
    .toLowerCase()
  if (raw === '\\') return '\\'
  return raw.replace(/\\+$/, '')
}

/**
 * Split a Windows drive path, UNC share path or POSIX path into clickable
 * ancestor segments `{ label, path }`.
 */
export function splitPathBreadcrumbs(rawPath) {
  let input = String(rawPath || '').trim()
  if (!input) return []

  // Strip Windows extended-length prefix (`\\?\UNC\...` -> `\\...`, `\\?\C:\...` -> `C:\...`).
  if (/^\\\\\?\\UNC\\/i.test(input)) {
    input = '\\\\' + input.slice(8)
  } else if (/^\\\\\?\\[A-Za-z]:/.test(input)) {
    input = input.slice(4)
  }

  // UNC path: \\server\share\sub\dir or //server/share/sub/dir (mixed slashes normalized)
  if (/^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+/.test(input)) {
    const clean = input.replace(/\//g, '\\').replace(/\\+$/, '')
    const parts = clean.slice(2).split('\\').filter(Boolean)
    if (parts.length < 2) return [{ label: clean, path: clean }]
    const root = '\\\\' + parts[0] + '\\' + parts[1]
    const out = [{ label: root, path: root }]
    let acc = root
    for (let i = 2; i < parts.length; i += 1) {
      acc = acc + '\\' + parts[i]
      out.push({ label: parts[i], path: acc })
    }
    return out
  }

  // Windows drive path: C:\Users\Name\... or C: (drive root), reject drive-relative `C:foo`.
  if (/^[A-Za-z]:(?:[\\/]|$)/.test(input)) {
    const normalized = input.replace(/\//g, '\\').replace(/\\+$/, '')
    const parts = normalized.split('\\').filter(Boolean)
    if (parts.length === 0) return []
    const drive = parts[0]
    const out = [{ label: drive, path: drive + '\\' }]
    let acc = drive + '\\'
    for (let i = 1; i < parts.length; i += 1) {
      acc = (acc.endsWith('\\') ? acc : acc + '\\') + parts[i]
      out.push({ label: parts[i], path: acc })
    }
    return out
  }

  // POSIX path: /Users/name/... (excluding single-segment leading `//host` without share)
  if (input.startsWith('/')) {
    const clean = input.replace(/\/+$/, '')
    if (!clean) return [{ label: '/', path: '/' }]
    const parts = clean.split('/').filter(Boolean)
    const out = [{ label: '/', path: '/' }]
    let acc = ''
    for (const part of parts) {
      acc += '/' + part
      out.push({ label: part, path: acc })
    }
    return out
  }

  return [{ label: input, path: input }]
}

/**
 * Build grouped Finder sidebar / right-click quick-location sections
 * (`favorites`, `workspaces`, `drives`) from Host `info` + live `workspaces`.
 */
/** Format drive label & icon kind from Windows DriveInfo metadata (`fixed` / `network` / `removable`). */
export function formatDriveDisplay(drive) {
  const rawName = String((drive && (drive.name || drive.path)) || '').trim()
  const volumeLabel = String((drive && drive.label) || '').trim()
  const dtype = String((drive && drive.driveType) || '').toLowerCase()
  const icon = dtype === 'network' ? 'network' : dtype === 'removable' ? 'removable' : 'drive'
  const fallback = dtype === 'network' ? '网络位置' : dtype === 'removable' ? '可移动磁盘' : '本地磁盘'
  const label = volumeLabel ? volumeLabel + ' (' + rawName + ')' : fallback + ' (' + rawName + ')'
  return { label, icon, driveType: dtype || 'fixed' }
}

export function buildSidebarSections(info, workspaces) {
  const env = info && typeof info === 'object' ? info : {}
  const sections = []

  const favorites = []
  const favSeen = new Set()
  const pushFav = (id, label, targetPath, icon) => {
    const clean = String(targetPath || '').trim()
    if (!clean) return
    const key = normKey(clean)
    if (!key || favSeen.has(key)) return
    favSeen.add(key)
    favorites.push({ id, label, path: clean, icon })
  }
  pushFav('desktop', '桌面', env.desktop, 'desktop')
  pushFav('home', '主目录', env.home, 'home')
  pushFav('downloads', '下载', env.downloads, 'download')
  pushFav('documents', '文档', env.documents, 'doc')
  if (favorites.length > 0) {
    sections.push({ id: 'favorites', title: '常用', items: favorites })
  }

  const wsItems = []
  const wsSeen = new Set()
  for (const ws of Array.isArray(workspaces) ? workspaces : []) {
    if (!ws || !ws.path) continue
    const key = normKey(ws.path)
    if (!key || wsSeen.has(key)) continue
    wsSeen.add(key)
    wsItems.push({
      id: 'ws:' + (ws.id || key),
      label: String(ws.title || baseName(ws.path) || ws.path),
      path: ws.path,
      icon: 'ws',
    })
  }
  if (wsItems.length > 0) {
    sections.push({ id: 'workspaces', title: '工作区', items: wsItems })
  }

  const driveItems = []
  const driveSeen = new Set()
  for (const drive of Array.isArray(env.drives) ? env.drives : []) {
    if (!drive || !drive.path) continue
    const key = normKey(drive.path)
    if (!key || driveSeen.has(key)) continue
    driveSeen.add(key)
    const display = formatDriveDisplay(drive)
    driveItems.push({
      id: 'drive:' + key,
      label: display.label,
      path: drive.path,
      icon: display.icon,
    })
  }
  if (driveItems.length > 0) {
    sections.push({ id: 'drives', title: '位置', items: driveItems })
  }

  return sections
}

/** Monochrome line-art SVG icons matching the approved macOS Finder sidebar prototype. */
export function renderSidebarIconSvg(h, kind) {
  const base = {
    width: 13,
    height: 13,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: kind === 'ws' ? '#58a6ff' : 'currentColor',
    strokeWidth: 1.9,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': 'true',
  }
  if (kind === 'desktop') {
    return h(
      'svg',
      base,
      h('rect', { x: 2, y: 3, width: 20, height: 14, rx: 2 }),
      h('line', { x1: 8, y1: 21, x2: 16, y2: 21 }),
      h('line', { x1: 12, y1: 17, x2: 12, y2: 21 }),
    )
  }
  if (kind === 'home') {
    return h(
      'svg',
      base,
      h('path', { d: 'M3 10.5L12 3l9 7.5' }),
      h('path', { d: 'M5.5 9.5V20a1 1 0 0 0 1 1h11a1 1 0 0 0 1-1V9.5' }),
    )
  }
  if (kind === 'download') {
    return h(
      'svg',
      base,
      h('path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }),
      h('polyline', { points: '7 10 12 15 17 10' }),
      h('line', { x1: 12, y1: 15, x2: 12, y2: 3 }),
    )
  }
  if (kind === 'doc') {
    return h(
      'svg',
      base,
      h('path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' }),
      h('polyline', { points: '14 2 14 8 20 8' }),
    )
  }
  if (kind === 'ws') {
    return h(
      'svg',
      base,
      h('path', {
        d: 'M3 6.5A1.5 1.5 0 0 1 4.5 5h4.2l1.6 2h7.2A1.5 1.5 0 0 1 19 8.5v9A1.5 1.5 0 0 1 17.5 19h-13A1.5 1.5 0 0 1 3 17.5z',
      }),
    )
  }
  if (kind === 'network') {
    return h(
      'svg',
      base,
      h('rect', { x: 3, y: 4, width: 18, height: 10, rx: 2 }),
      h('circle', { cx: 7, cy: 9, r: 1, fill: 'currentColor', stroke: 'none' }),
      h('line', { x1: 12, y1: 14, x2: 12, y2: 19 }),
      h('line', { x1: 4, y1: 19, x2: 20, y2: 19 }),
      h('circle', { cx: 12, cy: 19, r: 1.6, fill: 'currentColor', stroke: 'none' }),
    )
  }
  if (kind === 'removable') {
    return h(
      'svg',
      base,
      h('rect', { x: 6, y: 3, width: 12, height: 18, rx: 2 }),
      h('line', { x1: 10, y1: 7.5, x2: 10, y2: 10.5 }),
      h('line', { x1: 14, y1: 7.5, x2: 14, y2: 10.5 }),
      h('line', { x1: 9, y1: 16, x2: 15, y2: 16 }),
    )
  }
  return h(
    'svg',
    base,
    h('rect', { x: 3, y: 6, width: 18, height: 12, rx: 2 }),
    h('circle', { cx: 7, cy: 12, r: 1, fill: 'currentColor', stroke: 'none' }),
  )
}

/** 5-point star icon used for Finder sidebar favorite toggling (hover swap + subtle indicator). */
export function renderStarSvg(h, filled, size = 12) {
  return h(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 24 24',
      fill: filled ? 'currentColor' : 'none',
      stroke: 'currentColor',
      strokeWidth: 2,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
    },
    h('polygon', {
      points: '12 2.6 14.9 8.5 21.4 9.4 16.7 14 17.8 20.5 12 17.4 6.2 20.5 7.3 14 2.6 9.4 9.1 8.5 12 2.6',
    }),
  )
}

/**
 * Compress long breadcrumb segment lists by folding middle segments into a
 * clickable `...` dropdown while keeping the root segment and trailing segments.
 *
 * Also respects an optional `charBudget` so wide segment labels trigger
 * compression earlier on narrow panes.
 */
export function compressBreadcrumbSegments(segments, options = {}) {
  const list = Array.isArray(segments) ? segments : []
  const maxVisible = Math.max(3, Number(options.maxVisible) || 4)
  const charBudget = Math.max(18, Number(options.charBudget) || 46)

  if (list.length <= 2) {
    return { head: list, collapsed: [], tail: [], isCompressed: false }
  }

  const totalChars = list.reduce((sum, seg) => sum + String((seg && seg.label) || '').length + 2, 0)
  if (list.length <= maxVisible && totalChars <= charBudget) {
    return { head: list, collapsed: [], tail: [], isCompressed: false }
  }

  // Keep root (first) + up to 2 trailing segments when budget allows, else root + last 1.
  const tailCount = list.length >= 4 && totalChars <= charBudget * 1.45 ? 2 : 1
  const head = [list[0]]
  const tail = list.slice(list.length - tailCount)
  const collapsed = list.slice(1, list.length - tailCount)
  if (collapsed.length === 0) {
    return { head: list, collapsed: [], tail: [], isCompressed: false }
  }
  return { head, collapsed, tail, isCompressed: true }
}

/**
 * Format the compact status meta displayed on the right side of the breadcrumb bar.
 *
 * Exact copy contract:
 *   - Separator: double space `"  "`
 *   - Parentheses: ASCII `()`
 *   - Free space: `"XX GB 可用"`
 *   - Compact (narrow pane `< 480px` OR breadcrumb compressed with `...`):
 *       `已选 3/42` or `42 项`, with full details preserved in `tooltip`.
 */
export function formatBreadcrumbStatusMeta({
  totalCount = 0,
  selectedCount = 0,
  selectedBytes = 0,
  freeBytes = null,
  compact = false,
} = {}) {
  const total = Math.max(0, Math.round(Number(totalCount) || 0))
  const selected = Math.max(0, Math.min(total, Math.round(Number(selectedCount) || 0)))
  const selBytes = Math.max(0, Number(selectedBytes) || 0)
  const freeLabel =
    freeBytes !== null && freeBytes !== undefined && Number.isFinite(Number(freeBytes))
      ? `${formatDiskBytes(freeBytes)} 可用`
      : ''

  const countPart =
    selected > 0
      ? selBytes > 0
        ? `已选 ${selected}/${total} 项 (${formatDiskBytes(selBytes)})`
        : `已选 ${selected}/${total} 项`
      : `${total} 项`
  const fullText = freeLabel ? `${countPart}  ${freeLabel}` : countPart

  if (compact) {
    const shortText = selected > 0 ? `已选 ${selected}/${total}` : `${total} 项`
    return { text: shortText, tooltip: fullText, compact: true }
  }
  return { text: fullText, tooltip: fullText, compact: false }
}
