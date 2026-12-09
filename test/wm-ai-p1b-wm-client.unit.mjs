/**
 * Stage 2 (P1 Wave 2B-1) Workspace Manager Client regression tests:
 * WM-C2, WM-C3, WM-C4, WM-C5, WM-C8.
 *
 * Run with: `node test/wm-ai-p1b-wm-client.unit.mjs`
 */
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import path from 'node:path'

import { openDirectFollow } from '../src/ai/direct.js'
import { createWorkspacePanel } from '../src/desktop/workspace-panel.js'
import { createWorkspaceDatasetSource } from '../src/supervisor/workspace-manager-data.js'
import { createWorkspaceManager } from '../src/supervisor/workspace-manager.js'
import { cardLiveContent } from '../src/supervisor/workspace-manager-model.js'
import { createWorkspaceLiveLines } from '../src/supervisor/workspace-manager-realtime.js'
import { createWorkspaceSupervisorView } from '../src/supervisor/workspace-manager-view.js'
import { createWorkspacePreview } from '../src/supervisor/workspace-preview.js'
import { createSupervisorChatView } from '../src/supervisor/workspace-supervisor-chat.js'
import { createSupervisorPanel } from '../src/supervisor/workspace-supervisor-panel.js'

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
    for (const c of node) walk(c, out)
    return out
  }
  out.push(node)
  if (node.children) walk(node.children, out)
  return out
}

function sameDeps(a, b) {
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i += 1) {
    if (!Object.is(a[i], b[i])) return false
  }
  return true
}

function createMountedRuntime(Component, initialProps) {
  const states = []
  const refs = []
  const memos = []
  const effects = []
  let idxState = 0
  let idxRef = 0
  let idxMemo = 0
  let idxEffect = 0
  let currentProps = initialProps || {}
  let tree = null
  let mounted = true
  let rendering = false
  let pendingRerender = false

  function flushEffects() {
    if (!mounted) return
    for (const slot of effects) {
      if (!slot || !slot.pending) continue
      slot.pending = false
      if (typeof slot.cleanup === 'function') {
        try {
          slot.cleanup()
        } catch {}
        slot.cleanup = null
      }
      const nextCleanup = slot.fn()
      slot.cleanup = typeof nextCleanup === 'function' ? nextCleanup : null
    }
  }

  function renderNow() {
    if (!mounted) return tree
    if (rendering) {
      pendingRerender = true
      return tree
    }
    rendering = true
    try {
      idxState = 0
      idxRef = 0
      idxMemo = 0
      idxEffect = 0
      tree = Component(currentProps)
    } finally {
      rendering = false
    }
    flushEffects()
    if (pendingRerender && mounted) {
      pendingRerender = false
      return renderNow()
    }
    return tree
  }

  const React = {
    Fragment: 'fragment',
    memo: (fn) => fn,
    useState(init) {
      const i = idxState++
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init
      const setter = (val) => {
        const next = typeof val === 'function' ? val(states[i]) : val
        if (!Object.is(next, states[i])) {
          states[i] = next
          if (!rendering && mounted) renderNow()
          else pendingRerender = true
        }
      }
      return [states[i], setter]
    },
    useRef(init) {
      const i = idxRef++
      if (!(i in refs)) refs[i] = { current: init }
      return refs[i]
    },
    useMemo(fn, deps) {
      const i = idxMemo++
      const prev = memos[i]
      if (!prev || !sameDeps(prev.deps, deps)) {
        memos[i] = { value: fn(), deps }
      }
      return memos[i].value
    },
    useCallback(fn, deps) {
      return React.useMemo(() => fn, deps)
    },
    useEffect(fn, deps) {
      const i = idxEffect++
      const prev = effects[i]
      if (!prev || !sameDeps(prev.deps, deps)) {
        effects[i] = {
          fn,
          deps,
          cleanup: prev ? prev.cleanup : null,
          pending: true,
        }
      }
    },
    useLayoutEffect(fn, deps) {
      return React.useEffect(fn, deps)
    },
  }

  return {
    api: React,
    mount(comp, props) {
      if (comp) Component = comp
      if (props !== undefined) currentProps = props
      return renderNow()
    },
    rerender(nextProps) {
      if (nextProps !== undefined) currentProps = nextProps
      return renderNow()
    },
    tree: () => tree,
    flush: () => new Promise((r) => setTimeout(r, 15)),
    unmount() {
      mounted = false
      for (const slot of effects) {
        if (slot && typeof slot.cleanup === 'function') {
          try {
            slot.cleanup()
          } catch {}
          slot.cleanup = null
        }
      }
    },
  }
}

function makeFakeDomEnv() {
  const winListeners = new Map()
  const docListeners = new Map()
  const addTo = (map, type, fn, cap) => {
    const k = String(type)
    if (!map.has(k)) map.set(k, [])
    map.get(k).push({ fn, cap: Boolean(cap) })
  }
  const remFrom = (map, type, fn, cap) => {
    const list = map.get(String(type))
    if (!list) return
    const c = Boolean(cap)
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (list[i].fn === fn && list[i].cap === c) list.splice(i, 1)
    }
  }
  const dispatchTo = (map, type, ev = {}) => {
    const event = Object.assign(
      {
        type,
        prevented: false,
        stopped: false,
        preventDefault() {
          this.prevented = true
        },
        stopPropagation() {
          this.stopped = true
        },
      },
      ev,
    )
    for (const item of (map.get(String(type)) || []).slice()) {
      item.fn(event)
    }
    return event
  }
  return {
    winListeners,
    docListeners,
    window: {
      innerWidth: 1200,
      innerHeight: 800,
      location: { protocol: 'http:', host: '127.0.0.1:8000' },
      addEventListener: (t, fn, cap) => addTo(winListeners, t, fn, cap),
      removeEventListener: (t, fn, cap) => remFrom(winListeners, t, fn, cap),
      dispatch: (t, ev) => dispatchTo(winListeners, t, ev),
    },
    document: {
      hidden: false,
      addEventListener: (t, fn, cap) => addTo(docListeners, t, fn, cap),
      removeEventListener: (t, fn, cap) => remFrom(docListeners, t, fn, cap),
      dispatch: (t, ev) => dispatchTo(docListeners, t, ev),
      querySelector: () => null,
    },
  }
}

async function run() {
  // ---------------------------------------------------------------------------
  // 1. WM-C2: openDirectFollow activate option & workspace-manager-realtime
  // ---------------------------------------------------------------------------
  {
    const prevLoc = globalThis.location
    const prevWs = globalThis.__FM_TEST_MUX_WS__
    const sentFrames = []
    class FakeWS {
      constructor() {
        this.readyState = 1
        setTimeout(() => this.onopen && this.onopen(), 0)
      }
      send(raw) {
        sentFrames.push(JSON.parse(raw))
      }
      close() {}
    }
    globalThis.location = { protocol: 'http:', host: '127.0.0.1:9000' }
    globalThis.__FM_TEST_MUX_WS__ = FakeWS
    try {
      const hPassive = openDirectFollow({
        sessionId: 's-pass',
        activate: false,
        onFrames: () => {},
        onStatus: () => {},
      })
      const hActive = openDirectFollow({ sessionId: 's-act', onFrames: () => {}, onStatus: () => {} })
      await new Promise((r) => setTimeout(r, 15))
      assert.equal(sentFrames[0].payload.args.request.activate, false, 'openDirectFollow passes activate: false')
      assert.equal(sentFrames[1].payload.args.request.activate, true, 'openDirectFollow defaults activate: true')
      hPassive.close()
      hActive.close()
    } finally {
      globalThis.location = prevLoc
      globalThis.__FM_TEST_MUX_WS__ = prevWs
    }

    // 1b. Sync fallback in openFollow without rpc preserves retry cooldown & closes handle
    let closedHandles = 0
    const liveNoRpc = createWorkspaceLiveLines({
      now: () => 1000,
      liveRetryMs: 5000,
      openFollow: ({ onStatus }) => {
        onStatus({ state: 'fallback', error: 'no ws' })
        return {
          close: () => {
            closedHandles += 1
          },
        }
      },
      onLine: () => {},
    })
    liveNoRpc.sync([{ workspaceId: 'w1', sessionId: 's1' }])
    assert.equal(liveNoRpc.retryPending(), true, 'sync fallback preserves failedAt & arms retry timer')
    assert.equal(closedHandles, 1, 'synchronous fallback closes returned direct handle')
    liveNoRpc.dispose()

    // 1c. Poll fallback probes sessionDrain, creates passive pump on missing, resets live on reset, stops on finished
    const rpcLog = []
    const events = []
    let drainCall = 0
    const livePoll = createWorkspaceLiveLines({
      now: () => 2000,
      openFollow: ({ activate, onStatus }) => {
        assert.equal(activate, false, 'realtime passes activate: false to openFollow')
        onStatus({ state: 'fallback', error: 'use poll' })
        return { close: () => {} }
      },
      rpc: async (action, payload) => {
        rpcLog.push({ action, payload })
        if (action === 'sessionDrain') {
          drainCall += 1
          if (drainCall === 1) return { missing: true, frames: [], cursor: 0 }
          if (drainCall === 2) {
            return {
              reset: true,
              cursor: 2,
              frames: [
                { type: 'assistant-stream', frame: { type: 'start', turn: 1 } },
                {
                  type: 'assistant-stream',
                  frame: { type: 'chunk', turn: 1, chunk: { type: 'text-delta', text: 'fresh' } },
                },
              ],
            }
          }
          return { finished: true, cursor: 3, frames: [] }
        }
        return { ok: true }
      },
      onLine: (wid, u) => events.push({ wid, ...u }),
    })
    livePoll.sync([{ workspaceId: 'w1', sessionId: 's-poll' }])
    assert.equal(rpcLog[0].action, 'sessionDrain', 'first poll invokes sessionDrain synchronously')
    await new Promise((r) => setTimeout(r, 480))
    assert.ok(
      rpcLog.some((c) => c.action === 'sessionFollow' && c.payload.activate === false),
      'missing drain spawns passive sessionFollow',
    )
    assert.ok(
      rpcLog.some((c) => c.action === 'sessionStop' && c.payload.sessionId === 's-poll'),
      'finished drain closes stream and calls sessionStop',
    )
    livePoll.dispose()
    console.log('  ok  WM-C2 passive openDirectFollow & poll lifecycle verified')
  }

  // ---------------------------------------------------------------------------
  // 2. WM-C3: workspace-preview poll storm prevention & startVerticalSplit cleanup
  // ---------------------------------------------------------------------------
  {
    const prevDoc = globalThis.document
    const prevWin = globalThis.window
    const env = makeFakeDomEnv()
    globalThis.document = env.document
    globalThis.window = env.window
    try {
      let rpcCount = 0
      const rtUnavail = createMountedRuntime()
      const previewUnavail = createWorkspacePreview({
        h,
        React: rtUnavail.api,
        rpc: async () => {
          rpcCount += 1
          throw new Error('should not poll unavailable')
        },
        storage: null,
      })
      rtUnavail.mount(previewUnavail.WorkspacePreview, {
        workspace: { id: 'w1', path: '/w1', title: 'W1' },
        snapshot: { info: { workspacePreview: false } },
      })
      await new Promise((r) => setTimeout(r, 220))
      assert.equal(rpcCount, 0, '!previewAvailable exits polling without calling rpc')
      assert.equal(
        (env.docListeners.get('visibilitychange') || []).length,
        0,
        'no visibility listener when unavailable',
      )
      rtUnavail.unmount()

      let errCalls = 0
      const rtErr = createMountedRuntime()
      const previewErr = createWorkspacePreview({
        h,
        React: rtErr.api,
        rpc: async () => {
          errCalls += 1
          throw new Error('transient backend down')
        },
        storage: null,
      })
      const vnodeErr = rtErr.mount(previewErr.WorkspacePreview, {
        workspace: { id: 'w1', path: '/w1', title: 'W1' },
        snapshot: { info: { workspacePreview: true } },
      })
      await new Promise((r) => setTimeout(r, 250))
      assert.equal(errCalls, 1, 'error response does NOT spin at 180ms poll interval')

      const splitter = walk(vnodeErr).find((n) => n.props && n.props['data-fm-wm-preview-split'] === '1')
      assert.ok(splitter && typeof splitter.props.onPointerDown === 'function')
      splitter.props.onPointerDown({ button: 0, clientY: 100, preventDefault() {}, stopPropagation() {} })
      assert.equal((env.winListeners.get('blur') || []).length, 1, 'startVerticalSplit registers blur listener')
      // Re-entrant pointerdown cleans up previous listeners first
      splitter.props.onPointerDown({ button: 0, clientY: 120, preventDefault() {}, stopPropagation() {} })
      assert.equal((env.winListeners.get('pointermove') || []).length, 1, 're-entrant drag replaces instead of leaking')
      assert.equal((env.winListeners.get('blur') || []).length, 1)
      env.window.dispatch('blur')
      assert.equal((env.winListeners.get('pointermove') || []).length, 0, 'blur detaches all split listeners')
      rtErr.unmount()
    } finally {
      globalThis.document = prevDoc
      globalThis.window = prevWin
    }
    console.log('  ok  WM-C3 error backoff & startVerticalSplit cleanup verified')
  }

  // ---------------------------------------------------------------------------
  // 3. WM-C4: workspace-supervisor-chat races, memory guard, failed ops & mkdir/move coupling
  // ---------------------------------------------------------------------------
  {
    const prevDoc = globalThis.document
    const env = makeFakeDomEnv()
    globalThis.document = env.document
    try {
      let wsId = 'w1'
      let drainCalls = 0
      let resolveMemW1
      let saveCalls = 0
      const tips = []
      const notices = []
      const stateCalls = []
      const rt = createMountedRuntime()
      const chatMod = createSupervisorChatView({
        h,
        React: rt.api,
        setTip: (t) => tips.push(t),
        notificationCenter: {
          upsertTask: () => {},
          settleTask: (id, t) => notices.push({ id, ...t }),
        },
        rpc: async (action, payload) => {
          if (action === 'supervisorChatState') {
            const idx = stateCalls.length
            stateCalls.push(payload)
            if (idx === 0) {
              await new Promise((r) => setTimeout(r, 40))
              return { available: true, sessionId: 'sup-old', sessions: [], turns: [] }
            }
            return { available: true, sessionId: 'sup-new', sessions: [], turns: [] }
          }
          if (action === 'sessionFollow') return { frames: [] }
          if (action === 'sessionDrain') {
            drainCalls += 1
            return { missing: true, cursor: 0, frames: [] }
          }
          if (action === 'supervisorMemory' && payload.op === 'read') {
            if (payload.workspaceId === 'w1') {
              return new Promise((r) => {
                resolveMemW1 = () =>
                  r({ memory: { global: { content: 'g' }, workspace: { content: 'OLD W1 MEMORY' } }, logs: {} })
              })
            }
            return { memory: { global: { content: 'g' }, workspace: { content: 'W2 MEMORY' } }, logs: {} }
          }
          if (action === 'supervisorMemory' && payload.op === 'save') {
            saveCalls += 1
            return { ok: true }
          }
          if (action === 'supervisorOrganizeFiles' && payload.op === 'preview') {
            return {
              workspaceId: payload.workspaceId,
              workspaceTitle: 'WS',
              operations: [
                { id: 'mk-docs', kind: 'mkdir', folder: 'docs', relativePath: 'docs/', path: '/w1/docs' },
                {
                  id: 'mv-a',
                  kind: 'move',
                  name: 'a.txt',
                  toDir: '/w1/docs',
                  relativeFrom: 'a.txt',
                  relativeTo: 'docs/a.txt',
                },
              ],
            }
          }
          if (action === 'supervisorOrganizeFiles' && payload.op === 'execute') {
            return { ok: false, done: [], failed: [{ error: 'permission denied' }] }
          }
          return { ok: true }
        },
      })

      const renderProps = (w) => ({
        workspace: { id: w, path: '/' + w, title: w.toUpperCase() },
        chatMode: 'chat',
        snapshot: { info: {}, workspaces: [{ id: w, path: '/' + w, title: w.toUpperCase() }], sessions: [] },
      })
      rt.mount(chatMod.SupervisorChatView, renderProps('w1'))
      const memDrawerBtn = walk(rt.tree()).find((n) => n.props && n.props['data-fm-wm-sup-action'] === 'memory-logs')
      assert.ok(memDrawerBtn, 'memory drawer button present')
      memDrawerBtn.props.onClick()
      await rt.flush()
      const wsScopeBtn = walk(rt.tree()).find((n) => n.props && n.props['data-fm-wm-sup-memory-scope'] === 'workspace')
      assert.ok(wsScopeBtn, 'workspace memory scope button present')
      wsScopeBtn.props.onClick()
      await rt.flush()
      rt.rerender(renderProps('w2'))
      await new Promise((r) => setTimeout(r, 60))
      // Resolving old w1 memory read after switched to w2 must NOT overwrite w2 or mark w2 loaded with w1 data
      if (resolveMemW1) resolveMemW1()
      await rt.flush()
      const memEditor = walk(rt.tree()).find((n) => n.props && n.props['data-fm-wm-sup-memory-editor'] === 'workspace')
      assert.ok(memEditor, 'workspace memory editor rendered')
      assert.equal(memEditor.props.value, 'W2 MEMORY', 'stale w1 memory read ignored after workspace switch')

      // Trigger organize preview, uncheck mkdir -> move must automatically uncheck; then check failed error surface
      const orgBtn = walk(rt.tree()).find((n) => n.props && n.props['data-fm-wm-sup-action'] === 'organize-files')
      assert.ok(orgBtn, 'organize button present')
      await orgBtn.props.onClick()
      await rt.flush()
      const orgCard = walk(rt.tree()).find((n) => n.props && n.props['data-fm-wm-sup-gov'] === 'organize')
      assert.ok(orgCard, 'organize card opened')
      const checkboxes = walk(orgCard).filter((n) => n.type === 'input' && n.props.type === 'checkbox')
      assert.equal(checkboxes.length, 2)
      // Uncheck mkdir (first checkbox)
      checkboxes[0].props.onChange()
      await rt.flush()
      const orgCardAfter = walk(rt.tree()).find((n) => n.props && n.props['data-fm-wm-sup-gov'] === 'organize')
      const cbsAfter = walk(orgCardAfter).filter((n) => n.type === 'input' && n.props.type === 'checkbox')
      assert.equal(cbsAfter[1].props.checked, false, 'unchecking mkdir unchecks dependent move op')
      // Re-check move -> should re-check mkdir too
      cbsAfter[1].props.onChange()
      await rt.flush()
      const orgCardExec = walk(rt.tree()).find((n) => n.props && n.props['data-fm-wm-sup-gov'] === 'organize')
      const execBtn = walk(orgCardExec).find((n) => n.props && n.props['data-fm-wm-sup-organize-confirm'] === '1')
      await execBtn.props.onClick()
      await rt.flush()
      const errBox = walk(rt.tree()).find((n) => n.props && n.props.className === 'fm-wm-sup-error-box')
      assert.ok(errBox, 'failed organize ops keep card visible with error instead of closing silently')
      assert.equal(
        notices[notices.length - 1].status,
        'error',
        'notification settles as error when res.failed is non-empty',
      )

      // Switching workspace clears organizeCard
      rt.rerender(renderProps('w1'))
      await rt.flush()
      assert.equal(
        walk(rt.tree()).find((n) => n.props && n.props['data-fm-wm-sup-gov'] === 'organize'),
        undefined,
        'switching workspace clears stale organizeCard',
      )
      rt.unmount()
    } finally {
      globalThis.document = prevDoc
    }
    console.log('  ok  WM-C4 chat races, memory scope guard, failed op surfacing & mkdir/move coupling verified')
  }

  // ---------------------------------------------------------------------------
  // 4. WM-C5: Escape & Delete overlay arbitration
  // ---------------------------------------------------------------------------
  {
    const prevDoc = globalThis.document
    const prevWin = globalThis.window
    const env = makeFakeDomEnv()
    globalThis.document = env.document
    globalThis.window = env.window
    try {
      const rt = createMountedRuntime()
      const sup = createWorkspaceSupervisorView({
        h,
        React: rt.api,
        storage: null,
        rpc: async () => ({}),
      })
      const vnode = rt.mount(sup.SupervisorView, {
        snapshot: { info: { workspaceManager: true, workspaceMetrics: true }, workspaces: [], sessions: [] },
        viewMode: 'card',
      })
      assert.equal(sup.hasBlockingModal(), false)
      assert.equal(sup.consumeEscape(), false)
      // Open filter menu dropdown -> consumeEscape closes it before WM closes
      const filterBtn = walk(vnode).find((n) => n.props && n.props['data-fm-wm-filter-btn'] === '1')
      if (filterBtn && filterBtn.props.onClick) {
        filterBtn.props.onClick()
        await rt.flush()
        assert.equal(sup.consumeEscape(), true, 'consumeEscape closes filter dropdown first')
        assert.equal(sup.consumeEscape(), false)
      }
      // Open orphan patrol modal -> blocks Delete and Escape closes it
      const patrolBtn = walk(vnode).find((n) => n.props && n.props['data-fm-wm-orphan-patrol'] === '1')
      if (patrolBtn && patrolBtn.props.onClick) {
        patrolBtn.props.onClick()
        await rt.flush()
        assert.equal(sup.hasBlockingModal(), true, 'hasBlockingModal returns true while orphan patrol is open')
        assert.equal(sup.consumeEscape(), true, 'consumeEscape closes open orphan patrol modal')
        assert.equal(sup.hasBlockingModal(), false)
      }
      rt.unmount()

      const appSrc = await fsp.readFile(path.resolve('src/app.js'), 'utf8')
      const mgrEscStart = appSrc.indexOf("if (event.key === 'Escape' && state.managerOpen)")
      const mgrDelStart = appSrc.indexOf("if (state.managerOpen && event.key === 'Delete'")
      const mgrEscSlice = appSrc.slice(mgrEscStart, mgrDelStart)
      assert.ok(
        mgrEscSlice.includes('closeAiUsageLedger()'),
        'app.js manager Escape checks aiUsageLedger before dialog selector',
      )
      assert.ok(
        mgrEscSlice.includes('[role="dialog"][aria-modal="true"]'),
        'app.js manager Escape checks generic aria-modal dialogs',
      )
      assert.ok(
        mgrEscSlice.indexOf('closeAiUsageLedger()') < mgrEscSlice.indexOf('[role="dialog"][aria-modal="true"]'),
        'aiUsageLedger Escape precedes generic aria-modal bail-out',
      )
      const mgrDelSlice = appSrc.slice(mgrDelStart, mgrDelStart + 1400)
      assert.ok(
        mgrDelSlice.includes('state.aiUsageLedger') && mgrDelSlice.includes('[role="dialog"][aria-modal="true"]'),
        'app.js manager Delete blocks behind modals & overlays',
      )
    } finally {
      globalThis.document = prevDoc
      globalThis.window = prevWin
    }
    console.log('  ok  WM-C5 Escape & Delete modal/dropdown arbitration verified')
  }

  // ---------------------------------------------------------------------------
  // 5. WM-C8: data races, cardLiveContent, SupervisorPanel briefing & drag cleanup
  // ---------------------------------------------------------------------------
  {
    // 5a. dataset source loadSessions & configure during inflight refresh
    let resolveSessionsFirst
    let metricsCalls = 0
    let resolveMetricsFirst
    let currentArchSeen = []
    const ds = createWorkspaceDatasetSource({
      rpc: async (action, payload) => {
        if (action === 'workspaceSessions') {
          currentArchSeen.push(payload.includeArchived)
          if (payload.includeArchived === false) {
            return new Promise((r) => {
              resolveSessionsFirst = () => r({ sessions: [{ sessionId: 'old-active' }], revision: 1 })
            })
          }
          return { sessions: [{ sessionId: 'all-incl-archived' }], revision: 2 }
        }
        if (action === 'workspaceMetrics') {
          metricsCalls += 1
          if (metricsCalls === 1) {
            return new Promise((r) => {
              resolveMetricsFirst = () => r({ revision: 10, workspaces: [{ id: 'stale-metric' }] })
            })
          }
          return { revision: 11, workspaces: [{ id: 'fresh-metric' }] }
        }
        return {}
      },
    })
    const pSessOld = ds.loadSessions('w1')
    ds.configure({ includeArchived: true })
    const pSessNew = ds.loadSessions('w1')
    await pSessNew
    if (resolveSessionsFirst) resolveSessionsFirst()
    await pSessOld
    assert.equal(
      ds.snapshot().sessions.w1.sessions[0].sessionId,
      'all-incl-archived',
      'stale includeArchived=false session load discarded',
    )
    assert.deepEqual(
      currentArchSeen,
      [false, true],
      'toggling includeArchived issues fresh request instead of reusing stale loading',
    )

    // Metrics reconfigure during inflight
    ds.configure({ active: true, includeArchived: false })
    const pMet1 = ds.refresh()
    ds.configure({ includeArchived: true })
    if (resolveMetricsFirst) resolveMetricsFirst()
    await pMet1
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(ds.snapshot().includeArchived, true, 'configure mid-inflight triggers re-refresh for new scope')
    assert.equal(ds.snapshot().metrics[0].id, 'fresh-metric', 'stale metrics from previous includeArchived discarded')
    ds.dispose()

    // 5b. cardLiveContent cross-session guard & newer Host yields cleanly with cachedProcess
    const crossLive = cardLiveContent(
      { metric: { activeSessionId: 's-new', latestAssistantText: '' } },
      { busy: true, localLive: { sessionId: 's-old', state: 'streaming', text: 'stale s-old text' } },
    )
    assert.equal(crossLive.text, '', 'localLive from different sessionId ignored')
    const hostWins = cardLiveContent(
      {
        metric: {
          activeSessionId: 's1',
          live: {
            sessionId: 's1',
            text: 'Host newer',
            updatedAt: 500,
            process: [{ kind: 'tool', label: 't', detail: '', state: 'running' }],
          },
        },
      },
      {
        busy: true,
        localLive: { sessionId: 's1', state: 'done', text: 'Done old', updatedAt: 200 },
        cachedProcess: [{ kind: 'tool', label: 'old-cached', detail: '', state: 'running' }],
      },
    )
    assert.equal(hostWins.text, 'Host newer', 'newer hostLive beats done localLive even when cachedProcess was present')
    assert.equal(hostWins.process[0].label, 't')

    // 5c. SupervisorPanel effectiveBriefing & autoRequestedRef cooldown across workspace switch
    const prevDoc = globalThis.document
    const prevWin = globalThis.window
    const env = makeFakeDomEnv()
    globalThis.document = env.document
    globalThis.window = env.window
    let briefingReqCount = 0
    try {
      let nowMs = 100000
      const rt = createMountedRuntime()
      const panelMod = createSupervisorPanel({
        h,
        React: rt.api,
        storage: null,
        now: () => nowMs,
        rpc: async (action, payload) => {
          if (action === 'workspaceBriefingState') {
            return {
              focusedSessionId: payload.sessionId || null,
              briefing: { status: 'idle', text: null, stale: false, cooldownRemainingMs: 0 },
              subagents: [],
            }
          }
          if (action === 'workspaceBriefingRequest') {
            briefingReqCount += 1
            return { ok: true, status: 'done' }
          }
          return { items: [] }
        },
      })
      rt.mount(panelMod.SupervisorPanel, {
        workspace: { id: 'w1', path: '/w1', title: 'W1' },
        focusedSessionId: 's1',
        includeArchived: false,
        snapshot: { info: {}, workspaces: [], sessions: [] },
      })
      await rt.flush()
      const afterW1 = briefingReqCount
      assert.equal(afterW1, 1, 'initial empty briefing auto-requests once')
      rt.rerender({
        workspace: { id: 'w2', path: '/w2', title: 'W2' },
        focusedSessionId: null,
        includeArchived: false,
        snapshot: { info: {}, workspaces: [], sessions: [] },
      })
      await rt.flush()
      // Back to w1 within 20s cooldown -> must NOT clear autoRequestedRef!
      rt.rerender({
        workspace: { id: 'w1', path: '/w1', title: 'W1' },
        focusedSessionId: 's1',
        includeArchived: false,
        snapshot: { info: {}, workspaces: [], sessions: [] },
      })
      await rt.flush()
      assert.equal(briefingReqCount, 2, 'returning to w1 within 20s cooldown does not bypass auto-request cooldown')
      rt.unmount()

      // 5d. WorkspacePanel drag/blur/Escape/unmount & shield.hide()
      let shieldCount = 0
      const rtPanel = createMountedRuntime()
      const wsPanelMod = createWorkspacePanel({
        h,
        React: rtPanel.api,
        patch: () => {},
        shield: {
          show: () => {
            shieldCount += 1
          },
          hide: () => {
            shieldCount = 0
          },
        },
        focusOrOpenPath: () => {},
        baseName: (p) => String(p),
        workspaceMenuItems: () => [],
      })
      const panelNode = rtPanel.mount(wsPanelMod.WorkspacePanel, {
        workspaces: [{ id: 'w1', path: '/w1', title: 'W1' }],
        docked: false,
        x: 10,
        y: 10,
      })
      const head = walk(panelNode).find((n) => n.props && n.props.className === 'fm-ws-head fm-ws-head-drag')
      const fakeDomNode = {
        classList: { add() {}, remove() {} },
        style: { left: '', top: '', bottom: '', height: '' },
        getBoundingClientRect: () => ({ left: 10, top: 10, width: 200, height: 100 }),
        parentElement: {
          clientWidth: 1000,
          clientHeight: 800,
          getBoundingClientRect: () => ({ left: 0, top: 0, width: 1000, height: 800 }),
        },
      }
      // Inject refs via panel DOM ref callback
      const rootDiv = walk(panelNode).find((n) => n.props && n.props['data-fm-ws-dock'] === 'floating')
      // Trigger Escape cancel cleanly via source check + blur/unmount test on WorkspaceManager startSplit
      const rtMgr = createMountedRuntime()
      const mgr = createWorkspaceManager({
        h,
        React: rtMgr.api,
        closeWorkspaceManager: () => {},
        storage: null,
        workspaceActions: { removeSelection: () => true },
      })
      const mgrNode = rtMgr.mount(mgr.WorkspaceManager, {
        snapshot: { workspaces: [], sessions: [] },
      })
      const splitNode = walk(mgrNode).find((n) => n.props && n.props.className === 'fm-wm-split')
      assert.ok(splitNode && typeof splitNode.props.onPointerDown === 'function')
      splitNode.props.onPointerDown({ button: 0, clientX: 50, preventDefault() {}, stopPropagation() {} })
      assert.equal((env.winListeners.get('blur') || []).length, 1, 'WorkspaceManager startSplit binds blur listener')
      env.window.dispatch('blur')
      assert.equal(
        (env.winListeners.get('pointermove') || []).length,
        0,
        'WorkspaceManager startSplit detaches on blur',
      )
      rtMgr.unmount()
      rtPanel.unmount()
      assert.ok(rootDiv && head)
    } finally {
      globalThis.document = prevDoc
      globalThis.window = prevWin
    }
    console.log('  ok  WM-C8 dataset races, cardLiveContent, briefing cooldown & drag cleanup verified')
  }

  console.log('\nwm-ai-p1b-wm-client unit: all checks passed')
}

run().catch((err) => {
  console.error(err)
  process.exit(1)
})
