// Unit tests for macOS P1 post-review polish fixes:
//   1. Sidebar SVG icons (zero text overlap like 'drive'/'desktop'/'ws').
//   2. Sidebar group collapse + star-favorites (starred items stay visible when collapsed,
//      sorted first within section, persisted via localStorage).
//   3. Scoped context menus for Sidebar items/blank, Titlebar, Breadcrumb segments/blank,
//      Toolbar suppression + Back/Forward history dropdown queue, and drive-root workspace guard.
//   4. Clicking a Desktop or background-window EntryItem shifts focus without blocking pointerdown.
//   5. Toolbar removes '已选 N' pill (keeps compact trash button) and Breadcrumb count shows '已选 N / M 项'.
import { strict as assert } from 'node:assert'

let passed = 0
let failed = 0
const tests = []
function test(name, fn) {
  tests.push({ name, fn })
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

function textOf(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node.children)) return node.children.map(textOf).join('')
  return ''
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
    },
  }
}

function makeMemoryStorage() {
  const map = new Map()
  return {
    getItem(key) {
      return map.has(key) ? map.get(key) : null
    },
    setItem(key, value) {
      map.set(key, String(value))
    },
  }
}

function makeFrameTestHarness(overrides = {}) {
  const fake = createFakeReact()
  const menusOpened = []
  const jumpedHistory = []
  const navCalls = []
  const openWinCalls = []
  const starredCalls = []
  const collapsedCalls = []
  const trashed = []
  const patches = []
  const winPatches = []

  const state = Object.assign(
    {
      focusId: 'w1',
      wmTheme: 'glass',
      showHidden: false,
      selection: [],
      info: {
        ai: true,
        preview: true,
        prism: false,
        toaster: false,
        desktop: 'C:\\Users\\Demo\\Desktop',
        home: 'C:\\Users\\Demo',
        downloads: 'C:\\Users\\Demo\\Downloads',
        documents: 'C:\\Users\\Demo\\Documents',
        drives: [
          { name: 'C:', path: 'C:\\' },
          { name: 'D:', path: 'D:\\' },
        ],
      },
      workspaces: [
        { id: 'ws-a', title: 'Alpha', path: 'D:\\Alpha' },
        { id: 'ws-b', title: 'Beta', path: 'D:\\Beta' },
      ],
      sidebarPrefs: { collapsed: {}, starred: ['d:\\beta'] },
    },
    overrides.state || {},
  )

  const win = Object.assign(
    {
      id: 'w1',
      kind: 'folder',
      path: 'D:\\Alpha\\sub',
      title: 'sub',
      parent: 'D:\\Alpha',
      x: 10,
      y: 10,
      w: 560,
      h: 420,
      sidebarExpanded: true,
      entries: [
        { name: 'one.txt', path: 'D:\\Alpha\\sub\\one.txt', dir: false },
        { name: 'two.md', path: 'D:\\Alpha\\sub\\two.md', dir: false },
        { name: 'three.js', path: 'D:\\Alpha\\sub\\three.js', dir: false },
      ],
      history: ['D:\\', 'D:\\Alpha', 'D:\\Alpha\\sub', 'D:\\Alpha\\sub\\deep'],
      historyIndex: 2,
    },
    overrides.win || {},
  )

  return {
    fake,
    state,
    win,
    menusOpened,
    jumpedHistory,
    navCalls,
    openWinCalls,
    starredCalls,
    collapsedCalls,
    trashed,
    patches,
    winPatches,
    async render() {
      const { createWindowFrame } = await import('../src/windows/frame.js')
      const { createWorkspaceFolders } = await import('../src/files/workspace-folders.js')
      const frame = createWindowFrame({
        h,
        React: fake.api,
        getState: () => state,
        patch: (next) => {
          patches.push(next)
          if (next && next.menu) menusOpened.push(next.menu)
        },
        patchWindow: (id, next) => winPatches.push({ id, next }),
        patchWindowAi: () => {},
        runtime: {
          stateWindow: () => ({
            panelOrder: ['ai', 'files', 'preview'],
            panels: {
              ai: { hidden: true, units: [] },
              files: { hidden: false, units: [{}] },
              preview: { hidden: true, units: [] },
            },
          }),
          layoutOf: () => ({
            order: ['files'],
            widths: { files: 540 },
            panelMin: { files: 280 },
            aiUnits: [],
          }),
          unitsOfWindow: () => [],
          activeUnitOf: () => null,
        },
        panelActions: { togglePanel: () => {} },
        windowById: () => win,
        t: (k) => k,
        bodyNodes: new Map(),
        inputNodes: new Map(),
        scrollMemory: new Map(),
        textCommands: { textFieldOf: () => null, textMenuItems: () => [] },
        loadTrash: () => {},
        menus: {
          openEntry: () => {},
          entryMenuItems: () => [],
          blankMenuItems: () => [],
          openDirectoryInFileManager: () => {},
          openTerminalHere: () => {},
        },
        bringToFront: () => {},
        drag: { blocked: () => false, isEmpty: () => true, hideTip: () => {}, clearTarget: () => {} },
        windowDrag: { onHeadDown: () => {}, onGripDown: () => {} },
        aiOptions: {
          modelMenuItems: () => [],
          effortMenuItems: () => [],
          permissionMenuItems: () => [],
          modelLabelOf: () => 'Model',
          effortLabelOf: () => '',
          permissionLabelOf: () => 'Default',
          effectiveModelValue: () => '',
        },
        canStep: (hist, idx, delta) => {
          const next = idx + delta
          return Array.isArray(hist) && next >= 0 && next < hist.length
        },
        stepHistory: () => {},
        jumpHistoryIndex: (id, idx) => jumpedHistory.push({ id, idx }),
        navigateWindow: (id, target) => navCalls.push({ id, target }),
        openWindow: (target) => openWinCalls.push(target),
        loadWindow: () => {},
        togglePreview: () => {},
        toggleMaximize: () => {},
        closeWindow: () => {},
        trashBody: { TrashBody: () => null },
        aiUnitView: { AiUnitView: () => null },
        startSplit: { startPanelSplit: () => {}, startUnitSplit: () => {} },
        marquee: { start: () => {}, consumeSuppressedClick: () => false },
        mutations: {
          commitRename: async () => {},
          trashSelection: (sid) => trashed.push(sid),
        },
        selection: {
          getSelection: () => (Array.isArray(overrides.selected) ? overrides.selected : []),
          clearSelection: () => {},
        },
        entryItem: { EntryItem: (p) => h('div', { className: 'fm-item-stub', 'data-path': p.entry.path }) },
        fileList: { ListView: () => null, sortEntries: (list) => list.slice(), sortOptions: [] },
        previewPanel: { PreviewPanel: () => null, isPreviewWrapped: () => false },
        sessionTabs: { SessionTabs: () => null },
        icons: {},
        references: { add: () => {} },
        viewState: {},
        setTip: () => {},
        setWindowInput: () => {},
        submitWindowInput: () => {},
        copyText: () => Promise.resolve(true),
        workspaceFolders: createWorkspaceFolders({ getState: () => state }),
        workspaceActions: {
          createWorkspaceAtPath: () => {},
          promptRenameWorkspace: () => {},
          removeWorkspace: () => {},
        },
        onToggleSidebarCollapse: (secId) => collapsedCalls.push(secId),
        onSetAllSidebarCollapsed: (val) => collapsedCalls.push(val ? 'ALL_CLOSE' : 'ALL_OPEN'),
        onToggleSidebarStar: (p) => starredCalls.push(p),
      })
      fake.reset()
      return frame.WindowFrame({ win })
    },
  }
}

// ===========================================================================
// 1. Sidebar preferences (collapse + star keeping starred visible + storage)
// ===========================================================================

test('Polish-1: sidebar-prefs sorts starred first, keeps starred visible when section collapsed, and persists', async () => {
  const prefsMod = await import('../src/files/sidebar-prefs.js')
  const { buildSidebarSections } = await import('../src/files/breadcrumbs.js')

  const storage = makeMemoryStorage()
  let prefs = prefsMod.loadSidebarPrefs(storage)
  assert.deepEqual(prefs, prefsMod.DEFAULT_SIDEBAR_PREFS)

  prefs = prefsMod.toggleSidebarStar(prefs, 'D:\\Beta\\')
  prefs = prefsMod.toggleSidebarCollapsed(prefs, 'workspaces')
  prefsMod.saveSidebarPrefs(storage, prefs)
  const reloaded = prefsMod.loadSidebarPrefs(storage)
  assert.equal(reloaded.collapsed.workspaces, true)
  assert.ok(reloaded.starred.includes('d:\\beta'))

  const raw = buildSidebarSections(
    {
      desktop: 'C:\\Users\\Demo\\Desktop',
      drives: [{ name: 'C:', path: 'C:\\' }],
    },
    [
      { id: 'ws-a', title: 'Alpha', path: 'D:\\Alpha' },
      { id: 'ws-b', title: 'Beta', path: 'D:\\Beta' },
      { id: 'ws-c', title: 'Gamma', path: 'D:\\Gamma' },
    ],
  )
  const applied = prefsMod.applySidebarPrefsToSections(raw, reloaded)
  const wsSec = applied.find((s) => s.id === 'workspaces')
  assert.equal(wsSec.collapsed, true)
  assert.equal(wsSec.totalCount, 3)
  assert.equal(wsSec.hiddenCount, 2)
  assert.deepEqual(
    wsSec.items.map((it) => it.label),
    ['Beta'],
    'collapsed section must still display starred items',
  )
  assert.equal(wsSec.items[0].starred, true)

  const expanded = prefsMod.applySidebarPrefsToSections(raw, prefsMod.toggleSidebarCollapsed(reloaded, 'workspaces'))
  const wsExpanded = expanded.find((s) => s.id === 'workspaces')
  assert.deepEqual(
    wsExpanded.items.map((it) => it.label),
    ['Beta', 'Alpha', 'Gamma'],
    'expanded section sorts starred items to top',
  )
})

// ===========================================================================
// 2. Sidebar SVG icons (no literal 'drive'/'desktop'/'ws' text overlap)
// ===========================================================================

test('Polish-2: WindowFrame sidebar renders crisp SVG icons and hover star toggle without literal icon keys', async () => {
  const harness = makeFrameTestHarness()
  const tree = await harness.render()
  const sidebar = walk(tree).find((n) => n.props && n.props['data-fm-sidebar'] === '1')
  assert.ok(sidebar, 'pinned sidebar must render')
  const icoNodes = walk(sidebar).filter((n) => n.props && String(n.props.className || '').includes('fm-sb-ico'))
  assert.ok(icoNodes.length >= 4, 'sidebar items render .fm-sb-ico containers')
  for (const ico of icoNodes) {
    const svg = walk(ico).find((n) => n.type === 'svg')
    assert.ok(svg, 'every sidebar icon slot must render an <svg>')
    assert.equal(textOf(ico).trim(), '', 'icon slot must not leak raw text keys like drive/desktop/ws')
  }
  const starBtns = walk(sidebar).filter((n) => n.props && n.props['data-fm-sb-star'] === '1')
  assert.ok(starBtns.length >= 4, 'each sidebar item has a hover star toggle button')
  starBtns[0].props.onClick({ stopPropagation() {} })
  assert.equal(harness.starredCalls.length, 1, 'clicking star button toggles favorite state')
})

// ===========================================================================
// 3. Context menus: chrome isolation, sidebar item/blank, titlebar, breadcrumb, history queue, drive guard
// ===========================================================================

test('Polish-3a: detectSurfaceFromDom isolates chrome bars from files-panel blank menu', async () => {
  const { detectSurfaceFromDom } = await import('../src/ui/context-menu.js')
  const makeTarget = (matchedSelectors) => ({
    nodeType: 1,
    closest(selector) {
      const parts = selector.split(',').map((s) => s.trim())
      for (const p of parts) {
        if (matchedSelectors.includes(p)) {
          return {
            getAttribute(k) {
              return k === 'data-win-id' ? 'w1' : ''
            },
          }
        }
      }
      return null
    },
  })
  const state = { windows: [{ id: 'w1', kind: 'folder', path: 'D:\\Alpha' }] }
  assert.equal(detectSurfaceFromDom({ target: makeTarget(['.fm-win', '.fm-sidebar']) }, state).kind, 'window-sidebar')
  assert.equal(detectSurfaceFromDom({ target: makeTarget(['.fm-win', '.fm-win-head']) }, state).kind, 'window-titlebar')
  assert.equal(
    detectSurfaceFromDom({ target: makeTarget(['.fm-win', '.fm-file-toolbar']) }, state).kind,
    'window-toolbar',
  )
  assert.equal(
    detectSurfaceFromDom({ target: makeTarget(['.fm-win', '.fm-breadcrumb-bar']) }, state).kind,
    'window-breadcrumb',
  )
})

test('Polish-3b: sidebar item menus distinguish workspace vs favorite vs drive and never offer 设为工作区 on workspace/drive', async () => {
  const harness = makeFrameTestHarness()
  const tree = await harness.render()
  const sidebar = walk(tree).find((n) => n.props && n.props['data-fm-sidebar'] === '1')
  const sbRows = walk(sidebar).filter((n) => n.props && n.props['data-fm-sb-path'])

  const wsRow = sbRows.find((n) => n.props['data-fm-sb-path'] === 'D:\\Alpha')
  const favRow = sbRows.find((n) => n.props['data-fm-sb-path'] === 'C:\\Users\\Demo\\Desktop')
  const driveRow = sbRows.find((n) => n.props['data-fm-sb-path'] === 'C:\\')
  assert.ok(wsRow && favRow && driveRow, 'found workspace, favorite, and drive sidebar rows')

  wsRow.props.onContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 50, clientY: 80 })
  const wsLabels = harness.menusOpened.at(-1).items.map((i) => i.label)
  assert.ok(wsLabels.includes('重命名工作区'), 'workspace item offers rename')
  assert.ok(wsLabels.includes('删除工作区'), 'workspace item offers delete')
  assert.ok(!wsLabels.includes('设为工作区'), 'workspace item must NOT offer 设为工作区')

  favRow.props.onContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 50, clientY: 80 })
  const favLabels = harness.menusOpened.at(-1).items.map((i) => i.label)
  assert.ok(favLabels.includes('设为工作区'), 'non-workspace favorite offers 设为工作区')

  driveRow.props.onContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 50, clientY: 80 })
  const driveLabels = harness.menusOpened.at(-1).items.map((i) => i.label)
  assert.ok(!driveLabels.includes('设为工作区'), 'drive root must NOT offer 设为工作区')

  // Sidebar blank area menu
  sidebar.props.onContextMenu({
    target: sidebar,
    currentTarget: sidebar,
    preventDefault() {},
    stopPropagation() {},
    clientX: 30,
    clientY: 220,
  })
  const blankLabels = harness.menusOpened.at(-1).items.map((i) => i.label)
  assert.ok(blankLabels.includes('展开全部分组') && blankLabels.includes('收起侧栏'))
})

test('Polish-3c: titlebar, breadcrumb, toolbar suppression & back/forward navigation history queue right-click', async () => {
  const harness = makeFrameTestHarness()
  const tree = await harness.render()
  const all = walk(tree)

  // Titlebar right-click
  const head = all.find((n) => n.props && n.props.className === 'fm-win-head')
  head.props.onContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 120, clientY: 18 })
  const headLabels = harness.menusOpened.at(-1).items.map((i) => i.label)
  assert.ok(headLabels.includes('最大化') && headLabels.includes('关闭窗口'))
  assert.ok(!headLabels.includes('新建文件夹'), 'titlebar menu must never show directory blank items')

  // Toolbar blank right-click suppresses menu (patches menu: null)
  const toolbar = all.find((n) => n.props && n.props.className === 'fm-file-toolbar')
  const countBeforeToolbar = harness.menusOpened.length
  toolbar.props.onContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 180, clientY: 44 })
  assert.equal(harness.menusOpened.length, countBeforeToolbar, 'toolbar right-click must NOT open directory blank menu')

  // Back button right-click shows valid back history queue (index 1 -> index 0) and jumps on click
  const backBtn = all.find((n) => n.props && n.props['data-fm-icon'] === 'back')
  backBtn.props.onContextMenu({
    preventDefault() {},
    stopPropagation() {},
    currentTarget: { getBoundingClientRect: () => ({ left: 40, bottom: 64 }) },
  })
  const backMenu = harness.menusOpened.at(-1)
  assert.deepEqual(
    backMenu.items.map((i) => i.label),
    ['Alpha', 'D:'],
    'back history queue lists previous entries newest-first',
  )
  backMenu.items[1].onClick()
  assert.deepEqual(harness.jumpedHistory, [{ id: 'w1', idx: 0 }])

  // Forward button right-click shows forward history queue (index 3)
  const fwdBtn = all.find((n) => n.props && n.props['data-fm-icon'] === 'forward')
  fwdBtn.props.onContextMenu({
    preventDefault() {},
    stopPropagation() {},
    currentTarget: { getBoundingClientRect: () => ({ left: 70, bottom: 64 }) },
  })
  const fwdMenu = harness.menusOpened.at(-1)
  assert.deepEqual(
    fwdMenu.items.map((i) => i.label),
    ['deep'],
  )
  fwdMenu.items[0].onClick()
  assert.deepEqual(harness.jumpedHistory[1], { id: 'w1', idx: 3 })

  // Breadcrumb segment right-click
  const crumb = all.find(
    (n) => n.props && String(n.props.className || '').includes('fm-crumb') && textOf(n) === 'Alpha',
  )
  assert.ok(crumb, 'breadcrumb segment renders')
  crumb.props.onContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 90, clientY: 70 })
  const crumbLabels = harness.menusOpened.at(-1).items.map((i) => i.label)
  assert.ok(crumbLabels.includes('在新窗口中打开') && crumbLabels.includes('复制路径'))
})

test('Polish-3d: blank.create-workspace is hidden on Windows drive roots like C:\\', async () => {
  const { createMenus } = await import('../src/files/menus.js')
  const menus = createMenus({
    getState: () => ({ info: {}, workspaces: [] }),
    patch: () => {},
    rpc: async () => ({}),
    t: (k) => k,
    setTip: () => {},
    describeError: (e) => String(e),
    baseName: (v) => String(v || ''),
    dirName: (v) => String(v || ''),
    refreshPath: () => {},
    refreshHistoryState: () => {},
    selection: { ensureSelected: () => {}, selectOnly: () => {} },
    clipboard: { copySelection: () => {}, pasteInto: () => {} },
    mutations: { beginRename: () => {}, trashSelection: () => {} },
    panelDefs: [],
    windowById: () => null,
    openWindow: () => {},
    navigateWindow: () => {},
    togglePreview: () => {},
    undoLast: async () => {},
    redoLast: async () => {},
    cycleWallpaper: () => {},
    workspaceActions: { createWorkspaceAtPath: () => {} },
  })
  const driveBlank = menus.blankMenuItems('C:\\')
  assert.ok(
    !driveBlank.some((i) => i.id === 'blank.create-workspace'),
    'drive root blank menu must not offer 将当前文件夹设为工作区',
  )
})

// ===========================================================================
// 4. Desktop & background-window icon click focus switching
// ===========================================================================

test('Polish-4: Grid EntryItem pointerdown does NOT call stopPropagation so surface focus bubbles cleanly', async () => {
  const { createEntryItem } = await import('../src/files/entry-item.js')
  let selectedCalls = 0
  let stopped = false
  const { EntryItem } = createEntryItem({
    h,
    getState: () => ({ focusId: 'w1', wmTheme: 'glass', clipboard: null, workspaces: [] }),
    patch: () => {},
    icons: { attachIcon: () => {} },
    glyphFor: () => '📄',
    selection: { getSelection: () => [], ensureSelected: () => {} },
    drag: { blocked: () => false, isEmpty: () => true, start: () => {}, setTarget: () => {}, clearTarget: () => {} },
    mutations: { commitRename: () => {}, cancelRename: () => {} },
  })
  const node = EntryItem({
    entry: { name: 'doc.txt', path: 'C:\\Desk\\doc.txt', dir: false },
    surfaceId: 'desktop',
    selected: false,
    onSelect: () => {
      selectedCalls += 1
    },
    onOpen: () => {},
    onMenu: () => {},
  })
  const iconBox = walk(node).find((n) => n.props && String(n.props.className || '').includes('fm-icon-box'))
  const ev = {
    button: 0,
    stopPropagation() {
      stopped = true
    },
  }
  iconBox.props.onPointerDown(ev)
  // Simulating React bubbling to parent .fm-item must not double-trigger onSelect
  node.props.onPointerDown(ev)
  assert.equal(stopped, false, 'Grid EntryItem pointerdown must let focus bubble to .fm-grid / .fm-win')
  assert.equal(selectedCalls, 1, 'bubbling from .fm-icon-box to .fm-item must fire onSelect exactly once')
})

// ===========================================================================
// 5. Toolbar removes '已选 N' badge & Breadcrumb shows '已选 N / M 项'
// ===========================================================================

test('Polish-5: toolbar omits .fm-file-selected pill while keeping trash button; breadcrumb shows 已选 N / M 项', async () => {
  const emptyHarness = makeFrameTestHarness({ selected: [] })
  const emptyTree = await emptyHarness.render()
  const emptyToolbar = walk(emptyTree).find((n) => n.props && n.props.className === 'fm-file-toolbar')
  assert.ok(
    !walk(emptyToolbar).some((n) => n.props && String(n.props.className || '').includes('fm-file-selected')),
    'toolbar must NOT render .fm-file-selected pill',
  )
  const emptyDel = walk(emptyToolbar).find((n) => n.props && n.props['data-fm-file-delete'] === '1')
  assert.ok(emptyDel && emptyDel.props.disabled === true, 'toolbar keeps compact disabled trash button when 0 selected')
  const emptyCrumbCount = walk(emptyTree).find((n) => n.props && n.props['data-fm-file-selected-count'] === '1')
  assert.equal(textOf(emptyCrumbCount), '3 项')

  const selHarness = makeFrameTestHarness({
    selected: ['D:\\Alpha\\sub\\one.txt', 'D:\\Alpha\\sub\\two.md'],
  })
  const selTree = await selHarness.render()
  const selDel = walk(selTree).find((n) => n.props && n.props['data-fm-file-delete'] === '1')
  assert.ok(selDel && selDel.props.disabled === false, 'trash button enables when items selected')
  const selCrumbCount = walk(selTree).find((n) => n.props && n.props['data-fm-file-selected-count'] === '1')
  assert.equal(textOf(selCrumbCount), '已选 2/3 项')
})

for (const { name, fn } of tests) {
  try {
    await fn()
    passed += 1
  } catch (error) {
    failed += 1
    console.error('  FAIL ' + name + ': ' + (error && error.message ? error.message : String(error)))
  }
}

console.log(`[macos-p1-polish] ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
