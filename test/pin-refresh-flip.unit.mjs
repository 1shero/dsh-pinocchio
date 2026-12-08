// Unit tests for Phase 2 enhancements:
//   1. Host + Client pinned-session sorting & cache invalidation
//   2. Clickable linear SVG pushpin across List / Preview / Tabs
//   3. Immediate silent refresh + selection/scroll preservation (files, sessions, workspaces)
//   4. Shared FLIP motion engine guardrails & 1D/2D delta arithmetic
//   5. Archived session fork remains allowed (matching native DSH)
import assert from 'node:assert/strict'
import { buildWorkspacePreview, buildWorkspaceSessions } from '../lib/workspace-metrics.js'
import { createWorkspaceMetricsService } from '../lib/workspace-metrics-service.js'
import { computeFlipDeltas, shouldSkipFlip } from '../src/ui/flip-motion.js'
import { PIN_TOOLTIP, renderPinButton } from '../src/ui/pin-icon.js'
import { flattenListItems, groupSessionRows, sessionPinRank } from '../src/supervisor/workspace-manager-model.js'
import { isPreviewSessionPinned, partitionPreviewSessions } from '../src/supervisor/workspace-preview-model.js'
import { createWorkspaceDatasetSource } from '../src/supervisor/workspace-manager-data.js'
import { createWorkspacePreview } from '../src/supervisor/workspace-preview.js'
import { createSessionTabs } from '../src/ai/session-tabs.js'
import { createSessionMenu } from '../src/ai/session-menu.js'
import { createMutations } from '../src/files/mutations.js'
import { createEntryItem } from '../src/files/entry-item.js'
import { createWorkspaceActions } from '../src/desktop/workspace-actions.js'
import { createContextMenuRegistry } from '../src/ui/context-menu.js'
import { registerWorkspaceContextMenus } from '../src/supervisor/context-menus.js'

function h(type, props, ...children) {
  const flat = children.length === 1 ? children[0] : children
  return { type, props: Object.assign({}, props || {}, { children: flat }) }
}

function createFakeReact() {
  const states = []
  const refs = []
  let sIdx = 0
  let rIdx = 0
  return {
    reset() {
      sIdx = 0
      rIdx = 0
    },
    createElement: h,
    useState(init) {
      const i = sIdx++
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init
      const set = (value) => {
        states[i] = typeof value === 'function' ? value(states[i]) : value
      }
      return [states[i], set]
    },
    useRef(init) {
      const i = rIdx++
      if (!(i in refs)) refs[i] = { current: init }
      return refs[i]
    },
    useMemo(fn) {
      return fn()
    },
    useCallback(fn) {
      return fn
    },
    useEffect() {},
    useLayoutEffect() {},
  }
}

let passed = 0
async function test(name, fn) {
  await fn()
  passed += 1
}

function findElements(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, predicate, out)
    return out
  }
  if (predicate(node)) out.push(node)
  if (node.props && node.props.children) findElements(node.props.children, predicate, out)
  return out
}

function makeFakeEvent() {
  let prevented = false
  let stopped = false
  return {
    preventDefault() {
      prevented = true
    },
    stopPropagation() {
      stopped = true
    },
    get prevented() {
      return prevented
    },
    get stopped() {
      return stopped
    },
  }
}

await test('Host buildWorkspaceSessions sorts pinned ordinary sessions first in Host pin order', () => {
  const rows = [
    { sessionId: 's-new', title: 'Newest', updatedAt: 5000, cwd: 'D:\\repo' },
    { sessionId: 's-old-pin-2', title: 'Old Pin 2', updatedAt: 1000, cwd: 'D:\\repo' },
    { sessionId: 's-mid-pin-1', title: 'Mid Pin 1', updatedAt: 2000, cwd: 'D:\\repo' },
    {
      sessionId: 'sub-1',
      title: 'Subagent',
      updatedAt: 9000,
      cwd: 'D:\\repo',
      parentSessionId: 's-new',
      origin: 'subagent',
    },
  ]
  const out = buildWorkspaceSessions({
    sessions: rows,
    pinnedSessionIds: ['s-mid-pin-1', 's-old-pin-2', 'sub-1'],
  })
  const ordinary = out.filter((item) => item.origin !== 'subagent')
  assert.deepEqual(
    ordinary.map((item) => item.id),
    ['s-mid-pin-1', 's-old-pin-2', 's-new'],
  )
  assert.equal(ordinary[0].pinned, true)
  assert.equal(ordinary[0].pinnedOrder, 0)
  assert.equal(ordinary[1].pinned, true)
  assert.equal(ordinary[1].pinnedOrder, 1)
  assert.equal(ordinary[2].pinned, false)
  assert.equal(ordinary[2].pinnedOrder, null)
  const sub = out.find((item) => item.id === 'sub-1')
  assert.equal(sub.pinned, false)
  assert.equal(sub.pinnedOrder, null)
})

await test('Host buildWorkspacePreview sorts pinned sessions first and emits pinned metadata', () => {
  const preview = buildWorkspacePreview({
    workspace: { id: 'ws1', path: 'D:\\repo', title: 'Repo' },
    sessions: [
      { sessionId: 's1', title: 'S1', updatedAt: 9000, cwd: 'D:\\repo' },
      { sessionId: 's2', title: 'S2', updatedAt: 3000, cwd: 'D:\\repo' },
    ],
    pinnedSessionIds: ['s2'],
  })
  assert.deepEqual(
    preview.sessions.map((item) => item.id),
    ['s2', 's1'],
  )
  assert.equal(preview.sessions[0].pinned, true)
  assert.equal(preview.sessions[0].pinnedOrder, 0)
  assert.equal(preview.sessions[1].pinned, false)
})

await test('Host workspaceMetricsService forwards pinnedSessionIds and invalidateSessions clears revision cache', async () => {
  let pinned = ['s2']
  let titleMap = { s1: 'First', s2: 'Second' }
  const service = createWorkspaceMetricsService({
    workspaceViews: () => [{ id: 'ws1', path: 'D:\\repo', title: 'Repo', sessionIds: ['s1', 's2'] }],
    pinnedSessionIds: () => pinned,
    archivedSessionIds: () => [],
    sessionController: () => ({
      async list() {
        return {
          items: [
            { sessionId: 's1', updatedAt: 9000, cwd: 'D:\\repo', projections: { values: { title: titleMap.s1 } } },
            { sessionId: 's2', updatedAt: 2000, cwd: 'D:\\repo', projections: { values: { title: titleMap.s2 } } },
          ],
        }
      },
    }),
    fileIndex: {
      async get() {
        return { ready: true, fileCount: 0, files: [], lastMtime: 0 }
      },
      peek() {
        return { ready: true, fileCount: 0, files: [], lastMtime: 0 }
      },
      invalidate() {},
      invalidateAll() {},
      dispose() {},
    },
    fileProvider: {
      id: 'test',
      async getFiles() {
        return []
      },
    },
  })
  try {
    const sess1 = await service.sessions({ workspaceId: 'ws1' })
    assert.deepEqual(
      sess1.sessions.map((s) => s.id),
      ['s2', 's1'],
    )
    assert.equal(sess1.sessions[0].pinned, true)

    const pv1 = await service.preview({ workspaceId: 'ws1' })
    assert.equal(pv1.unchanged, false)
    assert.deepEqual(
      pv1.sessions.map((s) => s.id),
      ['s2', 's1'],
    )

    // After unpin + rename + invalidateSessions(), immediate preview reflects new order even with old sinceRevision.
    pinned = []
    titleMap = { s1: 'First Renamed', s2: 'Second' }
    service.invalidateSessions()
    const pv2 = await service.preview({ workspaceId: 'ws1', sinceRevision: pv1.revision })
    assert.equal(pv2.unchanged, false)
    assert.deepEqual(
      pv2.sessions.map((s) => s.id),
      ['s1', 's2'],
    )
    assert.equal(pv2.sessions[0].title, 'First Renamed')
    assert.equal(pv2.sessions[0].pinned, false)
  } finally {
    service.dispose()
  }
})

await test('Client groupSessionRows, flattenListItems & partitionPreviewSessions sort pinned first', () => {
  const sessions = [
    { id: 'a', title: 'A', updatedAt: 5000 },
    { id: 'b', title: 'B', updatedAt: 4000 },
    { id: 'c', title: 'C', updatedAt: 1000 },
    { id: 'sub', title: 'Sub', updatedAt: 9999, parentSessionId: 'c', origin: 'subagent' },
  ]
  const grouped = groupSessionRows(sessions, ['c', 'b'])
  const roots = grouped.filter((g) => g.depth === 0)
  assert.deepEqual(
    roots.map((g) => g.session.id),
    ['c', 'b', 'a'],
  )
  assert.equal(roots[0].pinned, true)
  assert.equal(roots[1].pinned, true)
  assert.equal(roots[2].pinned, false)
  // Subagent child follows its pinned parent `c` immediately and is never pinned.
  assert.equal(grouped[1].session.id, 'sub')
  assert.equal(grouped[1].pinned, false)

  // flattenListItems propagates pinnedIds and preserves cached rows even when status==='loading'
  const flat = flattenListItems(
    [{ id: 'ws1', title: 'Repo' }],
    new Set(['ws1']),
    { ws1: { status: 'loading', sessions } },
    { pinnedIds: ['c'] },
  )
  assert.equal(
    flat.some((item) => item.kind === 'session-loading'),
    false,
  )
  const sessionItems = flat.filter((item) => item.kind === 'session')
  assert.deepEqual(
    sessionItems.map((item) => item.session.id),
    ['c', 'a', 'b'],
  )
  assert.equal(sessionItems[0].pinned, true)
  assert.equal(sessionItems[1].pinned, false)

  // partitionPreviewSessions sorts pinned parents first by pinnedIds order
  const partitioned = partitionPreviewSessions(sessions, ['c', 'b'])
  assert.deepEqual(
    partitioned.parents.map((s) => s.id),
    ['c', 'b', 'a'],
  )
  assert.equal(isPreviewSessionPinned(sessions[2], ['c', 'b']), true)
  assert.equal(isPreviewSessionPinned(sessions[0], ['c', 'b']), false)
  assert.equal(sessionPinRank(sessions[3], ['sub']), null)
})

await test('renderPinButton renders linear SVG pushpin and stops propagation on click/pointer/drag', () => {
  let unpinned = 0
  const node = renderPinButton(h, {
    className: 'fm-wm-session-pin',
    attrs: { 'data-fm-wm-session-pin': 's1' },
    onUnpin: () => {
      unpinned += 1
    },
  })
  assert.equal(node.type, 'button')
  assert.equal(node.props.title, PIN_TOOLTIP)
  assert.equal(node.props['data-fm-wm-session-pin'], 's1')
  const svgs = findElements(node, (el) => el.type === 'svg')
  assert.equal(svgs.length, 1)

  const downEv = makeFakeEvent()
  node.props.onPointerDown(downEv)
  assert.equal(downEv.stopped, true)
  assert.equal(downEv.prevented, true)

  const clickEv = makeFakeEvent()
  node.props.onClick(clickEv)
  assert.equal(clickEv.stopped, true)
  assert.equal(clickEv.prevented, true)
  assert.equal(unpinned, 1)
})

await test('SessionTabs renders clickable pushpin left of label on pinned tabs and unpins without switching', () => {
  const unpinned = []
  const switched = []
  const state = {
    sessions: [
      { sessionId: 's1', title: 'Pinned Session', cwd: 'D:\\repo', updatedAt: 1000 },
      { sessionId: 's2', title: 'Normal Session', cwd: 'D:\\repo', updatedAt: 2000 },
    ],
    pinnedIds: ['s1'],
    archivedIds: [],
    showArchived: false,
  }
  const fakeReact = createFakeReact()
  const { SessionTabs } = createSessionTabs({
    h,
    React: fakeReact,
    getState: () => state,
    patch: () => {},
    samePath: (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase(),
    sessionMeta: {
      folderSessions: () => state.sessions,
      isPinned: (id) => state.pinnedIds.includes(id),
      isArchived: () => false,
      archivedIn: () => 0,
      sessionLabel: (s) => s.title,
    },
    convCache: { prefetch: () => Promise.resolve() },
    switchWindowSession: (winId, sid) => {
      switched.push([winId, sid])
      return Promise.resolve()
    },
    onUnpinSession: (sid) => unpinned.push(sid),
    sessionMenuItems: () => [],
    isDeletedWorkspacePath: () => false,
    isSubagentSession: () => false,
    runtime: {
      activeSessionOf: () => 's2',
      unitForSession: () => null,
      unitsOfWindow: () => [],
    },
  })

  const tree = SessionTabs({ win: { id: 'w1', path: 'D:\\repo' } })
  const tabs = findElements(tree, (el) => el.props && el.props['data-fm-tab-session'])
  assert.equal(tabs.length, 2)
  assert.equal(tabs[0].props['data-fm-flip-key'], 's1')
  assert.equal(tabs[0].props['data-fm-tab-pinned'], '1')
  assert.equal(tabs[1].props['data-fm-tab-pinned'], '0')

  const pinBtns = findElements(tabs[0], (el) => el.props && el.props['data-fm-tab-pin'] === 's1')
  assert.equal(pinBtns.length, 1)
  assert.equal(findElements(tabs[1], (el) => el.props && el.props['data-fm-tab-pin']).length, 0)

  // Verify pushpin precedes label in tab children order.
  const tabChildren = (
    Array.isArray(tabs[0].props.children) ? tabs[0].props.children : [tabs[0].props.children]
  ).filter(Boolean)
  assert.equal(tabChildren[0].props['data-fm-tab-pin'], 's1')
  assert.equal(tabChildren[tabChildren.length - 1].props.className, 'fm-tab-label')

  const clickEv = makeFakeEvent()
  pinBtns[0].props.onClick(clickEv)
  assert.equal(clickEv.stopped, true)
  assert.deepEqual(unpinned, ['s1'])
  assert.deepEqual(switched, [])
})

await test('WorkspacePreview sorts pinned session cards first and renders clickable pushpin left of title', () => {
  const fakeReact = createFakeReact()
  const unpinned = []
  const preview = createWorkspacePreview({
    h,
    React: fakeReact,
    storage: null,
    now: () => 10000,
    onOpenSession: () => {},
    onOpenFile: () => {},
  })
  const tree = preview.WorkspacePreview({
    workspace: { id: 'ws1', path: 'D:\\repo', title: 'Repo' },
    includeArchived: false,
    refreshToken: 1,
    onUnpinSession: (sid) => unpinned.push(sid),
    snapshot: {
      pinnedIds: ['s2'],
      settings: {},
      wmFixture: {
        pinnedSessionIds: ['s2'],
        preview: {
          ws1: {
            filesReady: true,
            files: [],
            revision: 1,
            sessions: [
              { id: 's1', title: 'Newest Unpinned', updatedAt: 9000 },
              { id: 's2', title: 'Older Pinned', updatedAt: 2000, pinned: true },
            ],
          },
        },
      },
    },
  })

  const cards = findElements(tree, (el) => el.props && el.props['data-fm-wm-pv-session-card'] === '1')
  assert.equal(cards.length, 2)
  assert.deepEqual(
    cards.map((c) => c.props['data-fm-wm-pv-session-id']),
    ['s2', 's1'],
  )
  assert.equal(cards[0].props['data-fm-flip-key'], 's2')
  assert.equal(cards[0].props['data-fm-wm-pv-session-pinned'], '1')
  assert.equal(cards[1].props['data-fm-wm-pv-session-pinned'], '0')

  const head = findElements(cards[0], (el) => el.props && el.props.className === 'fm-wm-pv-session-head')[0]
  assert.ok(head)
  const headChildren = (Array.isArray(head.props.children) ? head.props.children : [head.props.children]).filter(
    Boolean,
  )
  assert.equal(headChildren[0].props['data-fm-wm-pv-session-pin'], 's2')
  assert.equal(headChildren[1].props.className, 'fm-wm-pv-session-title')

  const clickEv = makeFakeEvent()
  headChildren[0].props.onClick(clickEv)
  assert.equal(clickEv.stopped, true)
  assert.deepEqual(unpinned, ['s2'])
})

await test('WorkspaceDatasetSource silent forced refresh preserves ready status without loading flicker', async () => {
  let callCount = 0
  const observedStatuses = []
  const source = createWorkspaceDatasetSource({
    rpc: async (action) => {
      if (action === 'workspaceSessions') {
        callCount += 1
        return {
          revision: callCount,
          sessions:
            callCount === 1
              ? [{ id: 's1', title: 'Old', updatedAt: 1000 }]
              : [
                  { id: 's2', title: 'Pinned', updatedAt: 500, pinned: true },
                  { id: 's1', title: 'Old', updatedAt: 1000 },
                ],
        }
      }
      return { revision: 1, workspaces: [], cards: [] }
    },
    available: true,
    includeArchived: false,
  })
  const unsub = source.subscribe((snap) => {
    const entry = snap.sessions && snap.sessions.ws1
    if (entry) observedStatuses.push(entry.status)
  })
  try {
    await source.loadSessions('ws1')
    assert.deepEqual(observedStatuses, ['loading', 'ready'])
    observedStatuses.length = 0

    // Forced refresh on already-ready workspace must stay ready (no loading flash!).
    const refreshed = await source.loadSessions('ws1', { force: true })
    assert.deepEqual(observedStatuses, ['ready'])
    assert.equal(refreshed.sessions.length, 2)
    assert.equal(refreshed.sessions[0].id, 's2')
  } finally {
    unsub()
    source.dispose()
  }
})

await test('File mutations commitRename remaps selection and trashSelection prunes only trashed items', async () => {
  const refreshed = []
  let state = {
    renaming: { path: 'D:\\dir\\old.txt', value: 'new.txt' },
    selection: ['D:\\dir\\old.txt', 'D:\\dir\\keep.txt'],
    anchor: 'D:\\dir\\old.txt',
    windows: [],
  }
  const mutations = createMutations({
    getState: () => state,
    patch: (next) => {
      state = Object.assign({}, state, next)
    },
    rpc: async (action, payload) => {
      if (action === 'rename') return { destination: 'D:\\dir\\' + payload.name }
      if (action === 'trash') {
        return { done: ['D:\\dir\\new.txt'], failed: [{ path: 'D:\\dir\\locked.txt', error: 'busy' }] }
      }
      return {}
    },
    t: (k) => k,
    setTip: () => {},
    describeError: String,
    baseName: (p) =>
      String(p || '')
        .split('\\')
        .pop() || '',
    dirName: (p) => {
      const idx = String(p || '').lastIndexOf('\\')
      return idx > 0 ? String(p).slice(0, idx) : ''
    },
    samePath: (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase(),
    refreshPath: (dir) => refreshed.push(dir),
    reportFailures: () => {},
    loadTrash: () => {},
  })

  await mutations.commitRename()
  assert.deepEqual(state.selection, ['D:\\dir\\new.txt', 'D:\\dir\\keep.txt'])
  assert.equal(state.anchor, 'D:\\dir\\new.txt')
  assert.deepEqual(refreshed, ['D:\\dir'])

  // Partial trash failure: keep failed item selected, drop trashed item.
  state.selection = ['D:\\dir\\new.txt', 'D:\\dir\\locked.txt']
  state.anchor = 'D:\\dir\\new.txt'
  await mutations.trashSelection()
  assert.deepEqual(state.selection, ['D:\\dir\\locked.txt'])
  assert.equal(state.anchor, 'D:\\dir\\locked.txt')
})

await test('SessionMenu mutations trigger immediate refresh, stay in manager on fork, and allow archived fork', async () => {
  let mutatedCount = 0
  let loadedSessions = 0
  let loadedWorkspaces = 0
  const switched = []
  let state = {
    managerOpen: true,
    pinnedIds: [],
    archivedIds: ['s-arch'],
    sessions: [{ sessionId: 's-arch', title: 'Archived', cwd: 'D:\\repo' }],
    windows: [{ id: 'w1', kind: 'folder', path: 'D:\\repo' }],
    dialog: null,
  }
  const sessionMeta = {
    isPinned: (id) => state.pinnedIds.includes(id),
    isArchived: (id) => state.archivedIds.includes(id),
  }
  const sessionMenu = createSessionMenu({
    getState: () => state,
    patch: (next) => {
      state = Object.assign({}, state, next)
    },
    rpc: async (action, payload) => {
      if (action === 'sessionPin') return { pinnedSessionIds: [payload.sessionId] }
      if (action === 'sessionFork') return { sessionId: 's-fork-1' }
      return {}
    },
    samePath: (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase(),
    sessionMeta,
    sessionActions: {
      switchWindowSession: async (winId, sid) => switched.push([winId, sid]),
    },
    loadSessions: async () => {
      loadedSessions += 1
      return state.sessions
    },
    loadWorkspaces: async () => {
      loadedWorkspaces += 1
      return []
    },
    onMutated: () => {
      mutatedCount += 1
    },
    resetWindowAi: () => {},
    setTip: () => {},
    describeError: String,
  })

  await sessionMenu.togglePin('s-arch')
  assert.deepEqual(state.pinnedIds, ['s-arch'])
  assert.equal(mutatedCount, 1)
  assert.equal(loadedSessions, 1)

  // Forking while in Workspace Manager refreshes without hijacking window session.
  await sessionMenu.forkSessionItem({ sessionId: 's-arch', cwd: 'D:\\repo' }, { stayInManager: true })
  assert.equal(mutatedCount, 2)
  assert.equal(loadedSessions, 2)
  assert.equal(loadedWorkspaces, 1)
  assert.deepEqual(switched, [])

  // Archived session STILL exposes "分叉" in the unified context menu (native DSH parity).
  const registry = createContextMenuRegistry({ getState: () => state, patch: () => {} })
  registerWorkspaceContextMenus(registry, {
    patch: () => {},
    setTip: () => {},
    sessionMenu,
    sessionMeta,
  })
  const items = registry.resolve({
    target: { kind: 'session', session: { id: 's-arch', archived: true } },
    surface: { kind: 'wm-center' },
    selection: { mode: 'single', count: 1, items: [{ id: 's-arch', archived: true }] },
    capabilities: {},
    state,
  })
  assert.ok(items.some((item) => item.id === 'session.fork'))
  assert.ok(items.some((item) => item.id === 'session.archive-toggle' && item.label === '取消归档'))
})

await test('WorkspaceActions rename and restore bump wmRefreshTick immediately', async () => {
  let state = { wmRefreshTick: 0, dialog: null, windows: [] }
  const actions = createWorkspaceActions({
    getState: () => state,
    patch: (next) => {
      state = Object.assign({}, state, next)
    },
    rpc: async () => ({}),
    baseName: (p) =>
      String(p || '')
        .split('\\')
        .pop() || '',
    samePath: (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase(),
    loadWorkspaces: async () => [],
    setTip: () => {},
    describeError: String,
    resetWindowAi: () => {},
    focusOrOpenPath: () => {},
  })

  actions.promptRenameWorkspace({ id: 'ws1', path: 'D:\\repo', title: 'Old' })
  assert.ok(state.dialog && typeof state.dialog.onConfirm === 'function')
  await state.dialog.onConfirm('New Title')
  assert.equal(state.wmRefreshTick, 1)

  await actions.restoreWorkspace({ id: 'ws2', path: 'D:\\repo2', title: 'Repo 2' })
  assert.equal(state.wmRefreshTick, 2)
})

await test('FLIP motion engine computes 1D/2D deltas, detects entered keys, caps items and enforces guardrails', () => {
  // Guardrails
  assert.equal(shouldSkipFlip({ prevContextKey: 'a', nextContextKey: 'b', prevCount: 3 }), true)
  assert.equal(shouldSkipFlip({ prevContextKey: 'a', nextContextKey: 'a', prevCount: 0 }), true)
  assert.equal(shouldSkipFlip({ prevContextKey: 'a', nextContextKey: 'a', prevCount: 3, disabled: true }), true)
  assert.equal(shouldSkipFlip({ prevContextKey: 'a', nextContextKey: 'a', prevCount: 3, reducedMotion: true }), true)
  assert.equal(shouldSkipFlip({ prevContextKey: 'a', nextContextKey: 'a', prevCount: 3, scrollChanged: true }), true)
  assert.equal(shouldSkipFlip({ prevContextKey: 'a', nextContextKey: 'a', prevCount: 3, recentScroll: true }), true)
  assert.equal(shouldSkipFlip({ prevContextKey: 'a', nextContextKey: 'a', prevCount: 3 }), false)

  // Vertical FLIP (List session reorder)
  const prevY = new Map([
    ['s1', { left: 0, top: 0, width: 200, height: 26, visible: true }],
    ['s2', { left: 0, top: 26, width: 200, height: 26, visible: true }],
  ])
  const nextY = new Map([
    ['s2', { left: 10, top: 0, width: 200, height: 26, visible: true }],
    ['s1', { left: 0, top: 26, width: 200, height: 26, visible: true }],
    ['s3', { left: 0, top: 52, width: 200, height: 26, visible: true }],
  ])
  const vertical = computeFlipDeltas(prevY, nextY, { axis: 'y' })
  assert.deepEqual(vertical.moves, [
    { key: 's2', dx: 0, dy: 26 },
    { key: 's1', dx: 0, dy: -26 },
  ])
  assert.deepEqual(vertical.entered, ['s3'])

  // Horizontal FLIP (Preview cards / Session tabs)
  const horiz = computeFlipDeltas(
    { a: { left: 0, top: 10, visible: true }, b: { left: 180, top: 10, visible: true } },
    { b: { left: 0, top: 20, visible: true }, a: { left: 180, top: 10, visible: true } },
    { axis: 'x' },
  )
  assert.deepEqual(horiz.moves, [
    { key: 'b', dx: 180, dy: 0 },
    { key: 'a', dx: -180, dy: 0 },
  ])

  // 2D File Grid FLIP (item wraps from row 2 col 1 up to row 1 col 4 after deletion)
  const grid = computeFlipDeltas(
    {
      'D:\\a': { left: 0, top: 0, visible: true },
      'D:\\b': { left: 0, top: 114, visible: true },
      'D:\\offscreen': { left: 0, top: 9000, visible: false },
    },
    {
      'D:\\b': { left: 270, top: 0, visible: true },
      'D:\\offscreen': { left: 90, top: 9000, visible: false },
    },
    { axis: 'both', maxItems: 1 },
  )
  assert.deepEqual(grid.moves, [{ key: 'D:\\b', dx: -270, dy: 114 }])
})

await test('EntryItem attaches data-fm-flip-key in both Grid and List views', () => {
  const { EntryItem } = createEntryItem({
    h,
    getState: () => ({ selection: [], workspaces: [] }),
    patch: () => {},
    icons: { attachIcon: () => {} },
    glyphFor: () => '📄',
    selection: { ensureSelected: () => {} },
    drag: { blocked: () => false, clearTarget: () => {}, setTarget: () => {}, isEmpty: () => true, start: () => {} },
    mutations: { commitRename: () => {}, cancelRename: () => {} },
  })
  const entry = { path: 'D:\\dir\\a.txt', name: 'a.txt', dir: false }
  const gridNode = EntryItem({
    entry,
    list: false,
    selected: false,
    onSelect: () => {},
    onOpen: () => {},
    onMenu: () => {},
  })
  const listNode = EntryItem({
    entry,
    list: true,
    selected: false,
    onSelect: () => {},
    onOpen: () => {},
    onMenu: () => {},
  })
  assert.equal(gridNode.props['data-fm-flip-key'], 'D:\\dir\\a.txt')
  assert.equal(listNode.props['data-fm-flip-key'], 'D:\\dir\\a.txt')
})

console.log('[pin-refresh-flip.unit] PASS ' + passed + ' cases')
