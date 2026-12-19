// Unit tests for lib/workspace-schedule-service.js (Host aggregation, SQLite cache, budget partial, Sidechat truth source, detail).
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createAiTurnSummaryStore } from '../lib/ai-turn-summary-store.js'
import {
  INTERNAL_WORKSPACE_MARKER,
  classifyInternalWorkspaces,
  createInternalWorkspaceManager,
} from '../lib/internal-workspaces.js'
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
  await run(
    'first getSchedule scans & caches in SQLite; second getSchedule makes 0 events calls; asOfSeq/running triggers rescan',
    async () => {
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
          workspaceViews: () => [
            {
              id: 'ws-a',
              path: 'D:\\proj-a',
              title: 'proj-a',
              updatedAt: tsCn('2026-12-13T09:30:00'),
              sessionIds: ['s1'],
            },
          ],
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
        assert.equal(
          r1.workspaces[0].createdAt,
          tsCn('2026-12-13T09:00:00'),
          'workspace createdAt falls back to earliest session createdAt',
        )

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
    },
  )

  await run(
    'tight budgetMs returns partial=true prioritizing main range first, subsequent call completes',
    async () => {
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
                {
                  seq: 1,
                  type: 'user/message',
                  time: baseTs,
                  data: { source: { kind: 'user' }, content: [{ type: 'text', text: `执行任务 ${sid}` }] },
                },
                {
                  seq: 2,
                  type: 'assistant/message',
                  time: baseTs + 600000,
                  data: { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: '已完成。' }] } },
                },
              ],
              hasMore: false,
            }
          },
        }
        const svc = createWorkspaceScheduleService({
          sessionController: () => fakeCtrl,
          workspaceViews: () => [
            { id: 'ws-a', path: 'D:\\proj-a', title: 'proj-a', sessionIds: ['s-month-only', 's-main-range'] },
          ],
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
    },
  )

  await run(
    'Review Focus #2: aiSidechatStore truth source (unpromoted vs promoted sidechat) & workspace attribution',
    async () => {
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
                  {
                    seq: 9,
                    type: 'user/message',
                    time: tsCn('2026-12-13T09:00:00'),
                    data: { source: { kind: 'user' }, content: [{ type: 'text', text: '主对话原始任务内容' }] },
                  },
                  {
                    seq: 10,
                    type: 'assistant/message',
                    time: tsCn('2026-12-13T09:15:00'),
                    data: { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: '主对话回复' }] } },
                  },
                ],
                hasMore: false,
              }
            }
            if (sid === 's-promoted') {
              return {
                records: [
                  {
                    seq: 9,
                    type: 'user/message',
                    time: tsCn('2026-12-13T09:00:00'),
                    data: { source: { kind: 'user' }, content: [{ type: 'text', text: '继承的父提问' }] },
                  },
                  {
                    seq: 10,
                    type: 'assistant/message',
                    time: tsCn('2026-12-13T09:15:00'),
                    data: {
                      turn: 1,
                      message: { role: 'assistant', content: [{ type: 'text', text: '继承的父回复' }] },
                    },
                  },
                  {
                    seq: 13,
                    type: 'user/message',
                    time: tsCn('2026-12-13T10:00:00'),
                    data: { source: { kind: 'user' }, content: [{ type: 'text', text: '转正后的独立任务内容' }] },
                  },
                  {
                    seq: 14,
                    type: 'assistant/message',
                    time: tsCn('2026-12-13T10:15:00'),
                    data: { turn: 2, message: { role: 'assistant', content: [{ type: 'text', text: '转正回复' }] } },
                  },
                ],
                hasMore: false,
              }
            }
            return {
              records: [
                {
                  seq: 9,
                  type: 'user/message',
                  time: tsCn('2026-12-13T09:00:00'),
                  data: { source: { kind: 'user' }, content: [{ type: 'text', text: '继承的父提问' }] },
                },
                {
                  seq: 10,
                  type: 'assistant/message',
                  time: tsCn('2026-12-13T09:15:00'),
                  data: { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: '继承的父回复' }] } },
                },
                {
                  seq: 11,
                  type: 'user/message',
                  time: tsCn('2026-12-13T11:00:00'),
                  data: { source: { kind: 'user' }, content: [{ type: 'text', text: '顺便问一下时区处理细节' }] },
                },
                {
                  seq: 12,
                  type: 'assistant/message',
                  time: tsCn('2026-12-13T11:08:00'),
                  data: {
                    turn: 2,
                    message: { role: 'assistant', content: [{ type: 'text', text: '使用 tzOffsetMin 对齐。' }] },
                  },
                },
              ],
              hasMore: false,
            }
          },
        }

        const svc = createWorkspaceScheduleService({
          sessionController: () => fakeCtrl,
          workspaceViews: () => [
            { id: 'ws-a', path: 'D:\\proj-a', title: 'proj-a', sessionIds: ['s-parent', 's-promoted'] },
          ],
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
    },
  )

  await run(
    'getScheduleDetail returns exact [startSeq, endSeq] turns, summary preference, phase.recap200 & deduped files',
    async () => {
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
                {
                  seq: 1,
                  type: 'user/message',
                  time: tsCn('2026-12-13T10:00:00'),
                  data: {
                    source: { kind: 'user' },
                    content: [{ type: 'text', text: '第一轮需求：' + 'A'.repeat(600) }],
                  },
                },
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
                {
                  seq: 15,
                  type: 'user/message',
                  time: tsCn('2026-12-13T10:15:00'),
                  data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第二轮补充边界处理' }] },
                },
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
                {
                  seq: 25,
                  type: 'user/message',
                  time: tsCn('2026-12-13T10:40:00'),
                  data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第三轮超出范围' }] },
                },
                {
                  seq: 30,
                  type: 'assistant/message',
                  time: tsCn('2026-12-13T10:45:00'),
                  data: { turn: 3, message: { role: 'assistant', content: [{ type: 'text', text: '第三轮回复' }] } },
                },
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
    },
  )

  await run(
    'Review Important #6: idle aborted trailing turn hits SQLite cache on 2nd poll and is NOT flagged isLive; scan error does not lock partial=true',
    async () => {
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
                {
                  seq: 4,
                  type: 'user/message',
                  time: tsCn('2026-12-13T09:00:00'),
                  data: { source: { kind: 'user' }, content: [{ type: 'text', text: '执行后被用户中途取消的请求' }] },
                },
                { seq: 5, type: 'turn/end', time: tsCn('2026-12-13T09:02:00'), data: { reason: { kind: 'aborted' } } },
              ],
              hasMore: false,
            }
          },
        }
        const svc = createWorkspaceScheduleService({
          sessionController: () => fakeCtrl,
          workspaceViews: () => [
            { id: 'ws-a', path: 'D:\\proj-a', title: 'proj-a', sessionIds: ['s-abort', 's-corrupt'] },
          ],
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
        // s-abort must hit SQLite cache (and s-corrupt is cooled down, so 0 extra events calls; certainly never re-scans s-abort)
        assert.equal(
          eventsCalls - callsAfterFirst,
          0,
          'idle aborted session must hit SQLite cache & failing session must respect cooldown',
        )
      } finally {
        await store.close()
      }
    },
  )

  await run(
    'Regression: ctrl.events & ctrl.list receive valid AbortSignal (throwIfAborted), overlapping calls dedupe per-session & cap global concurrency (default <= 4, configurable), budget stops on errors',
    async () => {
      const store = createAiTurnSummaryStore({ getSummaryDir: async () => path.join(root, 'signal-and-dedupe') })
      try {
        let nowMs = tsCn('2026-12-13T18:00:00')
        const scanCounts = new Map()
        let activeEvents = 0
        let peakActiveEvents = 0
        const signalErrors = []

        const fakeCtrl = {
          async list(_req, signal) {
            signal.throwIfAborted()
            return [
              {
                sessionId: 'sig-1',
                cwd: 'D:\\proj-a',
                createdAt: tsCn('2026-12-13T09:00:00'),
                updatedAt: tsCn('2026-12-13T09:10:00'),
                running: false,
                projections: { asOfSeq: 10, values: { title: 'S1' } },
              },
              {
                sessionId: 'sig-2',
                cwd: 'D:\\proj-a',
                createdAt: tsCn('2026-12-13T10:00:00'),
                updatedAt: tsCn('2026-12-13T10:10:00'),
                running: false,
                projections: { asOfSeq: 10, values: { title: 'S2' } },
              },
              {
                sessionId: 'sig-3',
                cwd: 'D:\\proj-a',
                createdAt: tsCn('2026-12-13T11:00:00'),
                updatedAt: tsCn('2026-12-13T11:10:00'),
                running: false,
                projections: { asOfSeq: 10, values: { title: 'S3' } },
              },
              {
                sessionId: 'sig-4',
                cwd: 'D:\\proj-a',
                createdAt: tsCn('2026-12-13T12:00:00'),
                updatedAt: tsCn('2026-12-13T12:10:00'),
                running: false,
                projections: { asOfSeq: 10, values: { title: 'S4' } },
              },
            ]
          },
          async events(req, signal) {
            // Real DSH Host calls signal.throwIfAborted() unconditionally!
            signal.throwIfAborted()
            const sid = req.address.sessionId
            scanCounts.set(sid, (scanCounts.get(sid) || 0) + 1)
            activeEvents += 1
            if (activeEvents > peakActiveEvents) peakActiveEvents = activeEvents
            try {
              await new Promise((r) => setTimeout(r, 18))
              return {
                records: [
                  {
                    seq: 1,
                    type: 'user/message',
                    time: tsCn('2026-12-13T10:00:00'),
                    data: { source: { kind: 'user' }, content: [{ type: 'text', text: `任务 ${sid}` }] },
                  },
                  {
                    seq: 10,
                    type: 'assistant/message',
                    time: tsCn('2026-12-13T10:08:00'),
                    data: { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: `完成 ${sid}` }] } },
                  },
                ],
                hasMore: false,
              }
            } finally {
              activeEvents -= 1
            }
          },
        }

        const svc = createWorkspaceScheduleService({
          sessionController: () => fakeCtrl,
          workspaceViews: () => [
            { id: 'ws-a', path: 'D:\\proj-a', title: 'proj-a', sessionIds: ['sig-1', 'sig-2', 'sig-3', 'sig-4'] },
          ],
          turnSummaryStore: store,
          now: () => nowMs,
          onLog: (ev) => {
            if (ev && ev.event === 'schedule-scan-error') signalErrors.push(ev.message)
          },
        })

        const req = {
          rangeStartMs: tsCn('2026-12-13T00:00:00'),
          rangeEndMs: tsCn('2026-12-13T23:59:59'),
          monthStartMs: tsCn('2026-12-01T00:00:00'),
          monthEndMs: tsCn('2026-12-31T23:59:59'),
          tzOffsetMin: TZ_CN,
          budgetMs: 4000,
        }

        // Fire 3 overlapping getSchedule() RPCs concurrently (simulates rapid clicks + poll)
        const [a, b, c] = await Promise.all([svc.getSchedule(req), svc.getSchedule(req), svc.getSchedule(req)])
        assert.deepEqual(signalErrors, [], 'ctrl.events must pass a real AbortSignal so throwIfAborted never throws')
        assert.ok(
          a.blocks.length === 4 && b.blocks.length === 4 && c.blocks.length === 4,
          'all 4 sessions must produce blocks',
        )
        assert.ok(peakActiveEvents <= 4, `global concurrent ctrl.events must stay <= 4, got ${peakActiveEvents}`)
        for (const sid of ['sig-1', 'sig-2', 'sig-3', 'sig-4']) {
          assert.equal(
            scanCounts.get(sid),
            1,
            `session ${sid} must be scanned once across overlapping RPCs, got ${scanCounts.get(sid)}`,
          )
        }

        // getScheduleDetail must also pass a valid AbortSignal to ctrl.events & ctrl.list
        const det = await svc.getScheduleDetail({ sessionId: 'sig-1', startSeq: 1, endSeq: 10 })
        assert.equal(det.ok, true)
        assert.equal(det.turns.length, 1)

        // Error-budget check: when sessions fail, budgetMs must still stop after attemptedCount > 0 (never bypass budget!)
        let errCalls = 0
        const failCtrl = {
          async list(_r, signal) {
            signal.throwIfAborted()
            return [
              {
                sessionId: 'err-1',
                cwd: 'D:\\proj-a',
                createdAt: tsCn('2026-12-13T09:00:00'),
                updatedAt: tsCn('2026-12-13T09:05:00'),
                running: false,
                projections: { asOfSeq: 2, values: {} },
              },
              {
                sessionId: 'err-2',
                cwd: 'D:\\proj-a',
                createdAt: tsCn('2026-12-13T09:10:00'),
                updatedAt: tsCn('2026-12-13T09:15:00'),
                running: false,
                projections: { asOfSeq: 2, values: {} },
              },
              {
                sessionId: 'err-3',
                cwd: 'D:\\proj-a',
                createdAt: tsCn('2026-12-13T09:20:00'),
                updatedAt: tsCn('2026-12-13T09:25:00'),
                running: false,
                projections: { asOfSeq: 2, values: {} },
              },
            ]
          },
          async events(_r, signal) {
            signal.throwIfAborted()
            errCalls += 1
            nowMs += 200
            throw new Error('upstream-busy')
          },
        }
        const failSvc = createWorkspaceScheduleService({
          sessionController: () => failCtrl,
          workspaceViews: () => [
            { id: 'ws-a', path: 'D:\\proj-a', title: 'proj-a', sessionIds: ['err-1', 'err-2', 'err-3'] },
          ],
          turnSummaryStore: store,
          now: () => nowMs,
        })
        await failSvc.getSchedule({ ...req, budgetMs: 30 })
        assert.equal(errCalls, 1, `budgetMs must bound error scans via attemptedCount, got ${errCalls} calls`)
      } finally {
        await store.close()
      }
    },
  )

  await run(
    'Smart internal-workspace classifier (marker + registered ID + structural tree + parent inheritance) & includeInternal toggle',
    async () => {
      const store = createAiTurnSummaryStore({ getSummaryDir: async () => path.join(root, 'smart-internal') })
      const customInternalRoot = path.join(root, 'my-custom-agent-dir')
      const customChild = path.join(customInternalRoot, 'my-toaster')
      const userPrismDir = path.join(root, 'demo-prism')
      await fsp.mkdir(customChild, { recursive: true })
      await fsp.mkdir(userPrismDir, { recursive: true })
      await fsp.writeFile(
        path.join(customInternalRoot, INTERNAL_WORKSPACE_MARKER),
        JSON.stringify({ schema: 1 }),
        'utf8',
      )

      try {
        // Direct classifier check: recognizes marker dir + child, registered ID, structural /internal-workspace & legacy /supervisor-router, NEVER false-positives on user dir
        const cls = classifyInternalWorkspaces(
          [
            { id: 'ws-user', path: userPrismDir, title: 'demo-prism' },
            { id: 'ws-custom', path: customChild, title: '自定义面包机' },
            { id: 'ws-reg-only', path: path.join(root, 'custom-reg-dir'), title: '注册内部区' },
            { id: 'ws-struct', path: path.join(root, 'old-app', 'internal-workspace', 'prism'), title: '棱镜' },
            { id: 'ws-legacy-sup', path: path.join(root, 'old-app', 'supervisor-router'), title: 'AI 总管' },
          ],
          { knownWorkspaceIds: ['ws-reg-only'] },
        )
        assert.equal(cls.internalWorkspaceIds.has('ws-user'), false, 'user dir must NOT be classified internal')
        assert.equal(
          cls.internalWorkspaceIds.has('ws-custom'),
          true,
          'ancestor marker file must classify custom dir child as internal',
        )
        assert.equal(
          cls.internalWorkspaceIds.has('ws-reg-only'),
          true,
          'registered workspaceId must be classified internal regardless of path',
        )
        assert.equal(
          cls.internalWorkspaceIds.has('ws-struct'),
          true,
          'structural /internal-workspace/prism must be classified internal',
        )
        assert.equal(
          cls.internalWorkspaceIds.has('ws-legacy-sup'),
          true,
          'structural /supervisor-router must be classified internal',
        )

        const fakeCtrl = {
          async list(_r, signal) {
            signal.throwIfAborted()
            return [
              {
                sessionId: 'u-1',
                cwd: userPrismDir,
                createdAt: tsCn('2026-12-13T09:00:00'),
                updatedAt: tsCn('2026-12-13T09:10:00'),
                running: false,
                projections: { asOfSeq: 10, values: { title: '用户项目' } },
              },
              {
                sessionId: 'int-custom',
                cwd: customChild,
                createdAt: tsCn('2026-12-13T10:00:00'),
                updatedAt: tsCn('2026-12-13T10:10:00'),
                running: false,
                projections: { asOfSeq: 10, values: { title: '自定义目录面包机' } },
              },
              {
                sessionId: 'int-prism',
                cwd: path.join(root, 'old-app', 'internal-workspace', 'prism'),
                createdAt: tsCn('2026-12-13T11:00:00'),
                updatedAt: tsCn('2026-12-13T11:10:00'),
                running: false,
                projections: { asOfSeq: 10, values: { title: '历史棱镜' } },
              },
              {
                sessionId: 'sc-temp',
                cwd: path.join(root, 'old-app', 'internal-workspace', 'temp'),
                createdAt: tsCn('2026-12-13T12:00:00'),
                updatedAt: tsCn('2026-12-13T12:10:00'),
                running: false,
                projections: { asOfSeq: 12, values: { title: '未转正边聊' } },
              },
            ]
          },
          async events(req, signal) {
            signal.throwIfAborted()
            const sid = req.address.sessionId
            const base =
              sid === 'u-1'
                ? tsCn('2026-12-13T09:00:00')
                : sid === 'int-custom'
                  ? tsCn('2026-12-13T10:00:00')
                  : sid === 'int-prism'
                    ? tsCn('2026-12-13T11:00:00')
                    : tsCn('2026-12-13T12:00:00')
            return {
              records: [
                {
                  seq: 1,
                  type: 'user/message',
                  time: base,
                  data: { source: { kind: 'user' }, content: [{ type: 'text', text: `提示 ${sid}` }] },
                },
                {
                  seq: 10,
                  type: 'assistant/message',
                  time: base + 300000,
                  data: { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: `回复 ${sid}` }] } },
                },
              ],
              hasMore: false,
            }
          },
        }
        const svc = createWorkspaceScheduleService({
          sessionController: () => fakeCtrl,
          workspaceViews: () => [
            { id: 'ws-user', path: userPrismDir, title: 'demo-prism', sessionIds: ['u-1'] },
            { id: 'ws-custom', path: customChild, title: '自定义面包机', sessionIds: ['int-custom'] },
            {
              id: 'ws-struct',
              path: path.join(root, 'old-app', 'internal-workspace', 'prism'),
              title: '棱镜',
              sessionIds: ['int-prism'],
            },
          ],
          hiddenSessionIds: () => ['sc-temp'],
          sidechatStore: {
            async list() {
              return [
                {
                  sessionId: 'sc-temp',
                  parentSessionId: 'u-1',
                  workspacePath: userPrismDir,
                  forkAtSeq: 0,
                  promoted: false,
                  archived: false,
                },
              ]
            },
          },
          turnSummaryStore: store,
        })
        const baseReq = {
          rangeStartMs: tsCn('2026-12-13T00:00:00'),
          rangeEndMs: tsCn('2026-12-13T23:59:59'),
          monthStartMs: tsCn('2026-12-01T00:00:00'),
          monthEndMs: tsCn('2026-12-31T23:59:59'),
          tzOffsetMin: TZ_CN,
        }

        // Default (includeInternal: false, includeSidechat: false): ONLY user project visible (even though hiddenPaths was NOT passed!)
        const rDefault = await svc.getSchedule(baseReq)
        assert.deepEqual(
          rDefault.blocks.map((b) => b.sessionId),
          ['u-1'],
        )
        assert.deepEqual(
          rDefault.workspaces.map((w) => w.id),
          ['ws-user'],
        )

        // includeInternal: true, includeSidechat: false: internal agent workspaces appear, unpromoted sidechat stays hidden!
        const rIntOn = await svc.getSchedule({ ...baseReq, includeInternal: true, includeSidechat: false })
        assert.deepEqual(rIntOn.blocks.map((b) => b.sessionId).sort(), ['int-custom', 'int-prism', 'u-1'])

        // includeInternal: false, includeSidechat: true: unpromoted sidechat appears under ws-user while internal agents remain hidden!
        const rScOn = await svc.getSchedule({ ...baseReq, includeInternal: false, includeSidechat: true })
        assert.deepEqual(rScOn.blocks.map((b) => b.sessionId).sort(), ['sc-temp', 'u-1'])
      } finally {
        await store.close()
      }
    },
  )

  await run(
    'Host service deduplicates 4-way historical forks without session_forks & gracefully promotes surviving branch when parent hidden',
    async () => {
      const store = createAiTurnSummaryStore({ getSummaryDir: async () => path.join(root, 'fork-chain') })
      try {
        const recT1 = [
          {
            seq: 1,
            type: 'user/message',
            time: tsCn('2026-12-13T01:55:00'),
            data: { source: { kind: 'user' }, content: [{ type: 'text', text: '然后是M9.3，工作区文件夹化视图。' }] },
          },
          {
            seq: 10,
            type: 'assistant/message',
            time: tsCn('2026-12-13T03:38:00'),
            data: {
              turn: 1,
              message: { role: 'assistant', content: [{ type: 'text', text: 'M9.3 已在独立分支完成。' }] },
            },
          },
        ]
        const recT2 = [
          {
            seq: 11,
            type: 'user/message',
            time: tsCn('2026-12-13T05:00:00'),
            data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Fork 2 的新增任务' }] },
          },
          {
            seq: 20,
            type: 'assistant/message',
            time: tsCn('2026-12-13T05:20:00'),
            data: { turn: 2, message: { role: 'assistant', content: [{ type: 'text', text: 'Fork 2 已完成。' }] } },
          },
        ]
        const recT3 = [
          {
            seq: 21,
            type: 'user/message',
            time: tsCn('2026-12-13T07:00:00'),
            data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Fork 3 的新增任务' }] },
          },
          {
            seq: 30,
            type: 'assistant/message',
            time: tsCn('2026-12-13T07:15:00'),
            data: { turn: 3, message: { role: 'assistant', content: [{ type: 'text', text: 'Fork 3 已完成。' }] } },
          },
        ]

        const fakeCtrl = {
          async list(_r, signal) {
            signal.throwIfAborted()
            return [
              {
                sessionId: 'f-1',
                cwd: 'D:\\proj-a',
                createdAt: tsCn('2026-12-13T01:55:00'),
                updatedAt: tsCn('2026-12-13T03:38:00'),
                running: false,
                projections: { asOfSeq: 10, values: { title: 'M9.3 原会话' } },
              },
              {
                sessionId: 'f-2',
                cwd: 'D:\\proj-a',
                createdAt: tsCn('2026-12-13T01:55:00'),
                updatedAt: tsCn('2026-12-13T05:20:00'),
                running: false,
                projections: { asOfSeq: 20, values: { title: 'M9.3 Fork 2' } },
              },
              {
                sessionId: 'f-3',
                cwd: 'D:\\proj-a',
                createdAt: tsCn('2026-12-13T01:55:00'),
                updatedAt: tsCn('2026-12-13T07:15:00'),
                running: false,
                projections: { asOfSeq: 30, values: { title: 'M9.3 Fork 3' } },
              },
              // Cross-workspace copy of f-1 in proj-b
              {
                sessionId: 'f-copy-wsb',
                cwd: 'D:\\proj-b',
                createdAt: tsCn('2026-12-13T01:55:00'),
                updatedAt: tsCn('2026-12-13T03:38:00'),
                running: false,
                projections: { asOfSeq: 10, values: { title: 'M9.3 跨工作区副本' } },
              },
            ]
          },
          async events(req, signal) {
            signal.throwIfAborted()
            const sid = req.address.sessionId
            if (sid === 'f-1' || sid === 'f-copy-wsb') return { records: recT1, hasMore: false }
            if (sid === 'f-2') return { records: [...recT1, ...recT2], hasMore: false }
            return { records: [...recT1, ...recT2, ...recT3], hasMore: false }
          },
        }
        const svc = createWorkspaceScheduleService({
          sessionController: () => fakeCtrl,
          workspaceViews: () => [
            { id: 'ws-a', path: 'D:\\proj-a', title: 'proj-a', sessionIds: ['f-1', 'f-2', 'f-3'] },
            { id: 'ws-b', path: 'D:\\proj-b', title: 'proj-b', sessionIds: ['f-copy-wsb'] },
          ],
          archivedSessionIds: () => ['f-1', 'f-copy-wsb'],
          turnSummaryStore: store,
        })
        const baseReq = {
          rangeStartMs: tsCn('2026-12-13T00:00:00'),
          rangeEndMs: tsCn('2026-12-13T23:59:59'),
          monthStartMs: tsCn('2026-12-01T00:00:00'),
          monthEndMs: tsCn('2026-12-31T23:59:59'),
          tzOffsetMin: TZ_CN,
        }

        // With includeArchived: true -> M9.3 turn appears ONLY ONCE, owned by deepest active mainline f-3
        // (with sharedForkCount === 3 across f-1, f-copy-wsb, f-2), while pure-prefix snapshots do not fragment it!
        const rAll = await svc.getSchedule({ ...baseReq, includeArchived: true })
        const m93Blocks = rAll.blocks.filter((b) => b.title.includes('M9.3'))
        assert.equal(m93Blocks.length, 1, `M9.3 block must appear once across 4 forks/copies, got ${m93Blocks.length}`)
        assert.equal(m93Blocks[0].sessionId, 'f-3')
        assert.equal(m93Blocks[0].sharedForkCount, 3, 'f-3 must report 3 shared fork peers for M9.3')
        assert.equal(
          rAll.blocks.length,
          3,
          'f-3 owns all 3 gap-split blocks cleanly without old-snapshot fragmentation',
        )
        assert.ok(rAll.blocks.every((b) => b.sessionId === 'f-3'))

        // Pre-existing phase on archived f-1 automatically backfills onto f-3 on next schedule load (zero LLM cost!)
        await store.replacePhasesInRange({
          sessionId: 'f-1',
          fromSeq: 1,
          toSeq: 10,
          phases: [
            {
              phaseId: 'ph-m93-from-f1',
              startTurn: 1,
              endTurn: 1,
              startSeq: 1,
              endSeq: 10,
              phaseType: 'design',
              title18: 'M9.3 文件夹视图设计',
              oneLine36: '设计并确认工作区文件夹视图',
              recap200: '完成 M9.3 文件夹视图方案。',
              frozen: true,
            },
          ],
        })

        // With includeArchived: false -> f-1 & f-copy-wsb hidden, f-3 STILL owns M9.3 AND automatically displays
        // the backfilled chapter from archived f-1, while detail reports full sharedForkCount === 3 from DB!
        const rLiveOnly = await svc.getSchedule({ ...baseReq, includeArchived: false })
        const m93Live = rLiveOnly.blocks.find((b) => b.startSeq === 1)
        assert.ok(m93Live, 'M9.3 turn must remain visible on active mainline f-3')
        assert.equal(m93Live.sessionId, 'f-3')
        assert.equal(m93Live.kind, 'phase', 'f-1 chapter must auto-backfill onto native fork f-3')
        assert.equal(m93Live.title, 'M9.3 文件夹视图设计')
        assert.equal(m93Live.sharedForkCount, 1, 'visible sharedForkCount reflects live peer f-2')

        const detailF3 = await svc.getScheduleDetail({ sessionId: 'f-3', startSeq: 1, endSeq: 10 })
        assert.equal(detailF3.ok, true)
        assert.equal(detailF3.phase && detailF3.phase.title18, 'M9.3 文件夹视图设计')
        assert.equal(detailF3.session.sharedForkCount, 3, 'detail must count all 3 indexed fork peers across DB')
      } finally {
        await store.close()
      }
    },
  )

  await run(
    'Review fixes: marker deep-path does not poison shallower cache, cold-start getKnownWorkspaceIds, and getScheduleDetail does not misclassify forked sessions as subagents',
    async () => {
      // 1. Negative-cache poisoning regression: deep path (6 hops) evaluated BEFORE shallow path (2 hops)
      const markedRoot = path.join(root, 'marker-poison-root')
      const shallowDir = path.join(markedRoot, 'a', 'b')
      const deepDir = path.join(shallowDir, 'c', 'd', 'e', 'f')
      await fsp.mkdir(deepDir, { recursive: true })
      await fsp.writeFile(path.join(markedRoot, INTERNAL_WORKSPACE_MARKER), '{"schema":1}\n', 'utf8')

      const cls = classifyInternalWorkspaces([
        { id: 'ws-deep', path: deepDir, title: 'Deep' },
        { id: 'ws-shallow', path: shallowDir, title: 'Shallow' },
      ])
      assert.equal(
        cls.internalWorkspaceIds.has('ws-shallow'),
        true,
        'deep path exceeding maxDepth must NOT poison ancestor marker cache for shallower path',
      )

      // 2. Cold-start getKnownWorkspaceIds discovers existing internal workspaces from registry/views BEFORE ensureWorkspace runs
      const coldDataDir = path.join(root, 'cold-data')
      const coldRoot = path.join(coldDataDir, 'internal-workspace')
      const coldPrism = path.join(coldRoot, 'prism')
      await fsp.mkdir(coldPrism, { recursive: true })
      const iw = createInternalWorkspaceManager({
        dataDir: coldDataDir,
        workspaceRegistry: () => ({
          list: () => [
            { id: 'cold-ws-root', path: coldRoot },
            { id: 'cold-ws-prism', path: coldPrism },
            { id: 'cold-ws-user', path: path.join(root, 'demo-user-proj') },
          ],
        }),
      })
      const knownCold = iw.getKnownWorkspaceIds()
      assert.ok(
        knownCold.includes('cold-ws-root') && knownCold.includes('cold-ws-prism'),
        'cold-start getKnownWorkspaceIds must include existing registered internal workspace IDs',
      )
      assert.equal(knownCold.includes('cold-ws-user'), false)

      // 3. getScheduleDetail must NOT misclassify a workspace-member forked session (parentSessionId set, origin null) as isSubagent
      const store = createAiTurnSummaryStore({ getSummaryDir: async () => path.join(root, 'fork-detail') })
      try {
        const fakeCtrl = {
          async list(_r, signal) {
            signal.throwIfAborted()
            return [
              {
                sessionId: 'forked-member',
                parentSessionId: 'orig-parent',
                origin: null,
                cwd: 'D:\\proj-a',
                createdAt: tsCn('2026-12-13T10:00:00'),
                updatedAt: tsCn('2026-12-13T10:10:00'),
                running: false,
                projections: { asOfSeq: 10, values: { title: 'Fork 成员会话' } },
              },
            ]
          },
          async events(_r, signal) {
            signal.throwIfAborted()
            return {
              records: [
                {
                  seq: 1,
                  type: 'user/message',
                  time: tsCn('2026-12-13T10:00:00'),
                  data: { source: { kind: 'user' }, content: [{ type: 'text', text: '测试 Fork 详情' }] },
                },
                {
                  seq: 10,
                  type: 'assistant/message',
                  time: tsCn('2026-12-13T10:05:00'),
                  data: {
                    turn: 1,
                    message: { role: 'assistant', content: [{ type: 'text', text: '正常主会话回复' }] },
                  },
                },
              ],
              hasMore: false,
            }
          },
        }
        const svc = createWorkspaceScheduleService({
          sessionController: () => fakeCtrl,
          workspaceViews: () => [
            { id: 'ws-a', workspaceId: 'ws-a', path: 'D:\\proj-a', title: 'proj-a', sessionIds: ['forked-member'] },
          ],
          turnSummaryStore: store,
        })
        const det = await svc.getScheduleDetail({ sessionId: 'forked-member', startSeq: 1, endSeq: 10 })
        assert.equal(det.ok, true)
        assert.equal(
          det.session.isSubagent,
          false,
          'workspace-member forked session must NOT be misclassified as isSubagent in getScheduleDetail',
        )
      } finally {
        await store.close()
      }
    },
  )

  await run(
    'Review fix: promoted Sidechat retains forkAtSeq cutoff even when archived parent is hidden (includeArchived: false)',
    async () => {
      const store = createAiTurnSummaryStore({ getSummaryDir: async () => path.join(root, 'promoted-sidechat-cutoff') })
      try {
        await store.recordFork({
          childSessionId: 'sc-promoted',
          parentSessionId: 'parent-archived',
          forkAtSeq: 10,
          isSidechat: true,
        })

        const parentTurn = [
          {
            seq: 1,
            type: 'user/message',
            time: tsCn('2026-12-13T09:00:00'),
            data: { source: { kind: 'user' }, content: [{ type: 'text', text: '已归档父会话的历史轮次' }] },
          },
          {
            seq: 10,
            type: 'assistant/message',
            time: tsCn('2026-12-13T09:20:00'),
            data: { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: '父会话完成。' }] } },
          },
        ]
        const ownTurn = [
          {
            seq: 11,
            type: 'user/message',
            time: tsCn('2026-12-13T11:00:00'),
            data: { source: { kind: 'user' }, content: [{ type: 'text', text: '转正边聊自己的新提问' }] },
          },
          {
            seq: 20,
            type: 'assistant/message',
            time: tsCn('2026-12-13T11:15:00'),
            data: { turn: 2, message: { role: 'assistant', content: [{ type: 'text', text: '边聊独立回复。' }] } },
          },
        ]

        const fakeCtrl = {
          async list(_r, signal) {
            signal.throwIfAborted()
            return [
              {
                sessionId: 'parent-archived',
                cwd: 'D:\\proj-a',
                createdAt: tsCn('2026-12-13T09:00:00'),
                updatedAt: tsCn('2026-12-13T09:20:00'),
                running: false,
                projections: { asOfSeq: 10, values: { title: '归档主会话' } },
              },
              {
                sessionId: 'sc-promoted',
                cwd: 'D:\\proj-a',
                createdAt: tsCn('2026-12-13T10:50:00'),
                updatedAt: tsCn('2026-12-13T11:15:00'),
                running: false,
                projections: { asOfSeq: 20, values: { title: '转正边聊' } },
              },
            ]
          },
          async events(req, signal) {
            signal.throwIfAborted()
            if (req.address.sessionId === 'parent-archived') return { records: parentTurn, hasMore: false }
            return { records: [...parentTurn, ...ownTurn], hasMore: false }
          },
        }

        const svc = createWorkspaceScheduleService({
          sessionController: () => fakeCtrl,
          workspaceViews: () => [
            { id: 'ws-a', path: 'D:\\proj-a', title: 'proj-a', sessionIds: ['parent-archived', 'sc-promoted'] },
          ],
          archivedSessionIds: () => ['parent-archived'],
          turnSummaryStore: store,
        })

        const res = await svc.getSchedule({
          rangeStartMs: tsCn('2026-12-13T00:00:00'),
          rangeEndMs: tsCn('2026-12-13T23:59:59'),
          monthStartMs: tsCn('2026-12-01T00:00:00'),
          monthEndMs: tsCn('2026-12-31T23:59:59'),
          tzOffsetMin: TZ_CN,
          includeArchived: false,
        })
        assert.equal(res.blocks.length, 1, 'promoted Sidechat must NOT leak hidden archived parent turns')
        assert.equal(res.blocks[0].sessionId, 'sc-promoted')
        assert.equal(res.blocks[0].startSeq, 11)
        assert.ok(res.blocks[0].title.includes('转正边聊自己的新提问'))
      } finally {
        await store.close()
      }
    },
  )

  await run(
    'v0.2.1: incremental stopAtSeq tail scan, fast-path SQLite detail read, strict workspace membership, and permanent exclusion settings/reset',
    async () => {
      const store = createAiTurnSummaryStore({ getSummaryDir: async () => path.join(root, 'v021-pipeline') })
      try {
        let savedSettings = {
          theme: {},
          preview: {},
          cache: {},
          ai: {},
          wallpaper: {},
          schedule: {
            hiddenWorkspaceIds: [],
            hiddenPathPrefixes: [],
            hiddenTitleKeywords: [],
            hideInternalByDefault: true,
          },
        }
        let session2AsOfSeq = 10
        const eventsCalls = []
        const fakeCtrl = {
          async list(_r, signal) {
            signal.throwIfAborted()
            return [
              {
                sessionId: 's-tail',
                cwd: 'D:\\proj-keep',
                createdAt: tsCn('2026-12-13T09:00:00'),
                updatedAt: tsCn('2026-12-13T10:20:00'),
                running: false,
                projections: { asOfSeq: session2AsOfSeq, values: { title: '增量扫描会话' } },
              },
              {
                sessionId: 's-orphan',
                cwd: 'D:\\proj-keep',
                createdAt: tsCn('2026-12-13T09:10:00'),
                updatedAt: tsCn('2026-12-13T09:15:00'),
                running: false,
                projections: { asOfSeq: 5, values: { title: '未挂靠孤儿会话' } },
              },
              {
                sessionId: 's-secret-kw',
                cwd: 'D:\\proj-keep',
                createdAt: tsCn('2026-12-13T09:20:00'),
                updatedAt: tsCn('2026-12-13T09:25:00'),
                running: false,
                projections: { asOfSeq: 6, values: { title: 'Heartbeat 定时巡检' } },
              },
            ]
          },
          async events(req, signal) {
            signal.throwIfAborted()
            eventsCalls.push({ sid: req.address.sessionId, before: req.before })
            if (req.address.sessionId === 's-tail') {
              const all = [
                {
                  seq: 2,
                  type: 'user/message',
                  time: tsCn('2026-12-13T09:00:00'),
                  data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第一轮短消息' }] },
                },
                {
                  seq: 10,
                  type: 'assistant/message',
                  time: tsCn('2026-12-13T09:05:00'),
                  data: { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: '第一轮完成' }] } },
                },
              ]
              if (session2AsOfSeq >= 20) {
                all.push(
                  {
                    seq: 15,
                    type: 'user/message',
                    time: tsCn('2026-12-13T09:12:00'),
                    data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第二轮增量消息' }] },
                  },
                  {
                    seq: 20,
                    type: 'assistant/message',
                    time: tsCn('2026-12-13T09:18:00'),
                    data: { turn: 2, message: { role: 'assistant', content: [{ type: 'text', text: '第二轮完成' }] } },
                  },
                )
              }
              return { records: all, hasMore: false }
            }
            return {
              records: [
                {
                  seq: 1,
                  type: 'user/message',
                  time: tsCn('2026-12-13T09:20:00'),
                  data: { source: { kind: 'user' }, content: [{ type: 'text', text: '心跳测试' }] },
                },
                {
                  seq: 6,
                  type: 'assistant/message',
                  time: tsCn('2026-12-13T09:22:00'),
                  data: { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'OK' }] } },
                },
              ],
              hasMore: false,
            }
          },
        }

        const svc = createWorkspaceScheduleService({
          sessionController: () => fakeCtrl,
          workspaceViews: () => [
            {
              id: 'ws-keep',
              path: 'D:\\proj-keep',
              title: 'proj-keep',
              sessionIds: ['s-tail', 's-secret-kw'], // s-orphan intentionally absent!
            },
          ],
          turnSummaryStore: store,
          readSettings: async () => savedSettings,
          saveSettings: async (patch) => {
            savedSettings = { ...savedSettings, schedule: { ...savedSettings.schedule, ...(patch.schedule || {}) } }
            return savedSettings
          },
        })

        const req = {
          rangeStartMs: tsCn('2026-12-13T00:00:00'),
          rangeEndMs: tsCn('2026-12-13T23:59:59'),
          monthStartMs: tsCn('2026-12-01T00:00:00'),
          monthEndMs: tsCn('2026-12-31T23:59:59'),
          tzOffsetMin: TZ_CN,
        }

        // 1. Strict membership: s-orphan excluded because workspaceViews has populated sessionIds
        const r1 = await svc.getSchedule(req)
        const sids1 = r1.blocks.map((b) => b.sessionId)
        assert.ok(sids1.includes('s-tail'))
        assert.ok(sids1.includes('s-secret-kw'))
        assert.equal(sids1.includes('s-orphan'), false, 'orphan session outside workspace.sessionIds must be excluded')

        // 2. Fast-path SQLite detail read: 0 ctrl.events calls for settled short previews
        const eventsCountBeforeDetail = eventsCalls.length
        const det = await svc.getScheduleDetail({ sessionId: 's-tail', startSeq: 2, endSeq: 10 })
        assert.equal(det.ok, true)
        assert.equal(det.turns.length, 1)
        assert.equal(det.turns[0].userText, '第一轮短消息')
        assert.equal(
          eventsCalls.length,
          eventsCountBeforeDetail,
          'fast-path detail read must hit SQLite with 0 ctrl.events calls',
        )

        // 3. Incremental tail scan when s-tail advances asOfSeq 10 -> 20
        session2AsOfSeq = 20
        const r2 = await svc.getSchedule(req)
        const tailBlock = r2.blocks.find((b) => b.sessionId === 's-tail')
        assert.ok(tailBlock)
        assert.equal(tailBlock.turnCount, 2)
        assert.equal(tailBlock.messages.length, 2)

        // 4. Permanent exclusion via saveScheduleSettings filters out s-secret-kw
        const saved = await svc.saveScheduleSettings({
          hiddenTitleKeywords: ['heartbeat'],
        })
        assert.equal(saved.ok, true)
        assert.deepEqual(saved.settings.hiddenTitleKeywords, ['heartbeat'])
        const r3 = await svc.getSchedule(req)
        assert.equal(
          r3.blocks.some((b) => b.sessionId === 's-secret-kw'),
          false,
          'keyword-excluded session must disappear after saving schedule settings',
        )

        // 5. Safe cache reset clears schedule index while preserving phases
        await store.replacePhasesInRange({
          sessionId: 's-tail',
          fromSeq: 1,
          toSeq: 20,
          phases: [
            {
              phaseId: 'ph-safe',
              ordinal: 1,
              startTurn: 1,
              endTurn: 2,
              startSeq: 2,
              endSeq: 20,
              phaseType: 'implement',
              title18: '保留章节',
              oneLine36: '安全重建不清除章节',
              recap200: '复盘保留',
              schemaVersion: 2,
            },
          ],
        })
        const resetRes = await svc.resetScheduleCache()
        assert.equal(resetRes.ok, true)
        assert.equal(resetRes.cacheStats.sessionCount, 0)
        const phasesAfterReset = await store.getScheduleSessionsPhases(['s-tail'])
        assert.equal(phasesAfterReset.get('s-tail')?.length, 1)
      } finally {
        await store.close()
      }
    },
  )

  await run(
    'Review regressions: warm cache invalidates on phase/title updates, and slow-path detail preserves canonical turn numbers & totalTurns',
    async () => {
      const store = createAiTurnSummaryStore({ getSummaryDir: async () => path.join(root, 'review-regressions') })
      try {
        let sessionTitle = '原始会话标题'
        const longPrompt = '这是一段超过两百字符的详细需求描述，用于触发详情慢路径回读事件流：' + '详'.repeat(220)
        const fakeCtrl = {
          async list(_r, signal) {
            signal.throwIfAborted()
            return [
              {
                sessionId: 's-reg',
                cwd: 'D:\\proj-reg',
                createdAt: tsCn('2026-12-13T09:00:00'),
                updatedAt: tsCn('2026-12-13T10:00:00'),
                running: false,
                projections: { asOfSeq: 30, values: { title: sessionTitle } },
              },
            ]
          },
          async events(_req, signal) {
            signal.throwIfAborted()
            return {
              records: [
                {
                  seq: 2,
                  type: 'user/message',
                  time: tsCn('2026-12-13T09:00:00'),
                  data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第一轮短提问' }] },
                },
                {
                  seq: 10,
                  type: 'assistant/message',
                  time: tsCn('2026-12-13T09:05:00'),
                  data: { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: '第一轮回复' }] } },
                },
                {
                  seq: 12,
                  type: 'user/message',
                  time: tsCn('2026-12-13T09:10:00'),
                  data: { source: { kind: 'user' }, content: [{ type: 'text', text: longPrompt }] },
                },
                {
                  seq: 20,
                  type: 'assistant/message',
                  time: tsCn('2026-12-13T09:15:00'),
                  data: { turn: 2, message: { role: 'assistant', content: [{ type: 'text', text: '第二轮回复' }] } },
                },
                {
                  seq: 22,
                  type: 'user/message',
                  time: tsCn('2026-12-13T09:20:00'),
                  data: { source: { kind: 'user' }, content: [{ type: 'text', text: '第三轮短提问' }] },
                },
                {
                  seq: 30,
                  type: 'assistant/message',
                  time: tsCn('2026-12-13T09:25:00'),
                  data: { turn: 3, message: { role: 'assistant', content: [{ type: 'text', text: '第三轮回复' }] } },
                },
              ],
              hasMore: false,
            }
          },
        }
        const svc = createWorkspaceScheduleService({
          sessionController: () => fakeCtrl,
          workspaceViews: () => [{ id: 'ws-reg', path: 'D:\\proj-reg', title: 'proj-reg', sessionIds: ['s-reg'] }],
          turnSummaryStore: store,
        })
        const req = {
          rangeStartMs: tsCn('2026-12-13T00:00:00'),
          rangeEndMs: tsCn('2026-12-13T23:59:59'),
          monthStartMs: tsCn('2026-12-01T00:00:00'),
          monthEndMs: tsCn('2026-12-31T23:59:59'),
          tzOffsetMin: TZ_CN,
        }

        // 1. Initial scan & warm cache population
        const r1 = await svc.getSchedule(req)
        assert.equal(r1.blocks.length, 1)
        assert.equal(r1.blocks[0].kind, 'raw')
        assert.equal(r1.blocks[0].sessionTitle, '原始会话标题')

        // 2. Writing phases to store (without changing host asOfSeq/updatedAt) must invalidate warm cache
        await store.replacePhasesInRange({
          sessionId: 's-reg',
          fromSeq: 1,
          toSeq: 30,
          phases: [
            {
              phaseId: 'ph-reg-1',
              ordinal: 1,
              startTurn: 1,
              endTurn: 3,
              startSeq: 2,
              endSeq: 30,
              phaseType: 'implement',
              title18: '新划分章节',
              oneLine36: '验证暖缓存即时失效',
              recap200: '完整复盘',
              schemaVersion: 2,
            },
          ],
        })
        const r2 = await svc.getSchedule(req)
        assert.equal(r2.blocks[0].kind, 'phase', 'warm cache must invalidate after phase write')
        assert.equal(r2.blocks[0].title, '新划分章节')

        // 3. Renaming session title (without changing asOfSeq/updatedAt) must invalidate warm cache
        sessionTitle = '已重命名会话标题'
        const r3 = await svc.getSchedule(req)
        assert.equal(r3.blocks[0].sessionTitle, '已重命名会话标题', 'warm cache must invalidate on title change')

        // 4. Slow-path detail read for suffix [12, 30] must preserve canonical turns #2/#3 and totalTurns=3
        const detail = await svc.getScheduleDetail({ sessionId: 's-reg', startSeq: 12, endSeq: 30 })
        assert.equal(detail.ok, true)
        assert.equal(detail.turns.length, 2)
        assert.equal(detail.turns[0].turn, 2, 'slow-path detail must keep canonical turn #2, not reset to #1')
        assert.equal(detail.turns[1].turn, 3, 'slow-path detail must keep canonical turn #3')
        assert.equal(detail.session.totalTurns, 3, 'slow-path detail must preserve full session totalTurns=3')
      } finally {
        await store.close()
      }
    },
  )
} finally {
  await fsp.rm(root, { recursive: true, force: true }).catch(() => {})
}

if (failures.length > 0) {
  console.error(`workspace-schedule-service.unit.mjs FAILED (${passed} passed, ${failures.length} failed):`)
  for (const f of failures) console.error(' -', f)
  process.exit(1)
}
console.log(`workspace-schedule-service.unit.mjs PASS (${passed} cases)`)
