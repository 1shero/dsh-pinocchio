// Unit tests for the 7 desktop polish adjustments:
// 1. Single-click drives & trash
// 2. Anti-copy CSS on topbar (incl. balance popover), drive bar & workspace dock
// 3. Draggable / top+bottom resizable workspace dock, topbar docking & localStorage persistence
// 4. Bottom status bar removal
// 5. Preview + unified readable-surface Ctrl+C text selection extraction
// 6. File panel Up button disabled at filesystem roots
// 7. Wallpaper panel UI, localStorage mirror, CSS dimming presentation & Host wallpaper store
// 8. File panel toolbar selection count & delete button
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createDesktop } from '../src/desktop/desktop.js'
import { createWorkspacePanel } from '../src/desktop/workspace-panel.js'
import {
  DEFAULT_WORKSPACE_DOCK,
  WORKSPACE_DOCK_KEY,
  clampDockHeight,
  clampDockPosition,
  loadWorkspaceDockState,
  resizeDockFromBottom,
  resizeDockFromTop,
  sanitizeWorkspaceDockState,
  saveWorkspaceDockState,
} from '../src/desktop/workspace-dock-state.js'
import {
  LEGACY_WALLPAPER_KEY,
  WALLPAPER_PRESETS,
  WALLPAPER_STORAGE_KEY,
  loadWallpaperMirror,
  saveWallpaperMirror,
  wallpaperRootPresentation,
} from '../src/desktop/wallpaper-state.js'
import { createWallpaperPanel } from '../src/desktop/wallpaper-panel.js'
import { canNavigateUp, isRootPath } from '../src/core/paths.js'
import { READABLE_TEXT_SELECTOR, extractReadableSelectionText } from '../src/ui/context-menu.js'
import { DESKTOP_CSS, SHARED_CSS } from '../src/ui/styles.js'
import { createWindowFrame } from '../src/windows/frame.js'
import { createMenus } from '../src/files/menus.js'
import { createWallpaperStore, detectImageMime } from '../lib/wallpapers.js'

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
    dump: () => Object.fromEntries(map.entries()),
  }
}

// ---------------------------------------------------------------------------
// 1 & 4. Desktop drives single-click (always new window) & no bottom status bar
// ---------------------------------------------------------------------------
{
  const fake = createFakeReact()
  const openedWindows = []
  let trashOpened = 0
  const state = {
    active: true,
    loading: false,
    error: null,
    info: {
      desktop: 'C:\\Users\\demo\\Desktop',
      drives: [
        { name: 'C:', path: 'C:\\' },
        { name: 'D:', path: 'D:\\' },
      ],
      workspaceManager: true,
      balance: false,
    },
    desktop: { path: 'C:\\Users\\demo\\Desktop', entries: [] },
    windows: [],
    selection: [],
    toasts: [],
    workspaces: [{ id: 'ws-1', path: 'D:\\work', title: 'Work' }],
    wsOpen: true,
    wsHeight: 220,
    wsPaths: true,
    wsX: null,
    wsY: null,
    wsDocked: false,
    managerOpen: false,
    wmTheme: 'solid',
    wallpaper: 0,
    wallpaperConfig: { kind: 'preset', preset: 0, customId: '', dim: 0 },
    customWallpapers: [],
    customWallpapersLoaded: true,
    wallpaperPanelOpen: false,
  }
  const desktop = createDesktop({
    h,
    React: fake.api,
    useStore: () => state,
    getState: () => state,
    patch: (next) => Object.assign(state, next),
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
    openTrashWindow: () => {
      trashOpened += 1
    },
    openWindow: (p) => openedWindows.push(p),
    marquee: { start: () => {}, consumeSuppressedClick: () => false },
    drag: { isEmpty: () => true, hideTip: () => {}, dropInto: () => {} },
    mutations: { commitRename: async () => {} },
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
  const tree = desktop.Desktop({})
  const nodes = walk(tree)
  const driveNodes = nodes.filter((n) => n.props && n.props.className === 'fm-drive')
  check('drives-rendered-trash-plus-two-drives', driveNodes.length === 3)
  check(
    'drives-no-ondoubleclick',
    driveNodes.every((n) => n.props.onDoubleClick === undefined),
  )

  driveNodes[0].props.onClick({ stopPropagation: () => {} })
  check('trash-opens-on-single-click', trashOpened === 1)

  driveNodes[1].props.onClick({ stopPropagation: () => {} })
  driveNodes[1].props.onClick({ stopPropagation: () => {} })
  driveNodes[2].props.onClick({ stopPropagation: () => {} })
  check(
    'drive-single-click-always-opens-new-window',
    openedWindows.length === 3 &&
      openedWindows[0] === 'C:\\' &&
      openedWindows[1] === 'C:\\' &&
      openedWindows[2] === 'D:\\',
    openedWindows,
  )

  // Item 4: no bottom status bar in DOM or CSS
  check('no-bottom-statusbar-node', !nodes.some((n) => n.props && n.props.className === 'fm-bar'))
  check('no-bottom-statusbar-css', !DESKTOP_CSS.includes('.fm-bar{'))
}

// ---------------------------------------------------------------------------
// 2. Anti-copy CSS on topbar (incl. balance popover), drive bar & workspace dock
// ---------------------------------------------------------------------------
{
  check('css-topbar-user-select-none', /\.fm-topbar\{[^}]*user-select:none/.test(DESKTOP_CSS))
  check('css-drives-user-select-none', /\.fm-drives\{[^}]*user-select:none/.test(DESKTOP_CSS))
  check('css-ws-user-select-none', /\.fm-ws\{[^}]*user-select:none/.test(DESKTOP_CSS))
  check('css-balance-popover-user-select-none', /\.fm-balance-popover\{[^}]*user-select:none/.test(DESKTOP_CSS))
  check('css-wallpaper-popover-user-select-none', /\.fm-wallpaper-popover\{[^}]*user-select:none/.test(DESKTOP_CSS))
  check('css-topbar-inputs-restore-user-select-text', DESKTOP_CSS.includes('.fm-topbar input,.fm-topbar textarea'))
  check(
    'css-preview-code-and-virtual-allow-text-select',
    SHARED_CSS.includes('.fm-win .fm-preview-code') &&
      SHARED_CSS.includes('.fm-win .fm-code-virtual') &&
      SHARED_CSS.includes('.fm-win .fm-code-virtual-row'),
  )
}

// ---------------------------------------------------------------------------
// 3. Workspace dock pure geometry, localStorage persistence & topbar docking UI
// ---------------------------------------------------------------------------
{
  check('dock-height-clamps-low', clampDockHeight(50) === 120)
  check('dock-height-clamps-high', clampDockHeight(999) === 560)
  check('dock-height-fallback', clampDockHeight('bad') === 220)

  const sanitizedPartialPos = sanitizeWorkspaceDockState({
    x: 100,
    y: 'bad',
    height: 300,
    open: false,
    paths: false,
    docked: true,
  })
  check(
    'dock-sanitize-requires-both-x-and-y',
    sanitizedPartialPos.x === null &&
      sanitizedPartialPos.y === null &&
      sanitizedPartialPos.height === 300 &&
      sanitizedPartialPos.open === false &&
      sanitizedPartialPos.paths === false &&
      sanitizedPartialPos.docked === true,
    sanitizedPartialPos,
  )

  const storage = makeMemoryStorage()
  check(
    'dock-load-missing-defaults',
    JSON.stringify(loadWorkspaceDockState(storage)) === JSON.stringify(DEFAULT_WORKSPACE_DOCK),
  )
  saveWorkspaceDockState(storage, { x: 48.6, y: 120.2, height: 310, open: false, paths: false, docked: true })
  const reloaded = loadWorkspaceDockState(storage)
  check(
    'dock-storage-roundtrip',
    reloaded.x === 49 &&
      reloaded.y === 120 &&
      reloaded.height === 310 &&
      reloaded.open === false &&
      reloaded.paths === false &&
      reloaded.docked === true &&
      Boolean(storage.getItem(WORKSPACE_DOCK_KEY)),
    reloaded,
  )

  const clamped = clampDockPosition(900, 700, { canvasWidth: 800, canvasHeight: 600, width: 264, height: 220 })
  check('dock-clamp-inside-canvas', clamped.x === 536 && clamped.y === 380, clamped)
  const clampedNeg = clampDockPosition(-40, -10, { canvasWidth: 800, canvasHeight: 600, width: 264, height: 220 })
  check('dock-clamp-non-negative', clampedNeg.x === 0 && clampedNeg.y === 0, clampedNeg)

  // Dragging top edge upward grows height while keeping bottom edge anchored
  const topGrow = resizeDockFromTop({ startY: 200, startTop: 200, startHeight: 220, clientY: 150 })
  check(
    'dock-resize-top-anchors-bottom',
    topGrow.height === 270 && topGrow.top === 150 && topGrow.top + topGrow.height === 420,
    topGrow,
  )
  // Cannot grow past top=0
  const topCeiling = resizeDockFromTop({ startY: 50, startTop: 50, startHeight: 220, clientY: -200 })
  check('dock-resize-top-stops-at-zero', topCeiling.top === 0 && topCeiling.height === 270, topCeiling)

  // Dragging bottom edge downward keeps top edge anchored and clamps to canvas bottom
  const bottomGrow = resizeDockFromBottom({
    startY: 300,
    startTop: 100,
    startHeight: 220,
    clientY: 380,
    canvasHeight: 500,
  })
  check('dock-resize-bottom-anchors-top', bottomGrow.top === 100 && bottomGrow.height === 300, bottomGrow)
  const bottomCap = resizeDockFromBottom({
    startY: 300,
    startTop: 350,
    startHeight: 140,
    clientY: 800,
    canvasHeight: 500,
  })
  check('dock-resize-bottom-clamps-to-canvas', bottomCap.top === 350 && bottomCap.height === 150, bottomCap)

  // WorkspacePanel + WorkspaceTopbarButton interaction
  const fakeFloat = createFakeReact()
  const fakeTop = createFakeReact()
  const dockCommits = []
  const focusedPaths = []
  const ws = createWorkspacePanel({
    h,
    React: fakeFloat.api,
    patch: () => {},
    shield: { show: () => {}, hide: () => {} },
    focusOrOpenPath: (p) => focusedPaths.push(p),
    baseName: (p) => p,
    workspaceMenuItems: () => [],
    onUpdateDock: (next) => dockCommits.push(next),
  })
  const sampleWorkspaces = [{ id: 'w1', path: 'D:\\alpha', title: 'Alpha' }]

  fakeFloat.reset()
  const floatTree = ws.WorkspacePanel({
    workspaces: sampleWorkspaces,
    open: true,
    height: 220,
    paths: true,
    docked: false,
  })
  const floatNodes = walk(floatTree)
  const dockBtn = floatNodes.find((n) => n.props && n.props['data-fm-ws-dock-btn'] === '1')
  check(
    'floating-dock-has-top-and-bottom-grips',
    floatNodes.some((n) => String(n.props.className || '').includes('fm-ws-grip-top')) &&
      floatNodes.some((n) => String(n.props.className || '').includes('fm-ws-grip-bottom')),
  )
  check('floating-dock-has-dock-button', Boolean(dockBtn))
  dockBtn.props.onClick()
  check(
    'clicking-dock-button-sets-docked-true',
    dockCommits.length === 1 && dockCommits[0].docked === true,
    dockCommits,
  )

  fakeFloat.reset()
  check(
    'floating-dock-hidden-when-docked',
    ws.WorkspacePanel({ workspaces: sampleWorkspaces, open: true, height: 220, paths: true, docked: true }) === null,
  )

  // Topbar button component
  const wsTop = createWorkspacePanel({
    h,
    React: fakeTop.api,
    patch: () => {},
    shield: { show: () => {}, hide: () => {} },
    focusOrOpenPath: (p) => focusedPaths.push(p),
    baseName: (p) => p,
    workspaceMenuItems: () => [],
    onUpdateDock: (next) => dockCommits.push(next),
  })
  fakeTop.reset()
  check(
    'topbar-ws-hidden-when-not-docked',
    wsTop.WorkspaceTopbarButton({ workspaces: sampleWorkspaces, docked: false, managerOpen: false }) === null,
  )
  fakeTop.reset()
  check(
    'topbar-ws-hidden-when-manager-open',
    wsTop.WorkspaceTopbarButton({ workspaces: sampleWorkspaces, docked: true, managerOpen: true }) === null,
  )

  fakeTop.reset()
  let topTree = wsTop.WorkspaceTopbarButton({
    workspaces: sampleWorkspaces,
    docked: true,
    managerOpen: false,
    paths: true,
    height: 240,
  })
  const triggerBtn = walk(topTree).find((n) => n.props && n.props['data-fm-ws-topbar-btn'] === '1')
  check('topbar-ws-button-visible-when-docked', Boolean(triggerBtn))
  triggerBtn.props.onClick({ stopPropagation: () => {} })

  fakeTop.reset()
  topTree = wsTop.WorkspaceTopbarButton({
    workspaces: sampleWorkspaces,
    docked: true,
    managerOpen: false,
    paths: true,
    height: 240,
  })
  const topNodes = walk(topTree)
  const popover = topNodes.find((n) => n.props && n.props['data-fm-ws-popover'] === '1')
  const undockBtn = topNodes.find((n) => n.props && n.props['data-fm-ws-undock-btn'] === '1')
  const wsItemBtn = topNodes.find((n) => n.props && n.props.className === 'fm-ws-item')
  check('topbar-ws-popover-opens-expanded-with-undock', Boolean(popover && undockBtn && wsItemBtn))

  wsItemBtn.props.onClick()
  check('topbar-ws-item-click-opens-path', focusedPaths.length === 1 && focusedPaths[0] === 'D:\\alpha')
  fakeTop.reset()
  topTree = wsTop.WorkspaceTopbarButton({
    workspaces: sampleWorkspaces,
    docked: true,
    managerOpen: false,
    paths: true,
    height: 240,
  })
  check(
    'topbar-ws-item-click-closes-popover',
    !walk(topTree).some((n) => n.props && n.props['data-fm-ws-popover'] === '1'),
  )

  // Reopen and click undock button
  walk(topTree)
    .find((n) => n.props && n.props['data-fm-ws-topbar-btn'] === '1')
    .props.onClick({ stopPropagation: () => {} })
  fakeTop.reset()
  topTree = wsTop.WorkspaceTopbarButton({
    workspaces: sampleWorkspaces,
    docked: true,
    managerOpen: false,
    paths: true,
    height: 240,
  })
  dockCommits.length = 0
  walk(topTree)
    .find((n) => n.props && n.props['data-fm-ws-undock-btn'] === '1')
    .props.onClick()
  check(
    'topbar-ws-undock-restores-floating-open',
    dockCommits.length === 1 && dockCommits[0].docked === false && dockCommits[0].open === true,
    dockCommits,
  )
}

// ---------------------------------------------------------------------------
// 5. Preview + unified readable-surface Ctrl+C text selection extraction
// ---------------------------------------------------------------------------
{
  const makeEl = (matchedSelectors) => ({
    nodeType: 1,
    closest: (sel) => {
      const parts = String(sel || '')
        .split(',')
        .map((s) => s.trim())
      return parts.some((p) => matchedSelectors.includes(p)) ? {} : null
    },
  })
  const makeSelection = (text, anchorEl, focusEl = anchorEl, isCollapsed = false) => ({
    isCollapsed,
    toString: () => text,
    anchorNode: { nodeType: 3, parentElement: anchorEl },
    focusNode: { nodeType: 3, parentElement: focusEl },
  })

  check('readable-selector-includes-preview', READABLE_TEXT_SELECTOR.includes('.fm-preview'))
  check(
    'extract-preview-text',
    extractReadableSelectionText(makeSelection('const x = 1', makeEl(['.fm-preview-body']))) === 'const x = 1',
  )
  check('extract-ai-text', extractReadableSelectionText(makeSelection('AI reply', makeEl(['.fm-ai']))) === 'AI reply')
  check(
    'extract-supervisor-text',
    extractReadableSelectionText(makeSelection('briefing', makeEl(['.fm-wm-sup-wrap']))) === 'briefing',
  )
  check(
    'extract-rejects-file-item',
    extractReadableSelectionText(makeSelection('file.txt', makeEl(['.fm-item']))) === '',
  )
  check(
    'extract-rejects-editable-input',
    extractReadableSelectionText(makeSelection('typed', makeEl(['.fm-preview-body', 'textarea']))) === '',
  )
  check(
    'extract-rejects-collapsed-or-whitespace',
    extractReadableSelectionText(makeSelection('hello', makeEl(['.fm-preview']), makeEl(['.fm-preview']), true)) ===
      '' && extractReadableSelectionText(makeSelection('   \n\t  ', makeEl(['.fm-preview']))) === '',
  )
}

// ---------------------------------------------------------------------------
// 6. Filesystem root detection & File panel Up button disabled state
// ---------------------------------------------------------------------------
{
  for (const root of ['C:\\', 'D:/', 'E:', '/', '\\\\server\\share', '\\\\server\\share\\']) {
    check('isRootPath-' + root, isRootPath(root) === true)
    check('canNavigateUp-root-false-' + root, canNavigateUp(root, root) === false)
    check('canNavigateUp-root-no-parent-false-' + root, canNavigateUp(root, null) === false)
  }
  for (const sub of ['C:\\Users', 'D:\\workspace\\packages', '/tmp/a', '\\\\server\\share\\docs']) {
    check('isRootPath-sub-false-' + sub, isRootPath(sub) === false)
    check('canNavigateUp-sub-true-' + sub, canNavigateUp(sub, null) === true)
  }

  // Render WindowFrame at root vs subfolder to verify button disabled attribute
  const navCalls = []
  const fakeFrame = createFakeReact()
  const frame = createWindowFrame({
    h,
    React: fakeFrame.api,
    getState: () => ({ info: { ai: false, preview: false }, selection: [], renaming: null }),
    patch: () => {},
    patchWindow: () => {},
    patchWindowAi: () => {},
    runtime: {
      stateWindow: () => ({ panelOrder: ['files'], panels: { files: { units: [{}] }, preview: { units: [] } } }),
      layoutOf: () => ({ order: ['files'], widths: { files: 500 }, panelMin: { files: 240 } }),
      unitsOfWindow: () => [],
      activeUnitOf: () => null,
    },
    panelActions: { togglePanel: () => {} },
    windowById: () => null,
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
    navigateWindow: (id, target) => navCalls.push({ id, target }),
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
    references: { add: () => {}, remove: () => {}, clear: () => {} },
    viewState: { focusInput: () => {} },
    setTip: () => {},
    setWindowInput: () => {},
    submitWindowInput: () => {},
  })

  fakeFrame.reset()
  const rootTree = frame.WindowFrame({
    win: {
      id: 'w1',
      kind: 'folder',
      path: 'C:\\',
      parent: 'C:\\',
      entries: [],
      history: ['C:\\'],
      historyIndex: 0,
      x: 0,
      y: 0,
      w: 600,
      h: 400,
    },
  })
  const upAtRoot = walk(rootTree).find((n) => n.props && n.props['data-fm-icon'] === 'up')
  check('frame-up-button-disabled-at-root', Boolean(upAtRoot) && upAtRoot.props.disabled === true)
  upAtRoot.props.onClick()
  check('frame-up-button-noop-at-root', navCalls.length === 0)

  fakeFrame.reset()
  const subTree = frame.WindowFrame({
    win: {
      id: 'w2',
      kind: 'folder',
      path: 'C:\\Users',
      parent: 'C:\\',
      entries: [],
      history: ['C:\\Users'],
      historyIndex: 0,
      x: 0,
      y: 0,
      w: 600,
      h: 400,
    },
  })
  const upAtSub = walk(subTree).find((n) => n.props && n.props['data-fm-icon'] === 'up')
  check('frame-up-button-enabled-at-subfolder', Boolean(upAtSub) && upAtSub.props.disabled === false)
  upAtSub.props.onClick()
  check('frame-up-button-navigates-parent', navCalls.length === 1 && navCalls[0].target === 'C:\\', navCalls)
}

// ---------------------------------------------------------------------------
// 7. Wallpaper mirror/presentation, WallpaperControl UI, menus & Host store
// ---------------------------------------------------------------------------
{
  const legacyStore = makeMemoryStorage({ [LEGACY_WALLPAPER_KEY]: '2' })
  const migrated = loadWallpaperMirror(legacyStore)
  check(
    'wallpaper-migrates-legacy-index',
    migrated.kind === 'preset' && migrated.preset === 2 && migrated.dim === 0,
    migrated,
  )

  saveWallpaperMirror(legacyStore, { kind: 'custom', preset: 1, customId: 'wp-abc', dim: 30 })
  const reloadedWall = loadWallpaperMirror(legacyStore)
  check(
    'wallpaper-v1-storage-roundtrip',
    reloadedWall.kind === 'custom' &&
      reloadedWall.customId === 'wp-abc' &&
      reloadedWall.dim === 30 &&
      Boolean(legacyStore.getItem(WALLPAPER_STORAGE_KEY)),
    reloadedWall,
  )

  const presetView = wallpaperRootPresentation({ kind: 'preset', preset: 1, customId: '', dim: 25 }, [], true)
  check(
    'wallpaper-preset-with-dim-overlay',
    presetView.wallClass === 'fm-wall-1' &&
      presetView.style &&
      presetView.style.backgroundImage.includes('rgba(0,0,0,0.25)') &&
      presetView.style.backgroundImage.includes(WALLPAPER_PRESETS[1].background),
    presetView,
  )

  const customView = wallpaperRootPresentation(
    { kind: 'custom', preset: 0, customId: 'wp-9', dim: 40 },
    [{ id: 'wp-9', name: 'hill.png', url: '/api/pinocchio/wallpaper?id=wp-9' }],
    true,
  )
  check(
    'wallpaper-custom-cover-with-dim',
    customView.wallClass === 'fm-wall-custom' &&
      customView.style.backgroundSize === 'cover' &&
      customView.style.backgroundImage.includes('rgba(0,0,0,0.40)') &&
      customView.style.backgroundImage.includes('/api/pinocchio/wallpaper?id=wp-9'),
    customView,
  )

  const fallbackView = wallpaperRootPresentation({ kind: 'custom', preset: 2, customId: 'wp-gone', dim: 0 }, [], true)
  check(
    'wallpaper-missing-custom-falls-back-to-preset',
    fallbackView.activeKind === 'preset' && fallbackView.wallClass === 'fm-wall-2',
    fallbackView,
  )

  // WallpaperControl popover interactions
  const fakeWp = createFakeReact()
  const events = []
  const wpPanel = createWallpaperPanel({
    h,
    React: fakeWp.api,
    t: (k) => (k === 'wallpaper' ? '壁纸' : k),
    onToggleOpen: () => events.push('toggle'),
    onClose: () => events.push('close'),
    onSelectPreset: (idx) => events.push('preset:' + idx),
    onSelectCustom: (id) => events.push('custom:' + id),
    onImportFile: async (f) => events.push('import:' + f.name),
    onDeleteCustom: async (id) => events.push('delete:' + id),
    onChangeDim: (v) => events.push('dim:' + v),
    onCommitDim: (v) => events.push('commitDim:' + v),
  })
  fakeWp.reset()
  const wpTree = wpPanel.WallpaperControl({
    open: true,
    config: { kind: 'custom', preset: 0, customId: 'wp-1', dim: 20 },
    customItems: [{ id: 'wp-1', name: 'night.png', url: '/api/pinocchio/wallpaper?id=wp-1' }],
  })
  const wpNodes = walk(wpTree)
  check(
    'wallpaper-panel-renders-3-presets',
    wpNodes.filter((n) => n.props && n.props['data-fm-wallpaper-preset'] !== undefined).length ===
      WALLPAPER_PRESETS.length,
  )
  wpNodes.find((n) => n.props && n.props['data-fm-wallpaper-preset'] === '2').props.onClick()
  wpNodes.find((n) => n.props && n.props['data-fm-wallpaper-custom'] === 'wp-1').props.onClick()
  wpNodes
    .find((n) => n.props && n.props['data-fm-wallpaper-delete'] === 'wp-1')
    .props.onClick({ stopPropagation: () => {} })
  wpNodes
    .find((n) => n.props && n.props['data-fm-wallpaper-dim'] === '1')
    .props.onChange({ currentTarget: { value: '45' } })
  wpNodes
    .find((n) => n.props && n.props['data-fm-wallpaper-dim'] === '1')
    .props.onPointerUp({ currentTarget: { value: '45' } })
  check(
    'wallpaper-panel-callbacks-wired',
    events.includes('preset:2') &&
      events.includes('custom:wp-1') &&
      events.includes('delete:wp-1') &&
      events.includes('dim:45') &&
      events.includes('commitDim:45'),
    events,
  )

  // Desktop blank context menu opens wallpaper panel instead of cycling
  let openedPanelCount = 0
  const menus = createMenus({
    getState: () => ({ info: {}, clipboard: null, history: { undo: 0, redo: 0 }, selection: [] }),
    patch: () => {},
    rpc: async () => ({}),
    t: (k) => (k === 'wallpaper' ? '壁纸' : k),
    setTip: () => {},
    describeError: String,
    baseName: (p) => p,
    dirName: (p) => p,
    refreshPath: () => {},
    refreshHistoryState: () => {},
    selection: { ensureSelected: () => {}, selectOnly: () => {} },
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
    openWallpaperPanel: () => {
      openedPanelCount += 1
    },
    cycleWallpaper: () => {
      openedPanelCount = -999
    },
  })
  const deskBlank = menus.blankMenuItems('C:\\Desktop', { desktop: true })
  deskBlank.find((i) => i.id === 'blank.wallpaper').onClick()
  check('desktop-context-menu-opens-wallpaper-panel', openedPanelCount === 1)

  // Host wallpaper store (real temp directory)
  const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d])
  const jpgMagic = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
  const webpMagic = Buffer.from('RIFF\x24\x00\x00\x00WEBP', 'binary')
  check('detect-png-mime', detectImageMime(pngMagic) === 'image/png')
  check('detect-jpg-mime', detectImageMime(jpgMagic) === 'image/jpeg')
  check('detect-webp-mime', detectImageMime(webpMagic) === 'image/webp')
  check('detect-rejects-plain-text', detectImageMime(Buffer.from('hello world')) === '')

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'fm-wallpapers-'))
  try {
    const store = createWallpaperStore(tmpDir)
    check('host-wallpapers-empty-initial', (await store.list()).items.length === 0)

    const imp1 = await store.importWallpaper({
      name: 'C:\\fakepath\\mountain.png',
      mediaType: 'image/png',
      data: 'data:image/png;base64,' + pngMagic.toString('base64'),
    })
    check(
      'host-wallpaper-import-ok',
      imp1.ok === true && imp1.item.name === 'mountain.png' && imp1.items.length === 1,
      imp1,
    )

    const resolved = await store.resolveFile(imp1.item.id)
    check('host-wallpaper-resolve-ok', resolved.mime === 'image/png' && resolved.size === pngMagic.length, resolved)

    let badRejected = false
    try {
      await store.importWallpaper({
        name: 'evil.txt',
        mediaType: 'text/plain',
        data: Buffer.from('not an image').toString('base64'),
      })
    } catch {
      badRejected = true
    }
    check('host-wallpaper-rejects-non-image', badRejected)

    let traversalRejected = false
    try {
      await store.resolveFile('../settings.json')
    } catch (e) {
      traversalRejected = e && e.code === 'EBADREQ'
    }
    check('host-wallpaper-rejects-traversal', traversalRejected)

    const del = await store.remove(imp1.item.id)
    check('host-wallpaper-remove-ok', del.ok === true && del.removed === true && del.items.length === 0, del)
    check('host-wallpapers-empty-after-remove', (await store.list()).items.length === 0)
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// 8. File panel toolbar selection count & delete button (matching WM center bar)
// ---------------------------------------------------------------------------
{
  const fakeSelToolbar = createFakeReact()
  const trashedSurfaces = []
  let activeSelection = []
  const frameWithSel = createWindowFrame({
    h,
    React: fakeSelToolbar.api,
    getState: () => ({
      info: { ai: false, preview: false },
      selection: activeSelection,
      renaming: null,
    }),
    patch: () => {},
    patchWindow: () => {},
    patchWindowAi: () => {},
    runtime: {
      stateWindow: () => ({ panelOrder: ['files'], panels: { files: { units: [{}] }, preview: { units: [] } } }),
      layoutOf: () => ({ order: ['files'], widths: { files: 500 }, panelMin: { files: 240 } }),
      unitsOfWindow: () => [],
      activeUnitOf: () => null,
    },
    panelActions: { togglePanel: () => {} },
    windowById: () => null,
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
      modelLabelOf: () => 'M',
      effectiveModelValue: () => '',
      effortLabelOf: () => '',
      permissionLabelOf: () => 'P',
      availableModels: () => [],
    },
    canStep: () => false,
    stepHistory: () => {},
    navigateWindow: () => {},
    loadWindow: () => {},
    togglePreview: () => {},
    toggleMaximize: () => {},
    closeWindow: () => {},
    trashBody: { TrashBody: () => h('div', { className: 'fm-trash-stub' }) },
    aiUnitView: { AiUnitView: () => null },
    startSplit: { startPanelSplit: () => {} },
    marquee: { start: () => {} },
    mutations: {
      trashSelection: (surfaceId) => {
        trashedSurfaces.push(surfaceId)
      },
    },
    selection: {
      getSelection: (surfaceId) => (surfaceId === 'w-sel' ? activeSelection : []),
      toggleSelected: () => {},
      selectOnly: () => {},
      selectRangeTo: () => {},
      getAnchor: () => null,
    },
    entryItem: { EntryItem: () => null },
    fileList: { sortEntries: (entries) => entries || [], FileList: () => null },
    previewPanel: { PreviewPanel: () => null },
    sessionTabs: {},
    icons: {},
    references: {},
    viewState: {
      toggleViewMode: () => {},
      openSortMenu: () => {},
      cycleSort: () => {},
      setDirsFirst: () => {},
    },
    setTip: () => {},
    setWindowInput: () => {},
    submitWindowInput: () => Promise.resolve(),
  })

  const sampleWin = {
    id: 'w-sel',
    kind: 'folder',
    path: 'C:\\Users\\Demo',
    parent: 'C:\\Users',
    entries: [
      { name: 'a.txt', path: 'C:\\Users\\Demo\\a.txt', dir: false },
      { name: 'b.txt', path: 'C:\\Users\\Demo\\b.txt', dir: false },
    ],
    history: ['C:\\Users\\Demo'],
    historyIndex: 0,
    x: 0,
    y: 0,
    w: 520,
    h: 400,
  }

  fakeSelToolbar.reset()
  const emptySelTree = frameWithSel.WindowFrame({ win: sampleWin })
  const emptyNodes = walk(emptySelTree)
  const emptyGroup = emptyNodes.find((n) => n.props && n.props['data-fm-file-sel-group'] === '1')
  const emptyCount = emptyNodes.find((n) => n.props && n.props['data-fm-file-selected-count'] === '1')
  const emptyDelBtn = emptyNodes.find((n) => n.props && n.props['data-fm-file-delete'] === '1')
  check(
    'file-toolbar-empty-selection-count-and-disabled-delete',
    Boolean(emptyGroup) &&
      Boolean(emptyCount) &&
      String(emptyCount.props.className || '').includes('fm-crumb-count') &&
      !String(emptyCount.props.className || '').includes('is-has-selection') &&
      emptyCount.children.join('') === '2 项' &&
      Boolean(emptyDelBtn) &&
      emptyDelBtn.props['data-fm-icon'] === 'trash' &&
      emptyDelBtn.props.disabled === true,
  )
  if (emptyDelBtn && typeof emptyDelBtn.props.onClick === 'function') {
    emptyDelBtn.props.onClick({ stopPropagation: () => {} })
  }
  check('file-toolbar-disabled-delete-noop', trashedSurfaces.length === 0)

  activeSelection = ['C:\\Users\\Demo\\a.txt', 'C:\\Users\\Demo\\b.txt']
  fakeSelToolbar.reset()
  const twoSelTree = frameWithSel.WindowFrame({ win: sampleWin })
  const twoNodes = walk(twoSelTree)
  const twoCount = twoNodes.find((n) => n.props && n.props['data-fm-file-selected-count'] === '1')
  const twoDelBtn = twoNodes.find((n) => n.props && n.props['data-fm-file-delete'] === '1')
  check(
    'file-toolbar-two-selected-enables-delete',
    Boolean(twoCount) &&
      twoCount.children.join('') === '已选 2/2 项' &&
      String(twoCount.props.className || '').includes('is-has-selection') &&
      Boolean(twoDelBtn) &&
      twoDelBtn.props.disabled === false,
  )
  if (twoDelBtn && typeof twoDelBtn.props.onClick === 'function') {
    twoDelBtn.props.onClick({ stopPropagation: () => {} })
  }
  check('file-toolbar-delete-clicks-trashSelection', trashedSurfaces.length === 1 && trashedSurfaces[0] === 'w-sel')

  check(
    'file-toolbar-selection-css-present',
    SHARED_CSS.includes('.fm-file-sel-group{display:inline-flex;') &&
      !SHARED_CSS.includes('.fm-file-sel-group{margin-left:auto') &&
      SHARED_CSS.includes('.fm-file-selected') &&
      SHARED_CSS.includes('.fm-icon-btn.fm-file-danger') &&
      SHARED_CSS.includes('.fm-icon-btn[data-fm-icon="trash"]::before'),
  )
  const toolbarNode = emptyNodes.find((n) => n.props && n.props.className === 'fm-file-toolbar')
  const toolbarChildren = toolbarNode && Array.isArray(toolbarNode.children) ? toolbarNode.children : []
  const sortIdx = toolbarChildren.findIndex((n) => n && n.props && n.props['data-fm-icon'] === 'sort')
  const sepAfterSort = sortIdx >= 0 ? toolbarChildren[sortIdx + 1] : null
  const selGroupAfterSort = sortIdx >= 0 ? toolbarChildren[sortIdx + 2] : null
  check(
    'file-toolbar-selection-placed-next-to-sort-button',
    sortIdx >= 0 &&
      Boolean(sepAfterSort && sepAfterSort.props && sepAfterSort.props.className === 'fm-head-sep') &&
      Boolean(
        selGroupAfterSort && selGroupAfterSort.props && selGroupAfterSort.props['data-fm-file-sel-group'] === '1',
      ),
  )
}

if (failures.length > 0) {
  console.error('desktop-polish unit: ' + failures.length + ' failed')
  for (const failure of failures) console.error('  FAIL ' + failure)
  process.exit(1)
}
console.log('desktop-polish unit: ' + passed + ' checks passed')
