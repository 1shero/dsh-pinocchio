/**
 * Unit tests for P1 steady-state polling, Host shared `sessionController.list`
 * snapshot, incremental `sessionList` revisions, and visibility/activity gating.
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as sharedSessionListMod from '../lib/shared-session-list.js'
import { createWorkspaceMetricsService } from '../lib/workspace-metrics-service.js'
import { createSupervisorChatService } from '../lib/supervisor-chat.js'
import { createSupervisorStore } from '../lib/supervisor-store.js'
import { createPolling } from '../src/ai/polling.js'
import { createWorkspaceDatasetSource, WM_POLL_VISIBLE_MS } from '../src/supervisor/workspace-manager-data.js'
import { createBalanceWidget } from '../src/desktop/balance-widget.js'
import { createToasterClient } from '../src/toaster/client.js'
import { createToasterWheel } from '../src/toaster/wheel.js'

const { createSharedSessionList, computeSessionListFingerprint } = sharedSessionListMod
const here = path.dirname(fileURLToPath(import.meta.url))
const pkgRoot = path.resolve(here, '..')

let passed = 0
const failures = []
function check(name, condition, detail) {
  if (condition) {
    passed += 1
    return
  }
  failures.push(name + (detail === undefined ? '' : ' — ' + JSON.stringify(detail)))
}

// --- 1. Host createSharedSessionList (dedupe + 800ms TTL + Review Focus #4 invalidation) ---
{
  let t = 1000
  let calls = 0
  let resolveList = null
  const shared = createSharedSessionList({
    ttlMs: 800,
    now: () => t,
    listFn: () => {
      calls += 1
      const c = calls
      return new Promise((resolve) => {
        resolveList = () => resolve({ items: [{ sessionId: 's-' + c }] })
      })
    },
  })

  const p1 = shared.list()
  const p2 = shared.list()
  const p3 = shared.list()
  check('shared-list-inflight-dedupe', calls === 1, calls)
  resolveList()
  const [r1, r2, r3] = await Promise.all([p1, p2, p3])
  check('shared-list-concurrent-same-result', r1 === r2 && r2 === r3 && r1.items[0].sessionId === 's-1', r1)

  // Inside 800ms TTL -> cache hit
  t = 1500
  const cached = await shared.list()
  check('shared-list-ttl-hit', calls === 1 && cached === r1, calls)

  // Review Focus #4: mutation invalidation inside TTL window forces immediate re-fetch
  t = 1600
  shared.invalidate()
  const pAfterInv = shared.list()
  check('shared-list-invalidate-forces-fetch', calls === 2, calls)
  resolveList()
  const rInv = await pAfterInv
  check('shared-list-invalidate-returns-fresh', rInv.items[0].sessionId === 's-2', rInv)

  // After TTL expires (>800ms) -> re-fetch
  t = 2500
  const pExpired = shared.list()
  check('shared-list-ttl-expiry-fetches', calls === 3, calls)
  resolveList()
  const rExp = await pExpired
  check('shared-list-ttl-expiry-fresh', rExp.items[0].sessionId === 's-3', rExp)
}

// --- 2. computeSessionListFingerprint ---------------------------------------
{
  const a = [
    {
      sessionId: 's1',
      updatedAt: 100,
      running: false,
      blank: false,
      title: 'Alpha',
      origin: null,
      parentSessionId: null,
      workspaceMember: true,
    },
  ]
  const b = [Object.assign({}, a[0])]
  const c = [Object.assign({}, a[0], { running: true })]
  const d = [Object.assign({}, a[0], { title: 'Beta' })]
  check('fingerprint-stable', computeSessionListFingerprint(a) === computeSessionListFingerprint(b))
  check('fingerprint-changes-on-running', computeSessionListFingerprint(a) !== computeSessionListFingerprint(c))
  check('fingerprint-changes-on-title', computeSessionListFingerprint(a) !== computeSessionListFingerprint(d))
}

// --- Helper: deterministic fake timers + document visibility ----------------
function installFakeEnv() {
  const origSetTimeout = globalThis.setTimeout
  const origClearTimeout = globalThis.clearTimeout
  const origSetInterval = globalThis.setInterval
  const origClearInterval = globalThis.clearInterval
  const origDocument = globalThis.document

  let nextId = 1
  const timeouts = new Map()
  const intervals = new Map()
  const listeners = new Map()
  const doc = {
    hidden: false,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      if (listeners.has(type)) listeners.get(type).delete(fn)
    },
    emit(type) {
      for (const fn of Array.from(listeners.get(type) || [])) fn()
    },
  }

  globalThis.setTimeout = (fn, ms) => {
    const id = nextId++
    timeouts.set(id, { id, fn, ms: Number(ms) || 0 })
    return id
  }
  globalThis.clearTimeout = (id) => {
    timeouts.delete(id)
  }
  globalThis.setInterval = (fn, ms) => {
    const id = nextId++
    intervals.set(id, { id, fn, ms: Number(ms) || 0 })
    return id
  }
  globalThis.clearInterval = (id) => {
    intervals.delete(id)
  }
  globalThis.document = doc

  return {
    timeouts,
    intervals,
    doc,
    restore() {
      globalThis.setTimeout = origSetTimeout
      globalThis.clearTimeout = origClearTimeout
      globalThis.setInterval = origSetInterval
      globalThis.clearInterval = origClearInterval
      if (origDocument === undefined) delete globalThis.document
      else globalThis.document = origDocument
    },
  }
}

// --- 3. Client polling.startSync: self-scheduling 1s active / 2s idle / pause on hidden & inactive ---
{
  const env = installFakeEnv()
  try {
    let state = { active: true, sessions: [{ sessionId: 's1', running: false }], windows: [] }
    let loadCalls = 0
    const polling = createPolling({
      getState: () => state,
      rpc: async () => ({}),
      windowById: () => null,
      patchWindow: () => {},
      patchWindowAi: () => {},
      applyEvent: () => {},
      applyFrame: () => {},
      createConversation: () => ({ rows: [] }),
      convCache: { set: () => {}, get: () => null },
      syncSessionOptions: async () => {},
      scrollFlowToEnd: () => {},
      loadSessions: async () => {
        loadCalls += 1
        return state.sessions
      },
      loadWorkspaces: async () => [],
      describeError: (e) => String(e),
    })

    polling.startSync()
    check('polling-sync-uses-setTimeout-not-setInterval', env.intervals.size === 0 && env.timeouts.size === 1, {
      intervals: env.intervals.size,
      timeouts: env.timeouts.size,
    })
    const firstIdleDelay = Array.from(env.timeouts.values())[0].ms
    check('polling-sync-idle-delay-2000ms', firstIdleDelay === 2000, firstIdleDelay)

    // Switch to active running session -> next tick schedules 1000ms
    state.sessions = [{ sessionId: 's1', running: true }]
    const tick1 = Array.from(env.timeouts.values())[0]
    env.timeouts.delete(tick1.id)
    tick1.fn()
    await Promise.resolve()
    await Promise.resolve()
    check('polling-sync-called-loadSessions', loadCalls === 1, loadCalls)
    const activeDelay = Array.from(env.timeouts.values())[0].ms
    check('polling-sync-active-delay-1000ms', activeDelay === 1000, activeDelay)

    // Hidden document pauses timer completely (0 armed timers)
    env.doc.hidden = true
    env.doc.emit('visibilitychange')
    check('polling-sync-pauses-when-hidden', env.timeouts.size === 0, env.timeouts.size)

    // Returning to visible fires immediate sync
    env.doc.hidden = false
    env.doc.emit('visibilitychange')
    const resumeDelay = Array.from(env.timeouts.values())[0]
    check('polling-sync-immediate-on-visible', Boolean(resumeDelay) && resumeDelay.ms === 0, resumeDelay)

    // Inactive panel pauses without issuing loadSessions
    state.active = false
    env.timeouts.delete(resumeDelay.id)
    resumeDelay.fn()
    await Promise.resolve()
    check('polling-sync-skips-when-inactive', loadCalls === 1 && env.timeouts.size === 0, {
      loadCalls,
      timeouts: env.timeouts.size,
    })

    // kickSync on panel activation resumes immediately
    state.active = true
    polling.kickSync()
    check('polling-sync-kickSync-resumes', env.timeouts.size === 1 && Array.from(env.timeouts.values())[0].ms === 0)

    polling.dispose()
    check('polling-sync-dispose-clears-timers', env.timeouts.size === 0 && env.intervals.size === 0)
  } finally {
    env.restore()
  }
}

// --- 4. Workspace Manager data source: complete pause when hidden or !active ---
{
  const env = installFakeEnv()
  try {
    let metricCalls = 0
    const src = createWorkspaceDatasetSource({
      rpc: async () => {
        metricCalls += 1
        return { revision: metricCalls, workspaces: [] }
      },
      available: true,
    })
    src.start()
    for (let k = 0; k < 8; k += 1) await Promise.resolve()
    check('wm-visible-active-poll-2000ms', src.pollDelay() === WM_POLL_VISIBLE_MS && env.timeouts.size === 1, {
      delay: src.pollDelay(),
      timeouts: env.timeouts.size,
    })

    // Document hidden -> 0 armed timers
    env.doc.hidden = true
    env.doc.emit('visibilitychange')
    check('wm-hidden-pauses-zero-timers', src.isPaused() === true && src.pollDelay() === 0 && env.timeouts.size === 0, {
      paused: src.isPaused(),
      delay: src.pollDelay(),
      timeouts: env.timeouts.size,
    })

    // Visible again -> immediate schedule(0)
    env.doc.hidden = false
    env.doc.emit('visibilitychange')
    check(
      'wm-visible-resumes-immediately',
      src.isPaused() === false && env.timeouts.size === 1 && Array.from(env.timeouts.values())[0].ms === 0,
    )

    // Panel inactive -> 0 armed timers
    src.configure({ active: false })
    check('wm-inactive-pauses-zero-timers', src.isPaused() === true && env.timeouts.size === 0)

    // Panel active again -> resumes immediately
    src.configure({ active: true })
    check('wm-active-resumes-immediately', src.isPaused() === false && env.timeouts.size === 1)

    src.dispose()
  } finally {
    env.restore()
  }
}

// --- 5. Balance widget: pauses on active=false, stays alive on active=true & document.hidden ---
{
  const env = installFakeEnv()
  try {
    const h = (type, props, ...children) => ({ type, props: props || {}, children })
    let rpcCalls = 0
    let fakeNow = 10000
    const hooks = []
    let hookIdx = 0
    const cleanups = []
    const effectDeps = []
    const fakeReact = {
      useState(init) {
        const i = hookIdx++
        if (!(i in hooks)) hooks[i] = typeof init === 'function' ? init() : init
        return [hooks[i], (v) => (hooks[i] = typeof v === 'function' ? v(hooks[i]) : v)]
      },
      useRef(init) {
        const i = hookIdx++
        if (!(i in hooks)) hooks[i] = { current: init }
        return hooks[i]
      },
      useEffect(fn, deps) {
        const i = hookIdx++
        const prev = effectDeps[i]
        const changed = !prev || !deps || deps.length !== prev.length || deps.some((d, k) => d !== prev[k])
        if (changed) {
          if (typeof cleanups[i] === 'function') cleanups[i]()
          effectDeps[i] = deps ? deps.slice() : null
          cleanups[i] = fn()
        }
      },
    }
    const bw = createBalanceWidget({
      h,
      React: fakeReact,
      now: () => fakeNow,
      rpc: async () => {
        rpcCalls += 1
        return { ok: true, totalBalance: 10, currency: 'CNY' }
      },
    })
    const render = (props) => {
      hookIdx = 0
      return bw.BalanceWidget(props)
    }

    // Active inside plugin tab AND document.hidden = true -> MUST keep polling (for balance alerts!)
    env.doc.hidden = true
    render({ enabled: true, active: true })
    for (let k = 0; k < 6; k += 1) await Promise.resolve()
    check('balance-uses-setTimeout-not-setInterval', env.intervals.size === 0 && env.timeouts.size === 1, {
      intervals: env.intervals.size,
      timeouts: env.timeouts.size,
    })
    const firstBalTimer = Array.from(env.timeouts.values())[0]
    check(
      'balance-stays-active-when-doc-hidden-inside-tab',
      rpcCalls === 1 && firstBalTimer && firstBalTimer.ms === 60000,
      {
        rpcCalls,
        ms: firstBalTimer && firstBalTimer.ms,
      },
    )

    // Leaving our plugin tab (active: false) -> pauses completely (0 timers)
    render({ enabled: true, active: false })
    check('balance-pauses-when-leaving-plugin-tab', env.timeouts.size === 0, env.timeouts.size)

    // Returning within 60s -> does NOT duplicate immediate RPC, schedules remaining delay
    fakeNow += 10000
    render({ enabled: true, active: true })
    check('balance-return-fresh-skips-redundant-rpc', rpcCalls === 1 && env.timeouts.size === 1)

    // Returning after >=60s -> refreshes immediately
    render({ enabled: true, active: false })
    fakeNow += 65000
    render({ enabled: true, active: true })
    await Promise.resolve()
    check('balance-return-stale-refreshes-immediately', rpcCalls === 2, rpcCalls)

    for (const c of cleanups) if (typeof c === 'function') c()
  } finally {
    env.restore()
  }
}

// --- 6. Toaster client: self-scheduling 1s active / 5s idle, pauses on hidden or inactive ---
{
  const env = installFakeEnv()
  try {
    let state = {
      active: true,
      info: { toaster: true },
      workspaces: [],
      toaster: {
        loaded: true,
        revision: 1,
        toasters: [
          { id: 't1', archived: false, watchRoutes: [{ id: 'r1', enabled: true, hidden: false, tripped: false }] },
        ],
        activeSummary: { totalActive: 0, byToaster: {} },
      },
    }
    const client = createToasterClient({
      getState: () => state,
      patch: (next) => Object.assign(state, next),
      rpc: async () => ({
        ok: true,
        unchanged: true,
        revision: 1,
        activeSummary: state.toaster.activeSummary,
      }),
      setTip: () => {},
      describeError: (e) => String(e),
      baseName: (p) => p,
      dirName: (p) => p,
    })

    await client.refresh({ incremental: true })
    check('toaster-poll-uses-setTimeout-not-setInterval', env.intervals.size === 0 && env.timeouts.size === 1, {
      intervals: env.intervals.size,
      timeouts: env.timeouts.size,
    })
    check('toaster-idle-automation-5000ms', Array.from(env.timeouts.values())[0].ms === 5000)

    // Active job -> 1000ms
    state.toaster.activeSummary = { totalActive: 2, byToaster: { t1: 2 } }
    await client.refresh({ incremental: true })
    check('toaster-active-1000ms', Array.from(env.timeouts.values())[0].ms === 1000)

    // Document hidden -> pauses (0 timers)
    env.doc.hidden = true
    env.doc.emit('visibilitychange')
    check('toaster-hidden-pauses', env.timeouts.size === 0, env.timeouts.size)

    client.dispose()
  } finally {
    env.restore()
  }
}

// --- 7. Review Fix #6: Proxy session wrapper (#private fields) + workspace-metrics in-flight invalidation + supervisorChat ---
{
  class PrivateSessionController {
    #secret = 'ok-private'
    #listCalls = 0
    get tag() {
      return this.#secret
    }
    async state(id) {
      return { id, secret: this.#secret }
    }
    async list() {
      this.#listCalls += 1
      return { items: [{ sessionId: 'from-list-' + this.#listCalls }] }
    }
  }
  const ctrl = new PrivateSessionController()
  const shared = createSharedSessionList({ ttlMs: 800, listFn: () => ctrl.list() })
  const createProxy = sharedSessionListMod.createSharedSessionProxy
  check('shared-session-proxy-exported', typeof createProxy === 'function')
  if (typeof createProxy === 'function') {
    const proxied = createProxy(ctrl, shared)
    let stateRes = null
    let tagVal = null
    let listRes = null
    try {
      stateRes = await proxied.state('s1')
      tagVal = proxied.tag
      listRes = await proxied.list()
    } catch (err) {
      stateRes = { error: String(err) }
    }
    check('shared-session-proxy-preserves-private-methods', stateRes && stateRes.secret === 'ok-private', stateRes)
    check('shared-session-proxy-preserves-private-getters', tagVal === 'ok-private', tagVal)
    check(
      'shared-session-proxy-routes-list-to-shared-cache',
      Boolean(listRes && listRes.items && listRes.items[0].sessionId === 'from-list-1'),
      listRes,
    )
  }

  // workspaceMetricsService.invalidateSessions() must not let stale in-flight list() poison lastRawList
  let listCallNum = 0
  let resolveFirstList = null
  let markFirstListStarted = null
  const firstListStarted = new Promise((r) => {
    markFirstListStarted = r
  })
  const wmSvc = createWorkspaceMetricsService({
    sessionController: () => ({
      list: () => {
        listCallNum += 1
        if (listCallNum === 1) {
          markFirstListStarted()
          return new Promise((resolve) => {
            resolveFirstList = () => resolve({ items: [{ sessionId: 'stale-s1', cwd: 'D:\\W1', updatedAt: 100 }] })
          })
        }
        return Promise.resolve({
          items: [
            { sessionId: 'stale-s1', cwd: 'D:\\W1', updatedAt: 100 },
            { sessionId: 'fresh-s2', cwd: 'D:\\W1', updatedAt: 200 },
          ],
        })
      },
    }),
    workspaceViews: () => [{ id: 'w1', path: 'D:\\W1', title: 'W1', sessionIds: [] }],
    listTtlMs: 5000,
  })
  const firstCall = wmSvc.allOrdinarySessions()
  await firstListStarted
  // Invalidate while first list() is STILL in flight; schedule delayed settlement so pre-fix code fails cleanly instead of hanging
  wmSvc.invalidateSessions()
  const lateTimer = setTimeout(() => {
    if (resolveFirstList) resolveFirstList()
  }, 40)
  // Second call AFTER invalidation must trigger a fresh list() (not await stale first promise)
  const secondRows = await wmSvc.allOrdinarySessions()
  clearTimeout(lateTimer)
  if (resolveFirstList) resolveFirstList()
  await firstCall
  // Third call with allowCached (`briefingContext`) must still see fresh-s2 (NOT poisoned by firstCall settling late!)
  const thirdCtx = await wmSvc.briefingContext('w1')
  const secondIds = (Array.isArray(secondRows) ? secondRows : []).map((s) => s.sessionId)
  const thirdIds = (thirdCtx && Array.isArray(thirdCtx.parentSessions) ? thirdCtx.parentSessions : []).map(
    (s) => s.sessionId,
  )
  check(
    'workspace-metrics-invalidate-bypasses-inflight-and-blocks-stale-write',
    listCallNum >= 2 && secondIds.includes('fresh-s2') && thirdIds.includes('fresh-s2'),
    { listCallNum, secondIds, thirdIds },
  )
  wmSvc.dispose()

  // supervisorChat.ensureChatSession invokes onSessionMutated when creating a router session
  const tmpSup = await fsp.mkdtemp(path.join(os.tmpdir(), 'fm-sup-mut-'))
  try {
    let mutatedCount = 0
    const supStore = createSupervisorStore({ dataDir: tmpSup })
    const supSvc = createSupervisorChatService({
      dataDir: tmpSup,
      store: supStore,
      sessionController: () => ({
        async create() {
          return { sessionId: 'sup-created-1' }
        },
        async state() {
          throw new Error('missing')
        },
      }),
      onSessionMutated: () => {
        mutatedCount += 1
      },
    })
    await supSvc.ensureChatSession()
    check('supervisor-chat-create-calls-onSessionMutated', mutatedCount === 1, mutatedCount)
  } finally {
    await fsp.rm(tmpSup, { recursive: true, force: true })
  }

  // index.js wiring check
  const idxSrc = fs.readFileSync(path.join(pkgRoot, 'index.js'), 'utf8')
  check('index-uses-createSharedSessionProxy', idxSrc.includes('createSharedSessionProxy'))
  check(
    'index-apply-resets-sharedSessionList',
    idxSrc.includes('sharedSessionList.invalidate()') && idxSrc.includes('sessionListRevision = 0'),
  )
  check(
    'index-wires-supervisorChat-onSessionMutated',
    idxSrc.includes('onSessionMutated: () => invalidateWorkspaceSessions()'),
  )
}

// --- 8. Review Fix #7: ToasterWheel honors hadShiftAtStart on mid-drag mount & guards default cursor ---
{
  const env = installFakeEnv()
  try {
    const h = (type, props, ...children) => ({ type, props: props || {}, children })
    const docListeners = new Map()
    const winListeners = new Map()
    const fakeDoc = {
      hidden: false,
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, new Set())
        docListeners.get(type).add(fn)
      },
      removeEventListener(type, fn) {
        const s = docListeners.get(type)
        if (s) s.delete(fn)
      },
      emit(type, ev) {
        for (const fn of Array.from(docListeners.get(type) || [])) fn(ev)
      },
    }
    const fakeWin = {
      innerWidth: 1280,
      innerHeight: 720,
      addEventListener(type, fn) {
        if (!winListeners.has(type)) winListeners.set(type, new Set())
        winListeners.get(type).add(fn)
      },
      removeEventListener(type, fn) {
        const s = winListeners.get(type)
        if (s) s.delete(fn)
      },
    }
    const prevDoc = globalThis.document
    const prevWin = globalThis.window
    globalThis.document = fakeDoc
    globalThis.window = fakeWin
    try {
      const makeFakeReact = () => {
        const hooks = []
        const cleanups = []
        const prevDeps = []
        let idx = 0
        return {
          reset() {
            idx = 0
          },
          cleanup() {
            for (const c of cleanups) if (typeof c === 'function') c()
          },
          React: {
            useState(init) {
              const i = idx++
              if (!(i in hooks)) hooks[i] = typeof init === 'function' ? init() : init
              return [hooks[i], (v) => (hooks[i] = typeof v === 'function' ? v(hooks[i]) : v)]
            },
            useRef(init) {
              const i = idx++
              if (!(i in hooks)) hooks[i] = { current: init }
              return hooks[i]
            },
            useEffect(fn, deps) {
              const i = idx++
              const prev = prevDeps[i]
              const changed = !prev || !deps || deps.length !== prev.length || deps.some((d, k) => d !== prev[k])
              if (changed) {
                if (typeof cleanups[i] === 'function') cleanups[i]()
                prevDeps[i] = deps ? deps.slice() : null
                cleanups[i] = fn()
              }
            },
          },
        }
      }

      // Case A: Mounted mid-drag with Shift ALREADY held at dragstart -> first dragover must NOT latch wheel!
      let latchedA = false
      const reactA = makeFakeReact()
      const wheelModA = createToasterWheel({
        h,
        React: reactA.React,
        getState: () => ({ toaster: { toasters: [{ id: 't1', name: 'T1', fileFilter: { extensions: ['.md'] } }] } }),
        drag: {
          isEmpty: () => false,
          isToasterDragging: () => false,
          hadShiftAtStart: () => true,
          getSelection: () => ['D:\\a.md'],
          subscribe: () => () => {},
          setWheelLatched: (v) => {
            latchedA = Boolean(v)
          },
        },
        toasterClient: { handleDropOnToaster: () => {} },
        focusedWindow: () => null,
      })
      reactA.reset()
      wheelModA.ToasterWheel({ enabled: true })
      fakeDoc.emit('dragover', {
        clientX: 250,
        clientY: 250,
        shiftKey: true,
        preventDefault() {},
        stopPropagation() {},
      })
      check('wheel-mid-drag-mount-honors-hadShiftAtStart', latchedA === false, latchedA)
      reactA.cleanup()

      // Case B: Mounted mid-drag without Shift -> Shift keydown BEFORE any dragover/pointermove must NOT open at hardcoded (400,300)
      let latchedB = false
      const reactB = makeFakeReact()
      const wheelModB = createToasterWheel({
        h,
        React: reactB.React,
        getState: () => ({ toaster: { toasters: [{ id: 't1', name: 'T1', fileFilter: { extensions: ['.md'] } }] } }),
        drag: {
          isEmpty: () => false,
          isToasterDragging: () => false,
          hadShiftAtStart: () => false,
          getSelection: () => ['D:\\a.md'],
          subscribe: () => () => {},
          setWheelLatched: (v) => {
            latchedB = Boolean(v)
          },
        },
        toasterClient: { handleDropOnToaster: () => {} },
        focusedWindow: () => null,
      })
      reactB.reset()
      wheelModB.ToasterWheel({ enabled: true })
      fakeDoc.emit('keydown', { key: 'Shift', preventDefault() {}, stopPropagation() {} })
      check('wheel-ignores-shift-keydown-before-real-cursor', latchedB === false, latchedB)
      // Once a real dragover supplies cursor coordinates, Shift latches at those coords!
      fakeDoc.emit('dragover', {
        clientX: 620,
        clientY: 310,
        shiftKey: true,
        preventDefault() {},
        stopPropagation() {},
      })
      check('wheel-latches-once-real-cursor-known', latchedB === true, latchedB)
      reactB.cleanup()
    } finally {
      if (prevDoc === undefined) delete globalThis.document
      else globalThis.document = prevDoc
      if (prevWin === undefined) delete globalThis.window
      else globalThis.window = prevWin
    }
  } finally {
    env.restore()
  }
}

if (failures.length > 0) {
  console.error('steady-state unit: ' + failures.length + ' failed')
  for (const failure of failures) console.error('  FAIL ' + failure)
  process.exit(1)
}
console.log('steady-state unit: ' + passed + ' checks passed')
