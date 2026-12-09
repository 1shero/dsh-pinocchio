// Table view for a folder window. Reuses EntryItem for selection, rename,
// drag/drop and context menus so the list and grid cannot drift apart.
//
// Column widths are window view state: the header owns the pointer drag and
// reports the next width through `onColumnResize`; `frame` writes
// `win.listWidths` through `patchWindow`. This module stays presentational and
// the arithmetic lives in files/list-columns.js.

import { formatDate, formatSize, fileTypeLabel, sortEntries, SORT_OPTIONS } from './file-info.js'
import {
  FILE_LIST_COLUMNS,
  FILE_LIST_MAX_WIDTH,
  defaultListWidths,
  listColumnTemplate,
  normalizeListWidths,
} from './list-columns.js'
import { beginColumnResize } from '../ui/column-resize.js'

export function createFileList(deps) {
  const h = deps.h
  const entryItem = deps.entryItem

  function ListView(props) {
    const win = props.win
    const entries = props.entries || []
    const sortKey = props.sortKey || 'name'
    const sortDir = props.sortDir || 'asc'
    const widths = normalizeListWidths(props.columnWidths || defaultListWidths())
    const template = listColumnTemplate(widths)

    function beginResize(event, key) {
      const column = FILE_LIST_COLUMNS.find((item) => item.key === key)
      if (!column) return
      beginColumnResize(event, {
        startWidth: widths[key],
        minWidth: column.minWidth,
        maxWidth: FILE_LIST_MAX_WIDTH,
        onWidth: (next) => {
          if (typeof props.onColumnResize === 'function') props.onColumnResize(key, next)
        },
      })
    }

    function headerCell(column) {
      const active = sortKey === column.key
      const arrow = active ? (sortDir === 'desc' ? ' ↓' : ' ↑') : ''
      return h(
        'div',
        {
          key: column.key,
          className: 'fm-list-head-cell',
        },
        h(
          'button',
          {
            type: 'button',
            className: 'fm-list-col' + (active ? ' active' : ''),
            title: '按' + props.labelOf(column.labelKey) + '排序',
            onClick: (event) => {
              event.stopPropagation()
              props.onSort(column.key)
            },
          },
          props.labelOf(column.labelKey) + arrow,
        ),
        h('span', {
          className: 'fm-list-resizer',
          'data-fm-list-resizer': column.key,
          title: '拖动调整列宽',
          onPointerDown: (event) => beginResize(event, column.key),
        }),
      )
    }

    const treeRows = Array.isArray(props.treeRows) ? props.treeRows : null
    const sourceRows = treeRows || entries.map((entry) => ({ entry, depth: 0, expanded: false, loading: false }))
    const virtualSlice = props.virtualSlice && props.virtualSlice.virtualized ? props.virtualSlice : null
    const visibleRows = virtualSlice ? sourceRows.slice(virtualSlice.startIndex, virtualSlice.endIndex) : sourceRows

    function renderRow(row, localIdx) {
      const entry = row && row.entry ? row.entry : row
      const absIdx = (virtualSlice ? virtualSlice.startIndex : 0) + localIdx
      return h(entryItem.EntryItem, {
        key: entry.path,
        entry,
        list: true,
        zebraOdd: absIdx % 2 === 0,
        depth: row && typeof row.depth === 'number' ? row.depth : 0,
        expanded: Boolean(row && row.expanded),
        treeLoading: Boolean(row && row.loading),
        treeEnabled: Boolean(treeRows),
        onToggleExpand: props.onToggleExpand,
        onExternalDrop: props.onExternalDrop,
        surfaceId: props.surfaceId,
        style: { gridTemplateColumns: template },
        selected: props.isSelected(entry.path),
        renaming: props.renamingFor(entry.path),
        onSelect: props.onSelect,
        onOpen: props.onOpen,
        onMenu: props.onMenu,
        onMarquee: props.onMarquee,
        onSpringOpenFolder: props.onSpringOpenFolder,
        cells: [
          h('span', { key: 'mtime', className: 'fm-list-cell fm-list-time' }, formatDate(entry.mtime)),
          h('span', { key: 'size', className: 'fm-list-cell fm-list-size' }, formatSize(entry)),
          h('span', { key: 'type', className: 'fm-list-cell fm-list-type' }, fileTypeLabel(entry)),
        ],
      })
    }

    return h(
      'div',
      { className: 'fm-list' },
      h(
        'div',
        { className: 'fm-list-head', style: { gridTemplateColumns: template } },
        h('span', { className: 'fm-list-head-icon', 'aria-hidden': true }),
        ...FILE_LIST_COLUMNS.map((column) => headerCell(column)),
      ),
      virtualSlice
        ? h(
            'div',
            {
              key: 'virt-list-spacer',
              className: 'fm-virt-spacer',
              style: { height: virtualSlice.totalHeight + 'px' },
            },
            h(
              'div',
              {
                key: 'virt-list-layer',
                className: 'fm-virt-layer fm-virt-list-layer',
                style: { transform: 'translate3d(0,' + virtualSlice.offsetY + 'px,0)' },
              },
              visibleRows.map(renderRow),
            ),
          )
        : visibleRows.map(renderRow),
    )
  }

  return { ListView, sortEntries, sortOptions: SORT_OPTIONS }
}
