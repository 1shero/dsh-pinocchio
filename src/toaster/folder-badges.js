// Shared folder glyph + watcher/prism badge overlays used by Desktop & File Panel
// (`entry-item.js`) and the File Dock rail (`rail.js`).
import { folderGlyphAttrs, folderGlyphClass, folderGlyphSvg } from '../files/workspace-folders.js'
import { renderPrismSpectrumIcon } from '../prism/icons.js'
import { renderToasterGlyph } from './icons.js'
import { STATUS_DOT_META, folderWatchersForPath } from './state.js'

/**
 * Renders top-left transparent `.fm-folder-prism-badge` (or inline `.is-list`)
 * reusing the cached equilateral Prism + dispersed spectrum icon.
 */
export function renderFolderPrismBadge({
  h,
  lenses,
  iconCache = null,
  theme = 'solid',
  appearance = 'dark',
  list = false,
  dock = false,
  onClick = null,
  onContextMenu = null,
}) {
  const listLenses = Array.isArray(lenses) ? lenses : []
  if (listLenses.length === 0) return null
  const lensIds = listLenses
    .map((l) => (l && l.id ? String(l.id) : ''))
    .filter(Boolean)
    .join(',')
  const iconWidth = list ? 18 : dock ? 20 : 28
  const iconHeight = list ? 14 : dock ? 15 : 21
  return h(
    'button',
    {
      type: 'button',
      className: 'fm-folder-prism-badge' + (list ? ' is-list' : dock ? ' is-dock' : ''),
      'data-fm-folder-prism-badge': '1',
      'data-fm-prism-lenses': lensIds || 'briefing',
      title: '棱镜已开启（左键在棱镜视图中打开 · 右键更多操作）',
      'aria-label': '在棱镜视图中打开',
      // Capture and cancel accidental micro-drags inside draggable parent `.fm-item`.
      draggable: true,
      onPointerDown: (event) => {
        if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
      },
      onMouseDown: (event) => {
        if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
      },
      onDragStart: (event) => {
        if (event) {
          if (typeof event.preventDefault === 'function') event.preventDefault()
          if (typeof event.stopPropagation === 'function') event.stopPropagation()
        }
      },
      onClick: (event) => {
        if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
        if (onClick) onClick(event)
      },
      onDoubleClick: (event) => {
        if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
      },
      onContextMenu: (event) => {
        if (event) {
          if (typeof event.preventDefault === 'function') event.preventDefault()
          if (typeof event.stopPropagation === 'function') event.stopPropagation()
        }
        if (onContextMenu) onContextMenu(event)
      },
    },
    renderPrismSpectrumIcon(h, {
      cache: iconCache,
      lenses: listLenses,
      variant: 'badge',
      theme,
      appearance,
      width: iconWidth,
      height: iconHeight,
    }),
  )
}

/**
 * Renders `.fm-folder-toaster-badges` pills for a watched folder.
 *
 * @param {object} options
 * @param {Function} options.h
 * @param {Array} options.watchers
 * @param {object} [options.summaryMap]
 * @param {boolean} [options.list]
 * @param {number} [options.maxShown]
 * @param {Function} [options.onClick]
 * @returns {object|null}
 */
export function renderFolderWatcherBadges({ h, watchers, summaryMap, list = false, maxShown = 2, onClick = null }) {
  const listWatchers = Array.isArray(watchers) ? watchers : []
  if (listWatchers.length === 0) return null
  const summaries = summaryMap && typeof summaryMap === 'object' ? summaryMap : {}
  const shown = listWatchers.slice(0, maxShown)
  const extra = listWatchers.length - shown.length
  return h(
    'span',
    {
      className: 'fm-folder-toaster-badges' + (list ? ' is-list' : ''),
      'data-fm-folder-watchers': String(listWatchers.length),
      draggable: true,
      onPointerDown: (event) => event && typeof event.stopPropagation === 'function' && event.stopPropagation(),
      onMouseDown: (event) => event && typeof event.stopPropagation === 'function' && event.stopPropagation(),
      onDragStart: (event) => {
        if (!event) return
        if (typeof event.preventDefault === 'function') event.preventDefault()
        if (typeof event.stopPropagation === 'function') event.stopPropagation()
      },
      onDoubleClick: (event) => event && typeof event.stopPropagation === 'function' && event.stopPropagation(),
      onClick: (event) => {
        if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
        if (onClick) onClick(event)
      },
      onContextMenu: (event) => {
        if (event) {
          if (typeof event.preventDefault === 'function') event.preventDefault()
          if (typeof event.stopPropagation === 'function') event.stopPropagation()
        }
        if (onClick) onClick(event)
      },
    },
    shown.map((w) => {
      const sum = summaries[w.toasterId || w.id] || {}
      const tripped = Boolean(w.watch && w.watch.tripped)
      const paused = Boolean(w.watch && !w.watch.enabled && !tripped)
      const busy = (Number(sum.remaining) || 0) > 0
      const unread = Number(sum.unreadTotal != null ? sum.unreadTotal : sum.unreadOutputs) || 0
      return h(
        'span',
        {
          key: w.id,
          className:
            'fm-folder-toaster-pill' +
            (tripped ? ' is-tripped' : '') +
            (paused ? ' is-paused' : '') +
            (busy ? ' is-busy' : ''),
          style: { borderColor: tripped ? STATUS_DOT_META.tripped.color : w.color || '#f59e0b' },
          title:
            `${w.name}` +
            (tripped
              ? '（熔断暂停，点击查看/恢复）'
              : paused
                ? '（已暂停监听）'
                : busy
                  ? `（正在处理 ${sum.remaining} 项）`
                  : unread > 0
                    ? `（${unread} 条未读）`
                    : '（自动监听中，点击管理）'),
        },
        h('span', { className: 'fm-folder-toaster-ico' }, renderToasterGlyph(h, w.icon, { size: 11 })),
        unread > 0 ? h('span', { className: 'fm-folder-toaster-num' }, String(unread)) : null,
      )
    }),
    extra > 0
      ? h(
          'span',
          {
            className: 'fm-folder-toaster-pill fm-folder-toaster-more',
            title: `共绑定 ${listWatchers.length} 台监听实例`,
          },
          '+' + extra,
        )
      : null,
  )
}

/**
 * Renders unified `.fm-glyph` container with blue/yellow folder SVG and
 * bottom-right `.fm-folder-toaster-badges` pills for Desktop, File Panel, and Dock.
 *
 * @param {object} options
 * @param {Function} options.h
 * @param {object} options.entry
 * @param {object|null} [options.workspaceRoot]
 * @param {object|null} [options.workspaceFolders]
 * @param {Array|null} [options.watchers]
 * @param {Array|null} [options.toasters]
 * @param {object|null} [options.summaryMap]
 * @param {boolean} [options.toasterEnabled]
 * @param {boolean} [options.compact]
 * @param {boolean} [options.showBadges]
 * @param {boolean} [options.listBadges]
 * @param {Function|null} [options.onWatchClick]
 * @returns {object}
 */
export function renderWatchedFolderGlyph({
  h,
  entry,
  workspaceRoot = null,
  workspaceFolders = null,
  watchers = null,
  toasters = null,
  summaryMap = null,
  toasterEnabled = true,
  compact = false,
  showBadges = true,
  listBadges = false,
  onWatchClick = null,
  prismLenses = null,
  prismIconCache = null,
  prismTheme = 'solid',
  prismAppearance = 'dark',
  prismBadgeDock = false,
  showPrismBadge = false,
  onPrismClick = null,
  onPrismContextMenu = null,
}) {
  const resolvedRoot =
    workspaceRoot ||
    (entry && entry.dir && workspaceFolders && typeof workspaceFolders.rootForEntry === 'function'
      ? workspaceFolders.rootForEntry(entry)
      : null)
  const resolvedWatchers = Array.isArray(watchers)
    ? watchers
    : entry && entry.dir && toasterEnabled && Array.isArray(toasters)
      ? folderWatchersForPath(toasters, entry.path)
      : []
  const resolvedPrismLenses = Array.isArray(prismLenses) ? prismLenses : []
  const hasPrismOverlay = Boolean(showPrismBadge && resolvedPrismLenses.length > 0)
  const glyphOptions = {
    workspace: Boolean(resolvedRoot),
    pathKey: resolvedRoot ? resolvedRoot.key : '',
    compact: Boolean(compact),
  }
  const marker = folderGlyphClass(glyphOptions)
  return h(
    'span',
    {
      className:
        'fm-glyph' +
        (marker ? ' ' + marker : '') +
        (resolvedWatchers.length > 0 || hasPrismOverlay ? ' fm-glyph-watched' : ''),
      ...folderGlyphAttrs(glyphOptions),
      ...(resolvedRoot ? { title: '工作区根目录' } : {}),
    },
    folderGlyphSvg(h, glyphOptions),
    hasPrismOverlay
      ? renderFolderPrismBadge({
          h,
          lenses: resolvedPrismLenses,
          iconCache: prismIconCache,
          theme: prismTheme,
          appearance: prismAppearance,
          list: false,
          dock: Boolean(prismBadgeDock),
          onClick: onPrismClick,
          onContextMenu: onPrismContextMenu,
        })
      : null,
    showBadges && resolvedWatchers.length > 0
      ? renderFolderWatcherBadges({
          h,
          watchers: resolvedWatchers,
          summaryMap,
          list: listBadges,
          onClick: onWatchClick,
        })
      : null,
  )
}
