// The workspace-manager shell renders without a browser: a minimal hook runtime
// checks the column/slot/fallback structure, the frozen child-slot contract and
// the M9.3 centres (the built-in supervisor is the slot fallback).
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  WORKSPACE_MANAGER_SLOT,
  WORKSPACE_MANAGER_SLOT_PROPS,
  WORKSPACE_SUPERVISOR_SLOT,
  createWorkspaceManager,
  projectWorkspaces,
} from '../src/supervisor/workspace-manager.js'
import { DESKTOP_CSS } from '../src/ui/styles.js'

let passed = 0
const failures = []
function check(name, condition, detail) {
  if (condition) {
    passed += 1
    return
  }
  failures.push(name + (detail === undefined ? '' : ' — ' + JSON.stringify(detail)))
}

const h = (type, props, ...children) => ({ type, props: props || {}, children: children.flat() })

/**
 * Just enough React for one render of a component (no re-render loop). Supports
 * lazy useState initializers and function updaters like the real runtime.
 */
function createFakeReact() {
  let stateIndex = 0
  const state = []
  const refs = []
  const effects = []
  return {
    api: {
      useState(initial) {
        const at = stateIndex
        stateIndex += 1
        if (!(at in state)) state[at] = typeof initial === 'function' ? initial() : initial
        return [
          state[at],
          (next) => {
            state[at] = typeof next === 'function' ? next(state[at]) : next
          },
        ]
      },
      // Refs survive re-renders like the real runtime: same hook slot, same box.
      useRef(initial) {
        const at = stateIndex
        stateIndex += 1
        if (!(at in refs)) refs[at] = { current: initial }
        return refs[at]
      },
      useMemo(factory) {
        return factory()
      },
      useCallback(factory) {
        return factory
      },
      useEffect(effect) {
        const cleanup = effect()
        if (typeof cleanup === 'function') effects.push(cleanup)
      },
      useLayoutEffect(effect) {
        const cleanup = effect()
        if (typeof cleanup === 'function') effects.push(cleanup)
      },
    },
    state,
    refs,
    effects,
    reset() {
      stateIndex = 0
    },
  }
}

function walk(node, out) {
  if (!node || typeof node !== 'object') return out
  out.push(node)
  for (const child of node.children || []) walk(child, out)
  return out
}

function render(fake, component, props) {
  fake.reset()
  return component(props)
}

const fixture = {
  metrics: {
    revision: 7,
    includeArchived: false,
    sessionsAvailable: true,
    sessionsError: null,
    workspaces: [
      {
        id: 'w1',
        path: 'D:\\a',
        title: 'A',
        updatedAt: 1700000000000,
        fileCount: 3,
        sessionCount: 2,
        activeSessionCount: 1,
        subagentCount: 0,
        turnCount: 4,
        totalTokens: 1234,
        modelDurationMs: 5000,
        timeSpanMs: 60000,
        includeArchived: false,
        latestSession: { id: 's1', title: '会话一', archived: false, lastUserAt: 1700000000000 },
        latestUserText: '修一下',
        latestAssistantLine: '已完成',
        status: { busy: false, pending: false, unread: false, replySeq: 5000 },
        pending: {},
      },
    ],
  },
  cards: {
    revision: 7,
    provider: 'latest-mtime',
    cards: [
      {
        id: 'w1',
        files: [
          { path: 'D:\\a\\x.txt', name: 'x.txt', mtime: 2, size: 10 },
          { path: 'D:\\a\\y.md', name: 'y.md', mtime: 1, size: 20 },
        ],
        fileCount: 3,
        filesReady: true,
        provider: 'latest-mtime',
        latestSessionId: 's1',
        latestSessionTitle: '会话一',
        latestUserText: '修一下',
        latestAssistantLine: '已完成',
        status: { busy: false, pending: false, unread: false, replySeq: 5000 },
      },
    ],
  },
}

const shellReact = createFakeReact()
const leftReact = createFakeReact()
const viewReact = createFakeReact()
const closeCalls = []
const openedPaths = []
const storageWrites = []
const deletedBatches = []
let slotCall = null
let slotFallback = null
const slotCallsByName = {}
const manager = createWorkspaceManager({
  h,
  React: shellReact.api,
  closeWorkspaceManager: () => closeCalls.push('close'),
  focusOrOpenPath: (path) => openedPaths.push(path),
  rpc: null,
  storage: {
    getItem: () => null,
    setItem: (key, value) => storageWrites.push({ key, value }),
  },
  workspaceActions: {
    removeWorkspaces: (list) => deletedBatches.push(list.map((item) => item.id)),
  },
})

const snapshot = {
  info: { workspaceManager: true, workspaceMetrics: true },
  workspaces: [{ id: 'w1', path: 'D:\\a', title: 'A', sessionIds: ['s1', 's2'] }],
  sessions: [
    { sessionId: 's1', cwd: 'D:\\a', running: true, updatedAt: 5 },
    { sessionId: 's2', cwd: 'D:\\a', running: false, updatedAt: 9 },
  ],
  wmFixture: fixture,
}

const renderSlot = (name, props, options) => {
  slotCallsByName[name] = { name, props, options }
  slotCall = { name, props, options }
  slotFallback = options && options.fallback ? options.fallback : null
  return options.fallback
}

const tree = render(shellReact, manager.WorkspaceManager, { snapshot, renderSlot })
const nodes = walk(tree, [])
const byClass = (className) => nodes.find((node) => node.props.className === className)
const buttons = nodes.filter((node) => node.props['data-fm-wm-action'])
const resetButton = buttons.find((node) => node.props['data-fm-wm-action'] === 'reset-widths')
const closeButton = buttons.find((node) => node.props['data-fm-wm-action'] === 'close')
const root = byClass('fm-wm')
const columns = nodes.filter((node) => node.props['data-fm-wm-col'])
const splitters = nodes.filter((node) => node.props.className === 'fm-wm-split')
const fallback = nodes.find((node) => node.props['data-fm-wm-fallback'] === '1')

check('shell-root', Boolean(root) && root.props['data-fm-workspace-manager'] === '1')
check('shell-default-theme-solid', Boolean(root) && root.props['data-fm-wm-theme'] === 'solid', root && root.props)
check('shell-no-subtitle-hint', !nodes.some((node) => node.props.className === 'fm-wm-hint'))
{
  const glassReact = createFakeReact()
  const glassManager = createWorkspaceManager({
    h,
    React: glassReact.api,
    closeWorkspaceManager: () => {},
    focusOrOpenPath: () => {},
    rpc: null,
    storage: { getItem: () => null, setItem: () => {} },
    workspaceActions: null,
  })
  const glassTree = render(glassReact, glassManager.WorkspaceManager, {
    snapshot: Object.assign({}, snapshot, { wmTheme: 'glass' }),
    renderSlot: (name, slotPropsArg, options) => options.fallback,
  })
  const glassRoot = walk(glassTree, []).find((node) => node.props.className === 'fm-wm')
  check(
    'shell-theme-glass-when-set',
    Boolean(glassRoot) && glassRoot.props['data-fm-wm-theme'] === 'glass',
    glassRoot && glassRoot.props,
  )
}
check(
  'columns',
  JSON.stringify(columns.map((node) => node.props['data-fm-wm-col'])) === JSON.stringify(['left', 'center', 'right']),
)
check(
  'column-mins',
  JSON.stringify(columns.map((node) => node.props.style.minWidth)) === JSON.stringify(['220px', '360px', '220px']),
  columns.map((node) => node.props.style && node.props.style.minWidth),
)
check('splitters', splitters.length === 2 && splitters.every((node) => node.props.onPointerDown), splitters.length)
check(
  'left-supervisor-slot',
  Boolean(byClass('fm-wm-sup-wrap')) &&
    nodes.some((node) => node.props['data-fm-wm-left'] === '1') &&
    Boolean(slotCallsByName[WORKSPACE_SUPERVISOR_SLOT]) &&
    Object.isFrozen(slotCallsByName[WORKSPACE_SUPERVISOR_SLOT].props),
)
{
  const leftManager = createWorkspaceManager({
    h,
    React: leftReact.api,
    closeWorkspaceManager: () => {},
    focusOrOpenPath: () => {},
    rpc: null,
    storage: { getItem: () => null, setItem: () => {} },
    workspaceActions: null,
  })
  const leftShellTree = render(leftReact, leftManager.WorkspaceManager, {
    snapshot,
    renderSlot: (name, propsArg, options) => options.fallback,
  })
  const leftWrap = walk(leftShellTree, []).find((node) => node.props.className === 'fm-wm-sup-wrap')
  const supElement = leftWrap && leftWrap.children.find((node) => node && typeof node.type === 'function')
  check('left-supervisor-component', Boolean(supElement))
  const leftTree = supElement.type(supElement.props)
  const leftNodes = walk(leftTree, [])
  check(
    'left-supervisor-renders-root',
    leftNodes.some((node) => node.props && node.props['data-fm-wm-sup'] === '1'),
  )
}
check(
  'right-placeholder',
  nodes.some((node) => node.props['data-fm-wm-right'] === '1'),
)
check(
  'centre-fallback',
  Boolean(fallback) && slotFallback === fallback && String(fallback.props.className).includes('fm-wm-supervisor-wrap'),
  slotFallback && slotFallback.props.className,
)
check('fallback-drops-milestone-placeholder', !JSON.stringify(fallback).includes('M9.3 / M9.4'))
check(
  'manager-title',
  nodes.some((node) => node.props.className === 'fm-wm-title' && String(node.children[0]).includes('工作区总管')),
)

// The built-in supervisor is the fallback component: render it once with the
// M9.1 fake runtime and assert the M9.3 surface contract.
const supervisorElement = fallback.children.find((node) => node && typeof node.type === 'function')
check('fallback-is-supervisor', Boolean(supervisorElement), fallback.children)
const viewTree = render(viewReact, supervisorElement.type, supervisorElement.props)
const viewNodes = walk(viewTree, [])
const supervisorRoot = viewNodes.find((node) => node.props['data-fm-wm-supervisor'] === '1')
check(
  'supervisor-root',
  Boolean(supervisorRoot) && supervisorRoot.props['data-fm-wm-mode'] === 'card',
  supervisorRoot && supervisorRoot.props['data-fm-wm-mode'],
)
check('supervisor-has-no-legend', !viewNodes.some((node) => node.props['data-fm-wm-legend']))
const modeButtons = viewNodes.filter((node) => node.props['data-fm-wm-mode-btn'])
check(
  'supervisor-mode-buttons',
  JSON.stringify(modeButtons.map((node) => node.props['data-fm-wm-mode-btn'])) ===
    JSON.stringify(['grid', 'list', 'card']),
  modeButtons.map((node) => node.props['data-fm-wm-mode-btn']),
)
const cards = viewNodes.filter((node) => node.props['data-fm-wm-card'] === '1')
check('supervisor-cards', cards.length === 1 && cards[0].props['data-fm-wm-id'] === 'w1', cards.length)
check(
  'supervisor-card-file-slots',
  viewNodes.filter((node) => node.props['data-fm-wm-card-file'] !== undefined).length === 2,
)
check(
  'supervisor-toolbar',
  viewNodes.some((node) => node.props['data-fm-wm-search'] === '1') &&
    viewNodes.some((node) => node.props['data-fm-wm-archive-toggle'] === '1'),
)

check('slot-name', WORKSPACE_MANAGER_SLOT === 'pinocchio.workspace-manager', WORKSPACE_MANAGER_SLOT)
check('slot-called', Boolean(slotCall) && slotCall.name === 'pinocchio.workspace-manager')
check('slot-props-frozen', Boolean(slotCall) && Object.isFrozen(slotCall.props))
check(
  'slot-props-shape',
  Boolean(slotCall) && JSON.stringify(Object.keys(slotCall.props)) === JSON.stringify(WORKSPACE_MANAGER_SLOT_PROPS),
  slotCall && Object.keys(slotCall.props),
)
check(
  'slot-props-defaults',
  Boolean(slotCall) &&
    slotCall.props.selectedId === null &&
    Array.isArray(slotCall.props.selectedIds) &&
    slotCall.props.selectedIds.length === 0 &&
    slotCall.props.viewMode === 'card' &&
    slotCall.props.sort === 'updatedAt' &&
    slotCall.props.sortDir === 'desc' &&
    slotCall.props.filter === 'all' &&
    slotCall.props.query === '' &&
    slotCall.props.includeArchived === false,
  slotCall && {
    selectedId: slotCall.props.selectedId,
    selectedIds: slotCall.props.selectedIds,
    viewMode: slotCall.props.viewMode,
    sort: slotCall.props.sort,
    sortDir: slotCall.props.sortDir,
    filter: slotCall.props.filter,
    query: slotCall.props.query,
    includeArchived: slotCall.props.includeArchived,
  },
)
check(
  'slot-workspaces-frozen',
  Boolean(slotCall) &&
    slotCall.props.workspaces.length === 1 &&
    Object.isFrozen(slotCall.props.workspaces[0]) &&
    slotCall.props.workspaces[0].runningCount === 1,
  slotCall && slotCall.props.workspaces,
)
check(
  'projected-workspace-has-no-archived-flag',
  Boolean(slotCall) && slotCall.props.workspaces[0].archived === undefined,
  slotCall && slotCall.props.workspaces[0],
)
check(
  'project-workspaces-keeps-existing-fields',
  Array.isArray(projectWorkspaces([{ id: 'w1', path: 'D:\\a' }], [])) &&
    Object.keys(projectWorkspaces([{ id: 'w1', path: 'D:\\a' }], [])[0])
      .sort()
      .join(',') === 'heat,id,lastActivityAt,path,pendingCount,pinned,runningCount,sessionCount,title',
)

// Escape must close (not clear) when nothing was selected in this mount: the
// M9.1 S35 behaviour, and the selection restored from storage does not count.
check('escape-closes-when-untouched', manager.consumeEscape() === false)

{
  const refusal = slotCall.props.onAction('rename', slotCall.props.workspaces[0])
  check(
    'action-refuses-unknown',
    Boolean(refusal) && refusal.ok === false && refusal.reason === 'unsupported-action',
    refusal,
  )
  const opened = slotCall.props.onOpen(slotCall.props.workspaces[0])
  check('action-open-uses-existing-path', opened === true && openedPaths[0] === 'D:\\a' && closeCalls.length === 1, {
    opened,
    openedPaths,
    closeCalls,
  })
}

// Selection API feeds the supervisor and Esc clears it before closing.
slotCall.props.onSelect('w1')
let rerender = render(shellReact, manager.WorkspaceManager, { snapshot, renderSlot })
let slotNow = slotCall.props
check(
  'on-select-sets-single',
  slotNow.selectedId === 'w1' && JSON.stringify(slotNow.selectedIds) === JSON.stringify(['w1']),
  {
    selectedId: slotNow.selectedId,
    selectedIds: slotNow.selectedIds,
  },
)
slotCall.props.onSelectionChange(['w1', 'w2'], 'w2')
render(shellReact, manager.WorkspaceManager, { snapshot, renderSlot })
slotNow = slotCall.props
check(
  'on-selection-change-multi',
  JSON.stringify(slotNow.selectedIds) === JSON.stringify(['w1', 'w2']) && slotNow.selectedId === 'w2',
  { selectedId: slotNow.selectedId, selectedIds: slotNow.selectedIds },
)
check('escape-clears-touched-selection', manager.consumeEscape() === true)
render(shellReact, manager.WorkspaceManager, { snapshot, renderSlot })
slotNow = slotCall.props
check('escape-cleared-state', slotNow.selectedIds.length === 0 && slotNow.selectedId === null, {
  selectedId: slotNow.selectedId,
  selectedIds: slotNow.selectedIds,
})
check('escape-then-closes', manager.consumeEscape() === false)

// Mode/sort/archive changes persist and are reflected in the slot props.
slotCall.props.onViewChange({ viewMode: 'list' })
render(shellReact, manager.WorkspaceManager, { snapshot, renderSlot })
check('view-mode-changes', slotCall.props.viewMode === 'list', slotCall.props.viewMode)
slotCall.props.onViewChange({ sort: 'totalTokens' })
render(shellReact, manager.WorkspaceManager, { snapshot, renderSlot })
check(
  'sort-change-picks-column-direction',
  slotCall.props.sort === 'totalTokens' && slotCall.props.sortDir === 'desc',
  {
    sort: slotCall.props.sort,
    sortDir: slotCall.props.sortDir,
  },
)
slotCall.props.onViewChange({ sortDir: 'asc' })
render(shellReact, manager.WorkspaceManager, { snapshot, renderSlot })
check('sort-direction-toggles', slotCall.props.sortDir === 'asc', slotCall.props.sortDir)
slotCall.props.onViewChange({ sort: 'name' })
render(shellReact, manager.WorkspaceManager, { snapshot, renderSlot })
check('name-sort-ascending', slotCall.props.sort === 'name' && slotCall.props.sortDir === 'asc', {
  sort: slotCall.props.sort,
  sortDir: slotCall.props.sortDir,
})
slotCall.props.onViewChange({ filter: 'running', query: 'abc' })
render(shellReact, manager.WorkspaceManager, { snapshot, renderSlot })
check('filter-and-query', slotCall.props.filter === 'running' && slotCall.props.query === 'abc', {
  filter: slotCall.props.filter,
  query: slotCall.props.query,
})
check('archive-default-off', slotCall.props.includeArchived === false)
slotCall.props.onToggleArchived()
render(shellReact, manager.WorkspaceManager, { snapshot, renderSlot })
check('archive-toggle', slotCall.props.includeArchived === true, slotCall.props.includeArchived)
slotCall.props.onViewChange({ includeArchived: false })
render(shellReact, manager.WorkspaceManager, { snapshot, renderSlot })
check('archive-explicit', slotCall.props.includeArchived === false)

// Bulk delete goes through the workspace actions (one batch, one confirm).
check(
  'delete-many-action',
  slotCall.props.onDeleteSelected(['w1']) === true && JSON.stringify(deletedBatches) === JSON.stringify([['w1']]),
  deletedBatches,
)
check(
  'action-delete-many',
  Boolean(slotCall.props.onAction('deleteMany', { ids: ['w1'] }).ok) &&
    JSON.stringify(deletedBatches) === JSON.stringify([['w1'], ['w1']]),
  deletedBatches,
)

// Persisted state: the shell writes the M9.3 state record, never panelState.
const stateWrites = storageWrites.filter((entry) => entry.key === 'fm.workspace-manager.state.v1')
const lastState = stateWrites.length > 0 ? JSON.parse(stateWrites[stateWrites.length - 1].value) : null
check(
  'state-persisted',
  Boolean(lastState) &&
    lastState.viewMode === 'list' &&
    lastState.sort === 'name' &&
    lastState.filter === 'running' &&
    lastState.query === 'abc' &&
    lastState.includeArchived === false,
  lastState,
)
check('state-has-selection-array', Boolean(lastState) && Array.isArray(lastState.selectedIds), lastState)

// Shell buttons: reset widths and close still use the M9.1 contract.
if (resetButton && typeof resetButton.props.onClick === 'function') resetButton.props.onClick()
check(
  'reset-persists-defaults',
  storageWrites.some((entry) => entry.key === 'fm.workspace-manager.widths.v1' && entry.value === '[0.25,0.5,0.25]'),
  storageWrites,
)
if (closeButton && typeof closeButton.props.onClick === 'function') closeButton.props.onClick()
check('close-button-calls-close', closeCalls.length === 2, closeCalls)

// Selection delete has exactly one owner: the workspace action service. The
// shell never falls back to a Host RPC, so a missing service refuses the action
// instead of deleting only part of the selection. An external slot may still
// pass only its selected keys (no precomputed plan); the shell resolves the plan
// and forwards it to the service.
{
  const refusedBefore = JSON.stringify(deletedBatches)
  const rpcCalls = []
  const noServiceReact = createFakeReact()
  const noService = createWorkspaceManager({
    h,
    React: noServiceReact.api,
    closeWorkspaceManager: () => {},
    focusOrOpenPath: () => {},
    rpc: (name, payload) => {
      rpcCalls.push({ name, payload })
      return Promise.resolve(null)
    },
    storage: { getItem: () => null, setItem: () => {} },
    workspaceActions: null,
  })
  render(noServiceReact, noService.WorkspaceManager, { snapshot, renderSlot })
  check('delete-selection-no-service-refuses', slotCall.props.onDeleteSelection(['w1', 'session:s1']) === false)
  check('delete-selection-no-service-sends-no-request', rpcCalls.length === 0, rpcCalls)
  check('delete-selection-no-service-deletes-nothing', JSON.stringify(deletedBatches) === refusedBefore, deletedBatches)

  // A partially wired action object (no `removeSelection`) is not a delete owner
  // for the selection path: the old workspace/RPC fallback must stay deleted.
  const partialReact = createFakeReact()
  const partial = createWorkspaceManager({
    h,
    React: partialReact.api,
    closeWorkspaceManager: () => {},
    focusOrOpenPath: () => {},
    rpc: null,
    storage: { getItem: () => null, setItem: () => {} },
    workspaceActions: { removeWorkspaces: (list) => deletedBatches.push(list.map((item) => item.id)) },
  })
  render(partialReact, partial.WorkspaceManager, { snapshot, renderSlot })
  check(
    'delete-selection-partial-service-refuses',
    slotCall.props.onDeleteSelection(['w1']) === false && JSON.stringify(deletedBatches) === refusedBefore,
    deletedBatches,
  )

  const serviceReact = createFakeReact()
  const forwarded = []
  const service = createWorkspaceManager({
    h,
    React: serviceReact.api,
    closeWorkspaceManager: () => {},
    focusOrOpenPath: () => {},
    rpc: null,
    storage: { getItem: () => null, setItem: () => {} },
    workspaceActions: {
      removeSelection: (plan) => {
        forwarded.push(plan)
        return true
      },
    },
  })
  render(serviceReact, service.WorkspaceManager, { snapshot, renderSlot })
  check(
    'delete-selection-service-forwards-plan',
    slotCall.props.onDeleteSelection(['w1', 'session:s1']) === true &&
      forwarded.length === 1 &&
      JSON.stringify(forwarded[0].workspaces.map((item) => item.id)) === JSON.stringify(['w1']) &&
      JSON.stringify(forwarded[0].sessions) === JSON.stringify([{ sessionId: 's1', title: 's1', workspaceId: null }]),
    forwarded[0],
  )
  check(
    'delete-selection-external-slot-keys-only',
    slotCall.props.onDeleteSelection({ selectedKeys: ['session:s1'] }) === true &&
      forwarded.length === 2 &&
      forwarded[1].workspaces.length === 0 &&
      JSON.stringify(forwarded[1].sessions.map((item) => item.sessionId)) === JSON.stringify(['s1']),
    forwarded[1],
  )
  check(
    'delete-selection-empty-is-noop',
    slotCall.props.onDeleteSelection([]) === false && forwarded.length === 2,
    forwarded.length,
  )
}

// Glass card-view splitter-resize flicker regression guards:
// - The full-canvas glass backdrop lives on `.fm-wm[data-fm-wm-theme="glass"]::before`;
//   individual `.fm-wm-card` elements must not stack N per-card `backdrop-filter`
//   render passes inside the resizing `.fm-wm-content` rounded scroller.
// - Hidden (`opacity:0`) `.fm-wm-card-ai-badge` elements must not allocate
//   `backdrop-filter` passes either; only the hovered/focused state enables it.
// - `.fm-wm-col-center` must not keep dead `container-type:inline-size` containment.
// - Card-view `.fm-wm-spacer` must not inherit List view's `minWidth` (which would
//   toggle a spurious horizontal scrollbar while dragging the splitter).
{
  const wmGlassBefore = DESKTOP_CSS.match(/\.fm-wm\[data-fm-wm-theme="glass"\]::before\{[^}]*\}/)
  check(
    'glass-wm-before-keeps-backdrop-filter',
    Boolean(wmGlassBefore) && wmGlassBefore[0].includes('backdrop-filter:blur('),
    wmGlassBefore && wmGlassBefore[0],
  )
  const glassCardRule = DESKTOP_CSS.match(/\.fm-wm\[data-fm-wm-theme="glass"\] \.fm-wm-card\{[^}]*\}/)
  check(
    'glass-card-no-per-card-backdrop-filter',
    Boolean(glassCardRule) && !glassCardRule[0].includes('backdrop-filter'),
    glassCardRule && glassCardRule[0],
  )
  const badgeBaseRule = DESKTOP_CSS.match(/\.fm-wm-card-ai-badge\{[^}]*\}/)
  const badgeHoverRule = DESKTOP_CSS.match(
    /\.fm-wm-card:hover \.fm-wm-card-ai-badge,\.fm-wm-card-ai-badge:focus-visible\{[^}]*\}/,
  )
  check(
    'card-badge-backdrop-filter-only-when-visible',
    Boolean(badgeBaseRule) &&
      !badgeBaseRule[0].includes('backdrop-filter') &&
      Boolean(badgeHoverRule) &&
      badgeHoverRule[0].includes('backdrop-filter:blur('),
    { base: badgeBaseRule && badgeBaseRule[0], hover: badgeHoverRule && badgeHoverRule[0] },
  )
  const centerColRule = DESKTOP_CSS.match(/\.fm-wm-col-center\{[^}]*\}/)
  check(
    'center-col-no-unused-container-type',
    Boolean(centerColRule) && !centerColRule[0].includes('container-type'),
    centerColRule && centerColRule[0],
  )
  const cardSpacer = viewNodes.find((node) => node.props['data-fm-wm-spacer'] === '1')
  check(
    'card-spacer-omits-list-min-width',
    Boolean(cardSpacer) && cardSpacer.props.style && cardSpacer.props.style.minWidth === undefined,
    cardSpacer && cardSpacer.props.style,
  )
  const listViewReact = createFakeReact()
  const listTree = render(
    listViewReact,
    supervisorElement.type,
    Object.assign({}, supervisorElement.props, { viewMode: 'list' }),
  )
  const listSpacer = walk(listTree, []).find((node) => node.props['data-fm-wm-spacer'] === '1')
  check(
    'list-spacer-keeps-min-width',
    Boolean(listSpacer) &&
      listSpacer.props.style &&
      typeof listSpacer.props.style.minWidth === 'string' &&
      listSpacer.props.style.minWidth.endsWith('px'),
    listSpacer && listSpacer.props.style,
  )
}

// Regression check: main `files` slot in src/app.js must declare all child slots
// consumed by WorkspaceManager, and an undeclared/throwing left slot must fall back
// to `builtinLeft` instead of crashing the panel into a blank screen.
{
  const appSource = fs.readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'app.js'),
    'utf8',
  )
  const mainSlotMatch = appSource.match(
    /ctx\.slots\.register\(\s*\{\s*name:\s*'main',\s*key:\s*'files',\s*children:\s*\{([\s\S]*?)\}\s*,\s*\}\s*,\s*desktop\.Desktop/m,
  )
  const childrenBlock = mainSlotMatch ? mainSlotMatch[1] : ''
  check(
    'app-main-slot-declares-center-manager-slot',
    childrenBlock.includes(`'${WORKSPACE_MANAGER_SLOT}':`),
    childrenBlock,
  )
  check(
    'app-main-slot-declares-left-supervisor-slot',
    childrenBlock.includes(`'${WORKSPACE_SUPERVISOR_SLOT}':`),
    childrenBlock,
  )

  const throwSlotReact = createFakeReact()
  const throwSlotManager = createWorkspaceManager({
    h,
    React: throwSlotReact.api,
    closeWorkspaceManager: () => {},
    focusOrOpenPath: () => {},
    rpc: null,
    storage: { getItem: () => null, setItem: () => {} },
    workspaceActions: null,
  })
  let thrown = null
  let fallbackTree = null
  try {
    fallbackTree = render(throwSlotReact, throwSlotManager.WorkspaceManager, {
      snapshot,
      renderSlot: (name, _slotProps, options) => {
        if (name === WORKSPACE_SUPERVISOR_SLOT) throw new Error('Unknown child slot: ' + name)
        return options.fallback
      },
    })
  } catch (error) {
    thrown = error
  }
  const fallbackNodes = fallbackTree ? walk(fallbackTree, []) : []
  check('left-slot-throw-falls-back-without-crash', thrown === null && Boolean(fallbackTree), thrown && thrown.message)
  check(
    'left-slot-throw-renders-builtin-left',
    fallbackNodes.some((node) => node.props && node.props.className === 'fm-wm-sup-wrap') &&
      fallbackNodes.some((node) => node.props && node.props['data-fm-wm-left'] === '1'),
  )
}

if (failures.length > 0) {
  console.error('workspace manager shell smoke: ' + failures.length + ' failed')
  for (const failure of failures) console.error('  FAIL ' + failure)
  process.exit(1)
}
console.log('workspace manager shell smoke: ' + passed + ' checks passed')
