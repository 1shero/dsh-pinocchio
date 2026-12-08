// TDD regression tests for macOS comparison P0 desktop & file-manager fixes:
// 1. Multi-select plain click collapses selection to clicked item
// 2. Drag-and-drop does not overwrite or clear user clipboard
// 3. Dragging files onto topbar Trash button or Trash window trashes them
// 4. Window top corners (nw / ne) & full-span edge resize grips
// 5. Escape no longer closes top window; Ctrl/Cmd+W closes focused window
// 6. Natural numeric filename sorting
// 7. Cut items (Ctrl+X) render translucent .fm-cut state
// 8. File & folder context menu includes "复制路径" (single & multi-select)
// 9. Filename 2-line ellipsis in grid & extension-preserving truncation in list
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createEntryItem } from '../src/files/entry-item.js'
import { createClipboard } from '../src/files/clipboard.js'
import { createMutations } from '../src/files/mutations.js'
import { createMenus } from '../src/files/menus.js'
import { sortEntries } from '../src/files/file-info.js'
import { createDesktop } from '../src/desktop/desktop.js'
import { createTrashBody } from '../src/ui/trash.js'
import { createWindowFrame } from '../src/windows/frame.js'
import { createPanelRuntime } from '../src/windows/panel-runtime.js'
import { createPanelActions } from '../src/windows/panel-actions.js'
import { DESKTOP_CSS, SHARED_CSS } from '../src/ui/styles.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const pkgRoot = path.resolve(here, '..')

let passed = 0
let failed = 0

async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log('PASS:', name)
  } catch (error) {
    failed += 1
    console.error('FAIL:', name)
    console.error(error && error.stack ? error.stack : error)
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
  if (Array.isArray(node)) {
    for (const item of node) walk(item, out)
    return out
  }
  out.push(node)
  if (Array.isArray(node.children)) {
    for (const child of node.children) walk(child, out)
  }
  return out
}

function textOf(node) {
  if (node == null || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'object' && Array.isArray(node.children)) return node.children.map(textOf).join('')
  return ''
}

function fakeReact() {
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

const samePath = (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase()
const baseName = (p) =>
  String(p || '')
    .split(/[\\/]/)
    .pop() || ''
const dirName = (p) => {
  const s = String(p || '')
  const idx = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'))
  return idx > 0 ? s.slice(0, idx) : ''
}

// ---------------------------------------------------------------------------
// 1. Multi-select plain click collapses selection to clicked item
// ---------------------------------------------------------------------------
await test('P0-1: plain click on one item in a multi-selection collapses selection to that item', () => {
  const state = {
    selection: ['D:\\repo\\a.txt', 'D:\\repo\\b.txt', 'D:\\repo\\c.txt'],
    clipboard: null,
    wmTheme: 'solid',
    info: {},
  }
  let selectCalls = []
  const selection = {
    getSelection: () => state.selection,
    ensureSelected: () => {},
  }
  const { EntryItem } = createEntryItem({
    h,
    getState: () => state,
    patch: () => {},
    icons: { attachIcon: () => {} },
    glyphFor: () => '📄',
    selection,
    drag: { blocked: () => false, isEmpty: () => true, start: () => {} },
    mutations: { commitRename: async () => {}, cancelRename: () => {} },
  })

  const entryB = { path: 'D:\\repo\\b.txt', name: 'b.txt', dir: false }
  const node = EntryItem({
    entry: entryB,
    surfaceId: 'w1',
    selected: true,
    renaming: null,
    onSelect: (_ev, picked) => {
      selectCalls.push(picked.path)
      state.selection = [picked.path]
    },
    onOpen: () => {},
    onMenu: () => {},
  })

  // PointerDown preserves multi-selection so dragging can start.
  node.props.onPointerDown({ button: 0, ctrlKey: false, metaKey: false, shiftKey: false })
  assert.equal(selectCalls.length, 0, 'pointerdown must keep multi-selection intact for drag')
  assert.equal(state.selection.length, 3)

  // Releasing without dragging fires click, which must collapse to just b.txt.
  node.props.onClick({ stopPropagation: () => {}, ctrlKey: false, metaKey: false, shiftKey: false })
  assert.deepEqual(selectCalls, ['D:\\repo\\b.txt'])
  assert.deepEqual(state.selection, ['D:\\repo\\b.txt'])

  // Clicking an already solely selected item does not redundantly re-select.
  selectCalls = []
  node.props.onClick({ stopPropagation: () => {}, ctrlKey: false, metaKey: false, shiftKey: false })
  assert.deepEqual(selectCalls, [])
})

// ---------------------------------------------------------------------------
// 2. Drag-and-drop does not overwrite or clear user clipboard
// ---------------------------------------------------------------------------
await test('P0-2: dropPathsOn moves/copies without clobbering or clearing state.clipboard', async () => {
  const existingClip = { paths: ['D:\\clip\\keep.txt'], mode: 'copy' }
  let state = {
    clipboard: existingClip,
    selection: ['D:\\src\\dragged.txt'],
    anchor: 'D:\\src\\dragged.txt',
    dialog: null,
    focusId: 'w1',
    hoverId: 'w1',
    windows: [],
  }
  const rpcCalls = []
  const clipboard = createClipboard({
    getState: () => state,
    patch: (next) => {
      state = Object.assign({}, state, next)
    },
    rpc: async (action, payload) => {
      rpcCalls.push({ action, payload })
      return { done: [{ source: payload.sources[0], destination: 'D:\\dst\\dragged.txt' }], failed: [] }
    },
    t: (k) => k,
    setTip: () => {},
    describeError: String,
    baseName,
    dirName,
    samePath,
    refreshPath: () => {},
    reportFailures: () => {},
    entriesIn: (dir) => (dir === 'D:\\clash' ? [{ name: 'dragged.txt' }] : []),
    pasteTarget: () => 'D:\\dst',
  })

  // Direct non-conflicting move drop
  clipboard.dropPathsOn(['D:\\src\\dragged.txt'], 'D:\\dst', 'move')
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(rpcCalls.length, 1)
  assert.equal(rpcCalls[0].action, 'paste')
  assert.equal(rpcCalls[0].payload.mode, 'move')
  assert.deepEqual(state.clipboard, existingClip, 'non-conflicting drag-move must preserve clipboard')

  // Conflicting drag-move -> resolveConflict('overwrite') must also preserve clipboard
  clipboard.dropPathsOn(['D:\\src\\dragged.txt'], 'D:\\clash', 'move')
  assert.ok(state.dialog && state.dialog.kind === 'conflict', 'clash opens conflict dialog')
  assert.deepEqual(state.clipboard, existingClip, 'opening conflict dialog from drag must preserve clipboard')
  clipboard.resolveConflict('overwrite')
  await new Promise((r) => setTimeout(r, 10))
  assert.deepEqual(state.clipboard, existingClip, 'resolving drag conflict must preserve clipboard')

  // Real cut-and-paste via clipboard STILL clears clipboard on success
  state.clipboard = { paths: ['D:\\clip\\cut.txt'], mode: 'cut' }
  clipboard.pasteInto('D:\\dst')
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(state.clipboard, null, 'actual Ctrl+X / Ctrl+V move must still clear clipboard')
})

// ---------------------------------------------------------------------------
// 3. Dragging files onto topbar Trash button and Trash window
// ---------------------------------------------------------------------------
await test('P0-3: dragging files onto topbar Trash button and Trash window calls mutations.trashPaths', async () => {
  const rpcCalls = []
  let mutState = {
    focusId: 'w1',
    selection: ['D:\\other\\unrelated.txt'],
    anchor: 'D:\\other\\unrelated.txt',
    desktopSelection: [],
    desktopAnchor: null,
    windows: [],
    fileOps: [],
  }
  const mutations = createMutations({
    getState: () => mutState,
    patch: (next) => {
      mutState = Object.assign({}, mutState, next)
    },
    rpc: async (action, payload) => {
      rpcCalls.push({ action, payload })
      return { done: payload.paths, failed: [] }
    },
    t: (k) => k,
    setTip: () => {},
    describeError: String,
    baseName,
    dirName,
    samePath,
    refreshPath: () => {},
    reportFailures: () => {},
    loadTrash: () => {},
  })

  assert.equal(typeof mutations.trashPaths, 'function', 'mutations exports trashPaths(paths)')
  await mutations.trashPaths(['D:\\drag\\one.txt', 'D:\\drag\\two.txt'])
  assert.deepEqual(rpcCalls, [{ action: 'trash', payload: { paths: ['D:\\drag\\one.txt', 'D:\\drag\\two.txt'] } }])

  // Desktop topbar Trash button accepts file drag & drop
  const fake = fakeReact()
  const trashedByDrop = []
  let dragResetCount = 0
  const dragTargets = []
  const fakeDrag = {
    isEmpty: () => false,
    isToasterDragging: () => false,
    getSelection: () => ['D:\\drag\\a.txt'],
    setTarget: (el, label, cls, prefix) => dragTargets.push({ label, cls, prefix }),
    clearTarget: () => {},
    hideTip: () => {},
    reset: () => {
      dragResetCount += 1
    },
    dropInto: () => {},
  }
  const deskState = {
    active: true,
    loading: false,
    error: null,
    info: { desktop: 'C:\\Desktop', drives: [], workspaceManager: false, balance: false },
    desktop: { path: 'C:\\Desktop', entries: [] },
    windows: [],
    selection: [],
    desktopSelection: [],
    toasts: [],
    workspaces: [],
    wsOpen: false,
    wmTheme: 'solid',
    wallpaper: 0,
    wallpaperConfig: { kind: 'preset', preset: 0, customId: '', dim: 0 },
  }
  const { Desktop } = createDesktop({
    h,
    React: fake.api,
    useStore: () => deskState,
    getState: () => deskState,
    patch: (n) => Object.assign(deskState, n),
    trace: () => {},
    boot: () => {},
    t: (k) => ({ trash: '回收站', wallpaper: '壁纸', close: '关闭' })[k] || k,
    textCommands: { textFieldOf: () => null, textMenuItems: () => [] },
    menus: { openEntry: () => {}, entryMenuItems: () => [], blankMenuItems: () => [] },
    WALLPAPERS: 3,
    SHARED_CSS,
    DESKTOP_CSS,
    TOAST_CSS: '',
    DROP_CSS: '',
    toggleDebug: () => {},
    runSelfTest: async () => {},
    cycleWallpaper: () => {},
    closeDesktop: () => {},
    openTrashWindow: () => {},
    openWindow: () => {},
    marquee: { start: () => {}, consumeSuppressedClick: () => false },
    drag: fakeDrag,
    mutations: {
      commitRename: async () => {},
      trashPaths: async (paths) => trashedByDrop.push(paths),
    },
    selection: { clearSelection: () => {} },
    entryItem: { EntryItem: () => null },
    windowFrame: { WindowFrame: () => null },
    workspacePanel: { WorkspacePanel: () => null, WorkspaceTopbarButton: () => null },
    workspaceManager: { WorkspaceManager: () => null },
    toggleWorkspaceManager: () => {},
    toggleWorkspaceManagerTheme: () => {},
    uiDialogs: { ContextMenu: () => null, DialogHost: () => null },
  })
  fake.reset()
  const deskTree = Desktop({})
  const trashBtn = walk(deskTree).find((n) => n.props && n.props['data-fm-trash-btn'] === '1')
  assert.ok(trashBtn, 'trash button exists')
  assert.equal(typeof trashBtn.props.onDragOver, 'function', 'trash button handles onDragOver')
  assert.equal(typeof trashBtn.props.onDrop, 'function', 'trash button handles onDrop')
  let prevented = false
  trashBtn.props.onDragOver({
    currentTarget: {},
    dataTransfer: {},
    preventDefault: () => {
      prevented = true
    },
    stopPropagation: () => {},
  })
  assert.equal(prevented, true, 'trash button allows file dragOver')
  assert.ok(dragTargets.some((t) => String(t.cls || '').includes('fm-trash-drop-target')))
  trashBtn.props.onDrop({ preventDefault: () => {}, stopPropagation: () => {} })
  assert.deepEqual(trashedByDrop, [['D:\\drag\\a.txt']])
  assert.equal(dragResetCount, 1)

  // TrashBody window accepts file drag & drop
  const fakeTrashReact = fakeReact()
  const trashWinDrops = []
  const { TrashBody } = createTrashBody({
    h,
    React: fakeTrashReact.api,
    getState: () => ({ trashTab: 'files', fileOps: [], trashedSessions: [] }),
    patch: () => {},
    t: (k) => ({ trash: '回收站' })[k] || k,
    mutations: { trashPaths: async (paths) => trashWinDrops.push(paths), emptyTrash: () => {} },
    drag: fakeDrag,
    loadTrash: () => {},
    getDeletedWorkspaces: () => [],
    baseName,
  })
  fakeTrashReact.reset()
  const trashTree = TrashBody({ win: { id: 'trash-1', kind: 'trash', entries: [] } })
  assert.equal(typeof trashTree.props.onDragOver, 'function', 'TrashBody handles onDragOver')
  assert.equal(typeof trashTree.props.onDrop, 'function', 'TrashBody handles onDrop')
  trashTree.props.onDrop({ preventDefault: () => {}, stopPropagation: () => {} })
  assert.deepEqual(trashWinDrops, [['D:\\drag\\a.txt']])
  assert.ok(DESKTOP_CSS.includes('.fm-drive.fm-trash-drop-target'), 'CSS styles trash button drop highlight')
  assert.ok(DESKTOP_CSS.includes('.fm-win.fm-trash-drop-target'), 'CSS styles trash window drop highlight')
})

// ---------------------------------------------------------------------------
// 4. Top-left (nw) & Top-right (ne) window resize grips + full edge spans
// ---------------------------------------------------------------------------
await test('P0-4: WindowFrame renders nw & ne corner grips and CSS spans full window edges', () => {
  const fake = fakeReact()
  const gripCalls = []
  let state = {
    info: { ai: false, preview: false, toaster: false, prism: false },
    wmTheme: 'solid',
    selection: [],
    windows: [
      {
        id: 'w1',
        kind: 'folder',
        path: 'D:\\repo',
        title: 'repo',
        x: 50,
        y: 50,
        w: 760,
        h: 500,
        entries: [],
        history: ['D:\\repo'],
        historyIndex: 0,
        maximized: false,
      },
    ],
    panelState: null,
  }
  const runtime = createPanelRuntime({
    getState: () => state,
    patch: (next) => {
      state = Object.assign({}, state, next)
    },
    samePath,
    availablePanels: () => ({ ai: false, files: true, preview: false }),
  })
  runtime.registerWindow(state.windows[0])
  const panelActions = createPanelActions({
    getState: () => state,
    patch: (next) => {
      state = Object.assign({}, state, next)
    },
    patchWindow: () => {},
    runtime,
    windowById: () => state.windows[0],
    setTip: () => {},
  })
  const { WindowFrame } = createWindowFrame({
    h,
    React: fake.api,
    getState: () => state,
    patch: () => {},
    patchWindow: () => {},
    patchWindowAi: () => {},
    runtime,
    panelActions,
    windowById: () => state.windows[0],
    t: (k) => k,
    bodyNodes: new Map(),
    inputNodes: new Map(),
    scrollMemory: new Map(),
    textCommands: {},
    loadTrash: () => {},
    menus: { openEntry: () => {}, entryMenuItems: () => [], blankMenuItems: () => [] },
    bringToFront: () => {},
    drag: { blocked: () => true, isEmpty: () => true, clearTarget: () => {}, hideTip: () => {} },
    windowDrag: {
      onHeadDown: () => {},
      onGripDown: (_ev, _win, corner) => gripCalls.push(corner),
    },
    aiOptions: {},
    canStep: () => false,
    stepHistory: () => {},
    navigateWindow: () => {},
    loadWindow: () => {},
    togglePreview: () => {},
    toggleMaximize: () => {},
    closeWindow: () => {},
    trashBody: { TrashBody: () => null },
    aiUnitView: { AiUnitView: () => null },
    startSplit: { startPanelSplit: () => {}, startUnitSplit: () => {} },
    marquee: { start: () => {}, consumeSuppressedClick: () => false },
    mutations: { commitRename: async () => {} },
    selection: { getSelection: () => [], clearSelection: () => {} },
    entryItem: { EntryItem: () => null },
    fileList: { sortEntries: (e) => e, sortOptions: [], ListView: () => null },
    previewPanel: { PreviewPanel: () => null, isPreviewWrapped: () => false },
    sessionTabs: { SessionTabs: () => null },
    icons: { paintChipIcon: () => {} },
    references: { add: () => {}, remove: () => {}, clear: () => {} },
    viewState: { focusInput: () => {} },
    setTip: () => {},
    setWindowInput: () => {},
    submitWindowInput: () => {},
  })

  fake.reset()
  const tree = WindowFrame({ win: state.windows[0], zIndex: 1 })
  const grips = walk(tree).filter((n) => n.props && String(n.props.className || '').includes('fm-win-grip'))
  for (const g of grips) g.props.onPointerDown({})
  const sorted = gripCalls.slice().sort()
  assert.deepEqual(sorted, ['e', 'n', 'ne', 'nw', 's', 'se', 'sw', 'w'], 'all 8 resize grips rendered')

  assert.ok(!SHARED_CSS.includes('.fm-grip-w{left:0;top:50%;transform:translateY(-50%);width:8px;height:60%'))
  assert.ok(!SHARED_CSS.includes('.fm-grip-e{right:0;top:50%;transform:translateY(-50%);width:8px;height:60%'))
  assert.ok(!SHARED_CSS.includes('.fm-grip-s{left:50%;bottom:0;transform:translateX(-50%);height:8px;width:60%'))
  assert.ok(/\.fm-grip-w\{[^}]*top:[^;]+;bottom:/.test(SHARED_CSS), '.fm-grip-w spans full height between corners')
  assert.ok(/\.fm-grip-e\{[^}]*top:[^;]+;bottom:/.test(SHARED_CSS), '.fm-grip-e spans full height between corners')
  assert.ok(/\.fm-grip-s\{[^}]*left:[^;]+;right:/.test(SHARED_CSS), '.fm-grip-s spans full width between corners')
})

// ---------------------------------------------------------------------------
// 5. Escape does not close top window; Ctrl/Cmd+W closes focused window
// ---------------------------------------------------------------------------
await test('P0-5: Escape stops after clearing selection and Ctrl/Cmd+W closes only focused window', async () => {
  const { resolveCloseWindowShortcut } = await import('../src/windows/window-stack.js')
  assert.equal(typeof resolveCloseWindowShortcut, 'function', 'window-stack exports resolveCloseWindowShortcut')

  const winState = {
    focusId: 'w2',
    windows: [{ id: 'w1' }, { id: 'w2' }],
  }
  assert.equal(
    resolveCloseWindowShortcut({ key: 'w', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false }, winState),
    'w2',
  )
  assert.equal(
    resolveCloseWindowShortcut({ key: 'W', ctrlKey: false, metaKey: true, shiftKey: false, altKey: false }, winState),
    'w2',
  )
  assert.equal(
    resolveCloseWindowShortcut({ key: 'w', ctrlKey: true, shiftKey: true, altKey: false }, winState),
    null,
    'Ctrl+Shift+W does not trigger single-window close',
  )
  assert.equal(
    resolveCloseWindowShortcut(
      { key: 'w', ctrlKey: true, metaKey: false, shiftKey: false, altKey: false },
      { focusId: 'desktop', windows: [{ id: 'w1' }] },
    ),
    null,
    'Ctrl+W on desktop does not close a background window',
  )

  const appSource = await fs.readFile(path.join(pkgRoot, 'src/app.js'), 'utf8')
  const escIdx = appSource.indexOf("if (event.key === 'Escape') {")
  assert.ok(escIdx > 0, 'Escape block exists in app.js')
  const escBlock = appSource.slice(escIdx, escIdx + 1400)
  assert.ok(!escBlock.includes('closeTopWindow('), 'Escape handler in app.js must NOT call closeTopWindow()')
  assert.ok(appSource.includes('resolveCloseWindowShortcut('), 'app.js wires Ctrl/Cmd+W via resolveCloseWindowShortcut')
})

// ---------------------------------------------------------------------------
// 6. Natural numeric sorting
// ---------------------------------------------------------------------------
await test('P0-6: sortEntries uses natural numeric ordering for filenames', () => {
  const list = [
    { name: 'file10.txt', dir: false },
    { name: 'file2.txt', dir: false },
    { name: 'file1.txt', dir: false },
    { name: 'file20.txt', dir: false },
  ]
  const asc = sortEntries(list, 'name', 'asc', false).map((e) => e.name)
  assert.deepEqual(asc, ['file1.txt', 'file2.txt', 'file10.txt', 'file20.txt'])

  const zhList = [
    { name: '第10章.md', dir: false },
    { name: '第2章.md', dir: false },
    { name: '第1章.md', dir: false },
  ]
  const zhAsc = sortEntries(zhList, 'name', 'asc', false).map((e) => e.name)
  assert.deepEqual(zhAsc, ['第1章.md', '第2章.md', '第10章.md'])
})

// ---------------------------------------------------------------------------
// 7. Cut item translucent feedback (.fm-cut)
// ---------------------------------------------------------------------------
await test('P0-7: EntryItem adds .fm-cut and data-fm-cut when item is in cut clipboard', () => {
  const state = {
    clipboard: { mode: 'cut', paths: ['D:\\Repo\\A.txt'] },
    wmTheme: 'solid',
    info: {},
  }
  const { EntryItem } = createEntryItem({
    h,
    getState: () => state,
    patch: () => {},
    icons: { attachIcon: () => {} },
    glyphFor: () => '📄',
    selection: { getSelection: () => [], ensureSelected: () => {} },
    drag: { blocked: () => false, isEmpty: () => true, start: () => {} },
    mutations: { commitRename: async () => {}, cancelRename: () => {} },
  })

  const cutNode = EntryItem({
    entry: { path: 'd:\\repo\\a.txt', name: 'a.txt', dir: false },
    surfaceId: 'w1',
    selected: false,
    renaming: null,
    onSelect: () => {},
    onOpen: () => {},
    onMenu: () => {},
  })
  assert.ok(String(cutNode.props.className).includes('fm-cut'), 'cut item has fm-cut class (case-insensitive)')
  assert.equal(cutNode.props['data-fm-cut'], '1')

  const otherNode = EntryItem({
    entry: { path: 'D:\\Repo\\B.txt', name: 'B.txt', dir: false },
    surfaceId: 'w1',
    selected: false,
    renaming: null,
    onSelect: () => {},
    onOpen: () => {},
    onMenu: () => {},
  })
  assert.ok(!String(otherNode.props.className).includes('fm-cut'))

  state.clipboard = { mode: 'copy', paths: ['D:\\Repo\\A.txt'] }
  const copiedNode = EntryItem({
    entry: { path: 'D:\\Repo\\A.txt', name: 'A.txt', dir: false },
    surfaceId: 'w1',
    selected: false,
    renaming: null,
    onSelect: () => {},
    onOpen: () => {},
    onMenu: () => {},
  })
  assert.ok(!String(copiedNode.props.className).includes('fm-cut'), 'copy mode does not apply fm-cut')
  assert.ok(/\.fm-item\.fm-cut\{[^}]*opacity:/.test(SHARED_CSS), 'CSS defines translucent .fm-item.fm-cut rule')
})

// ---------------------------------------------------------------------------
// 8. File & folder context menu includes "复制路径"
// ---------------------------------------------------------------------------
await test('P0-8: file & folder context menus expose "复制路径" for single and multi selection', async () => {
  const copied = []
  const tips = []
  const state = {
    info: { ai: true, preview: true },
    selection: [],
    clipboard: null,
    history: { undo: 0, redo: 0 },
  }
  const menus = createMenus({
    getState: () => state,
    patch: () => {},
    rpc: async () => ({}),
    t: (k) => k,
    setTip: (m) => tips.push(m),
    describeError: String,
    baseName,
    dirName,
    refreshPath: () => {},
    refreshHistoryState: () => {},
    selection: {
      getSelection: () => state.selection,
      ensureSelected: () => {},
      selectOnly: () => {},
    },
    clipboard: { copySelection: () => {}, pasteInto: () => {} },
    mutations: { beginRename: () => {}, trashSelection: () => {} },
    addAiReferences: () => {},
    focusWindowInput: () => {},
    showAiPanel: () => {},
    panelDefs: [],
    windowById: () => null,
    openWindow: () => {},
    navigateWindow: () => {},
    togglePreview: () => {},
    undoLast: async () => {},
    redoLast: async () => {},
    cycleWallpaper: () => {},
    copyText: async (text) => {
      copied.push(text)
      return true
    },
  })

  const fileEntry = { path: 'D:\\work\\report.pdf', name: 'report.pdf', dir: false }
  const singleItems = menus.entryMenuItems(fileEntry, { kind: 'window', id: 'w1' })
  const copyPathAction = singleItems.find((item) => item && item.id === 'file.copy-path')
  assert.ok(copyPathAction, 'single file menu includes file.copy-path')
  assert.equal(copyPathAction.label, '复制路径')
  copyPathAction.onClick()
  await new Promise((r) => setTimeout(r, 5))
  assert.deepEqual(copied, ['D:\\work\\report.pdf'])

  // Multi-selection copies all selected paths joined by newline
  copied.length = 0
  state.selection = ['D:\\work\\report.pdf', 'D:\\work\\notes']
  const multiItems = menus.entryMenuItems(fileEntry, { kind: 'window', id: 'w1' })
  const multiCopyPath = multiItems.find((item) => item && item.id === 'file.copy-path')
  assert.ok(multiCopyPath, 'multi-selection menu includes file.copy-path')
  multiCopyPath.onClick()
  await new Promise((r) => setTimeout(r, 5))
  assert.deepEqual(copied, ['D:\\work\\report.pdf\nD:\\work\\notes'])

  // Desktop folder also includes file.copy-path
  const desktopFolderItems = menus.entryMenuItems(
    { path: 'C:\\Desktop\\Docs', name: 'Docs', dir: true },
    { kind: 'desktop' },
  )
  assert.ok(desktopFolderItems.some((item) => item && item.id === 'file.copy-path'))

  const appSource = await fs.readFile(path.join(pkgRoot, 'src/app.js'), 'utf8')
  const createMenusIdx = appSource.indexOf('const menus = createMenus({')
  assert.ok(createMenusIdx > 0)
  const createMenusBlock = appSource.slice(createMenusIdx, createMenusIdx + 1200)
  assert.ok(createMenusBlock.includes('copyText:'), 'app.js wires copyText into createMenus')
})

// ---------------------------------------------------------------------------
// 9. Filename 2-line ellipsis in grid & extension-preserving truncation in list
// ---------------------------------------------------------------------------
await test('P0-9: grid .fm-name uses 2-line ellipsis and list splits stem+ext preserving full text', async () => {
  const { splitFileNameForDisplay } = await import('../src/files/file-info.js')
  assert.equal(typeof splitFileNameForDisplay, 'function')
  assert.deepEqual(splitFileNameForDisplay({ name: 'annual-report-2026.xlsx', dir: false }), {
    stem: 'annual-report-2026',
    ext: '.xlsx',
  })
  assert.deepEqual(splitFileNameForDisplay({ name: 'v1.2.0', dir: true }), { stem: 'v1.2.0', ext: '' })
  assert.deepEqual(splitFileNameForDisplay({ name: '.gitignore', dir: false }), { stem: '.gitignore', ext: '' })
  assert.deepEqual(splitFileNameForDisplay({ name: 'Makefile', dir: false }), { stem: 'Makefile', ext: '' })

  const state = { clipboard: null, wmTheme: 'solid', info: {} }
  const { EntryItem } = createEntryItem({
    h,
    getState: () => state,
    patch: () => {},
    icons: { attachIcon: () => {} },
    glyphFor: () => '📄',
    selection: { getSelection: () => [], ensureSelected: () => {} },
    drag: { blocked: () => false, isEmpty: () => true, start: () => {} },
    mutations: { commitRename: async () => {}, cancelRename: () => {} },
  })
  const listNode = EntryItem({
    entry: { path: 'D:\\work\\very-long-name-2026.pdf', name: 'very-long-name-2026.pdf', dir: false },
    list: true,
    surfaceId: 'w1',
    selected: false,
    renaming: null,
    onSelect: () => {},
    onOpen: () => {},
    onMenu: () => {},
    cells: [],
  })
  const nameNode = walk(listNode).find(
    (n) =>
      n.props &&
      String(n.props.className || '')
        .split(/\s+/)
        .includes('fm-name'),
  )
  assert.ok(nameNode, 'list item renders .fm-name')
  assert.equal(textOf(nameNode), 'very-long-name-2026.pdf', 'full filename textContent is preserved')
  assert.ok(
    walk(nameNode).some((n) => n.props && n.props.className === 'fm-name-stem'),
    'list filename renders .fm-name-stem',
  )
  assert.ok(
    walk(nameNode).some((n) => n.props && n.props.className === 'fm-name-ext'),
    'list filename renders .fm-name-ext',
  )

  const nameRule = SHARED_CSS.match(/\.fm-name\{[^}]*\}/)
  assert.ok(nameRule && nameRule[0].includes('-webkit-line-clamp:2') && nameRule[0].includes('text-overflow:ellipsis'))
  assert.ok(SHARED_CSS.includes('.fm-name-stem{') && SHARED_CSS.includes('.fm-name-ext{'))
})

console.log(`macos-p0-fixes: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
