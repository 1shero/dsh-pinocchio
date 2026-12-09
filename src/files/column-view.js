/**
 * Miller Columns (Column View) component.
 *
 * Key layout invariant:
 *   `.fm-col { overflow: hidden; position: relative }` wraps
 *   `.fm-col-scroll { overflow-x: hidden; overflow-y: auto; flex: 1; min-height: 0 }`
 *   with `.fm-col-resizer` pinned at `right: 0` inside `.fm-col` — guaranteeing
 *   ZERO per-column horizontal scrollbars.
 *
 * Also supports:
 *   - drag-resize (140..380px) + double-click resizer auto-fit;
 *   - iOS-style rubber-band elastic overscroll (both horizontal strip & vertical per-column);
 *   - 750ms spring-loaded folder expansion into the next column during drag-over;
 *   - internal DSH drag-drop AND OS external file drop into any column directory.
 */
import { samePath } from '../core/paths.js'
import { beginColumnResize } from '../ui/column-resize.js'
import { attachElasticScroll } from '../ui/elastic-scroll.js'
import {
  DEFAULT_COLUMN_WIDTH,
  MAX_COLUMN_WIDTH,
  MIN_COLUMN_WIDTH,
  autoFitColumnWidth,
  clampColumnWidth,
} from './column-state.js'
import { isExternalFileDrag } from './external-drop.js'
import { resolveAppliedLensesForPath } from '../prism/state.js'
import {
  renderFolderPrismBadge,
  renderFolderWatcherBadges,
  renderWatchedFolderGlyph,
} from '../toaster/folder-badges.js'
import { folderWatchersForPath, resolveDraggedToaster, toasterAcceptsFilePath } from '../toaster/state.js'

export function createColumnView(deps) {
  const h = deps.h
  const React = deps.React
  const getState = typeof deps.getState === 'function' ? deps.getState : () => ({})
  const icons = deps.icons
  const glyphFor = deps.glyphFor
  const workspaceFolders = deps.workspaceFolders || null
  const drag = deps.drag
  const marquee = deps.marquee || null
  const selection = deps.selection
  const prismIconCache = deps.prismIconCache || null
  const prismLensRegistry = deps.prismLensRegistry || null
  const onDropToasterOnFolder = typeof deps.onDropToasterOnFolder === 'function' ? deps.onDropToasterOnFolder : null
  const onDropToasterOnFile = typeof deps.onDropToasterOnFile === 'function' ? deps.onDropToasterOnFile : null
  const onFolderWatchBadgeClick =
    typeof deps.onFolderWatchBadgeClick === 'function' ? deps.onFolderWatchBadgeClick : null
  const onFolderPrismBadgeClick =
    typeof deps.onFolderPrismBadgeClick === 'function' ? deps.onFolderPrismBadgeClick : null
  const onFolderPrismBadgeContextMenu =
    typeof deps.onFolderPrismBadgeContextMenu === 'function' ? deps.onFolderPrismBadgeContextMenu : null

  function ColumnPane(props) {
    const col = props.col
    const scrollRef = React.useRef(null)
    const innerRef = React.useRef(null)
    const springTimerRef = React.useRef(0)
    const springPathRef = React.useRef('')
    const [springHighlight, setSpringHighlight] = React.useState('')

    React.useEffect(() => {
      const scroller = scrollRef.current
      const inner = innerRef.current
      if (!scroller || !inner) return undefined
      return attachElasticScroll(scroller, inner, {
        axis: 'y',
        isReducedMotion: props.isReducedMotion,
      })
    }, [props.isReducedMotion])

    React.useEffect(() => {
      return () => {
        if (springTimerRef.current) clearTimeout(springTimerRef.current)
      }
    }, [])

    function clearDragVisuals(node) {
      clearSpring()
      if (node && node.classList) {
        node.classList.remove('is-spring')
        node.classList.remove('fm-drop')
      }
      if (drag && typeof drag.clearTarget === 'function') drag.clearTarget()
    }

    function renderRenameInput(entry, renaming) {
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
          } catch {
            /* selection is cosmetic */
          }
        },
        onChange: (event) => {
          if (typeof props.onRenameChange === 'function') props.onRenameChange(entry.path, event.target.value)
        },
        onPointerDown: (event) => event.stopPropagation(),
        onClick: (event) => event.stopPropagation(),
        onDoubleClick: (event) => event.stopPropagation(),
        onKeyDown: (event) => {
          event.stopPropagation()
          if (event.key === 'Enter') {
            event.preventDefault()
            if (typeof props.onCommitRename === 'function') props.onCommitRename()
          } else if (event.key === 'Escape') {
            event.preventDefault()
            if (typeof props.onCancelRename === 'function') props.onCancelRename()
          }
        },
        onBlur: () => {
          if (typeof props.onCommitRename === 'function') props.onCommitRename()
        },
      })
    }

    function clearSpring() {
      if (springTimerRef.current) {
        clearTimeout(springTimerRef.current)
        springTimerRef.current = 0
      }
      springPathRef.current = ''
      setSpringHighlight('')
    }

    const width = clampColumnWidth(props.width || DEFAULT_COLUMN_WIDTH)

    function onResizerDown(event) {
      beginColumnResize(event, {
        startWidth: width,
        minWidth: MIN_COLUMN_WIDTH,
        maxWidth: MAX_COLUMN_WIDTH,
        onWidth: (nextW) => {
          if (typeof props.onResizeColumn === 'function') props.onResizeColumn(col.colIdx, nextW)
        },
      })
    }

    function onResizerDoubleClick(event) {
      if (event) {
        event.preventDefault()
        event.stopPropagation()
      }
      if (typeof props.onResizeColumn === 'function') {
        props.onResizeColumn(col.colIdx, autoFitColumnWidth(col.entries))
      }
    }

    function hasInternalDrag() {
      return Boolean(drag && typeof drag.isEmpty === 'function' && !drag.isEmpty())
    }

    const state = getState ? getState() : {}
    const isGlass = Boolean(state && state.wmTheme === 'glass')
    const toasterState = state && state.toaster ? state.toaster : null
    const toasterEnabled = Boolean(toasterState && state.info && state.info.toaster === true)
    const prismEnabled = Boolean(state && state.info && state.info.prism === true)
    const toastersList = toasterEnabled ? toasterState.toasters || toasterState.instances : null
    const summaryMap = (toasterState && toasterState.activeSummary && toasterState.activeSummary.byToaster) || {}
    const draggedToaster = resolveDraggedToaster(state, drag)

    function colDropProps() {
      return {
        onDragEnter: (event) => {
          const ext = isExternalFileDrag(event, hasInternalDrag())
          if (!ext && (!hasInternalDrag() || drag.blocked(col.dirPath))) return
          event.preventDefault()
          event.stopPropagation()
          if (drag && !ext) drag.setTarget(event.currentTarget, col.dirPath, 'fm-drop-target')
          else if (event.currentTarget) event.currentTarget.classList.add('fm-drop-target')
        },
        onDragOver: (event) => {
          const ext = isExternalFileDrag(event, hasInternalDrag())
          if (!ext && (!hasInternalDrag() || drag.blocked(col.dirPath))) return
          event.preventDefault()
          event.stopPropagation()
          if (event.dataTransfer) event.dataTransfer.dropEffect = ext || event.ctrlKey ? 'copy' : 'move'
          if (drag && !ext) drag.setTarget(event.currentTarget, col.dirPath, 'fm-drop-target')
          else if (event.currentTarget) event.currentTarget.classList.add('fm-drop-target')
        },
        onDragLeave: (event) => {
          const related = event && event.relatedTarget
          if (related && event.currentTarget && event.currentTarget.contains(related)) return
          if (event.currentTarget) event.currentTarget.classList.remove('fm-drop-target')
          if (drag && typeof drag.clearTarget === 'function') drag.clearTarget()
        },
        onDrop: (event) => {
          clearSpring()
          if (event.currentTarget) event.currentTarget.classList.remove('fm-drop-target')
          if (drag && typeof drag.hideTip === 'function') drag.hideTip()
          const ext = isExternalFileDrag(event, hasInternalDrag())
          if (ext && typeof props.onExternalDrop === 'function') {
            event.preventDefault()
            event.stopPropagation()
            props.onExternalDrop(col.dirPath, event)
            return
          }
          if (!hasInternalDrag() || drag.blocked(col.dirPath)) return
          event.preventDefault()
          event.stopPropagation()
          drag.dropInto(col.dirPath, event)
        },
      }
    }

    return h(
      'div',
      {
        className: 'fm-col' + (props.active ? ' is-active-col' : ''),
        'data-fm-col-idx': String(col.colIdx),
        'data-fm-col-dir': col.dirPath,
        style: { width: width + 'px' },
      },
      h(
        'div',
        Object.assign(
          {
            ref: scrollRef,
            className: 'fm-col-scroll',
            onPointerDown: (event) => {
              if (!event || event.button !== 0) return
              if (
                event.target &&
                typeof event.target.closest === 'function' &&
                event.target.closest('.fm-col-row, .fm-col-resizer, button')
              ) {
                return
              }
              if (typeof props.onActivateColumn === 'function') props.onActivateColumn(col.colIdx)
              if (marquee && typeof marquee.start === 'function') {
                marquee.start(event, () => scrollRef.current, props.surfaceId, null, null, {
                  itemSelector: '.fm-col-row',
                })
              }
            },
            onClick: (event) => {
              if (marquee && typeof marquee.consumeSuppressedClick === 'function' && marquee.consumeSuppressedClick()) {
                return
              }
              const hitBlank =
                event.target === event.currentTarget ||
                event.target === innerRef.current ||
                Boolean(event.target && event.target.classList && event.target.classList.contains('fm-col-clip'))
              if (hitBlank) {
                if (typeof props.onCommitRename === 'function') props.onCommitRename()
                if (typeof props.onColumnBlankClick === 'function') {
                  props.onColumnBlankClick(col.colIdx, col.dirPath)
                }
              }
            },
            onContextMenu: (event) => {
              if (typeof props.onColumnBlankMenu === 'function') {
                props.onColumnBlankMenu(event, col.dirPath)
              }
            },
          },
          colDropProps(),
        ),
        h(
          'div',
          { className: 'fm-col-clip' },
          h(
            'div',
            { ref: innerRef, className: 'fm-col-inner' },
            col.loading
              ? h('div', { className: 'fm-col-note' }, '加载中…')
              : col.entries.length === 0
                ? h('div', { className: 'fm-col-note' }, '空文件夹')
                : col.entries.map((entry) => {
                    const renaming = typeof props.renamingFor === 'function' ? props.renamingFor(entry.path) : null
                    const isTrailSelected = Boolean(col.selectedPath && samePath(col.selectedPath, entry.path))
                    const isSelected = Boolean(typeof props.isSelected === 'function' && props.isSelected(entry.path))
                    const isSpringing = Boolean(springHighlight && samePath(springHighlight, entry.path))
                    const isToasterDim = Boolean(
                      draggedToaster && !entry.dir && !toasterAcceptsFilePath(draggedToaster, entry.path),
                    )
                    const canToasterDropOnRowFile = () => {
                      if (entry.dir) return null
                      const liveToaster = resolveDraggedToaster(getState ? getState() : state, drag)
                      if (!liveToaster) return null
                      return toasterAcceptsFilePath(liveToaster, entry.path) ? liveToaster : null
                    }
                    const folderWatchers =
                      entry.dir && toasterEnabled ? folderWatchersForPath(toastersList, entry.path) : []
                    const folderPrismLenses =
                      entry.dir && prismEnabled
                        ? resolveAppliedLensesForPath(entry.path, state.prism, prismLensRegistry)
                        : []
                    const prismBadgeNode =
                      folderPrismLenses.length > 0
                        ? renderFolderPrismBadge({
                            h,
                            lenses: folderPrismLenses,
                            iconCache: prismIconCache,
                            theme: isGlass ? 'glass' : 'solid',
                            appearance: state && state.effectiveAppearance === 'light' ? 'light' : 'dark',
                            list: true,
                            onClick: onFolderPrismBadgeClick
                              ? (event) => onFolderPrismBadgeClick(event, entry, props.surfaceId)
                              : null,
                            onContextMenu: onFolderPrismBadgeContextMenu
                              ? (event) => onFolderPrismBadgeContextMenu(event, entry, props.surfaceId)
                              : null,
                          })
                        : null
                    const watcherBadgeNode =
                      folderWatchers.length > 0
                        ? renderFolderWatcherBadges({
                            h,
                            watchers: folderWatchers,
                            summaryMap,
                            list: true,
                            onClick: onFolderWatchBadgeClick
                              ? (event) => onFolderWatchBadgeClick(event, entry, folderWatchers, props.surfaceId)
                              : null,
                          })
                        : null
                    const glyph = entry.dir
                      ? renderWatchedFolderGlyph({
                          h,
                          entry,
                          workspaceFolders,
                          compact: true,
                          showBadges: false,
                          showPrismBadge: false,
                        })
                      : h(
                          'span',
                          {
                            className: 'fm-glyph',
                            ref: (node) => {
                              if (icons && typeof icons.attachIcon === 'function') icons.attachIcon(node, entry)
                            },
                          },
                          glyphFor ? glyphFor(entry) : '📄',
                        )

                    return h(
                      'div',
                      {
                        key: entry.path,
                        className:
                          'fm-col-row' +
                          (isSelected ? ' sel' : '') +
                          (isTrailSelected && !isSelected ? ' is-trail' : '') +
                          (isSpringing ? ' is-spring' : '') +
                          (isToasterDim ? ' is-toaster-dim' : ''),
                        'data-fm-col-row': entry.path,
                        'data-fm-flip-key': entry.path,
                        'data-fm-dir': entry.dir ? '1' : undefined,
                        'data-fm-toaster-dim': isToasterDim ? '1' : undefined,
                        title: entry.path || entry.name,
                        draggable: !renaming,
                        onClick: (event) => {
                          event.stopPropagation()
                          if (renaming) return
                          if (typeof props.onSelectEntry === 'function') {
                            props.onSelectEntry(event, entry, col.colIdx, col.entries)
                          }
                        },
                        onDoubleClick: (event) => {
                          event.stopPropagation()
                          if (typeof props.onOpenEntry === 'function') {
                            props.onOpenEntry(entry, col.colIdx)
                          }
                        },
                        onContextMenu: (event) => {
                          event.preventDefault()
                          event.stopPropagation()
                          if (selection && typeof selection.ensureSelected === 'function') {
                            selection.ensureSelected(entry.path, props.surfaceId)
                          }
                          if (typeof props.onMenuEntry === 'function') {
                            props.onMenuEntry(event, entry, col.colIdx)
                          }
                        },
                        onDragStart: (event) => {
                          if (selection && typeof selection.ensureSelected === 'function') {
                            selection.ensureSelected(entry.path, props.surfaceId)
                          }
                          if (drag && typeof drag.start === 'function') drag.start(event, props.surfaceId)
                        },
                        onDragOver: (event) => {
                          if (drag && typeof drag.isToasterDragging === 'function' && drag.isToasterDragging()) {
                            if (entry.dir) {
                              event.preventDefault()
                              event.stopPropagation()
                              if (event.dataTransfer) event.dataTransfer.dropEffect = 'link'
                              drag.setTarget(event.currentTarget, entry.name, 'fm-drop', '绑定监听 ')
                              return
                            }
                            const liveToaster = canToasterDropOnRowFile()
                            if (!liveToaster) {
                              if (typeof drag.clearTarget === 'function') drag.clearTarget()
                              return
                            }
                            event.preventDefault()
                            event.stopPropagation()
                            if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
                            drag.setTarget(
                              event.currentTarget,
                              entry.name,
                              'fm-drop',
                              '用「' + (liveToaster.name || '面包机') + '」处理：',
                            )
                            return
                          }
                          if (!entry.dir) return
                          const ext = isExternalFileDrag(event, hasInternalDrag())
                          if (!ext && (!hasInternalDrag() || drag.blocked(entry.path))) return
                          event.preventDefault()
                          event.stopPropagation()
                          if (event.dataTransfer) {
                            event.dataTransfer.dropEffect = ext || event.ctrlKey ? 'copy' : 'move'
                          }
                          if (drag && !ext) drag.setTarget(event.currentTarget, entry.name, 'fm-drop')
                          else if (event.currentTarget) event.currentTarget.classList.add('fm-drop')
                          if (springPathRef.current !== entry.path) {
                            clearSpring()
                            springPathRef.current = entry.path
                            setSpringHighlight(entry.path)
                            springTimerRef.current = setTimeout(() => {
                              if (springPathRef.current !== entry.path) return
                              clearSpring()
                              if (typeof props.onSpringExpandColumn === 'function') {
                                props.onSpringExpandColumn(entry, col.colIdx)
                              }
                            }, 750)
                          }
                        },
                        onDragLeave: (event) => {
                          const isToasterDrag = Boolean(
                            drag && typeof drag.isToasterDragging === 'function' && drag.isToasterDragging(),
                          )
                          if (!entry.dir && !isToasterDrag) return
                          const related = event && event.relatedTarget
                          if (related && event.currentTarget && event.currentTarget.contains(related)) return
                          if (event.currentTarget) {
                            event.currentTarget.classList.remove('fm-drop')
                            event.currentTarget.classList.remove('is-spring')
                          }
                          if (springPathRef.current === entry.path) clearSpring()
                          if (drag && typeof drag.clearTarget === 'function') drag.clearTarget()
                        },
                        onDragEnd: (event) => {
                          clearDragVisuals(event.currentTarget)
                        },
                        onDrop: (event) => {
                          if (drag && typeof drag.isToasterDragging === 'function' && drag.isToasterDragging()) {
                            if (event.currentTarget) event.currentTarget.classList.remove('fm-drop')
                            if (drag && typeof drag.clearTarget === 'function') drag.clearTarget()
                            if (entry.dir) {
                              event.preventDefault()
                              event.stopPropagation()
                              const dragged = typeof drag.getToasterDrag === 'function' ? drag.getToasterDrag() : null
                              if (typeof drag.clearToasterDrag === 'function') drag.clearToasterDrag()
                              if (dragged && dragged.toasterId && onDropToasterOnFolder) {
                                onDropToasterOnFolder(dragged.toasterId, entry.path, props.surfaceId)
                              }
                              return
                            }
                            const liveToaster = canToasterDropOnRowFile()
                            if (!liveToaster) return
                            event.preventDefault()
                            event.stopPropagation()
                            const dragged = typeof drag.getToasterDrag === 'function' ? drag.getToasterDrag() : null
                            if (typeof drag.clearToasterDrag === 'function') drag.clearToasterDrag()
                            if (dragged && dragged.toasterId && onDropToasterOnFile) {
                              onDropToasterOnFile(dragged.toasterId, entry.path, props.surfaceId)
                            }
                            return
                          }
                          if (!entry.dir) return
                          clearSpring()
                          if (event.currentTarget) event.currentTarget.classList.remove('fm-drop')
                          if (drag && typeof drag.clearTarget === 'function') drag.clearTarget()
                          const ext = isExternalFileDrag(event, hasInternalDrag())
                          if (ext && typeof props.onExternalDrop === 'function') {
                            event.preventDefault()
                            event.stopPropagation()
                            props.onExternalDrop(entry.path, event)
                            return
                          }
                          if (!hasInternalDrag() || drag.blocked(entry.path)) return
                          event.preventDefault()
                          event.stopPropagation()
                          drag.dropInto(entry.path, event)
                        },
                      },
                      h('span', { className: 'fm-col-ico' }, glyph),
                      renaming
                        ? renderRenameInput(entry, renaming)
                        : h('span', { className: 'fm-col-name' }, entry.name),
                      renaming ? null : prismBadgeNode,
                      renaming ? null : watcherBadgeNode,
                      !renaming && entry.dir
                        ? h('span', { className: 'fm-col-chev', 'aria-hidden': 'true' }, '›')
                        : null,
                    )
                  }),
          ),
        ),
      ),
      h('span', {
        className: 'fm-col-resizer',
        'data-fm-col-resizer': String(col.colIdx),
        title: '拖动调整列宽 · 双击自适应',
        onPointerDown: onResizerDown,
        onDoubleClick: onResizerDoubleClick,
      }),
    )
  }

  function ColumnView(props) {
    const stripRef = React.useRef(null)
    const innerRef = React.useRef(null)
    const columns = Array.isArray(props.columns) ? props.columns : []
    const widths = props.columnWidths && typeof props.columnWidths === 'object' ? props.columnWidths : {}

    React.useEffect(() => {
      const scroller = stripRef.current
      const inner = innerRef.current
      if (!scroller || !inner) return undefined
      return attachElasticScroll(scroller, inner, {
        axis: 'x',
        isReducedMotion: props.isReducedMotion,
      })
    }, [props.isReducedMotion])

    // Auto-scroll right when a deeper column opens so the newly opened column is visible.
    React.useEffect(() => {
      const scroller = stripRef.current
      if (!scroller) return
      if (scroller.scrollWidth > scroller.clientWidth) {
        scroller.scrollLeft = scroller.scrollWidth - scroller.clientWidth
      }
    }, [columns.length])

    return h(
      'div',
      {
        ref: stripRef,
        className: 'fm-cols',
        'data-fm-column-view': '1',
      },
      h(
        'div',
        { className: 'fm-cols-clip' },
        h(
          'div',
          { ref: innerRef, className: 'fm-cols-inner' },
          columns.map((col) =>
            h(ColumnPane, {
              key: col.colIdx + '|' + col.dirPath,
              col,
              width: widths[col.colIdx] || widths[String(col.colIdx)] || DEFAULT_COLUMN_WIDTH,
              active: col.colIdx === (Number(props.activeColIdx) || 0),
              surfaceId: props.surfaceId,
              isSelected: props.isSelected,
              renamingFor: props.renamingFor,
              onRenameChange: props.onRenameChange,
              onCommitRename: props.onCommitRename,
              onCancelRename: props.onCancelRename,
              isReducedMotion: props.isReducedMotion,
              onSelectEntry: props.onSelectEntry,
              onOpenEntry: props.onOpenEntry,
              onMenuEntry: props.onMenuEntry,
              onColumnBlankClick: props.onColumnBlankClick,
              onColumnBlankMenu: props.onColumnBlankMenu,
              onActivateColumn: props.onActivateColumn,
              onResizeColumn: props.onResizeColumn,
              onSpringExpandColumn: props.onSpringExpandColumn,
              onExternalDrop: props.onExternalDrop,
            }),
          ),
        ),
      ),
    )
  }

  return { ColumnView }
}
