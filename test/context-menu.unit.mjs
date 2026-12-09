// Unit tests for the unified context-menu registry, 5-tier context resolution,
// surface/capability/selectionMode filtering, TrashBody toolbar/menu, workspace
// & session properties, subagent suppression, and 1-level submenus (M9.7/M10).
import { createContextMenuRegistry } from '../src/ui/context-menu.js'
import { createDialogComponents } from '../src/ui/dialogs.js'
import { createTextCommands } from '../src/ui/text-commands.js'
import { createTrashBody } from '../src/ui/trash.js'
import { createMenus } from '../src/files/menus.js'
import { createWorkspaceFolders } from '../src/files/workspace-folders.js'
import { registerImageContextMenus, registerTrashContextMenus } from '../src/desktop/context-menus.js'
import { registerWorkspaceContextMenus } from '../src/supervisor/context-menus.js'
import { sessionPropertiesFields, workspacePropertiesFields } from '../src/supervisor/workspace-manager-model.js'
import { PANEL_DEFS } from '../src/windows/panel-defs.js'

let passed = 0
const failures = []

function check(name, condition, detail) {
  if (condition) {
    passed += 1
    return
  }
  failures.push(name + (detail === undefined ? '' : ' — ' + JSON.stringify(detail)))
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
    },
  }
}

function labelsOf(items) {
  return (items || []).map((item) => (item && item.separator ? '---' : item.label))
}

function actionIdsOf(items) {
  return (items || []).filter((item) => item && !item.separator).map((item) => item.id)
}

// ---------------------------------------------------------------------------
// 1. Setup unified registry with all built-in contributions
// ---------------------------------------------------------------------------
const state = {
  info: { ai: true, preview: true, workspaceManager: true, cardSummary: true },
  desktop: { path: 'C:\\Users\\demo\\Desktop' },
  windows: [{ id: 'w1', path: 'D:\\work', kind: 'folder', viewMode: 'grid', ai: { sessionId: 's-win' } }],
  selection: [],
  clipboard: null,
  history: { undo: 2, redo: 0 },
  workspaces: [{ id: 'ws-1', path: 'D:\\work\\alpha', title: 'Alpha' }],
  trashTab: 'files',
  menu: null,
  dialog: null,
}

const rpcCalls = []
const tips = []
const copied = []
const aiRefs = []
const shownInFiles = []
const refreshed = []
const wallpaperCalls = []
const removedWorkspaces = []
const renamedWorkspaces = []
const openedPaths = []
const openedSessions = []
const concurrentCalls = []
const archivedCalls = []
const pinnedCalls = []
const supervisorRefs = []
const trashRestored = []
const trashDeleted = []
let trashEmptied = 0

const patch = (next) => Object.assign(state, next)
const t = (key) =>
  ({
    openFile: '打开',
    preview: '预览',
    copy: '复制',
    cut: '剪切',
    paste: '粘贴',
    rename: '重命名',
    delete: '删除',
    refresh: '刷新',
    properties: '属性',
    wallpaper: '壁纸',
    restore: '还原',
    emptyTrash: '清空回收站',
    trashEmpty: '回收站是空的',
  })[key] || key

const textCommands = createTextCommands({
  rpc: async (action, payload) => {
    rpcCalls.push({ action, payload })
    return {}
  },
  setTip: (msg) => tips.push(msg),
})

const registry = createContextMenuRegistry({
  getState: () => state,
  patch,
  textFieldOf: textCommands.textFieldOf,
})

textCommands.registerMenuItems(registry, {
  copyText: (text) => {
    copied.push(text)
    return true
  },
  t,
})

const workspaceFolders = createWorkspaceFolders({ getState: () => state })
const workspaceActions = {
  promptRenameWorkspace: (ws) => renamedWorkspaces.push(ws),
  removeWorkspace: (ws) => removedWorkspaces.push([ws]),
  removeWorkspaces: (list) => removedWorkspaces.push(list),
}

const mutations = {
  beginRename: () => {},
  trashSelection: () => {},
  restoreTrashItems: async (items) => {
    trashRestored.push(items)
  },
  deleteTrashItems: async (items) => {
    trashDeleted.push(items)
  },
  emptyTrash: () => {
    trashEmptied += 1
  },
}

const menus = createMenus({
  getState: () => state,
  patch,
  rpc: async (action, payload) => {
    rpcCalls.push({ action, payload })
    return { ok: true }
  },
  t,
  setTip: (msg) => tips.push(msg),
  describeError: (e) => String(e),
  baseName: (p) =>
    String(p || '')
      .split(/[\\/]/)
      .pop() || '',
  dirName: (p) => String(p || '').replace(/[\\/][^\\/]+$/, ''),
  refreshPath: (dir) => refreshed.push(dir),
  refreshHistoryState: () => {},
  selection: {
    ensureSelected: (p) => {
      if (!state.selection.includes(p)) state.selection = [p]
    },
    selectOnly: (p) => {
      state.selection = [p]
    },
  },
  clipboard: { copySelection: () => {}, pasteInto: () => {} },
  mutations,
  addAiReferences: (winId, paths) => aiRefs.push({ winId, paths }),
  focusWindowInput: () => {},
  showAiPanel: () => {},
  panelDefs: PANEL_DEFS,
  windowById: (id) => state.windows.find((w) => w.id === id) || null,
  openWindow: (p) => openedPaths.push(p),
  navigateWindow: () => {},
  togglePreview: () => {},
  undoLast: async () => {},
  redoLast: async () => {},
  cycleWallpaper: () => wallpaperCalls.push(1),
  workspaceFolders,
  workspaceActions,
  contextMenu: registry,
  showInFiles: (entry, ws) => shownInFiles.push({ entry, ws }),
})

const sessionMenu = {
  togglePin: async (sid) => pinnedCalls.push(sid),
  promptRenameSession: () => {},
  forkSessionItem: async () => {},
  setSessionsArchived: async (list, archive) => archivedCalls.push({ ids: list.map((x) => x.sessionId), archive }),
  isItemArchived: (item) => Boolean(item && item.archived === true),
}
const sessionMeta = {
  isPinned: (sid) => sid === 's-pinned',
  isArchived: (sid) => sid === 's-archived',
}

registerWorkspaceContextMenus(registry, {
  patch,
  setTip: (msg) => tips.push(msg),
  workspaceActions,
  sessionMenu,
  sessionMeta,
  focusOrOpenPath: (p) => openedPaths.push(p),
  focusOrOpenSession: (p, sid) => openedSessions.push({ p, sid }),
  openConcurrentSession: (winId, sid) => concurrentCalls.push({ winId, sid }),
  onRefreshWorkspaces: () => refreshed.push('__wm__'),
})
registerTrashContextMenus(registry, {
  t,
  mutations,
  loadTrash: (winId) => refreshed.push('trash:' + winId),
})
registerImageContextMenus(registry, {
  patch,
  setTip: (msg) => tips.push(msg),
  copyText: (text) => {
    copied.push(text)
    return true
  },
  addAiReferences: (winId, paths) => aiRefs.push({ winId, paths }),
  showAiPanel: () => {},
  focusWindowInput: () => {},
  showInFiles: (entry, ws) => shownInFiles.push({ entry, ws }),
  rpc: async (action, payload) => rpcCalls.push({ action, payload }),
})

// ---------------------------------------------------------------------------
// 2. File & folder entry rules (no refresh, conditional paste, surface/cap gates, multi-select)
// ---------------------------------------------------------------------------
{
  const fileEntry = { path: 'D:\\work\\a.txt', name: 'a.txt', dir: false, size: 12, mtime: 100 }
  const folderEntry = { path: 'D:\\work\\sub', name: 'sub', dir: true, size: 0, mtime: 100 }
  const wsFolderEntry = { path: 'D:\\work\\alpha', name: 'alpha', dir: true, size: 0, mtime: 100 }

  // File panel single file: has open, preview, ask-ai, copy, cut, rename, delete, properties; NO refresh, NO paste
  const winFileMenu = menus.entryMenuItems(fileEntry, state.windows[0])
  const winFileIds = actionIdsOf(winFileMenu)
  check(
    'file-panel-single-file-no-refresh-no-paste',
    winFileIds.includes('open') &&
      winFileIds.includes('open-preview') &&
      winFileIds.includes('ask-ai') &&
      !winFileIds.includes('file.paste') &&
      !labelsOf(winFileMenu).includes('刷新'),
    labelsOf(winFileMenu),
  )

  // File panel single folder with empty clipboard: still NO paste
  const folderEmptyClip = menus.entryMenuItems(folderEntry, state.windows[0])
  check('folder-empty-clipboard-no-paste', !actionIdsOf(folderEmptyClip).includes('file.paste'))

  // File panel single folder with non-empty clipboard: HAS paste; plain file still NO paste
  state.clipboard = { mode: 'copy', paths: ['D:\\work\\x.txt'] }
  const folderWithClip = menus.entryMenuItems(folderEntry, state.windows[0])
  const fileWithClip = menus.entryMenuItems(fileEntry, state.windows[0])
  check('folder-non-empty-clipboard-has-paste', actionIdsOf(folderWithClip).includes('file.paste'))
  check('plain-file-non-empty-clipboard-no-paste', !actionIdsOf(fileWithClip).includes('file.paste'))

  // Desktop entry: NO ask-ai, NO open-preview, NO refresh
  const desktopFile = menus.entryMenuItems(fileEntry, { kind: 'desktop' })
  const desktopIds = actionIdsOf(desktopFile)
  check(
    'desktop-entry-hides-ai-and-preview-and-refresh',
    !desktopIds.includes('ask-ai') && !desktopIds.includes('open-preview') && !labelsOf(desktopFile).includes('刷新'),
    labelsOf(desktopFile),
  )

  // Capability gates: disabling ai/preview removes ask-ai / open-preview on files-panel
  state.info.ai = false
  const noAiMenu = menus.entryMenuItems(fileEntry, state.windows[0])
  check(
    'cap-ai-off-hides-ask-ai',
    !actionIdsOf(noAiMenu).includes('ask-ai') && actionIdsOf(noAiMenu).includes('open-preview'),
  )
  state.info.preview = false
  const noPreviewMenu = menus.entryMenuItems(fileEntry, state.windows[0])
  check('cap-preview-off-hides-preview', !actionIdsOf(noPreviewMenu).includes('open-preview'))
  state.info.ai = true
  state.info.preview = true

  // Multi-selection (>1 items): hides single-only items (open, preview, paste, rename, properties)
  state.selection = ['D:\\work\\alpha', 'D:\\work\\sub']
  const multiMenu = menus.entryMenuItems(wsFolderEntry, state.windows[0])
  const multiIds = actionIdsOf(multiMenu)
  check(
    'multi-select-hides-single-only-and-keeps-batch',
    !multiIds.includes('open') &&
      !multiIds.includes('open-preview') &&
      !multiIds.includes('file.paste') &&
      !multiIds.includes('file.rename') &&
      !multiIds.includes('file.properties') &&
      multiIds.includes('ask-ai') &&
      multiIds.includes('file.copy') &&
      multiIds.includes('file.cut') &&
      multiIds.includes('file.delete') &&
      multiIds.includes('delete-workspace'),
    multiIds,
  )
  state.selection = []
  state.clipboard = null
}

// ---------------------------------------------------------------------------
// 3. Blank area menus across all surfaces
// ---------------------------------------------------------------------------
{
  // File panel blank: "在系统文件管理器中显示" directly above "在此处打开 PowerShell"
  const winBlank = menus.blankMenuItems('D:\\work', { window: state.windows[0] })
  const winBlankLabels = labelsOf(winBlank)
  const revealIdx = winBlankLabels.indexOf('在系统文件管理器中显示')
  const termIdx = winBlankLabels.indexOf('在此处打开 PowerShell')
  check('file-panel-blank-reveal-above-powershell', revealIdx >= 0 && termIdx === revealIdx + 1, winBlankLabels)
  rpcCalls.length = 0
  winBlank.find((x) => x.id === 'blank.reveal-in-explorer').onClick()
  check(
    'file-panel-blank-reveal-opens-current-directory',
    rpcCalls.length === 1 &&
      rpcCalls[0].action === 'openFile' &&
      rpcCalls[0].payload.action === undefined &&
      rpcCalls[0].payload.path === 'D:\\work',
    rpcCalls,
  )

  // Desktop blank: includes undo/redo/new folder/new file/refresh/wallpaper (and no PowerShell / no reveal)
  const deskBlank = menus.blankMenuItems('C:\\Users\\demo\\Desktop', { desktop: true })
  const deskLabels = labelsOf(deskBlank)
  check(
    'desktop-blank-complete-actions',
    deskLabels.includes('撤销') &&
      deskLabels.includes('新建文件夹') &&
      deskLabels.includes('新建文本文档') &&
      deskLabels.includes('刷新') &&
      deskLabels.includes('壁纸') &&
      !deskLabels.includes('在此处打开 PowerShell'),
    deskLabels,
  )

  // Workspace Manager center blank: ONLY "刷新工作区", NO "恢复默认 1:2:1"
  const wmBlank = registry.resolve({
    state,
    target: { kind: 'blank' },
    surface: { kind: 'wm-center', viewMode: 'card' },
    selection: { mode: 'single', count: 0, items: [] },
    capabilities: { ai: true, preview: true, workspaceManager: true, cardSummary: true, supervisor: true },
  })
  check(
    'wm-center-blank-only-refresh',
    labelsOf(wmBlank).length === 1 && labelsOf(wmBlank)[0] === '刷新工作区',
    labelsOf(wmBlank),
  )

  // AI panel / Preview panel / Supervisor / Preview right blank -> empty (no menu)
  for (const kind of ['ai-panel', 'preview-panel', 'wm-supervisor', 'wm-preview']) {
    const emptyBlank = registry.resolve({
      state,
      target: { kind: 'blank' },
      surface: { kind },
      selection: { mode: 'single', count: 0, items: [] },
      capabilities: { ai: true, preview: true, workspaceManager: true },
    })
    check('blank-suppressed-on-' + kind, emptyBlank.length === 0, labelsOf(emptyBlank))
  }
}

// ---------------------------------------------------------------------------
// 4. Workspace Manager workspaces & sessions + Subagent suppression + Properties
// ---------------------------------------------------------------------------
{
  const wsRow = {
    id: 'ws-1',
    path: 'D:\\work\\alpha',
    title: 'Alpha',
    metric: {
      updatedAt: 1700000000000,
      fileCount: 42,
      sessionCount: 5,
      turnCount: 18,
      subagentCount: 3,
      totalTokens: 125000,
      modelDurationMs: 45200,
      timeSpanMs: 3600000,
    },
  }
  const caps = { ai: true, preview: true, workspaceManager: true, cardSummary: true, supervisor: true }

  // Card view workspace: HAS AI summary toggle + properties
  const cardWs = registry.resolve({
    state,
    target: {
      kind: 'workspace',
      workspace: wsRow,
      summaryDisabled: false,
      onToggleSummary: () => {},
      onAddToSupervisor: (ref) => supervisorRefs.push(ref),
    },
    surface: { kind: 'wm-center', viewMode: 'card' },
    selection: { mode: 'single', count: 1, items: [wsRow] },
    capabilities: caps,
  })
  check(
    'wm-card-workspace-has-summary-toggle-and-properties',
    actionIdsOf(cardWs).includes('wm.workspace.toggle-summary') &&
      actionIdsOf(cardWs).includes('wm.workspace.properties') &&
      actionIdsOf(cardWs).includes('wm.workspace.open') &&
      actionIdsOf(cardWs).includes('wm.workspace.rename') &&
      actionIdsOf(cardWs).includes('wm.workspace.delete'),
    labelsOf(cardWs),
  )

  // Grid & List view workspace: HIDES AI summary toggle, KEEPS properties
  for (const viewMode of ['grid', 'list']) {
    const m = registry.resolve({
      state,
      target: {
        kind: 'workspace',
        workspace: wsRow,
        summaryDisabled: false,
        onToggleSummary: () => {},
        onAddToSupervisor: (ref) => supervisorRefs.push(ref),
      },
      surface: { kind: 'wm-center', viewMode },
      selection: { mode: 'single', count: 1, items: [wsRow] },
      capabilities: caps,
    })
    check(
      'wm-' + viewMode + '-workspace-hides-summary-toggle-keeps-properties',
      !actionIdsOf(m).includes('wm.workspace.toggle-summary') && actionIdsOf(m).includes('wm.workspace.properties'),
      labelsOf(m),
    )
  }

  // Click workspace properties -> opens dialog with List metrics
  state.dialog = null
  cardWs.find((x) => x.id === 'wm.workspace.properties').onClick()
  check(
    'wm-workspace-properties-dialog-has-list-stats',
    state.dialog &&
      state.dialog.kind === 'properties' &&
      state.dialog.fields.some((f) => f.label === '文件数' && f.value === '42') &&
      state.dialog.fields.some((f) => f.label === '总 Token' && f.value === '125,000') &&
      state.dialog.fields.some((f) => f.label === '模型用时' && f.value === '45s'),
    state.dialog && state.dialog.fields,
  )

  // Active vs Archived session menu + session properties
  const activeSession = {
    id: 's-1',
    sessionId: 's-1',
    title: '设计讨论',
    archived: false,
    updatedAt: 1700000000000,
    turnCount: 7,
    subagentCount: 2,
    totalTokens: 9800,
    modelDurationMs: 6400,
    timeSpanMs: 120000,
  }
  const archivedSession = Object.assign({}, activeSession, {
    id: 's-archived',
    sessionId: 's-archived',
    archived: true,
  })

  const activeSessionMenu = registry.resolve({
    state,
    target: {
      kind: 'session',
      session: activeSession,
      workspace: wsRow,
      onAddToSupervisor: (r) => supervisorRefs.push(r),
    },
    surface: { kind: 'wm-preview' },
    selection: { mode: 'single', count: 1, items: [activeSession] },
    capabilities: caps,
  })
  const archivedSessionMenu = registry.resolve({
    state,
    target: {
      kind: 'session',
      session: archivedSession,
      workspace: wsRow,
      onAddToSupervisor: (r) => supervisorRefs.push(r),
    },
    surface: { kind: 'wm-center', viewMode: 'list' },
    selection: { mode: 'single', count: 1, items: [archivedSession] },
    capabilities: caps,
  })
  check(
    'active-session-shows-archive-and-properties',
    labelsOf(activeSessionMenu).includes('归档') &&
      !labelsOf(activeSessionMenu).includes('取消归档') &&
      actionIdsOf(activeSessionMenu).includes('wm.session.properties'),
    labelsOf(activeSessionMenu),
  )
  check(
    'archived-session-shows-unarchive',
    labelsOf(archivedSessionMenu).includes('取消归档') && !labelsOf(archivedSessionMenu).includes('归档'),
    labelsOf(archivedSessionMenu),
  )
  state.dialog = null
  activeSessionMenu.find((x) => x.id === 'wm.session.properties').onClick()
  check(
    'session-properties-dialog-has-list-stats',
    state.dialog &&
      state.dialog.kind === 'properties' &&
      state.dialog.fields.some((f) => f.label === '用户轮数' && f.value === '7') &&
      state.dialog.fields.some((f) => f.label === '总 Token' && f.value === '9,800'),
    state.dialog && state.dialog.fields,
  )

  // Read-only subagent: NO context menu at all
  for (const surfaceKind of ['wm-center', 'wm-preview']) {
    const subItems = registry.openAt(
      { clientX: 50, clientY: 60 },
      { target: { kind: 'subagent', session: { id: 'sub-1' } }, surface: { kind: surfaceKind } },
    )
    check('subagent-has-no-menu-on-' + surfaceKind, subItems.length === 0 && state.menu === null, subItems)
  }
}

// ---------------------------------------------------------------------------
// 5. 5-tier Target precedence (editable > text-selection > image > entity > blank)
// ---------------------------------------------------------------------------
{
  const inputNode = { tagName: 'INPUT', type: 'text' }
  const editableItems = registry.openAt(
    { clientX: 10, clientY: 20, target: inputNode },
    { target: { kind: 'workspace', workspace: { id: 'ws-1' } }, surface: { kind: 'wm-center', viewMode: 'card' } },
  )
  check(
    'tier1-editable-beats-workspace-entity',
    state.menu &&
      state.menu.targetKind === 'text-editable' &&
      labelsOf(editableItems).includes('粘贴') &&
      labelsOf(editableItems).includes('全选'),
    labelsOf(editableItems),
  )

  const prevWin = globalThis.window
  const textNode = { nodeType: 1, contains: () => true }
  globalThis.window = {
    getSelection: () => ({
      isCollapsed: false,
      toString: () => '  选中文字片段  ',
      rangeCount: 1,
      getRangeAt: () => ({ intersectsNode: () => true, commonAncestorContainer: textNode }),
    }),
  }
  try {
    const selItems = registry.openAt(
      { clientX: 10, clientY: 20, target: textNode },
      { target: { kind: 'subagent', session: { id: 'sub-1' } }, surface: { kind: 'wm-preview' } },
    )
    check(
      'tier2-text-selection-beats-subagent-and-copies',
      state.menu &&
        state.menu.targetKind === 'text-selection' &&
        labelsOf(selItems).length === 1 &&
        labelsOf(selItems)[0] === '复制',
      labelsOf(selItems),
    )
    copied.length = 0
    selItems[0].onClick()
    check('text-selection-copy-executes', copied.length === 1 && copied[0] === '选中文字片段', copied)
  } finally {
    globalThis.window = prevWin
  }

  // Tier 3: image target
  const imgItems = registry.openAt(
    { clientX: 30, clientY: 40 },
    {
      target: {
        kind: 'image',
        image: { src: 'data:image/png;base64,AA==', path: 'D:\\work\\shot.png', name: 'shot.png', alt: 'shot' },
      },
      surface: { kind: 'preview-panel', windowId: 'w1', window: state.windows[0] },
    },
  )
  const imgIds = actionIdsOf(imgItems)
  check(
    'tier3-image-menu-items',
    imgIds.includes('image.view-original') &&
      imgIds.includes('image.ask-ai') &&
      imgIds.includes('image.copy') &&
      imgIds.includes('image.copy-path') &&
      imgIds.includes('image.show-in-files'),
    imgIds,
  )
  // Separator hygiene: no leading, trailing, or consecutive separators
  const badSep = imgItems.some(
    (item, i) =>
      item &&
      item.separator &&
      (i === 0 || i === imgItems.length - 1 || (imgItems[i - 1] && imgItems[i - 1].separator)),
  )
  check('auto-separators-clean', !badSep, labelsOf(imgItems))
}

// ---------------------------------------------------------------------------
// 6. TrashBody toolbar (unified restore + delete) & trash-entry context menu
// ---------------------------------------------------------------------------
{
  const fake = createFakeReact()
  const trashBody = createTrashBody({
    h,
    React: fake.api,
    getState: () => state,
    patch,
    t,
    mutations,
    loadTrash: () => {},
    getDeletedWorkspaces: () => [],
    baseName: (p) => p,
    restoreWorkspace: () => {},
    forgetWorkspace: () => {},
    contextMenu: registry,
  })
  const trashWin = {
    id: 'trash-1',
    kind: 'trash',
    entries: [
      { id: 't1', name: 'a.txt', originalPath: 'D:\\work\\a.txt', dir: false },
      { id: 't2', name: 'b.txt', originalPath: 'D:\\work\\b.txt', dir: false },
    ],
  }
  const renderTrash = () => {
    fake.reset()
    return walk(trashBody.TrashBody({ win: trashWin }))
  }
  let nodes = renderTrash()
  const rows = nodes.filter((n) => n.props && n.props['data-fm-trash-row'])
  const rowHasRestoreBtn = rows.some((row) => walk(row).some((n) => n.type === 'button'))
  const toolbarRestore = nodes.find((n) => n.props && n.props['data-fm-trash-action'] === 'restore')
  const toolbarDelete = nodes.find((n) => n.props && n.props['data-fm-trash-action'] === 'delete')
  check('trash-row-has-no-inline-restore-button', rows.length === 2 && !rowHasRestoreBtn)
  check(
    'trash-toolbar-has-restore-and-delete-disabled-when-unselected',
    Boolean(toolbarRestore && toolbarDelete) &&
      toolbarRestore.props.disabled === true &&
      toolbarDelete.props.disabled === true,
  )

  // Select row t1 and click toolbar delete
  rows[0].props.onClick({ stopPropagation: () => {} })
  nodes = renderTrash()
  const toolbarDeleteEnabled = nodes.find((n) => n.props && n.props['data-fm-trash-action'] === 'delete')
  check('trash-toolbar-delete-enabled-after-select', toolbarDeleteEnabled.props.disabled === false)
  trashDeleted.length = 0
  toolbarDeleteEnabled.props.onClick()
  check('trash-toolbar-delete-invokes-deleteTrashItems', trashDeleted.length === 1 && trashDeleted[0][0].id === 't1')

  // Right-click trash row t2 -> unified context menu with 还原 & 删除
  rows[1].props.onContextMenu({ clientX: 80, clientY: 90, preventDefault: () => {}, stopPropagation: () => {} })
  check(
    'trash-row-context-menu-has-restore-and-delete',
    state.menu &&
      state.menu.targetKind === 'trash-entry' &&
      labelsOf(state.menu.items).includes('还原') &&
      labelsOf(state.menu.items).includes('删除'),
    state.menu && labelsOf(state.menu.items),
  )
  trashDeleted.length = 0
  state.menu.items.find((x) => x.id === 'trash.entry.delete').onClick()
  check(
    'trash-context-menu-delete-invokes-deleteTrashItems',
    trashDeleted.length === 1 && trashDeleted[0][0].id === 't2',
  )
}

// ---------------------------------------------------------------------------
// 7. Dynamic M9.7 / M10 extension registration & 1-level submenu rendering
// ---------------------------------------------------------------------------
{
  const skillRan = []
  const unregisterSkill = registry.register({
    id: 'skill.run-toaster',
    group: 'ai',
    order: 40,
    targets: ['file', 'folder', 'workspace'],
    surfaces: ['desktop', 'files-panel', 'wm-center'],
    capabilities: ['ai'],
    label: '用 Skill 处理',
    children: (ctx) => [
      {
        id: 'skill.summarize',
        label: '/summarize · 提炼文档',
        execute: () => skillRan.push(ctx.target.entry && ctx.target.entry.name),
      },
    ],
  })
  const withSkill = menus.entryMenuItems({ path: 'D:\\work\\doc.md', name: 'doc.md', dir: false }, state.windows[0])
  const skillItem = withSkill.find((x) => x.id === 'skill.run-toaster')
  check(
    'dynamic-m97-submenu-registers-cleanly',
    Boolean(skillItem) && Array.isArray(skillItem.children) && skillItem.children.length === 1,
    skillItem,
  )

  // Render ContextMenu with submenu and verify pointerEnter opens `.fm-submenu`
  const fake = createFakeReact()
  const dialogs = createDialogComponents({ h, React: fake.api, patch, t, clipboard: {} })
  const menuObj = { x: 100, y: 100, items: withSkill, targetKind: 'file', surfaceKind: 'files-panel' }
  fake.reset()
  let tree = dialogs.ContextMenu({ menu: menuObj, actions: withSkill })
  let btnNodes = walk(tree).filter((n) => n.type === 'button')
  const subTrigger = btnNodes.find((n) => n.props['data-fm-menu-id'] === 'skill.run-toaster')
  check('context-menu-renders-submenu-trigger', Boolean(subTrigger) && subTrigger.props['aria-haspopup'] === 'menu')
  subTrigger.props.onPointerEnter({
    currentTarget: { getBoundingClientRect: () => ({ left: 100, right: 280, top: 140 }) },
  })
  fake.reset()
  tree = dialogs.ContextMenu({ menu: menuObj, actions: withSkill })
  const subPanel = walk(tree).find((n) => n.props && n.props['data-fm-submenu'] === '1')
  const subLeaf = subPanel && walk(subPanel).find((n) => n.props && n.props['data-fm-menu-id'] === 'skill.summarize')
  check('context-menu-opens-1-level-submenu', Boolean(subPanel && subLeaf))
  subLeaf.props.onClick({ stopPropagation: () => {} })
  check('submenu-leaf-executes-and-closes', skillRan.length === 1 && skillRan[0] === 'doc.md' && state.menu === null)

  // Unregister cleanly removes the contribution
  unregisterSkill()
  const afterUnreg = menus.entryMenuItems({ path: 'D:\\work\\doc.md', name: 'doc.md', dir: false }, state.windows[0])
  check('unregister-removes-dynamic-item', !afterUnreg.some((x) => x.id === 'skill.run-toaster'))

  // Pure properties field helpers sanity
  check('workspacePropertiesFields-length', workspacePropertiesFields({}).length === 10)
  check('sessionPropertiesFields-length', sessionPropertiesFields({}).length === 9)
}

// ---------------------------------------------------------------------------
// 8. Toaster v4 file context menu ("🍞 用面包机处理 ▸")
// ---------------------------------------------------------------------------
{
  const toasterDrops = []
  const tState = Object.assign({}, state, {
    info: Object.assign({}, state.info, { toaster: true }),
    toaster: {
      toasters: [
        {
          id: 't-ev',
          name: '早报事件',
          icon: '☀️',
          inputMode: 'event',
          archived: false,
          fileFilter: { extensions: [] },
        },
        {
          id: 't-code',
          name: '代码审查',
          icon: '🔍',
          inputMode: 'file',
          archived: false,
          fileFilter: { extensions: ['.ts', '.js'] },
        },
        {
          id: 't-pdf',
          name: '论文总结',
          icon: '📄',
          inputMode: 'file',
          archived: false,
          fileFilter: { extensions: ['.pdf'] },
        },
        {
          id: 't-any',
          name: '通用整理',
          icon: '🍞',
          inputMode: 'file',
          archived: false,
          fileFilter: { extensions: [] },
        },
        {
          id: 't-arch',
          name: '已归档',
          icon: '📦',
          inputMode: 'file',
          archived: true,
          fileFilter: { extensions: ['.pdf'] },
        },
      ],
    },
  })
  const tMenus = createMenus({
    getState: () => tState,
    patch,
    rpc: async () => ({ ok: true }),
    t,
    setTip: () => {},
    describeError: (e) => String(e),
    baseName: (p) =>
      String(p || '')
        .split(/[\\/]/)
        .pop() || '',
    dirName: (p) => String(p || '').replace(/[\\/][^\\/]+$/, ''),
    refreshPath: () => {},
    refreshHistoryState: () => {},
    selection: {
      ensureSelected: (p) => {
        if (!tState.selection.includes(p)) tState.selection = [p]
      },
      selectOnly: (p) => {
        tState.selection = [p]
      },
      getSelection: () => tState.selection,
    },
    clipboard: { copySelection: () => {}, pasteInto: () => {} },
    mutations,
    addAiReferences: () => {},
    focusWindowInput: () => {},
    showAiPanel: () => {},
    panelDefs: PANEL_DEFS,
    windowById: (id) => tState.windows.find((w) => w.id === id) || null,
    openWindow: () => {},
    navigateWindow: () => {},
    togglePreview: () => {},
    undoLast: async () => {},
    redoLast: async () => {},
    cycleWallpaper: () => {},
    workspaceFolders,
    workspaceActions,
    onDropToToaster: (toasterId, paths) => toasterDrops.push({ toasterId, paths }),
  })
  const pdfEntry = { path: 'D:\\work\\paper.pdf', name: 'paper.pdf', dir: false }
  const pdfMenu = tMenus.entryMenuItems(pdfEntry, tState.windows[0])
  const toasterEntry = pdfMenu.find((x) => x.id === 'file.toaster-drop')
  check(
    'toaster-v4-context-menu-present-when-capable',
    Boolean(toasterEntry) && toasterEntry.label === '🍞 用面包机处理',
    toasterEntry,
  )
  const childIds = (toasterEntry && Array.isArray(toasterEntry.children) ? toasterEntry.children : [])
    .filter((c) => c && !c.separator)
    .map((c) => c.id)
  check(
    'toaster-v4-context-menu-excludes-event-and-archived-sorts-matching-first',
    !childIds.includes('file.toaster-drop.t-ev') &&
      !childIds.includes('file.toaster-drop.t-arch') &&
      childIds.indexOf('file.toaster-drop.t-pdf') >= 0 &&
      childIds.indexOf('file.toaster-drop.t-code') > childIds.indexOf('file.toaster-drop.t-pdf'),
    childIds,
  )
  if (
    toasterEntry &&
    toasterEntry.children &&
    toasterEntry.children[0] &&
    typeof toasterEntry.children[0].onClick === 'function'
  ) {
    toasterEntry.children[0].onClick()
  }
  check(
    'toaster-v4-context-menu-child-invokes-drop',
    toasterDrops.length === 1 &&
      toasterDrops[0].toasterId === 't-pdf' &&
      toasterDrops[0].paths[0] === 'D:\\work\\paper.pdf',
    toasterDrops,
  )

  // Absent when toaster capability is false
  tState.info.toaster = false
  const noCapMenu = tMenus.entryMenuItems(pdfEntry, tState.windows[0])
  check('toaster-v4-context-menu-hidden-without-capability', !noCapMenu.some((x) => x.id === 'file.toaster-drop'))
}

// ---------------------------------------------------------------------------
// 9. Desktop blank context menu arrange & sort submenus
// ---------------------------------------------------------------------------
{
  let desktopLayout = { flow: 'vertical', sortKey: 'name', sortDir: 'asc', dirsFirst: true, positions: {} }
  const desktopMenus = createMenus({
    getState: () => state,
    patch,
    rpc: async () => ({ ok: true }),
    t: (k) =>
      Object.assign(
        {
          arrangeIcons: '排列方式',
          verticalLayout: '纵向排版',
          horizontalLayout: '横向排版',
          sortBy: '排序方式',
          name: '名称',
          modified: '修改时间',
          size: '大小',
          type: '类型',
          dirsFirst: '目录永远置顶',
        },
        {
          openFile: '打开',
          preview: '预览',
          copy: '复制',
          cut: '剪切',
          paste: '粘贴',
          rename: '重命名',
          delete: '删除',
          refresh: '刷新',
          properties: '属性',
          wallpaper: '壁纸',
        },
      )[k] || k,
    setTip: () => {},
    describeError: (e) => String(e),
    baseName: (p) =>
      String(p || '')
        .split(/[\\/]/)
        .pop() || '',
    dirName: (p) => String(p || '').replace(/[\\/][^\\/]+$/, ''),
    refreshPath: () => {},
    refreshHistoryState: () => {},
    selection: { ensureSelected: () => {}, selectOnly: () => {}, getSelection: () => [] },
    clipboard: { copySelection: () => {}, pasteInto: () => {} },
    mutations,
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
    desktopLayoutActions: {
      getLayout: () => desktopLayout,
      setFlow: (flow) => {
        desktopLayout = Object.assign({}, desktopLayout, { flow, positions: {} })
      },
      setSort: (sortKey) => {
        const sortDir = sortKey === desktopLayout.sortKey && desktopLayout.sortDir === 'asc' ? 'desc' : 'asc'
        desktopLayout = Object.assign({}, desktopLayout, { sortKey, sortDir, positions: {} })
      },
      toggleDirsFirst: () => {
        desktopLayout = Object.assign({}, desktopLayout, { dirsFirst: !desktopLayout.dirsFirst, positions: {} })
      },
    },
  })
  const deskMenu = desktopMenus.blankMenuItems('C:\\Users\\demo\\Desktop', { desktop: true })
  const arrangeSub = deskMenu.find((x) => x.id === 'blank.desktop-arrange')
  const sortSub = deskMenu.find((x) => x.id === 'blank.desktop-sort')
  check(
    'desktop-blank-has-arrange-and-sort-submenus',
    Boolean(arrangeSub) &&
      Array.isArray(arrangeSub.children) &&
      arrangeSub.children.length === 2 &&
      Boolean(sortSub) &&
      Array.isArray(sortSub.children) &&
      sortSub.children.some((c) => c.id === 'desktop.sort.dirs-first'),
    labelsOf(deskMenu),
  )
  arrangeSub.children[1].onClick()
  check('desktop-blank-arrange-switches-to-horizontal', desktopLayout.flow === 'horizontal')
  sortSub.children.find((c) => c.id === 'desktop.sort.size').onClick()
  check('desktop-blank-sort-switches-to-size', desktopLayout.sortKey === 'size' && desktopLayout.sortDir === 'asc')
}

// ---------------------------------------------------------------------------
// 11. M9.9 Prism folder/blank context-menu restraint (Review Focus #5)
// ---------------------------------------------------------------------------
{
  const lensCalls = []
  const prismState = {
    info: { ai: true, preview: true, prism: true },
    desktop: { path: 'C:\\Users\\demo\\Desktop' },
    windows: [{ id: 'w1', path: 'D:\\Repo', kind: 'folder', viewMode: 'grid' }],
    selection: [],
    clipboard: null,
    history: { undo: 0, redo: 0 },
    workspaces: [],
    menu: null,
    dialog: null,
  }
  const prismReg = createContextMenuRegistry({
    getState: () => prismState,
    patch: (next) => Object.assign(prismState, next),
  })
  const prismMenus = createMenus({
    getState: () => prismState,
    patch: (next) => Object.assign(prismState, next),
    rpc: async () => ({ ok: true }),
    t,
    setTip: () => {},
    describeError: (e) => String(e),
    baseName: (p) =>
      String(p || '')
        .split(/[\\/]/)
        .pop() || '',
    dirName: (p) => String(p || '').replace(/[\\/][^\\/]+$/, ''),
    refreshPath: () => {},
    refreshHistoryState: () => {},
    selection: { ensureSelected: () => {}, selectOnly: () => {}, getSelection: () => [] },
    clipboard: { copySelection: () => {}, pasteInto: () => {} },
    mutations,
    addAiReferences: () => {},
    focusWindowInput: () => {},
    showAiPanel: () => {},
    panelDefs: PANEL_DEFS,
    windowById: (id) => prismState.windows.find((w) => w.id === id) || null,
    openWindow: () => {},
    navigateWindow: () => {},
    togglePreview: () => {},
    undoLast: async () => {},
    redoLast: async () => {},
    cycleWallpaper: () => {},
    contextMenu: prismReg,
    openFolderInLens: (folderPath, lensId, opts) => lensCalls.push({ folderPath, lensId, opts }),
  })

  // Folder on desktop -> 棱镜 ▸ [ 目录简报, 专属报道 ]
  const desktopFolderItems = prismReg.resolve({
    target: { kind: 'folder', entry: { path: 'D:\\Repo', name: 'Repo', dir: true } },
    surface: { kind: 'desktop' },
    selection: { mode: 'single', count: 1, items: ['D:\\Repo'] },
  })
  const deskFolderPrism = desktopFolderItems.find((i) => i && i.id === 'prism.open-lens')
  check(
    'prism-folder-menu-on-desktop-has-briefing-and-gazette',
    Boolean(
      deskFolderPrism &&
      deskFolderPrism.label === '棱镜' &&
      Array.isArray(deskFolderPrism.children) &&
      deskFolderPrism.children.map((c) => c.label).join(',') === '目录简报,专属报道',
    ),
    labelsOf(desktopFolderItems),
  )
  if (deskFolderPrism && deskFolderPrism.children && deskFolderPrism.children[1]) {
    deskFolderPrism.children[1].onClick()
  }
  check(
    'prism-folder-menu-gazette-calls-openFolderInLens',
    lensCalls.length === 1 && lensCalls[0].folderPath === 'D:\\Repo' && lensCalls[0].lensId === 'gazette',
    lensCalls,
  )

  // Folder on files-panel -> 棱镜 ▸ [ 目录简报, 专属报道 ]
  const panelFolderItems = prismReg.resolve({
    target: { kind: 'folder', entry: { path: 'D:\\Repo\\Sub', name: 'Sub', dir: true } },
    surface: { kind: 'files-panel', windowId: 'w1', window: prismState.windows[0] },
    selection: { mode: 'single', count: 1, items: ['D:\\Repo\\Sub'] },
  })
  check(
    'prism-folder-menu-on-files-panel-present',
    Boolean(panelFolderItems.find((i) => i && i.id === 'prism.open-lens')),
    actionIdsOf(panelFolderItems),
  )

  // Blank space inside folder window -> 棱镜 ▸ [ 目录简报, 专属报道 ]
  const panelBlankItems = prismReg.resolve({
    target: { kind: 'blank', directory: 'D:\\Repo' },
    surface: { kind: 'files-panel', windowId: 'w1', window: prismState.windows[0] },
    selection: { mode: 'none', count: 0, items: [] },
  })
  const blankPrism = panelBlankItems.find((i) => i && i.id === 'prism.open-lens-blank')
  check(
    'prism-blank-menu-on-files-panel-has-briefing-and-gazette',
    Boolean(
      blankPrism &&
      blankPrism.label === '棱镜' &&
      Array.isArray(blankPrism.children) &&
      blankPrism.children.map((c) => c.label).join(',') === '目录简报,专属报道',
    ),
    labelsOf(panelBlankItems),
  )
  if (blankPrism && blankPrism.children && blankPrism.children[0]) {
    blankPrism.children[0].onClick()
  }
  check(
    'prism-blank-menu-briefing-calls-openFolderInLens',
    lensCalls.length === 2 && lensCalls[1].folderPath === 'D:\\Repo' && lensCalls[1].lensId === 'briefing',
    lensCalls,
  )

  // Drive root blank & folder -> omitted
  const driveBlankItems = prismReg.resolve({
    target: { kind: 'blank', directory: 'D:\\' },
    surface: { kind: 'files-panel', windowId: 'w1', window: prismState.windows[0] },
    selection: { mode: 'none', count: 0, items: [] },
  })
  check(
    'prism-blank-menu-omitted-on-drive-root',
    !driveBlankItems.some((i) => i && String(i.id || '').startsWith('prism.')),
    actionIdsOf(driveBlankItems),
  )
  const driveFolderItems = prismReg.resolve({
    target: { kind: 'folder', entry: { path: 'D:\\', name: 'D:', dir: true } },
    surface: { kind: 'desktop' },
    selection: { mode: 'single', count: 1, items: ['D:\\'] },
  })
  check(
    'prism-folder-menu-omitted-on-drive-root',
    !driveFolderItems.some((i) => i && String(i.id || '').startsWith('prism.')),
    actionIdsOf(driveFolderItems),
  )

  // Single file right-click -> ZERO prism items (strict restraint)
  const filePanelItems = prismReg.resolve({
    target: { kind: 'file', entry: { path: 'D:\\Repo\\a.js', name: 'a.js', dir: false } },
    surface: { kind: 'files-panel', windowId: 'w1', window: prismState.windows[0] },
    selection: { mode: 'single', count: 1, items: ['D:\\Repo\\a.js'] },
  })
  const fileDesktopItems = prismReg.resolve({
    target: { kind: 'file', entry: { path: 'D:\\Repo\\a.js', name: 'a.js', dir: false } },
    surface: { kind: 'desktop' },
    selection: { mode: 'single', count: 1, items: ['D:\\Repo\\a.js'] },
  })
  check(
    'prism-menu-strictly-absent-on-single-file',
    !filePanelItems.some((i) => i && String(i.id || '').startsWith('prism.')) &&
      !fileDesktopItems.some((i) => i && String(i.id || '').startsWith('prism.')),
    { panel: actionIdsOf(filePanelItems), desktop: actionIdsOf(fileDesktopItems) },
  )
  // Keep reference to prismMenus used
  check('prismMenus-helper-available', typeof prismMenus.entryMenuItems === 'function')
}

// ---------------------------------------------------------------------------
// 11. Polished file-panel / desktop grouping, archive extract submenu & multi-only group-into-folder
// ---------------------------------------------------------------------------
{
  const extractCalls = []
  const groupedCalls = []
  const dupCalls = []
  const zipCalls = []
  const pinCalls = []
  const pState = Object.assign({}, state, {
    clipboard: { mode: 'copy', paths: ['D:\\work\\x.txt'] },
    info: Object.assign({}, state.info, { toaster: true, prism: true }),
    history: { undo: 1, redo: 0 },
  })
  const pReg = createContextMenuRegistry({ getState: () => pState, patch: () => {} })
  const pMenus = createMenus({
    getState: () => pState,
    patch: () => {},
    rpc: async () => ({ ok: true }),
    t,
    setTip: () => {},
    describeError: (e) => String(e),
    baseName: (p) =>
      String(p || '')
        .split(/[\\/]/)
        .pop() || '',
    dirName: (p) => String(p || '').replace(/[\\/][^\\/]+$/, ''),
    refreshPath: () => {},
    refreshHistoryState: () => {},
    selection: {
      ensureSelected: (p) => {
        if (!pState.selection.includes(p)) pState.selection = [p]
      },
      selectOnly: (p) => {
        pState.selection = [p]
      },
      getSelection: () => pState.selection,
    },
    clipboard: { copySelection: () => {}, pasteInto: () => {} },
    mutations: { beginRename: () => {}, trashSelection: () => {} },
    addAiReferences: () => {},
    focusWindowInput: () => {},
    showAiPanel: () => {},
    panelDefs: PANEL_DEFS,
    windowById: (id) => pState.windows.find((w) => w.id === id) || null,
    openWindow: () => {},
    navigateWindow: () => {},
    togglePreview: () => {},
    undoLast: async () => {},
    redoLast: async () => {},
    cycleWallpaper: () => {},
    workspaceFolders,
    workspaceActions: Object.assign({}, workspaceActions, { createWorkspaceAtPath: () => {} }),
    contextMenu: pReg,
    copyText: () => true,
    openTabForFolder: () => {},
    duplicatePaths: (paths) => dupCalls.push(paths),
    groupPathsIntoFolder: (dir, paths) => groupedCalls.push({ dir, paths }),
    compressPaths: (paths) => zipCalls.push(paths),
    extractArchive: (filePath, mode) => extractCalls.push({ filePath, mode }),
    openPropertiesPro: () => {},
    gridZoomActions: { getZoomIdx: () => 1, setZoomIdx: () => {} },
    onPinToDock: (paths) => pinCalls.push(paths),
    onDropToToaster: () => {},
    openFolderInLens: () => {},
    getPrismLenses: () => [{ id: 'briefing', title: '目录简报' }],
  })

  // Archive entry on files-panel: grouped top-to-bottom as
  // primary -> clipboard (copy, cut, copy-path) -> mutate (rename, duplicate, compress, extract▶) -> workbench (ask-ai, toaster▶[pin-to-dock]) -> danger (delete) -> meta (properties)
  pState.selection = ['D:\\work\\bundle.zip']
  const zipMenu = pMenus.entryMenuItems(
    { path: 'D:\\work\\bundle.zip', name: 'bundle.zip', dir: false },
    pState.windows[0],
  )
  const zipOrder = actionIdsOf(zipMenu)
  check(
    'polished-entry-single-archive-groups-and-hides-group-into-folder',
    !zipOrder.includes('file.group-into-folder') &&
      zipOrder.indexOf('open') < zipOrder.indexOf('file.copy') &&
      zipOrder.indexOf('file.copy') < zipOrder.indexOf('file.copy-path') &&
      zipOrder.indexOf('file.copy-path') < zipOrder.indexOf('file.rename') &&
      zipOrder.indexOf('file.rename') < zipOrder.indexOf('file.extract') &&
      zipOrder.indexOf('file.extract') < zipOrder.indexOf('ask-ai') &&
      zipOrder.indexOf('ask-ai') < zipOrder.indexOf('file.toaster-drop') &&
      zipOrder.indexOf('file.toaster-drop') < zipOrder.indexOf('file.delete') &&
      zipOrder.indexOf('file.delete') < zipOrder.indexOf('file.properties'),
    zipOrder,
  )
  const extractItem = zipMenu.find((x) => x && x.id === 'file.extract')
  check(
    'polished-archive-extract-submenu-contains-folder-and-here',
    Boolean(extractItem && Array.isArray(extractItem.children) && extractItem.children.length === 2) &&
      extractItem.children[0].id === 'file.extract-folder' &&
      extractItem.children[1].id === 'file.extract-here',
    extractItem,
  )
  extractItem.children[0].onClick()
  extractItem.children[1].onClick()
  check(
    'polished-archive-extract-submenu-executes',
    extractCalls.length === 2 && extractCalls[0].mode === 'folder' && extractCalls[1].mode === 'here',
    extractCalls,
  )
  const pinParent = zipMenu.find((x) => x && x.id === 'file.toaster-drop')
  check(
    'polished-pin-to-dock-nested-under-toaster-submenu',
    !zipOrder.includes('file.pin-to-dock') &&
      Boolean(pinParent && pinParent.children && pinParent.children.some((c) => c && c.id === 'file.pin-to-dock')),
    pinParent && pinParent.children,
  )

  // Non-archive single file hides extract submenu; multi-selection shows group-into-folder
  const txtMenu = pMenus.entryMenuItems({ path: 'D:\\work\\note.txt', name: 'note.txt', dir: false }, pState.windows[0])
  check('non-archive-hides-extract-submenu', !actionIdsOf(txtMenu).includes('file.extract'))

  pState.selection = ['D:\\work\\a.txt', 'D:\\work\\b.txt']
  const multiMenu = pMenus.entryMenuItems({ path: 'D:\\work\\a.txt', name: 'a.txt', dir: false }, pState.windows[0])
  check('multi-selection-shows-group-into-folder', actionIdsOf(multiMenu).includes('file.group-into-folder'))

  // Folder paste comes between cut and copy-path; create-workspace comes in workbench before delete
  pState.selection = ['D:\\work\\plain']
  const folderMenu = pMenus.entryMenuItems({ path: 'D:\\work\\plain', name: 'plain', dir: true }, pState.windows[0])
  const folderOrder = actionIdsOf(folderMenu)
  check(
    'polished-folder-clipboard-and-workbench-order',
    folderOrder.indexOf('file.cut') < folderOrder.indexOf('file.paste') &&
      folderOrder.indexOf('file.paste') < folderOrder.indexOf('file.copy-path') &&
      folderOrder.indexOf('prism.open-lens') < folderOrder.indexOf('create-workspace') &&
      folderOrder.indexOf('create-workspace') < folderOrder.indexOf('file.delete'),
    folderOrder,
  )

  // Files-panel blank menu groups: create -> paste/undo -> refresh/grid-zoom -> prism/workspace -> system
  const blankItems = pMenus.blankMenuItems('D:\\work\\plain', { window: pState.windows[0] })
  const blankOrder = actionIdsOf(blankItems)
  check(
    'polished-files-panel-blank-group-order',
    blankOrder.indexOf('blank.new-folder') < blankOrder.indexOf('blank.new-file') &&
      blankOrder.indexOf('blank.new-file') < blankOrder.indexOf('blank.paste') &&
      blankOrder.indexOf('blank.paste') < blankOrder.indexOf('blank.undo') &&
      blankOrder.indexOf('blank.undo') < blankOrder.indexOf('blank.refresh') &&
      blankOrder.indexOf('blank.refresh') < blankOrder.indexOf('blank.grid-zoom') &&
      blankOrder.indexOf('blank.grid-zoom') < blankOrder.indexOf('prism.open-lens-blank') &&
      blankOrder.indexOf('prism.open-lens-blank') < blankOrder.indexOf('blank.create-workspace') &&
      blankOrder.indexOf('blank.create-workspace') < blankOrder.indexOf('blank.reveal-in-explorer') &&
      blankOrder.indexOf('blank.reveal-in-explorer') < blankOrder.indexOf('blank.open-terminal'),
    blankOrder,
  )
}

if (failures.length > 0) {
  console.error('context-menu unit: ' + failures.length + ' failed')
  for (const failure of failures) console.error('  FAIL ' + failure)
  process.exit(1)
}
console.log('context-menu unit: ' + passed + ' checks passed')
