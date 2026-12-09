// One file/folder row in a window or the desktop grid.
import { samePath } from '../core/paths.js'
import { splitFileNameForDisplay } from './file-info.js'
import { isExternalFileDrag } from './external-drop.js'
import { createWorkspaceFolders } from './workspace-folders.js'
import { resolveAppliedLensesForPath } from '../prism/state.js'
import {
  renderFolderPrismBadge,
  renderFolderWatcherBadges,
  renderWatchedFolderGlyph,
} from '../toaster/folder-badges.js'
import { folderWatchersForPath, resolveDraggedToaster, toasterAcceptsFilePath } from '../toaster/state.js'

export function createEntryItem(deps) {
  const h = deps.h
  const getState = deps.getState
  const patch = deps.patch
  const icons = deps.icons
  const glyphFor = deps.glyphFor
  const selection = deps.selection
  const drag = deps.drag
  const mutations = deps.mutations
  const onDropToasterOnFolder = typeof deps.onDropToasterOnFolder === 'function' ? deps.onDropToasterOnFolder : null
  const onDropToasterOnFile = typeof deps.onDropToasterOnFile === 'function' ? deps.onDropToasterOnFile : null
  const onFolderWatchBadgeClick =
    typeof deps.onFolderWatchBadgeClick === 'function' ? deps.onFolderWatchBadgeClick : null
  const prismIconCache = deps.prismIconCache || null
  const prismLensRegistry = deps.prismLensRegistry || null
  const onFolderPrismBadgeClick =
    typeof deps.onFolderPrismBadgeClick === 'function' ? deps.onFolderPrismBadgeClick : null
  const onFolderPrismBadgeContextMenu =
    typeof deps.onFolderPrismBadgeContextMenu === 'function' ? deps.onFolderPrismBadgeContextMenu : null
  const onSpringOpenFolder = typeof deps.onSpringOpenFolder === 'function' ? deps.onSpringOpenFolder : null
  // Per-instance timers (no module-level state) for slow-click rename and spring-loaded folders.
  let slowRenameTimer = 0
  let springTimer = 0
  let springPath = ''
  function clearSlowRename() {
    if (slowRenameTimer) {
      clearTimeout(slowRenameTimer)
      slowRenameTimer = 0
    }
  }
  function clearSpring() {
    if (springTimer) {
      clearTimeout(springTimer)
      springTimer = 0
    }
    springPath = ''
  }
  // The app passes one shared lookup; the fallback keeps older wiring and
  // tests working with the same (cached) semantics.
  const workspaceFolders =
    deps.workspaceFolders && typeof deps.workspaceFolders.rootForEntry === 'function'
      ? deps.workspaceFolders
      : createWorkspaceFolders({ getState })

  function EntryItem(props) {
    const entry = props.entry
    const renaming = props.renaming
    const list = Boolean(props.list)
    const depth = Math.max(0, Math.round(Number(props.depth) || 0))
    const treeEnabled = Boolean(props.treeEnabled)
    const expanded = Boolean(props.expanded)
    const treeLoading = Boolean(props.treeLoading)
    const springHandler = typeof props.onSpringOpenFolder === 'function' ? props.onSpringOpenFolder : onSpringOpenFolder
    const externalDropHandler = typeof props.onExternalDrop === 'function' ? props.onExternalDrop : null
    const state = getState ? getState() : {}
    const isGlass = state && state.wmTheme === 'glass'
    const toasterState = state && state.toaster ? state.toaster : null
    const folderWatchers =
      entry && entry.dir && toasterState && state.info && state.info.toaster === true
        ? folderWatchersForPath(toasterState.toasters || toasterState.instances, entry.path)
        : []
    const summaryMap = (toasterState && toasterState.activeSummary && toasterState.activeSummary.byToaster) || {}
    const folderPrismLenses =
      entry && entry.dir && state && state.info && state.info.prism === true
        ? resolveAppliedLensesForPath(entry.path, state.prism, prismLensRegistry)
        : []
    const draggedToaster = resolveDraggedToaster(state, drag)
    const toasterCompatibleFile = Boolean(
      draggedToaster && entry && !entry.dir && toasterAcceptsFilePath(draggedToaster, entry.path),
    )
    const isToasterDim = Boolean(draggedToaster && entry && !entry.dir && !toasterCompatibleFile)

    function isNameZone(target) {
      if (!list) return true
      return Boolean(target && typeof target.closest === 'function' && target.closest('.fm-list-name'))
    }

    function renderFolderBadges() {
      if (!entry || !entry.dir) return null
      const prismAppearance = state && state.effectiveAppearance === 'light' ? 'light' : 'dark'
      const prismNode =
        folderPrismLenses.length > 0
          ? renderFolderPrismBadge({
              h,
              lenses: folderPrismLenses,
              iconCache: prismIconCache,
              theme: isGlass ? 'glass' : 'solid',
              appearance: prismAppearance,
              list,
              onClick: onFolderPrismBadgeClick
                ? (event) => onFolderPrismBadgeClick(event, entry, props.surfaceId)
                : null,
              onContextMenu: onFolderPrismBadgeContextMenu
                ? (event) => onFolderPrismBadgeContextMenu(event, entry, props.surfaceId)
                : null,
            })
          : null
      const watcherNode =
        folderWatchers.length > 0
          ? renderFolderWatcherBadges({
              h,
              watchers: folderWatchers,
              summaryMap,
              list,
              onClick: onFolderWatchBadgeClick
                ? (event) => onFolderWatchBadgeClick(event, entry, folderWatchers, props.surfaceId)
                : null,
            })
          : null
      if (!prismNode && !watcherNode) return null
      if (prismNode && watcherNode) return [prismNode, watcherNode]
      return prismNode || watcherNode
    }

    function glyphNode() {
      if (entry && entry.dir) {
        // Unified across Desktop (.fm-grid), File Panel (.fm-win-body), and File Dock:
        // shares blue workspace-root styling, SVG geometry, top-left Prism badge, and bottom-right watcher pills.
        return renderWatchedFolderGlyph({
          h,
          entry,
          workspaceFolders,
          watchers: folderWatchers,
          summaryMap,
          compact: list,
          showBadges: !list && folderWatchers.length > 0,
          onWatchClick: onFolderWatchBadgeClick
            ? (event) => onFolderWatchBadgeClick(event, entry, folderWatchers, props.surfaceId)
            : null,
          prismLenses: folderPrismLenses,
          prismIconCache,
          prismTheme: isGlass ? 'glass' : 'solid',
          prismAppearance: state && state.effectiveAppearance === 'light' ? 'light' : 'dark',
          showPrismBadge: !list && folderPrismLenses.length > 0,
          onPrismClick: onFolderPrismBadgeClick
            ? (event) => onFolderPrismBadgeClick(event, entry, props.surfaceId)
            : null,
          onPrismContextMenu: onFolderPrismBadgeContextMenu
            ? (event) => onFolderPrismBadgeContextMenu(event, entry, props.surfaceId)
            : null,
        })
      }
      return h(
        'span',
        {
          className: 'fm-glyph',
          ref: (node) => {
            icons.attachIcon(node, entry)
          },
        },
        glyphFor(entry),
      )
    }

    function renameInput() {
      return h('input', {
        className: 'fm-rename',
        autoFocus: true,
        value: renaming.value,
        onFocus: (event) => {
          const full = String(renaming.value || '')
          const dot = !entry.dir ? full.lastIndexOf('.') : -1
          const end = dot > 0 ? dot : full.length
          try {
            event.currentTarget.setSelectionRange(0, end)
          } catch (error) {
            /* Selection is cosmetic. */
          }
        },
        onChange: (event) => patch({ renaming: { path: entry.path, value: event.target.value } }),
        onClick: (event) => event.stopPropagation(),
        onDoubleClick: (event) => event.stopPropagation(),
        onKeyDown: (event) => {
          event.stopPropagation()
          if (event.key === 'Enter') {
            event.preventDefault()
            mutations.commitRename()
          } else if (event.key === 'Escape') {
            event.preventDefault()
            mutations.cancelRename()
          }
        },
        onBlur: () => mutations.commitRename(),
      })
    }

    if (renaming) {
      const glyph = glyphNode()
      const input = renameInput()
      const nameZone = h(
        'span',
        {
          className: 'fm-list-name',
          style: list && depth > 0 ? { paddingLeft: depth * 16 + 'px' } : undefined,
        },
        glyph,
        input,
      )
      return h(
        'div',
        {
          className:
            'fm-item fm-item-renaming' +
            (list ? ' fm-list-item' : '') +
            (list && props.zebraOdd ? ' is-zebra-odd' : ''),
          'data-fm-flip-key': entry.path,
          'data-fm-dir': entry.dir ? '1' : undefined,
          style: props.style,
        },
        list ? nameZone : h('div', { className: 'fm-icon-box' }, glyph),
        list ? null : input,
        list ? props.cells : null,
      )
    }

    function dropElementFor(event) {
      const cur = event && event.currentTarget
      if (cur && typeof cur.closest === 'function') {
        const parentItem = cur.closest('.fm-item')
        if (parentItem && !list) return parentItem
      }
      return cur
    }

    function canAcceptActiveToasterOnFile() {
      if (!entry || entry.dir) return null
      const liveToaster = resolveDraggedToaster(getState ? getState() : state, drag)
      if (!liveToaster) return null
      return toasterAcceptsFilePath(liveToaster, entry.path) ? liveToaster : null
    }

    function onItemDragEnter(event) {
      const targetEl = dropElementFor(event)
      if (drag && typeof drag.isToasterDragging === 'function' && drag.isToasterDragging()) {
        if (entry.dir) {
          event.stopPropagation()
          event.preventDefault()
          drag.setTarget(targetEl, entry.name, 'fm-drop', '绑定面包机监听：')
          return
        }
        const liveToaster = canAcceptActiveToasterOnFile()
        if (!liveToaster) {
          drag.clearTarget()
          return
        }
        event.stopPropagation()
        event.preventDefault()
        drag.setTarget(targetEl, entry.name, 'fm-drop', '用「' + (liveToaster.name || '面包机') + '」处理：')
        return
      }
      if (!entry.dir) return
      const hasInternal = Boolean(drag && !drag.isEmpty())
      const isExt = isExternalFileDrag(event, hasInternal)
      if (!isExt && (!hasInternal || drag.blocked(entry.path))) {
        drag.clearTarget()
        clearSpring()
        return
      }
      event.stopPropagation()
      event.preventDefault()
      if (isExt) {
        if (targetEl && targetEl.classList) targetEl.classList.add('fm-drop')
      } else {
        drag.setTarget(targetEl, entry.name, 'fm-drop')
      }
    }

    function onItemDragOver(event) {
      const targetEl = dropElementFor(event)
      if (drag && typeof drag.isToasterDragging === 'function' && drag.isToasterDragging()) {
        if (entry.dir) {
          event.stopPropagation()
          event.preventDefault()
          if (event.dataTransfer) event.dataTransfer.dropEffect = 'link'
          drag.setTarget(targetEl, entry.name, 'fm-drop', '绑定面包机监听：')
          return
        }
        const liveToaster = canAcceptActiveToasterOnFile()
        if (!liveToaster) {
          drag.clearTarget()
          return
        }
        event.stopPropagation()
        event.preventDefault()
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
        drag.setTarget(targetEl, entry.name, 'fm-drop', '用「' + (liveToaster.name || '面包机') + '」处理：')
        return
      }
      if (!entry.dir) return
      const hasInternal = Boolean(drag && !drag.isEmpty())
      const isExt = isExternalFileDrag(event, hasInternal)
      if (!isExt && (!hasInternal || drag.blocked(entry.path))) {
        drag.clearTarget()
        clearSpring()
        return
      }
      event.stopPropagation()
      event.preventDefault()
      if (event.dataTransfer) event.dataTransfer.dropEffect = isExt || event.ctrlKey ? 'copy' : 'move'
      if (isExt) {
        if (targetEl && targetEl.classList) targetEl.classList.add('fm-drop')
      } else {
        drag.setTarget(targetEl, entry.name, 'fm-drop')
      }
      // Spring-loaded folder: holding dragged items over a folder inside a window
      // for 750ms expands it in place (List View) or opens into it (Grid View).
      if (springHandler && props.surfaceId && props.surfaceId !== 'desktop') {
        const key = String(props.surfaceId) + '|' + String(entry.path)
        if (springPath !== key) {
          clearSpring()
          springPath = key
          if (targetEl && targetEl.classList) targetEl.classList.add('is-spring')
          springTimer = setTimeout(() => {
            if (springPath !== key) return
            if (!isExt && (!drag || drag.isEmpty() || drag.blocked(entry.path))) {
              clearSpring()
              if (targetEl && targetEl.classList) {
                targetEl.classList.remove('is-spring')
                targetEl.classList.remove('fm-drop')
              }
              return
            }
            clearSpring()
            if (targetEl && targetEl.classList) {
              targetEl.classList.remove('is-spring')
              targetEl.classList.remove('fm-drop')
            }
            if (drag) drag.clearTarget()
            springHandler(props.surfaceId, entry, { list })
          }, 750)
        }
      }
    }

    function onItemDragLeave(event) {
      const isToasterDrag = Boolean(drag && typeof drag.isToasterDragging === 'function' && drag.isToasterDragging())
      if (!entry.dir && !isToasterDrag) return
      const targetEl = dropElementFor(event)
      const related = event.relatedTarget
      if (related && targetEl && typeof targetEl.contains === 'function' && targetEl.contains(related)) return
      if (targetEl && targetEl.classList) {
        targetEl.classList.remove('is-spring')
        targetEl.classList.remove('fm-drop')
      }
      if (springPath === String(props.surfaceId || '') + '|' + String(entry.path || '')) clearSpring()
      drag.clearTarget()
    }

    function onItemDrop(event) {
      const targetEl = dropElementFor(event)
      if (drag && typeof drag.isToasterDragging === 'function' && drag.isToasterDragging()) {
        if (targetEl && targetEl.classList) {
          targetEl.classList.remove('is-spring')
          targetEl.classList.remove('fm-drop')
        }
        drag.clearTarget()
        if (entry.dir) {
          event.preventDefault()
          event.stopPropagation()
          const payload = drag.getToasterDrag()
          drag.clearToasterDrag()
          if (payload && payload.toasterId && onDropToasterOnFolder) {
            onDropToasterOnFolder(payload.toasterId, entry.path, props.surfaceId)
          }
          return
        }
        const liveToaster = canAcceptActiveToasterOnFile()
        if (!liveToaster) return
        event.preventDefault()
        event.stopPropagation()
        const payload = drag.getToasterDrag()
        drag.clearToasterDrag()
        if (payload && payload.toasterId && onDropToasterOnFile) {
          onDropToasterOnFile(payload.toasterId, entry.path, props.surfaceId)
        }
        return
      }
      if (!entry.dir) return
      clearSpring()
      if (targetEl && targetEl.classList) {
        targetEl.classList.remove('is-spring')
        targetEl.classList.remove('fm-drop')
      }
      drag.clearTarget()
      const hasInternal = Boolean(drag && !drag.isEmpty())
      if (isExternalFileDrag(event, hasInternal) && externalDropHandler) {
        event.preventDefault()
        event.stopPropagation()
        externalDropHandler(entry.path, event)
        return
      }
      if (!hasInternal || drag.blocked(entry.path)) return
      event.preventDefault()
      event.stopPropagation()
      drag.dropInto(entry.path, event)
    }

    function handleDragEnd(event) {
      clearSlowRename()
      clearSpring()
      const targetEl = dropElementFor(event)
      if (targetEl && targetEl.classList) {
        targetEl.classList.remove('is-spring')
        targetEl.classList.remove('fm-drop')
      }
    }

    const itemDrop = {
      onDragEnter: onItemDragEnter,
      onDragOver: onItemDragOver,
      onDragLeave: onItemDragLeave,
      onDragEnd: handleDragEnd,
      onDrop: onItemDrop,
    }
    const clipboard = state && state.clipboard
    const isCut = Boolean(
      clipboard &&
      clipboard.mode === 'cut' &&
      Array.isArray(clipboard.paths) &&
      entry &&
      entry.path &&
      clipboard.paths.some((itemPath) => samePath(itemPath, entry.path)),
    )
    const activeDragPaths = drag && typeof drag.getSelection === 'function' ? drag.getSelection() : []
    const isDraggingSource = Boolean(
      Array.isArray(activeDragPaths) &&
      activeDragPaths.length > 0 &&
      entry &&
      entry.path &&
      activeDragPaths.some((p) => samePath(p, entry.path)),
    )
    const displayName = list ? splitFileNameForDisplay(entry) : null

    function handlePointerDown(event, hitFromName) {
      if (event.button !== 0) return
      if (event && event.__fmEntryHandled) return
      if (event) event.__fmEntryHandled = true
      clearSlowRename()
      if (list && !isNameZone(event.target)) {
        if (props.onMarquee) props.onMarquee(event)
        return
      }
      if (event.ctrlKey || event.metaKey || event.shiftKey) return
      const surfaceSel =
        typeof selection.getSelection === 'function'
          ? selection.getSelection(props.surfaceId)
          : getState().selection || []
      if (surfaceSel.some((p) => samePath(p, entry.path))) {
        if (surfaceSel.length === 1 && typeof selection.refreshPreviewForSelection === 'function') {
          selection.refreshPreviewForSelection(props.surfaceId)
        }
        if (hitFromName && surfaceSel.length === 1 && (event.detail || 1) === 1 && !state.renaming) {
          const targetPath = entry.path
          const targetName = entry.name
          slowRenameTimer = setTimeout(() => {
            slowRenameTimer = 0
            const curSel =
              typeof selection.getSelection === 'function'
                ? selection.getSelection(props.surfaceId)
                : getState().selection || []
            if (curSel.length === 1 && samePath(curSel[0], targetPath) && !(getState() && getState().renaming)) {
              patch({ renaming: { path: targetPath, value: targetName } })
            }
          }, 480)
        }
        return
      }
      props.onSelect(event, entry)
    }

    function handleClick(event) {
      if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
      if (list && !isNameZone(event.target)) return
      if (!event.ctrlKey && !event.metaKey && !event.shiftKey) {
        const surfaceSel =
          typeof selection.getSelection === 'function'
            ? selection.getSelection(props.surfaceId)
            : getState().selection || []
        if (surfaceSel.length > 1 && surfaceSel.some((p) => samePath(p, entry.path))) {
          props.onSelect(event, entry)
        }
        return
      }
      props.onSelect(event, entry)
    }

    function handleDoubleClick(event) {
      clearSlowRename()
      if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
      props.onOpen(entry)
    }

    function handleDragStart(event) {
      clearSlowRename()
      if (list && !isNameZone(event.target)) return
      if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
      selection.ensureSelected(entry.path, props.surfaceId)
      drag.start(event, props.surfaceId)
    }

    function handleContextMenu(event) {
      clearSlowRename()
      if (event && typeof event.preventDefault === 'function') event.preventDefault()
      if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
      selection.ensureSelected(entry.path, props.surfaceId)
      props.onMenu(event, entry)
    }

    const gridHitProps = (isNameHit) => ({
      draggable: true,
      onPointerDown: (event) => handlePointerDown(event, isNameHit),
      onClick: handleClick,
      onDoubleClick: handleDoubleClick,
      onDragStart: handleDragStart,
      onContextMenu: handleContextMenu,
      ...itemDrop,
    })

    const nameNode =
      list && displayName && displayName.ext
        ? h(
            'span',
            {
              className: 'fm-name fm-name-split',
              onPointerDown: (event) => handlePointerDown(event, true),
            },
            h('span', { className: 'fm-name-stem' }, displayName.stem),
            h('span', { className: 'fm-name-ext' }, displayName.ext),
          )
        : h(
            'span',
            Object.assign(
              { className: 'fm-name' },
              list ? { onPointerDown: (event) => handlePointerDown(event, true) } : gridHitProps(true),
            ),
            entry.name,
          )
    const twistNode =
      list && treeEnabled
        ? entry.dir
          ? h(
              'button',
              {
                type: 'button',
                className: 'fm-tree-twist' + (expanded ? ' is-open' : '') + (treeLoading ? ' is-loading' : ''),
                'data-fm-tree-twist': entry.path,
                'aria-label': expanded ? '收起文件夹' : '展开文件夹',
                'aria-expanded': expanded ? 'true' : 'false',
                tabIndex: -1,
                onPointerDown: (event) => {
                  event.stopPropagation()
                },
                onClick: (event) => {
                  event.stopPropagation()
                  if (typeof props.onToggleExpand === 'function') props.onToggleExpand(entry.path)
                },
                onDoubleClick: (event) => {
                  event.stopPropagation()
                },
              },
              '▸',
            )
          : h('span', { className: 'fm-tree-twist-gap', 'aria-hidden': 'true' })
        : null
    const nameZone = h(
      'span',
      {
        className: 'fm-list-name',
        style: list && depth > 0 ? { paddingLeft: depth * 16 + 'px' } : undefined,
        draggable: true,
        ...(list ? itemDrop : {}),
      },
      twistNode,
      glyphNode(),
      nameNode,
      list ? renderFolderBadges() : null,
    )
    const iconBoxNode = list
      ? null
      : h('div', Object.assign({ className: 'fm-icon-box' }, gridHitProps(false)), glyphNode())

    return h(
      'div',
      {
        className:
          'fm-item' +
          (list ? ' fm-list-item' : '') +
          (list && props.zebraOdd ? ' is-zebra-odd' : '') +
          (props.selected ? ' sel' : '') +
          (isCut ? ' fm-cut' : '') +
          (isDraggingSource ? ' fm-dragging' : '') +
          (props.stackChild ? ' is-stack-child' : '') +
          (isToasterDim ? ' is-toaster-dim' : ''),
        'data-fm-flip-key': entry.path,
        'data-fm-dir': entry.dir ? '1' : undefined,
        'data-fm-cut': isCut ? '1' : undefined,
        'data-fm-toaster-dim': isToasterDim ? '1' : undefined,
        title: entry.path || entry.name,
        style: props.style,
        onPointerDown: (event) => handlePointerDown(event, false),
        onClick: handleClick,
        onDoubleClick: handleDoubleClick,
        draggable: false,
        onDragStart: handleDragStart,
        onDragEnd: handleDragEnd,
        ...(list ? {} : itemDrop),
        onContextMenu: handleContextMenu,
      },
      list ? nameZone : iconBoxNode,
      list ? null : nameNode,
      list ? props.cells : null,
    )
  }

  return { EntryItem }
}
