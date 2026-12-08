/**
 * Unified single-tree preflight confirmation modal for M9.8 Prism (`src/prism/preflight-modal.js`).
 *
 * Consolidates anchor confirmation, recursive overflow folder exclusions, and
 * real-time token budget culling into one interactive checkbox tree with
 * click / Ctrl / Shift / marquee multi-select, batch checkbox toggling,
 * anti-copy selection guards, oversize-only default directory expansion,
 * red oversize byte readout, and two-tier directory file-count coloring.
 *
 * Zero module-level mutable state.
 */
import { formatBytes } from '../core/format.js'
import { folderGlyphAttrs, folderGlyphClass, folderGlyphSvg } from '../files/workspace-folders.js'
import { computeClientTreeSelection } from './state.js'

function joinAbsPath(rootPath, relPath) {
  const root = String(rootPath || '').replace(/[\\/]+$/, '')
  const rel = String(relPath || '').replace(/^[\\/]+/, '')
  if (!root) return rel
  if (!rel) return root
  const sep = root.includes('\\') && !root.includes('/') ? '\\' : '/'
  return root + sep + rel.split(/[\\/]+/).join(sep)
}

function normRelPath(relPath) {
  return String(relPath || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/^\/+|\/+$/g, '')
}

function normRelKey(relPath) {
  return normRelPath(relPath).toLowerCase()
}

const BADGE_LABELS = Object.freeze({
  anchor: { cls: 'anchor', text: '⚓ 锚点全文' },
  recent: { cls: 'recent', text: '🕒 近期全文' },
  noise: { cls: 'noise', text: '🔇 自动跳过' },
  rich: { cls: 'binary', text: '📄 富文档 (只读)' },
  image: { cls: 'image', text: '🖼 图片 (只读)' },
  denied: { cls: 'denied', text: '🚫 不支持读取（仅元数据）' },
})

function isCoveredByExclusion(relPath, excludedList) {
  const key = normRelKey(relPath)
  if (!key) return false
  for (const item of excludedList || []) {
    const ex = normRelKey(item)
    if (!ex) continue
    if (key === ex || key.startsWith(ex + '/')) return true
  }
  return false
}

export function classifyDirFileCountTone(fileCount) {
  const count = Math.max(0, Number(fileCount) || 0)
  if (count >= 200) return 'is-danger'
  if (count >= 50) return 'is-warn'
  return ''
}

export function collectOversizeSelectedDirs(tree, selectedRelSet) {
  const expandedMap = Object.create(null)
  if (!tree || typeof tree !== 'object' || !selectedRelSet || selectedRelSet.size === 0) {
    return expandedMap
  }
  function walk(node) {
    if (!node || typeof node !== 'object') return false
    if (node.type === 'dir') {
      let hasOversize = false
      for (const child of node.children || []) {
        if (walk(child)) hasOversize = true
      }
      if (hasOversize && node.relPath) {
        expandedMap[normRelKey(node.relPath)] = true
      }
      return hasOversize
    }
    return Boolean(selectedRelSet.has(node.relPath) && node.warnOversize)
  }
  walk(tree)
  return expandedMap
}

function isToggleableFileNode(node) {
  return Boolean(node && node.type !== 'dir' && node.tier !== 4 && node.readable && !node.isNoise)
}

function findDirNodeByKey(tree, dirKey) {
  if (!tree || typeof tree !== 'object' || !dirKey) return null
  if (tree.type === 'dir' && normRelKey(tree.relPath) === dirKey) return tree
  for (const child of tree.children || []) {
    if (child && child.type === 'dir') {
      const hit = findDirNodeByKey(child, dirKey)
      if (hit) return hit
    }
  }
  return null
}

function splitExcludedAncestorForTarget(tree, excludedMap, ancestorKey, targetKey) {
  const ancNode = findDirNodeByKey(tree, ancestorKey)
  excludedMap.delete(ancestorKey)
  if (!ancNode || Number(ancNode.omittedFileCount) > 0) return
  for (const child of ancNode.children || []) {
    if (!child || !child.relPath) continue
    if (child.type !== 'dir' && !isToggleableFileNode(child)) continue
    const childKey = normRelKey(child.relPath)
    if (!childKey || childKey === targetKey) continue
    if (targetKey.startsWith(childKey + '/')) {
      if (child.type === 'dir') {
        splitExcludedAncestorForTarget(child, excludedMap, childKey, targetKey)
      }
      continue
    }
    if (!excludedMap.has(childKey)) {
      excludedMap.set(childKey, normRelPath(child.relPath))
    }
  }
}

export function applyBatchTreeExclusion(tree, prevExcludedPaths, targetRelPaths, shouldExclude) {
  const map = new Map()
  for (const raw of prevExcludedPaths || []) {
    const clean = normRelPath(raw)
    const key = clean.toLowerCase()
    if (key && !map.has(key)) map.set(key, clean)
  }

  const targets = []
  const seenTarget = new Set()
  for (const raw of targetRelPaths || []) {
    const clean = normRelPath(raw)
    const key = clean.toLowerCase()
    if (!key || seenTarget.has(key)) continue
    seenTarget.add(key)
    targets.push({ key, clean })
  }
  if (targets.length === 0) return Array.from(map.values())

  if (shouldExclude) {
    for (const t of targets) {
      map.set(t.key, t.clean)
    }
    const allKeys = Array.from(map.keys())
    for (const k of allKeys) {
      const parts = k.split('/')
      let prefix = ''
      let hasAnc = false
      for (let i = 0; i < parts.length - 1; i += 1) {
        prefix = prefix ? `${prefix}/${parts[i]}` : parts[i]
        if (map.has(prefix)) {
          hasAnc = true
          break
        }
      }
      if (hasAnc) map.delete(k)
    }
    return Array.from(map.values())
  }

  for (const t of targets) {
    map.delete(t.key)
    for (const existingKey of Array.from(map.keys())) {
      if (existingKey.startsWith(t.key + '/')) {
        map.delete(existingKey)
      }
    }
    const parts = t.key.split('/')
    let prefix = ''
    for (let i = 0; i < parts.length - 1; i += 1) {
      prefix = prefix ? `${prefix}/${parts[i]}` : parts[i]
      if (map.has(prefix)) {
        splitExcludedAncestorForTarget(tree, map, prefix, t.key)
      }
    }
  }
  return Array.from(map.values())
}

export function createPrismPreflightModal(deps = {}) {
  const h = deps.h
  const React = deps.React
  const getState = deps.getState
  const prismClient = deps.prismClient
  const icons = deps.icons || null
  const glyphFor = typeof deps.glyphFor === 'function' ? deps.glyphFor : null
  const workspaceFolders = deps.workspaceFolders || null

  function PrismPreflightModal() {
    const modal = getState().prismPreflight
    const prismSlice = getState().prism || {}
    const [excludedPaths, setExcludedPaths] = React.useState([])
    const [includeGit, setIncludeGit] = React.useState(true)
    const [recentSampleCount, setRecentSampleCount] = React.useState(5)
    const [presetId, setPresetId] = React.useState('auto')
    const [onlyReadItems, setOnlyReadItems] = React.useState(false)
    const [expandedDirs, setExpandedDirs] = React.useState({})
    const [selectedRows, setSelectedRows] = React.useState([])
    const [selectionAnchor, setSelectionAnchor] = React.useState('')
    const lastSeedRef = React.useRef('')
    const treeBoxRef = React.useRef(null)
    const suppressClickRef = React.useRef(false)
    const marqueeCleanupRef = React.useRef(null)

    const data = modal && modal.data ? modal.data : null
    const presets =
      (data && Array.isArray(data.presets) && data.presets) ||
      (Array.isArray(prismSlice.presets) ? prismSlice.presets : [])
    const seedKey = modal && modal.open ? `${modal.path}|${data ? data.pathKey || '' : 'loading'}` : ''

    React.useEffect(() => {
      if (!modal || !modal.open || !data) return
      if (lastSeedRef.current === seedKey) return
      lastSeedRef.current = seedKey
      const cfg = data.config || {}
      setExcludedPaths(Array.isArray(cfg.excludedPaths) ? cfg.excludedPaths.slice() : [])
      setIncludeGit(typeof cfg.includeGit === 'boolean' ? cfg.includeGit : true)
      setRecentSampleCount(cfg.recentSampleCount !== undefined ? Number(cfg.recentSampleCount) : 5)
      const initialPreset =
        Array.isArray(cfg.customColumns) && cfg.customColumns.length >= 2 ? 'custom-inline' : cfg.presetId || 'auto'
      setPresetId(initialPreset)
      setExpandedDirs({})
      setSelectedRows([])
      setSelectionAnchor('')
    }, [seedKey])

    React.useEffect(() => {
      return () => {
        if (typeof marqueeCleanupRef.current === 'function') {
          marqueeCleanupRef.current()
          marqueeCleanupRef.current = null
        }
      }
    }, [])

    if (!modal || !modal.open) return null

    const tree = data && data.tree ? data.tree : null
    const git = data && data.git ? data.git : { present: false }
    const selection = tree
      ? computeClientTreeSelection(
          tree,
          {
            excludedPaths,
            includeGit,
            recentSampleCount,
          },
          git,
        )
      : null

    const selectedRelSet = new Set(selection ? selection.selectedRelPaths : [])
    const oversizeDirMap = tree ? collectOversizeSelectedDirs(tree, selectedRelSet) : {}
    const selectedRowSet = new Set(selectedRows)

    const isDirExpanded = (node) => {
      if (!node || !node.relPath) return true
      if (Object.prototype.hasOwnProperty.call(expandedDirs, node.relPath)) {
        return Boolean(expandedDirs[node.relPath])
      }
      return Boolean(oversizeDirMap[normRelKey(node.relPath)])
    }

    const visibleRows = []
    const visibleRowByKey = new Map()
    if (tree) {
      const collectVisible = (node) => {
        if (!node || typeof node !== 'object') return false
        if (node.type === 'dir') {
          if (!node.relPath) {
            for (const child of node.children || []) collectVisible(child)
            return true
          }
          const dirKey = normRelKey(node.relPath)
          const row = { relPath: node.relPath, normKey: dirKey, type: 'dir', toggleable: true }
          const insertIdx = visibleRows.length
          visibleRows.push(row)
          visibleRowByKey.set(dirKey, row)

          const expanded = isDirExpanded(node)
          let hasShownChild = false
          if (expanded) {
            for (const child of node.children || []) {
              if (collectVisible(child)) hasShownChild = true
            }
          } else if (onlyReadItems) {
            const hasReadDesc = (cur) =>
              (cur.children || []).some((ch) => (ch.type === 'dir' ? hasReadDesc(ch) : selectedRelSet.has(ch.relPath)))
            hasShownChild = hasReadDesc(node)
          }
          if (onlyReadItems && !hasShownChild) {
            visibleRows.splice(insertIdx, 1)
            visibleRowByKey.delete(dirKey)
            return false
          }
          return true
        }
        if (onlyReadItems && !selectedRelSet.has(node.relPath)) return false
        const fileKey = normRelKey(node.relPath)
        const row = {
          relPath: node.relPath,
          normKey: fileKey,
          type: 'file',
          toggleable: isToggleableFileNode(node),
        }
        visibleRows.push(row)
        visibleRowByKey.set(fileKey, row)
        return true
      }
      collectVisible(tree)
    }

    const handleRowClick = (event, rowMeta) => {
      if (suppressClickRef.current) {
        suppressClickRef.current = false
        return
      }
      if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
      const key = rowMeta.normKey
      if (!key) return
      const isShift = Boolean(event && event.shiftKey)
      const isCtrl = Boolean(event && (event.ctrlKey || event.metaKey))

      if (isShift) {
        const anchorIdx = visibleRows.findIndex((r) => r.normKey === selectionAnchor)
        const targetIdx = visibleRows.findIndex((r) => r.normKey === key)
        if (anchorIdx >= 0 && targetIdx >= 0) {
          const low = Math.min(anchorIdx, targetIdx)
          const high = Math.max(anchorIdx, targetIdx)
          const rangeKeys = visibleRows.slice(low, high + 1).map((r) => r.normKey)
          if (isCtrl) {
            setSelectedRows((prev) => Array.from(new Set((prev || []).concat(rangeKeys))))
          } else {
            setSelectedRows(rangeKeys)
          }
          return
        }
      }
      if (isCtrl) {
        setSelectedRows((prev) => {
          const list = Array.isArray(prev) ? prev : []
          if (list.includes(key)) return list.filter((k) => k !== key)
          return list.concat([key])
        })
        setSelectionAnchor(key)
        return
      }
      setSelectedRows([key])
      setSelectionAnchor(key)
    }

    const toggleCheckboxForNode = (node) => {
      if (!node || !node.relPath) return
      const key = normRelKey(node.relPath)
      const currentlyExcluded = isCoveredByExclusion(node.relPath, excludedPaths)
      const nextShouldExclude = !currentlyExcluded
      const useBatch = selectedRowSet.has(key) && selectedRows.length > 1
      if (useBatch) {
        const batchRelPaths = []
        for (const k of selectedRows) {
          const r = visibleRowByKey.get(k)
          if (r && r.toggleable) batchRelPaths.push(r.relPath)
        }
        if (batchRelPaths.length === 0) batchRelPaths.push(node.relPath)
        setExcludedPaths((prev) => applyBatchTreeExclusion(tree, prev, batchRelPaths, nextShouldExclude))
      } else {
        setExcludedPaths((prev) => applyBatchTreeExclusion(tree, prev, [node.relPath], nextShouldExclude))
        setSelectedRows([key])
        setSelectionAnchor(key)
      }
    }

    const handleTreeBoxPointerDown = (event) => {
      if (!event || event.button !== 0) return
      if (
        event.target &&
        typeof event.target.closest === 'function' &&
        event.target.closest('button, input, select, a, label')
      ) {
        return
      }
      const boxEl = treeBoxRef.current || event.currentTarget
      if (!boxEl || typeof boxEl.getBoundingClientRect !== 'function' || typeof document === 'undefined') return

      const additive = Boolean(event.ctrlKey || event.metaKey)
      const baseSelection = additive ? selectedRows.slice() : []
      const origin = { x: event.clientX, y: event.clientY }
      const startBounds = boxEl.getBoundingClientRect()
      const originContent = {
        x: origin.x - startBounds.left + (boxEl.scrollLeft || 0),
        y: origin.y - startBounds.top + (boxEl.scrollTop || 0),
      }
      let last = { x: origin.x, y: origin.y }
      let active = false
      let marqueeBox = null
      let frame = 0
      let lastHitKey = ''
      const prevBodySelect = document.body ? document.body.style.userSelect : ''

      const applyMarqueeSelection = () => {
        const bounds = boxEl.getBoundingClientRect()
        const currentContent = {
          x: last.x - bounds.left + (boxEl.scrollLeft || 0),
          y: last.y - bounds.top + (boxEl.scrollTop || 0),
        }
        const rectContent = {
          left: Math.min(originContent.x, currentContent.x),
          right: Math.max(originContent.x, currentContent.x),
          top: Math.min(originContent.y, currentContent.y),
          bottom: Math.max(originContent.y, currentContent.y),
        }
        const hit = []
        const nodes = boxEl.querySelectorAll('[data-prism-tree-path]')
        for (const item of nodes) {
          const r = item.getBoundingClientRect()
          const itemTop = r.top - bounds.top + (boxEl.scrollTop || 0)
          const itemBottom = r.bottom - bounds.top + (boxEl.scrollTop || 0)
          const itemLeft = r.left - bounds.left + (boxEl.scrollLeft || 0)
          const itemRight = r.right - bounds.left + (boxEl.scrollLeft || 0)
          if (itemRight < rectContent.left || itemLeft > rectContent.right) continue
          if (itemBottom < rectContent.top || itemTop > rectContent.bottom) continue
          const k = item.getAttribute('data-prism-tree-path') || ''
          if (k) hit.push(k)
        }
        const nextList = additive ? Array.from(new Set(baseSelection.concat(hit))) : hit
        const hitKey = nextList.join('|')
        if (hitKey === lastHitKey) return
        lastHitKey = hitKey
        setSelectedRows(nextList)
        if (hit.length > 0) setSelectionAnchor(hit[0])
      }

      const tick = () => {
        if (!active) return
        const bounds = boxEl.getBoundingClientRect()
        const originViewX = originContent.x - (boxEl.scrollLeft || 0) + bounds.left
        const originViewY = originContent.y - (boxEl.scrollTop || 0) + bounds.top
        const left = Math.max(Math.min(originViewX, last.x), bounds.left)
        const top = Math.max(Math.min(originViewY, last.y), bounds.top)
        const right = Math.min(Math.max(originViewX, last.x), bounds.right)
        const bottom = Math.min(Math.max(originViewY, last.y), bounds.bottom)
        if (marqueeBox) {
          marqueeBox.style.left = `${left}px`
          marqueeBox.style.top = `${top}px`
          marqueeBox.style.width = `${Math.max(0, right - left)}px`
          marqueeBox.style.height = `${Math.max(0, bottom - top)}px`
          marqueeBox.style.display = right > left && bottom > top ? 'block' : 'none'
        }
        const edge = 26
        if (last.y < bounds.top + edge) {
          boxEl.scrollTop = Math.max(0, (boxEl.scrollTop || 0) - 12)
        } else if (last.y > bounds.bottom - edge) {
          const maxScroll = Math.max(0, (boxEl.scrollHeight || 0) - (boxEl.clientHeight || 0))
          boxEl.scrollTop = Math.min(maxScroll, (boxEl.scrollTop || 0) + 12)
        }
        applyMarqueeSelection()
        frame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(tick) : 0
      }

      const cleanup = () => {
        active = false
        if (frame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
        if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
          window.removeEventListener('pointermove', onMove)
          window.removeEventListener('pointerup', onUp)
        }
        if (marqueeBox && marqueeBox.parentNode) marqueeBox.parentNode.removeChild(marqueeBox)
        marqueeBox = null
        if (document.body) document.body.style.userSelect = prevBodySelect
        if (marqueeCleanupRef.current === cleanup) marqueeCleanupRef.current = null
      }

      const onMove = (moveEvent) => {
        last = { x: moveEvent.clientX, y: moveEvent.clientY }
        if (!active && (Math.abs(last.x - origin.x) > 4 || Math.abs(last.y - origin.y) > 4)) {
          active = true
          suppressClickRef.current = true
          if (document.body) {
            document.body.style.userSelect = 'none'
            marqueeBox = document.createElement('div')
            marqueeBox.className = 'fm-marquee'
            marqueeBox.style.cssText =
              'position:fixed;border:1px solid var(--dsw-alias-brand-primary,#58a6ff);background:rgba(64,128,255,.14);border-radius:4px;pointer-events:none;z-index:9800'
            document.body.appendChild(marqueeBox)
          }
          frame = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(tick) : 0
        }
        if (active && typeof moveEvent.preventDefault === 'function') moveEvent.preventDefault()
      }

      const onUp = () => {
        if (active) {
          applyMarqueeSelection()
          suppressClickRef.current = true
        }
        cleanup()
      }

      marqueeCleanupRef.current = cleanup
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('pointermove', onMove)
        window.addEventListener('pointerup', onUp, { once: true })
      }
    }

    const handleTreeBoxKeyDown = (event) => {
      if (!event) return
      const key = String(event.key || '')
      if ((event.ctrlKey || event.metaKey) && key.toLowerCase() === 'a') {
        if (typeof event.preventDefault === 'function') event.preventDefault()
        if (typeof event.stopPropagation === 'function') event.stopPropagation()
        const allKeys = visibleRows.map((r) => r.normKey)
        setSelectedRows(allKeys)
        if (allKeys.length > 0 && !selectionAnchor) setSelectionAnchor(allKeys[0])
        return
      }
      if (key === ' ' && selectedRows.length > 0) {
        if (typeof event.preventDefault === 'function') event.preventDefault()
        if (typeof event.stopPropagation === 'function') event.stopPropagation()
        const toggleables = []
        for (const k of selectedRows) {
          const r = visibleRowByKey.get(k)
          if (r && r.toggleable) toggleables.push(r.relPath)
        }
        if (toggleables.length === 0) return
        const allExcluded = toggleables.every((p) => isCoveredByExclusion(p, excludedPaths))
        setExcludedPaths((prev) => applyBatchTreeExclusion(tree, prev, toggleables, !allExcluded))
      }
    }

    const renderNode = (node, depth = 0) => {
      if (!node) return null
      if (node.type === 'dir') {
        const excluded = isCoveredByExclusion(node.relPath, excludedPaths)
        const expanded = isDirExpanded(node)
        const childNodes = (node.children || [])
          .map((child) => renderNode(child, node.relPath ? depth + 1 : depth))
          .filter(Boolean)
        if (onlyReadItems && node.relPath && !visibleRowByKey.has(normRelKey(node.relPath))) return null

        return h(
          'div',
          { key: `dir:${node.relPath || 'root'}` },
          node.relPath
            ? (() => {
                const absDirPath = node.absPath || joinAbsPath(modal.path, node.relPath)
                const wsRoot =
                  workspaceFolders && typeof workspaceFolders.rootForPath === 'function'
                    ? workspaceFolders.rootForPath(absDirPath)
                    : null
                const folderOptions = { workspace: Boolean(wsRoot), pathKey: (wsRoot && wsRoot.key) || '' }
                const dirKey = normRelKey(node.relPath)
                const isRowSelected = selectedRowSet.has(dirKey)
                const fileCount = Number(node.fileCount) || 0
                const countTone = classifyDirFileCountTone(fileCount)
                return h(
                  'div',
                  {
                    className: 'tree-row' + (excluded ? ' is-excluded' : '') + (isRowSelected ? ' is-selected' : ''),
                    'data-prism-tree-path': dirKey,
                    style: { paddingLeft: `${depth * 14 + 6}px` },
                    onClick: (event) =>
                      handleRowClick(event, { relPath: node.relPath, normKey: dirKey, type: 'dir', toggleable: true }),
                  },
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'tree-expand',
                      onClick: (event) => {
                        if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                        setExpandedDirs((prev) => Object.assign({}, prev, { [node.relPath]: !expanded }))
                      },
                    },
                    expanded ? '▾' : '▸',
                  ),
                  h('input', {
                    type: 'checkbox',
                    checked: !excluded,
                    onClick: (event) => {
                      if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                    },
                    onChange: () => toggleCheckboxForNode(node),
                  }),
                  h(
                    'span',
                    Object.assign(
                      {
                        className: 'prism-tree-glyph fm-glyph ' + folderGlyphClass(folderOptions),
                      },
                      folderGlyphAttrs(folderOptions),
                    ),
                    folderGlyphSvg(h),
                  ),
                  h('span', { className: 'tree-name' }, node.name),
                  h(
                    'span',
                    { className: 'tree-stat' },
                    h(
                      'span',
                      {
                        className: 'tree-file-count' + (countTone ? ` ${countTone}` : ''),
                        'data-prism-count-tone': countTone || 'normal',
                      },
                      `${fileCount} 文件`,
                    ),
                    ` · ${formatBytes(node.totalBytes || 0)}`,
                  ),
                )
              })()
            : null,
          expanded ? childNodes : null,
          expanded && !onlyReadItems && Number(node.omittedFileCount) > 0
            ? h(
                'div',
                {
                  className: 'tree-row tree-omitted-note' + (excluded ? ' is-excluded' : ''),
                  style: { paddingLeft: `${(node.relPath ? depth + 1 : depth) * 14 + 22}px` },
                },
                `⋯ 其余 ${Number(node.omittedFileCount).toLocaleString('en-US')} 个文件（共 ${formatBytes(node.omittedFileBytes || 0)}，已计入目录统计与排除计算）`,
              )
            : null,
        )
      }

      const isSelectedForRead = selectedRelSet.has(node.relPath)
      if (onlyReadItems && !isSelectedForRead) return null

      const isDeniedOrUnreadable = !isToggleableFileNode(node)
      const excluded = isCoveredByExclusion(node.relPath, excludedPaths)
      const badge = BADGE_LABELS[node.roleBadge] || null
      const absFilePath = node.absPath || joinAbsPath(modal.path, node.relPath)
      const fileEntry = {
        path: absFilePath,
        name: node.name,
        dir: false,
        size: Number(node.sizeBytes) || 0,
        mtime: Number(node.mtimeMs) || 0,
      }
      const fileKey = normRelKey(node.relPath)
      const isRowSelected = selectedRowSet.has(fileKey)
      const isOversizeFile = Boolean(node.warnOversize || (!node.readable && node.tier !== 4 && !node.isNoise))

      return h(
        'div',
        {
          key: `file:${node.relPath}`,
          className:
            'tree-row' +
            (excluded || isDeniedOrUnreadable ? ' is-excluded' : '') +
            (isRowSelected ? ' is-selected' : ''),
          'data-prism-tree-path': fileKey,
          style: { paddingLeft: `${depth * 14 + 22}px` },
          onClick: (event) =>
            handleRowClick(event, {
              relPath: node.relPath,
              normKey: fileKey,
              type: 'file',
              toggleable: !isDeniedOrUnreadable,
            }),
        },
        h('input', {
          type: 'checkbox',
          checked: isDeniedOrUnreadable ? false : !excluded,
          disabled: isDeniedOrUnreadable,
          title: isDeniedOrUnreadable ? node.skipReason || '不可读取' : '勾选纳入分析作用域',
          onClick: (event) => {
            if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
          },
          onChange: () => {
            if (!isDeniedOrUnreadable) toggleCheckboxForNode(node)
          },
        }),
        h(
          'span',
          {
            className: 'prism-tree-glyph fm-glyph',
            ref: (el) => {
              if (!el || !icons || typeof icons.attachIcon !== 'function') return
              if (
                el.dataset &&
                el.dataset.prismIconPath === absFilePath &&
                el.querySelector &&
                el.querySelector('img')
              ) {
                return
              }
              if (el.dataset) el.dataset.prismIconPath = absFilePath
              icons.attachIcon(el, fileEntry)
            },
          },
          glyphFor ? glyphFor(fileEntry) : '📄',
        ),
        h('span', { className: 'tree-name', title: node.relPath }, node.name),
        badge ? h('span', { className: `tree-badge ${badge.cls}` }, badge.text) : null,
        isDeniedOrUnreadable &&
          node.skipReason &&
          (!badge || (!badge.text.includes(node.skipReason) && node.roleBadge !== 'denied'))
          ? h('span', { className: 'tree-stat' }, node.skipReason)
          : null,
        h(
          'span',
          {
            className: 'tree-stat' + (isOversizeFile ? ' is-oversize' : ''),
            'data-prism-oversize': isOversizeFile ? '1' : undefined,
          },
          formatBytes(node.sizeBytes || 0),
        ),
      )
    }

    const estTokens = selection ? selection.estimatedTokens : 0
    const overBudget = selection ? selection.overBudget : false
    const selectedCount = selection ? selection.selectedRelPaths.length : 0

    return h(
      'div',
      {
        className: 'prism-modal-backdrop open',
        onClick: (event) => {
          if (event && event.target === event.currentTarget && prismClient) prismClient.closePreflight()
        },
      },
      h(
        'div',
        { className: 'prism-modal-card', role: 'dialog', 'aria-label': '棱镜扫描与阅读范围预检' },
        h(
          'div',
          { className: 'prism-modal-head' },
          h(
            'div',
            { className: 'prism-modal-title' },
            '△ 棱镜扫描与阅读范围预检',
            h('span', { className: 'prism-modal-sub' }, modal.path || ''),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'fm-icon-btn',
              onClick: () => prismClient && prismClient.closePreflight(),
            },
            '✕',
          ),
        ),
        h(
          'div',
          { className: 'prism-modal-body' },
          modal.reason ? h('div', { className: 'tree-banner' }, modal.reason) : null,
          modal.loading ? h('div', { className: 'fm-note' }, '正在执行有界目录扫描与白名单分类…') : null,
          modal.error ? h('div', { className: 'tree-banner' }, modal.error) : null,
          tree
            ? [
                h(
                  'div',
                  { key: 'controls', className: 'tree-controls' },
                  git && git.present
                    ? h(
                        'label',
                        { className: 'prism-check-label' },
                        h('input', {
                          type: 'checkbox',
                          checked: includeGit,
                          onChange: (e) => setIncludeGit(Boolean(e && e.target && e.target.checked)),
                        }),
                        '纳入最近 3 次 Git 提交',
                      )
                    : h('span', { className: 'tree-stat' }, '未检测到 .git 仓库'),
                  h(
                    'label',
                    { className: 'prism-check-label' },
                    h('input', {
                      type: 'checkbox',
                      checked: onlyReadItems,
                      onChange: (e) => setOnlyReadItems(Boolean(e && e.target && e.target.checked)),
                    }),
                    '仅看全文读取项',
                  ),
                  h(
                    'label',
                    { className: 'prism-check-label' },
                    '最近修改抽样 N =',
                    h('input', {
                      type: 'number',
                      min: 0,
                      max: 30,
                      className: 'form-input prism-num-input',
                      value: String(recentSampleCount),
                      onChange: (e) => setRecentSampleCount(Math.max(0, Math.min(30, Number(e.target.value) || 0))),
                    }),
                  ),
                  h(
                    'label',
                    { className: 'prism-check-label' },
                    '语义标签：',
                    h(
                      'select',
                      {
                        className: 'form-select',
                        'data-prism-preflight-preset': '1',
                        value: presetId,
                        onChange: (e) => setPresetId((e && e.target && e.target.value) || 'auto'),
                      },
                      h('option', { value: 'auto' }, '自动判定场景'),
                      presetId === 'custom-inline'
                        ? h('option', { value: 'custom-inline' }, '当前目录自定义栏目')
                        : null,
                      presets.map((p) =>
                        h('option', { key: p.id, value: p.id }, `${p.name}${p.isBuiltin ? '（内置）' : ''}`),
                      ),
                    ),
                  ),
                ),
                h(
                  'div',
                  {
                    key: 'tree',
                    ref: treeBoxRef,
                    tabIndex: 0,
                    className: 'tree-box',
                    onPointerDown: handleTreeBoxPointerDown,
                    onKeyDown: handleTreeBoxKeyDown,
                    onClick: (event) => {
                      if (suppressClickRef.current) {
                        suppressClickRef.current = false
                        return
                      }
                      if (event && event.target === event.currentTarget) {
                        setSelectedRows([])
                        setSelectionAnchor('')
                      }
                    },
                  },
                  renderNode(tree, 0),
                ),
              ]
            : null,
        ),
        h(
          'div',
          { className: 'prism-modal-foot' },
          h(
            'div',
            { className: 'budget-meter' },
            h(
              'span',
              { className: overBudget ? 'budget-over' : 'budget-ok' },
              `预估输入预算：约 ${estTokens.toLocaleString('en-US')} Tokens（将读取 ${selectedCount} 个文件）`,
            ),
            overBudget
              ? h('span', { className: 'tree-stat' }, '已超过默认 32,000 Tokens 阈值，建议取消部分目录')
              : null,
          ),
          h(
            'div',
            { className: 'prism-actions' },
            h(
              'button',
              {
                type: 'button',
                className: 'prism-action-btn',
                onClick: () =>
                  prismClient &&
                  prismClient.saveLocalOnlyFromPreflight(modal.winId, {
                    path: modal.path,
                    excludedPaths,
                    includeGit,
                    recentSampleCount,
                    presetId,
                  }),
              },
              '暂不开 LLM · 仅本地视图',
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'prism-action-btn primary',
                disabled: Boolean(modal.loading || modal.error || !tree),
                onClick: async () => {
                  if (!prismClient) return
                  const wins = Array.isArray(getState().windows) ? getState().windows : []
                  const activeWin = modal.winId ? wins.find((w) => w && w.id === modal.winId) : null
                  if (
                    activeWin &&
                    activeWin.prismLens === 'gazette' &&
                    typeof prismClient.startGazettePitch === 'function'
                  ) {
                    await prismClient.saveLocalOnlyFromPreflight(modal.winId, {
                      path: modal.path,
                      excludedPaths,
                      includeGit,
                      recentSampleCount,
                      presetId,
                    })
                    prismClient.startGazettePitch(modal.winId, {
                      path: modal.path,
                      excludedPaths,
                      includeGit,
                    })
                    return
                  }
                  prismClient.closePreflight({ committed: true })
                  prismClient.generateBriefing(modal.winId, {
                    path: modal.path,
                    excludedPaths,
                    includeGit,
                    recentSampleCount,
                    presetId,
                    clearCustomColumns: presetId !== 'custom-inline',
                  })
                },
              },
              (() => {
                const wins = Array.isArray(getState().windows) ? getState().windows : []
                const activeWin = modal.winId ? wins.find((w) => w && w.id === modal.winId) : null
                return activeWin && activeWin.prismLens === 'gazette'
                  ? '确认范围并进入专属报道选题'
                  : '确认配置并生成简报'
              })(),
            ),
          ),
        ),
      ),
    )
  }

  return { PrismPreflightModal }
}
