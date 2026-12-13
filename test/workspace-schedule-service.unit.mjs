// Unit tests for lib/workspace-schedule-service.js (Host aggregation, SQLite cache, budget partial, Sidechat truth source, detail).
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createAiTurnSummaryStore } from '../lib/ai-turn-summary-store.js'
import { createWorkspaceScheduleService } from '../lib/workspace-schedule-service.js'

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

const TZ_CN = -480
function tsCn(isoLocal) {
  return Date.parse(`${isoLocal}+08:00`)
}

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'fm-schedule-svc-'))

try {
  await run('first getSchedule scans & caches in SQLite; second getSchedule makes 0 events calls; asOfSeq/running triggers rescan', async () => {
    const store = createAiTurnSummaryStore({ getSummaryDir: async () => path.join(root, 'cache-hit') })
    try {
      let eventsCalls = 0
      const sessionRows = [
        {
          sessionId: 's1',
          cwd: 'D:\\proj-a',
          createdAt: tsCn('2026-12-13T09:00:00'),
          updatedAt: tsCn('2026-12-13T09:30:00'),
          running: false,
          projections: { asOfSeq: 10, values: { title: '完成日程索引开发' } },
        },
      ]
      const recordsBySession = {
        s1: [
          {
            seq: 9,
            type: 'user/message',
            time: tsCn('2026-12-13T09:00:00'),
            data: { source: { kind: 'user' }, content: [{ type: 'text', text: '实现 SQLite 日程派生索引缓存表' }] },
          },
          {
            seq: 10,
            type: 'assistant/message',
            time: tsCn('2026-12-13T09:25:00'),
            data: {
              turn: 1,
              message: {
                role: 'assistant',
                content: [
                  { type: 'tool-call', id: 'c1', name: 'edit', arguments: JSON.stringify({ path: 'lib/store.js' }) },
                  { type: 'text', text: '已完成 schedule_turn_index 表与读写接口。' },
                ],
              },
            },
          },
        ],
      }

      const fakeCtrl = {
        async list() {
          return sessionRows.slice()
        },
        async events(req) {
          eventsCalls += 1
          const sid = req.address.sessionId
          return { records: (recordsBySession[sid] || []).slice(), hasMore: false }
        },
      }

      const svc = createWorkspaceScheduleService({
        sessionController: () => fakeCtrl,
        workspaceViews: () => [{ id: 'ws-a', path: 'D:\\proj-a', title: 'proj-a', updatedAt: tsCn('2026-12-13T09:30:00'), sessionIds: ['s1'] }],
        archivedSessionIds: () => [],
        hiddenSessionIds: () => [],
        hiddenPaths: () => [],
        turnSummaryStore: store,
      })

      const params = {
        rangeStartMs: tsCn('2026-12-11T00:00:00'),
        rangeEndMs: tsCn('2026-12-13T23:59:59'),
        monthStartMs: tsCn('2026-12-01T00:00:00'),
        monthEndMs: tsCn('2026-12-31T23:59:59'),
        tzOffsetMin: TZ_CN,
      }

      const r1 = await svc.getSchedule(params)
      assert.equal(r1.ok, true)
      assert.equal(r1.available, true)
      assert.equal(r1.partial, false)
      assert.equal(eventsCalls, 1)
      assert.equal(r1.blocks.length, 1)
      assert.equal(r1.blocks[0].title, '实现 SQLite 日程派生索引缓存表')
      assert.equal(r1.workspaces[0].createdAt, tsCn('2026-12-13T09:00:00'), 'workspace createdAt falls back to earliest session createdAt')

      // Second call with unchanged asOfSeq makes ZERO events calls
      const r2 = await svc.getSchedule(params)
      assert.equal(eventsCalls, 1)
      assert.equal(r2.blocks.length, 1)

      // Advancing asOfSeq + running: true with in-flight tail triggers targeted rescan
      sessionRows[0].running = true
      sessionRows[0].updatedAt = tsCn('2026-12-13T10:10:00')
      sessionRows[0].projections.asOfSeq = 11
      recordsBySession.s1.push({
        seq: 11,
        type: 'user/message',
        time: tsCn('2026-12-13T10:10:00'),
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: '继续补充单测并验证通过' }] },
      })

      const r3 = await svc.getSchedule(params)
      assert.equal(eventsCalls, 2)
      assert.equal(r3.blocks.length, 2)
      assert.equal(r3.blocks[1].isLive, true)
      assert.equal(r3.blocks[1].snippet, '正在处理中…')
    } finally {
      await store.close()
    }
  })

  await run('tight budgetMs returns partial=true prioritizing main range first, subsequent call completes', async () => {
    const store = createAiTurnSummaryStore({ getSummaryDir: async () => path.join(root, 'budget') })
    try {
      const scannedOrder = []
      const fakeCtrl = {
        async list() {
          return [
            {
              sessionId: 's-month-only',
              cwd: 'D:\\proj-a',
              createdAt: tsCn('2026-12-03T10:00:00'),
              updatedAt: tsCn('2026-12-03T10:30:00'),
              running: false,
              projections: { asOfSeq: 2, values: { title: '月初任务' } },
            },
            {
              sessionId: 's-main-range',
              cwd: 'D:\\proj-a',
              createdAt: tsCn('2026-12-13T10:00:00'),
              updatedAt: tsCn('2026-12-13T10:30:00'),
              running: false,
              projections: { asOfSeq: 2, values: { title: '主窗口任务' } },
            },
          ]
        },
        async events(req) {
          const sid = req.address.sessionId
          scannedOrder.push(sid)
          await new Promise((r) => setTimeout(r, 18))
          const baseTs = sid === 's-main-range' ? tsCn('2026-12-13T10:00:00') : tsCn('2026-12-03T10:00:00')
          return {
            records: [
              { seq: 1, type: 'user/message', time: baseTs, data: { source: { kind: 'user' }, content: [{ type: 'text', text: `执行任务 ${sid}` }] } },
              { seq: 2, type: 'assistant/message', time: baseTs + 600000, data: { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: '已完成。' }] } } },
            ],
            hasMore: false,
          }
        },
      }
      const svc = createWorkspaceScheduleService({
        sessionController: () => fakeCtrl,
        workspaceViews: () => [{ id: 'ws-a', path: 'D:\\proj-a', title: 'proj-a', sessionIds: ['s-month-only', 's-main-range'] }],
        turnSummaryStore: store,
      })

      const baseReq = {
        rangeStartMs: tsCn('2026-12-11T00:00:00'),
        rangeEndMs: tsCn('2026-12-13T23:59:59'),
        monthStartMs: tsCn('2026-12-01T00:00:00'),
        monthEndMs: tsCn('2026-12-31T23:59:59'),
        tzOffsetMin: TZ_CN,
      }
      const p1 = await svc.getSchedule({ ...baseReq, budgetMs: 5 })
      assert.equal(p1.partial, true)
      assert.equal(p1.syncedCount, 1)
      assert.equal(p1.totalCandidates, 2)
      assert.equal(scannedOrder[0], 's-main-range', 'main range session must be scanned before month-only session')

      const p2 = await svc.getSchedule({ ...baseReq, budgetMs: 2000 })
      assert.equal(p2.partial, false)
      assert.equal(p2.syncedCount, 2)
      assert.equal(p2.blocks.length, 2, 'blocks returns full month+range envelope')
    } finally {
      await store.close()
    }
  })

  await run('Review Focus #2: aiSidechatStore truth source (unpromoted vs promoted sidechat) & workspace attribution', async () => {
    const store = createAiTurnSummaryStore({ getSummaryDir: async () => path.join(root, 'sidechat') })
    try {
      // Simulate promoted sidechat STILL having session_forks.is_sidechat = 1 in SQLite
      await store.recordFork({
        childSessionId: 's-promoted',
        parentSessionId: 's-parent',
        forkAtSeq: 10,
        isSidechat: true,
      })
      await store.recordFork({
        childSessionId: 's-unpromoted',
        parentSessionId: 's-parent',
        forkAtSeq: 10,
        isSidechat: true,
      })

      const fakeSidechatStore = {
        async list() {
          return [
            {
              sessionId: 's-unpromoted',
              parentSessionId: 's-parent',
              parentTitle: '主对话',
              workspacePath: 'D:\\proj-a',
              forkAtSeq: 10,
              title: '顺便问下时区转换',
              archived: false,
              promoted: false,
              trashedByParent: false,
            },
            {
              sessionId: 's-promoted',
              parentSessionId: 's-parent',
              parentTitle: '主对话',
              workspacePath: 'D:\\proj-a',
              forkAtSeq: 10,
              title: '已转正为普通会话',
              archived: false,
              promoted: true,
              trashedByParent: false,
            },
          ]
        },
      }

      const fakeCtrl = {
        async list() {
          return [
            {
              sessionId: 's-parent',
              cwd: 'D:\\proj-a',
              createdAt: tsCn('2026-12-13T09:00:00'),
              updatedAt: tsCn('2026-12-13T09:20:00'),
              running: false,
              projections: { asOfSeq: 10, values: { title: '主对话' } },
            },
            {
              sessionId: 's-promoted',
              cwd: 'D:\\proj-a',
              parentSessionId: 's-parent',
              createdAt: tsCn('2026-12-13T10:00:00'),
              updatedAt: tsCn('2026-12-13T10:20:00'),
              running: false,
              projections: { asOfSeq: 14, values: { title: '已转正为普通会话' } },
            },
            {
              sessionId: 's-unpromoted',
              cwd: 'D:\\data\\internal-workspace\\temp\\sc-1',
              parentSessionId: 's-parent',
              createdAt: tsCn('2026-12-13T11:00:00'),
              updatedAt: tsCn('2026-12-13T11:10:00'),
              running: false,
              projections: { asOfSeq: 12, values: { title: '顺便问下时区转换' } },
            },
          ]
        },
        async events(req) {
          const sid = req.address.sessionId
          if (sid === 's-parent') {
            return {
              records: [
                { seq: 9, type: 'user/message', time: tsCn('2026-12-13T09:00:00'), data: { source: { kind: 'user' }, content: [{ type: 'text', text: '主对话原始任务内容' }] } },
                { seq: 10, type: 'assistant/message', time: tsCn('2026-12-13T09:15:00'), data: { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: '主对话回复' }] } } },
              ],
              hasMore: false,
            }
          }
          if (sid === 's-promoted') {
            return {
              records: [
                { seq: 9, type: 'user/message', time: tsCn('2026-12-13T09:00:00'), data: { source: { kind: 'user' }, content: [{ type: 'text', text: '继承的父提问' }] } },
                { seq: 10, type: 'assistant/message', time: tsCn('2026-12-13T09:15:00'), data: { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: '继承的父回复' }] } } },
                { seq: 13, type: 'user/message', time: tsCn('2026-12-13T10:00:00'), data: { source: { kind: 'user' }, content: [{ type: 'text', text: '转正后的独立任务内容' }] } },
                { seq: 14, type: 'assistant/message', time: tsCn('2026-12-13T10:15:00'), data: { turn: 2, message: { role: 'assistant', content: [{ type: 'text', text: '转正回复' }] } } },
              ],
              hasMore: false,
            }
          }
          return {
            records: [
              { seq: 9, type: 'user/message', time: tsCn('2026-12-13T09:00:00'), data: { source: { kind: 'user' }, content: [{ type: 'text', text: '继承的父提问' }] } },
              { seq: 10, type: 'assistant/message', time: tsCn('2026-12-13T09:15:00'), data: { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: '继承的父回复' }] } } },
              { seq: 11, type: 'user/message', time: tsCn('2026-12-13T11:00:00'), data: { source: { kind: 'user' }, content: [{ type: 'text', text: '顺便问一下时区处理细节' }] } },
              { seq: 12, type: 'assistant/message', time: tsCn('2026-12-13T11:08:00'), data: { turn: 2, message: { role: 'assistant', content: [{ type: 'text', text: '使用 tzOffsetMin 对齐。' }] } } },
            ],
            hasMore: false,
          }
        },
      }

      const svc = createWorkspaceScheduleService({
        sessionController: () => fakeCtrl,
        workspaceViews: () => [{ id: 'ws-a', path: 'D:\\proj-a', title: 'proj-a', sessionIds: ['s-parent', 's-promoted'] }],
        hiddenSessionIds: () => ['s-unpromoted'],
        hiddenPaths: () => ['D:\\data\\internal-workspace'],
        turnSummaryStore: store,
        sidechatStore: fakeSidechatStore,
      })

      const baseReq = {
        rangeStartMs: tsCn('2026-12-13T00:00:00'),
        rangeEndMs: tsCn('2026-12-13T23:59:59'),
        monthStartMs: tsCn('2026-12-01T00:00:00'),
        monthEndMs: tsCn('2026-12-31T23:59:59'),
        tzOffsetMin: TZ_CN,
      }

      // includeSidechat: false -> s-parent & s-promoted visible (s-promoted isSidechat=false!), s-unpromoted hidden
      const rOff = await svc.getSchedule({ ...baseReq, includeSidechat: false })
      assert.deepEqual(rOff.blocks.map((b) => b.sessionId).sort(), ['s-parent', 's-promoted'])
      const promotedBlock = rOff.blocks.find((b) => b.sessionId === 's-promoted')
      assert.equal(promotedBlock.isSidechat, false)
      assert.equal(promotedBlock.turnCount, 1, 'inherited turns <= forkAtSeq(10) must be deduplicated')

      // includeSidechat: true -> s-unpromoted bypasses internal-workspace/temp hiding & attributes to ws-a!
      const rOn = await svc.getSchedule({ ...baseReq, includeSidechat: true })
      const scBlock = rOn.blocks.find((b) => b.sessionId === 's-unpromoted')
      assert.ok(scBlock, 'unpromoted sidechat must appear when includeSidechat=true')
      assert.equal(scBlock.isSidechat, true)
      assert.equal(scBlock.workspaceId, 'ws-a')
      assert.equal(scBlock.workspaceName, 'proj-a')
      assert.equal(scBlock.turnCount, 1)
    } finally {
      await store.close()
    }
  })

  await run('getScheduleDetail returns exact [startSeq, endSeq] turns, summary preference, phase.recap200 & deduped files', async () => {
    const store = createAiTurnSummaryStore({ getSummaryDir: async () => path.join(root, 'detail') })
    try {
      await store.replacePhasesInRange({
        sessionId: 's-det',
        fromSeq: 1,
        toSeq: 30,
        phases: [
          {
            phaseId: 'ph-det-1',
            ordinal: 1,
            startTurn: 1,
            endTurn: 2,
            startSeq: 1,
            endSeq: 20,
            phaseType: 'implement',
            title18: '实现详情读取接口',
            oneLine36: '按需拉取日程块逐轮详情',
            recap200: '完整阶段复盘：按需读取指定 seq 区间的用户输入、摘要与改动文件列表。',
            schemaVersion: 2,
          },
        ],
      })
      await store.upsertSummary({
        sessionId: 's-det',
        seq: 10,
        turn: 1,
        answerHash: 'ah1',
        promptHash: 'ph1',
        title22: '完成第一轮',
        summary200: '缓存摘要：第一轮已完成核心路由骨架。',
        modelId: 'flash',
      })

      const fakeCtrl = {
        async list() {
          return [
            {
              sessionId: 's-det',
              cwd: 'D:\\proj-a',
              createdAt: tsCn('2026-12-13T10:00:00'),
              updatedAt: tsCn('2026-12-13T10:30:00'),
              running: false,
              projections: { asOfSeq: 30, values: { title: '详情接口开发' } },
            },
          ]
        },
        async events() {
          return {
            records: [
              { seq: 1, type: 'user/message', time: tsCn('2026-12-13T10:00:00'), data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第一轮需求：' + 'A'.repeat(600) }] } },
              {
                seq: 10,
                type: 'assistant/message',
                time: tsCn('2026-12-13T10:10:00'),
                data: {
                  turn: 1,
                  message: {
                    role: 'assistant',
                    content: [
                      { type: 'tool-call', id: 't1', name: 'write', arguments: JSON.stringify({ path: 'lib/a.js' }) },
                      { type: 'text', text: '原始长回复 1' },
                    ],
                  },
                },
              },
              { seq: 15, type: 'user/message', time: tsCn('2026-12-13T10:15:00'), data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第二轮补充边界处理' }] } },
              {
                seq: 20,
                type: 'assistant/message',
                time: tsCn('2026-12-13T10:25:00'),
                data: {
                  turn: 2,
                  message: {
                    role: 'assistant',
                    content: [
                      { type: 'tool-call', id: 't2', name: 'edit', arguments: JSON.stringify({ path: 'lib/a.js' }) },
                      { type: 'tool-call', id: 't3', name: 'edit', arguments: JSON.stringify({ path: 'lib/b.js' }) },
                      { type: 'text', text: '原始回复 2：' + 'B'.repeat(400) },
                    ],
                  },
                },
              },
              { seq: 25, type: 'user/message', time: tsCn('2026-12-13T10:40:00'), data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第三轮超出范围' }] } },
              { seq: 30, type: 'assistant/message', time: tsCn('2026-12-13T10:45:00'), data: { turn: 3, message: { role: 'assistant', content: [{ type: 'text', text: '第三轮回复' }] } } },
            ],
            hasMore: false,
          }
        },
      }

      const svc = createWorkspaceScheduleService({
        sessionController: () => fakeCtrl,
        workspaceViews: () => [{ id: 'ws-a', path: 'D:\\proj-a', title: 'proj-a', sessionIds: ['s-det'] }],
        turnSummaryStore: store,
      })

      const detail = await svc.getScheduleDetail({
        sessionId: 's-det',
        startSeq: 1,
        endSeq: 20,
        phaseId: 'ph-det-1',
      })
      assert.equal(detail.ok, true)
      assert.equal(detail.phase.id, 'ph-det-1')
      assert.ok(detail.phase.recap200.includes('完整阶段复盘'))
      assert.equal(detail.turns.length, 2)
      assert.ok(Array.from(detail.turns[0].userText).length <= 500)
      assert.equal(detail.turns[0].hasTurnSummary, true)
      assert.equal(detail.turns[0].replyPreview, '缓存摘要：第一轮已完成核心路由骨架。')
      assert.equal(detail.turns[1].hasTurnSummary, false)
      assert.ok(Array.from(detail.turns[1].replyPreview).length <= 320)
      assert.deepEqual(detail.files, ['lib/a.js', 'lib/b.js'])
    } finally {
      await store.close()
    }
  })

  await run('Review Important #6: idle aborted trailing turn hits SQLite cache on 2nd poll and is NOT flagged isLive; scan error does not lock partial=true', async () => {
    const store = createAiTurnSummaryStore({ getSummaryDir: async () => path.join(root, 'idle-abort') })
    try {
      let eventsCalls = 0
      const fakeCtrl = {
        async list() {
          return [
            {
              sessionId: 's-abort',
              cwd: 'D:\\proj-a',
              createdAt: tsCn('2026-12-13T09:00:00'),
              updatedAt: tsCn('2026-12-13T09:05:00'),
              running: false,
              projections: { asOfSeq: 5, values: { title: '中断会话' } },
            },
            {
              sessionId: 's-corrupt',
              cwd: 'D:\\proj-a',
              createdAt: tsCn('2026-12-13T09:10:00'),
              updatedAt: tsCn('2026-12-13T09:15:00'),
              running: false,
              projections: { asOfSeq: 3, values: { title: '损坏会话' } },
            },
          ]
        },
        async events(req) {
          eventsCalls += 1
          if (req.address.sessionId === 's-corrupt') throw new Error('corrupt-log')
          return {
            records: [
              { seq: 4, type: 'user/message', time: tsCn('2026-12-13T09:00:00'), data: { source: { kind: 'user' }, content: [{ type: 'text', text: '执行后被用户中途取消的请求' }] } },
              { seq: 5, type: 'turn/end', time: tsCn('2026-12-13T09:02:00'), data: { reason: { kind: 'aborted' } } },
            ],
            hasMore: false,
          }
        },
      }
      const svc = createWorkspaceScheduleService({
        sessionController: () => fakeCtrl,
        workspaceViews: () => [{ id: 'ws-a', path: 'D:\\proj-a', title: 'proj-a', sessionIds: ['s-abort', 's-corrupt'] }],
        turnSummaryStore: store,
      })
      const req = {
        rangeStartMs: tsCn('2026-12-13T00:00:00'),
        rangeEndMs: tsCn('2026-12-13T23:59:59'),
        monthStartMs: tsCn('2026-12-01T00:00:00'),
        monthEndMs: tsCn('2026-12-31T23:59:59'),
        tzOffsetMin: TZ_CN,
      }
      const r1 = await svc.getSchedule(req)
      assert.equal(r1.partial, false, 'scan error without budget exhaustion must NOT lock partial=true')
      const abortBlock = r1.blocks.find((b) => b.sessionId === 's-abort')
      assert.ok(abortBlock)
      assert.equal(abortBlock.isLive, false, 'idle aborted session must NOT be marked isLive')

      const callsAfterFirst = eventsCalls
      await svc.getSchedule(req)
      // s-abort must hit SQLite cache (only s-corrupt retried, so delta === 1 not 2)
      assert.equal(eventsCalls - callsAfterFirst, 1, 'idle aborted session must hit SQLite cache on subsequent polls')
    } finally {
      await store.close()
    }
  })
} finally {
  await fsp.rm(root, { recursive: true, force: true }).catch(() => {})
}

if (failures.length > 0) {
  console.error(`workspace-schedule-service.unit.mjs FAILED (${passed} passed, ${failures.length} failed):`)
  for (const f of failures) console.error(' -', f)
  process.exit(1)
}
console.log(`workspace-schedule-service.unit.mjs PASS (${passed} cases)`)
