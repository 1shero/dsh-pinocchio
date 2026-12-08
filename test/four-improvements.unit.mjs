// Regression unit tests for the 4 workspace improvements & bugfixes:
//   1. Files panel directory switches preserve preview panel visibility & loaded preview content.
//   2. Trash window unifies toolbar across files/workspaces/sessions, multi-select, marquee, shortcuts, and menus.
//   3. Workspace subfolder mounting keeps ancestor SessionTabs mounted, adds auto subfolder reference, and exposes "设为工作区".
//   4. Busy AI panel thinking/process scrollport keeps expanded state across tail updates, live->committed transitions, and turn/end.
import { strict as assert } from 'node:assert'
import { createPanelRuntime } from '../src/windows/panel-runtime.js'
import { createSelectionService } from '../src/files/selection.js'
import { createMenus } from '../src/files/menus.js'
import { createWorkspaceFolders } from '../src/files/workspace-folders.js'
import { createTrashBody } from '../src/ui/trash.js'
import { createContextMenuRegistry } from '../src/ui/context-menu.js'
import { registerTrashContextMenus } from '../src/desktop/context-menus.js'
import { createWorkspaceActions } from '../src/desktop/workspace-actions.js'
import { createSessionMeta } from '../src/ai/sessions.js'
import { createSessionTabs } from '../src/ai/session-tabs.js'
import { createSessionActions } from '../src/ai/session-actions.js'
import { createReferences } from '../src/ai/references.js'
import { createComposer } from '../src/ai/composer.js'
import { createConversationReducer } from '../src/ai/conversation.js'
import { createPolling } from '../src/ai/polling.js'
import { createDrafts, draftSnapshot } from '../src/ai/drafts.js'
import { createWorkspaceQueues } from '../src/ai/send-queue.js'
import { createRowsView } from '../src/ai/rows-view.js'
import { createAiUnitView } from '../src/ai/unit-view.js'
import { createFileOpManager } from '../lib/file-ops.js'
import { createFileOpRunner } from '../src/files/file-op-runner.js'
import { createMutations } from '../src/files/mutations.js'
import { createSessionTransferClient } from '../src/ai/session-transfer-client.js'
import { createWindowFrame } from '../src/windows/frame.js'
import { PANEL_DEFS } from '../src/windows/panel-defs.js'
import { baseName, dirName, isPathUnder, samePath } from '../src/core/paths.js'

let passed = 0
function check(name, cond, detail) {
  if (!cond) {
    throw new Error('FAILED: ' + name + (detail === undefined ? '' : ' -> ' + JSON.stringify(detail)))
  }
  passed += 1
  console.log('  ok  ' + name)
}

function h(type, props, ...children) {
  const flat = children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false)
  return { type, props: props || {}, children: flat }
}

function mountTree(node) {
  if (!node || typeof node !== 'object') return node
  if (typeof node.type === 'function') {
    const rendered = node.type(Object.assign({}, node.props, { children: node.children }))
    return mountTree(rendered)
  }
  return {
    type: node.type,
    props: node.props || {},
    children: Array.isArray(node.children) ? node.children.map(mountTree) : [],
  }
}

function walkTree(node, out = []) {
  if (!node || typeof node !== 'object') return out
  out.push(node)
  if (Array.isArray(node.children)) {
    for (const child of node.children) walkTree(child, out)
  }
  return out
}

function makeHookReact() {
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
        if (!(slot in states)) states[slot] = typeof init === 'function' ? init() : init
        return [
          states[slot],
          (val) => {
            states[slot] = typeof val === 'function' ? val(states[slot]) : val
          },
        ]
      },
      useRef(init) {
        const slot = idx++
        if (!(slot in states)) states[slot] = { current: init === undefined ? null : init }
        return states[slot]
      },
      useMemo(fn) {
        return fn()
      },
      useCallback(fn) {
        return fn
      },
      useEffect() {},
      useLayoutEffect() {},
    },
  }
}

// ============================================================================
// Suite 1: Preview panel & loaded content survive directory switches
// ============================================================================
{
  const previewLoaded = []
  const workspaces = [
    { id: 'ws-work', path: 'D:\\Work' },
    { id: 'ws-child', path: 'D:\\Work\\ChildWs' },
  ]
  const readmeEntry = { path: 'D:\\Work\\readme.md', name: 'readme.md', dir: false }
  const folderEntry = { path: 'D:\\Work\\src', name: 'src', dir: true }
  const otherFileEntry = { path: 'D:\\Work\\src\\app.js', name: 'app.js', dir: false }

  let state = {
    focusId: 'w1',
    selection: [],
    anchor: null,
    workspaces,
    windows: [
      {
        id: 'w1',
        kind: 'folder',
        path: 'D:\\Work',
        title: 'Work',
        x: 20,
        y: 20,
        w: 1200,
        h: 700,
        entries: [readmeEntry, folderEntry],
        previewPath: 'D:\\Work\\readme.md',
        previewData: { kind: 'text', name: 'readme.md', text: '# hello' },
        previewError: '',
        previewLoading: false,
      },
    ],
    panelState: null,
  }
  let reconciling = false
  const patch = (next) => {
    state = Object.assign({}, state, next)
    if (reconciling) return
    reconciling = true
    try {
      runtime.reconcile()
    } finally {
      reconciling = false
    }
  }
  const resolveWorkspaceRoot = (target) => {
    let best = ''
    for (const ws of state.workspaces) {
      if (samePath(ws.path, target) || isPathUnder(ws.path, target)) {
        if (!best || ws.path.length > best.length) best = ws.path
      }
    }
    return best || target
  }
  const runtime = createPanelRuntime({
    getState: () => state,
    patch,
    availablePanels: () => ({ ai: true, files: true, preview: true }),
    isWorkspaceRoot: (target) => state.workspaces.some((ws) => samePath(ws.path, target)),
    resolveWorkspaceRoot,
  })
  runtime.registerWindow(state.windows[0])
  runtime.showPanel('w1', 'preview')
  runtime.setPanelWidth('w1', 'preview', 480)

  const patchWindow = (id, next) => {
    patch({ windows: state.windows.map((w) => (w.id === id ? Object.assign({}, w, next) : w)) })
  }
  const winView = (id) => {
    const w = state.windows.find((item) => item.id === id)
    const mw = runtime.stateWindow(id)
    return w ? Object.assign({}, w, { previewOn: Boolean(mw && !mw.panels.preview.hidden) }) : null
  }
  const selService = createSelectionService({
    getState: () => state,
    patch,
    windowById: winView,
    patchWindow,
    loadPreview: async (id, entry) => {
      previewLoaded.push(entry && entry.path)
      if (!entry || entry.dir) return
      patchWindow(id, { previewPath: entry.path, previewData: { kind: 'text', text: entry.name }, previewError: '' })
    },
  })

  // Clicking a folder while file preview is loaded now previews the rich Folder Summary (`allowDirSummary: true`)
  selService.selectOnly(folderEntry.path, 'w1')
  check(
    '1.1 folder selectOnly triggers folder summary preview without breaking open preview panel',
    previewLoaded.length === 1 && previewLoaded[0] === folderEntry.path && state.windows[0].previewError === '',
  )

  // Clearing selection (e.g. clicking blank during navigation) keeps existing preview
  selService.setSelection([], null, 'w1')
  selService.refreshPreviewForSelection('w1')
  check(
    '1.2 refreshPreviewForSelection on empty selection keeps existing preview',
    state.windows[0].previewPath === 'D:\\Work\\readme.md' && state.windows[0].previewError === '',
  )

  // Navigating into plain subfolder, child workspace, parent D:\, and D:\Other preserves preview panel + unit + width
  for (const dest of ['D:\\Work\\src', 'D:\\Work\\ChildWs', 'D:\\', 'D:\\Other']) {
    patchWindow('w1', { path: dest, entries: [otherFileEntry] })
    const mw = runtime.stateWindow('w1')
    check(
      '1.3 preview remains visible & preserves unit after navigating to ' + dest,
      mw.panels.preview.hidden === false &&
        mw.panels.preview.width === 480 &&
        mw.panels.preview.preferredWidth === 480 &&
        mw.panels.preview.units.length === 1 &&
        mw.panels.preview.units[0].path === 'D:\\Work\\readme.md' &&
        state.windows[0].previewPath === 'D:\\Work\\readme.md',
    )
  }

  // Selecting a new file replaces the preview cleanly
  selService.selectOnly(otherFileEntry.path, 'w1')
  await Promise.resolve()
  check(
    '1.4 selecting a new file updates previewPath',
    state.windows[0].previewPath === otherFileEntry.path && previewLoaded.includes(otherFileEntry.path),
  )
}

// ============================================================================
// Suite 2: Recycle Bin unified toolbar, multi-select, marquee, shortcuts, menus
// ============================================================================
{
  const rpcCalls = []
  const restoredEntries = []
  const deletedEntries = []
  const restoredSessions = []
  const purgedSessions = []
  let trashedEmptyCalls = 0
  let sessionEmptyCalls = 0
  let storageData = null
  const origStorage = globalThis.localStorage
  globalThis.localStorage = {
    getItem: () => storageData,
    setItem: (_k, v) => {
      storageData = String(v)
    },
  }

  try {
    let state = {
      focusId: 'trash-1',
      trashTab: 'files',
      menu: null,
      dialog: null,
      workspaces: [],
      windows: [{ id: 'w1', kind: 'folder', path: 'D:\\Work' }],
      trashedSessions: [
        { sessionId: 's-1', title: 'Session 1', workspacePath: 'D:\\Work', childSessionIds: ['sub-1'] },
        { sessionId: 's-2', title: 'Session 2', workspacePath: 'D:\\Work', childSessionIds: [] },
      ],
    }
    const patch = (next) => {
      state = Object.assign({}, state, next)
    }
    const tips = []
    const wsActions = createWorkspaceActions({
      getState: () => state,
      patch,
      rpc: async (action, payload) => {
        rpcCalls.push({ action, payload })
        return { ok: true }
      },
      baseName,
      samePath,
      loadWorkspaces: async () => [],
      setTip: (msg) => tips.push(msg),
      describeError: String,
      resetWindowAi: () => {},
      focusOrOpenPath: () => {},
    })
    // Seed 3 deleted workspaces
    storageData = JSON.stringify([
      { id: 'ws-d1', path: 'D:\\Old1', title: 'Old1', deletedAt: 100 },
      { id: 'ws-d2', path: 'D:\\Old2', title: 'Old2', deletedAt: 200 },
      { id: 'ws-d3', path: 'D:\\Old3', title: 'Old3', deletedAt: 300 },
    ])
    wsActions.load()

    const tDict = { restore: '还原', delete: '删除', emptyTrash: '清空回收站', refresh: '刷新', trashEmpty: '空' }
    const mutations = {
      restoreTrashItems: async (list) => restoredEntries.push(list),
      deleteTrashItems: async (list) => deletedEntries.push(list),
      emptyTrash: () => {
        trashedEmptyCalls += 1
      },
    }
    const registry = createContextMenuRegistry({ getState: () => state, patch })
    registerTrashContextMenus(registry, {
      t: (k) => tDict[k] || k,
      getState: () => state,
      mutations,
      loadTrash: () => {},
      getDeletedWorkspaces: wsActions.getDeleted,
      restoreWorkspaces: wsActions.restoreWorkspaces,
      confirmRestoreWorkspaces: wsActions.confirmRestoreWorkspaces,
      forgetWorkspaces: wsActions.forgetWorkspaces,
      confirmForgetWorkspaces: wsActions.confirmForgetWorkspaces,
      emptyDeletedWorkspaces: wsActions.emptyDeletedWorkspaces,
      restoreTrashedSessions: async (list) => restoredSessions.push(list),
      purgeTrashedSessions: (list) => purgedSessions.push(list),
      emptyTrashedSessions: () => {
        sessionEmptyCalls += 1
      },
      loadTrashedSessions: async () => {},
    })

    const fake = makeHookReact()
    const trashBody = createTrashBody({
      h,
      React: fake.api,
      getState: () => state,
      patch,
      t: (k) => tDict[k] || k,
      mutations,
      loadTrash: () => {},
      getDeletedWorkspaces: wsActions.getDeleted,
      baseName,
      restoreWorkspace: wsActions.restoreWorkspace,
      restoreWorkspaces: wsActions.restoreWorkspaces,
      confirmRestoreWorkspaces: wsActions.confirmRestoreWorkspaces,
      forgetWorkspace: wsActions.forgetWorkspace,
      forgetWorkspaces: wsActions.forgetWorkspaces,
      confirmForgetWorkspaces: wsActions.confirmForgetWorkspaces,
      emptyDeletedWorkspaces: wsActions.emptyDeletedWorkspaces,
      restoreTrashedSessions: async (list) => restoredSessions.push(list),
      purgeTrashedSessions: (list) => purgedSessions.push(list),
      emptyTrashedSessions: () => {
        sessionEmptyCalls += 1
      },
      loadTrashedSessions: async () => {},
      contextMenu: registry,
    })

    const trashWin = {
      id: 'trash-1',
      kind: 'trash',
      entries: [
        { id: 't1', name: 'a.txt', originalPath: 'D:\\Work\\a.txt', dir: false },
        { id: 't2', name: 'b.txt', originalPath: 'D:\\Work\\b.txt', dir: false },
        { id: 't3', name: 'c.txt', originalPath: 'D:\\Work\\c.txt', dir: false },
      ],
    }
    const renderTrash = () => {
      fake.reset()
      return walkTree(mountTree(trashBody.TrashBody({ win: trashWin })))
    }

    // Check files tab unified toolbar & zero inline buttons
    let nodes = renderTrash()
    let rows = nodes.filter((n) => n.props && n.props['data-fm-trash-item-id'])
    let countNode = nodes.find((n) => n.props && n.props['data-fm-trash-selected-count'] === '1')
    let listNode = nodes.find((n) => n.props && n.props['data-fm-trash-list'] === '1')
    check(
      '2.1 files tab renders list viewport & count pill "已选 0"',
      Boolean(listNode && countNode) && countNode.children[0] === '已选 0',
    )
    check('2.2 files tab rows have no inline buttons', !rows.some((r) => walkTree(r).some((x) => x.type === 'button')))

    // Shift+Click multi-select on files tab + selectAll + deleteSelected
    rows[0].props.onClick({ stopPropagation: () => {} })
    nodes = renderTrash()
    rows = nodes.filter((n) => n.props && n.props['data-fm-trash-item-id'])
    rows[2].props.onClick({ stopPropagation: () => {}, shiftKey: true })
    nodes = renderTrash()
    countNode = nodes.find((n) => n.props && n.props['data-fm-trash-selected-count'] === '1')
    check('2.3 Shift+Click range selects 3 files', countNode.children[0] === '已选 3')
    trashBody.deleteSelected()
    check('2.4 deleteSelected deletes all 3 files', deletedEntries.length === 1 && deletedEntries[0].length === 3)

    // Workspaces tab: no inline buttons, unified toolbar, multi-select, direct forgetWorkspaces, confirm emptyDeletedWorkspaces
    state.trashTab = 'workspaces'
    nodes = renderTrash()
    let wsRows = nodes.filter((n) => n.props && n.props['data-fm-trash-ws-row'])
    check(
      '2.5 workspaces tab rows have zero inline buttons',
      wsRows.length === 3 && !wsRows.some((r) => walkTree(r).some((x) => x.type === 'button')),
    )
    check(
      '2.6 workspaces tab toolbar has 恢复 / 移除记录 / 清空记录',
      Boolean(
        nodes.find((n) => n.props && n.props['data-fm-trash-ws-action'] === 'restore') &&
        nodes.find((n) => n.props && n.props['data-fm-trash-ws-action'] === 'forget') &&
        nodes.find((n) => n.props && n.props['data-fm-trash-ws-action'] === 'empty'),
      ),
    )
    // Right-click workspace row & blank context menu
    wsRows[0].props.onContextMenu({ clientX: 50, clientY: 60, preventDefault: () => {}, stopPropagation: () => {} })
    check(
      '2.7 workspace row context menu exposes 恢复 & 移除记录',
      state.menu &&
        state.menu.targetKind === 'trash-workspace' &&
        state.menu.items.some((x) => x.id === 'trash.workspace.restore') &&
        state.menu.items.some((x) => x.id === 'trash.workspace.forget'),
    )
    listNode = nodes.find((n) => n.props && n.props['data-fm-trash-list'] === '1')
    listNode.props.onContextMenu({ clientX: 50, clientY: 60, preventDefault: () => {}, stopPropagation: () => {} })
    check(
      '2.8 workspace blank context menu exposes 清空工作区记录…',
      state.menu && state.menu.items.some((x) => x.id === 'trash.workspace.blank.empty'),
    )

    // Ctrl+Click select 2 workspaces -> click toolbar restoreWorkspaces (confirm dialog first)
    nodes = renderTrash()
    wsRows = nodes.filter((n) => n.props && n.props['data-fm-trash-ws-row'])
    wsRows[0].props.onClick({ stopPropagation: () => {} })
    nodes = renderTrash()
    wsRows = nodes.filter((n) => n.props && n.props['data-fm-trash-ws-row'])
    wsRows[1].props.onClick({ stopPropagation: () => {}, ctrlKey: true })
    nodes = renderTrash()
    countNode = nodes.find((n) => n.props && n.props['data-fm-trash-selected-count'] === '1')
    check('2.9 Ctrl+Click selects 2 workspaces', countNode.children[0] === '已选 2')
    const wsRestoreBtn = nodes.find((n) => n.props && n.props['data-fm-trash-ws-action'] === 'restore')
    wsRestoreBtn.props.onClick()
    check(
      '2.10a toolbar workspace restore opens confirm dialog before restoring',
      state.dialog &&
        state.dialog.kind === 'confirm' &&
        rpcCalls.filter((c) => c.action === 'workspaceCreate').length === 0,
    )
    await state.dialog.onConfirm()
    state.dialog = null
    check(
      '2.10b confirming batch restoreWorkspaces restores both and leaves 1 in deletedWorkspaces',
      rpcCalls.filter((c) => c.action === 'workspaceCreate').length === 2 && wsActions.getDeleted().length === 1,
    )

    // Test forgetWorkspaces + emptyDeletedWorkspaces (both with confirm dialog)
    wsActions.forgetWorkspaces([])
    wsActions.emptyDeletedWorkspaces()
    check(
      '2.11 emptyDeletedWorkspaces opens confirm dialog before clearing',
      state.dialog && state.dialog.kind === 'confirm' && wsActions.getDeleted().length === 1,
    )
    state.dialog.onConfirm()
    check(
      '2.12 confirming emptyDeletedWorkspaces clears remaining workspace records',
      wsActions.getDeleted().length === 0,
    )

    // Re-seed deletedWorkspaces for selectAll / deleteSelected confirmed forget check
    storageData = JSON.stringify([
      { id: 'ws-a', path: 'D:\\A', title: 'A', deletedAt: 10 },
      { id: 'ws-b', path: 'D:\\B', title: 'B', deletedAt: 20 },
    ])
    wsActions.load()
    state.dialog = null
    renderTrash()
    trashBody.selectAll()
    nodes = renderTrash()
    countNode = nodes.find((n) => n.props && n.props['data-fm-trash-selected-count'] === '1')
    check('2.13 trashBody.selectAll() selects all workspaces on active tab', countNode.children[0] === '已选 2')
    trashBody.deleteSelected()
    check(
      '2.14a Delete on workspaces opens confirm dialog without deleting immediately',
      state.dialog && state.dialog.kind === 'confirm' && wsActions.getDeleted().length === 2,
    )
    state.dialog.onConfirm()
    check('2.14b confirming workspace forget removes selected records', wsActions.getDeleted().length === 0)

    // Sessions tab: zero inline buttons, multi-select, marquee simulation
    state.trashTab = 'sessions'
    nodes = renderTrash()
    let sessRows = nodes.filter((n) => n.props && n.props['data-fm-trash-session-row'])
    check(
      '2.15 sessions tab rows have zero inline buttons',
      sessRows.length === 2 && !sessRows.some((r) => walkTree(r).some((x) => x.type === 'button')),
    )
    sessRows[0].props.onContextMenu({ clientX: 30, clientY: 40, preventDefault: () => {}, stopPropagation: () => {} })
    check(
      '2.16 session row context menu exposes 恢复会话 & 永久删除…',
      state.menu &&
        state.menu.targetKind === 'trash-session' &&
        state.menu.items.some((x) => x.id === 'trash.session.restore') &&
        state.menu.items.some((x) => x.id === 'trash.session.purge'),
    )

    // Marquee drag simulation on `.fm-trash-list` (with fake DOM globals)
    const origWindow = globalThis.window
    const origDocument = globalThis.document
    const origRaf = globalThis.requestAnimationFrame
    const origCancelRaf = globalThis.cancelAnimationFrame
    const listeners = {}
    const fakeMarqueeEl = { style: {}, parentNode: null }
    const rowBoxes = [
      { getAttribute: () => 's-1', getBoundingClientRect: () => ({ left: 10, right: 300, top: 10, bottom: 40 }) },
      { getAttribute: () => 's-2', getBoundingClientRect: () => ({ left: 10, right: 300, top: 45, bottom: 75 }) },
    ]
    const fakeListEl = {
      scrollTop: 0,
      scrollLeft: 0,
      scrollHeight: 200,
      clientHeight: 200,
      getBoundingClientRect: () => ({ left: 0, right: 400, top: 0, bottom: 200, height: 200 }),
      querySelectorAll: () => rowBoxes,
    }
    globalThis.window = {
      addEventListener: (ev, fn) => {
        listeners[ev] = fn
      },
      removeEventListener: (ev) => {
        delete listeners[ev]
      },
    }
    globalThis.document = {
      body: {
        style: { userSelect: '' },
        appendChild: (el) => {
          fakeMarqueeEl.parentNode = { removeChild: () => {} }
        },
      },
      createElement: () => fakeMarqueeEl,
    }
    const rafQueue = []
    globalThis.requestAnimationFrame = (cb) => {
      rafQueue.push(cb)
      return rafQueue.length
    }
    globalThis.cancelAnimationFrame = () => {
      rafQueue.length = 0
    }
    try {
      // Clear selection first
      listNode = nodes.find((n) => n.props && n.props['data-fm-trash-list'] === '1')
      listNode.props.onClick({ stopPropagation: () => {} })
      nodes = renderTrash()
      listNode = nodes.find((n) => n.props && n.props['data-fm-trash-list'] === '1')
      // Start drag over y=5..55 (intersects both s-1 and s-2)
      listNode.props.onPointerDown({
        button: 0,
        clientX: 20,
        clientY: 5,
        target: fakeListEl,
        currentTarget: fakeListEl,
      })
      listeners.pointermove({ clientX: 60, clientY: 55, preventDefault: () => {} })
      for (const fn of rafQueue.splice(0, rafQueue.length)) fn()
      listeners.pointerup({})
      // Trailing synthetic click must be suppressed and keep all 2 selected!
      listNode.props.onClick({ stopPropagation: () => {} })
      nodes = renderTrash()
      countNode = nodes.find((n) => n.props && n.props['data-fm-trash-selected-count'] === '1')
      check(
        '2.17 marquee drag in .fm-trash-list selects intersected rows and suppresses trailing blank click',
        countNode.children[0] === '已选 2',
      )
    } finally {
      globalThis.window = origWindow
      globalThis.document = origDocument
      globalThis.requestAnimationFrame = origRaf
      globalThis.cancelAnimationFrame = origCancelRaf
    }
  } finally {
    globalThis.localStorage = origStorage
  }
}

// ============================================================================
// Suite 3: Workspace subfolder mounting, auto subfolder reference & "设为工作区"
// ============================================================================
{
  const rpcCalls = []
  const reducer = createConversationReducer({ trace: () => {}, build: 'test' })
  let state = {
    windows: [
      {
        id: 'w1',
        kind: 'folder',
        path: 'D:\\Work\\src',
        title: 'src',
        x: 0,
        y: 0,
        w: 900,
        h: 600,
        input: '',
        composer: { attachments: [], references: [], autoFolderRef: '' },
      },
    ],
    workspaces: [
      { id: 'ws-parent', path: 'D:\\Work', sessionIds: ['s-parent'] },
      { id: 'ws-child', path: 'D:\\Work\\ChildWs', sessionIds: ['s-child'] },
    ],
    sessions: [
      { sessionId: 's-parent', title: 'Parent Session', cwd: 'D:\\Work', updatedAt: 200 },
      { sessionId: 's-child', title: 'Child Session', cwd: 'D:\\Work\\ChildWs', updatedAt: 300 },
    ],
    archivedIds: [],
    pinnedIds: [],
    selection: [],
    panelState: null,
    info: { ai: true, preview: true },
  }
  let reconciling = false
  const patch = (next) => {
    state = Object.assign({}, state, next)
    if (reconciling) return
    reconciling = true
    try {
      runtime.reconcile()
    } finally {
      reconciling = false
    }
  }
  const resolveWorkspaceRoot = (target) => {
    let best = ''
    for (const ws of state.workspaces) {
      if (samePath(ws.path, target) || isPathUnder(ws.path, target)) {
        if (!best || ws.path.length > best.length) best = ws.path
      }
    }
    return best || target
  }
  const runtime = createPanelRuntime({
    getState: () => state,
    patch,
    availablePanels: () => ({ ai: true, files: true, preview: true }),
    isWorkspaceRoot: (target) => state.workspaces.some((ws) => samePath(ws.path, target)),
    resolveWorkspaceRoot,
  })
  runtime.registerWindow(state.windows[0])

  const rawWindow = (id) => state.windows.find((w) => w && w.id === id) || null
  const windowById = (id) => {
    const found = runtime.unitOf(id)
    if (found) return found.unit
    const win = rawWindow(id)
    if (!win) return null
    const ai = runtime.activeUnitOf(win.id)
    return Object.assign({}, win, {
      composer: win.composer,
      activeUnit: ai,
    })
  }
  const patchWindow = (id, next) => {
    const found = runtime.unitOf(id)
    if (found) {
      runtime.patchAiUnit(id, next)
      return
    }
    patch({ windows: state.windows.map((w) => (w.id === id ? Object.assign({}, w, next) : w)) })
  }
  const COMPOSER_KEYS = new Set([
    'attachments',
    'references',
    'autoFolderRef',
    'mentions',
    'slash',
    'slashCaret',
    'slashCatalog',
    'slashSeq',
    'slashPending',
    'slashNotified',
  ])
  const patchWindowAi = (id, p) => {
    const found = runtime.unitOf(id)
    if (found) {
      runtime.patchAiUnit(found.unit.id, p)
      return
    }
    const win = rawWindow(id)
    if (!win) return
    const compPatch = {}
    const sessPatch = {}
    for (const k of Object.keys(p)) {
      if (COMPOSER_KEYS.has(k)) compPatch[k] = p[k]
      else if (k !== 'active') sessPatch[k] = p[k]
    }
    if (Object.keys(compPatch).length > 0) {
      patchWindow(id, { composer: Object.assign({}, win.composer, compPatch) })
    }
    if (Object.prototype.hasOwnProperty.call(sessPatch, 'sessionId')) {
      const sid = String(sessPatch.sessionId || '')
      runtime.ensureUnitForSession(id, sid)
      runtime.setWindowActiveSession(id, sid)
    }
    const unit = runtime.activeUnitOf(id)
    if (unit && Object.keys(sessPatch).length > 0) runtime.patchAiUnit(unit.id, sessPatch)
    if (p.active === true) runtime.showPanel(id, 'ai')
  }

  // Verify initial window opened directly inside plain subfolder mounts parent workspace
  check(
    '3.1 window opened directly at D:\\Work\\src mounts D:\\Work',
    runtime.stateWindow('w1').workspacePath === 'D:\\Work' && runtime.stateWindow('w1').workspaceKey === 'd:\\work',
  )

  const sessionMeta = createSessionMeta({ getState: () => state, samePath, isSubagentSession: () => false })
  const { SessionTabs } = createSessionTabs({
    h,
    React: makeHookReact().api,
    getState: () => state,
    patch,
    samePath,
    sessionMeta,
    convCache: new Map(),
    switchWindowSession: async () => {},
    startNewSession: async () => {},
    focusWindow: () => {},
    sessionMenuItems: () => [],
    isDeletedWorkspacePath: () => false,
    isSubagentSession: () => false,
    runtime,
  })
  const tabLabels = (win) =>
    walkTree(SessionTabs({ win }))
      .filter((n) => n.props && n.props.className && String(n.props.className).includes('fm-tab-label'))
      .map((n) => n.children[0])

  check(
    '3.2 SessionTabs at plain subfolder D:\\Work\\src mounts parent sessions',
    JSON.stringify(tabLabels(state.windows[0])) === JSON.stringify(['Parent Session']),
  )

  // Entering registered child workspace switches SessionTabs to ChildWs
  patchWindow('w1', { path: 'D:\\Work\\ChildWs', title: 'ChildWs' })
  check(
    '3.3 SessionTabs inside child workspace D:\\Work\\ChildWs mounts child sessions',
    JSON.stringify(tabLabels(state.windows[0])) === JSON.stringify(['Child Session']),
  )

  // Navigating back up to D:\Work or D:\Work\src mounts D:\Work again
  patchWindow('w1', { path: 'D:\\Work', title: 'Work' })
  check(
    '3.4 Navigating back up to D:\\Work restores parent sessions',
    JSON.stringify(tabLabels(state.windows[0])) === JSON.stringify(['Parent Session']),
  )

  // Subfolder auto reference & references.remove not hiding AI panel
  patchWindow('w1', { path: 'D:\\Work\\src', title: 'src' })
  runtime.showPanel('w1', 'ai')
  let resetCalls = 0
  const refs = createReferences({
    windowById,
    patchWindowAi,
    resetWindowAi: () => {
      resetCalls += 1
    },
    baseName,
    isAiPanelVisible: (id) => !runtime.stateWindow(id).panels.ai.hidden,
  })
  const syncAutoRef = (id, forceNew) => {
    const win = rawWindow(id)
    const mounted = runtime.stateWindow(id).workspacePath
    const inSub = Boolean(mounted && !samePath(win.path, mounted))
    const prevAuto = win.composer.autoFolderRef || ''
    const stripped = prevAuto
      ? win.composer.references.filter((r) => !samePath(r.path, prevAuto))
      : win.composer.references.slice()
    if (forceNew || (!runtime.activeSessionOf(id) && !win.input.trim())) {
      if (inSub) {
        patchWindowAi(id, {
          references: stripped.concat([{ path: win.path, name: baseName(win.path) }]),
          autoFolderRef: win.path,
        })
      } else {
        patchWindowAi(id, { references: stripped, autoFolderRef: '' })
      }
    }
  }
  const polling = createPolling({
    getState: () => state,
    rpc: async () => ({ frames: [], cursor: 0 }),
    windowById,
    patchWindow,
    patchWindowAi,
    applyEvent: reducer.applyEvent,
    applyFrame: reducer.applyFrame,
    createConversation: reducer.createConversation,
    convCache: new Map(),
    syncSessionOptions: async () => {},
    scrollFlowToEnd: () => {},
    loadSessions: async () => [],
    describeError: String,
  })
  const sessActions = createSessionActions({
    getState: () => state,
    rpc: async () => ({ ok: true }),
    windowById,
    patchWindow,
    patchWindowAi,
    createConversation: reducer.createConversation,
    applyEvent: reducer.applyEvent,
    convCache: new Map(),
    polling,
    viewState: { focusInput: () => {} },
    sessionMeta,
    samePath,
    loadSessions: async () => state.sessions,
    loadWorkspaces: async () => state.workspaces,
    isDeletedWorkspacePath: () => false,
    debugLog: () => {},
    describeError: String,
    setTip: () => {},
    resetWindowAi: () => {},
    flowNodes: new Map(),
    drafts: createDrafts({ storage: null }),
    runtime,
    showAiPanel: () => runtime.showPanel('w1', 'ai'),
    onNewSession: (id) => syncAutoRef(id, true),
  })

  await sessActions.startNewSession('w1')
  check(
    '3.5 clicking + in plain subfolder D:\\Work\\src adds subfolder reference chip',
    state.windows[0].composer.references.some((r) => samePath(r.path, 'D:\\Work\\src')) &&
      state.windows[0].composer.autoFolderRef === 'D:\\Work\\src',
  )

  // Removing chip via × keeps AI panel visible
  refs.remove('w1', 'D:\\Work\\src')
  check(
    '3.6 clicking × on subfolder reference removes chip without closing AI panel',
    state.windows[0].composer.references.length === 0 &&
      runtime.stateWindow('w1').panels.ai.hidden === false &&
      resetCalls === 0,
  )

  // Navigating to another subfolder with blank input updates reference chip
  patchWindow('w1', { path: 'D:\\Work\\docs', title: 'docs' })
  syncAutoRef('w1', false)
  check(
    '3.7 navigating with blank input updates autoFolderRef to D:\\Work\\docs',
    state.windows[0].composer.references.length === 1 &&
      samePath(state.windows[0].composer.references[0].path, 'D:\\Work\\docs'),
  )

  // Navigating back to workspace root clears autoFolderRef chip
  patchWindow('w1', { path: 'D:\\Work', title: 'Work' })
  syncAutoRef('w1', false)
  check('3.8 returning to workspace root clears autoFolderRef', state.windows[0].composer.references.length === 0)

  // New session sent from plain subfolder reuses parent workspace D:\Work without creating child workspace
  patchWindow('w1', { path: 'D:\\Work\\src', title: 'src', input: '检查一下 src' })
  const queues = createWorkspaceQueues()
  const composer = createComposer({
    getState: () => state,
    rpc: async (action, payload) => {
      rpcCalls.push({ action, payload })
      if (action === 'sessionCreate') return { sessionId: 's-new-in-parent' }
      return { ok: true, accepted: true }
    },
    windowById,
    patchWindow,
    patchWindowAi,
    createConversation: reducer.createConversation,
    polling,
    loadSessions: async () => state.sessions,
    loadWorkspaces: async () => state.workspaces,
    aiOptions: { applyPendingAiOptions: async () => {} },
    ensureWorkspaceFor: async (win) => {
      const mw = runtime.stateWindow(win.id)
      const existing = state.workspaces.find((ws) => samePath(ws.path, mw.workspacePath))
      return existing ? existing.id : 'ws-unexpected'
    },
    setTip: () => {},
    describeError: String,
    debugLog: () => {},
    newRequestId: () => 'req-1',
    drafts: createDrafts({ storage: null }),
    runtime,
    queues,
    workspaceKeyOf: (winId) => runtime.stateWindow(winId).workspaceKey,
    targetSession: (winId) => runtime.activeSessionOf(winId),
    ensurePanel: (winId) => runtime.showPanel(winId, 'ai'),
  })
  queues.setRunner((k, e) => composer.runQueuedSend(k, e))
  await composer.submitWindowInput('w1')
  await new Promise((r) => setTimeout(r, 25))
  const createCall = rpcCalls.find((c) => c.action === 'sessionCreate')
  check(
    '3.9 new session in plain subfolder binds to ws-parent (D:\\Work) and sets unit folderPath to D:\\Work',
    createCall &&
      createCall.payload.workspaceId === 'ws-parent' &&
      !rpcCalls.some((c) => c.action === 'workspaceCreate') &&
      samePath(runtime.activeUnitOf('w1').ai.folderPath, 'D:\\Work'),
  )
  polling.dispose()

  // Context menu "设为工作区" & "将当前文件夹设为工作区"
  const wsFolders = createWorkspaceFolders({ getState: () => state })
  const wsActions = createWorkspaceActions({
    getState: () => state,
    patch,
    rpc: async (action, payload) => {
      rpcCalls.push({ action, payload })
      return { id: 'ws-created', path: payload.path }
    },
    baseName,
    samePath,
    loadWorkspaces: async () => state.workspaces,
    setTip: () => {},
    describeError: String,
    resetWindowAi: () => {},
    focusOrOpenPath: () => {},
  })
  const menus = createMenus({
    getState: () => state,
    patch,
    rpc: async () => ({ ok: true }),
    t: (k) => k,
    setTip: () => {},
    describeError: String,
    baseName,
    dirName,
    refreshPath: () => {},
    refreshHistoryState: () => {},
    selection: { ensureSelected: () => {}, selectOnly: () => {}, getSelection: () => [] },
    clipboard: { copySelection: () => {}, pasteInto: () => {} },
    mutations: {},
    addAiReferences: () => {},
    focusWindowInput: () => {},
    showAiPanel: () => {},
    panelDefs: PANEL_DEFS,
    windowById,
    openWindow: () => {},
    navigateWindow: () => {},
    togglePreview: () => {},
    undoLast: async () => {},
    redoLast: async () => {},
    cycleWallpaper: () => {},
    workspaceFolders: wsFolders,
    workspaceActions: wsActions,
  })
  const plainFolderMenu = menus.entryMenuItems({ path: 'D:\\Work\\src', name: 'src', dir: true }, state.windows[0])
  const rootFolderMenu = menus.entryMenuItems(
    { path: 'D:\\Work\\ChildWs', name: 'ChildWs', dir: true },
    state.windows[0],
  )
  check(
    '3.10 "设为工作区" shows on non-workspace folder and hides on workspace root',
    plainFolderMenu.some((x) => x.id === 'create-workspace') &&
      !rootFolderMenu.some((x) => x.id === 'create-workspace'),
  )
  const subBlankMenu = menus.blankMenuItems('D:\\Work\\src', { window: state.windows[0] })
  const rootBlankMenu = menus.blankMenuItems('D:\\Work', { window: state.windows[0] })
  check(
    '3.11 "将当前文件夹设为工作区" shows on non-workspace blank area and hides on root',
    subBlankMenu.some((x) => x.id === 'blank.create-workspace') &&
      !rootBlankMenu.some((x) => x.id === 'blank.create-workspace'),
  )
  subBlankMenu.find((x) => x.id === 'blank.create-workspace').onClick()
  await new Promise((r) => setTimeout(r, 10))
  check(
    '3.12 invoking blank.create-workspace calls workspaceCreate with current folder',
    rpcCalls.some((c) => c.action === 'workspaceCreate' && samePath(c.payload.path, 'D:\\Work\\src')),
  )
}

// ============================================================================
// Suite 4: Busy AI panel thinking/process scrollport stability & turn/end
// ============================================================================
{
  const hookReact = makeHookReact()
  const rowsView = createRowsView({
    h,
    React: hookReact.api,
    rpc: async () => ({}),
    copyText: () => {},
  })
  const { AiUnitView } = createAiUnitView({
    h,
    React: hookReact.api,
    rowsView,
    flowNodes: new Map(),
    getDragSelection: () => [],
    setDropTarget: () => {},
    clearDropTarget: () => {},
    hideDropTip: () => {},
    references: { add: () => {} },
    focusWindowInput: () => {},
    setTip: () => {},
    baseName,
    loadEarlier: () => Promise.resolve(),
    forkAtMessage: () => Promise.resolve(),
    openInHost: () => {},
    stopWindow: () => {},
    scrollToEnd: () => {},
    withdrawQueued: () => Promise.resolve(),
    sendQueuedNow: () => Promise.resolve(),
    rpc: async () => ({}),
    patchWindowAi: () => {},
  })

  const conv = {
    sessionId: 'sess-ai-1',
    header: { cwd: 'D:\\Work' },
    rows: [
      { key: 'seq:1', kind: 'user', seq: 1, turn: 1, text: 'Inspect project', time: 1000 },
      {
        key: 'seq:2',
        kind: 'assistant',
        seq: 2,
        turn: 1,
        blocks: [{ type: 'reasoning', text: 'First thought' }],
        time: 1100,
      },
      {
        key: 'call:c1',
        kind: 'tool',
        callId: 'c1',
        turn: 1,
        name: 'read',
        arguments: '{}',
        status: 'running',
        time: 1200,
      },
    ],
    live: null,
    turns: {},
  }
  const win = {
    id: 'w1',
    path: 'D:\\Work',
    aiWidth: 420,
    ai: { sessionId: 'sess-ai-1', busy: true, conv, pending: [] },
  }
  const renderUnit = () => {
    hookReact.reset()
    const raw = AiUnitView({ win })
    return {
      raw: walkTree(raw),
      nodes: walkTree(mountTree(raw)),
    }
  }

  // 1) Initial render: ProcessRow is collapsed; user clicks/expands it
  let res = renderUnit()
  let nodes = res.nodes
  let processVitem = nodes.find((n) => n.props && n.props['data-row-kind'] === 'process')
  let processDisclosure = nodes.find((n) => n.type === 'details' && n.props && n.props['data-row-kind'] === 'process')
  check(
    '4.1 initial ProcessRow has stable mount key & starts collapsed',
    Boolean(processVitem && processDisclosure) && processDisclosure.props['data-open'] === 'false',
  )
  // Simulate user toggling the ProcessRow open
  const convRowEl = res.raw.find(
    (n) => n.props && n.props.row && n.props.row.kind === 'process' && n.props.onProcessOpenChange,
  )
  convRowEl.props.onProcessOpenChange(convRowEl.props.mountId, convRowEl.props.row.turn, true)

  res = renderUnit()
  nodes = res.nodes
  processDisclosure = nodes.find((n) => n.type === 'details' && n.props && n.props['data-row-kind'] === 'process')
  check(
    '4.2 expanding ProcessRow updates data-open to true',
    processDisclosure && processDisclosure.props['data-open'] === 'true',
  )

  // 2) Complete tool c1 and append reasoning + tool c2 (process row key changes from process:call:c1 -> process:call:c2!)
  conv.rows[2].status = 'ok'
  conv.rows[2].result = 'ok'
  conv.rows.push(
    {
      key: 'seq:3',
      kind: 'assistant',
      seq: 3,
      turn: 1,
      blocks: [{ type: 'reasoning', text: 'Second thought' }],
      time: 1300,
    },
    {
      key: 'call:c2',
      kind: 'tool',
      callId: 'c2',
      turn: 1,
      name: 'grep',
      arguments: '{}',
      status: 'ok',
      result: 'found',
      time: 1400,
    },
  )
  res = renderUnit()
  nodes = res.nodes
  processVitem = nodes.find((n) => n.props && n.props['data-row-kind'] === 'process')
  processDisclosure = nodes.find((n) => n.type === 'details' && n.props && n.props['data-row-kind'] === 'process')
  const groupBodyEl = nodes.find(
    (n) => n.props && typeof n.props.className === 'string' && n.props.className.includes('fm-ai-process-body'),
  )
  check(
    '4.3 adding & finishing new process rows keeps ProcessRow open and retains stable mount key',
    processVitem.props['data-row-key'] === 'process:call:c2' &&
      processDisclosure.props['data-open'] === 'true' &&
      Boolean(groupBodyEl),
  )

  // 3) Finish Turn 1 (turn/end -> busy: false) and add final answer: Turn 1 must NOT auto-collapse!
  conv.rows.push({
    key: 'seq:4',
    kind: 'assistant',
    seq: 4,
    turn: 1,
    blocks: [{ type: 'text', text: 'Done turn 1' }],
    time: 1500,
  })
  win.ai.busy = false
  res = renderUnit()
  nodes = res.nodes
  const turn1Bar = nodes.find((n) => n.props && n.props['data-row-kind'] === 'turn-process')
  const turn1Btn = turn1Bar && walkTree(turn1Bar).find((n) => n.type === 'button')
  const turn1VitemHidden = nodes.some((n) => n.props && n.props['data-row-kind'] === 'process' && n.props.hidden)
  check(
    '4.4 turn/end does NOT auto-collapse turn 1 where ProcessRow was manually expanded',
    turn1Btn && turn1Btn.props['aria-expanded'] === 'true' && !turn1VitemHidden,
  )

  // 4) Start Turn 2 with live streaming ReasoningBlock: expand live ReasoningBlock -> commit into ProcessRow -> stays open!
  conv.rows.push({ key: 'seq:5', kind: 'user', seq: 5, turn: 2, text: 'Turn 2 question', time: 2000 })
  conv.live = { turn: 2, reasoning: 'Streaming reasoning step\n\nSecond line', text: '' }
  win.ai.busy = true
  res = renderUnit()
  const liveRbCall = res.raw.find((n) => n.type === rowsView.ReasoningBlock && n.props && n.props.running === true)
  check(
    '4.5 live streaming ReasoningBlock exposes controlledOpen + onUserOpenChange',
    Boolean(liveRbCall && typeof liveRbCall.props.onUserOpenChange === 'function'),
  )
  liveRbCall.props.onUserOpenChange(true)

  // Commit Turn 2 reasoning + tool and clear live
  conv.live = null
  conv.rows.push(
    {
      key: 'seq:6',
      kind: 'assistant',
      seq: 6,
      turn: 2,
      blocks: [{ type: 'reasoning', text: 'Streaming reasoning step\n\nSecond line' }],
      time: 2100,
    },
    {
      key: 'call:c3',
      kind: 'tool',
      callId: 'c3',
      turn: 2,
      name: 'read',
      arguments: '{}',
      status: 'running',
      time: 2200,
    },
  )
  res = renderUnit()
  nodes = res.nodes
  const t2Disclosures = nodes.filter((n) => n.type === 'details' && n.props && n.props['data-row-kind'] === 'process')
  const t2ProcessDisclosure = t2Disclosures[1]
  const t2Reasoning =
    t2ProcessDisclosure &&
    walkTree(t2ProcessDisclosure).find((n) => n.type === 'details' && n.props && n.props['data-variant'] === 'think')
  check(
    '4.6 committing expanded live ReasoningBlock auto-expands committed ProcessRow & ReasoningBlock',
    t2ProcessDisclosure &&
      t2ProcessDisclosure.props['data-open'] === 'true' &&
      t2Reasoning &&
      t2Reasoning.props['data-open'] === 'true',
  )

  // Finish Turn 2 -> remains expanded! Also verify Turn 3 (never expanded) auto-collapses normally
  conv.rows[conv.rows.length - 1].status = 'ok'
  conv.rows.push(
    { key: 'seq:7', kind: 'assistant', seq: 7, turn: 2, blocks: [{ type: 'text', text: 'Done turn 2' }], time: 2300 },
    { key: 'seq:8', kind: 'user', seq: 8, turn: 3, text: 'Turn 3', time: 3000 },
    {
      key: 'seq:8b',
      kind: 'assistant',
      seq: 8.5,
      turn: 3,
      blocks: [{ type: 'reasoning', text: 'Untouched thought' }],
      time: 3050,
    },
    { key: 'call:c4', kind: 'tool', callId: 'c4', turn: 3, name: 'read', arguments: '{}', status: 'ok', time: 3100 },
    { key: 'seq:9', kind: 'assistant', seq: 9, turn: 3, blocks: [{ type: 'text', text: 'Done turn 3' }], time: 3200 },
  )
  win.ai.busy = false
  res = renderUnit()
  nodes = res.nodes
  const allProcessVitems = nodes.filter(
    (n) => n.props && n.props.className === 'fm-ai-vitem' && n.props['data-row-kind'] === 'process',
  )
  check(
    '4.7 completed turns preserve manual expansion (turns 1 & 2) while folding untouched turn 3',
    allProcessVitems.length === 3 &&
      !allProcessVitems[0].props.hidden &&
      !allProcessVitems[1].props.hidden &&
      allProcessVitems[2].props.hidden === true,
    allProcessVitems.map((n) => ({ key: n.props['data-row-key'], hidden: n.props.hidden })),
  )
}

// ============================================================================
// Suite 5: Recycle Bin confirm dialogs + 0ms .fm-file-ops progress + refresh
// ============================================================================
{
  const trashStore = [
    { id: 'tr-1', name: 'one.txt', originalPath: 'D:\\Work\\one.txt' },
    { id: 'tr-2', name: 'two.txt', originalPath: 'D:\\Work\\two.txt' },
  ]
  const mgr = createFileOpManager({
    trash: {
      root: 'C:\\tmp\\trash',
      list: async () => ({ root: 'C:\\tmp\\trash', entries: trashStore.slice() }),
      storedPathOf: async (id) => 'C:\\tmp\\trash\\' + id,
      restore: async (id) => ({ destination: 'D:\\Work\\' + id }),
      remove: async (ids) => {
        for (const id of ids) {
          const idx = trashStore.findIndex((e) => e.id === id)
          if (idx >= 0) trashStore.splice(idx, 1)
        }
        return { done: ids.map((id) => ({ id })), failed: [] }
      },
      empty: async () => {
        const cleared = trashStore.length
        trashStore.length = 0
        return { cleared }
      },
    },
    history: { undo: [], redo: [] },
    applyStep: async () => '',
  })

  const delJob = mgr.start({
    kind: 'trashDelete',
    ids: ['tr-1', 'tr-2'],
    names: { 'tr-1': 'one.txt', 'tr-2': 'two.txt' },
  })
  check(
    '5.1 lib/file-ops starts trashDelete job non-cancellable',
    delJob.kind === 'trashDelete' && delJob.cancellable === false,
  )
  const delDone = await mgr.waitFor(delJob.jobId)
  check(
    '5.2 trashDelete completes item-by-item and removes entries',
    delDone.status === 'done' && delDone.completedItems === 2 && delDone.totalItems === 2 && trashStore.length === 0,
  )

  trashStore.push({ id: 'tr-3', name: 'three.txt', originalPath: 'D:\\Work\\three.txt' })
  const emptyJob = mgr.start({ kind: 'trashEmpty' })
  const emptyDone = await mgr.waitFor(emptyJob.jobId)
  check(
    '5.3 trashEmpty clears entries with completedItems tracking',
    emptyDone.status === 'done' &&
      emptyDone.completedItems === 1 &&
      emptyDone.result.cleared === 1 &&
      trashStore.length === 0,
  )

  // Client confirm + 0ms immediate .fm-file-ops progress + trashBusy button lock + refresh across all 3 tabs
  let state = {
    info: { fileOps: true },
    fileOps: [],
    trashTab: 'files',
    dialog: null,
    windows: [
      { id: 'trash-w', kind: 'trash', entries: [{ id: 'f1', name: 'alpha.txt', originalPath: 'D:\\Work\\alpha.txt' }] },
    ],
    workspaces: [],
    sessions: [],
    trashedSessions: [{ sessionId: 's-t1', title: 'Trash Sess', workspacePath: 'D:\\Work' }],
    wmRefreshTick: 0,
  }
  const patch = (next) => {
    state = Object.assign({}, state, next)
  }
  const loadTrashCalls = []
  const refreshedPaths = []
  const observedSnapshots = []

  const runner = createFileOpRunner({
    getState: () => state,
    patch: (next) => {
      patch(next)
      if (Array.isArray(next.fileOps)) {
        for (const job of next.fileOps) observedSnapshots.push(Object.assign({}, job))
      }
    },
    rpc: async (action, payload) => {
      if (action === 'fileOpStart') {
        await new Promise((r) => setTimeout(r, 15))
        return {
          jobId: 'fop-srv-1',
          kind: payload.kind,
          label: payload.kind === 'trashRestore' ? '正在还原文件' : '正在删除回收站项目',
          status: 'running',
          phase: 'processing',
          totalItems: 1,
          completedItems: 0,
          currentName: 'alpha.txt',
          cancellable: payload.kind === 'trashRestore',
        }
      }
      if (action === 'fileOpStatus') {
        return {
          jobId: payload.jobId,
          kind: 'trashDelete',
          label: '正在删除回收站项目',
          status: 'done',
          phase: 'done',
          totalItems: 1,
          completedItems: 1,
          currentName: 'alpha.txt',
          cancellable: false,
          result: { done: [{ id: 'f1' }], failed: [] },
        }
      }
      if (action === 'sessionTrashRestore') {
        await new Promise((r) => setTimeout(r, 10))
        return {
          entries: [],
          restored: [{ sessionId: 's-t1', title: 'Trash Sess', workspacePath: 'D:\\Work' }],
          failed: [],
        }
      }
      if (action === 'sessionTrashPurge') {
        await new Promise((r) => setTimeout(r, 10))
        return { entries: [], purged: ['s-t1'], nativeDeleteSupported: true }
      }
      return { ok: true }
    },
    showDelayMs: 250,
    pollIntervalMs: 10,
  })

  const mut = createMutations({
    getState: () => state,
    patch,
    rpc: async () => ({ ok: true }),
    t: (k) =>
      ({
        restore: '还原',
        delete: '删除',
        emptyTrash: '清空回收站',
        confirmEmpty: '确定清空？',
        nothingSelected: '空',
      })[k] || k,
    setTip: () => {},
    describeError: String,
    baseName,
    dirName,
    samePath,
    refreshPath: (p) => refreshedPaths.push(p),
    fileOps: runner,
    loadTrash: (winId) => loadTrashCalls.push(winId),
  })

  const xfer = createSessionTransferClient({
    getState: () => state,
    patch,
    rpc: async (action, payload) => {
      if (action === 'sessionTrashRestore') {
        await new Promise((r) => setTimeout(r, 10))
        return {
          entries: [],
          restored: [{ sessionId: 's-t1', title: 'Trash Sess', workspacePath: 'D:\\Work' }],
          failed: [],
        }
      }
      if (action === 'sessionTrashPurge') {
        await new Promise((r) => setTimeout(r, 10))
        return { entries: [], purged: ['s-t1'], nativeDeleteSupported: true }
      }
      return { items: [] }
    },
    samePath,
    loadSessions: async () => [],
    loadWorkspaces: async () => [],
    onTrashMutated: () => loadTrashCalls.push('trash-w'),
  })

  const fakeReact = makeHookReact()
  const trashUi = createTrashBody({
    h,
    React: fakeReact.api,
    getState: () => state,
    patch,
    t: (k) => k,
    mutations: mut,
    loadTrash: (id) => loadTrashCalls.push(id),
    getDeletedWorkspaces: () => [],
    baseName,
    confirmRestoreTrashedSessions: xfer.confirmRestoreTrashedSessions,
    purgeTrashedSessions: xfer.confirmPurgeTrashedSessions,
    emptyTrashedSessions: xfer.confirmEmptyTrashedSessions,
  })

  // Confirm dialog opens for File delete, does not run RPC until onConfirm
  mut.confirmDeleteTrashItems(state.windows[0].entries)
  check(
    '5.4 confirmDeleteTrashItems opens confirm dialog before execution',
    state.dialog && state.dialog.kind === 'confirm' && loadTrashCalls.length === 0,
  )
  const runPromise = state.dialog.onConfirm()
  check(
    '5.5 0ms immediate .fm-file-ops running job renders synchronously before RPC settles',
    state.fileOps.some((j) => j.visible === true && j.status === 'running' && j.kind === 'trashDelete'),
  )
  // TrashBody toolbar action buttons are disabled while trash job is running
  fakeReact.reset()
  const busyNodes = walkTree(mountTree(trashUi.TrashBody({ win: state.windows[0] })))
  const emptyBtn = busyNodes.find((n) => n.props && n.props['data-fm-trash-action'] === 'empty')
  check('5.6 TrashBody disables toolbar actions while trashBusy', emptyBtn && emptyBtn.props.disabled === true)
  await runPromise
  check(
    '5.7 completing file trash delete refreshes trash window and shows done notice',
    loadTrashCalls.includes('trash-w') &&
      observedSnapshots.some((j) => j.status === 'running' && j.visible === true) &&
      state.fileOps.some((j) => j.status === 'done' && j.visible === true),
  )

  // Session Trash restore confirm + immediate progress + purge progress + refresh
  state.fileOps = []
  state.dialog = null
  const beforeCalls = loadTrashCalls.length
  xfer.confirmRestoreTrashedSessions(state.trashedSessions)
  check(
    '5.8 confirmRestoreTrashedSessions opens confirm dialog',
    state.dialog && state.dialog.kind === 'confirm' && state.dialog.title.includes('恢复'),
  )
  const sessRestoreP = state.dialog.onConfirm()
  check(
    '5.9 session restore mounts immediate visible running progress card in .fm-file-ops',
    state.fileOps.some((j) => j.visible === true && j.status === 'running' && j.kind === 'sessionTrashRestore'),
  )
  await sessRestoreP
  check(
    '5.10 session restore refreshes trash window and settles into done card',
    loadTrashCalls.length > beforeCalls &&
      state.trashedSessions.length === 0 &&
      state.fileOps.some((j) => j.status === 'done' && j.visible === true),
  )
  xfer.dispose()
  runner.dispose()
}

// ============================================================================
// Suite 6: Persistent "+" newSessionMode & universal subfolder autoFolderRef
// ============================================================================
{
  let state = {
    info: { preview: false, ai: true },
    windows: [
      {
        id: 'w1',
        kind: 'folder',
        path: 'D:\\Work\\src',
        title: 'src',
        x: 0,
        y: 0,
        w: 960,
        h: 640,
        input: '',
        composer: { attachments: [], references: [], autoFolderRef: '', dismissedAutoFolderRef: '' },
      },
    ],
    workspaces: [
      { id: 'ws-parent', path: 'D:\\Work', title: 'Work', sessionIds: ['s-old'] },
      { id: 'ws-other', path: 'D:\\Other', title: 'Other', sessionIds: ['s-other'] },
    ],
    sessions: [
      { sessionId: 's-old', cwd: 'D:\\Work', title: 'Old Session', updatedAt: 2000 },
      { sessionId: 's-other', cwd: 'D:\\Other', title: 'Other Session', updatedAt: 3000 },
    ],
    archivedIds: [],
    pinnedIds: [],
    selection: [],
    renaming: null,
    focusId: 'w1',
    panelState: null,
  }
  const patch = (next) => {
    state = Object.assign({}, state, next)
    runtime.reconcile()
  }
  const rawWindow = (id) => state.windows.find((w) => w && w.id === id) || null
  const windowById = (id) => {
    const found = runtime.unitOf(id)
    if (found) return found.unit
    const win = rawWindow(id)
    if (!win) return null
    return Object.assign({}, win, {
      composer: win.composer,
      activeUnit: runtime.activeUnitOf(win.id),
    })
  }
  const patchWindow = (id, p) => {
    const found = runtime.unitOf(id)
    if (found) {
      runtime.patchAiUnit(id, p)
      return
    }
    state = Object.assign({}, state, {
      windows: state.windows.map((w) => (w.id === id ? Object.assign({}, w, p) : w)),
    })
    runtime.reconcile()
  }
  const resolveRoot = (target) => {
    let best = ''
    for (const ws of state.workspaces) {
      if (samePath(ws.path, target) || isPathUnder(ws.path, target)) {
        if (!best || ws.path.length > best.length) best = ws.path
      }
    }
    return best || String(target || '')
  }
  const runtime = createPanelRuntime({
    getState: () => state,
    patch: (next) => {
      state = Object.assign({}, state, next)
    },
    isWorkspaceRoot: (target) => state.workspaces.some((ws) => samePath(ws.path, target)),
    resolveWorkspaceRoot: resolveRoot,
  })
  runtime.registerWindow(state.windows[0])
  const SUITE6_COMPOSER_KEYS = new Set([
    'attachments',
    'references',
    'autoFolderRef',
    'dismissedAutoFolderRef',
    'mentions',
    'slash',
    'slashCaret',
    'slashCatalog',
    'slashSeq',
    'slashPending',
    'slashNotified',
  ])
  const patchWindowAi = (id, p) => {
    const found = runtime.unitOf(id)
    if (found) {
      runtime.patchAiUnit(found.unit.id, p)
      return
    }
    const win = rawWindow(id)
    if (!win) return
    const compPatch = {}
    const sessPatch = {}
    for (const k of Object.keys(p)) {
      if (SUITE6_COMPOSER_KEYS.has(k)) compPatch[k] = p[k]
      else if (k !== 'active') sessPatch[k] = p[k]
    }
    if (Object.keys(compPatch).length > 0) {
      patchWindow(id, { composer: Object.assign({}, win.composer, compPatch) })
    }
    if (Object.prototype.hasOwnProperty.call(sessPatch, 'sessionId')) {
      const sid = String(sessPatch.sessionId || '')
      runtime.ensureUnitForSession(id, sid)
      runtime.setWindowActiveSession(id, sid)
    }
    const unit = runtime.activeUnitOf(id)
    if (unit && Object.keys(sessPatch).length > 0) runtime.patchAiUnit(unit.id, sessPatch)
    if (p.active === true) runtime.showPanel(id, 'ai')
  }
  const syncAutoRef = (winId, opts) => {
    const win = state.windows.find((w) => w.id === winId)
    if (!win) return
    const mounted = runtime.stateWindow(winId).workspacePath || resolveRoot(win.path)
    const inSub = mounted && !samePath(win.path, mounted)
    const comp = win.composer
    const prevAuto = String(comp.autoFolderRef || '')
    const prevDis = String(comp.dismissedAutoFolderRef || '')
    const stripped = prevAuto ? comp.references.filter((r) => !samePath(r.path, prevAuto)) : comp.references.slice()
    const resetDis = Boolean(opts && (opts.forceNew || opts.resetDismissed))
    if (!inSub) {
      if (prevAuto || prevDis)
        patchWindowAi(winId, { references: stripped, autoFolderRef: '', dismissedAutoFolderRef: '' })
      return
    }
    if (!resetDis && prevDis && samePath(prevDis, win.path)) {
      if (prevAuto) patchWindowAi(winId, { references: stripped, autoFolderRef: '' })
      return
    }
    const nextRefs = stripped.some((r) => samePath(r.path, win.path))
      ? stripped
      : stripped.concat([{ path: win.path, name: baseName(win.path) }])
    patchWindowAi(winId, { references: nextRefs, autoFolderRef: win.path, dismissedAutoFolderRef: '' })
  }

  const reducer = createConversationReducer({ trace: () => {} })
  const polling = {
    startDirect: () => {},
    start: () => {},
    seed: async () => {},
    drain: async () => {},
    refreshQueue: async () => {},
    dispose: () => {},
  }
  const sessionMeta = createSessionMeta({ getState: () => state, samePath, isSubagentSession: () => false })
  const sessActions = createSessionActions({
    getState: () => state,
    rpc: async () => ({ ok: true }),
    windowById,
    patchWindow,
    patchWindowAi,
    createConversation: reducer.createConversation,
    applyEvent: reducer.applyEvent,
    convCache: new Map(),
    polling,
    viewState: { focusInput: () => {} },
    sessionMeta,
    samePath,
    loadSessions: async () => state.sessions,
    loadWorkspaces: async () => state.workspaces,
    isDeletedWorkspacePath: () => false,
    debugLog: () => {},
    describeError: String,
    setTip: () => {},
    flowNodes: new Map(),
    drafts: createDrafts({ storage: null }),
    runtime,
    showAiPanel: () => runtime.showPanel('w1', 'ai'),
    onNewSession: (id) => syncAutoRef(id, { forceNew: true }),
    onSessionSwitched: (id) => syncAutoRef(id, { resetDismissed: true }),
  })

  // 1) Even on existing session, entering plain subfolder attaches autoFolderRef chip
  await sessActions.switchWindowSession('w1', 's-old')
  check(
    '6.1 existing session in plain subfolder attaches autoFolderRef chip',
    runtime.activeSessionOf('w1') === 's-old' &&
      samePath(state.windows[0].composer.autoFolderRef, 'D:\\Work\\src') &&
      state.windows[0].composer.references.some((r) => samePath(r.path, 'D:\\Work\\src')),
  )

  // 2) WindowFrame disables Send when only autoFolderRef is present (empty input & 0 attachments)
  const fakeFrameReact = makeHookReact()
  const frameFactory = createWindowFrame({
    h,
    React: fakeFrameReact.api,
    getState: () => state,
    patch,
    patchWindow,
    patchWindowAi,
    runtime,
    panelActions: {
      layoutOf: () => runtime.layoutOf('w1'),
      panelOrderOf: () => ['ai', 'files', 'preview'],
      togglePanel: () => {},
    },
    windowById,
    t: (k) => k,
    bodyNodes: new Map(),
    inputNodes: new Map(),
    scrollMemory: new Map(),
    textCommands: { textFieldOf: () => null, textMenuItems: () => [] },
    loadTrash: () => {},
    menus: { openEntry: () => {}, entryMenuItems: () => [], blankMenuItems: () => [] },
    bringToFront: () => {},
    drag: { blocked: () => false, isEmpty: () => true, hideTip: () => {}, clearTarget: () => {} },
    windowDrag: { onHeadDown: () => {}, onGripDown: () => {} },
    aiOptions: {
      modelMenuItems: () => [],
      effortMenuItems: () => [],
      permissionMenuItems: () => [],
      modelLabelOf: () => '',
      effortLabelOf: () => '',
      permissionLabelOf: () => '',
      effectiveModelValue: () => '',
    },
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
    selection: { clearSelection: () => {} },
    entryItem: { EntryItem: () => null },
    fileList: { ListView: () => null, sortEntries: (e) => e, sortOptions: [] },
    previewPanel: { PreviewPanel: () => null, isPreviewWrapped: () => false },
    sessionTabs: { SessionTabs: () => null },
    icons: { paintChipIcon: () => {} },
    references: { remove: () => {}, clear: () => {} },
    viewState: { composerHeight: () => 44, focusInput: () => {} },
    setTip: () => {},
    setWindowInput: () => {},
    submitWindowInput: () => {},
    stopWindow: () => {},
  })
  fakeFrameReact.reset()
  const emptyBtnNodes = walkTree(
    mountTree(
      frameFactory.WindowFrame({
        win: Object.assign({}, state.windows[0], { entries: [], activeUnit: runtime.activeUnitOf('w1') }),
      }),
    ),
  )
  const sendBtn = emptyBtnNodes.find(
    (n) => n.props && typeof n.props.className === 'string' && n.props.className.includes('fm-cmd-primary'),
  )
  check(
    '6.2 Send button disabled when composer only has autoFolderRef and no text',
    sendBtn && sendBtn.props.disabled === true,
  )

  // 3) Sending message with text sends @subfolder + text AND keeps autoFolderRef afterward
  const sentPayloads = []
  const queues = createWorkspaceQueues()
  const comp = createComposer({
    getState: () => state,
    rpc: async (action, payload) => {
      sentPayloads.push({ action, payload })
      if (action === 'sessionCreate') return { sessionId: 's-created-from-new' }
      return { ok: true, accepted: true }
    },
    windowById,
    patchWindow,
    patchWindowAi,
    createConversation: reducer.createConversation,
    polling,
    loadSessions: async () => state.sessions,
    loadWorkspaces: async () => state.workspaces,
    aiOptions: { applyPendingAiOptions: async () => {} },
    ensureWorkspaceFor: async () => 'ws-parent',
    setTip: () => {},
    describeError: String,
    debugLog: () => {},
    newRequestId: () => 'req-sub-1',
    drafts: createDrafts({ storage: null }),
    runtime,
    queues,
    workspaceKeyOf: (id) => runtime.stateWindow(id).workspaceKey,
    targetSession: (id) => (runtime.isNewSessionMode(id) ? '' : runtime.activeSessionOf(id)),
    ensurePanel: (id) => runtime.showPanel(id, 'ai'),
  })
  queues.setRunner((k, e) => comp.runQueuedSend(k, e))

  // Empty submit (with only autoFolderRef) is blocked
  await comp.submitWindowInput('w1')
  check('6.3 submitWindowInput blocks sending when only autoFolderRef is present', sentPayloads.length === 0)

  // Submit with user text preserves autoFolderRef after send
  patchWindow('w1', { input: '分析此目录' })
  check('6.4 draftSnapshot excludes transient autoFolderRef', draftSnapshot(state.windows[0]).references.length === 0)
  await comp.submitWindowInput('w1')
  await new Promise((r) => setTimeout(r, 25))
  const promptCall = sentPayloads.find((c) => c.action === 'sessionPrompt')
  check(
    '6.5 send includes @"D:\\Work\\src" and keeps autoFolderRef chip afterwards',
    promptCall &&
      JSON.stringify(promptCall.payload.content).includes('D:\\\\Work\\\\src') &&
      samePath(state.windows[0].composer.autoFolderRef, 'D:\\Work\\src') &&
      state.windows[0].composer.references.some((r) => samePath(r.path, 'D:\\Work\\src')),
  )

  // 4) Clicking "+" enters newSessionMode and preserves it across subfolders/root + collapsed AI panel!
  await sessActions.startNewSession('w1')
  check(
    '6.6 startNewSession activates newSessionMode',
    runtime.isNewSessionMode('w1') === true && runtime.activeSessionOf('w1') === '',
  )
  patchWindow('w1', { path: 'D:\\Work', title: 'Work' })
  await sessActions.attachFolderSession('w1')
  syncAutoRef('w1', false)
  patchWindow('w1', { path: 'D:\\Work\\docs', title: 'docs' })
  await sessActions.attachFolderSession('w1')
  syncAutoRef('w1', false)
  check(
    '6.7 navigating D:\\Work\\src -> D:\\Work -> D:\\Work\\docs keeps newSessionMode and updates chip to docs',
    runtime.isNewSessionMode('w1') === true &&
      runtime.activeSessionOf('w1') === '' &&
      samePath(state.windows[0].composer.autoFolderRef, 'D:\\Work\\docs'),
  )

  // Collapsing AI side panel still highlights "+" tab in SessionTabs
  runtime.hidePanel('w1', 'ai')
  const { SessionTabs } = createSessionTabs({
    h,
    React: makeHookReact().api,
    getState: () => state,
    patch,
    samePath,
    sessionMeta,
    convCache: { prefetch: async () => {} },
    switchWindowSession: sessActions.switchWindowSession,
    startNewSession: sessActions.startNewSession,
    focusWindow: () => {},
    sessionMenuItems: () => [],
    isDeletedWorkspacePath: () => false,
    isSubagentSession: () => false,
    runtime,
  })
  const tabNodes = walkTree(SessionTabs({ win: state.windows[0] }))
  const plusBtn = tabNodes.find(
    (n) => n.props && typeof n.props.className === 'string' && n.props.className.includes('fm-tab-new'),
  )
  const oldTab = tabNodes.find((n) => n.props && n.props['data-fm-tab-session'] === 's-old')
  check(
    '6.8 SessionTabs keeps "+" active even when AI side panel is collapsed in newSessionMode',
    plusBtn && plusBtn.props.className.includes('active') && oldTab && !oldTab.props.className.includes('active'),
  )

  // Typing and sending while AI panel is collapsed in newSessionMode creates a NEW session (not s-old!)
  sentPayloads.length = 0
  patchWindow('w1', { input: '在 docs 新建会话提问' })
  await comp.submitWindowInput('w1')
  await new Promise((r) => setTimeout(r, 25))
  check(
    '6.9 sending from bottom composer while AI panel collapsed in newSessionMode creates new session & exits newSessionMode',
    sentPayloads.some((c) => c.action === 'sessionCreate') &&
      runtime.activeSessionOf('w1') === 's-created-from-new' &&
      runtime.isNewSessionMode('w1') === false,
  )

  // Moving into another workspace exits newSessionMode and attaches that workspace's latest session
  await sessActions.startNewSession('w1')
  patchWindow('w1', { path: 'D:\\Other', title: 'Other' })
  await sessActions.attachFolderSession('w1')
  check(
    '6.10 switching to another workspace exits newSessionMode and attaches its latest session',
    runtime.isNewSessionMode('w1') === false && runtime.activeSessionOf('w1') === 's-other',
  )
  polling.dispose()
}

console.log('\nfour-improvements unit: ' + passed + ' checks passed')
