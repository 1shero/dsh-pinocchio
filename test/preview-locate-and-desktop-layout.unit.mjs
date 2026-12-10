// Unit tests for Feature 1 (preview panel locate button) and Feature 2
// (desktop layout state, desktop blank arrange/sort submenus, snap-to-grid free
// placement, rename preservation, and folder-drop vs free-placement separation).
import { strict as assert } from 'node:assert'
import { createPreviewPanel, scrollFileItemIntoView } from '../src/preview/panel.js'
import {
  DEFAULT_DESKTOP_LAYOUT,
  DESKTOP_LAYOUT_KEY,
  desktopGridCapacity,
  desktopItemKey,
  findFirstFreeCell,
  findNearestFreeCell,
  loadDesktopLayout,
  moveDesktopItemsToCell,
  placeIncomingDesktopEntries,
  pointToDesktopCell,
  pruneDesktopPositions,
  rearrangeDesktopLayout,
  reflowOutOfBandDesktopPositions,
  remapDesktopPositions,
  resolveDesktopGrid,
  sanitizeDesktopLayout,
  saveDesktopLayout,
} from '../src/desktop/desktop-layout-state.js'
import { GRID_ZOOM_LEVELS, gridZoomMetrics } from '../src/core/appearance-state.js'
import { createDesktop } from '../src/desktop/desktop.js'
import { createEntryItem } from '../src/files/entry-item.js'
import { createDragService } from '../src/files/drag.js'
import { createMenus } from '../src/files/menus.js'
import { createContextMenuRegistry } from '../src/ui/context-menu.js'
import { DESKTOP_CSS, SHARED_CSS } from '../src/ui/styles.js'
import { PANEL_DEFS } from '../src/windows/panel-defs.js'
import { baseName, dirName, samePath } from '../src/core/paths.js'

let passed = 0
function test(name, fn) {
  try {
    fn()
    passed += 1
  } catch (error) {
    console.error('  FAIL ' + name)
    throw error
  }
}

function h(type, props, ...children) {
  return {
    type,
    props: props || {},
    children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
  }
}

function walk(node, out = []) {
  if (!node || typeof node !== 'object') return out
  out.push(node)
  if (Array.isArray(node.children)) {
    for (const child of node.children) walk(child, out)
  }
  return out
}

function createFakeReact() {
  const states = []
  let idx = 0
  return {
    reset() {
      idx = 0
    },
    api: {
      Fragment: 'fragment',
      useState(init) {
        const slot = idx++
        if (states.length <= slot) states[slot] = typeof init === 'function' ? init() : init
        return [
          states[slot],
          (val) => {
            states[slot] = typeof val === 'function' ? val(states[slot]) : val
          },
        ]
      },
      useRef(init) {
        const slot = idx++
        if (states.length <= slot) states[slot] = { current: init }
        return states[slot]
      },
      useEffect() {},
      useLayoutEffect() {},
      useMemo(fn) {
        return fn()
      },
    },
  }
}

function makeMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  }
}

// ===========================================================================
// Feature 1: Preview panel locate button
// ===========================================================================

test('PreviewPanel renders locate-only pill when previewPath is valid and history has 1 item', () => {
  const fake = createFakeReact()
  const locateCalls = []
  const panel = createPreviewPanel({
    h,
    React: fake.api,
    getState: () => ({ info: { preview: true }, settings: { preview: { rawPdf: false } } }),
    previewActions: {
      togglePdfViewer: async () => {},
      toggleRawPdfDefault: async () => {},
      toggleOfficeViewer: async () => {},
    },
    markdownProvider: { renderMarkdown: () => [], renderCode: () => null },
    patchWindow: () => {},
    onStepHistory: () => {},
    onLocateInFiles: (winId, targetPath) => locateCalls.push({ winId, targetPath }),
  })
  const win = {
    id: 'w1',
    path: 'D:\\work',
    previewOn: true,
    previewPath: 'D:\\work\\sub\\readme.md',
    previewHistory: ['D:\\work\\sub\\readme.md'],
    previewHistoryIndex: 0,
    previewData: { kind: 'text', name: 'readme.md', text: 'hi' },
  }
  fake.reset()
  const tree = { children: panel.PreviewPanel({ win }) }
  const nodes = walk(tree)
  const navPill = nodes.find((n) => n.props && n.props.className === 'fm-preview-nav-pill')
  assert.ok(navPill, 'nav pill renders when previewPath is set even without back/forward history')
  const navBtns = walk(navPill).filter((n) => n.type === 'button')
  const divs = walk(navPill).filter((n) => n.props && n.props.className === 'fm-preview-nav-div')
  assert.equal(navBtns.length, 1)
  assert.equal(navBtns[0].props['data-preview-nav'], 'locate')
  assert.equal(navBtns[0].props.title, '在文件面板中定位：readme.md')
  assert.equal(divs.length, 0)
  const svg = walk(navBtns[0]).find((n) => n.type === 'svg')
  assert.ok(svg, 'locate button renders an SVG icon')

  // Clicking locate invokes onLocateInFiles(win.id, previewPath)
  navBtns[0].props.onClick({ stopPropagation() {} })
  assert.deepEqual(locateCalls, [{ winId: 'w1', targetPath: 'D:\\work\\sub\\readme.md' }])

  // Proximity zone (140x56) and title hover toggle data-visible
  const stage = nodes.find((n) => n.props && n.props.className === 'fm-preview-stage')
  assert.equal(nodes.find((n) => n.props && n.props.className === 'fm-preview-nav-float').props['data-visible'], '0')
  stage.props.onPointerMove({
    clientX: 135,
    clientY: 40,
    currentTarget: { getBoundingClientRect: () => ({ left: 0, top: 0 }) },
  })
  fake.reset()
  const nearNodes = walk({ children: panel.PreviewPanel({ win }) })
  assert.equal(
    nearNodes.find((n) => n.props && n.props.className === 'fm-preview-nav-float').props['data-visible'],
    '1',
  )
  nearNodes.find((n) => n.props && n.props.className === 'fm-preview-head').props.onPointerLeave()
  fake.reset()
  const leftNodes = walk({ children: panel.PreviewPanel({ win }) })
  assert.equal(
    leftNodes.find((n) => n.props && n.props.className === 'fm-preview-nav-float').props['data-visible'],
    '0',
  )
  leftNodes.find((n) => n.props && n.props.className === 'fm-preview-title').props.onPointerEnter()
  fake.reset()
  const titleHoverNodes = walk({ children: panel.PreviewPanel({ win }) })
  assert.equal(
    titleHoverNodes.find((n) => n.props && n.props.className === 'fm-preview-nav-float').props['data-visible'],
    '1',
  )
})

test('PreviewPanel places locate button in the middle of back and forward with correct dividers', () => {
  const fake = createFakeReact()
  const panel = createPreviewPanel({
    h,
    React: fake.api,
    getState: () => ({ info: { preview: true }, settings: { preview: { rawPdf: false } } }),
    previewActions: {
      togglePdfViewer: async () => {},
      toggleRawPdfDefault: async () => {},
      toggleOfficeViewer: async () => {},
    },
    markdownProvider: { renderMarkdown: () => [], renderCode: () => null },
    patchWindow: () => {},
    onStepHistory: () => {},
    onLocateInFiles: () => {},
  })

  // Back + Locate
  fake.reset()
  const backOnly = walk({
    children: panel.PreviewPanel({
      win: {
        id: 'w1',
        previewOn: true,
        previewPath: 'D:\\B.md',
        previewHistory: ['D:\\A.md', 'D:\\B.md'],
        previewHistoryIndex: 1,
        previewData: { kind: 'text', name: 'B.md', text: 'b' },
      },
    }),
  })
  const backPill = backOnly.find((n) => n.props && n.props.className === 'fm-preview-nav-pill')
  assert.deepEqual(
    walk(backPill)
      .filter((n) => n.type === 'button')
      .map((n) => n.props['data-preview-nav']),
    ['back', 'locate'],
  )
  assert.equal(walk(backPill).filter((n) => n.props && n.props.className === 'fm-preview-nav-div').length, 1)

  // Locate + Forward
  fake.reset()
  const fwdOnly = walk({
    children: panel.PreviewPanel({
      win: {
        id: 'w1',
        previewOn: true,
        previewPath: 'D:\\A.md',
        previewHistory: ['D:\\A.md', 'D:\\B.md'],
        previewHistoryIndex: 0,
        previewData: { kind: 'text', name: 'A.md', text: 'a' },
      },
    }),
  })
  const fwdPill = fwdOnly.find((n) => n.props && n.props.className === 'fm-preview-nav-pill')
  assert.deepEqual(
    walk(fwdPill)
      .filter((n) => n.type === 'button')
      .map((n) => n.props['data-preview-nav']),
    ['locate', 'forward'],
  )
  assert.equal(walk(fwdPill).filter((n) => n.props && n.props.className === 'fm-preview-nav-div').length, 1)

  // Back + Locate + Forward
  fake.reset()
  const mid = walk({
    children: panel.PreviewPanel({
      win: {
        id: 'w1',
        previewOn: true,
        previewPath: 'D:\\B.md',
        previewHistory: ['D:\\A.md', 'D:\\B.md', 'D:\\C.md'],
        previewHistoryIndex: 1,
        previewData: { kind: 'text', name: 'B.md', text: 'b' },
      },
    }),
  })
  const midPill = mid.find((n) => n.props && n.props.className === 'fm-preview-nav-pill')
  assert.deepEqual(
    walk(midPill)
      .filter((n) => n.type === 'button')
      .map((n) => n.props['data-preview-nav']),
    ['back', 'locate', 'forward'],
  )
  assert.equal(walk(midPill).filter((n) => n.props && n.props.className === 'fm-preview-nav-div').length, 2)
})

test('scrollFileItemIntoView matches case-insensitive paths and calls smooth center scrollIntoView', () => {
  const scrolled = []
  const fakeBody = {
    querySelectorAll: () => [
      {
        getAttribute: (k) => (k === 'data-fm-flip-key' ? 'D:\\Work\\Other.txt' : null),
        scrollIntoView: (opts) => scrolled.push({ item: 'other', opts }),
      },
      {
        getAttribute: (k) => (k === 'data-fm-flip-key' ? 'D:\\Work\\Target.MD' : null),
        scrollIntoView: (opts) => scrolled.push({ item: 'target', opts }),
      },
    ],
  }
  const ok = scrollFileItemIntoView(fakeBody, 'd:/work/target.md', samePath)
  assert.equal(ok, true)
  assert.deepEqual(scrolled, [{ item: 'target', opts: { behavior: 'smooth', block: 'center', inline: 'nearest' } }])
  assert.equal(scrollFileItemIntoView(fakeBody, 'D:\\Work\\Missing.md', samePath), false)
})

// ===========================================================================
// Feature 2: Desktop layout state & snap-to-grid free placement
// ===========================================================================

test('desktop-layout-state defaults to vertical flow, name asc, dirsFirst=true and persists roundtrip', () => {
  assert.equal(DEFAULT_DESKTOP_LAYOUT.flow, 'vertical')
  assert.equal(DEFAULT_DESKTOP_LAYOUT.sortKey, 'name')
  assert.equal(DEFAULT_DESKTOP_LAYOUT.sortDir, 'asc')
  assert.equal(DEFAULT_DESKTOP_LAYOUT.dirsFirst, true)

  const storage = makeMemoryStorage({ [DESKTOP_LAYOUT_KEY]: '{not-valid-json' })
  const recovered = loadDesktopLayout(storage)
  assert.deepEqual(recovered, {
    flow: 'vertical',
    sortKey: 'name',
    sortDir: 'asc',
    dirsFirst: true,
    stacksEnabled: false,
    positions: {},
  })

  const custom = {
    flow: 'horizontal',
    sortKey: 'mtime',
    sortDir: 'desc',
    dirsFirst: false,
    positions: { 'C:\\Users\\Demo\\Desktop\\A.txt': { col: 3, row: 2 } },
  }
  assert.equal(saveDesktopLayout(storage, custom), true)
  const reloaded = loadDesktopLayout(storage)
  assert.equal(reloaded.flow, 'horizontal')
  assert.equal(reloaded.sortKey, 'mtime')
  assert.equal(reloaded.sortDir, 'desc')
  assert.equal(reloaded.dirsFirst, false)
  assert.deepEqual(reloaded.positions[desktopItemKey('C:\\Users\\Demo\\Desktop\\A.txt')], { col: 3, row: 2 })
})

test('resolveDesktopGrid supports vertical vs horizontal flows, all sort modes, and auto-fills first free slot', () => {
  const entries = [
    { path: 'C:\\Desk\\b.txt', name: 'b.txt', dir: false, size: 300, mtime: 100 },
    { path: 'C:\\Desk\\FolderA', name: 'FolderA', dir: true, size: 0, mtime: 500 },
    { path: 'C:\\Desk\\a.md', name: 'a.md', dir: false, size: 100, mtime: 900 },
    { path: 'C:\\Desk\\c.png', name: 'c.png', dir: false, size: 200, mtime: 300 },
  ]
  // Vertical with 2 rows: col 0 has FolderA (0,0), a.md (0,1); col 1 has b.txt (1,0), c.png (1,1)
  const vRes = resolveDesktopGrid(entries, DEFAULT_DESKTOP_LAYOUT, { cols: 4, rows: 2 })
  assert.deepEqual(
    vRes.items.map((x) => [x.entry.name, x.col, x.row]),
    [
      ['FolderA', 0, 0],
      ['a.md', 0, 1],
      ['b.txt', 1, 0],
      ['c.png', 1, 1],
    ],
  )

  // Horizontal with 2 cols: row 0 has FolderA (0,0), a.md (1,0); row 1 has b.txt (0,1), c.png (1,1)
  const hRes = resolveDesktopGrid(entries, { flow: 'horizontal' }, { cols: 2, rows: 4 })
  assert.deepEqual(
    hRes.items.map((x) => [x.entry.name, x.col, x.row]),
    [
      ['FolderA', 0, 0],
      ['a.md', 1, 0],
      ['b.txt', 0, 1],
      ['c.png', 1, 1],
    ],
  )

  // Sort by mtime desc with dirsFirst=false: a.md (900), FolderA (500), c.png (300), b.txt (100)
  const mtimeRes = resolveDesktopGrid(
    entries,
    { flow: 'vertical', sortKey: 'mtime', sortDir: 'desc', dirsFirst: false },
    { cols: 4, rows: 4 },
  )
  assert.deepEqual(
    mtimeRes.orderedEntries.map((e) => e.name),
    ['a.md', 'FolderA', 'c.png', 'b.txt'],
  )

  // Sort by size asc with dirsFirst=true: FolderA, a.md (100), c.png (200), b.txt (300)
  const sizeRes = resolveDesktopGrid(
    entries,
    { flow: 'vertical', sortKey: 'size', sortDir: 'asc', dirsFirst: true },
    { cols: 4, rows: 4 },
  )
  assert.deepEqual(
    sizeRes.orderedEntries.map((e) => e.name),
    ['FolderA', 'a.md', 'c.png', 'b.txt'],
  )

  // Newly added file fills first free cell when FolderA is pinned at (0,0) and a.md moved to (0,2), leaving (0,1) free
  const withHole = resolveDesktopGrid(
    entries.slice(0, 3),
    {
      flow: 'vertical',
      positions: {
        [desktopItemKey('C:\\Desk\\FolderA')]: { col: 0, row: 0 },
        [desktopItemKey('C:\\Desk\\a.md')]: { col: 0, row: 2 },
      },
    },
    { cols: 4, rows: 4 },
  )
  assert.deepEqual(withHole.byKey.get(desktopItemKey('C:\\Desk\\b.txt')), {
    entry: entries[0],
    key: desktopItemKey('C:\\Desk\\b.txt'),
    col: 0,
    row: 1,
  })
})

test('rearrangeDesktopLayout resets custom positions even when re-selecting the current flow', () => {
  const dirty = {
    flow: 'vertical',
    sortKey: 'name',
    sortDir: 'asc',
    dirsFirst: true,
    positions: { 'c:\\desk\\a.txt': { col: 5, row: 3 } },
  }
  const rearranged = rearrangeDesktopLayout(dirty, { flow: 'vertical' })
  assert.deepEqual(rearranged.positions, {})
  assert.equal(rearranged.flow, 'vertical')
})

test('moveDesktopItemsToCell keeps stationary icons pinned, preserves multi-select offsets, and avoids collisions', () => {
  const entries = [
    { path: 'C:\\Desk\\a.txt', name: 'a.txt', dir: false },
    { path: 'C:\\Desk\\b.txt', name: 'b.txt', dir: false },
    { path: 'C:\\Desk\\c.txt', name: 'c.txt', dir: false },
  ]
  const gridSize = { cols: 6, rows: 5 }
  // Initially: a(0,0), b(0,1), c(0,2). Drag b & c so b lands on (3,1) -> c lands on (3,2), a stays pinned at (0,0)!
  const moved = moveDesktopItemsToCell(entries, DEFAULT_DESKTOP_LAYOUT, {
    paths: ['C:\\Desk\\b.txt', 'C:\\Desk\\c.txt'],
    anchorPath: 'C:\\Desk\\b.txt',
    targetCol: 3,
    targetRow: 1,
    gridSize,
  })
  assert.deepEqual(moved.positions[desktopItemKey('C:\\Desk\\a.txt')], { col: 0, row: 0 })
  assert.deepEqual(moved.positions[desktopItemKey('C:\\Desk\\b.txt')], { col: 3, row: 1 })
  assert.deepEqual(moved.positions[desktopItemKey('C:\\Desk\\c.txt')], { col: 3, row: 2 })

  // Dragging a.txt onto occupied (3,1) snaps to nearest unoccupied cell (never overlaps b or c)
  const collided = moveDesktopItemsToCell(entries, moved, {
    paths: ['C:\\Desk\\a.txt'],
    anchorPath: 'C:\\Desk\\a.txt',
    targetCol: 3,
    targetRow: 1,
    gridSize,
  })
  const coords = Object.values(collided.positions).map((p) => p.col + ',' + p.row)
  assert.equal(new Set(coords).size, 3, 'all 3 items occupy distinct cells')
  assert.deepEqual(collided.positions[desktopItemKey('C:\\Desk\\b.txt')], { col: 3, row: 1 })
  assert.deepEqual(collided.positions[desktopItemKey('C:\\Desk\\c.txt')], { col: 3, row: 2 })

  // Clamping negative target delta in multi-select keeps relative shape intact
  const clamped = moveDesktopItemsToCell(entries, moved, {
    paths: ['C:\\Desk\\b.txt', 'C:\\Desk\\c.txt'],
    anchorPath: 'C:\\Desk\\c.txt',
    targetCol: 0,
    targetRow: 0,
    gridSize,
  })
  assert.ok(clamped.positions[desktopItemKey('C:\\Desk\\b.txt')].row >= 0)
  assert.ok(clamped.positions[desktopItemKey('C:\\Desk\\c.txt')].row >= 0)
  assert.notEqual(
    clamped.positions[desktopItemKey('C:\\Desk\\b.txt')].col +
      ',' +
      clamped.positions[desktopItemKey('C:\\Desk\\b.txt')].row,
    clamped.positions[desktopItemKey('C:\\Desk\\c.txt')].col +
      ',' +
      clamped.positions[desktopItemKey('C:\\Desk\\c.txt')].row,
  )
})

test('remapDesktopPositions preserves cell on rename, drops on move-out, and pruneDesktopPositions cleans deleted', () => {
  const layout = {
    flow: 'vertical',
    positions: {
      [desktopItemKey('C:\\Desk\\old.txt')]: { col: 4, row: 2 },
      [desktopItemKey('C:\\Desk\\stay.txt')]: { col: 1, row: 1 },
    },
  }
  const renamed = remapDesktopPositions(layout, [{ from: 'C:\\Desk\\old.txt', to: 'C:\\Desk\\new.txt' }], 'C:\\Desk')
  assert.equal(renamed.changed, true)
  assert.equal(renamed.layout.positions[desktopItemKey('C:\\Desk\\old.txt')], undefined)
  assert.deepEqual(renamed.layout.positions[desktopItemKey('C:\\Desk\\new.txt')], { col: 4, row: 2 })

  const movedOut = remapDesktopPositions(
    renamed.layout,
    [{ from: 'C:\\Desk\\new.txt', to: 'C:\\Desk\\SubFolder\\new.txt' }],
    'C:\\Desk',
  )
  assert.equal(movedOut.changed, true)
  assert.equal(movedOut.layout.positions[desktopItemKey('C:\\Desk\\new.txt')], undefined)
  assert.deepEqual(movedOut.layout.positions[desktopItemKey('C:\\Desk\\stay.txt')], { col: 1, row: 1 })

  const pruned = pruneDesktopPositions(movedOut.layout, ['C:\\Desk\\stay.txt'])
  assert.equal(pruned.changed, true)
  assert.deepEqual(pruned.layout.positions, {})
})

test('placeIncomingDesktopEntries pins external drop near target cell without shifting existing icons', () => {
  const entries = [
    { path: 'C:\\Desk\\existing.txt', name: 'existing.txt', dir: false },
    { path: 'C:\\Desk\\dropped.txt', name: 'dropped.txt', dir: false },
  ]
  const next = placeIncomingDesktopEntries(entries, DEFAULT_DESKTOP_LAYOUT, {
    newPaths: ['C:\\Desk\\dropped.txt'],
    targetCol: 4,
    targetRow: 2,
    gridSize: { cols: 8, rows: 5 },
  })
  assert.deepEqual(next.positions[desktopItemKey('C:\\Desk\\existing.txt')], { col: 0, row: 0 })
  assert.deepEqual(next.positions[desktopItemKey('C:\\Desk\\dropped.txt')], { col: 4, row: 2 })
})

test('pointToDesktopCell & desktopGridCapacity compute accurate grid coordinates', () => {
  assert.deepEqual(desktopGridCapacity(380, 260), { cols: 4, rows: 2 })
  assert.deepEqual(pointToDesktopCell(16 + 84 * 2 + 10, 16 + 108 * 1 + 10, { left: 0, top: 0 }), {
    col: 2,
    row: 1,
  })
  // With grabOffset near bottom-right of icon, dropping centers the icon cleanly
  assert.deepEqual(
    pointToDesktopCell(16 + 84 * 2 + 70, 16 + 108 * 1 + 90, { left: 0, top: 0 }, 0, 0, { x: 70, y: 90 }),
    { col: 2, row: 1 },
  )
  assert.deepEqual(findFirstFreeCell(new Set(['0,0', '0,1']), 'vertical', { cols: 3, rows: 2 }), { col: 1, row: 0 })
  assert.deepEqual(findNearestFreeCell(0, 0, new Set(['0,0']), 'vertical', { cols: 3, rows: 2 }), { col: 0, row: 1 })
})

// ===========================================================================
// Feature 2: Desktop blank context menu & Drag/Rename integration
// ===========================================================================

test('desktop blank context menu exposes arrange and sort submenus only on desktop', () => {
  let layout = sanitizeDesktopLayout(null)
  const state = {
    info: { ai: true, preview: true },
    desktop: { path: 'C:\\Desk' },
    windows: [{ id: 'w1', path: 'D:\\work', kind: 'folder' }],
    selection: [],
    clipboard: null,
    history: { undo: 0, redo: 0 },
  }
  const desktopLayoutActions = {
    getLayout: () => layout,
    setFlow: (flow) => {
      layout = rearrangeDesktopLayout(layout, { flow })
    },
    setSort: (key) => {
      const nextDir = key === layout.sortKey && layout.sortDir === 'asc' ? 'desc' : 'asc'
      layout = rearrangeDesktopLayout(layout, { sortKey: key, sortDir: nextDir })
    },
    toggleDirsFirst: () => {
      layout = rearrangeDesktopLayout(layout, { dirsFirst: !layout.dirsFirst })
    },
  }
  const registry = createContextMenuRegistry({ getState: () => state, patch: () => {} })
  const menus = createMenus({
    getState: () => state,
    patch: () => {},
    rpc: async () => ({}),
    t: (k) =>
      ({
        arrangeIcons: '排列方式',
        verticalLayout: '纵向排版',
        horizontalLayout: '横向排版',
        sortBy: '排序方式',
        name: '名称',
        modified: '修改时间',
        size: '大小',
        type: '类型',
        dirsFirst: '目录永远置顶',
        refresh: '刷新',
        wallpaper: '壁纸',
      })[k] || k,
    setTip: () => {},
    describeError: String,
    baseName,
    dirName,
    refreshPath: () => {},
    refreshHistoryState: () => {},
    selection: { getSelection: () => [], ensureSelected: () => {}, selectOnly: () => {} },
    clipboard: { copySelection: () => {}, pasteInto: () => {} },
    mutations: {},
    addAiReferences: () => {},
    focusWindowInput: () => {},
    showAiPanel: () => {},
    panelDefs: PANEL_DEFS,
    windowById: () => null,
    openWindow: () => {},
    navigateWindow: () => {},
    togglePreview: () => {},
    undoLast: async () => {},
    redoLast: async () => {},
    cycleWallpaper: () => {},
    contextMenu: registry,
    desktopLayoutActions,
  })

  const winBlank = menus.blankMenuItems('D:\\work', { window: state.windows[0] })
  assert.ok(!winBlank.some((i) => i.id === 'blank.desktop-arrange' || i.id === 'blank.desktop-sort'))

  const deskBlank = menus.blankMenuItems('C:\\Desk', { desktop: true })
  const arrangeItem = deskBlank.find((i) => i.id === 'blank.desktop-arrange')
  const sortItem = deskBlank.find((i) => i.id === 'blank.desktop-sort')
  assert.ok(arrangeItem && arrangeItem.label === '排列方式')
  assert.ok(sortItem && sortItem.label === '排序方式')
  assert.deepEqual(
    arrangeItem.children.map((c) => c.label),
    ['✓ 纵向排版', '横向排版'],
  )
  assert.deepEqual(
    sortItem.children.map((c) => (c.separator ? '---' : c.label)),
    ['✓ 名称 ↑', '修改时间', '大小', '类型', '---', '✓ 目录永远置顶'],
  )

  // Switch to horizontal -> clears positions & updates checkmark
  layout = Object.assign({}, layout, { positions: { 'c:\\desk\\a.txt': { col: 2, row: 2 } } })
  arrangeItem.children.find((c) => c.id === 'desktop.arrange.horizontal').onClick()
  assert.equal(layout.flow, 'horizontal')
  assert.deepEqual(layout.positions, {})

  // Click name sort -> toggles desc; click mtime -> switches to mtime asc
  sortItem.children.find((c) => c.id === 'desktop.sort.name').onClick()
  assert.equal(layout.sortKey, 'name')
  assert.equal(layout.sortDir, 'desc')
  const deskBlank2 = menus.blankMenuItems('C:\\Desk', { desktop: true })
  const sortItem2 = deskBlank2.find((i) => i.id === 'blank.desktop-sort')
  assert.equal(sortItem2.children.find((c) => c.id === 'desktop.sort.name').label, '✓ 名称 ↓')
  sortItem2.children.find((c) => c.id === 'desktop.sort.mtime').onClick()
  assert.equal(layout.sortKey, 'mtime')
  assert.equal(layout.sortDir, 'asc')
  sortItem2.children.find((c) => c.id === 'desktop.sort.dirs-first').onClick()
  assert.equal(layout.dirsFirst, false)
})

test('Desktop grid coordinates, EntryItem rename preservation, and folder-drop vs free-placement separation', () => {
  const fake = createFakeReact()
  const droppedInto = []
  const movedDesktop = []
  const state = {
    active: true,
    loading: false,
    error: null,
    info: { desktop: 'C:\\Desk', drives: [] },
    desktop: {
      path: 'C:\\Desk',
      entries: [
        { path: 'C:\\Desk\\FolderA', name: 'FolderA', dir: true },
        { path: 'C:\\Desk\\FolderB', name: 'FolderB', dir: true },
        { path: 'C:\\Desk\\note.txt', name: 'note.txt', dir: false },
      ],
    },
    desktopSelection: ['C:\\Desk\\FolderA'],
    desktopAnchor: 'C:\\Desk\\FolderA',
    desktopLayout: {
      flow: 'vertical',
      sortKey: 'name',
      sortDir: 'asc',
      dirsFirst: true,
      positions: {
        [desktopItemKey('C:\\Desk\\FolderA')]: { col: 0, row: 0 },
        [desktopItemKey('C:\\Desk\\FolderB')]: { col: 2, row: 0 },
        [desktopItemKey('C:\\Desk\\note.txt')]: { col: 0, row: 1 },
      },
    },
    windows: [],
    selection: ['C:\\Desk\\FolderA'],
    focusId: 'desktop',
    renaming: { path: 'C:\\Desk\\note.txt', value: 'note.txt' },
    workspaces: [],
    toasts: [],
  }
  const drag = createDragService({
    getState: () => state,
    samePath,
    dirName,
    clipboard: {
      dropPathsOn: (paths, dest) => droppedInto.push({ paths, dest }),
    },
  })
  const entryItemMod = createEntryItem({
    h,
    getState: () => state,
    patch: (next) => Object.assign(state, next),
    icons: { attachIcon: () => {} },
    glyphFor: (e) => (e && e.dir ? '📁' : '📄'),
    selection: {
      getSelection: () => state.desktopSelection,
      getAnchor: () => state.desktopAnchor,
      ensureSelected: () => {},
      selectOnly: () => {},
      clearSelection: () => {},
    },
    drag,
    mutations: { commitRename: async () => {}, cancelRename: () => {} },
  })
  const desktopMod = createDesktop({
    h,
    React: fake.api,
    useStore: () => state,
    getState: () => state,
    patch: (next) => Object.assign(state, next),
    trace: () => {},
    boot: () => {},
    t: (k) => k,
    textCommands: { textFieldOf: () => null, textMenuItems: () => [] },
    menus: { openEntry: () => {}, entryMenuItems: () => [], blankMenuItems: () => [] },
    WALLPAPERS: 3,
    SHARED_CSS,
    DESKTOP_CSS,
    TOAST_CSS: '',
    DROP_CSS: '',
    toggleDebug: () => {},
    cycleWallpaper: () => {},
    closeDesktop: () => {},
    openTrashWindow: () => {},
    openWindow: () => {},
    marquee: { start: () => {}, consumeSuppressedClick: () => false },
    drag,
    mutations: { commitRename: async () => {} },
    selection: {
      getSelection: () => state.desktopSelection,
      getAnchor: () => state.desktopAnchor,
      clearSelection: () => {},
    },
    entryItem: entryItemMod,
    windowFrame: { WindowFrame: () => null },
    workspacePanel: { WorkspacePanel: () => null, WorkspaceTopbarButton: () => null },
    workspaceManager: { WorkspaceManager: () => null },
    toggleWorkspaceManager: () => {},
    toggleWorkspaceManagerTheme: () => {},
    uiDialogs: { ContextMenu: () => null, DialogHost: () => null },
    onMoveDesktopItems: (payload) => movedDesktop.push(payload),
  })

  fake.reset()
  const deskTree = desktopMod.Desktop({})
  const canvasNode = walk(deskTree).find((n) => n.props && n.props.className === 'fm-canvas')
  const gridNode = walk(deskTree).find((n) => n.props && n.props.className === 'fm-grid')
  const renderedEntries = gridNode.children.map((el) => entryItemMod.EntryItem(el.props))
  const noteNode = renderedEntries.find((n) => n.props['data-fm-flip-key'] === 'C:\\Desk\\note.txt')
  const folderANode = renderedEntries.find((n) => n.props['data-fm-flip-key'] === 'C:\\Desk\\FolderA')
  const folderBNode = renderedEntries.find((n) => n.props['data-fm-flip-key'] === 'C:\\Desk\\FolderB')

  assert.deepEqual(noteNode.props.style, { gridColumnStart: 1, gridRowStart: 2 }, 'renaming item preserves grid cell')
  assert.deepEqual(folderBNode.props.style, { gridColumnStart: 3, gridRowStart: 1 })
  assert.equal(folderBNode.props['data-fm-dir'], '1')

  // Start dragging FolderA
  drag.start(
    {
      clientX: 40,
      clientY: 40,
      currentTarget: {
        getAttribute: (k) => (k === 'data-fm-flip-key' ? 'C:\\Desk\\FolderA' : null),
        getBoundingClientRect: () => ({ left: 16, top: 16, width: 80, height: 104 }),
        closest: () => null,
      },
      dataTransfer: { setData() {}, effectAllowed: '' },
    },
    'desktop',
  )

  // 1) Dragging over FolderB (unselected folder): stops propagation & drops INTO FolderB
  let folderBStopped = false
  let folderBPrevented = false
  folderBNode.props.onDragOver({
    currentTarget: { classList: { add() {}, remove() {} }, getBoundingClientRect: () => ({ left: 0, top: 0 }) },
    dataTransfer: { dropEffect: '' },
    ctrlKey: false,
    stopPropagation() {
      folderBStopped = true
    },
    preventDefault() {
      folderBPrevented = true
    },
  })
  assert.equal(folderBStopped, true)
  assert.equal(folderBPrevented, true)

  folderBNode.props.onDrop({
    currentTarget: { classList: { add() {}, remove() {} } },
    ctrlKey: false,
    stopPropagation() {},
    preventDefault() {},
  })
  assert.equal(droppedInto.length, 1)
  assert.equal(droppedInto[0].dest, 'C:\\Desk\\FolderB')
  assert.equal(movedDesktop.length, 0)

  // 2) Re-start dragging FolderA and drag over self-folder / blank desktop -> bubbles to canvas & moves position
  const stdZoom = gridZoomMetrics(1)
  const stdPitchX = stdZoom.cellW + 4
  const stdPitchY = stdZoom.cellH + 4
  drag.start(
    {
      clientX: 40,
      clientY: 40,
      currentTarget: {
        getAttribute: (k) => (k === 'data-fm-flip-key' ? 'C:\\Desk\\FolderA' : null),
        getBoundingClientRect: () => ({ left: 16, top: 16, width: stdZoom.cellW, height: stdZoom.cellH }),
        closest: () => null,
      },
      dataTransfer: { setData() {}, effectAllowed: '' },
    },
    'desktop',
  )

  let selfStopped = false
  folderANode.props.onDragOver({
    currentTarget: { classList: { add() {}, remove() {} } },
    dataTransfer: { dropEffect: '' },
    stopPropagation() {
      selfStopped = true
    },
    preventDefault() {},
  })
  assert.equal(selfStopped, false, 'dragging over self-folder does NOT stopPropagation so canvas receives dragover')

  let canvasDropEffect = ''
  const dt = { dropEffect: '' }
  canvasNode.props.onDragOver({
    clientX: 16 + stdPitchX * 4 + 24,
    clientY: 16 + stdPitchY * 2 + 24,
    target: { closest: () => null },
    currentTarget: { getBoundingClientRect: () => ({ left: 0, top: 0 }) },
    dataTransfer: dt,
    preventDefault() {},
  })
  canvasDropEffect = dt.dropEffect
  assert.equal(canvasDropEffect, 'move')

  canvasNode.props.onDrop({
    clientX: 16 + stdPitchX * 4 + 24,
    clientY: 16 + stdPitchY * 2 + 24,
    target: { closest: () => null },
    currentTarget: { getBoundingClientRect: () => ({ left: 0, top: 0 }) },
    preventDefault() {},
    stopPropagation() {},
  })
  assert.equal(droppedInto.length, 1, 'free desktop drop must NOT invoke clipboard.dropPathsOn')
  assert.equal(movedDesktop.length, 1)
  assert.deepEqual(movedDesktop[0].paths, ['C:\\Desk\\FolderA'])
  assert.equal(movedDesktop[0].targetCol, 4)
  assert.equal(movedDesktop[0].targetRow, 2)
  assert.ok(DESKTOP_CSS.includes('grid-auto-columns:80px'))
  assert.ok(DESKTOP_CSS.includes('.fm-desktop-drop-cell'))
})

test('Desktop zoom updates grid capacity, bottom-edge drop coordinates, reflows out-of-band icons rightward, and scales CSS cells', () => {
  const compact = GRID_ZOOM_LEVELS[0]
  const large = GRID_ZOOM_LEVELS[2]
  const xlarge = GRID_ZOOM_LEVELS[3]

  // 1. Capacity adapts to zoomed cellW/cellH: larger icons wrap rightward after fewer rows instead of scrolling down
  const capCompact = desktopGridCapacity(1200, 760, compact)
  const capLarge = desktopGridCapacity(1200, 760, large)
  const capXLarge = desktopGridCapacity(1200, 760, xlarge)
  assert.ok(capCompact.rows > capLarge.rows && capLarge.rows > capXLarge.rows, 'rows decrease as icon size increases')
  assert.equal(capCompact.rows, Math.floor((760 - 32 + 4) / (compact.cellH + 4)))
  assert.equal(capXLarge.rows, Math.floor((760 - 32 + 4) / (xlarge.cellH + 4)))

  // 2. Drop coordinates at bottom of desktop canvas map accurately under compact & xlarge zoom (no unreachable blank strip)
  const bottomCompact = pointToDesktopCell(
    16 + 10,
    16 + (compact.cellH + 4) * 7 + 10,
    { left: 0, top: 0 },
    0,
    0,
    null,
    compact,
  )
  assert.deepEqual(bottomCompact, { col: 0, row: 7 })
  const bottomXLarge = pointToDesktopCell(
    16 + (xlarge.cellW + 4) * 2 + 20,
    16 + (xlarge.cellH + 4) * 4 + 20,
    { left: 0, top: 0 },
    0,
    0,
    null,
    xlarge,
  )
  assert.deepEqual(bottomXLarge, { col: 2, row: 4 })

  // 3. Reflow wraps out-of-band saved positions into free right columns when zooming up, keeping in-band pins intact
  const entries = Array.from({ length: 7 }, (_, i) => ({
    path: `C:\\Desk\\item${i}.txt`,
    name: `item${i}.txt`,
    dir: false,
  }))
  const oldPositions = {}
  entries.forEach((entry, i) => {
    oldPositions[desktopItemKey(entry.path)] = { col: 0, row: i }
  })
  const reflowed = reflowOutOfBandDesktopPositions(
    entries,
    { flow: 'vertical', positions: oldPositions },
    { cols: 8, rows: 4 },
  )
  assert.equal(reflowed.changed, true)
  // Rows 0..3 stay pinned in col 0; rows 4..6 wrap rightward into col 1 rows 0..2
  for (let i = 0; i < 4; i += 1) {
    assert.deepEqual(reflowed.layout.positions[desktopItemKey(entries[i].path)], { col: 0, row: i })
  }
  for (let i = 4; i < 7; i += 1) {
    const pos = reflowed.layout.positions[desktopItemKey(entries[i].path)]
    assert.ok(pos.row < 4 && pos.col >= 1, 'overflowing row wraps rightward into visible viewport band')
  }

  // 4. CSS cells & drop indicator follow --fm-cell-w / --fm-cell-h variables
  assert.ok(
    DESKTOP_CSS.includes('.fm-desktop-drop-cell{width:var(--fm-cell-w,80px);height:var(--fm-cell-h,104px)'),
    '.fm-desktop-drop-cell tracks zoomed cell dimensions',
  )
  assert.ok(
    DESKTOP_CSS.includes('.fm-stack-item{width:var(--fm-cell-w,80px);height:var(--fm-cell-h,104px)'),
    '.fm-stack-item tracks zoomed cell dimensions',
  )
  assert.ok(
    DESKTOP_CSS.includes(
      '.fm-stack-pile{position:relative;width:var(--fm-ico-box,46px);height:var(--fm-ico-box,46px);',
    ),
    '.fm-stack-pile tracks zoomed --fm-ico-box dimensions',
  )
  assert.ok(
    DESKTOP_CSS.includes(
      '.fm-stack-card{position:absolute;width:calc(var(--fm-ico-box,46px) * .74);height:calc(var(--fm-ico-box,46px) * .83);',
    ),
    '.fm-stack-card scales proportionally with --fm-ico-box',
  )
  assert.ok(
    DESKTOP_CSS.includes(
      '.fm-stack-card.c-front .fm-thumb,.fm-stack-card.c-front img,.fm-stack-card.c-front svg{width:calc(var(--fm-ico-box,46px) * .61);height:calc(var(--fm-ico-box,46px) * .61);',
    ),
    '.fm-stack-card lead icon/thumbnail scales proportionally with --fm-ico-box',
  )
  assert.ok(
    SHARED_CSS.includes(
      '.fm-grid .fm-item:not(.fm-list-item){width:var(--fm-cell-w,80px);height:var(--fm-cell-h,104px)',
    ),
    '.fm-grid .fm-item tracks both zoomed width and height',
  )
})

console.log('preview-locate-and-desktop-layout unit: ' + passed + ' tests passed')
