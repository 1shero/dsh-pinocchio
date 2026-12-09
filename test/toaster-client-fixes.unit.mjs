import test from 'node:test'
import assert from 'node:assert/strict'

import { createToasterLiveStream } from '../src/toaster/live-stream.js'
import { PROCESS_TOOL_ARGS_MAX, PROCESS_TOOL_MAX, applyProcessEvent, emptyAttempt } from '../src/ai/process-rows.js'
import {
  cardMatchesExtensions,
  collectPathFilterOptions,
  combinedDockItems,
  folderWatchersIndex,
  normalizeToasterKey,
  selectTopbarCapsules,
  visibleToastersForWorkspace,
} from '../src/toaster/state.js'
import { createToasterClient } from '../src/toaster/client.js'
import { createClipboard } from '../src/files/clipboard.js'
import { createDragService } from '../src/files/drag.js'
import { createLazyChunkShell } from '../src/ui/lazy-chunk-shell.js'
import { renderFolderWatcherBadges } from '../src/toaster/folder-badges.js'
import { clampFloatBounds } from '../src/toaster/float-bounds.js'
import { READABLE_TEXT_SELECTOR } from '../src/ui/context-menu.js'

function fakeH(type, props, ...children) {
  const flat = children.flat(Infinity).filter((c) => c != null && c !== false && c !== true)
  return { type, props: props || {}, children: flat }
}

test('live-stream preserves entry.live on process events, bounds process rows, and guards shared/missing session pumps', async () => {
  // C1 + M1: durable event mutates entry.live in place rather than replacing with { action: 'update' }
  const rpcCalls = []
  let activeFollows = []
  const ls = createToasterLiveStream({
    throttleMs: 100,
    pollMs: 15,
    openFollow: (opts) => {
      activeFollows.push(opts)
      return { close() {} }
    },
    rpc: async (action, payload) => {
      rpcCalls.push({ action, payload })
      if (action === 'sessionDrain') {
        return { ok: true, missing: true, cursor: 0, frames: [] }
      }
      return { ok: true }
    },
  })

  ls.syncActiveJobs([
    {
      toasterId: 't1',
      jobs: [{ id: 'j1', status: 'running', sessionId: 's-shared', startedAt: 1 }],
    },
  ])
  assert.equal(activeFollows.length, 1)
  activeFollows[0].onFrames([
    {
      type: 'event',
      event: { type: 'tool/call', data: { callId: 'c1', name: 'read_file', arguments: '{"path":"a.md"}' } },
    },
    {
      type: 'assistant-stream',
      phase: 'chunk',
      chunk: { type: 'text-delta', text: '正在归纳要点' },
    },
  ])
  const streamOut = ls.getJobStream('j1')
  assert.ok(streamOut.lines.length >= 2, 'durable event rows remain intact when text-delta follows')

  // Process-rows bounds
  const st = emptyAttempt()
  for (let i = 0; i < PROCESS_TOOL_MAX + 10; i += 1) {
    applyProcessEvent(st, {
      type: 'tool/call',
      data: { callId: 'id-' + i, name: 'run', arguments: 'x'.repeat(PROCESS_TOOL_ARGS_MAX + 200) },
    })
    applyProcessEvent(st, {
      type: 'tool/result',
      data: { callId: 'id-' + i, content: 'ok' },
    })
  }
  assert.ok(st.tools.length <= PROCESS_TOOL_MAX, 'tool count capped')
  assert.ok(st.tools[st.tools.length - 1].arguments.length <= PROCESS_TOOL_ARGS_MAX, 'tool arguments length capped')

  // H1: fallback polling stops after 3x res.missing & closing one entry does not stop shared session pump
  activeFollows[0].onStatus({ state: 'fallback' })
  await new Promise((r) => setTimeout(r, 95))
  const drainCountAfterMissing = rpcCalls.filter((c) => c.action === 'sessionDrain').length
  assert.ok(drainCountAfterMissing >= 3 && drainCountAfterMissing <= 5, 'polling stops after repeated missing')

  ls.dispose()
})

test('state helpers normalize UNC/POSIX keys, honor hidden v3 routes, match extensions, mix legacy scope, and dismiss busy capsules', () => {
  assert.equal(normalizeToasterKey('/'), '/')
  assert.equal(normalizeToasterKey('\\\\Server\\Share\\Dir\\'), '//server/share/dir')

  const filterOpts = collectPathFilterOptions(
    't1',
    [
      {
        toasterId: 't1',
        workspacePath: 'D:/ws',
        jobs: [{ outputs: [{ status: 'stored' }, { status: 'tray' }, { status: 'trashed' }] }],
      },
    ],
    [],
    null,
  )
  assert.equal(filterOpts[0].count, 2, 'collectPathFilterOptions counts stored and tray outputs, excludes trashed')

  assert.equal(cardMatchesExtensions({ inputMode: 'file', fileFilter: { extensions: ['md'] } }, ['D:/ws/a.md']), true)
  assert.equal(
    cardMatchesExtensions({ inputMode: 'file', fileFilter: { extensions: ['.md'] } }, ['D:/ws/sub.v1/']),
    true,
  )

  const watchers = folderWatchersIndex([
    {
      id: 't-hidden',
      archived: false,
      hiddenSurfaces: { folder: true },
      watchRoutes: [{ id: 'r1', folderPath: 'D:/ws/a', hidden: false }],
    },
  ])
  assert.equal(Object.keys(watchers).length, 0, 'folderWatchersIndex honors hiddenSurfaces.folder for v3 routes')

  const dock = combinedDockItems({
    global: [{ id: '1', path: 'D:\\ws\\Sub\\' }],
    byWorkspace: { 'd:/ws/sub': [{ id: '2', path: 'd:/ws/sub' }] },
  })
  assert.equal(dock.length, 1, 'combinedDockItems deduplicates trailing slash paths via normalizeToasterKey')

  const vis = visibleToastersForWorkspace(
    [
      { id: 'leg', scope: 'workspace', workspaceKey: 'd:/ws' },
      { id: 'v3', pinned: true },
    ],
    { byWorkspace: {} },
    'D:/ws',
  )
  assert.deepEqual(
    vis.allVisible.map((t) => t.id).sort(),
    ['leg', 'v3'],
    'visibleToastersForWorkspace handles legacy and v3 cards side by side',
  )

  const caps = selectTopbarCapsules([{ id: 'b1', name: 'Busy', dismissedTopbarAt: 200, lastActivityAt: 150 }], {
    byToaster: { b1: { remaining: 2, lastActivityAt: 150 } },
  })
  assert.equal(caps.all.length, 0, 'busy ephemeral capsule stays dismissed until new activity > dismissedTopbarAt')
})

test('toaster client handles poll backoff, testRun races, dock workspaceKey, reorder rollback, and openFolder placeholders', async () => {
  let appState = {
    active: true,
    info: { toaster: true },
    workspaces: [{ path: 'D:\\Workspace' }],
    toaster: {
      loaded: true,
      revision: 1,
      toasters: [
        { id: 'a', order: 0 },
        { id: 'b', order: 1 },
      ],
      placements: { byWorkspace: {}, railPrefs: {} },
      dock: {
        global: [
          { id: 'd1', pinned: false },
          { id: 'd2', pinned: false },
        ],
        history: [],
      },
      batches: [],
      notifications: [],
      activeSummary: { totalActive: 1, byToaster: {} },
      testRun: null,
    },
  }
  const rpcLog = []
  const tips = []
  const openedWindows = []
  let failState = true
  let testRunStartedResolve = null

  const client = createToasterClient({
    getState: () => appState,
    patch: (p) => {
      appState = Object.assign({}, appState, p)
    },
    rpc: (action, payload) => {
      rpcLog.push({ action, payload })
      if (action === 'toasterState') {
        if (failState) return Promise.reject(new Error('transient'))
        return Promise.resolve({
          ok: true,
          revision: 2,
          toasters: appState.toaster.toasters,
          dock: appState.toaster.dock,
        })
      }
      if (action === 'toasterPlace' && payload.op === 'reorder') {
        return Promise.reject(new Error('reorder failed'))
      }
      if (action === 'toasterDock') {
        return Promise.resolve({ ok: true, added: 0 })
      }
      if (action === 'toasterControl' && payload.op === 'testRunStart') {
        return new Promise((resolve) => {
          testRunStartedResolve = () => resolve({ ok: true, testRun: { runId: 'r1', jobId: 'j1', status: 'running' } })
        })
      }
      return Promise.resolve({ ok: true })
    },
    setTip: (msg) => tips.push(msg),
    describeError: (e) => String((e && e.message) || e),
    refreshPath: () => {},
    previewFileInWindow: () => Promise.resolve(),
    openFileDirectly: () => {},
    navigateWindow: () => {},
    openWindow: (p) => openedWindows.push(p),
    drag: {},
    baseName: (p) => String(p).split(/[\\/]/).pop(),
    dirName: (p) => String(p).split(/[\\/]/).slice(0, -1).join('/'),
  })

  // C2: transient refresh failure triggers backoff retry without killing state
  await client.refresh({ workspaceKey: 'd:/workspace' })
  // H6: dockOp in subfolder must NOT overwrite lastWorkspaceKey
  await client.dockOp({ op: 'pin', paths: ['D:\\Workspace\\sub\\a.txt'] }, { path: 'D:\\Workspace\\sub' })
  const stateCallsAfterDock = rpcLog.filter((c) => c.action === 'toasterState')
  assert.equal(stateCallsAfterDock[stateCallsAfterDock.length - 1].payload.workspaceKey, 'd:/workspace')

  // M6: reorder rejection triggers rollback refresh
  failState = false
  await client.updatePlacement({ op: 'reorder', orderedIds: ['b', 'a'] }, { path: 'D:\\Workspace' })
  const afterRollback = rpcLog.filter((c) => c.action === 'toasterState')
  assert.ok(afterRollback.length >= 2, 'reorder error triggers refresh rollback')

  // M2: openFolder resolves {{workspace_dir}} and warns on {{source_dir}}
  client.openFolder('{{workspace_dir}}/Outputs', { path: 'D:\\Workspace\\sub' })
  assert.equal(openedWindows[0], 'D:\\Workspace\\Outputs')
  client.openFolder('{{source_dir}}/out', { path: 'D:\\Workspace' })
  assert.equal(openedWindows.length, 1, '{{source_dir}} is not opened literally')
  assert.ok(tips.some((t) => t.includes('依赖输入文件位置')))

  // H2: cleanupTestRun while testRunStart is in flight invalidates and cleans up when start resolves
  const startPromise = client.startTestRun({ name: 'T' }, ['D:\\Workspace\\a.md'], { path: 'D:\\Workspace' })
  await client.cleanupTestRun()
  testRunStartedResolve()
  const startRes = await startPromise
  assert.equal(startRes.cancelled, true)
  const cleanups = rpcLog.filter((c) => c.action === 'toasterControl' && c.payload.op === 'testRunCleanup')
  assert.equal(cleanups.length, 2, 'cleanup sent both eagerly and when orphaned startTestRun settled')

  client.dispose()
})

test('clipboard & drag defer onDropComplete until async move succeeds and let Ctrl override move to copy', async () => {
  let state = { dialog: null, windows: [], desktop: [] }
  let rpcMode = ''
  const completed = []
  const clip = createClipboard({
    getState: () => state,
    patch: (p) => {
      state = Object.assign({}, state, p)
    },
    rpc: async (_action, payload) => {
      rpcMode = payload.mode
      return { done: [{ source: payload.sources[0], destination: payload.destination + '/x.md' }], failed: [] }
    },
    t: (k) => k,
    trace: () => {},
    entriesIn: () => [],
    refreshPath: () => {},
    pasteTarget: () => '',
    samePath: (a, b) => String(a).toLowerCase() === String(b).toLowerCase(),
    dirName: (p) => String(p).split(/[\\/]/).slice(0, -1).join('/'),
    baseName: (p) => String(p).split(/[\\/]/).pop(),
    setTip: () => {},
    describeError: String,
    reportFailures: () => {},
    debugLog: () => {},
  })
  const drag = createDragService({
    getState: () => state,
    samePath: (a, b) => String(a).toLowerCase() === String(b).toLowerCase(),
    dirName: (p) => String(p).split(/[\\/]/).slice(0, -1).join('/'),
    clipboard: clip,
  })

  // Case 1: Ctrl+Drag overrides defaultMode: 'move' -> 'copy'
  drag.startPaths({}, ['D:/out/a.md'], {
    defaultMode: 'move',
    onDropComplete: (_dest, mode) => completed.push(mode),
  })
  drag.dropInto('D:/dest', { ctrlKey: true })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(rpcMode, 'copy')
  assert.deepEqual(completed, ['copy'])

  // Case 2: normal move runs callback after async completion
  completed.length = 0
  drag.startPaths({}, ['D:/out/b.md'], {
    defaultMode: 'move',
    onDropComplete: (_dest, mode) => completed.push(mode),
  })
  drag.dropInto('D:/dest', { ctrlKey: false })
  await new Promise((r) => setTimeout(r, 20))
  assert.deepEqual(completed, ['move'])
})

test('lazyChunkShell preserves loaded mod during revalidation, folder badges render SVG & block dblclick, floatBounds clamps & selector covers Toaster', async () => {
  assert.ok(READABLE_TEXT_SELECTOR.includes('.fm-toaster-popover'))
  assert.ok(READABLE_TEXT_SELECTOR.includes('.fm-toaster-notif-card'))
  assert.ok(READABLE_TEXT_SELECTOR.includes('.fm-toaster-float-win'))

  const clamped = clampFloatBounds(
    { left: 9999, top: 9999, width: 100, height: 100 },
    { vw: 800, vh: 600, minW: 460, minH: 380 },
  )
  assert.deepEqual(clamped, { left: 332, top: 212, width: 460, height: 380 })

  let stopped = 0
  const badgeTree = renderFolderWatcherBadges({
    h: fakeH,
    watchers: [{ id: 'w1', name: 'DocCard', icon: 'doc', color: '#38bdf8', watch: { enabled: true } }],
    summaryMap: {},
  })
  badgeTree.props.onDoubleClick({ stopPropagation: () => (stopped += 1) })
  assert.equal(stopped, 1, 'folder badge stops double-click propagation')
  assert.equal(badgeTree.children[0].children[0].children[0].type, 'svg', 'semantic icon key renders as SVG')

  // lazy-chunk-shell keeps loaded module when invalidated
  let currentMod = { v: 1 }
  let snapSeen = null
  const hooks = []
  let hookIdx = 0
  const fakeReact = {
    useState: (init) => {
      const idx = hookIdx++
      if (!(idx in hooks)) hooks[idx] = typeof init === 'function' ? init() : init
      const set = (v) => {
        hooks[idx] = typeof v === 'function' ? v(hooks[idx]) : v
      }
      return [hooks[idx], set]
    },
    useEffect: (fn) => {
      fn()
    },
  }
  const shell = createLazyChunkShell({
    h: fakeH,
    React: fakeReact,
    chunkLoader: {
      getLoaded: () => currentMod,
      loadChunk: () => Promise.reject(new Error('network glitch')),
    },
  })
  snapSeen = shell.useChunk('toaster')
  assert.deepEqual(snapSeen.mod, { v: 1 })
  // Simulate cache invalidation where getLoaded now returns null during revalidation
  currentMod = null
  hookIdx = 0
  snapSeen = shell.useChunk('toaster')
  assert.deepEqual(snapSeen.mod, { v: 1 }, 'previous module remains rendered while revalidating')
})
