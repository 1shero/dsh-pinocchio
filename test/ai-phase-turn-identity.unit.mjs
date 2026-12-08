/**
 * Regression suite for Pitfall #44 (session-fc1dd0f9 phantom chapters & scrambled turns):
 * 1. Canonical seq-anchored Turn identity (Host <-> Client 1:1 parity, mid-turn human injections
 *    as separate turns, text-less subagent-settled burst absorption, silent reminder exclusion);
 * 2. `compaction/prune` re-emitted `tool/result` exclusion on Host, Client (incl. pagination), & Diff;
 * 3. Waterfall (`decorateRowsWithPhaseChapters`) & `TimelineView` seq-range chapter mapping
 *    when multiple chapters split a single Host `data.turn`;
 * 4. `session_phases` `schema_version = 2` auto-invalidation of legacy v1 rows & clean replacement.
 */
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { extractTurnsFromEventRecords, validateAndRepairPhasePlan } from '../lib/ai-phase-service.js'
import { PHASE_SCHEMA_VERSION, createAiTurnSummaryStore } from '../lib/ai-turn-summary-store.js'
import { createAiTurnDiffService } from '../lib/ai-turn-diff.js'
import { createConversationReducer } from '../src/ai/conversation.js'
import { chronologicalRows, deriveRows } from '../src/ai/rows.js'
import { applyTurnTails } from '../src/ai/native-rows.js'
import { extractTimelineTurns } from '../src/ai/turn-summary-client.js'
import { decorateRowsWithPhaseChapters } from '../src/ai/rows-view.js'
import { findCollapsedOwnerPhase } from '../src/ai/phase-unit-controller.js'
import { createTimelineView } from '../src/ai/timeline-view.js'
import { filterTurnsLocally } from '../src/ai/turn-search.js'

let passed = 0
const failures = []

async function run(name, fn) {
  try {
    await fn()
    passed += 1
  } catch (error) {
    failures.push(`${name}: ${error && error.stack ? error.stack : String(error)}`)
  }
}

function h(type, props, ...children) {
  const flat = []
  const push = (item) => {
    if (Array.isArray(item)) {
      for (const sub of item) push(sub)
    } else if (item !== null && item !== undefined && item !== false && item !== true) {
      flat.push(item)
    }
  }
  push(children)
  return { type, props: props || {}, children: flat }
}

function makeReactStub() {
  return {
    createElement: h,
    Fragment: Symbol('Fragment'),
    memo: (fn) => fn,
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useRef: (init) => ({ current: init }),
    useEffect: () => {},
    useLayoutEffect: () => {},
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
  }
}

function findText(node, needle) {
  if (typeof node === 'string') return node.includes(needle)
  if (!node || typeof node !== 'object') return false
  if (Array.isArray(node.children)) {
    for (const c of node.children) {
      if (findText(c, needle)) return true
    }
  }
  return false
}

function findNodes(node, pred, acc = []) {
  if (!node || typeof node !== 'object') return acc
  if (pred(node)) acc.push(node)
  if (Array.isArray(node.children)) for (const c of node.children) findNodes(c, pred, acc)
  return acc
}

function buildDistilledRealSessionEvents() {
  // Mirrors real DSH v4 ordering from session-fc1dd0f9:
  // turn/start -> inbox/spliced -> step/start -> user/message (NO data.turn) ->
  // delivery-accepted -> assistant/message (data.turn=1) -> mid-turn human injection ->
  // subagent-settled burst + repeat-tool-reminder -> Host Turn 2 with compaction/prune re-emits!
  const t0 = 1795110000000
  return [
    { seq: 1, type: 'request/header', time: t0, data: { header: { config: { provider: 'ds', model: 'm1' } } } },
    { seq: 2, type: 'turn/start', time: t0 + 1, data: { turn: 1 } },
    { seq: 3, type: 'step/start', time: t0 + 2, data: { turn: 1, step: 1 } },
    {
      seq: 4,
      type: 'user/message',
      time: t0 + 3,
      data: { source: { kind: 'runtime-context' }, content: [{ type: 'text', text: '<runtime/>' }] },
    },
    {
      seq: 5,
      type: 'user/message',
      time: t0 + 4,
      data: { id: 'u-1', source: { kind: 'user' }, content: [{ type: 'text', text: '新建分支开始重构架构。' }] },
    },
    { seq: 6, type: 'session-log-deepseek/delivery-accepted', time: t0 + 5, data: { throughSeq: 5 } },
    { seq: 7, type: 'session/title', time: t0 + 6, data: { title: '架构重构' } },
    {
      seq: 8,
      type: 'assistant/message',
      time: t0 + 10,
      data: {
        turn: 1,
        step: 1,
        message: {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: '先查看分支并准备重构。' },
            { type: 'text', text: '已创建分支，请提供最新的代码标准。' },
          ],
        },
      },
    },
    {
      seq: 9,
      type: 'tool/call',
      time: t0 + 12,
      data: {
        turn: 1,
        step: 1,
        callId: 'call-t1-a',
        name: 'edit',
        arguments: JSON.stringify({ path: 'src/a.js', old_string: 'old1', new_string: 'new1' }),
      },
    },
    {
      seq: 10,
      type: 'tool/result',
      time: t0 + 14,
      data: {
        turn: 1,
        step: 1,
        message: { role: 'tool', toolCallId: 'call-t1-a', content: [{ type: 'text', text: 'ok' }] },
      },
    },
    // Mid-turn human injection STILL inside Host data.turn = 1 -> MUST become canonical Turn #2!
    {
      seq: 15,
      type: 'user/message',
      time: t0 + 20,
      data: { id: 'u-2', source: { kind: 'user' }, content: [{ type: 'text', text: '这是最新的代码编写标准。' }] },
    },
    { seq: 16, type: 'session-log-deepseek/delivery-accepted', time: t0 + 21, data: { throughSeq: 15 } },
    {
      seq: 17,
      type: 'assistant/message',
      time: t0 + 25,
      data: {
        turn: 1,
        step: 2,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: '收到代码标准，马上派子智能体并行重构。' }],
        },
      },
    },
    // Close Host Turn 1 so sub-1 at seq 20 wakes a standalone TurnTrigger (matching native DSH),
    // while mid-turn rem-1 (seq 23) and sub-2 (seq 28) stay folded as context rows inside that turn.
    { seq: 18, type: 'turn/end', time: t0 + 26, data: { turn: 1, reason: { kind: 'complete' } } },
    // Text-less waking subagent-settled #1 (only reasoning + wait_agent) + inbox-spliced repeat-tool-reminder noise!
    {
      seq: 20,
      type: 'user/message',
      time: t0 + 30,
      data: {
        id: 'sub-1',
        source: { kind: 'subagent-settled' },
        content: [{ type: 'text', text: 'Background subagent rl-1 finished.' }],
      },
    },
    {
      seq: 21,
      type: 'agent/inbox/spliced',
      time: t0 + 31,
      data: {
        target: 'next-step',
        start: 0,
        removedCount: 0,
        inserted: [{ id: 'rem-1', source: { kind: 'repeat-tool-reminder' } }],
      },
    },
    {
      seq: 22,
      type: 'agent/inbox/spliced',
      time: t0 + 32,
      data: { target: 'next-step', start: 0, removedCount: 1, inserted: [] },
    },
    {
      seq: 23,
      type: 'user/message',
      time: t0 + 33,
      data: {
        id: 'rem-1',
        source: { kind: 'repeat-tool-reminder' },
        content: [{ type: 'text', text: 'You are repeating the exact same tool call.' }],
      },
    },
    {
      seq: 24,
      type: 'assistant/message',
      time: t0 + 34,
      data: {
        turn: 1,
        step: 3,
        message: {
          role: 'assistant',
          content: [{ type: 'reasoning', text: '等另一个子智能体结束。' }],
        },
      },
    },
    {
      seq: 25,
      type: 'tool/call',
      time: t0 + 35,
      data: { turn: 1, step: 3, callId: 'call-wait', name: 'wait_agent', arguments: '{}' },
    },
    {
      seq: 26,
      type: 'tool/result',
      time: t0 + 36,
      data: {
        turn: 1,
        step: 3,
        message: { role: 'tool', toolCallId: 'call-wait', content: [{ type: 'text', text: 'done' }] },
      },
    },
    // Subagent-settled #2 produces visible summary reply -> absorbs #1 (startSeq=20..replySeq=31) as canonical Turn #3!
    {
      seq: 28,
      type: 'user/message',
      time: t0 + 40,
      data: {
        id: 'sub-2',
        source: { kind: 'subagent-settled' },
        content: [{ type: 'text', text: 'Background subagent rl-2 finished.' }],
      },
    },
    { seq: 29, type: 'session-log-deepseek/delivery-accepted', time: t0 + 41, data: { throughSeq: 28 } },
    {
      seq: 31,
      type: 'assistant/message',
      time: t0 + 45,
      data: {
        turn: 1,
        step: 4,
        message: { role: 'assistant', content: [{ type: 'text', text: '首批两个子智能体全部完成。' }] },
      },
    },
    { seq: 32, type: 'turn/end', time: t0 + 46, data: { turn: 1, reason: { kind: 'complete' } } },
    // Host Turn 2 -> canonical Turn #4, containing compaction/prune re-emitting Turn 1's tool/result at seq 105!
    { seq: 100, type: 'turn/start', time: t0 + 100, data: { turn: 2 } },
    {
      seq: 101,
      type: 'user/message',
      time: t0 + 101,
      data: { id: 'u-3', source: { kind: 'user' }, content: [{ type: 'text', text: '修复拖拽列宽问题。' }] },
    },
    { seq: 102, type: 'session-log-deepseek/delivery-accepted', time: t0 + 102, data: { throughSeq: 101 } },
    {
      seq: 104,
      type: 'compaction/prune',
      time: t0 + 104,
      data: { shadowedRange: { start: 10, end: 10 }, shadowedSeqs: [10], shadowedTokenCount: 12000 },
    },
    {
      seq: 105,
      type: 'tool/result',
      time: t0 + 105,
      data: {
        turn: 1,
        step: 1,
        message: { role: 'tool', toolCallId: 'call-t1-a', content: [{ type: 'text', text: '[pruned]' }] },
      },
    },
    {
      seq: 106,
      type: 'tool/call',
      time: t0 + 106,
      data: {
        turn: 2,
        step: 1,
        callId: 'call-t2-b',
        name: 'edit',
        arguments: JSON.stringify({ path: 'src/a.js', old_string: 'new1', new_string: 'new2' }),
      },
    },
    {
      seq: 107,
      type: 'tool/result',
      time: t0 + 107,
      data: {
        turn: 2,
        step: 1,
        message: { role: 'tool', toolCallId: 'call-t2-b', content: [{ type: 'text', text: 'ok' }] },
      },
    },
    {
      seq: 108,
      type: 'assistant/message',
      time: t0 + 108,
      data: {
        turn: 2,
        step: 1,
        message: { role: 'assistant', content: [{ type: 'text', text: '已修复拖拽列宽问题。' }] },
      },
    },
    { seq: 109, type: 'turn/end', time: t0 + 109, data: { turn: 2, reason: { kind: 'complete' } } },
    // Host Turn 3 -> canonical Turn #5 (open tail)
    { seq: 120, type: 'turn/start', time: t0 + 120, data: { turn: 3 } },
    {
      seq: 121,
      type: 'user/message',
      time: t0 + 121,
      data: { id: 'u-4', source: { kind: 'user' }, content: [{ type: 'text', text: '合并分支并发布。' }] },
    },
    {
      seq: 122,
      type: 'assistant/message',
      time: t0 + 122,
      data: {
        turn: 3,
        step: 1,
        message: { role: 'assistant', content: [{ type: 'text', text: '已合并分支。' }] },
      },
    },
    { seq: 123, type: 'turn/end', time: t0 + 123, data: { turn: 3, reason: { kind: 'complete' } } },
  ]
}

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'fm-phase-identity-'))

try {
  await run(
    'Host & Client produce identical canonical turns and ignore compaction/prune + repeat-tool-reminder',
    async () => {
      const events = buildDistilledRealSessionEvents()
      const hostTurns = extractTurnsFromEventRecords(events)

      assert.equal(hostTurns.length, 5)
      assert.deepEqual(
        hostTurns.map((t) => ({
          turn: t.turn,
          startSeq: t.startSeq,
          seq: t.seq,
          endSeq: t.endSeq,
          kind: t.triggerKind,
        })),
        [
          { turn: 1, startSeq: 5, seq: 8, endSeq: 10, kind: 'human' },
          { turn: 2, startSeq: 15, seq: 17, endSeq: 17, kind: 'human' },
          { turn: 3, startSeq: 20, seq: 31, endSeq: 31, kind: 'subagent-settled' },
          { turn: 4, startSeq: 101, seq: 108, endSeq: 108, kind: 'human' },
          { turn: 5, startSeq: 121, seq: 122, endSeq: 122, kind: 'human' },
        ],
      )
      // Turn #1 MUST NOT have jumped to seq 105 from compaction/prune!
      assert.equal(hostTurns[0].endSeq, 10)
      assert.equal(hostTurns[2].nonSplittable, true)

      // Client full replay
      const reducer = createConversationReducer({ trace: () => {}, build: 'test' })
      const conv = reducer.createConversation('s-real')
      for (const ev of events) reducer.applyEvent(conv, ev)
      const derived = deriveRows(chronologicalRows(conv.rows), { foldProcess: true, busy: false, activeTurn: null })
      const turnTails = applyTurnTails(derived, {
        changes: conv.changes,
        presented: conv.presented,
        turns: conv.turns,
        rawRows: conv.rows,
      })
      const clientTurns = extractTimelineTurns({ derivedRows: derived, turnTails })

      assert.equal(clientTurns.length, hostTurns.length)
      for (let i = 0; i < hostTurns.length; i += 1) {
        assert.equal(clientTurns[i].turn, hostTurns[i].turn)
        assert.equal(clientTurns[i].startSeq, hostTurns[i].startSeq)
        assert.equal(clientTurns[i].seq, hostTurns[i].seq)
        assert.ok(!clientTurns[i].userExcerpt.includes('repeating the exact same'))
      }

      // Client paginated replay starting at Host Turn 2 (right before compaction/prune at seq 104/105):
      // MUST NOT create phantom Turn 1 tool rows!
      const convPaged = reducer.createConversation('s-real')
      for (const ev of events.filter((e) => e.seq >= 100)) reducer.applyEvent(convPaged, ev)
      const phantomTools = convPaged.rows.filter((r) => r.kind === 'tool' && Number(r.turn) === 1)
      assert.equal(phantomTools.length, 0, 'compaction/prune MUST NOT inject phantom Turn 1 tool row during pagination')

      // Host validateAndRepairPhasePlan stamps opening startSeq & closing endSeq
      const plan = validateAndRepairPhasePlan({
        rawPhases: [
          { startTurn: 1, endTurn: 1, phaseType: 'design', title18: '建分支' },
          { startTurn: 2, endTurn: 3, phaseType: 'implement', title18: '标准与子智能体' },
          { startTurn: 4, endTurn: 4, phaseType: 'debug', title18: '修复列宽' },
        ],
        turns: hostTurns,
        nonSplittableStartTurns: [3],
      })
      assert.equal(plan.phases.length, 3)
      assert.deepEqual(
        plan.phases.map((p) => ({ id: p.phaseId, s: p.startSeq, e: p.endSeq })),
        [
          { id: 'ph-1-1', s: 5, e: 10 },
          { id: 'ph-2-3', s: 15, e: 31 },
          { id: 'ph-4-4', s: 101, e: 108 },
        ],
      )

      // Waterfall seq-range decoration splits Host Turn 1 cleanly into Ch 1 (#1) & Ch 2 (#2-#3) with zero cross-leak
      const decorated = decorateRowsWithPhaseChapters({
        rows: derived,
        phases: plan.phases,
        turns: clientTurns,
        collapsedPhaseIds: new Set(),
        phaseChaptersEnabled: true,
      })
      assert.deepEqual(
        decorated.filter((r) => r.kind === 'phase-header').map((r) => r.phase.phaseId),
        ['ph-1-1', 'ph-2-3', 'ph-4-4'],
      )
      const ch1Members = decorated.filter((r) => r.phaseFrame && r.phaseFrame.phaseId === 'ph-1-1')
      const ch2Members = decorated.filter((r) => r.phaseFrame && r.phaseFrame.phaseId === 'ph-2-3')
      assert.ok(ch1Members.some((r) => r.key === 'seq:5'))
      assert.ok(!ch1Members.some((r) => r.key === 'seq:15'))
      assert.ok(ch2Members.some((r) => r.key === 'seq:15'))
      assert.ok(ch2Members.some((r) => r.key === 'seq:20'))
      assert.ok(ch2Members.some((r) => r.key === 'seq:31'))

      // Paginated client turns anchored against v2 phases preserve exact canonical turn numbers (#4..#5)
      const derivedPaged = deriveRows(chronologicalRows(convPaged.rows), {
        foldProcess: true,
        busy: false,
        activeTurn: null,
      })
      const tailsPaged = applyTurnTails(derivedPaged, {
        changes: convPaged.changes,
        presented: convPaged.presented,
        turns: convPaged.turns,
        rawRows: convPaged.rows,
      })
      const pagedTurns = extractTimelineTurns({
        derivedRows: derivedPaged,
        turnTails: tailsPaged,
        phases: plan.phases,
        hasEarlierHistory: true,
      })
      assert.deepEqual(
        pagedTurns.map((t) => t.turn),
        [4, 5],
      )

      // Diff service skips compaction/prune replay and scopes cleanly by v2 [startSeq, endSeq]
      const diffSvc = createAiTurnDiffService({
        sessionController: {
          events: async () => ({ records: events, hasMore: false }),
        },
      })
      const ch1Diff = await diffSvc.getTurnDiff({
        sessionId: 's-real',
        startSeq: 5,
        endSeq: 10,
        turns: [1],
        filePath: 'src/a.js',
      })
      assert.equal(ch1Diff.ok, true)
      assert.ok(String(ch1Diff.unifiedDiff || '').includes('+new1'))
      assert.ok(!String(ch1Diff.unifiedDiff || '').includes('+new2'))
    },
  )

  await run(
    'schema_version=2 auto-invalidates legacy v1 rows, surfaces Timeline hint, and validates v2 anchors',
    async () => {
      const dir = path.join(root, 'schema-v2')
      const store = createAiTurnSummaryStore({ getSummaryDir: async () => dir })
      try {
        // Seed a legacy v1 row explicitly
        await store.replacePhasesInRange({
          sessionId: 's-v1',
          fromSeq: 1,
          toSeq: 5000,
          phases: [
            {
              phaseId: 'ph-legacy-corrupt',
              startTurn: 27,
              endTurn: 32,
              startSeq: 2247,
              endSeq: 2885,
              title18: '旧版幽灵章',
              schemaVersion: 1,
              frozen: true,
            },
          ],
        })

        const firstRead = await store.getSessionPhases({ sessionId: 's-v1' })
        assert.equal(firstRead.phases.length, 0, 'v1 legacy phases must be auto-invalidated')
        assert.equal(firstRead.staleLegacyCount, 1)
        assert.equal(firstRead.schemaVersion, PHASE_SCHEMA_VERSION)

        // TimelineView renders the upgrade hint when staleLegacyCount > 0 and activePhases is empty
        const { TimelineView } = createTimelineView({ h, React: makeReactStub() })
        const tree = TimelineView({
          sessionId: 's-v1',
          turns: [{ turn: 1, seq: 8, startSeq: 5, endSeq: 10, fullText: 'ok', title22: 'ok' }],
          phases: firstRead.phases,
          staleLegacyCount: firstRead.staleLegacyCount,
          phaseChaptersEnabled: true,
        })
        assert.equal(findText(tree, '已自动忽略旧版章节缓存'), true)

        // Saving v2 phases purges v1 rows and validates startSeq/endSeq anchors cleanly
        await store.replacePhasesInRange({
          sessionId: 's-v1',
          fromSeq: 5,
          toSeq: 31,
          phases: [
            {
              phaseId: 'ph-v2-1',
              startTurn: 1,
              endTurn: 3,
              startSeq: 5,
              endSeq: 31,
              startAnswerHash: 'hash-1',
              endAnswerHash: 'hash-3',
              title18: '新版精准章节',
              frozen: true,
            },
          ],
        })
        const secondRead = await store.getSessionPhases({
          sessionId: 's-v1',
          loadedTurnAnchors: [
            { seq: 8, startSeq: 5, endSeq: 10, answerHash: 'hash-1' },
            { seq: 31, startSeq: 20, endSeq: 31, answerHash: 'hash-3' },
          ],
        })
        assert.equal(secondRead.staleLegacyCount, 0)
        assert.equal(secondRead.phases.length, 1)
        assert.equal(secondRead.phases[0].loaded, true)
        assert.equal(secondRead.phases[0].schemaVersion, PHASE_SCHEMA_VERSION)
      } finally {
        await store.close()
      }
    },
  )

  await run(
    'display-only turn labels (#1..#N + 插话/子智能体 pills, no #a–#b) & Edit Mode drag up/down with real high seqs',
    async () => {
      const events = buildDistilledRealSessionEvents()
      const reducer = createConversationReducer({ trace: () => {}, build: 'test' })
      const conv = reducer.createConversation('s-display')
      for (const ev of events) reducer.applyEvent(conv, ev)
      const derived = deriveRows(chronologicalRows(conv.rows), { foldProcess: true, busy: false, activeTurn: null })
      const turnTails = applyTurnTails(derived, {
        changes: conv.changes,
        presented: conv.presented,
        turns: conv.turns,
        rawRows: conv.rows,
      })
      const clientTurns = extractTimelineTurns({ derivedRows: derived, turnTails })

      // Internal canonical turns remain 1..5, while display labels match the 3 real Host turns (#1, 插话, 子智能体, #2, #3)
      assert.deepEqual(
        clientTurns.map((t) => ({
          turn: t.turn,
          displayTurn: t.displayTurn,
          badge: t.displayBadgeKind,
          label: t.displayBadgeLabel,
        })),
        [
          { turn: 1, displayTurn: 1, badge: 'turn', label: '' },
          { turn: 2, displayTurn: 0, badge: 'steer', label: '插话' },
          { turn: 3, displayTurn: 0, badge: 'subagent', label: '子智能体' },
          { turn: 4, displayTurn: 2, badge: 'turn', label: '' },
          { turn: 5, displayTurn: 3, badge: 'turn', label: '' },
        ],
      )

      // Search local filter preserves display badge metadata
      const steerHits = filterTurnsLocally(clientTurns, '代码编写标准')
      assert.equal(steerHits.length, 1)
      assert.equal(steerHits[0].displayBadgeKind, 'steer')
      assert.equal(steerHits[0].displayBadgeLabel, '插话')

      // Stateful React stub (with dependency-aware useEffect/useLayoutEffect) to drive TimelineView
      const makeStatefulReact = () => {
        const states = []
        const refs = []
        const effDeps = []
        let si = 0
        let ri = 0
        let ei = 0
        let effectFns = []
        const sameDeps = (a, b) =>
          Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))
        const scheduleEffect = (fn, deps) => {
          const idx = ei++
          const prev = effDeps[idx]
          if (deps === undefined || prev === undefined || !sameDeps(prev, deps)) {
            effDeps[idx] = deps
            effectFns.push(fn)
          }
        }
        return {
          beginRender() {
            si = 0
            ri = 0
            ei = 0
            effectFns = []
          },
          flushEffects() {
            for (const fn of effectFns) fn()
          },
          createElement: h,
          Fragment: Symbol('Fragment'),
          memo: (fn) => fn,
          useState(init) {
            const idx = si++
            if (states.length <= idx) states.push(typeof init === 'function' ? init() : init)
            const set = (v) => {
              states[idx] = typeof v === 'function' ? v(states[idx]) : v
            }
            return [states[idx], set]
          },
          useRef(init) {
            const idx = ri++
            if (refs.length <= idx) refs.push({ current: init })
            return refs[idx]
          },
          useEffect: scheduleEffect,
          useLayoutEffect: scheduleEffect,
          useMemo: (fn) => fn(),
          useCallback: (fn) => fn,
        }
      }

      // High real seqs (> 1000) so fake `cut * 10` seqs from phase-editor WOULD break Edit Mode if unfixed!
      const highSeqTurns = [
        {
          turn: 1,
          hostTurn: 1,
          startSeq: 1001,
          seq: 1054,
          endSeq: 1109,
          fullText: '一',
          title22: '一',
          displayTurn: 1,
          displayBadgeKind: 'turn',
          displayBadgeLabel: '',
        },
        {
          turn: 2,
          hostTurn: 1,
          startSeq: 1113,
          seq: 1184,
          endSeq: 1201,
          fullText: '二',
          title22: '二',
          displayTurn: 0,
          displayBadgeKind: 'steer',
          displayBadgeLabel: '插话',
        },
        {
          turn: 3,
          hostTurn: 2,
          startSeq: 1246,
          seq: 1251,
          endSeq: 1353,
          fullText: '三',
          title22: '三',
          displayTurn: 2,
          displayBadgeKind: 'turn',
          displayBadgeLabel: '',
        },
        {
          turn: 4,
          hostTurn: 2,
          startSeq: 1357,
          seq: 1650,
          endSeq: 1650,
          fullText: '四',
          title22: '四',
          displayTurn: 0,
          displayBadgeKind: 'subagent',
          displayBadgeLabel: '子智能体',
        },
        {
          turn: 5,
          hostTurn: 3,
          startSeq: 1658,
          seq: 1699,
          endSeq: 1726,
          fullText: '五',
          title22: '五',
          displayTurn: 3,
          displayBadgeKind: 'turn',
          displayBadgeLabel: '',
        },
      ]
      const highSeqPhases = [
        {
          phaseId: 'ph-a',
          ordinal: 1,
          startTurn: 1,
          endTurn: 2,
          startSeq: 1001,
          endSeq: 1201,
          phaseType: 'design',
          title18: '第一章',
          loaded: true,
        },
        {
          phaseId: 'ph-b',
          ordinal: 2,
          startTurn: 3,
          endTurn: 4,
          startSeq: 1246,
          endSeq: 1650,
          phaseType: 'implement',
          title18: '第二章',
          loaded: true,
        },
      ]

      const R = makeStatefulReact()
      const { TimelineView } = createTimelineView({ h, React: R })
      const renderTl = () => {
        R.beginRender()
        const tree = TimelineView({
          sessionId: 's-edit-drag',
          turns: highSeqTurns,
          phases: highSeqPhases,
          phaseChaptersEnabled: true,
        })
        R.flushEffects()
        return tree
      }

      // 1. Browse mode: topbar shows real 3 轮 (not 5 轮), headers have no `#1–#2` / `#5–#5`, pills render cleanly
      const browseTree = renderTl()
      assert.equal(findText(browseTree, '· 3 轮'), true, 'topbar must show primary human turn count (3 轮)')
      assert.equal(findText(browseTree, '#1–#2'), false, 'chapter header must not show #a–#b range')
      assert.equal(findText(browseTree, '#5–#5'), false, 'ongoing header must not show #5–#5 range')

      // 2. Enter Edit Mode and simulate dragging divider 0 DOWN (pulling turn 3 from ph-b into ph-a) AND UP (back to 2)
      const editBtn = findNodes(browseTree, (n) => n.props && n.props['data-tl-action'] === 'enter-edit')[0]
      assert.ok(editBtn, 'enter-edit button must exist')
      editBtn.props.onClick()
      let editTree = renderTl()

      const collectBlockTurns = (tree) =>
        findNodes(tree, (n) => n.props && n.props['data-ed-phase']).map((blk) => ({
          id: blk.props['data-ed-phase'],
          turns: findNodes(blk, (n) => n.props && n.props['data-turn'] != null).map((r) =>
            Number(r.props['data-turn']),
          ),
        }))

      assert.deepEqual(collectBlockTurns(editTree), [
        { id: 'ph-a', turns: [1, 2] },
        { id: 'ph-b', turns: [3, 4] },
      ])

      // Simulate browser globals for pointer drag DOWN across turn 3, then UP across turn 3!
      const listeners = new Map()
      const prevWin = globalThis.window
      const prevDoc = globalThis.document
      const makeRowDom = (turn, top) => ({
        offsetHeight: 36,
        offsetTop: top,
        offsetParent: null,
        getBoundingClientRect: () => ({ top, height: 36 }),
      })
      const rowTops = new Map([
        [1, 40],
        [2, 80],
        [3, 180],
        [4, 220],
        [5, 320],
      ])
      const fakeTrack = {
        offsetHeight: 400,
        getBoundingClientRect: () => ({ top: 0, height: 400 }),
        contains: () => true,
        querySelector: (sel) => {
          const m = /data-turn="(\d+)"/.exec(sel)
          if (!m) return null
          const tn = Number(m[1])
          return rowTops.has(tn) ? makeRowDom(tn, rowTops.get(tn)) : null
        },
        querySelectorAll: () => [],
      }
      const fakeRoot = {
        querySelector: (sel) => (sel === '.fm-ed-track' ? fakeTrack : { style: {} }),
      }
      // Inject listRef.current onto the mounted list div ref
      const listDiv = findNodes(editTree, (n) => n.props && n.props.role === 'list')[0]
      assert.ok(listDiv && listDiv.props.ref)
      listDiv.props.ref.current = fakeRoot

      globalThis.window = {
        addEventListener: (ev, fn) => listeners.set(ev, fn),
        removeEventListener: (ev) => listeners.delete(ev),
      }
      globalThis.document = {
        body: { classList: { add: () => {}, remove: () => {} } },
        querySelector: () => null,
      }
      try {
        const div0 = findNodes(
          editTree,
          (n) => n.props && n.props['data-divider-idx'] === 0 && n.props['data-tail-cut'] === '0',
        )[0]
        assert.ok(div0, 'divider 0 must exist in edit mode')
        div0.props.onPointerDown({ clientY: 130, preventDefault: () => {} })
        const onMove = listeners.get('pointermove')
        const onUp = listeners.get('pointerup')
        assert.equal(typeof onMove, 'function')

        // Drag DOWN past turn 3 midpoint (180 + 36*0.55 = 199.8 -> clientY=210)
        onMove({ clientY: 210 })
        editTree = renderTl()
        assert.deepEqual(
          collectBlockTurns(editTree),
          [
            { id: 'ph-a', turns: [1, 2, 3] },
            { id: 'ph-b', turns: [4] },
          ],
          'dragging divider DOWN must cleanly move turn 3 into ph-a with zero vanished/duplicated turns!',
        )

        // Drag UP back past turn 3 midpoint (180 + 36*0.45 = 196.2 -> clientY=170)
        onMove({ clientY: 170 })
        editTree = renderTl()
        assert.deepEqual(
          collectBlockTurns(editTree),
          [
            { id: 'ph-a', turns: [1, 2] },
            { id: 'ph-b', turns: [3, 4] },
          ],
          'dragging divider UP must cleanly return turn 3 to ph-b!',
        )
        if (onUp) onUp()
      } finally {
        globalThis.window = prevWin
        globalThis.document = prevDoc
      }
    },
  )

  await run(
    'Host <-> Client multi-block/multi-step answerHash parity & aborted/max-tokens turn/end endSeq alignment',
    async () => {
      const events = [
        // Turn 1: single assistant/message with multiple text blocks
        {
          seq: 10,
          type: 'user/message',
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: '任务1' }] },
        },
        {
          seq: 11,
          type: 'assistant/message',
          data: {
            turn: 1,
            message: {
              role: 'assistant',
              content: [
                { type: 'text', text: '第一段说明' },
                { type: 'text', text: '第二段补充' },
              ],
            },
          },
        },
        { seq: 12, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
        // Turn 2: multi-step assistant/message + tool + aborted turn/end notice
        {
          seq: 20,
          type: 'user/message',
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: '任务2' }] },
        },
        {
          seq: 21,
          type: 'assistant/message',
          data: {
            turn: 2,
            message: {
              role: 'assistant',
              content: [
                { type: 'text', text: '先查看关键文件。' },
                { type: 'tool-call', id: 'tc-multi-1', name: 'read_file', arguments: '{"path":"a.js"}' },
              ],
            },
          },
        },
        {
          seq: 22,
          type: 'tool/call',
          data: { turn: 2, callId: 'tc-multi-1', name: 'read_file', arguments: '{"path":"a.js"}' },
        },
        {
          seq: 23,
          type: 'tool/result',
          data: {
            turn: 2,
            message: { role: 'tool', toolCallId: 'tc-multi-1', content: [{ type: 'text', text: 'ok' }] },
          },
        },
        {
          seq: 24,
          type: 'assistant/message',
          data: {
            turn: 2,
            message: { role: 'assistant', content: [{ type: 'text', text: '已经定位根因，继续处理中。' }] },
          },
        },
        { seq: 25, type: 'turn/end', data: { turn: 2, reason: { kind: 'aborted' } } },
        // Turn 3: multi-step assistant/message + max-tokens turn/end notice
        {
          seq: 30,
          type: 'user/message',
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: '任务3' }] },
        },
        {
          seq: 31,
          type: 'assistant/message',
          data: {
            turn: 3,
            message: { role: 'assistant', content: [{ type: 'text', text: '开始输出详细方案。' }] },
          },
        },
        {
          seq: 32,
          type: 'assistant/message',
          data: {
            turn: 3,
            message: { role: 'assistant', content: [{ type: 'text', text: '方案后半段内容。' }] },
          },
        },
        { seq: 33, type: 'turn/end', data: { turn: 3, reason: { kind: 'max-tokens' } } },
      ]

      const hostTurns = extractTurnsFromEventRecords(events)
      const reducer = createConversationReducer({ trace: () => {}, build: 'test' })
      const conv = reducer.createConversation('s-hash-parity')
      for (const ev of events) reducer.applyEvent(conv, ev)
      const derived = deriveRows(chronologicalRows(conv.rows), { foldProcess: true, busy: false, activeTurn: null })
      const turnTails = applyTurnTails(derived, {
        changes: conv.changes,
        presented: conv.presented,
        turns: conv.turns,
        rawRows: conv.rows,
      })
      const clientTurns = extractTimelineTurns({ derivedRows: derived, turnTails })

      assert.equal(hostTurns.length, 3)
      assert.equal(clientTurns.length, 3)
      for (let i = 0; i < 3; i += 1) {
        assert.equal(
          hostTurns[i].answerHash,
          clientTurns[i].answerHash,
          `turn ${i + 1} Host/Client answerHash must match byte-for-byte`,
        )
        assert.equal(
          hostTurns[i].endSeq,
          clientTurns[i].endSeq,
          `turn ${i + 1} Host/Client endSeq must match (including visible turn/end notices)`,
        )
      }
      assert.equal(hostTurns[1].endSeq, 25, 'aborted turn/end notice seq 25 must be inside turn 2 endSeq')
      assert.equal(hostTurns[2].endSeq, 33, 'max-tokens turn/end notice seq 33 must be inside turn 3 endSeq')
    },
  )

  await run(
    'store.getSessionPhases never drops v2 chapters on legacy newline hashes or mid-turn pagination straddles',
    async () => {
      const dir = path.join(root, 'store-nondestructive')
      const store = createAiTurnSummaryStore({ getSummaryDir: async () => dir })
      try {
        await store.replacePhasesInRange({
          sessionId: 's-keep-all',
          fromSeq: 10,
          toSeq: 220,
          phases: [
            {
              phaseId: 'ph-1',
              startTurn: 1,
              endTurn: 3,
              startSeq: 10,
              endSeq: 50,
              startAnswerHash: 'legacy-nl-h1',
              endAnswerHash: 'legacy-nl-h3',
              title18: '第一章',
              frozen: true,
            },
            {
              phaseId: 'ph-2',
              startTurn: 4,
              endTurn: 8,
              startSeq: 60,
              endSeq: 140,
              startAnswerHash: 'legacy-nl-h4',
              endAnswerHash: 'legacy-nl-h8',
              title18: '第二章（双端多步回复）',
              frozen: true,
            },
            {
              phaseId: 'ph-3',
              startTurn: 9,
              endTurn: 12,
              startSeq: 150,
              endSeq: 220,
              startAnswerHash: 'legacy-nl-h9',
              endAnswerHash: 'legacy-nl-h12',
              title18: '第三章',
              frozen: true,
            },
          ],
        })

        // Full session loaded: Client sends new '\n\n' hashes that differ on BOTH endpoints of ph-2
        const fullRes = await store.getSessionPhases({
          sessionId: 's-keep-all',
          loadedTurnAnchors: [
            { seq: 20, startSeq: 10, endSeq: 20, answerHash: 'legacy-nl-h1' },
            { seq: 50, startSeq: 40, endSeq: 50, answerHash: 'legacy-nl-h3' },
            { seq: 70, startSeq: 60, endSeq: 70, answerHash: 'new-nn-h4' },
            { seq: 140, startSeq: 130, endSeq: 140, answerHash: 'new-nn-h8' },
            { seq: 160, startSeq: 150, endSeq: 160, answerHash: 'new-nn-h9' },
            { seq: 220, startSeq: 210, endSeq: 220, answerHash: 'new-nn-h12' },
          ],
        })
        assert.deepEqual(
          fullRes.phases.map((p) => p.phaseId),
          ['ph-1', 'ph-2', 'ph-3'],
          'full-session read must NEVER drop ph-2 when persisted DB carries legacy hashes',
        )
        assert.deepEqual(
          fullRes.phases.map((p) => p.loaded),
          [true, true, true],
        )

        // Paginated tail starting at seq=100 (straddling ph-2 mid-turn with partial answerHash)
        const straddleRes = await store.getSessionPhases({
          sessionId: 's-keep-all',
          loadedTurnAnchors: [
            { seq: 110, startSeq: 100, endSeq: 110, answerHash: 'partial-mid-turn-hash' },
            { seq: 140, startSeq: 130, endSeq: 140, answerHash: 'partial-end-hash' },
            { seq: 160, startSeq: 150, endSeq: 160, answerHash: 'new-nn-h9' },
            { seq: 220, startSeq: 210, endSeq: 220, answerHash: 'new-nn-h12' },
          ],
        })
        assert.deepEqual(
          straddleRes.phases.map((p) => p.phaseId),
          ['ph-1', 'ph-2', 'ph-3'],
          'paginated straddle read must NEVER drop ph-2 on partial-turn end hash diff',
        )
        assert.deepEqual(
          straddleRes.phases.map((p) => p.loaded),
          [false, true, true],
          'ph-1 strictly before minSeq=100 stays loaded=false while straddling ph-2 & loaded ph-3 are loaded=true',
        )
      } finally {
        await store.close()
      }
    },
  )

  await run(
    'TimelineView browse mode renders prefix & interior gap turns in chronological order without dropping any turn',
    async () => {
      const { TimelineView } = createTimelineView({ h, React: makeReactStub() })
      const turns = Array.from({ length: 10 }, (_, idx) => {
        const n = idx + 1
        return {
          turn: n,
          displayTurn: n,
          displayBadgeKind: 'turn',
          displayBadgeLabel: `#${n}`,
          startSeq: n * 10 - 5,
          seq: n * 10,
          endSeq: n * 10,
          userExcerpt: `用户提问 ${n}`,
          fullText: `回答内容 ${n}`,
          title22: `轮次摘要 ${n}`,
        }
      })

      // Non-contiguous chapters: prefix gap (turns 1..2), ch-a (3..4), interior gap (5..7), ch-b (8..9), open tail (10)
      const gappedTree = TimelineView({
        sessionId: 's-gap',
        turns,
        phases: [
          {
            phaseId: 'ph-a',
            ordinal: 1,
            startTurn: 3,
            endTurn: 4,
            startSeq: 25,
            endSeq: 40,
            phaseType: 'explore',
            title18: '探索阶段',
            loaded: true,
          },
          {
            phaseId: 'ph-b',
            ordinal: 2,
            startTurn: 8,
            endTurn: 9,
            startSeq: 75,
            endSeq: 90,
            phaseType: 'implement',
            title18: '实现阶段',
            loaded: true,
          },
        ],
        phaseChaptersEnabled: true,
      })

      const renderedTurns = findNodes(
        gappedTree,
        (n) => n.type === 'button' && n.props && typeof n.props['data-turn'] === 'number',
      ).map((n) => n.props['data-turn'])
      assert.deepEqual(
        renderedTurns,
        [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
        'ALL 10 turns (prefix gap 1-2, ch-a 3-4, interior gap 5-7, ch-b 8-9, ongoing 10) must render in exact order!',
      )
      const gapContainers = findNodes(
        gappedTree,
        (n) => n.props && typeof n.props['data-tl-ungrouped-gap'] === 'string',
      )
      assert.equal(gapContainers.length, 2, 'should render prefix gap (before ch-a) and interior gap (before ch-b)')

      // Contiguous chapters must emit zero gap wrappers
      const contiguousTree = TimelineView({
        sessionId: 's-contig',
        turns: turns.slice(0, 4),
        phases: [
          {
            phaseId: 'ph-1',
            ordinal: 1,
            startTurn: 1,
            endTurn: 2,
            startSeq: 5,
            endSeq: 20,
            phaseType: 'explore',
            title18: '第一章',
            loaded: true,
          },
          {
            phaseId: 'ph-2',
            ordinal: 2,
            startTurn: 3,
            endTurn: 4,
            startSeq: 25,
            endSeq: 40,
            phaseType: 'implement',
            title18: '第二章',
            loaded: true,
          },
        ],
        phaseChaptersEnabled: true,
      })
      const contigGaps = findNodes(
        contiguousTree,
        (n) => n.props && typeof n.props['data-tl-ungrouped-gap'] === 'string',
      )
      assert.equal(contigGaps.length, 0, 'contiguous chapters should not emit any ungrouped gap wrapper')
    },
  )

  await run(
    'findCollapsedOwnerPhase resolves collapsed chapter by phaseId -> seq -> canonical options.turn (never fooled by Host rawTarget.turn)',
    async () => {
      const phases = [
        { phaseId: 'ph-1', startTurn: 1, endTurn: 11, startSeq: 17, endSeq: 2238 },
        { phaseId: 'ph-2', startTurn: 12, endTurn: 15, startSeq: 2247, endSeq: 2474 },
        { phaseId: 'ph-3', startTurn: 16, endTurn: 24, startSeq: 2482, endSeq: 4357 },
      ]
      const collapsed = new Set(['ph-1', 'ph-2', 'ph-3'])

      // Split Host turn: Host rawTarget.turn=7 (falls inside ph-1 turn range!), real seq=2885 (belongs to ph-3!)
      const bySeq = findCollapsedOwnerPhase(
        phases,
        collapsed,
        'seq:2885',
        { key: 'seq:2885', turn: 7, seq: 2885 },
        { turn: 16, seq: 2885 },
      )
      assert.equal(bySeq && bySeq.phaseId, 'ph-3', 'must match ph-3 by real seq 2885, not ph-1 by Host data.turn 7')

      // Direct phase-header key resolves by phaseId
      const byHeader = findCollapsedOwnerPhase(phases, collapsed, 'phase-header:ph-2', null, { turn: 1 })
      assert.equal(byHeader && byHeader.phaseId, 'ph-2')

      // Seq-less fallback prefers canonical options.turn over Host rawTarget.turn
      const seqLessPhases = phases.map(({ phaseId, startTurn, endTurn }) => ({ phaseId, startTurn, endTurn }))
      const byCanonicalTurn = findCollapsedOwnerPhase(
        seqLessPhases,
        collapsed,
        'row-16',
        { key: 'row-16', turn: 7 },
        { turn: 16 },
      )
      assert.equal(
        byCanonicalTurn && byCanonicalTurn.phaseId,
        'ph-3',
        'seq-less fallback must prefer canonical options.turn over Host rawTarget.turn',
      )
    },
  )
} finally {
  await fsp.rm(root, { recursive: true, force: true }).catch(() => {})
}

if (failures.length > 0) {
  console.error(`ai-phase-turn-identity.unit.mjs FAILED (${passed} passed, ${failures.length} failed):`)
  for (const f of failures) console.error(' -', f)
  process.exit(1)
}
console.log(`ai-phase-turn-identity.unit.mjs PASS (${passed} cases)`)
