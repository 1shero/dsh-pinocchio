// Unit tests for window focus scroll-stability (CSS z-index stacking without
// DOM array reordering) and independent per-window file selection.
import assert from 'node:assert/strict'
import { computeWindowZIndices, topStackedWindow } from '../src/windows/window-stack.js'
import { createWindowDrag } from '../src/windows/window-drag.js'
import { createPanelRuntime } from '../src/windows/panel-runtime.js'
import { createPanelActions } from '../src/windows/panel-actions.js'
import { UNIT_SPLITTER } from '../src/windows/panel-state.js'
import { createDesktop } from '../src/desktop/desktop.js'
import {
  createSelectionService,
  pruneSelectionInState,
  remapSelectionInState,
  surfaceAnchor,
  surfaceSelection,
} from '../src/files/selection.js'
import { createEntryItem } from '../src/files/entry-item.js'
import { createDragService } from '../src/files/drag.js'
import { createMutations } from '../src/files/mutations.js'
import { createClipboard } from '../src/files/clipboard.js'
import { captureDesktopSnapshot, restoreDesktopState } from '../src/desktop/desktop-cache.js'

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
    console.error(error)
  }
}

function h(type, props, ...children) {
  return {
    type,
    props: props || {},
    children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
  }
}

function collectNodes(tree, predicate, out = []) {
  if (!tree || typeof tree !== 'object') return out
  if (Array.isArray(tree)) {
    for (const item of tree) collectNodes(item, predicate, out)
    return out
  }
  if (predicate(tree)) out.push(tree)
  if (Array.isArray(tree.children)) {
    for (const child of tree.children) collectNodes(child, predicate, out)
  }
  return out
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

await test('window-stack computes compact CSS z-indices without reordering windows array', () => {
  const windows = [
    { id: 'w1', zOrder: 1 },
    { id: 'w2', zOrder: 2 },
    { id: 'w3', zOrder: 3 },
  ]
  const initial = computeWindowZIndices(windows)
  assert.deepEqual([initial.get('w1'), initial.get('w2'), initial.get('w3')], [1, 2, 3])
  assert.equal(topStackedWindow(windows).id, 'w3')

  // Raising w1 updates only zOrder; array order remains [w1, w2, w3].
  const raised = [
    { id: 'w1', zOrder: 4 },
    { id: 'w2', zOrder: 2 },
    { id: 'w3', zOrder: 3 },
  ]
  const next = computeWindowZIndices(raised)
  assert.deepEqual(
    raised.map((w) => w.id),
    ['w1', 'w2', 'w3'],
  )
  assert.deepEqual([next.get('w1'), next.get('w2'), next.get('w3')], [3, 1, 2])
  assert.equal(topStackedWindow(raised).id, 'w1')

  // Legacy windows without zOrder fall back to array order cleanly.
  const legacy = [{ id: 'a' }, { id: 'b' }]
  const legacyRanks = computeWindowZIndices(legacy)
  assert.deepEqual([legacyRanks.get('a'), legacyRanks.get('b')], [1, 2])
  assert.equal(topStackedWindow(legacy).id, 'b')
})

await test('Desktop renders WindowFrames in stable DOM order while flipping CSS zIndex on focus switch', () => {
  let state = {
    active: true,
    loading: false,
    error: null,
    info: { desktop: 'C:\\Desktop', drives: [] },
    desktop: { path: 'C:\\Desktop', entries: [] },
    windows: [
      {
        id: 'w1',
        kind: 'folder',
        path: 'D:\\repo',
        zOrder: 1,
        x: 10,
        y: 10,
        w: 600,
        h: 400,
        entries: [],
        selection: [],
        anchor: null,
      },
      {
        id: 'w2',
        kind: 'folder',
        path: 'D:\\repo',
        zOrder: 2,
        x: 40,
        y: 40,
        w: 600,
        h: 400,
        entries: [],
        selection: [],
        anchor: null,
      },
    ],
    focusId: 'w2',
    hoverId: null,
    selection: [],
    anchor: null,
    desktopSelection: [],
    desktopAnchor: null,
    wallpaper: 0,
    wallpaperConfig: { kind: 'preset', preset: 0, customId: '', dim: 0 },
    wsOpen: false,
    wsHeight: 220,
    wsPaths: true,
    wsDocked: false,
    managerOpen: false,
    wmTheme: 'solid',
    workspaces: [],
    toasts: [],
  }
  const FakeWindowFrame = (props) => h('div', { 'data-fake-win': props.win.id, 'data-z': props.zIndex })
  const ReactStub = {
    useEffect() {},
    useRef: (v) => ({ current: v }),
    useState: (v) => [v, () => {}],
    useMemo: (fn) => fn(),
  }
  const desktop = createDesktop({
    h,
    React: ReactStub,
    useStore: () => state,
    getState: () => state,
    patch: (next) => {
      state = Object.assign({}, state, next)
    },
    trace: () => {},
    boot: () => {},
    t: (k) => k,
    textCommands: {},
    menus: { openEntry() {}, entryMenuItems: () => [] },
    WALLPAPERS: [{ bg: '#000' }],
    SHARED_CSS: '',
    DESKTOP_CSS: '',
    TOAST_CSS: '',
    DROP_CSS: '',
    toggleDebug: () => {},
    runSelfTest: () => {},
    cycleWallpaper: () => {},
    closeDesktop: () => {},
    openTrashWindow: () => {},
    openWindow: () => {},
    marquee: { start() {}, consumeSuppressedClick: () => false },
    drag: { isEmpty: () => true, blocked: () => false, setTarget() {}, clearTarget() {}, hideTip() {}, dropInto() {} },
    mutations: { commitRename: async () => {} },
    selection: { clearSelection() {}, selectOnly() {}, toggleSelected() {}, selectRangeTo() {} },
    entryItem: { EntryItem: () => null },
    windowFrame: { WindowFrame: FakeWindowFrame },
    workspacePanel: { WorkspacePanel: () => null },
    workspaceManager: { WorkspaceManager: () => null },
    toggleWorkspaceManager: () => {},
    toggleWorkspaceManagerTheme: () => {},
    uiDialogs: { Dialogs: () => null, ContextMenu: () => null },
  })

  const render1 = desktop.Desktop({})
  const frames1 = collectNodes(render1, (node) => node.type === FakeWindowFrame)
  assert.deepEqual(
    frames1.map((f) => [f.props.win.id, f.props.zIndex]),
    [
      ['w1', 1],
      ['w2', 2],
    ],
  )

  // Raise w1 by zOrder without changing state.windows array order.
  state = Object.assign({}, state, {
    focusId: 'w1',
    windows: state.windows.map((win) => (win.id === 'w1' ? Object.assign({}, win, { zOrder: 3 }) : win)),
  })
  const render2 = desktop.Desktop({})
  const frames2 = collectNodes(render2, (node) => node.type === FakeWindowFrame)
  // Exact same DOM child order [w1, w2], but CSS zIndex flipped to [2, 1].
  assert.deepEqual(
    frames2.map((f) => [f.props.win.id, f.props.zIndex]),
    [
      ['w1', 2],
      ['w2', 1],
    ],
  )
})

await test('window-drag releaseFrame preserves React-committed zIndex and restores already-top zIndex', () => {
  const origWindow = globalThis.window
  const origDoc = globalThis.document
  const origRaf = globalThis.requestAnimationFrame
  const listeners = new Map()
  const rafQueue = []
  globalThis.requestAnimationFrame = (cb) => {
    rafQueue.push(cb)
    return rafQueue.length
  }
  const frame1 = {
    style: { left: '10px', top: '10px', width: '500px', height: '400px', zIndex: '1', transform: '', willChange: '' },
    getBoundingClientRect: () => ({ width: 502, height: 402 }),
  }
  const frame2 = {
    style: { left: '40px', top: '40px', width: '500px', height: '400px', zIndex: '2', transform: '', willChange: '' },
    getBoundingClientRect: () => ({ width: 502, height: 402 }),
  }
  globalThis.window = {
    innerWidth: 1600,
    innerHeight: 900,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      if (listeners.has(type)) listeners.get(type).delete(fn)
    },
  }
  globalThis.document = {
    querySelector: () => ({ getBoundingClientRect: () => ({ width: 1600, height: 900 }) }),
    querySelectorAll: (sel) => (sel === '.fm-win' ? [frame1, frame2] : []),
  }
  const emit = (type, evt) => {
    for (const fn of Array.from(listeners.get(type) || [])) fn(evt)
  }
  try {
    const win1 = { id: 'w1', x: 10, y: 10, w: 500, h: 400, maximized: false }
    const win2 = { id: 'w2', x: 40, y: 40, w: 500, h: 400, maximized: false }
    const drag = createWindowDrag({
      patchWindow() {},
      bringToFront(id) {
        // Simulate React committing updated CSS zIndex ranks on focus promotion.
        if (id === 'w1') {
          frame1.style.zIndex = '2'
          frame2.style.zIndex = '1'
        }
      },
      shield: { show() {}, hide() {} },
      runtime: { layoutOf: () => null, minWindowWidth: () => 300 },
      panelActions: { commitWindowResize() {} },
      windowById: (id) => (id === 'w1' ? win1 : win2),
    })

    // Case 1: Dragging behind window w1 raises it to '3', commit sets it to '2', rAF release keeps '2'.
    drag.onHeadDown(
      {
        button: 0,
        pointerId: 1,
        clientX: 100,
        clientY: 20,
        target: { closest: () => null },
        currentTarget: { closest: () => frame1, setPointerCapture() {} },
      },
      win1,
    )
    assert.equal(frame1.style.zIndex, '3')
    emit('pointerup', { pointerId: 1 })
    while (rafQueue.length) rafQueue.shift()()
    assert.equal(frame1.style.zIndex, '2')
    assert.equal(frame2.style.zIndex, '1')

    // Case 2: Dragging already-top window w1 raises it from '2' to '3', rAF release restores '2' (never '').
    drag.onHeadDown(
      {
        button: 0,
        pointerId: 2,
        clientX: 100,
        clientY: 20,
        target: { closest: () => null },
        currentTarget: { closest: () => frame1, setPointerCapture() {} },
      },
      win1,
    )
    assert.equal(frame1.style.zIndex, '3')
    // Simulate React NOT touching zIndex because prop stayed 2.
    const dragAlreadyTop = createWindowDrag({
      patchWindow() {},
      bringToFront() {},
      shield: { show() {}, hide() {} },
      runtime: { layoutOf: () => null, minWindowWidth: () => 300 },
      panelActions: { commitWindowResize() {} },
      windowById: () => win1,
    })
    emit('pointerup', { pointerId: 2 })
    while (rafQueue.length) rafQueue.shift()()
    assert.equal(frame1.style.zIndex, '2')

    frame1.style.zIndex = '2'
    dragAlreadyTop.onHeadDown(
      {
        button: 0,
        pointerId: 3,
        clientX: 100,
        clientY: 20,
        target: { closest: () => null },
        currentTarget: { closest: () => frame1, setPointerCapture() {} },
      },
      win1,
    )
    assert.equal(frame1.style.zIndex, '3')
    emit('pointerup', { pointerId: 3 })
    while (rafQueue.length) rafQueue.shift()()
    assert.equal(frame1.style.zIndex, '2')
  } finally {
    globalThis.window = origWindow
    globalThis.document = origDoc
    globalThis.requestAnimationFrame = origRaf
  }
})

await test('two windows on the same folder maintain independent selections, anchors, previews, and drags', async () => {
  const entries = [
    { path: 'D:\\repo\\a.txt', name: 'a.txt', dir: false },
    { path: 'D:\\repo\\b.txt', name: 'b.txt', dir: false },
    { path: 'D:\\repo\\c.txt', name: 'c.txt', dir: false },
  ]
  const desktopEntries = [{ path: 'C:\\Desktop\\d.txt', name: 'd.txt', dir: false }]
  let state = {
    focusId: 'w1',
    selection: [],
    anchor: null,
    desktopSelection: [],
    desktopAnchor: null,
    desktop: { path: 'C:\\Desktop', entries: desktopEntries },
    windows: [
      { id: 'w1', kind: 'folder', path: 'D:\\repo', entries, previewOn: true, selection: [], anchor: null },
      { id: 'w2', kind: 'folder', path: 'D:\\repo', entries, previewOn: true, selection: [], anchor: null },
    ],
  }
  const previews = []
  const patch = (next) => {
    state = Object.assign({}, state, next)
  }
  const patchWindow = (id, next) => {
    state = Object.assign({}, state, {
      windows: state.windows.map((w) => (w.id === id ? Object.assign({}, w, next) : w)),
    })
  }
  const windowById = (id) => state.windows.find((w) => w.id === id) || null
  const selection = createSelectionService({
    patch,
    getState: () => state,
    patchWindow,
    focusedWindow: () => windowById(state.focusId),
    focusedEntries: () => (state.focusId === 'desktop' ? desktopEntries : entries),
    windowById,
    loadPreview: async (winId, entry) => {
      previews.push({ winId, path: entry.path })
    },
  })

  // Select a.txt in w1: w2 and desktop stay empty.
  selection.selectOnly('D:\\repo\\a.txt', 'w1')
  assert.deepEqual(selection.getSelection('w1'), ['D:\\repo\\a.txt'])
  assert.deepEqual(selection.getSelection('w2'), [])
  assert.deepEqual(selection.getSelection('desktop'), [])
  assert.deepEqual(state.selection, ['D:\\repo\\a.txt'])
  assert.deepEqual(previews[previews.length - 1], { winId: 'w1', path: 'D:\\repo\\a.txt' })

  // Click b.txt inside unfocused w2: w2 updates and previews b.txt in w2, w1 keeps a.txt!
  selection.selectOnly('D:\\repo\\b.txt', 'w2')
  assert.deepEqual(selection.getSelection('w1'), ['D:\\repo\\a.txt'])
  assert.deepEqual(selection.getSelection('w2'), ['D:\\repo\\b.txt'])
  assert.deepEqual(previews[previews.length - 1], { winId: 'w2', path: 'D:\\repo\\b.txt' })

  // Switch focus to w2: mirror state.selection switches to w2 without altering w1.
  selection.focusSurface('w2')
  assert.equal(state.focusId, 'w2')
  assert.deepEqual(state.selection, ['D:\\repo\\b.txt'])
  assert.deepEqual(selection.getSelection('w1'), ['D:\\repo\\a.txt'])

  // Range-select b.txt..c.txt in w2: w1 still has only a.txt.
  selection.selectRangeTo('D:\\repo\\c.txt', entries, 'w2')
  assert.deepEqual(selection.getSelection('w2'), ['D:\\repo\\b.txt', 'D:\\repo\\c.txt'])
  assert.equal(selection.getAnchor('w2'), 'D:\\repo\\b.txt')
  assert.deepEqual(selection.getSelection('w1'), ['D:\\repo\\a.txt'])

  // Select desktop item independently.
  selection.selectOnly('C:\\Desktop\\d.txt', 'desktop')
  assert.deepEqual(selection.getSelection('desktop'), ['C:\\Desktop\\d.txt'])
  assert.deepEqual(selection.getSelection('w1'), ['D:\\repo\\a.txt'])
  assert.deepEqual(selection.getSelection('w2'), ['D:\\repo\\b.txt', 'D:\\repo\\c.txt'])

  // Clear w2 selection: w1 and desktop keep theirs.
  selection.clearSelection('w2')
  assert.deepEqual(selection.getSelection('w2'), [])
  assert.deepEqual(selection.getSelection('w1'), ['D:\\repo\\a.txt'])
  assert.deepEqual(selection.getSelection('desktop'), ['C:\\Desktop\\d.txt'])

  // Ctrl+A on w2 selects all entries in w2 ONLY.
  selection.selectAllFocused('w2')
  assert.equal(selection.getSelection('w2').length, 3)
  assert.deepEqual(selection.getSelection('w1'), ['D:\\repo\\a.txt'])

  // EntryItem pointerdown in w2 on a.txt (which IS selected in w1, NOT in w2) still triggers onSelect!
  selection.clearSelection('w2')
  selection.focusSurface('w1')
  assert.deepEqual(state.selection, ['D:\\repo\\a.txt'])
  const dragSvc = createDragService({
    getState: () => state,
    samePath,
    dirName,
    clipboard: { dropPathsOn() {} },
  })
  const entryItem = createEntryItem({
    h,
    getState: () => state,
    patch,
    drag: dragSvc,
    selection,
    mutations: { commitRename: async () => {}, cancelRename() {} },
    glyphFor: () => '📄',
    isWorkspaceFolder: () => false,
    iconForEntry: () => null,
    DesktopIcon: () => null,
  })
  let w2SelectedCalled = false
  const nodeW2 = entryItem.EntryItem({
    entry: entries[0],
    surfaceId: 'w2',
    selected: false,
    renaming: null,
    onSelect: () => {
      w2SelectedCalled = true
      selection.selectOnly(entries[0].path, 'w2')
    },
    onOpen() {},
    onMenu() {},
  })
  nodeW2.props.onPointerDown({ button: 0, ctrlKey: false, metaKey: false, shiftKey: false })
  assert.equal(w2SelectedCalled, true)
  assert.deepEqual(selection.getSelection('w2'), ['D:\\repo\\a.txt'])
  assert.deepEqual(selection.getSelection('w1'), ['D:\\repo\\a.txt'])

  // Dragging from w2 uses w2's own selection, not w1's!
  selection.selectOnly('D:\\repo\\b.txt', 'w2')
  const origDoc = globalThis.document
  globalThis.document = {
    addEventListener() {},
    removeEventListener() {},
    body: { appendChild() {} },
    createElement: () => ({ className: '', style: {} }),
  }
  try {
    dragSvc.start({ clientX: 0, clientY: 0, currentTarget: null, dataTransfer: { setData() {} } }, 'w2')
    assert.deepEqual(dragSvc.getSelection(), ['D:\\repo\\b.txt'])
  } finally {
    globalThis.document = origDoc
  }
})

await test('rename, trash, and move synchronize selections across all open windows without cross-contamination', async () => {
  let state = {
    focusId: 'w1',
    renaming: { path: 'D:\\repo\\a.txt', value: 'renamed.txt' },
    selection: ['D:\\repo\\a.txt'],
    anchor: 'D:\\repo\\a.txt',
    desktopSelection: ['C:\\Desktop\\d.txt'],
    desktopAnchor: 'C:\\Desktop\\d.txt',
    windows: [
      { id: 'w1', kind: 'folder', path: 'D:\\repo', selection: ['D:\\repo\\a.txt'], anchor: 'D:\\repo\\a.txt' },
      {
        id: 'w2',
        kind: 'folder',
        path: 'D:\\repo',
        selection: ['D:\\repo\\a.txt', 'D:\\repo\\b.txt'],
        anchor: 'D:\\repo\\a.txt',
      },
    ],
  }
  const patch = (next) => {
    state = Object.assign({}, state, next)
  }
  const mutations = createMutations({
    getState: () => state,
    patch,
    rpc: async (action, payload) => {
      if (action === 'rename') return { destination: 'D:\\repo\\' + payload.name }
      if (action === 'trash') return { done: payload.paths, failed: [] }
      return {}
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

  await mutations.commitRename()
  assert.deepEqual(surfaceSelection(state, 'w1'), ['D:\\repo\\renamed.txt'])
  assert.equal(surfaceAnchor(state, 'w1'), 'D:\\repo\\renamed.txt')
  assert.deepEqual(surfaceSelection(state, 'w2'), ['D:\\repo\\renamed.txt', 'D:\\repo\\b.txt'])
  assert.equal(surfaceAnchor(state, 'w2'), 'D:\\repo\\renamed.txt')
  assert.deepEqual(surfaceSelection(state, 'desktop'), ['C:\\Desktop\\d.txt'])

  // Trash w1's selected item: pruned from w1 AND w2, while w2 keeps b.txt and desktop keeps d.txt.
  await mutations.trashSelection('w1')
  assert.deepEqual(surfaceSelection(state, 'w1'), [])
  assert.deepEqual(surfaceSelection(state, 'w2'), ['D:\\repo\\b.txt'])
  assert.equal(surfaceAnchor(state, 'w2'), 'D:\\repo\\b.txt')
  assert.deepEqual(surfaceSelection(state, 'desktop'), ['C:\\Desktop\\d.txt'])

  // Clipboard move of b.txt prunes b.txt from w2 without affecting desktop.
  const clipboard = createClipboard({
    getState: () => state,
    patch,
    rpc: async () => ({ done: ['D:\\repo\\b.txt'], failed: [] }),
    t: (k) => k,
    setTip: () => {},
    describeError: String,
    baseName,
    dirName,
    samePath,
    refreshPath: () => {},
    reportFailures: () => {},
    entriesIn: () => [],
    pasteTarget: () => 'D:\\other',
  })
  await clipboard.runPaste('D:\\other', ['D:\\repo\\b.txt'], 'cut', 'rename')
  assert.deepEqual(surfaceSelection(state, 'w2'), [])
  assert.deepEqual(surfaceSelection(state, 'desktop'), ['C:\\Desktop\\d.txt'])

  // Pure helpers also work safely on minimal states.
  const remapped = remapSelectionInState({ selection: ['x'], anchor: 'x' }, 'x', 'y', samePath)
  assert.deepEqual(remapped, { selection: ['y'], anchor: 'y' })
  const pruned = pruneSelectionInState({ selection: ['y', 'z'], anchor: 'y' }, ['y'], samePath)
  assert.deepEqual(pruned, { selection: ['z'], anchor: 'z' })
})

await test('desktop-cache preserves per-window zOrder & independent selections and picks fallbackFocus by zOrder', () => {
  const state = {
    focusId: 'w1',
    selection: ['D:\\repo\\a.txt'],
    anchor: 'D:\\repo\\a.txt',
    desktopSelection: ['C:\\Desktop\\d.txt'],
    desktopAnchor: 'C:\\Desktop\\d.txt',
    desktop: { path: 'C:\\Desktop' },
    windows: [
      {
        id: 'w1',
        kind: 'folder',
        path: 'D:\\repo',
        title: 'repo',
        x: 10,
        y: 10,
        w: 700,
        h: 500,
        zOrder: 5,
        selection: ['D:\\repo\\a.txt'],
        anchor: 'D:\\repo\\a.txt',
        entries: [],
      },
      {
        id: 'w2',
        kind: 'folder',
        path: 'D:\\repo',
        title: 'repo',
        x: 30,
        y: 30,
        w: 700,
        h: 500,
        zOrder: 2,
        selection: ['D:\\repo\\b.txt'],
        anchor: 'D:\\repo\\b.txt',
        entries: [],
      },
    ],
  }
  const snap = captureDesktopSnapshot(state, { now: 1700000000000 })
  assert.equal(snap.windows[0].zOrder, 5)
  assert.deepEqual(snap.windows[0].selection, ['D:\\repo\\a.txt'])
  assert.deepEqual(snap.windows[1].selection, ['D:\\repo\\b.txt'])
  assert.deepEqual(snap.desktopSelection, ['C:\\Desktop\\d.txt'])

  // When wanted focusId is invalid, fallback picks highest zOrder (w1=5), not array tail (w2=2).
  const restored = restoreDesktopState(
    { windows: [], focusId: 'missing' },
    Object.assign({}, snap, { focusId: 'missing' }),
  )
  assert.equal(restored.focusId, 'w1')
  assert.deepEqual(restored.windows[0].selection, ['D:\\repo\\a.txt'])
  assert.deepEqual(restored.windows[1].selection, ['D:\\repo\\b.txt'])
  assert.deepEqual(restored.desktopSelection, ['C:\\Desktop\\d.txt'])
})

await test('closing or popping out a concurrent AI unit shrinks both AI panel and window by the same width', () => {
  let seq = 1
  let state = {
    focusId: 'w1',
    panelState: null,
    windows: [
      {
        id: 'w1',
        kind: 'folder',
        path: 'D:\\repo',
        x: 500,
        y: 60,
        w: 844,
        h: 500,
        maximized: false,
        sizeEpoch: 0,
      },
    ],
  }
  const patch = (next) => {
    state = Object.assign({}, state, next)
  }
  const patchWindow = (id, next) => {
    state = Object.assign({}, state, {
      windows: state.windows.map((w) => (w.id === id ? Object.assign({}, w, next) : w)),
    })
  }
  const winById = (id) => state.windows.find((w) => w.id === id) || null
  const runtime = createPanelRuntime({
    getState: () => state,
    patch,
    availablePanels: () => ({ ai: true, files: true, preview: false }),
  })
  runtime.registerWindow(state.windows[0])
  runtime.showPanel('w1', 'ai')
  const u1 = runtime.ensureUnitForSession('w1', 's1').unit
  runtime.applyWindowWidth('w1', state.windows[0].w)

  const actions = createPanelActions({
    getState: () => state,
    patch,
    patchWindow,
    runtime,
    windowById: winById,
    setTip() {},
    availablePanels: () => ({ ai: true, files: true, preview: false }),
    openIndependentWindow: (sourceId, unit, opts) => {
      const id = 'w' + (seq += 1)
      const win = {
        id,
        kind: 'folder',
        path: 'D:\\repo',
        independent: true,
        x: 900,
        y: 80,
        w: opts.width,
        h: opts.height,
        maximized: false,
        sizeEpoch: 0,
      }
      state = Object.assign({}, state, { windows: state.windows.concat([win]) })
      runtime.registerWindow(win)
      return id
    },
  })

  const beforeLayout = actions.layoutOf('w1')
  const baseWinW = winById('w1').w
  const baseAiW = beforeLayout.widths.ai
  const baseFilesW = beforeLayout.widths.files

  // 1) Add second concurrent unit -> grows AI panel & window by 420 + UNIT_SPLITTER.
  const added2 = actions.addConcurrentUnit('w1', 's2')
  assert.equal(added2.ok, true)
  const afterAdd2WinW = winById('w1').w
  const afterAdd2Layout = actions.layoutOf('w1')
  assert.equal(afterAdd2WinW - baseWinW, afterAdd2Layout.widths.ai - baseAiW)
  assert.equal(afterAdd2Layout.widths.files, baseFilesW)

  // Bump sizeEpoch (simulating user resize) and close the FIRST (original) unit:
  // both AI panel and window must still shrink by the exact removed unit + splitter width!
  patchWindow('w1', { sizeEpoch: 3 })
  const u1Width = afterAdd2Layout.aiUnits.find((u) => u.id === u1.id).width
  const cancelled = actions.cancelUnit(u1.id)
  assert.equal(cancelled.ok, true)
  assert.equal(winById('w1').w, afterAdd2WinW - (u1Width + UNIT_SPLITTER))
  assert.equal(actions.layoutOf('w1').widths.ai, afterAdd2Layout.widths.ai - (u1Width + UNIT_SPLITTER))
  assert.equal(actions.layoutOf('w1').widths.files, baseFilesW)

  // 2) Add another concurrent unit (s3) and POP IT OUT into an independent window:
  // source window & AI panel must shrink by the exact popped unit + splitter width!
  const added3 = actions.addConcurrentUnit('w1', 's3')
  assert.equal(added3.ok, true)
  const beforePopWinW = winById('w1').w
  const beforePopLayout = actions.layoutOf('w1')
  const poppedWidth = beforePopLayout.aiUnits.find((u) => u.id === added3.unit.id).width
  const popped = actions.popOutUnit(added3.unit.id)
  assert.equal(popped.ok, true)
  assert.equal(winById('w1').w, beforePopWinW - (poppedWidth + UNIT_SPLITTER))
  assert.equal(actions.layoutOf('w1').widths.ai, beforePopLayout.widths.ai - (poppedWidth + UNIT_SPLITTER))
  assert.equal(actions.layoutOf('w1').widths.files, baseFilesW)
  assert.equal(winById(popped.toWindowId).w, poppedWidth)

  // 3) Maximized window: cancelling a concurrent unit keeps window maximized while shrinking AI panel!
  const added4 = actions.addConcurrentUnit('w1', 's4')
  assert.equal(added4.ok, true)
  patchWindow('w1', { maximized: true, w: 1600 })
  runtime.applyWindowWidth('w1', 1600)
  const maxBeforeLayout = actions.layoutOf('w1')
  const u4Width = maxBeforeLayout.aiUnits.find((u) => u.id === added4.unit.id).width
  actions.cancelUnit(added4.unit.id)
  assert.equal(winById('w1').w, 1600)
  assert.equal(actions.layoutOf('w1').widths.ai, maxBeforeLayout.widths.ai - (u4Width + UNIT_SPLITTER))
  assert.equal(actions.layoutOf('w1').widths.files, maxBeforeLayout.widths.files + (u4Width + UNIT_SPLITTER))
})

console.log('\nwindow-focus-and-selection unit: ' + passed + '/' + (passed + failed) + ' passed')
if (failed > 0) process.exit(1)
