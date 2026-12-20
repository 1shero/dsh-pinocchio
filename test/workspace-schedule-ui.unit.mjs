// Unit tests for Workspace Schedule UI components (Task 8) using minimal fake-React tree walker.
import assert from 'node:assert/strict'
import { DEFAULT_WORKSPACE_SCHEDULE_UI } from '../src/supervisor/workspace-schedule-state.js'
import { createWorkspaceScheduleView } from '../src/supervisor/workspace-schedule-view.js'
import { createWorkspaceManager } from '../src/supervisor/workspace-manager.js'
import { detectScheduleColorTheme, useSlidingThumb } from '../src/supervisor/workspace-schedule-kit.js'
import { createScheduleSettingsModal } from '../src/supervisor/workspace-schedule-settings-modal.js'
import { SUPERVISOR_CSS } from '../src/ui/styles-supervisor.js'
import { LIGHT_THEME_CSS } from '../src/ui/styles-light.js'

let passed = 0
const failures = []

async function run(name, fn) {
  try {
    await fn()
    passed += 1
  } catch (err) {
    failures.push(`${name}: ${err && err.stack ? err.stack : String(err)}`)
  }
}

const h = (type, props, ...children) => ({
  type,
  props: props || {},
  children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
})

function createFakeReact() {
  let stateIdx = 0
  let refIdx = 0
  const state = []
  const refs = []
  const cleanups = []
  return {
    api: {
      useState(initial) {
        const at = stateIdx
        stateIdx += 1
        if (!(at in state)) state[at] = typeof initial === 'function' ? initial() : initial
        return [
          state[at],
          (next) => {
            state[at] = typeof next === 'function' ? next(state[at]) : next
          },
        ]
      },
      useRef(initial) {
        const at = refIdx
        refIdx += 1
        if (!(at in refs)) refs[at] = { current: initial }
        return refs[at]
      },
      useMemo(factory) {
        return factory()
      },
      useCallback(fn) {
        return fn
      },
      useEffect(fn) {
        const c = fn()
        if (typeof c === 'function') cleanups.push(c)
      },
      useLayoutEffect(fn) {
        const c = fn()
        if (typeof c === 'function') cleanups.push(c)
      },
    },
    reset() {
      stateIdx = 0
      refIdx = 0
    },
    dispose() {
      while (cleanups.length) {
        const c = cleanups.pop()
        try {
          c()
        } catch {
          /* ignore */
        }
      }
    },
  }
}

function expandTree(node, subReactPool) {
  if (!node || typeof node !== 'object') return node
  if (typeof node.type === 'function') {
    const key = node.type.name || 'anon'
    if (!subReactPool.has(key)) subReactPool.set(key, createFakeReact())
    const rendered = node.type(node.props)
    return expandTree(rendered, subReactPool)
  }
  return {
    type: node.type,
    props: node.props || {},
    children: (node.children || []).map((c) => expandTree(c, subReactPool)),
  }
}

function walk(node, out = []) {
  if (!node || typeof node !== 'object') return out
  out.push(node)
  for (const child of node.children || []) walk(child, out)
  return out
}

function textOf(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  return (node.children || []).map(textOf).join('')
}

function hasClass(node, cls) {
  const cn = String((node && node.props && node.props.className) || '')
  return cn.split(/\s+/).includes(cls)
}

function localTs(isoLocal) {
  // Construct local wall-clock epoch ms in the runner's timezone so fixtures match
  // WorkspaceScheduleView's local Date(now()) calculations on any TZ (e.g. UTC on CI).
  const [datePart, timePart = '00:00:00'] = String(isoLocal).split('T')
  const [y, mo, d] = datePart.split('-').map(Number)
  const [hh = 0, mm = 0, ss = 0] = timePart.split(':').map(Number)
  return new Date(y, mo - 1, d, hh, mm, ss, 0).getTime()
}

const sampleFixture = {
  ok: true,
  available: true,
  partial: false,
  syncedCount: 3,
  totalCandidates: 3,
  revision: 1,
  workspaces: [
    { id: 'w1', path: 'D:\\demo-repo', name: 'dsh-pinocchio', createdAt: 1700000000000, updatedAt: 1700005000000 },
    { id: 'w2', path: 'D:\\docs', name: 'design-notes', createdAt: 1700000000000, updatedAt: 1700004000000 },
    { id: 'w3', path: 'D:\\idle', name: 'archived-repo', createdAt: 1690000000000, updatedAt: 1690001000000 },
  ],
  blocks: [
    {
      id: 'b-main',
      groupKey: 's1:phase:p1',
      kind: 'phase',
      workspaceId: 'w1',
      workspaceName: 'dsh-pinocchio',
      workspacePath: 'D:\\demo-repo',
      sessionId: 's1',
      sessionTitle: '工作日程 V1 开发',
      archived: false,
      isLive: false,
      isSidechat: false,
      isSubagent: false,
      forkInfo: null,
      phaseId: 'p1',
      phaseType: 'implement',
      title: '完成 Fantastical 平铺卡片',
      snippet: '实现 0px 方角事件块与窄卡容器查询',
      date: '2026-12-13',
      startTs: localTs('2026-12-13T10:00:00'),
      endTs: localTs('2026-12-13T11:30:00'),
      startMin: 600,
      endMin: 690,
      durationMin: 90,
      turnCount: 4,
      firstTurn: 1,
      firstSeq: 10,
      startSeq: 9,
      endSeq: 40,
      fileCount: 3,
      partIdx: 1,
      partTotal: 1,
      isShort: false,
    },
    {
      id: 'b-overlap-arch',
      groupKey: 's2:raw:1',
      kind: 'raw',
      workspaceId: 'w2',
      workspaceName: 'design-notes',
      workspacePath: 'D:\\docs',
      sessionId: 's2',
      sessionTitle: '已归档文档评审',
      archived: true,
      isLive: false,
      isSidechat: false,
      isSubagent: false,
      forkInfo: null,
      phaseId: null,
      phaseType: 'none',
      title: '评审日程交互细节并定稿',
      snippet: '已确认 42px 双行最小高度与无空隙侧栏',
      date: '2026-12-13',
      startTs: localTs('2026-12-13T11:00:00'),
      endTs: localTs('2026-12-13T11:45:00'),
      startMin: 660,
      endMin: 705,
      durationMin: 45,
      turnCount: 2,
      messageCount: 2,
      messages: [
        {
          index: 1,
          turn: 1,
          endTurn: 1,
          turnSpan: 1,
          seq: 5,
          startSeq: 4,
          endSeq: 5,
          startTs: localTs('2026-12-13T11:00:00'),
          endTs: localTs('2026-12-13T11:20:00'),
          startMin: 660,
          endMin: 680,
          triggerKind: 'human',
          userPreview: '评审日程交互细节并定稿',
          replyPreview: '已确认 42px 双行最小高度',
          files: ['docs/spec.md'],
        },
        {
          index: 2,
          turn: 2,
          endTurn: 2,
          turnSpan: 1,
          seq: 12,
          startSeq: 9,
          endSeq: 12,
          startTs: localTs('2026-12-13T11:25:00'),
          endTs: localTs('2026-12-13T11:45:00'),
          startMin: 685,
          endMin: 705,
          triggerKind: 'cron',
          isScheduled: true,
          userPreview: '检查归档脚本状态',
          replyPreview: '脚本正常',
          files: [],
        },
      ],
      files: ['docs/spec.md'],
      firstTurn: 1,
      firstSeq: 5,
      startSeq: 4,
      endSeq: 12,
      fileCount: 1,
      partIdx: 1,
      partTotal: 1,
      isShort: false,
    },
    {
      id: 'b-night',
      groupKey: 's3:raw:1',
      kind: 'raw',
      workspaceId: 'w1',
      workspaceName: 'dsh-pinocchio',
      workspacePath: 'D:\\demo-repo',
      sessionId: 's3',
      sessionTitle: '深夜构建脚本',
      archived: false,
      isLive: false,
      isSidechat: true,
      isSubagent: false,
      forkInfo: { parentSessionId: 's1', parentTitle: '工作日程 V1 开发', forkAtSeq: 10 },
      phaseId: null,
      phaseType: 'none',
      title: '排查午夜构建超时问题',
      snippet: '调整打包预算参数',
      date: '2026-12-13',
      startTs: localTs('2026-12-13T22:10:00'),
      endTs: localTs('2026-12-13T22:40:00'),
      startMin: 1330,
      endMin: 1360,
      durationMin: 30,
      turnCount: 1,
      firstTurn: 1,
      firstSeq: 20,
      startSeq: 19,
      endSeq: 20,
      fileCount: 0,
      partIdx: 1,
      partTotal: 1,
      isShort: false,
    },
  ],
  monthPips: {
    '2026-12-13': [
      { workspaceId: 'w1', phaseType: 'implement' },
      { workspaceId: 'w2', phaseType: 'none' },
    ],
  },
}

await run(
  'toolbar omits inline parallel text, keeps tooltip breakdown & .fm-sched-net-lbl; sidebar renders mini-month, agenda & dock',
  async () => {
    const fakeReact = createFakeReact()
    const view = createWorkspaceScheduleView({
      h,
      React: fakeReact.api,
      rpc: null,
      now: () => localTs('2026-12-13T15:54:00'),
    })
    const ui = Object.assign({}, DEFAULT_WORKSPACE_SCHEDULE_UI, { sideTab: 'agenda' })
    fakeReact.reset()
    const tree = expandTree(
      view.WorkspaceScheduleView({
        snapshot: { scheduleFixture: sampleFixture },
        theme: 'glass',
        scheduleUi: ui,
        onUpdateScheduleUi: () => {},
      }),
      new Map(),
    )
    const nodes = walk(tree)

    // Toolbar net stat: no inline '· 并行', tooltip has breakdown, label wrapped in .fm-sched-net-lbl
    const netStat = nodes.find((n) => hasClass(n, 'fm-sched-net-stat'))
    assert.ok(netStat, 'must render .fm-sched-net-stat')
    assert.equal(textOf(netStat).includes('并行'), false, 'toolbar must NOT display inline 并行 text')
    assert.ok(String(netStat.props.title || '').includes('并行'), 'tooltip must retain parallel breakdown')
    assert.ok(
      nodes.some((n) => hasClass(n, 'fm-sched-net-lbl') && textOf(n).includes('净投入')),
      'must wrap 净投入 in .fm-sched-net-lbl',
    )

    // Mini-month coral-red year, range capsule, focus circle, agenda sticky header, bottom dock
    assert.ok(nodes.some((n) => hasClass(n, 'fm-sched-mini-year') && textOf(n) === '2026'))
    assert.ok(nodes.some((n) => hasClass(n, 'fm-sched-mini-day') && hasClass(n, 'range-start')))
    assert.ok(nodes.some((n) => hasClass(n, 'fm-sched-mini-day') && hasClass(n, 'is-focused')))
    assert.ok(nodes.some((n) => hasClass(n, 'fm-sched-agenda-head') && textOf(n).includes('今天')))
    assert.ok(
      nodes.some((n) => hasClass(n, 'fm-sched-dock') && textOf(n).includes('清单') && textOf(n).includes('筛选')),
    )

    // Flat event cards: turn badge omitted by default, end-time wrapped in .fm-sched-ev-time-end, night banner shown
    assert.ok(nodes.some((n) => hasClass(n, 'fm-sched-ev')))
    assert.equal(
      nodes.some((n) => hasClass(n, 'fm-sched-ev-turn-pill')),
      false,
      'showTurnBadge defaults to false',
    )
    assert.ok(
      nodes.some((n) => hasClass(n, 'fm-sched-ev-time-end')),
      'end time must be wrapped in .fm-sched-ev-time-end',
    )
    assert.ok(
      nodes.some((n) => hasClass(n, 'fm-sched-now-lbl')),
      'flat red gutter now label must render on today',
    )
    assert.ok(
      nodes.some((n) => hasClass(n, 'fm-sched-night-banner')),
      'night banner must appear when blocks fall outside 08-20',
    )

    fakeReact.dispose()
  },
)

await run(
  'filter tab shows sort icon, active-only workspaces by default (w1 & w2, hiding idle w3), and showMessageBadge controls N条 pill',
  async () => {
    const fakeReact = createFakeReact()
    const view = createWorkspaceScheduleView({
      h,
      React: fakeReact.api,
      rpc: null,
      now: () => localTs('2026-12-13T15:54:00'),
    })
    const ui = Object.assign({}, DEFAULT_WORKSPACE_SCHEDULE_UI, {
      sideTab: 'filter',
      wsShowAll: false,
      showMessageBadge: true,
    })
    fakeReact.reset()
    const tree = expandTree(
      view.WorkspaceScheduleView({
        snapshot: { scheduleFixture: sampleFixture },
        theme: 'solid',
        scheduleUi: ui,
        onUpdateScheduleUi: () => {},
      }),
      new Map(),
    )
    const nodes = walk(tree)

    assert.ok(
      nodes.some((n) => n.props['aria-label'] === '排序工作区'),
      'must render monochrome sort icon button',
    )
    assert.ok(nodes.some((n) => n.props['data-fm-sched-action'] === 'ws-show-all' && textOf(n).includes('显示全部')))
    const wsRows = nodes.filter((n) => hasClass(n, 'fm-sched-ws-row'))
    assert.equal(wsRows.length, 2, 'wsShowAll=false must show only active workspaces w1 & w2')
    assert.equal(
      wsRows.some((r) => textOf(r).includes('archived-repo')),
      false,
      'idle w3 must be hidden when wsShowAll=false',
    )
    assert.ok(
      nodes.some((n) => hasClass(n, 'fm-sched-ev-count-pill') && textOf(n).includes('2条')),
      'showMessageBadge=true must render message count pill on multi-message blocks',
    )

    // Turning off showMessageBadge hides the pill
    fakeReact.reset()
    const treeNoBadge = expandTree(
      view.WorkspaceScheduleView({
        snapshot: { scheduleFixture: sampleFixture },
        theme: 'solid',
        scheduleUi: Object.assign({}, ui, { showMessageBadge: false }),
        onUpdateScheduleUi: () => {},
      }),
      new Map(),
    )
    assert.equal(
      walk(treeNoBadge).some((n) => hasClass(n, 'fm-sched-ev-count-pill')),
      false,
      'showMessageBadge=false must hide message count pill',
    )

    fakeReact.dispose()
  },
)

await run(
  'clicking block opens directional detail popover (no close ×, chaptering allowTailCap, true archive) and consumeEscape closes in priority order',
  async () => {
    const fakeReact = createFakeReact()
    const rpcCalls = []
    const archiveCalls = []
    const unarchiveCalls = []
    const view = createWorkspaceScheduleView({
      h,
      React: fakeReact.api,
      rpc: async (action, payload) => {
        rpcCalls.push({ action, payload })
        if (action === 'workspaceScheduleDetail') {
          return {
            ok: true,
            session: { id: payload.sessionId, title: '已归档文档评审', archived: true, totalTurns: 60 },
            phase: null,
            turns: [
              {
                seq: 5,
                turn: 1,
                startTs: 0,
                endTs: 0,
                userText: '评审交互细节',
                replyPreview: '确认方案',
                hasTurnSummary: false,
                isInFlight: false,
                files: ['doc.md'],
              },
            ],
            files: ['doc.md'],
          }
        }
        if (action === 'aiPhaseOrganizeHistory') return { ok: true, job: { status: 'done', addedCount: 1 } }
        return { ok: true }
      },
      now: () => localTs('2026-12-13T15:54:00'),
    })

    const renderWithProps = () => {
      fakeReact.reset()
      return expandTree(
        view.WorkspaceScheduleView({
          snapshot: { scheduleFixture: sampleFixture },
          theme: 'glass',
          scheduleUi: DEFAULT_WORKSPACE_SCHEDULE_UI,
          onUpdateScheduleUi: () => {},
          onArchiveSession: (sid) => archiveCalls.push(sid),
          onUnarchiveSession: (sid) => unarchiveCalls.push(sid),
        }),
        new Map(),
      )
    }

    // Click archived raw block b-overlap-arch
    let tree = renderWithProps()
    const archCard = walk(tree).find((n) => n.props['data-fm-sched-block-id'] === 'b-overlap-arch')
    assert.ok(archCard)
    archCard.props.onClick({
      stopPropagation() {},
      clientX: 200,
      currentTarget: { getBoundingClientRect: () => ({ left: 100, right: 280, top: 120, bottom: 180 }) },
    })

    // Re-render to inspect open detail popover
    tree = renderWithProps()
    const nodes = walk(tree)
    const pop = nodes.find((n) => hasClass(n, 'fm-sched-detail-pop'))
    assert.ok(pop, 'detail popover must open on block click')
    assert.equal(
      nodes.some((n) => n.props['data-fm-sched-action'] === 'close-detail'),
      false,
      'popover must NOT have top-right close × button',
    )
    assert.ok(
      nodes.some((n) => hasClass(n, 'fm-sched-pop-caret')),
      'popover must render directional caret',
    )
    assert.ok(
      nodes.some((n) => hasClass(n, 'fm-sched-kv-grid')),
      'popover must render 2-column Fantastical metadata table',
    )

    // Trigger chaptering on archived block -> passes allowTailCap: true
    const orgBtn = nodes.find((n) => n.props['data-fm-sched-action'] === 'organize-phases')
    assert.ok(orgBtn, 'ordinary archived block must show 为此会话划分章节')
    orgBtn.props.onClick()
    await new Promise((r) => setTimeout(r, 5))
    const orgCall = rpcCalls.find((c) => c.action === 'aiPhaseOrganizeHistory')
    assert.ok(orgCall && orgCall.payload.allowTailCap === true, 'archived session must pass allowTailCap: true')

    // Trigger unarchive button on archived block -> calls true onUnarchiveSession
    const unarchBtn = nodes.find((n) => n.props['data-fm-sched-action'] === 'unarchive-session')
    assert.ok(unarchBtn)
    unarchBtn.props.onClick()
    assert.deepEqual(unarchiveCalls, ['s2'])

    // Open Options popover -> verify includeInternal toggle exists & first consumeEscape closes options, second closes detail, third returns false
    const optsBtn = nodes.find((n) => n.props['data-fm-sched-action'] === 'options')
    optsBtn.props.onClick()
    tree = renderWithProps()
    assert.ok(textOf(tree).includes('包含内部 Agent 会话'), 'options popover must include 包含内部 Agent 会话 toggle')
    assert.equal(view.consumeEscape(), true, '1st Escape closes options popover')
    tree = renderWithProps()
    assert.ok(
      walk(tree).some((n) => hasClass(n, 'fm-sched-detail-pop')),
      'detail popover stays open after closing options',
    )
    assert.equal(view.consumeEscape(), true, '2nd Escape closes detail popover')
    tree = renderWithProps()
    assert.equal(
      walk(tree).some((n) => hasClass(n, 'fm-sched-detail-pop')),
      false,
    )
    assert.equal(view.consumeEscape(), false, '3rd Escape bubbles to shell')

    // Sidechat block (22:10 night block clicked from agenda list) hides 为此会话划分章节
    const scAgenda = walk(tree).find((n) => n.props['data-fm-sched-agenda-id'] === 'b-night')
    assert.ok(scAgenda, 'night sidechat block must appear in sidebar agenda list')
    scAgenda.props.onClick({
      stopPropagation() {},
      clientX: 200,
      currentTarget: { getBoundingClientRect: () => ({ left: 100, right: 280, top: 120, bottom: 180 }) },
    })
    tree = renderWithProps()
    assert.ok(
      walk(tree).some((n) => hasClass(n, 'fm-sched-detail-pop')),
      'clicking agenda item must open detail popover',
    )
    assert.equal(
      walk(tree).some((n) => n.props['data-fm-sched-action'] === 'organize-phases'),
      false,
      'sidechat must hide chaptering CTA',
    )

    fakeReact.dispose()
  },
)

await run('disabled RPC response renders clean degraded notice without throwing', async () => {
  const fakeReact = createFakeReact()
  const view = createWorkspaceScheduleView({
    h,
    React: fakeReact.api,
    rpc: null,
    now: () => localTs('2026-12-13T15:54:00'),
  })
  fakeReact.reset()
  const tree = expandTree(
    view.WorkspaceScheduleView({
      snapshot: {
        scheduleFixture: { ok: true, available: false, disabled: true, blocks: [], workspaces: [], monthPips: {} },
      },
      theme: 'glass',
      scheduleUi: DEFAULT_WORKSPACE_SCHEDULE_UI,
      onUpdateScheduleUi: () => {},
    }),
    new Map(),
  )
  const nodes = walk(tree)
  assert.ok(
    nodes.some((n) => hasClass(n, 'fm-sched-disabled')),
    'must render clean degraded notice when component disabled',
  )
  fakeReact.dispose()
})

await run(
  'Task 9 shell integration: mode switch, independent left collapse, amber pending badge & pending tab jump',
  async () => {
    const fakeReact = createFakeReact()
    const storeMem = {}
    const storage = {
      getItem: (k) => (Object.hasOwn(storeMem, k) ? storeMem[k] : null),
      setItem: (k, v) => {
        storeMem[k] = String(v)
      },
    }
    const wm = createWorkspaceManager({
      h,
      React: fakeReact.api,
      closeWorkspaceManager: () => {},
      focusOrOpenPath: () => {},
      rpc: null,
      storage,
    })
    const snap = {
      info: { workspaceManager: true, workspaceMetrics: true },
      workspaces: [{ id: 'w1', path: 'D:\\a', title: 'A', sessionIds: ['s1'] }],
      sessions: [{ sessionId: 's1', cwd: 'D:\\a', running: false, updatedAt: 10 }],
      globalNativePending: [{ id: 'p1', sessionId: 's1', kind: 'approval', title: '确认执行命令' }],
      scheduleFixture: sampleFixture,
    }
    const renderShell = () => {
      fakeReact.reset()
      return wm.WorkspaceManager({ snapshot: snap, renderSlot: (n, p, opts) => opts.fallback })
    }

    // Default mount is 'workspaces' with 3 columns
    let tree = renderShell()
    let nodes = walk(tree)
    assert.deepEqual(
      nodes.filter((n) => n.props['data-fm-wm-col']).map((n) => n.props['data-fm-wm-col']),
      ['left', 'center', 'right'],
    )

    // Switch to 'schedule' mode -> mounts schedule column, hides center/right workspace slots
    const schedBtn = nodes.find((n) => n.props['data-fm-wm-surface'] === 'schedule')
    assert.ok(schedBtn, 'topbar must render [工作日程] surface mode button')
    schedBtn.props.onClick()
    tree = renderShell()
    nodes = walk(tree)
    assert.deepEqual(
      nodes.filter((n) => n.props['data-fm-wm-col']).map((n) => n.props['data-fm-wm-col']),
      ['left', 'schedule'],
    )
    assert.equal(
      nodes.some((n) => n.props['data-fm-wm-action'] === 'reset-widths'),
      false,
      'reset-widths hidden in schedule mode',
    )

    // Collapse Left AI Supervisor in schedule mode -> hides left column & displays amber pending badge
    const leftToggle = nodes.find((n) => n.props['data-fm-wm-action'] === 'toggle-left-sup')
    assert.ok(leftToggle, 'topbar must render left AI supervisor toggle button')
    leftToggle.props.onClick()
    tree = renderShell()
    nodes = walk(tree)
    assert.deepEqual(
      nodes.filter((n) => n.props['data-fm-wm-col']).map((n) => n.props['data-fm-wm-col']),
      ['schedule'],
      'collapsing left in schedule mode leaves full-width schedule column',
    )
    assert.ok(
      nodes.some((n) => hasClass(n, 'fm-wm-pending-badge') && textOf(n).includes('1')),
      'collapsed toggle must display amber pending badge',
    )

    // Switching back to 'workspaces' keeps left column EXPANDED (independent leftCollapsedByMode memory!)
    const wsBtn = nodes.find((n) => n.props['data-fm-wm-surface'] === 'workspaces')
    wsBtn.props.onClick()
    tree = renderShell()
    nodes = walk(tree)
    assert.deepEqual(
      nodes.filter((n) => n.props['data-fm-wm-col']).map((n) => n.props['data-fm-wm-col']),
      ['left', 'center', 'right'],
      'workspaces mode retains independent expanded left column',
    )

    // Return to 'schedule' (still collapsed) and click collapsed toggle with active pending -> expands AND dispatches requestedTabEvent='pending'
    nodes.find((n) => n.props['data-fm-wm-surface'] === 'schedule').props.onClick()
    tree = renderShell()
    nodes = walk(tree)
    nodes.find((n) => n.props['data-fm-wm-action'] === 'toggle-left-sup').props.onClick()
    tree = renderShell()
    nodes = walk(tree)
    assert.deepEqual(
      nodes.filter((n) => n.props['data-fm-wm-col']).map((n) => n.props['data-fm-wm-col']),
      ['left', 'schedule'],
    )
    const leftWrap = nodes.find((n) => n.props['data-fm-wm-left'] === '1')
    const supPanelEl = leftWrap && leftWrap.children.find((c) => c && typeof c.type === 'function')
    assert.ok(
      supPanelEl && supPanelEl.props.requestedTabEvent && supPanelEl.props.requestedTabEvent.tab === 'pending',
      'expanding with pending must jump left panel to pending tab',
    )

    fakeReact.dispose()
  },
)

await run(
  'Task 9 CSS guards: zero backdrop-filter inside .fm-sched-*, flat 0px cards, @container, hidden agenda scrollbar & 8 mineral swatches in dark & light',
  async () => {
    const schedLinesDark = SUPERVISOR_CSS.split('\n').filter((line) => line.includes('.fm-sched-'))
    const schedLinesLight = LIGHT_THEME_CSS.split('\n').filter((line) => line.includes('.fm-sched-'))
    assert.ok(schedLinesDark.length > 20, 'SUPERVISOR_CSS must contain .fm-sched-* rules')
    assert.ok(schedLinesLight.length > 5, 'LIGHT_THEME_CSS must contain light .fm-sched-* overrides')

    // ZERO backdrop-filter inside any .fm-sched-* CSS rule (pitfalls.md #24)
    for (const line of schedLinesDark.concat(schedLinesLight)) {
      assert.equal(/backdrop-filter/i.test(line), false, `nested backdrop-filter forbidden in schedule CSS: ${line}`)
    }

    assert.ok(SUPERVISOR_CSS.includes('@container evcard'), 'must include @container evcard narrow card cascade')
    assert.ok(
      SUPERVISOR_CSS.includes('@container fmschedbarleft'),
      'must include @container fmschedbarleft net-label cascade',
    )
    assert.ok(
      SUPERVISOR_CSS.includes('scrollbar-width:none') || SUPERVISOR_CSS.includes('scrollbar-width: none'),
      'must hide agenda scrollbar',
    )
    assert.ok(
      SUPERVISOR_CSS.includes('.fm-sched-ev{') && SUPERVISOR_CSS.includes('border-radius:0'),
      'event cards must be flat 0px square',
    )
    assert.ok(
      SUPERVISOR_CSS.includes('.fm-sched-stage,.fm-sched-stage *') &&
        /\.fm-sched-ev\{[^}]*box-sizing:border-box/.test(SUPERVISOR_CSS) &&
        /\.fm-sched-day-col\{[^}]*clip-path:inset\([^)]*\s0\s/.test(SUPERVISOR_CSS),
      'schedule stage/cards must use border-box and clip day-column right edge at 0px divider to prevent cross-column bleed',
    )

    const swatches = ['teal', 'ochre', 'indigo', 'terracotta', 'moss', 'plum', 'umber', 'steel']
    for (const sw of swatches) {
      assert.ok(SUPERVISOR_CSS.includes(`--fm-sched-ws-${sw}:`), `dark theme missing --fm-sched-ws-${sw}`)
      assert.ok(LIGHT_THEME_CSS.includes(`--fm-sched-ws-${sw}:`), `light theme missing --fm-sched-ws-${sw}`)
    }
  },
)

await run(
  'Review Critical #2 & Important #3/#4/#5/#8/#12: agenda click stops propagation, archive flips in-place, half-line offset +10px, 3 max mini pips, raw->phase upgrade keeps popover alive',
  async () => {
    const fakeReact = createFakeReact()
    const view = createWorkspaceScheduleView({
      h,
      React: fakeReact.api,
      rpc: async (action, payload) => {
        if (action === 'workspaceScheduleDetail') {
          return {
            ok: true,
            session: { id: payload.sessionId, title: '已归档文档评审', archived: true, totalTurns: 4 },
            phase: null,
            turns: [
              {
                seq: 5,
                turn: 1,
                startTs: 0,
                endTs: 0,
                userText: '评审交互细节',
                replyPreview: '确认方案',
                hasTurnSummary: false,
                isInFlight: false,
                files: [],
              },
            ],
            files: [],
          }
        }
        return { ok: true }
      },
      now: () => localTs('2026-12-13T15:54:00'),
    })

    let curFixture = sampleFixture
    const renderNow = () => {
      fakeReact.reset()
      return expandTree(
        view.WorkspaceScheduleView({
          snapshot: { scheduleFixture: curFixture },
          theme: 'glass',
          scheduleUi: DEFAULT_WORKSPACE_SCHEDULE_UI,
          onUpdateScheduleUi: () => {},
          onUnarchiveSession: () => {},
        }),
        new Map(),
      )
    }

    let tree = renderNow()
    let nodes = walk(tree)

    // Minor #8: half-line offset must include +10px padding-top (first half line at 10 + 33 = 43px, not 33px)
    const firstHalf = nodes.find((n) => hasClass(n, 'fm-sched-half-line'))
    assert.ok(
      firstHalf && firstHalf.props.style.top === '43px',
      `expected first half line at 43px, got ${firstHalf && firstHalf.props.style.top}`,
    )

    // Critical #2: clicking agenda item calls stopPropagation so open popover switches instead of dismissing
    const ag1 = nodes.find((n) => n.props['data-fm-sched-agenda-id'] === 'b-main')
    let stopped = false
    ag1.props.onClick({
      stopPropagation() {
        stopped = true
      },
      clientX: 100,
      currentTarget: { getBoundingClientRect: () => ({ left: 20, right: 200, top: 200, bottom: 240 }) },
    })
    assert.equal(stopped, true, 'agenda item click must call ev.stopPropagation()')

    tree = renderNow()
    nodes = walk(tree)
    const ag2 = nodes.find((n) => n.props['data-fm-sched-agenda-id'] === 'b-overlap-arch')
    ag2.props.onClick({
      stopPropagation() {},
      clientX: 100,
      currentTarget: { getBoundingClientRect: () => ({ left: 20, right: 200, top: 250, bottom: 290 }) },
    })
    await new Promise((r) => setTimeout(r, 10))
    tree = renderNow()
    nodes = walk(tree)
    assert.ok(
      nodes.some((n) => hasClass(n, 'fm-sched-detail-pop') && textOf(n).includes('评审日程交互细节')),
      'clicking 2nd agenda item switches popover',
    )

    // Important #3: clicking 取消归档 immediately flips button to 归档 in-place
    const unarchBtn = nodes.find((n) => n.props['data-fm-sched-action'] === 'unarchive-session')
    assert.ok(unarchBtn)
    unarchBtn.props.onClick()
    await new Promise((r) => setTimeout(r, 10))
    tree = renderNow()
    nodes = walk(tree)
    assert.ok(
      nodes.some((n) => n.props['data-fm-sched-action'] === 'archive-session'),
      'after unarchive, popover button must flip to 归档 immediately',
    )

    // Important #3: when raw block upgrades to a phase block (different id, same sessionId/seq span), popover stays bound cleanly
    curFixture = Object.assign({}, sampleFixture, {
      blocks: sampleFixture.blocks.map((b) =>
        b.id === 'b-overlap-arch'
          ? Object.assign({}, b, {
              id: 's2:phase:ph-new:p1',
              kind: 'phase',
              phaseId: 'ph-new',
              phaseType: 'polish',
              title: '升级后的章节标题',
            })
          : b,
      ),
    })
    tree = renderNow()
    nodes = walk(tree)
    assert.ok(
      nodes.some((n) => hasClass(n, 'fm-sched-detail-pop') && textOf(n).includes('升级后的章节标题')),
      'raw->phase id change must re-bind open popover',
    )

    fakeReact.dispose()
  },
)

await run(
  'Bugfix: agenda downward scroll crosses into next month without stalling, mini-next aligns to target month, and cross-month click scrolls after new month commits',
  async () => {
    const fakeReact = createFakeReact()
    let nowTs = localTs('2026-10-11T10:00:00')
    const view = createWorkspaceScheduleView({
      h,
      React: fakeReact.api,
      rpc: null,
      now: () => nowTs,
    })
    let ui = Object.assign({}, DEFAULT_WORKSPACE_SCHEDULE_UI, {
      surfaceMode: 'schedule',
      span: '3day',
      sideTab: 'agenda',
    })
    const renderNow = () => {
      fakeReact.reset()
      return expandTree(
        view.WorkspaceScheduleView({
          snapshot: { scheduleFixture: { ok: true, available: true, blocks: [], workspaces: [], monthPips: {} } },
          theme: 'light',
          scheduleUi: ui,
          onUpdateScheduleUi: (next) => {
            ui = next
          },
        }),
        new Map(),
      )
    }

    const makeScrollContainer = (tree) => {
      const dayNodes = walk(tree).filter((n) => n.props['data-fm-sched-date'])
      const mockGroups = dayNodes.map((n, idx) => ({
        offsetTop: idx * 54,
        getAttribute: (k) => (k === 'data-fm-sched-date' ? n.props['data-fm-sched-date'] : null),
      }))
      const container = {
        scrollTop: 0,
        querySelector: (sel) => {
          const m = /data-fm-sched-date="([^"]+)"/.exec(sel)
          if (!m) return null
          return mockGroups.find((g) => g.getAttribute('data-fm-sched-date') === m[1]) || null
        },
        querySelectorAll: () => mockGroups,
      }
      return { container, mockGroups, dayNodes }
    }

    let tree = renderNow()
    let nodes = walk(tree)
    let scrollElNode = nodes.find((n) => hasClass(n, 'fm-sched-agenda-scroll'))
    assert.ok(scrollElNode, 'agenda scroll element must render')

    // 1. October 2026 agenda must extend >= 35 days past Oct 31 so downward scroll never hits bottom at 10/29
    const octDom = makeScrollContainer(tree)
    const octAgendaDates = octDom.dayNodes.map((n) => n.props['data-fm-sched-date'])
    assert.ok(
      octAgendaDates.includes('2026-11-28') && octAgendaDates.includes('2026-12-01'),
      `October agenda must buffer past 11/28 & 12/01, ended at ${octAgendaDates[octAgendaDates.length - 1]}`,
    )

    // Simulate scrolling DOWN past 10/31 onto 2026-11-01 (+12px subOffset)
    scrollElNode.props.ref.current = octDom.container
    nowTs += 1000
    const octNov1 = octDom.container.querySelector('[data-fm-sched-date="2026-11-01"]')
    assert.ok(octNov1)
    octDom.container.scrollTop = octNov1.offsetTop + 12
    scrollElNode.props.onScroll({ currentTarget: octDom.container })

    // Next render commits November (11月) and preserves subOffset (+12px) against November's DOM
    tree = renderNow()
    nodes = walk(tree)
    assert.ok(textOf(nodes.find((n) => hasClass(n, 'fm-sched-mini-month'))).includes('11月'))

    // 2. Click mini-next (>) from November -> December, then mini-prev (<) back to November -> aligns to 2026-11-01
    const novDom = makeScrollContainer(tree)
    scrollElNode = nodes.find((n) => hasClass(n, 'fm-sched-agenda-scroll'))
    scrollElNode.props.ref.current = novDom.container
    nodes.find((n) => n.props['data-fm-sched-action'] === 'mini-next').props.onClick()
    tree = renderNow()
    const decDom = makeScrollContainer(tree)
    nodes = walk(tree)
    assert.ok(textOf(nodes.find((n) => hasClass(n, 'fm-sched-mini-month'))).includes('12月'))
    scrollElNode = nodes.find((n) => hasClass(n, 'fm-sched-agenda-scroll'))
    scrollElNode.props.ref.current = decDom.container
    nodes.find((n) => n.props['data-fm-sched-action'] === 'mini-prev').props.onClick()
    // Bind November DOM before render to simulate React committing November groups before useLayoutEffect
    scrollElNode.props.ref.current = novDom.container
    tree = renderNow()
    const nov1Grp = novDom.container.querySelector('[data-fm-sched-date="2026-11-01"]')
    assert.equal(
      novDom.container.scrollTop,
      nov1Grp.offsetTop,
      `mini-prev must scroll agenda to 2026-11-01 (${nov1Grp.offsetTop}), got ${novDom.container.scrollTop}`,
    )

    // Scrolling right after mini-month switch at 11/01+6px must STAY in 11月 (never snap back!)
    nowTs += 1000
    novDom.container.scrollTop = nov1Grp.offsetTop + 6
    nodes = walk(tree)
    nodes.find((n) => hasClass(n, 'fm-sched-agenda-scroll')).props.onScroll({ currentTarget: novDom.container })
    tree = renderNow()
    assert.ok(
      textOf(walk(tree).find((n) => hasClass(n, 'fm-sched-mini-month'))).includes('11月'),
      'scrolling after mini-month switch must stay in target month',
    )

    // 3. Cross-month click on a trailing day in mini-month (2026-12-01 while viewing November):
    // must NOT clear pending scroll against November's DOM, so after December commits scrollTop lands on December's 2026-12-01!
    const dec1MiniBtn = walk(tree).find((n) => n.props['data-fm-sched-mini-date'] === '2026-12-01')
    assert.ok(dec1MiniBtn)
    dec1MiniBtn.props.onClick()
    decDom.container.scrollTop = 9999
    walk(tree).find((n) => hasClass(n, 'fm-sched-agenda-scroll')).props.ref.current = decDom.container
    tree = renderNow()
    const dec1After = decDom.container.querySelector('[data-fm-sched-date="2026-12-01"]')
    assert.equal(
      decDom.container.scrollTop,
      dec1After.offsetTop,
      `cross-month mini click must scroll to 2026-12-01 AFTER December commits (${dec1After.offsetTop}), got ${decDom.container.scrollTop}`,
    )

    fakeReact.dispose()
  },
)

await run(
  'Popover fork-share badge, full-history organize scope (all for >50 turns), background status reconnect & cancel button',
  async () => {
    const fakeReact = createFakeReact()
    const rpcCalls = []
    let runningStatus = {
      status: 'running',
      stageLabel: '正在分段高精度分析（第 2/4 段）…',
      done: 1,
      total: 4,
      addedCount: 0,
      syncedForkCount: 0,
    }
    const fixture = structuredClone(sampleFixture)
    fixture.blocks[1].sharedForkCount = 15
    fixture.blocks[1].firstTurn = 1
    fixture.blocks[1].turnCount = 12

    const view = createWorkspaceScheduleView({
      h,
      React: fakeReact.api,
      rpc: async (action, payload) => {
        rpcCalls.push({ action, payload })
        if (action === 'workspaceScheduleDetail') {
          return {
            ok: true,
            session: {
              id: payload.sessionId,
              title: '长链主干',
              archived: true,
              totalTurns: 544,
              sharedForkCount: 15,
            },
            phase: null,
            turns: [{ seq: 11, turn: 1, userText: '排查问题', replyPreview: '处理中' }],
            files: [],
          }
        }
        if (action === 'aiPhaseOrganizeStatus') {
          return { ok: true, job: runningStatus }
        }
        if (action === 'aiPhaseOrganizeHistory') {
          return { ok: true, job: runningStatus }
        }
        if (action === 'aiPhaseOrganizeCancel') {
          runningStatus = null
          return { ok: true, cancelled: true }
        }
        return { ok: true }
      },
      now: () => localTs('2026-12-13T16:30:00'),
    })

    let ui = Object.assign({}, DEFAULT_WORKSPACE_SCHEDULE_UI, {
      surfaceMode: 'schedule',
      span: '3day',
      anchorDate: '2026-12-13',
      focusedDate: '2026-12-13',
      includeArchived: true,
    })
    const renderNow = () => {
      fakeReact.reset()
      return expandTree(
        view.WorkspaceScheduleView({
          snapshot: {
            todayIso: '2026-12-13',
            scheduleFixture: fixture,
          },
          theme: 'dark',
          scheduleUi: ui,
          onUpdateScheduleUi: (next) => {
            ui = next
          },
        }),
        new Map(),
      )
    }

    let tree = renderNow()
    const rawCard = walk(tree).find((n) => n.props['data-fm-sched-block-id'] === 'b-overlap-arch')
    assert.ok(rawCard)
    rawCard.props.onClick({
      stopPropagation: () => {},
      clientX: 400,
      currentTarget: { getBoundingClientRect: () => ({ left: 320, right: 500, top: 200, bottom: 260 }) },
    })
    await Promise.resolve()
    await Promise.resolve()
    tree = renderNow()

    // 1. Popover displays fork-share badge
    const forkBadge = walk(tree).find((n) => hasClass(n, 'is-fork-share'))
    assert.ok(forkBadge, 'popover must display shared fork badge when sharedForkCount > 0')
    assert.ok(textOf(forkBadge).includes('含 15 个 fork 共享'))

    // 2. Reconnects to running background organize job & renders cancel button
    const cancelBtn = walk(tree).find((n) => n.props['data-fm-sched-action'] === 'cancel-organize')
    assert.ok(cancelBtn, 'running background organize job must render cancel button')
    const orgBtnRunning = walk(tree).find((n) => n.props['data-fm-sched-action'] === 'organize-phases')
    assert.ok(textOf(orgBtnRunning).includes('第 2/4 段'))

    // 3. Clicking cancel calls aiPhaseOrganizeCancel & settles to cancelled on success
    cancelBtn.props.onClick()
    await Promise.resolve()
    await Promise.resolve()
    tree = renderNow()
    assert.ok(
      rpcCalls.some((c) => c.action === 'aiPhaseOrganizeCancel' && c.payload.sessionId === 's2'),
      'cancel button must invoke aiPhaseOrganizeCancel',
    )

    // 4. Clicking organize on 544-turn raw session delegates cross-month detection to Host via scope: 'full-unorganized' & allowTailCap: true
    runningStatus = {
      status: 'done',
      addedCount: 6,
      syncedForkCount: 15,
      message: '已划分 6 个章节，并同步至 15 个关联 fork',
    }
    const orgBtnReady = walk(tree).find((n) => n.props['data-fm-sched-action'] === 'organize-phases')
    orgBtnReady.props.onClick()
    await Promise.resolve()
    await Promise.resolve()
    tree = renderNow()
    const orgCall = rpcCalls.find((c) => c.action === 'aiPhaseOrganizeHistory')
    assert.ok(orgCall, 'must invoke aiPhaseOrganizeHistory')
    assert.equal(
      orgCall.payload.scope,
      'full-unorganized',
      'raw block must delegate cross-month existing-phase detection to Host via scope: full-unorganized',
    )
    assert.equal(orgCall.payload.fromTurn, 1, 'raw block must pass fromTurn hint')
    assert.equal(orgCall.payload.allowTailCap, true, 'archived session must pass allowTailCap: true')
    const msgNode = walk(tree).find((n) => hasClass(n, 'fm-sched-pop-org-msg'))
    assert.ok(msgNode && textOf(msgNode).includes('并同步至 15 个关联 fork'))

    fakeReact.dispose()
  },
)

await run(
  'Multi-chapter A1+ composite card (scroll unlock/reset, short-card inline +N, hover tooltip, narrow CSS) & left-agenda anchored popover',
  async () => {
    // 1. CSS invariants for narrow cascade & scrollbar-hidden scroll mode
    assert.ok(
      SUPERVISOR_CSS.includes('@container evcard (max-width:156px){.fm-sched-ch-time{display:none}}'),
      'narrow cards <=156px must hide per-row chapter start time',
    )
    assert.ok(
      SUPERVISOR_CSS.includes('@container evcard (max-width:122px)') &&
        SUPERVISOR_CSS.includes('.fm-sched-ev-count-pill:not(.is-scroll-on)'),
      'ultra-narrow cards <=122px must hide non-active count pill and end-time to protect header start time',
    )
    assert.ok(
      SUPERVISOR_CSS.includes(
        '.fm-sched-ch-list.is-scroll{overflow-y:auto;scrollbar-width:none;overscroll-behavior:contain}',
      ),
      'unlocked scroll list must hide scrollbar and contain overscroll',
    )

    // 2. Fixture: 10 dense chapters (19:54..22:24) + 3 short chapters (14:00..14:32)
    const denseChapters = Array.from({ length: 10 }, (_, idx) => {
      const sMin = 19 * 60 + 54 + idx * 15
      const eMin = sMin + 15
      return {
        id: `d-${idx + 1}`,
        groupKey: `s-dense:phase:p${idx + 1}`,
        kind: 'phase',
        workspaceId: 'w1',
        workspaceName: 'df-study',
        workspacePath: 'D:\\demo-repo',
        sessionId: 's-dense',
        sessionTitle: '密集长会话',
        archived: false,
        isLive: false,
        isSidechat: false,
        isSubagent: false,
        forkInfo: null,
        phaseId: `p${idx + 1}`,
        phaseType: idx === 1 ? 'design' : 'implement',
        title: `第${idx + 1}章标题`,
        snippet: `第${idx + 1}章复盘摘要`,
        date: '2026-12-13',
        startTs: localTs('2026-12-13T00:00:00') + sMin * 60000,
        endTs: localTs('2026-12-13T00:00:00') + eMin * 60000,
        startMin: sMin,
        endMin: eMin,
        durationMin: 15,
        turnCount: 2,
        firstTurn: idx * 2 + 1,
        firstSeq: idx * 10 + 1,
        startSeq: idx * 10 + 1,
        endSeq: idx * 10 + 10,
        fileCount: 1,
        partIdx: 1,
        partTotal: 1,
        isShort: false,
      }
    })
    const shortChapters = [0, 1, 2].map((idx) => {
      const sMin = 14 * 60 + idx * 10
      const eMin = sMin + 10
      return {
        id: `sh-${idx + 1}`,
        groupKey: `s-short:phase:sp${idx + 1}`,
        kind: 'phase',
        workspaceId: 'w2',
        workspaceName: 'design-notes',
        workspacePath: 'D:\\docs',
        sessionId: 's-short',
        sessionTitle: '短时三章会话',
        archived: false,
        isLive: false,
        isSidechat: false,
        isSubagent: false,
        forkInfo: null,
        phaseId: `sp${idx + 1}`,
        phaseType: idx === 0 ? 'debug' : 'polish',
        title: `短章${idx + 1}`,
        snippet: `短章摘要${idx + 1}`,
        date: '2026-12-13',
        startTs: localTs('2026-12-13T00:00:00') + sMin * 60000,
        endTs: localTs('2026-12-13T00:00:00') + eMin * 60000,
        startMin: sMin,
        endMin: eMin,
        durationMin: 10,
        turnCount: 2,
        firstTurn: idx * 2 + 1,
        firstSeq: idx * 10 + 1,
        startSeq: idx * 10 + 1,
        endSeq: idx * 10 + 10,
        fileCount: 1,
        partIdx: 1,
        partTotal: 1,
        isShort: false,
      }
    })

    const fixture = Object.assign({}, sampleFixture, { blocks: [...shortChapters, ...denseChapters] })
    const fakeReact = createFakeReact()
    const view = createWorkspaceScheduleView({
      h,
      React: fakeReact.api,
      rpc: async (action, payload) => {
        if (action === 'workspaceScheduleDetail') {
          return {
            ok: true,
            session: { id: payload.sessionId, archived: false, totalTurns: 20 },
            phase: null,
            turns: [],
            files: [],
          }
        }
        return { ok: true }
      },
      now: () => localTs('2026-12-13T16:30:00'),
    })
    let ui = Object.assign({}, DEFAULT_WORKSPACE_SCHEDULE_UI, {
      surfaceMode: 'schedule',
      span: '3day',
      showNight: true,
      anchorDate: '2026-12-13',
      focusedDate: '2026-12-13',
    })
    const renderNow = () => {
      fakeReact.reset()
      return expandTree(
        view.WorkspaceScheduleView({
          snapshot: { todayIso: '2026-12-13', scheduleFixture: fixture },
          theme: 'light',
          scheduleUi: ui,
          onUpdateScheduleUi: (next) => {
            ui = next
          },
        }),
        new Map(),
      )
    }

    let tree = renderNow()
    let nodes = walk(tree)

    // Left Agenda remains flat: all 13 individual chapters appear in sidebar
    const agendaItems = nodes.filter((n) => n.props['data-fm-sched-agenda-id'])
    assert.equal(agendaItems.length, 13, 'left agenda must keep all 13 flat chapter rows')

    // Right Grid merges them into ONLY 2 composite cards (1 dense 10-ch + 1 short 3-ch)!
    const compositeCards = nodes.filter((n) => hasClass(n, 'is-multi'))
    assert.equal(compositeCards.length, 2, 'grid must collapse sequential chapters into 2 composite containers')
    const shortCard = compositeCards.find((n) => hasClass(n, 'is-short-multi'))
    const denseCard = compositeCards.find((n) => !hasClass(n, 'is-short-multi'))
    assert.ok(shortCard && denseCard)

    // Short 3-ch card has inline right-end "+2" button on its single chapter row
    const inlineMoreBtn = walk(shortCard).find((n) => hasClass(n, 'fm-sched-ch-inline-more'))
    assert.ok(
      inlineMoreBtn && textOf(inlineMoreBtn) === '+2',
      'short multi-chapter card must place +2 at right end of first row',
    )

    // Dense 10-ch card shows overflow "+ 其余 N 个章节" button
    const moreBtn = walk(denseCard).find((n) => hasClass(n, 'fm-sched-ch-more'))
    assert.ok(moreBtn && textOf(moreBtn).includes('+ 其余'), 'dense card must render + 其余 N 个章节 overflow row')

    // Hovering a chapter row displays A2-style floating tooltip; onMouseMove mutates DOM ref directly without setState!
    const firstDenseRow = walk(denseCard).find((n) => n.props['data-fm-sched-block-id'] === 'd-1')
    firstDenseRow.props.onMouseEnter({ clientX: 420, clientY: 240 })
    tree = renderNow()
    const tipNode = walk(tree).find((n) => hasClass(n, 'fm-sched-ch-tip'))
    assert.ok(tipNode && textOf(tipNode).includes('第1章标题') && textOf(tipNode).includes('第1章复盘摘要'))
    const fakeTipEl = { style: { left: tipNode.props.style.left, top: tipNode.props.style.top } }
    tipNode.props.ref.current = fakeTipEl
    const leftBeforeMove = fakeTipEl.style.left
    walk(tree)
      .find((n) => n.props['data-fm-sched-block-id'] === 'd-1')
      .props.onMouseMove({ clientX: 520, clientY: 310 })
    assert.notEqual(
      fakeTipEl.style.left,
      leftBeforeMove,
      'onMouseMove must directly mutate chapterTipRef.current.style without calling setState',
    )
    walk(tree)
      .find((n) => n.props['data-fm-sched-block-id'] === 'd-1')
      .props.onMouseLeave()
    tree = renderNow()
    assert.equal(
      walk(tree).find((n) => hasClass(n, 'fm-sched-ch-tip')),
      undefined,
      'tooltip must hide on mouseLeave',
    )

    // Clicking "+ 其余" unlocks hidden-scrollbar scroll mode showing all 10 chapters
    walk(tree)
      .find((n) => hasClass(n, 'fm-sched-ch-more'))
      .props.onClick({ stopPropagation: () => {} })
    tree = renderNow()
    const unlockedDense = walk(tree).find((n) => hasClass(n, 'is-scroll-open'))
    assert.ok(unlockedDense, 'clicking + 其余 must unlock internal scroll mode')
    assert.equal(
      walk(unlockedDense).filter((n) => hasClass(n, 'fm-sched-ch-row')).length,
      10,
      'unlocked scroll mode must render all 10 chapter rows',
    )

    // Switching 3day -> week bucket automatically resets unlocked scroll state!
    const weekBtn = walk(tree).find((n) => n.props['data-fm-sched-span'] === 'week')
    weekBtn.props.onClick()
    tree = renderNow()
    assert.equal(
      walk(tree).filter((n) => hasClass(n, 'is-scroll-open')).length,
      0,
      'switching 1/3/7-day bucket must automatically reset unlocked scroll state',
    )

    // Clicking a left-sidebar Agenda item opens minimal Mode-2 popover anchored BESIDE the left sidebar item!
    const targetAgenda = walk(tree).find((n) => n.props['data-fm-sched-agenda-id'] === 'd-2')
    assert.ok(targetAgenda)
    targetAgenda.props.onClick({
      stopPropagation: () => {},
      currentTarget: { getBoundingClientRect: () => ({ left: 8, right: 248, top: 310, bottom: 354 }) },
    })
    await Promise.resolve()
    tree = renderNow()
    const popEl = walk(tree).find((n) => hasClass(n, 'fm-sched-detail-pop'))
    assert.ok(popEl, 'clicking left agenda item must open detail popover')
    assert.ok(
      hasClass(popEl, 'caret-left'),
      'popover must open to the right of left sidebar item with left-pointing caret',
    )
    assert.equal(popEl.props.style.left, '258px', 'popover must anchor right beside left agenda item (248 + 10px gap)')

    fakeReact.dispose()
  },
)

await run(
  'Review fixes: cancelOrganizePhases surfaces RPC failure cleanly, onMouseMove does zero setState, & mini-prev re-pins day 1 after async blocks shift offsets',
  async () => {
    // 1. Cancel RPC failure must surface error instead of falsely reporting cancelled
    const fakeReact1 = createFakeReact()
    const view1 = createWorkspaceScheduleView({
      h,
      React: fakeReact1.api,
      rpc: async (action) => {
        if (action === 'workspaceScheduleDetail') {
          return { ok: true, session: { id: 's2', archived: true, totalTurns: 5 }, phase: null, turns: [], files: [] }
        }
        if (action === 'aiPhaseOrganizeStatus') {
          return { ok: true, job: { status: 'running', stageLabel: '分析中…' } }
        }
        if (action === 'aiPhaseOrganizeCancel') {
          throw new Error('cancel-rpc-timeout')
        }
        return { ok: true }
      },
      now: () => localTs('2026-12-13T16:30:00'),
    })
    const render1 = () => {
      fakeReact1.reset()
      return expandTree(
        view1.WorkspaceScheduleView({
          snapshot: { scheduleFixture: sampleFixture },
          theme: 'light',
          scheduleUi: DEFAULT_WORKSPACE_SCHEDULE_UI,
          onUpdateScheduleUi: () => {},
        }),
        new Map(),
      )
    }
    let tree1 = render1()
    walk(tree1)
      .find((n) => n.props['data-fm-sched-block-id'] === 'b-overlap-arch')
      .props.onClick({
        stopPropagation: () => {},
        clientX: 300,
        currentTarget: { getBoundingClientRect: () => ({ left: 200, right: 360, top: 150, bottom: 200 }) },
      })
    await Promise.resolve()
    await Promise.resolve()
    tree1 = render1()
    const cancelBtn = walk(tree1).find((n) => n.props['data-fm-sched-action'] === 'cancel-organize')
    assert.ok(cancelBtn)
    cancelBtn.props.onClick()
    await Promise.resolve()
    await Promise.resolve()
    tree1 = render1()
    const errNode = walk(tree1).find((n) => hasClass(n, 'fm-sched-pop-org-err'))
    assert.ok(
      errNode && textOf(errNode).includes('cancel-rpc-timeout'),
      'cancel RPC error must render explicit error notice instead of falsely claiming cancelled',
    )
    assert.equal(
      walk(tree1).some((n) => hasClass(n, 'fm-sched-pop-org-msg') && textOf(n).includes('已停止章节划分')),
      false,
    )
    fakeReact1.dispose()

    // 1b. Host returning job: null during scheduleOrganizePoll must clear running state into an error notice
    const origSetTimeout = globalThis.setTimeout
    const scheduledPollCallbacks = []
    globalThis.setTimeout = (fn, ms) => {
      if (ms === 800) {
        scheduledPollCallbacks.push(fn)
        return scheduledPollCallbacks.length
      }
      return origSetTimeout(fn, ms)
    }
    const fakeReactNull = createFakeReact()
    try {
      let statusCallCount = 0
      const viewNull = createWorkspaceScheduleView({
        h,
        React: fakeReactNull.api,
        rpc: async (action) => {
          if (action === 'workspaceScheduleDetail') {
            return { ok: true, session: { id: 's2', archived: true, totalTurns: 5 }, phase: null, turns: [], files: [] }
          }
          if (action === 'aiPhaseOrganizeStatus') {
            statusCallCount += 1
            if (statusCallCount === 1) return { ok: true, job: { status: 'running', stageLabel: '分析中…' } }
            return { ok: true, job: null }
          }
          return { ok: true }
        },
        now: () => localTs('2026-12-13T16:30:00'),
      })
      const renderNull = () => {
        fakeReactNull.reset()
        return expandTree(
          viewNull.WorkspaceScheduleView({
            snapshot: { scheduleFixture: sampleFixture },
            theme: 'dark',
            scheduleUi: DEFAULT_WORKSPACE_SCHEDULE_UI,
            onUpdateScheduleUi: () => {},
          }),
          new Map(),
        )
      }
      let treeNull = renderNull()
      walk(treeNull)
        .find((n) => n.props['data-fm-sched-block-id'] === 'b-overlap-arch')
        .props.onClick({
          stopPropagation: () => {},
          clientX: 300,
          currentTarget: { getBoundingClientRect: () => ({ left: 200, right: 360, top: 150, bottom: 200 }) },
        })
      await Promise.resolve()
      await Promise.resolve()
      treeNull = renderNull()
      assert.ok(
        walk(treeNull).some((n) => n.props['data-fm-sched-action'] === 'cancel-organize'),
        'initial running status must mount cancel-organize button',
      )
      assert.ok(scheduledPollCallbacks.length >= 1, 'must schedule follow-up poll')
      scheduledPollCallbacks.shift()()
      await Promise.resolve()
      await Promise.resolve()
      treeNull = renderNull()
      assert.equal(
        walk(treeNull).some((n) => n.props['data-fm-sched-action'] === 'cancel-organize'),
        false,
        'job: null on poll must exit running state instead of staying stuck forever',
      )
      assert.ok(
        walk(treeNull).some((n) => hasClass(n, 'fm-sched-pop-org-err')),
        'job: null on poll must render an explicit interruption error',
      )
    } finally {
      globalThis.setTimeout = origSetTimeout
      fakeReactNull.dispose()
    }

    // 2. Verify high-frequency onMouseMove executes ZERO React setState calls (pitfalls.md #17)
    let setStateCount = 0
    const rawReact = createFakeReact()
    const countedReactApi = Object.assign({}, rawReact.api, {
      useState(initial) {
        const [val, setVal] = rawReact.api.useState(initial)
        return [
          val,
          (next) => {
            setStateCount += 1
            return setVal(next)
          },
        ]
      },
    })
    const multiBlocks = [0, 1].map((idx) => ({
      id: `mm-${idx + 1}`,
      groupKey: `s-mm:phase:p${idx + 1}`,
      kind: 'phase',
      workspaceId: 'w1',
      workspaceName: 'dsh-pinocchio',
      workspacePath: 'D:\\demo-repo',
      sessionId: 's-mm',
      sessionTitle: '鼠标移动测试',
      archived: false,
      isLive: false,
      isSidechat: false,
      isSubagent: false,
      forkInfo: null,
      phaseId: `p${idx + 1}`,
      phaseType: 'implement',
      title: `章节${idx + 1}`,
      snippet: `摘要${idx + 1}`,
      date: '2026-12-13',
      startTs: localTs('2026-12-13T10:00:00') + idx * 1800000,
      endTs: localTs('2026-12-13T10:30:00') + idx * 1800000,
      startMin: 600 + idx * 30,
      endMin: 630 + idx * 30,
      durationMin: 30,
      turnCount: 2,
      firstTurn: idx * 2 + 1,
      firstSeq: idx * 10 + 1,
      startSeq: idx * 10 + 1,
      endSeq: idx * 10 + 10,
      fileCount: 1,
      partIdx: 1,
      partTotal: 1,
      isShort: false,
    }))
    const viewMove = createWorkspaceScheduleView({
      h,
      React: countedReactApi,
      rpc: null,
      now: () => localTs('2026-12-13T16:30:00'),
    })
    const renderMove = () => {
      rawReact.reset()
      return expandTree(
        viewMove.WorkspaceScheduleView({
          snapshot: { scheduleFixture: Object.assign({}, sampleFixture, { blocks: multiBlocks }) },
          theme: 'light',
          scheduleUi: DEFAULT_WORKSPACE_SCHEDULE_UI,
          onUpdateScheduleUi: () => {},
        }),
        new Map(),
      )
    }
    let treeMove = renderMove()
    walk(treeMove)
      .find((n) => n.props['data-fm-sched-block-id'] === 'mm-1')
      .props.onMouseEnter({ clientX: 300, clientY: 200 })
    treeMove = renderMove()
    const tipElNode = walk(treeMove).find((n) => hasClass(n, 'fm-sched-ch-tip'))
    const domTip = { style: { left: tipElNode.props.style.left, top: tipElNode.props.style.top } }
    tipElNode.props.ref.current = domTip
    const callsBeforeMove = setStateCount
    const rowMove = walk(treeMove).find((n) => n.props['data-fm-sched-block-id'] === 'mm-1')
    rowMove.props.onMouseMove({ clientX: 380, clientY: 250 })
    rowMove.props.onMouseMove({ clientX: 460, clientY: 310 })
    assert.equal(setStateCount, callsBeforeMove, 'onMouseMove must trigger ZERO React setState calls')
    assert.notEqual(
      domTip.style.left,
      tipElNode.props.style.left,
      'DOM ref style.left must update directly on mousemove',
    )
    rawReact.dispose()

    // 3. Async blocks arriving after mini-prev re-pin 2026-11-01 to its shifted offsetTop
    const fakeReact2 = createFakeReact()
    let nowTs = localTs('2026-12-13T10:00:00')
    let fixture = { ok: true, available: true, revision: 1, blocks: [], workspaces: [], monthPips: {} }
    const view2 = createWorkspaceScheduleView({
      h,
      React: fakeReact2.api,
      rpc: null,
      now: () => nowTs,
    })
    const render2 = () => {
      fakeReact2.reset()
      return expandTree(
        view2.WorkspaceScheduleView({
          snapshot: { scheduleFixture: fixture },
          theme: 'light',
          scheduleUi: Object.assign({}, DEFAULT_WORKSPACE_SCHEDULE_UI, { sideTab: 'agenda' }),
          onUpdateScheduleUi: () => {},
        }),
        new Map(),
      )
    }
    let nov1Offset = 800
    const mockContainer = {
      scrollTop: 0,
      querySelector: (sel) =>
        sel === '[data-fm-sched-date="2026-11-01"]'
          ? { offsetTop: nov1Offset, getAttribute: () => '2026-11-01' }
          : null,
      querySelectorAll: () => [],
    }
    let tree2 = render2()
    walk(tree2).find((n) => hasClass(n, 'fm-sched-agenda-scroll')).props.ref.current = mockContainer
    walk(tree2)
      .find((n) => n.props['data-fm-sched-action'] === 'mini-prev')
      .props.onClick()
    tree2 = render2()
    assert.equal(mockContainer.scrollTop, 800, 'initial mini-prev lands on pre-RPC 2026-11-01 offsetTop')

    // Leading October blocks arrive asynchronously, shifting 2026-11-01 down from 800 -> 1340
    nov1Offset = 1340
    fixture = {
      ok: true,
      available: true,
      revision: 2,
      workspaces: sampleFixture.workspaces,
      blocks: [
        Object.assign({}, sampleFixture.blocks[0], { id: 'oct-lead-1', date: '2026-10-20' }),
        Object.assign({}, sampleFixture.blocks[0], { id: 'oct-lead-2', date: '2026-10-25' }),
      ],
      monthPips: {},
    }
    tree2 = render2()
    assert.equal(
      mockContainer.scrollTop,
      1340,
      'after async leading prior-month blocks arrive, useLayoutEffect must re-pin 2026-11-01 to shifted offsetTop (1340)',
    )
    fakeReact2.dispose()
  },
)

await run(
  'Workspace filter selection persists through scheduleUi.hiddenWorkspaceIds (toggle/solo/toggle-all/remount) and omits filter dot badge',
  async () => {
    const fakeReact = createFakeReact()
    let ui = Object.assign({}, DEFAULT_WORKSPACE_SCHEDULE_UI, { sideTab: 'filter', wsShowAll: false })
    const view = createWorkspaceScheduleView({
      h,
      React: fakeReact.api,
      rpc: null,
      now: () => localTs('2026-12-13T15:54:00'),
    })
    const renderNow = () => {
      fakeReact.reset()
      return expandTree(
        view.WorkspaceScheduleView({
          snapshot: { scheduleFixture: sampleFixture },
          theme: 'light',
          scheduleUi: ui,
          onUpdateScheduleUi: (next) => {
            ui = next
          },
        }),
        new Map(),
      )
    }

    // 1. Uncheck workspace w2 -> persists in ui.hiddenWorkspaceIds & hides w2 block on grid
    let tree = renderNow()
    const w2Row = walk(tree).find((n) => n.props['data-fm-sched-ws-id'] === 'w2')
    assert.ok(w2Row)
    const w2Chk = walk(w2Row).find((n) => n.props.role === 'checkbox')
    assert.equal(w2Chk.props['aria-checked'], 'true')
    w2Chk.props.onClick()
    assert.deepEqual(ui.hiddenWorkspaceIds, ['w2'])

    // 2. Remount fresh WorkspaceScheduleView instance with persisted ui -> w2 remains unchecked, w2 block hidden, and NO filter dot badge on [筛选]
    fakeReact.dispose()
    const fakeReactRemount = createFakeReact()
    const viewRemount = createWorkspaceScheduleView({
      h,
      React: fakeReactRemount.api,
      rpc: null,
      now: () => localTs('2026-12-13T15:54:00'),
    })
    const renderRemount = () => {
      fakeReactRemount.reset()
      return expandTree(
        viewRemount.WorkspaceScheduleView({
          snapshot: { scheduleFixture: sampleFixture },
          theme: 'light',
          scheduleUi: ui,
          onUpdateScheduleUi: (next) => {
            ui = next
          },
        }),
        new Map(),
      )
    }
    tree = renderRemount()
    const nodesRemount = walk(tree)
    const w2RowAfter = nodesRemount.find((n) => n.props['data-fm-sched-ws-id'] === 'w2')
    assert.equal(
      walk(w2RowAfter).find((n) => n.props.role === 'checkbox').props['aria-checked'],
      'false',
      'unchecked workspace must stay unchecked after remount',
    )
    assert.equal(
      nodesRemount.some((n) => n.props['data-fm-sched-block-id'] === 'b-overlap-arch'),
      false,
      'blocks belonging to persistently hidden workspace w2 must remain filtered out',
    )
    assert.equal(
      nodesRemount.some((n) => hasClass(n, 'fm-sched-filter-dot')),
      false,
      'active filter must NOT render corner/dot badge on [筛选] dock button',
    )

    // 3. Clicking 仅看 on w2 updates persisted hiddenWorkspaceIds to hide w1 & w3 while showing w2
    const w2SoloBtn = walk(w2RowAfter).find((n) => n.props['data-fm-sched-action'] === 'ws-solo')
    w2SoloBtn.props.onClick({ stopPropagation: () => {} })
    assert.deepEqual(ui.hiddenWorkspaceIds.slice().sort(), ['w1', 'w3'])

    fakeReactRemount.dispose()
  },
)

await run(
  'Polish parity: circular buttons, unified SVG icons, 4 sliding glass thumbs, directional grid & mini-month flip animations, smooth left-sup collapse, dark-glass contrast & typography inheritance',
  async () => {
    // 1. Shell & Schedule icon + sliding thumb + smooth left collapse checks
    const shellReact = createFakeReact()
    const storeMem = {}
    const storage = {
      getItem: (k) => (Object.hasOwn(storeMem, k) ? storeMem[k] : null),
      setItem: (k, v) => {
        storeMem[k] = String(v)
      },
    }
    const wm = createWorkspaceManager({
      h,
      React: shellReact.api,
      closeWorkspaceManager: () => {},
      focusOrOpenPath: () => {},
      rpc: null,
      storage,
    })
    const snap = {
      info: { workspaceManager: true, workspaceMetrics: true },
      workspaces: [{ id: 'w1', path: 'D:\\a', title: 'A', sessionIds: ['s1'] }],
      sessions: [{ sessionId: 's1', cwd: 'D:\\a', running: false, updatedAt: 10 }],
      scheduleFixture: sampleFixture,
    }
    const renderShell = () => {
      shellReact.reset()
      return wm.WorkspaceManager({ snapshot: snap, renderSlot: (n, p, opts) => opts.fallback })
    }

    let shellTree = renderShell()
    let shellNodes = walk(shellTree)
    // Topbar left toggle has sidebar SVG, surface seg has grid + calendar SVG + sliding thumb
    const leftToggle = shellNodes.find((n) => n.props['data-fm-wm-action'] === 'toggle-left-sup')
    assert.ok(
      walk(leftToggle).some((n) => n.props['data-fm-sched-icon'] === 'sidebar'),
      'topbar AI supervisor toggle must include sidebar SVG icon',
    )
    const surfaceSeg = shellNodes.find((n) => hasClass(n, 'fm-wm-surface-seg'))
    assert.ok(
      walk(surfaceSeg).some((n) => hasClass(n, 'fm-sched-seg-thumb')),
      'topbar surface switch must include sliding glass thumb',
    )
    assert.ok(walk(surfaceSeg).some((n) => n.props['data-fm-sched-icon'] === 'grid'))
    assert.ok(walk(surfaceSeg).some((n) => n.props['data-fm-sched-icon'] === 'calendar'))

    // Collapsing left AI supervisor in workspaces mode keeps animated .fm-wm-col-left.is-collapsed mounted while omitting data-fm-wm-col
    leftToggle.props.onClick()
    shellTree = renderShell()
    shellNodes = walk(shellTree)
    assert.deepEqual(
      shellNodes.filter((n) => n.props['data-fm-wm-col']).map((n) => n.props['data-fm-wm-col']),
      ['center', 'right'],
    )
    assert.ok(
      shellNodes.some((n) => hasClass(n, 'fm-wm-col-left') && hasClass(n, 'is-collapsed')),
      'collapsed left AI supervisor must stay mounted with .is-collapsed for spring transition',
    )
    assert.ok(
      shellNodes.some((n) => hasClass(n, 'fm-wm-split') && hasClass(n, 'is-collapsed')),
      'first splitter must animate closed with .is-collapsed',
    )
    shellReact.dispose()

    // 2. Schedule view: circular options/sidebar buttons, SVG arrows, 3 sliding thumbs, directional grid & mini-month replay classes
    const viewReact = createFakeReact()
    let ui = Object.assign({}, DEFAULT_WORKSPACE_SCHEDULE_UI, { span: '3day', sideTab: 'agenda' })
    const view = createWorkspaceScheduleView({
      h,
      React: viewReact.api,
      rpc: null,
      now: () => localTs('2026-12-13T15:54:00'),
    })
    const renderView = () => {
      viewReact.reset()
      return expandTree(
        view.WorkspaceScheduleView({
          snapshot: { scheduleFixture: sampleFixture },
          theme: 'glass',
          scheduleUi: ui,
          onUpdateScheduleUi: (next) => {
            ui = next
          },
        }),
        new Map(),
      )
    }

    let tree = renderView()
    let nodes = walk(tree)
    const optsBtn = nodes.find((n) => n.props['data-fm-sched-action'] === 'options')
    assert.ok(hasClass(optsBtn, 'fm-sched-icon-btn'), 'options trigger must use circular .fm-sched-icon-btn')
    assert.equal(textOf(optsBtn).trim(), '', 'options trigger must be pure SVG icon button without text')
    assert.ok(walk(optsBtn).some((n) => n.props['data-fm-sched-icon'] === 'sliders'))
    assert.equal(optsBtn.props.title, '选项')

    const navPrev = nodes.find((n) => n.props['data-fm-sched-action'] === 'nav-prev')
    const navNext = nodes.find((n) => n.props['data-fm-sched-action'] === 'nav-next')
    assert.ok(walk(navPrev).some((n) => n.props['data-fm-sched-icon'] === 'prev'))
    assert.ok(walk(navNext).some((n) => n.props['data-fm-sched-icon'] === 'next'))

    const miniPrev = nodes.find((n) => n.props['data-fm-sched-action'] === 'mini-prev')
    const miniNext = nodes.find((n) => n.props['data-fm-sched-action'] === 'mini-next')
    assert.ok(hasClass(miniPrev, 'fm-sched-mini-nav-btn') && hasClass(miniNext, 'fm-sched-mini-nav-btn'))
    assert.ok(walk(miniPrev).some((n) => n.props['data-fm-sched-icon'] === 'prev'))
    assert.ok(walk(miniNext).some((n) => n.props['data-fm-sched-icon'] === 'next'))

    const dockNode = nodes.find((n) => hasClass(n, 'fm-sched-dock'))
    assert.ok(walk(dockNode).some((n) => hasClass(n, 'fm-sched-seg-thumb')))
    assert.ok(walk(dockNode).some((n) => n.props['data-fm-sched-icon'] === 'list'))
    assert.ok(walk(dockNode).some((n) => n.props['data-fm-sched-icon'] === 'filter'))
    assert.equal(
      nodes.filter((n) => hasClass(n, 'fm-sched-seg-thumb')).length,
      3,
      'schedule view must render sliding thumbs for span, colorMode, and dock (options closed)',
    )

    // Verify real DOM-measured sliding thumb positioning & initial no-transition vs animated switch
    const spanSegNode = nodes.find((n) => hasClass(n, 'fm-sched-glass-seg'))
    const spanThumbNode = walk(spanSegNode).find((n) => hasClass(n, 'fm-sched-seg-thumb'))
    const classSet = new Set()
    const fakeThumb = { style: { transition: '', width: '', transform: '', opacity: '' }, offsetWidth: 42 }
    const fakeSeg = {
      classList: { add: (c) => classSet.add(c) },
      querySelector: () =>
        ui.span === 'week' ? { offsetLeft: 86, offsetWidth: 34 } : { offsetLeft: 40, offsetWidth: 44 },
    }
    spanSegNode.props.ref.current = fakeSeg
    spanThumbNode.props.ref.current = fakeThumb
    tree = renderView()
    assert.ok(classSet.has('has-thumb'), 'sliding thumb hook must add .has-thumb after measuring active button')
    assert.equal(fakeThumb.style.transform, 'translate3d(40px,0,0)')
    assert.equal(fakeThumb.style.width, '44px')

    // Consecutive next flips alternate -b / -a so CSS animation always replays
    walk(tree)
      .find((n) => n.props['data-fm-sched-action'] === 'nav-next')
      .props.onClick()
    tree = renderView()
    const gridAfterNext1 = walk(tree).find((n) => hasClass(n, 'fm-sched-grid-body'))
    assert.ok(hasClass(gridAfterNext1, 'is-slide-next-b'), '1st nav-next must apply is-slide-next-b')

    walk(tree)
      .find((n) => n.props['data-fm-sched-action'] === 'nav-next')
      .props.onClick()
    tree = renderView()
    const gridAfterNext2 = walk(tree).find((n) => hasClass(n, 'fm-sched-grid-body'))
    assert.ok(hasClass(gridAfterNext2, 'is-slide-next-a'), '2nd nav-next must alternate to is-slide-next-a for replay')

    walk(tree)
      .find((n) => n.props['data-fm-sched-action'] === 'nav-prev')
      .props.onClick()
    tree = renderView()
    assert.ok(
      hasClass(
        walk(tree).find((n) => hasClass(n, 'fm-sched-grid-body')),
        'is-slide-prev-b',
      ),
    )

    // Span switch applies slide-fade & glides sliding thumb to new button
    walk(tree)
      .find((n) => n.props['data-fm-sched-span'] === 'week')
      .props.onClick()
    tree = renderView()
    assert.ok(
      hasClass(
        walk(tree).find((n) => hasClass(n, 'fm-sched-grid-body')),
        'is-slide-fade-a',
      ),
    )
    assert.equal(fakeThumb.style.transform, 'translate3d(86px,0,0)')
    assert.equal(fakeThumb.style.width, '34px')

    // Mini-month prev/next applies directional flip classes on grid & month title
    walk(tree)
      .find((n) => n.props['data-fm-sched-action'] === 'mini-next')
      .props.onClick()
    tree = renderView()
    assert.ok(
      hasClass(
        walk(tree).find((n) => hasClass(n, 'fm-sched-mini-grid')),
        'is-mini-next-b',
      ),
    )
    assert.ok(
      hasClass(
        walk(tree).find((n) => hasClass(n, 'fm-sched-mini-month')),
        'is-mini-next-b',
      ),
    )
    walk(tree)
      .find((n) => n.props['data-fm-sched-action'] === 'mini-prev')
      .props.onClick()
    tree = renderView()
    assert.ok(
      hasClass(
        walk(tree).find((n) => hasClass(n, 'fm-sched-mini-grid')),
        'is-mini-prev-a',
      ),
    )
    viewReact.dispose()

    // 3. CSS guards: smoked dark glass (no brightness 1.18), untouched light glass, font inheritance, circular icon btn, keyframes, zero cursor:pointer
    const darkGlassBefore = SUPERVISOR_CSS.match(/\.fm-wm\[data-fm-wm-theme="glass"\]::before\{[^}]*\}/)
    assert.ok(darkGlassBefore, 'must define dark glass ::before')
    assert.equal(
      darkGlassBefore[0].includes('brightness(1.18)'),
      false,
      'dark glass must not brighten bright wallpapers',
    )
    assert.ok(darkGlassBefore[0].includes('brightness(0.76)'), 'dark glass must apply smoked dimming filter')
    const lightGlassBefore = LIGHT_THEME_CSS.match(/\.fm-wm\[data-fm-wm-theme="glass"\]::before\{[^}]*\}/)
    assert.ok(lightGlassBefore && lightGlassBefore[0].includes('brightness(1.04)'), 'light glass must remain airy')

    assert.ok(
      SUPERVISOR_CSS.includes(
        '.fm-sched-stage button,.fm-sched-stage input,.fm-sched-stage select{font-family:inherit',
      ),
      'schedule controls must inherit stage font-family so mini-month digits match UI typography',
    )
    assert.ok(
      /\.fm-sched-icon-btn\{[^}]*border-radius:999px/.test(SUPERVISOR_CSS),
      'toolbar icon buttons must be true circular 999px pills',
    )
    for (const kf of [
      'fm-sched-grid-next-a',
      'fm-sched-grid-prev-a',
      'fm-sched-grid-fade-a',
      'fm-sched-mini-next-a',
      'fm-sched-mini-prev-a',
      'fm-sched-pane-in',
      'fm-sched-pop-in',
      'fm-sched-detail-in',
      'fm-sched-live-pulse',
    ]) {
      assert.ok(SUPERVISOR_CSS.includes(`@keyframes ${kf}`), `missing keyframe ${kf}`)
    }
    const schedLines = SUPERVISOR_CSS.split('\n')
      .concat(LIGHT_THEME_CSS.split('\n'))
      .filter((line) => line.includes('.fm-sched-'))
    for (const line of schedLines) {
      assert.equal(/cursor\s*:\s*pointer/i.test(line), false, `cursor:pointer forbidden in schedule CSS: ${line}`)
    }
  },
)

await run(
  'useSlidingThumb preserves CSS transition on activeKey switch under spec-compliant ResizeObserver (no pre-paint snap cancellation)',
  async () => {
    const prevRO = globalThis.ResizeObserver
    let roCount = 0
    let lastRoCb = null
    class SpecResizeObserver {
      constructor(cb) {
        this.cb = cb
        this.active = true
        roCount += 1
        lastRoCb = cb
      }
      observe() {
        // Per W3C ResizeObserver spec, observing a target notifies immediately before first paint.
        if (this.active) this.cb()
      }
      disconnect() {
        this.active = false
      }
    }
    globalThis.ResizeObserver = SpecResizeObserver

    try {
      const refs = []
      const effects = []
      let rIdx = 0
      let eIdx = 0
      const depsReact = {
        useRef(init) {
          const i = rIdx++
          if (!(i in refs)) refs[i] = { current: init }
          return refs[i]
        },
        useLayoutEffect(fn, deps) {
          const i = eIdx++
          const prev = effects[i]
          const changed =
            !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, k) => d !== prev.deps[k])
          if (changed) {
            if (prev && typeof prev.cleanup === 'function') prev.cleanup()
            effects[i] = { deps, cleanup: fn() }
          }
        },
      }
      const renderHook = (activeKey, layoutDep = '') => {
        rIdx = 0
        eIdx = 0
        useSlidingThumb(depsReact, segRef, thumbRef, activeKey, layoutDep)
      }

      const transitionLog = []
      let currentTransition = ''
      const fakeThumb = {
        offsetWidth: 40,
        style: {
          width: '',
          transform: '',
          opacity: '',
          get transition() {
            return currentTransition
          },
          set transition(val) {
            currentTransition = val
            transitionLog.push(val)
          },
        },
      }
      let activeRect = { offsetLeft: 2, offsetWidth: 44 }
      const classSet = new Set()
      const fakeSeg = {
        classList: { add: (c) => classSet.add(c) },
        querySelector: () => activeRect,
      }
      const segRef = { current: fakeSeg }
      const thumbRef = { current: fakeThumb }

      // 1. Initial mount snaps without fly-in (transition: none allowed on initial mount)
      renderHook('3day')
      assert.ok(classSet.has('has-thumb'))
      assert.equal(fakeThumb.style.transform, 'translate3d(2px,0,0)')
      assert.equal(fakeThumb.style.width, '44px')
      assert.equal(roCount, 1, 'initial mount attaches exactly one ResizeObserver')

      // 2. Switching activeKey must animate smoothly: ResizeObserver must NOT be re-created or snap transition to none!
      transitionLog.length = 0
      activeRect = { offsetLeft: 48, offsetWidth: 62 }
      renderHook('week')
      assert.equal(roCount, 1, 'switching activeKey must NOT recreate ResizeObserver')
      assert.equal(
        transitionLog.includes('none'),
        false,
        `activeKey switch must NEVER set transition='none' (kills CSS glide); saw: ${JSON.stringify(transitionLog)}`,
      )
      assert.equal(fakeThumb.style.transform, 'translate3d(48px,0,0)')
      assert.equal(fakeThumb.style.width, '62px')

      // 3. Even if font-weight bolding triggers a 1px ResizeObserver reflow during the glide window, transition stays intact
      transitionLog.length = 0
      activeRect = { offsetLeft: 49, offsetWidth: 63 }
      lastRoCb()
      assert.equal(
        transitionLog.includes('none'),
        false,
        'in-flight ResizeObserver notification must NOT snap-cancel the active glide',
      )
      assert.equal(fakeThumb.style.transform, 'translate3d(49px,0,0)')
      assert.equal(fakeThumb.style.width, '63px')

      for (const eff of effects) {
        if (eff && typeof eff.cleanup === 'function') eff.cleanup()
      }
    } finally {
      if (prevRO === undefined) delete globalThis.ResizeObserver
      else globalThis.ResizeObserver = prevRO
    }
  },
)

await run(
  'v0.2.1 UI: transposed split-table waterfall, week weekday filter, dual-granularity agenda, 16-swatch+hex picker, file chips & settings modal',
  async () => {
    const fakeReact = createFakeReact()
    const uiPatches = []
    const openedFiles = []
    const contextFiles = []
    const rpcCalls = []
    const view = createWorkspaceScheduleView({
      h,
      React: fakeReact.api,
      rpc: async (action, payload) => {
        rpcCalls.push({ action, payload })
        if (action === 'workspaceScheduleSettings') {
          return {
            ok: true,
            settings: {
              hiddenWorkspaceIds: [],
              hiddenPathPrefixes: ['D:\\temp'],
              hiddenTitleKeywords: ['heartbeat'],
              hideInternalByDefault: true,
            },
            knownWorkspaces: [
              { id: 'w1', name: 'dsh-pinocchio', path: 'D:\\demo-repo', isInternal: false, excluded: false },
            ],
            cacheStats: { sessionCount: 5, turnCount: 42 },
          }
        }
        if (action === 'workspaceScheduleDetail') {
          return {
            ok: true,
            session: { id: payload.sessionId, title: '已归档文档评审', archived: true, totalTurns: 2 },
            phase: null,
            turns: sampleFixture.blocks[1].messages.map((m) => ({
              ...m,
              userText: m.userPreview,
              hasTurnSummary: false,
            })),
            files: ['docs/spec.md'],
          }
        }
        return { ok: true }
      },
      now: () => localTs('2026-12-13T15:54:00'),
    })

    const renderWith = (overrideUi = {}) => {
      fakeReact.reset()
      const ui = Object.assign({}, DEFAULT_WORKSPACE_SCHEDULE_UI, overrideUi)
      const tree = expandTree(
        view.WorkspaceScheduleView({
          snapshot: { scheduleFixture: sampleFixture },
          theme: 'solid',
          scheduleUi: ui,
          onUpdateScheduleUi: (patch) => uiPatches.push(patch),
          onOpenFile: (fp) => openedFiles.push(fp),
          onFileContextMenu: (ev, fp) => contextFiles.push(fp),
        }),
        new Map(),
      )
      return walk(tree)
    }

    // 1. Transposed Split-Table + Horizontal Waterfall view renders day rows, block rows & resize handle
    const tpNodes = renderWith({ layoutMode: 'transposed', span: '3day' })
    assert.ok(
      tpNodes.some((n) => hasClass(n, 'fm-sched-tp-shell')),
      'transposed mode must render split-table shell',
    )
    assert.ok(
      tpNodes.some((n) => hasClass(n, 'fm-sched-tp-resize-handle')),
      'transposed mode must render resize handle',
    )
    assert.ok(
      tpNodes.some((n) => hasClass(n, 'fm-sched-tp-day-group')),
      'transposed mode must render day groups',
    )
    assert.ok(
      tpNodes.some((n) => hasClass(n, 'fm-sched-tp-row')),
      'transposed mode must render session block rows',
    )

    // 2. Week view with hiddenWeekdays=[0, 6] renders 5 columns + topbar N天 pill
    const weekNodes = renderWith({ span: 'week', hiddenWeekdays: [0, 6] })
    const dayHeadCols = weekNodes.filter((n) => hasClass(n, 'fm-sched-day-col'))
    assert.equal(dayHeadCols.length, 5, 'hiding Sat & Sun in week view must render 5 day columns')
    assert.ok(
      weekNodes.some((n) => hasClass(n, 'fm-sched-wk-pill') && textOf(n).includes('5天')),
      'week view must render weekday filter pill showing 5天',
    )

    // 3. Dual-granularity Agenda toggle + message-level agenda rows
    const agendaMsgNodes = renderWith({ sideTab: 'agenda', agendaGranularity: 'message' })
    assert.ok(
      agendaMsgNodes.some((n) => hasClass(n, 'fm-sched-gran-btn')),
      'agenda tab must render 32x32 circular granularity toggle beside dock',
    )
    assert.ok(
      agendaMsgNodes.some((n) => hasClass(n, 'fm-sched-agenda-item') && textOf(n).includes('检查归档脚本状态')),
      'message granularity agenda must expand multi-message blocks into per-message rows',
    )

    // 4. Filter tab swatch button opens 16-swatch + custom hex popover
    const filterNodes = renderWith({ sideTab: 'filter' })
    const swatchDot = filterNodes.find((n) => hasClass(n, 'fm-sched-swatch-dot'))
    assert.ok(swatchDot && typeof swatchDot.props.onClick === 'function')
    swatchDot.props.onClick({
      stopPropagation() {},
      currentTarget: { getBoundingClientRect: () => ({ left: 100, right: 120, top: 200, bottom: 220 }) },
    })
    const afterSwatchNodes = renderWith({ sideTab: 'filter' })
    assert.equal(
      afterSwatchNodes.filter((n) => hasClass(n, 'fm-sched-swatch-opt')).length,
      16,
      'swatch popover must render 16 mineral preset buttons',
    )
    assert.ok(
      afterSwatchNodes.some((n) => hasClass(n, 'fm-sched-swatch-hex-input')),
      'swatch popover must render custom #RRGGBB hex input',
    )
    assert.ok(
      afterSwatchNodes.some((n) => hasClass(n, 'fm-sched-swatch-native-input')),
      'swatch popover must render native color input',
    )
    // Close swatch popover cleanly via escape
    assert.equal(view.consumeEscape(), true)

    // 5. Clicking a multi-message card opens detail popover with interactive file chips (openFile + context menu)
    const gridNodes = renderWith({ span: '3day' })
    const msgRowBtn = gridNodes.find((n) => hasClass(n, 'fm-sched-msg-row') && textOf(n).includes('评审日程交互'))
    assert.ok(msgRowBtn && typeof msgRowBtn.props.onClick === 'function')
    msgRowBtn.props.onClick({
      stopPropagation() {},
      currentTarget: { getBoundingClientRect: () => ({ left: 100, right: 260, top: 120, bottom: 180 }) },
      clientX: 150,
    })
    const popNodes = renderWith({ span: '3day' })
    assert.ok(
      popNodes.some((n) => hasClass(n, 'fm-sched-detail-pop')),
      'clicking message row must open detail popover',
    )
    assert.ok(
      popNodes.some((n) => hasClass(n, 'fm-sched-turn-card') && hasClass(n, 'is-highlighted')),
      'opening popover from message #1 must highlight focused turn row',
    )
    const fileChipMain = popNodes.find((n) => hasClass(n, 'fm-sched-file-chip-main'))
    assert.ok(
      fileChipMain,
      'detail popover must render interactive file chip button from immediate block.messages fallback',
    )
    fileChipMain.props.onClick({ stopPropagation() {} })
    assert.equal(openedFiles.length, 1)
    assert.ok(openedFiles[0].includes('spec.md'))
    const fileChipWrap = popNodes.find((n) => hasClass(n, 'fm-sched-file-chip'))
    if (fileChipWrap && typeof fileChipWrap.props.onContextMenu === 'function') {
      fileChipWrap.props.onContextMenu({ preventDefault() {}, stopPropagation() {} })
      assert.equal(contextFiles.length, 1)
    }

    // 6. Options popover -> open Schedule Settings modal & close via consumeEscape
    const optBtn = popNodes.find((n) => n.props['data-fm-sched-action'] === 'options')
    assert.ok(optBtn && typeof optBtn.props.onClick === 'function')
    optBtn.props.onClick({ stopPropagation() {} })
    const withOptNodes = renderWith({ span: '3day' })
    const settingsBtn = withOptNodes.find((n) => n.props['data-fm-sched-action'] === 'open-settings-modal')
    assert.ok(settingsBtn, 'options menu must expose Schedule Settings entry')
    settingsBtn.props.onClick({ stopPropagation() {} })
    const withModalNodes = renderWith({ span: '3day' })
    assert.ok(
      withModalNodes.some((n) => n.props['data-fm-sched-settings-modal'] === '1'),
      'clicking settings entry must open Schedule Settings modal',
    )
    assert.equal(view.consumeEscape(), true, 'consumeEscape must close Schedule Settings modal first')

    fakeReact.dispose()
  },
)

await run(
  'Review regressions: data-fm-appearance light detection, single-card & message dblclick, no false #1 highlight on phase card, +N唤醒 tooltip, settings rollback & modal flex CSS',
  async () => {
    // 1. detectScheduleColorTheme honors DSH-OS data-fm-appearance="light" / "dark"
    const fakeLightHost = {
      closest(sel) {
        if (sel === '[data-fm-appearance]')
          return { getAttribute: (a) => (a === 'data-fm-appearance' ? 'light' : null) }
        return null
      },
    }
    const fakeDarkHost = {
      closest(sel) {
        if (sel === '[data-fm-appearance]') return { getAttribute: (a) => (a === 'data-fm-appearance' ? 'dark' : null) }
        return null
      },
    }
    assert.equal(detectScheduleColorTheme(fakeLightHost), 'light')
    assert.equal(detectScheduleColorTheme(fakeDarkHost), 'dark')

    // 2. Flex pitfall #28: modal vertical scroll containers protect direct children with flex:0 0 auto
    assert.ok(SUPERVISOR_CSS.includes('.fm-sched-modal-body>*{flex:0 0 auto}'))
    assert.ok(SUPERVISOR_CSS.includes('.fm-sched-settings-ws-list>*{flex:0 0 auto}'))

    // 3. Single-chapter card click does not falsely highlight #1; double-click opens original session;
    //    clicking msg #1 then #2 switches highlight without dblclick; double-clicking msg #2 jumps to turn #2
    const fakeReact = createFakeReact()
    let nowMs = localTs('2026-12-13T15:54:00')
    const jumps = []
    const fixtureWithWakeup = {
      ...sampleFixture,
      blocks: sampleFixture.blocks.map((b) =>
        b.id === 'b-overlap-arch'
          ? {
              ...b,
              endMin: 780,
              durationMin: 120,
              messages: b.messages.map((m, i) => (i === 0 ? { ...m, foldedCount: 3 } : m)),
            }
          : b,
      ),
    }
    const view = createWorkspaceScheduleView({
      h,
      React: fakeReact.api,
      rpc: null,
      now: () => nowMs,
    })
    const renderView = () => {
      fakeReact.reset()
      return walk(
        expandTree(
          view.WorkspaceScheduleView({
            snapshot: { scheduleFixture: fixtureWithWakeup },
            theme: 'solid',
            scheduleUi: DEFAULT_WORKSPACE_SCHEDULE_UI,
            onUpdateScheduleUi: () => {},
            onJumpToSessionTurn: (p) => jumps.push(p),
          }),
          new Map(),
        ),
      )
    }

    const rectEv = {
      stopPropagation() {},
      clientX: 150,
      clientY: 160,
      currentTarget: { getBoundingClientRect: () => ({ left: 100, right: 260, top: 120, bottom: 180 }) },
    }
    let nodes = renderView()
    const phaseCard = nodes.find((n) => n.props['data-fm-sched-block-id'] === 'b-main')
    assert.ok(phaseCard)
    phaseCard.props.onClick(rectEv)
    nodes = renderView()
    assert.equal(
      nodes.some((n) => hasClass(n, 'fm-sched-turn-card') && hasClass(n, 'is-highlighted')),
      false,
      'clicking single-chapter card must NOT falsely highlight #1',
    )
    // Second click within 200ms on same single-chapter card triggers double-click -> open session
    nowMs += 150
    phaseCard.props.onClick(rectEv)
    assert.equal(jumps.length, 1, 'double-clicking single-chapter card must jump to original session')
    assert.equal(jumps[0].sessionId, 's1')

    // Click msg #1 then msg #2 within 100ms -> switches highlight, NO double-click!
    nowMs += 500
    nodes = renderView()
    const msgRow1 = nodes.find((n) => hasClass(n, 'fm-sched-msg-row') && textOf(n).includes('评审日程交互'))
    const msgRow2 = nodes.find((n) => hasClass(n, 'fm-sched-msg-row') && textOf(n).includes('检查归档脚本'))
    assert.ok(msgRow1 && msgRow2)
    msgRow1.props.onClick(rectEv)
    nowMs += 100
    msgRow2.props.onClick(rectEv)
    assert.equal(jumps.length, 1, 'clicking #1 then #2 quickly must NOT trigger false double-click')
    // Double-click msg #2 -> opens original session at turn #2 / seq 12
    nowMs += 100
    msgRow2.props.onClick(rectEv)
    assert.equal(jumps.length, 2, 'double-clicking msg #2 must jump to original session')
    assert.equal(jumps[1].targetTurn, 2)
    assert.equal(jumps[1].targetSeq, 12)

    // 4. Vertical grid hover tooltip renders +3唤醒 badge for folded wakeups
    msgRow1.props.onMouseEnter(rectEv)
    nodes = renderView()
    assert.ok(
      nodes.some((n) => hasClass(n, 'fm-sched-ch-tip') && textOf(n).includes('+3唤醒')),
      'vertical grid message hover tooltip must show +N唤醒 folded wakeup badge',
    )
    fakeReact.dispose()

    // 5. Settings modal rolls back optimistic toggle when save RPC returns ok:false
    const modalReact = createFakeReact()
    const modalEffects = []
    let modalEffIdx = 0
    const modalApi = {
      ...modalReact.api,
      useEffect(fn, deps) {
        const i = modalEffIdx++
        const prev = modalEffects[i]
        const changed =
          !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, k) => d !== prev.deps[k])
        if (changed) {
          if (prev && typeof prev.cleanup === 'function') prev.cleanup()
          modalEffects[i] = { deps, cleanup: fn() }
        }
      },
    }
    const modalRpc = async (action) => {
      if (action === 'workspaceScheduleSettings') {
        return {
          ok: true,
          settings: {
            hiddenWorkspaceIds: [],
            hiddenPathPrefixes: [],
            hiddenTitleKeywords: [],
            hideInternalByDefault: true,
          },
          knownWorkspaces: [],
          cacheStats: { sessionCount: 1, turnCount: 2 },
        }
      }
      return { ok: false, error: '模拟保存失败' }
    }
    const modal = createScheduleSettingsModal({
      h,
      React: modalApi,
    })
    const renderModal = () => {
      modalReact.reset()
      modalEffIdx = 0
      return walk(expandTree(modal({ rpc: modalRpc, onClose: () => {} }), new Map()))
    }
    renderModal()
    await new Promise((r) => setTimeout(r, 10))
    let mNodes = renderModal()
    const internalCb = mNodes.find((n) => n.type === 'input' && n.props.type === 'checkbox')
    assert.ok(internalCb && internalCb.props.checked === true)
    internalCb.props.onChange()
    // Optimistically flips to false while save is in flight
    assert.equal(renderModal().find((n) => n.type === 'input' && n.props.type === 'checkbox').props.checked, false)
    await new Promise((r) => setTimeout(r, 10))
    mNodes = renderModal()
    const afterCb = mNodes.find((n) => n.type === 'input' && n.props.type === 'checkbox')
    assert.equal(afterCb.props.checked, true, 'failed save must roll back checkbox state')
    assert.ok(mNodes.some((n) => textOf(n).includes('模拟保存失败')))
    for (const eff of modalEffects) {
      if (eff && typeof eff.cleanup === 'function') eff.cleanup()
    }
    modalReact.dispose()
  },
)

if (failures.length > 0) {
  console.error(`workspace-schedule-ui.unit.mjs FAILED (${passed} passed, ${failures.length} failed):`)
  for (const f of failures) console.error(' -', f)
  process.exit(1)
}
console.log(`workspace-schedule-ui.unit.mjs PASS (${passed} cases)`)
