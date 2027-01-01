// Unit tests for lib/ai-phase-service.js (Wave 1.5 v2 high-precision Read-Only Agent phase engine).
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createAiTurnSummaryStore } from '../lib/ai-turn-summary-store.js'
import {
  buildTurnPhaseDigest,
  createAiPhaseService,
  extractGitCommitsFromEvents,
  extractTurnsFromEventRecords,
  isPathInsideRunDir,
  resolvePhaseModelSpec,
  validateAndRepairPhasePlan,
} from '../lib/ai-phase-service.js'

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

function makeFakeLlm(responder) {
  return {
    stream(req) {
      const payload = responder(req)
      async function* gen() {
        const text = typeof payload === 'string' ? payload : payload.text
        if (text) yield { type: 'text-delta', delta: text }
        yield {
          type: 'finish',
          usage: {
            inputTokens: (payload && payload.inTok) || 200,
            outputTokens: (payload && payload.outTok) || 40,
          },
        }
      }
      return gen()
    },
  }
}

function makeTurn(turn, overrides = {}) {
  return Object.assign(
    {
      turn,
      seq: turn * 10,
      ts: 1700000000000 + turn * 60000,
      triggerKind: 'human',
      nonSplittable: false,
      userText: `第 ${turn} 轮完整用户需求描述，不截断。`,
      initialReasoning: `第 ${turn} 轮首段思考：理解用户要推进步骤 ${turn}。`,
      fullReasoning: `第 ${turn} 轮首段思考：理解用户要推进步骤 ${turn}。\n\n工具返回后的补充思考。`,
      title22: `完成第 ${turn} 轮`,
      summary200: `第 ${turn} 轮结论摘要。`,
      fullText: `第 ${turn} 轮完整正文。`.repeat(30),
      answerHash: `h${turn}`,
      createdFiles: [],
      modifiedFiles: [],
      gitCommits: [],
      skills: [],
      subagentDispatches: 0,
    },
    overrides,
  )
}

async function waitJobDone(svc, sid, maxTicks = 120) {
  for (let i = 0; i < maxTicks; i += 1) {
    const st = svc.getOrganizeStatus(sid)
    if (st && st.status !== 'running') return st
    await new Promise((r) => setTimeout(r, 12))
  }
  return svc.getOrganizeStatus(sid)
}

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'fm-phase-service-v2-'))

try {
  await run('resolvePhaseModelSpec defaults to DeepSeek Flash 4.1 (over Pro default) with high effort', async () => {
    const catalog = {
      default: { provider: 'deepseek', model: 'deepseek-pro' },
      groups: [
        {
          id: 'deepseek',
          models: [
            { id: 'deepseek-pro', name: 'DeepSeek Pro', reasoning: { efforts: ['low', 'medium', 'high'] } },
            { id: 'deepseek-flash-4.0', name: 'DeepSeek Flash 4.0', reasoning: { efforts: ['none', 'low', 'high'] } },
            {
              id: 'deepseek-flash-4.1',
              name: 'DeepSeek Flash 4.1',
              reasoning: { efforts: ['none', 'low', 'medium', 'high'] },
            },
            { id: 'deepseek-alt', name: 'DeepSeek Alt', reasoning: { efforts: ['low', 'medium'] } },
          ],
        },
      ],
    }

    // Empty phaseModel -> prefers DeepSeek Flash 4.1 + high effort (NOT Pro!)
    const defSpec = resolvePhaseModelSpec({ summaryModel: 'deepseek::deepseek-pro', phaseModel: '' }, catalog)
    assert.equal(defSpec.provider, 'deepseek')
    assert.equal(defSpec.model, 'deepseek-flash-4.1')
    assert.equal(defSpec.reasoningEffort, 'high')

    // Explicit phaseModel without 'high' -> falls back to highest supported effort ('medium')
    const altSpec = resolvePhaseModelSpec({ phaseModel: 'deepseek::deepseek-alt' }, catalog)
    assert.equal(altSpec.model, 'deepseek-alt')
    assert.equal(altSpec.reasoningEffort, 'medium')
  })

  await run(
    'extractTurnsFromEventRecords: full user input, pre-first-tool reasoning, subagent vs schedule classification',
    async () => {
      const longUser = '需求背景：' + '详细规格说明。'.repeat(60)
      const records = [
        // Turn 1: human prompt (unturned user/message like real DSH) -> pre-tool reasoning -> tool-call -> post-tool reasoning -> text
        {
          seq: 1,
          type: 'user/message',
          time: 1000000,
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: longUser }] },
        },
        {
          seq: 2,
          type: 'assistant/message',
          time: 1001000,
          data: {
            turn: 1,
            message: {
              role: 'assistant',
              content: [
                { type: 'reasoning', text: 'MapColumn done. Verify + commit + docs.\nBudget: 1-2 calls.' },
                { type: 'tool-call', id: 'c1', name: 'invoke_subagent', arguments: '{"role":"worker"}' },
              ],
            },
          },
        },
        {
          seq: 3,
          type: 'assistant/message',
          time: 1002000,
          data: {
            turn: 1,
            message: {
              role: 'assistant',
              content: [
                { type: 'reasoning', text: 'POST_TOOL_REASONING_SHOULD_NOT_BE_IN_INITIAL' },
                { type: 'text', text: '已启动子智能体。' },
              ],
            },
          },
        },
        // Turn 2: subagent-settled non-splittable waking trigger
        {
          seq: 4,
          type: 'user/message',
          time: 1010000,
          data: {
            source: { kind: 'subagent-settled' },
            content: [{ type: 'text', text: 'Background subagent finished: 【列层完成】门禁 PASS。' }],
          },
        },
        {
          seq: 5,
          type: 'assistant/message',
          time: 1011000,
          data: {
            turn: 2,
            message: {
              role: 'assistant',
              content: [
                { type: 'reasoning', text: '子任务全部通过，准备提交 commit。' },
                { type: 'text', text: '已验证并合并提交。' },
              ],
            },
          },
        },
        // Turn 3: schedule trigger (evaluable, NOT hard-locked non-splittable)
        {
          seq: 6,
          type: 'user/message',
          time: 1090000,
          data: { source: { kind: 'schedule' }, content: [{ type: 'text', text: '每日定时巡检任务' }] },
        },
        {
          seq: 7,
          type: 'assistant/message',
          time: 1091000,
          data: {
            turn: 3,
            message: { role: 'assistant', content: [{ type: 'text', text: '巡检完成。' }] },
          },
        },
      ]

      const turns = extractTurnsFromEventRecords(records)
      assert.equal(turns.length, 3)
      assert.equal(turns[0].turn, 1)
      assert.equal(turns[0].triggerKind, 'human')
      assert.equal(turns[0].nonSplittable, false)
      assert.equal(turns[0].userText, longUser)
      assert.equal(turns[0].subagentDispatches, 1)
      assert.ok(turns[0].initialReasoning.includes('MapColumn done.'))
      assert.ok(!turns[0].initialReasoning.includes('POST_TOOL_REASONING_SHOULD_NOT_BE_IN_INITIAL'))
      assert.ok(turns[0].fullReasoning.includes('POST_TOOL_REASONING_SHOULD_NOT_BE_IN_INITIAL'))

      assert.equal(turns[1].turn, 2)
      assert.equal(turns[1].triggerKind, 'subagent-settled')
      assert.equal(turns[1].nonSplittable, true)

      assert.equal(turns[2].turn, 3)
      assert.equal(turns[2].triggerKind, 'schedule')
      assert.equal(turns[2].nonSplittable, false)

      // Digest preserves full user input verbatim (<12000 chars) + initialReasoning
      const d1 = buildTurnPhaseDigest(turns[0], null)
      assert.equal(d1.userInput, longUser)
      assert.equal(d1.userRawFile, undefined)
      assert.ok(d1.initialReasoning.includes('MapColumn done.'))
      assert.ok(d1.assistantRawFile.endsWith('turn-001-assistant.md'))

      // Extreme >12000 char user paste spills cleanly with userRawFile pointer
      const hugeTurn = makeTurn(9, { userText: 'A'.repeat(13500) })
      const dHuge = buildTurnPhaseDigest(hugeTurn, null)
      assert.ok(dHuge.userInput.includes('完整版已存至'))
      assert.ok(dHuge.userRawFile.endsWith('turn-009-user.md'))

      // Pure-regex git commits
      const commits = extractGitCommitsFromEvents([
        {
          name: 'bash',
          arguments: JSON.stringify({ command: 'git commit -m "feat(ai): agent phase"' }),
          output: '[feat/x 3f9d04b] feat(ai): agent phase',
        },
      ])
      assert.equal(commits.length, 1)
      assert.equal(commits[0].sha, '3f9d04b')
    },
  )

  await run(
    'validateAndRepairPhasePlan enforces hard subagent non-splittable guard, open-tail, locks & rationale',
    async () => {
      // Turns: #1 human, #2 subagent, #3 agent-message, #4 human (new topic), #5 subagent (part of #4!)
      const turns = [
        makeTurn(1, { triggerKind: 'human', nonSplittable: false }),
        makeTurn(2, { triggerKind: 'subagent-settled', nonSplittable: true }),
        makeTurn(3, { triggerKind: 'agent-message', nonSplittable: true }),
        makeTurn(4, { triggerKind: 'human', nonSplittable: false }),
        makeTurn(5, { triggerKind: 'subagent-settled', nonSplittable: true }),
      ]
      // Model mistakenly proposes cutting at #1 (splitting #1 from subagents #2,#3) AND closing #4!
      const plan = validateAndRepairPhasePlan({
        rawPhases: [
          {
            startTurn: 1,
            endTurn: 1,
            phaseType: 'implement',
            title18: '阶段一',
            status: 'done',
            oneLine36: '完成阶段一',
            recap200: '阶段一完整总结。',
            rationale: {
              cutSummary: '子任务完成后第 #4 轮转入新话题',
              confidence: 'high',
              clues: [{ turn: 4, kind: 'topic_shift', detail: '第 4 轮切换到新需求' }],
            },
          },
          {
            startTurn: 2,
            endTurn: 3,
            phaseType: 'implement',
            title18: '不应单独成章的子任务',
          },
          {
            startTurn: 4,
            endTurn: 4,
            phaseType: 'debug',
            title18: '不应提前闭合的活跃末尾',
          },
        ],
        turns,
        allowTailCapAtTurn: null,
        inspectedTurns: [2, 4],
      })
      // #1 MUST absorb #2 and #3 into single chapter #1-#3; #4+#5 stay unclosed open tail!
      assert.equal(plan.phases.length, 1)
      assert.equal(plan.phases[0].startTurn, 1)
      assert.equal(plan.phases[0].endTurn, 3)
      assert.equal(plan.phases[0].rationale.source, 'agent')
      assert.equal(plan.phases[0].rationale.confidence, 'high')
      assert.deepEqual(plan.phases[0].rationale.inspectedTurns, [2, 4])
      assert.equal(plan.phases[0].rationale.clues.length, 1)
    },
  )

  await run(
    'Read-Only Agent end-to-end: high effort, on-demand raw read, activity watchdog, incremental anchor & runDir scrub',
    async () => {
      const dir = path.join(root, 'agent-e2e')
      const dataDir = path.join(root, 'data-dir')
      const store = createAiTurnSummaryStore({ getSummaryDir: async () => dir })

      let summaryRequestCalls = 0
      const fakeSummarySvc = {
        async getSummaries() {
          return { ok: true, summaries: { 10: { title22: '缓存标题1', summary200: '缓存摘要1' } } }
        },
        async requestSummary() {
          summaryRequestCalls += 1
          throw new Error('Stage 1 compression must NOT be forced during Agent phase segmentation')
        },
      }

      const sourceRecords = []
      for (let t = 1; t <= 4; t += 1) {
        sourceRecords.push({
          seq: t * 10 - 1,
          type: 'user/message',
          time: 1700000000000 + t * 60000,
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: `第 ${t} 轮完整用户输入` }] },
        })
        sourceRecords.push({
          seq: t * 10,
          type: 'assistant/message',
          time: 1700000005000 + t * 60000,
          data: {
            turn: t,
            message: {
              role: 'assistant',
              content: [
                { type: 'reasoning', text: `第 ${t} 轮首段思考内容。` },
                { type: 'text', text: `第 ${t} 轮完整 AI 回复正文。` },
              ],
            },
          },
        })
      }

      const selectModelCalls = []
      const archivedSessions = []
      let stagedDirSeen = ''
      let stagedRawExistsDuringRun = false
      let presetApplied = ''
      let flushed = false
      let agentPollStep = 0
      let scriptedAgentMode = 'success'

      const fakeController = {
        async modelCatalog() {
          return {
            default: { provider: 'deepseek', model: 'deepseek-pro' },
            groups: [
              {
                id: 'deepseek',
                models: [
                  { id: 'deepseek-pro', name: 'DeepSeek Pro', reasoning: { efforts: ['low', 'medium', 'high'] } },
                  {
                    id: 'deepseek-flash-4.1',
                    name: 'DeepSeek Flash 4.1',
                    reasoning: { efforts: ['none', 'low', 'medium', 'high'] },
                  },
                ],
              },
            ],
          }
        },
        async create(req) {
          agentPollStep = 0
          return { sessionId: 'agent-run-1', req }
        },
        async selectModel(req) {
          selectModelCalls.push(req)
        },
        async prompt(req) {
          const text = req.content[0].text
          const m = /([A-Za-z]:\\[^\s"']+session-turns\.json|\/[^\s"']+session-turns\.json)/.exec(text)
          if (m && m[1]) {
            stagedDirSeen = path.dirname(m[1])
            try {
              const rawContent = await fsp.readFile(path.join(stagedDirSeen, 'raw', 'turn-002-assistant.md'), 'utf8')
              stagedRawExistsDuringRun =
                rawContent.includes('第 2 轮首段思考内容') && rawContent.includes('第 2 轮完整 AI 回复正文')
            } catch {
              stagedRawExistsDuringRun = false
            }
          }
        },
        async state({ sessionId }) {
          if (sessionId !== 'agent-run-1') return { running: false }
          agentPollStep += 1
          if (scriptedAgentMode === 'invalid-json') {
            return { running: agentPollStep < 2 }
          }
          // Stay running across 5 polls while emitting tool calls (tests activity watchdog!)
          return { running: agentPollStep < 5 }
        },
        async events(req) {
          const sid = req && req.address ? req.address.sessionId : ''
          if (sid === 'main-s1') return { records: sourceRecords, hasMore: false }
          if (sid === 'agent-run-1') {
            if (scriptedAgentMode === 'invalid-json') {
              return {
                records: [
                  {
                    seq: 1,
                    type: 'assistant/message',
                    data: { message: { role: 'assistant', content: [{ type: 'text', text: 'NOT VALID JSON' }] } },
                  },
                ],
              }
            }
            const recs = [
              {
                seq: 1,
                type: 'tool/call',
                data: {
                  name: 'read',
                  arguments: JSON.stringify({ path: path.join(stagedDirSeen || '.', 'raw', 'turn-002-assistant.md') }),
                },
              },
            ]
            if (agentPollStep >= 5) {
              recs.push({
                seq: 2,
                type: 'assistant/message',
                data: {
                  usage: { inputTokens: 1500, outputTokens: 280 },
                  message: {
                    role: 'assistant',
                    content: [
                      {
                        type: 'text',
                        text: JSON.stringify({
                          phases: [
                            {
                              startTurn: 1,
                              endTurn: 2,
                              phaseType: 'design',
                              title18: '架构与方案确认',
                              status: 'done',
                              oneLine36: '敲定只读 Agent 分块方案',
                              recap200: '完成高精度 Agent 分块设计并收口全部细节。',
                              rationale: {
                                cutSummary: '第 3 轮用户转入实现阶段',
                                confidence: 'high',
                                clues: [
                                  { turn: 2, kind: 'ai_reasoning', detail: '第 2 轮完成设计定稿' },
                                  { turn: 3, kind: 'topic_shift', detail: '第 3 轮提出开始编码实现' },
                                ],
                              },
                            },
                          ],
                        }),
                      },
                    ],
                  },
                },
              })
            }
            return { records: recs }
          }
          return { records: [], hasMore: false }
        },
        async projections() {
          return { values: { tokenUsage: { uncachedInputTokens: 1400, cacheReadTokens: 100, outputTokens: 280 } } }
        },
        // Intentionally synchronous void return (matches real DSH Host; must NOT throw `.catch is not a function`)
        cancel() {
          return undefined
        },
      }

      const fakeInternalWorkspaces = {
        async ensureWorkspace(kind) {
          return { workspaceId: `iw-${kind}` }
        },
        async attachSessionTo() {},
        async archiveAndTrimSessions(kind, sid, opts) {
          archivedSessions.push({ kind, sid, keepArchived: opts.keepArchived })
        },
      }
      const fakePresets = {
        catalog: () => ({ options: [{ value: 'ro-never' }] }),
        resolve: () => ({ sandbox: 'read-only', approval: 'never' }),
        set: (_live, val) => {
          presetApplied = val
        },
      }

      const svc = createAiPhaseService({
        store,
        dataDir,
        internalWorkspaces: fakeInternalWorkspaces,
        turnSummaryService: fakeSummarySvc,
        modelController: { catalog: () => fakeController.modelCatalog() },
        sessionController: fakeController,
        permissionPresets: fakePresets,
        sessions: { get: () => ({ id: 'agent-run-1' }) },
        sessionPersistence: {
          async flush() {
            flushed = true
          },
        },
        readSettings: async () => ({ ai: { summaryModel: 'deepseek::deepseek-flash', phaseModel: '' } }),
        agentPollMs: 10,
        agentHardTimeoutMs: 5000,
      })

      try {
        const started = await svc.startOrganizeHistory({ sessionId: 'main-s1', scope: 'all' })
        assert.equal(started.ok, true)
        const finalSt = await waitJobDone(svc, 'main-s1')
        assert.equal(finalSt.status, 'done')
        assert.equal(finalSt.addedCount, 1)
        assert.equal(summaryRequestCalls, 0) // Decoupled from Stage 1!
        assert.equal(selectModelCalls.length, 1)
        assert.equal(selectModelCalls[0].model, 'deepseek-flash-4.1')
        assert.equal(selectModelCalls[0].reasoningEffort, 'high')
        assert.equal(presetApplied, 'ro-never')
        assert.equal(stagedRawExistsDuringRun, true)
        assert.equal(flushed, true)
        assert.equal(archivedSessions.length, 1)
        assert.equal(archivedSessions[0].kind, 'temp')
        assert.equal(archivedSessions[0].keepArchived, 3)

        // Temporary runDir with transcript raw files MUST be scrubbed immediately!
        let existsAfter = true
        try {
          await fsp.access(stagedDirSeen)
        } catch {
          existsAfter = false
        }
        assert.equal(existsAfter, false)

        // Verify persisted phase carries Host-verified inspectedTurns=[2] & structured rationale
        const saved = await svc.getPhases({ sessionId: 'main-s1' })
        assert.equal(saved.phases.length, 1)
        assert.equal(saved.phases[0].startTurn, 1)
        assert.equal(saved.phases[0].endTurn, 2)
        assert.deepEqual(saved.phases[0].rationale.inspectedTurns, [2])
        assert.equal(saved.phases[0].rationale.cutSummary, '第 3 轮用户转入实现阶段')

        // Verify usage logged with kind='phase-segment'
        const usage = await store.listUsageLogs({ kind: 'phase-segment', limit: 5 })
        assert.equal(usage.rows.length, 1)
        assert.equal(usage.rows[0].model, 'deepseek-flash-4.1')
        assert.equal(usage.rows[0].outputTokens, 280)

        // ZERO-DESTRUCTIVE FAILURE GUARD: invalid JSON on next run MUST preserve existing phase!
        scriptedAgentMode = 'invalid-json'
        await svc.startOrganizeHistory({ sessionId: 'main-s1', scope: 'all' })
        const errSt = await waitJobDone(svc, 'main-s1')
        assert.equal(errSt.status, 'error')
        const afterFail = await svc.getPhases({ sessionId: 'main-s1' })
        assert.equal(afterFail.phases.length, 1)
        assert.equal(afterFail.phases[0].title18, '架构与方案确认')

        // Live streaming long high-effort thought (> inactivityTimeoutMs with 0 new committed events)
        // MUST NOT false-timeout, and sync void `cancel()` MUST NOT throw!
        let longPolls = 0
        let cancelCalled = 0
        const longSvc = createAiPhaseService({
          store,
          dataDir,
          internalWorkspaces: fakeInternalWorkspaces,
          modelController: { catalog: () => fakeController.modelCatalog() },
          sessionController: Object.assign({}, fakeController, {
            state: async () => {
              longPolls += 1
              return { running: longPolls < 8 }
            },
            events: async (req) => {
              const sid = req && req.address ? req.address.sessionId : ''
              if (sid === 'main-s1') return { records: sourceRecords, hasMore: false }
              // Zero committed events until poll 8!
              if (longPolls < 8) return { records: [] }
              return {
                records: [
                  {
                    seq: 1,
                    type: 'assistant/message',
                    data: {
                      message: {
                        role: 'assistant',
                        content: [{ type: 'text', text: '{"phases":[]}' }],
                      },
                    },
                  },
                ],
              }
            },
            cancel() {
              cancelCalled += 1
              return undefined
            },
          }),
          agentPollMs: 15,
          agentHardTimeoutMs: 5000,
        })
        try {
          await longSvc.startOrganizeHistory({ sessionId: 'main-s1', scope: 'incremental' })
          const longDone = await waitJobDone(longSvc, 'main-s1')
          assert.equal(longDone.status, 'done', 'live st.running=true must NEVER false-timeout during long reasoning')
          assert.equal(cancelCalled, 0)

          // Verify sync void cancel() does not throw `.catch is not a function` when user cancels
          longPolls = 0
          const cancellingSvc = createAiPhaseService({
            store,
            dataDir,
            internalWorkspaces: fakeInternalWorkspaces,
            modelController: { catalog: () => fakeController.modelCatalog() },
            sessionController: Object.assign({}, fakeController, {
              state: async () => ({ running: true }),
              cancel() {
                cancelCalled += 1
                return undefined
              },
            }),
            agentPollMs: 10,
            agentHardTimeoutMs: 5000,
          })
          await cancellingSvc.startOrganizeHistory({ sessionId: 'main-s1', scope: 'all' })
          await new Promise((r) => setTimeout(r, 35))
          const cancelRes = cancellingSvc.cancelOrganize('main-s1')
          assert.equal(cancelRes.cancelled, true)
          await waitJobDone(cancellingSvc, 'main-s1')
          assert.ok(cancelCalled >= 1)
          assert.equal(cancellingSvc.getOrganizeStatus('main-s1').error, '')
          cancellingSvc.dispose()
        } finally {
          longSvc.dispose()
        }
      } finally {
        svc.dispose()
        await store.close()
      }
    },
  )

  await run('summarizeSpans (Path C) preserves titleManual=1, sets manual rationale & logs phase-rename', async () => {
    const dir = path.join(root, 'summarize')
    const store = createAiTurnSummaryStore({ getSummaryDir: async () => dir })
    const svc = createAiPhaseService({
      store,
      readSettings: async () => ({ ai: { summaryModel: 'deepseek::deepseek-flash' } }),
      llm: makeFakeLlm(() =>
        JSON.stringify({
          spans: [
            {
              phaseId: 'ph-a',
              phaseType: 'debug',
              title18: 'AI试图覆盖的标题',
              status: 'done',
              oneLine36: '修好跨轮差异基线',
              recap200: '完整排查并修复跨轮累计 Diff 基线错位问题。',
            },
          ],
        }),
      ),
      retryDelayMs: 0,
      sleep: async () => {},
    })
    try {
      const res = await svc.summarizeSpans({
        sessionId: 's-sum',
        turns: [1, 2].map((n) => makeTurn(n)),
        spans: [{ phaseId: 'ph-a', startTurn: 1, endTurn: 2, manualTitle: '我手填的标题' }],
      })
      assert.equal(res.ok, true)
      assert.equal(res.phases[0].title18, '我手填的标题')
      assert.equal(res.phases[0].titleManual, true)
      assert.equal(res.phases[0].rationale.source, 'manual')
      const logs = await store.listUsageLogs({ kind: 'phase-rename', limit: 5 })
      assert.equal(logs.rows.length, 1)
    } finally {
      svc.dispose()
      await store.close()
    }
  })

  await run('summarizeSpans on non-contiguous chapters preserves untouched middle chapters in SQLite', async () => {
    const dir = path.join(root, 'summarize-non-contiguous')
    const store = createAiTurnSummaryStore({ getSummaryDir: async () => dir })
    const svc = createAiPhaseService({
      store,
      readSettings: async () => ({ ai: { summaryModel: 'deepseek::deepseek-flash' } }),
      llm: makeFakeLlm(() =>
        JSON.stringify({
          spans: [
            {
              phaseId: 'ph-1',
              phaseType: 'design',
              title18: '重算第一章',
              status: 'done',
              oneLine36: '章1',
              recap200: '章1概括',
            },
            {
              phaseId: 'ph-3',
              phaseType: 'polish',
              title18: '重算第三章',
              status: 'done',
              oneLine36: '章3',
              recap200: '章3概括',
            },
          ],
        }),
      ),
      retryDelayMs: 0,
      sleep: async () => {},
    })
    try {
      const turns = [1, 2, 3, 4, 5, 6].map((n) => makeTurn(n))
      await store.replacePhasesInRange({
        sessionId: 's-nc-svc',
        fromSeq: 10,
        toSeq: 60,
        phases: [
          { phaseId: 'ph-1', startTurn: 1, endTurn: 2, startSeq: 10, endSeq: 20, title18: '旧一', frozen: true },
          { phaseId: 'ph-2', startTurn: 3, endTurn: 4, startSeq: 30, endSeq: 40, title18: '未动第二章', frozen: true },
          { phaseId: 'ph-3', startTurn: 5, endTurn: 6, startSeq: 50, endSeq: 60, title18: '旧三', frozen: true },
        ],
      })
      await svc.summarizeSpans({
        sessionId: 's-nc-svc',
        turns,
        spans: [
          { phaseId: 'ph-1', startTurn: 1, endTurn: 2, manualTitle: '' },
          { phaseId: 'ph-3', startTurn: 5, endTurn: 6, manualTitle: '' },
        ],
      })
      const stored = await store.getSessionPhases({ sessionId: 's-nc-svc' })
      assert.deepEqual(
        stored.phases.map((p) => p.title18),
        ['重算第一章', '未动第二章', '重算第三章'],
        'untouched middle chapter must remain intact after non-contiguous summarizeSpans',
      )
    } finally {
      svc.dispose()
      await store.close()
    }
  })

  await run(
    'startOrganizeHistory respects preserveManualLocks for titleManual=1 chapters (protect when true, regenerate when false)',
    async () => {
      const dir = path.join(root, 'organize-manual-title')
      const dataDir = path.join(root, 'organize-manual-title-data')
      const store = createAiTurnSummaryStore({ getSummaryDir: async () => dir })
      const fakeEvents = []
      for (let t = 1; t <= 6; t += 1) {
        fakeEvents.push({
          seq: t * 10 - 2,
          type: 'user/message',
          time: 1000 * t,
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: `第 ${t} 轮需求` }] },
        })
        fakeEvents.push({
          seq: t * 10,
          type: 'assistant/message',
          time: 1000 * t + 50,
          data: {
            turn: t,
            message: { role: 'assistant', content: [{ type: 'text', text: `已完成第 ${t} 轮实现。` }] },
          },
        })
      }
      let agentCount = 0
      const fakeController = {
        async create() {
          agentCount += 1
          return { sessionId: `agent-mt-${agentCount}` }
        },
        async prompt() {
          return { ok: true }
        },
        async state() {
          return { running: false }
        },
        async events(req) {
          const sid = req && req.address ? req.address.sessionId : ''
          if (sid === 's-mt') return { records: fakeEvents, hasMore: false }
          return {
            records: [
              {
                seq: 1,
                type: 'assistant/message',
                data: {
                  message: {
                    role: 'assistant',
                    content: [
                      {
                        type: 'text',
                        text: JSON.stringify({
                          phases: [
                            {
                              startTurn: 1,
                              endTurn: 5,
                              phaseType: 'implement',
                              title18: 'AI合并覆盖标题',
                              oneLine36: '覆盖整段',
                              recap200: 'AI 试图合并 1..5 并覆盖标题',
                            },
                          ],
                          topBoundaryUncertain: false,
                        }),
                      },
                    ],
                  },
                },
              },
            ],
            hasMore: false,
          }
        },
      }
      const svc = createAiPhaseService({
        store,
        dataDir,
        modelController: { catalog: () => fakeController.modelCatalog() },
        sessionController: fakeController,
        agentPollMs: 5,
        agentHardTimeoutMs: 5000,
      })
      try {
        await store.replacePhasesInRange({
          sessionId: 's-mt',
          fromSeq: 8,
          toSeq: 50,
          phases: [
            { phaseId: 'p1', startTurn: 1, endTurn: 2, startSeq: 8, endSeq: 20, title18: '旧第一章', frozen: true },
            {
              phaseId: 'p2',
              startTurn: 3,
              endTurn: 4,
              startSeq: 28,
              endSeq: 40,
              title18: '我手填的章名',
              titleManual: true,
              boundaryLocked: false,
              frozen: true,
            },
          ],
        })

        // 1. preserveManualLocks: true => locks [3..4] outer boundaries & restores title18 + titleManual=true without dirtying boundaryLocked
        await svc.startOrganizeHistory({ sessionId: 's-mt', scope: 'all', preserveManualLocks: true })
        const job1 = await waitJobDone(svc, 's-mt')
        assert.equal(job1.status, 'done')
        assert.equal(agentCount, 1, 'Agent must actually execute for preserveManualLocks=true')
        const kept = await store.getSessionPhases({ sessionId: 's-mt' })
        assert.equal(
          kept.phases.length,
          3,
          'Agent span [1..5] must split around protected manual-title chapter [3..4] into [1..2], [3..4], [5..5]',
        )
        const keptManual = kept.phases.find((p) => p.startTurn === 3 && p.endTurn === 4)
        assert.ok(keptManual, 'titleManual chapter [3..4] must stay intact when preserveManualLocks=true')
        assert.equal(keptManual.title18, '我手填的章名')
        assert.equal(keptManual.titleManual, true)
        assert.equal(
          keptManual.boundaryLocked,
          false,
          'titleManual-only chapter must not acquire spurious boundaryLocked=true',
        )
        const prevPh = kept.phases.find((p) => p.endTurn === 2)
        assert.ok(
          prevPh && prevPh.boundaryLocked === false,
          'preceding chapter must not inherit spurious boundaryLocked=true',
        )

        // 2. preserveManualLocks: false => allows full re-segmentation and regenerates titles
        await svc.startOrganizeHistory({ sessionId: 's-mt', scope: 'all', preserveManualLocks: false })
        const job2 = await waitJobDone(svc, 's-mt')
        assert.equal(job2.status, 'done')
        assert.equal(agentCount, 2, 'Agent must execute for preserveManualLocks=false')
        const reset = await store.getSessionPhases({ sessionId: 's-mt' })
        assert.equal(reset.phases.length, 1)
        assert.equal(reset.phases[0].startTurn, 1)
        assert.equal(reset.phases[0].endTurn, 5)
        assert.equal(reset.phases[0].title18, 'AI合并覆盖标题')
        assert.equal(reset.phases[0].titleManual, false)
      } finally {
        svc.dispose()
        await store.close()
      }
    },
  )

  await run(
    'extractTurnsFromEventRecords tracks endTs across tool/assistant/abnormal turn-end and optional includeInFlight tail',
    async () => {
      const records = [
        {
          seq: 1,
          type: 'user/message',
          time: 1700000000000,
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: '排查编译错误' }] },
        },
        {
          seq: 2,
          type: 'tool/call',
          time: 1700000010000,
          data: { callId: 'tc-1', name: 'bash', arguments: '{"command":"npm test"}' },
        },
        {
          seq: 3,
          type: 'tool/result',
          time: 1700000045000,
          data: { callId: 'tc-1', output: 'PASS' },
        },
        {
          seq: 4,
          type: 'assistant/message',
          time: 1700000060000,
          data: { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: '编译错误已修复。' }] } },
        },
        // Trailing in-flight turn: user prompt + tool call + abnormal turn/end without visible assistant text
        {
          seq: 5,
          type: 'user/message',
          time: 1700000120000,
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: '继续运行全量测试' }] },
        },
        {
          seq: 6,
          type: 'tool/call',
          time: 1700000150000,
          data: { callId: 'tc-2', name: 'bash', arguments: '{"command":"npm run test:fast"}' },
        },
        {
          seq: 7,
          type: 'turn/end',
          time: 1700000180000,
          data: { reason: { kind: 'aborted' } },
        },
      ]

      // Default mode (includeInFlight=false): drops trailing unanswered prompt, preserves endTs >= ts
      const defaultTurns = extractTurnsFromEventRecords(records)
      assert.equal(defaultTurns.length, 1)
      assert.equal(defaultTurns[0].ts, 1700000000000)
      assert.equal(defaultTurns[0].endTs, 1700000060000)
      assert.equal(defaultTurns[0].isInFlight, false)

      // Schedule mode (includeInFlight=true): keeps trailing in-flight turn with isInFlight=true & endTs from abnormal turn/end
      const withInFlight = extractTurnsFromEventRecords(records, { includeInFlight: true })
      assert.equal(withInFlight.length, 2)
      assert.equal(withInFlight[0].endTs, 1700000060000)
      assert.equal(withInFlight[0].isInFlight, false)
      assert.equal(withInFlight[1].turn, 2)
      assert.equal(withInFlight[1].ts, 1700000120000)
      assert.equal(withInFlight[1].endTs, 1700000180000)
      assert.equal(withInFlight[1].isInFlight, true)
      assert.equal(withInFlight[1].fullText, '')
      assert.equal(withInFlight[1].userText, '继续运行全量测试')
    },
  )

  await run(
    'extractTurnsFromEventRecords seals cancelled/gapped turns so overnight gaps never stretch a single turn',
    async () => {
      const t0 = 1700000000000
      const records = [
        // Turn 1: user message + tool call + canceled turn/end 3 hours later (should cap endTs to last activity, NOT +3h)
        {
          seq: 1,
          type: 'user/message',
          time: t0,
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: '昨晚发起但被取消的任务' }] },
        },
        {
          seq: 2,
          type: 'tool/call',
          time: t0 + 60_000,
          data: { callId: 'tc-cancel', name: 'bash', arguments: '{"command":"echo hi"}' },
        },
        {
          seq: 3,
          type: 'turn/end',
          time: t0 + 3 * 3600_000,
          data: { reason: { kind: 'canceled' } },
        },
        // Turn 2: next morning normal turn (must NOT merge with Turn 1!)
        {
          seq: 4,
          type: 'turn/start',
          time: t0 + 10 * 3600_000,
          data: { turn: 2 },
        },
        {
          seq: 5,
          type: 'user/message',
          time: t0 + 10 * 3600_000 + 1000,
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: '今早新任务' }] },
        },
        {
          seq: 6,
          type: 'assistant/message',
          time: t0 + 10 * 3600_000 + 60_000,
          data: { turn: 2, message: { role: 'assistant', content: [{ type: 'text', text: '今早任务已完成。' }] } },
        },
        // Turn 3 & 4: two consecutive unanswered user messages > 10 min apart must NOT merge
        {
          seq: 7,
          type: 'user/message',
          time: t0 + 11 * 3600_000,
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: '未回复消息A' }] },
        },
        {
          seq: 8,
          type: 'user/message',
          time: t0 + 11 * 3600_000 + 25 * 60_000,
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: '25分钟后新消息B' }] },
        },
        {
          seq: 9,
          type: 'assistant/message',
          time: t0 + 11 * 3600_000 + 26 * 60_000,
          data: { turn: 4, message: { role: 'assistant', content: [{ type: 'text', text: '回复B' }] } },
        },
      ]

      const phaseTurns = extractTurnsFromEventRecords(records)
      assert.equal(
        phaseTurns.length,
        2,
        'Phase mode keeps only visible-text turns without stretching across cancel/gap',
      )
      assert.equal(phaseTurns[0].ts, t0 + 10 * 3600_000 + 1000)
      assert.equal(phaseTurns[1].ts, t0 + 11 * 3600_000 + 25 * 60_000)

      const schedTurns = extractTurnsFromEventRecords(records, { includeInFlight: true })
      assert.equal(schedTurns.length, 4)
      assert.equal(schedTurns[0].endTs, t0 + 60_000, 'delayed canceled turn/end (>10m gap) must not pull endTs +3h')
      assert.equal(schedTurns[1].ts, t0 + 10 * 3600_000 + 1000)
      assert.equal(schedTurns[2].userText, '未回复消息A')
      assert.equal(schedTurns[3].userText, '25分钟后新消息B')
    },
  )

  await run(
    'startOrganizeHistory allows tail-cap & 1-turn closure only when allowTailCap=true (archived sessions)',
    async () => {
      const dir = path.join(root, 'allow-tail-cap')
      const dataDir = path.join(root, 'allow-tail-cap-data')
      const store = createAiTurnSummaryStore({ getSummaryDir: async () => dir })
      const singleTurnEvents = [
        {
          seq: 1,
          type: 'user/message',
          time: 1700000000000,
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: '修复登录页样式错位' }] },
        },
        {
          seq: 2,
          type: 'assistant/message',
          time: 1700000030000,
          data: { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: '已修复登录页样式。' }] } },
        },
      ]
      let agentRuns = 0
      const fakeController = {
        async modelCatalog() {
          return {
            default: { provider: 'deepseek', model: 'deepseek-flash-4.1' },
            groups: [{ id: 'deepseek', models: [{ id: 'deepseek-flash-4.1', name: 'DeepSeek Flash 4.1' }] }],
          }
        },
        async create() {
          agentRuns += 1
          return { sessionId: `agent-cap-${agentRuns}` }
        },
        async selectModel() {},
        async prompt() {
          return { ok: true }
        },
        async state() {
          return { running: false }
        },
        async events(req) {
          const sid = req && req.address ? req.address.sessionId : ''
          if (sid === 's-single') return { records: singleTurnEvents, hasMore: false }
          return {
            records: [
              {
                seq: 1,
                type: 'assistant/message',
                data: {
                  message: {
                    role: 'assistant',
                    content: [
                      {
                        type: 'text',
                        text: JSON.stringify({
                          phases: [
                            {
                              startTurn: 1,
                              endTurn: 1,
                              phaseType: 'polish',
                              title18: '修复登录页样式错位',
                              status: 'done',
                              oneLine36: '完成单轮归档会话样式修复',
                              recap200: '单轮归档会话已闭合为完整章节。',
                            },
                          ],
                        }),
                      },
                    ],
                  },
                },
              },
            ],
            hasMore: false,
          }
        },
      }
      const svc = createAiPhaseService({
        store,
        dataDir,
        modelController: { catalog: () => fakeController.modelCatalog() },
        sessionController: fakeController,
        agentPollMs: 5,
        agentHardTimeoutMs: 5000,
      })
      try {
        // Default allowTailCap=false keeps <2 short-circuit (0 agent runs, 0 phases)
        await svc.startOrganizeHistory({ sessionId: 's-single', scope: 'all' })
        const jobDefault = await waitJobDone(svc, 's-single')
        assert.equal(jobDefault.status, 'done')
        assert.equal(jobDefault.addedCount, 0)
        assert.equal(agentRuns, 0)

        // allowTailCap=true (archived session) closes 1-turn session into a phase
        await svc.startOrganizeHistory({ sessionId: 's-single', scope: 'all', allowTailCap: true })
        const jobCapped = await waitJobDone(svc, 's-single')
        assert.equal(jobCapped.status, 'done')
        assert.equal(agentRuns, 1)
        const stored = await store.getSessionPhases({ sessionId: 's-single' })
        assert.equal(stored.phases.length, 1)
        assert.equal(stored.phases[0].startTurn, 1)
        assert.equal(stored.phases[0].endTurn, 1)
        assert.equal(stored.phases[0].title18, '修复登录页样式错位')
      } finally {
        svc.dispose()
        await store.close()
      }
    },
  )

  await run(
    'sandbox path guard (temp workspace relative vs escape), absolute digest overflow hints, archived single-topic fallback & cross-fork sync',
    async () => {
      const tempWorkspaceDir = path.join(root, 'internal-workspace', 'temp')
      const runDir = path.join(tempWorkspaceDir, 'runs', 'phase-abc12345')

      // 1. Sandbox path checks
      assert.equal(isPathInsideRunDir(runDir, path.join(runDir, 'session-turns.json'), tempWorkspaceDir), true)
      assert.equal(
        isPathInsideRunDir(runDir, path.join(runDir, 'raw', 'turn-001-assistant.md'), tempWorkspaceDir),
        true,
      )
      assert.equal(isPathInsideRunDir(runDir, 'runs/phase-abc12345/session-turns.json', tempWorkspaceDir), true)
      assert.equal(
        isPathInsideRunDir(runDir, 'runs/phase-OTHER/session-turns.json', tempWorkspaceDir),
        false,
        'sibling runDir relative to tempWorkspaceDir must be rejected',
      )
      assert.equal(
        isPathInsideRunDir(runDir, 'runs', tempWorkspaceDir),
        false,
        'runs directory itself relative to tempWorkspaceDir must be rejected',
      )
      assert.equal(
        isPathInsideRunDir(runDir, 'session-turns.json', tempWorkspaceDir),
        false,
        'bare relative path resolves against workspaceCwd (outside runDir) and must NOT fall back to runDir',
      )
      assert.equal(
        isPathInsideRunDir(runDir, 'session-turns.json'),
        true,
        'when workspaceCwd is omitted, relative path resolves inside runDir',
      )
      assert.equal(isPathInsideRunDir(runDir, '.', tempWorkspaceDir), false, 'ls(".") on temp root must be rejected')
      assert.equal(isPathInsideRunDir(runDir, tempWorkspaceDir, tempWorkspaceDir), false)
      assert.equal(isPathInsideRunDir(runDir, path.join(root, 'user-project', 'index.js'), tempWorkspaceDir), false)
      assert.equal(isPathInsideRunDir(runDir, '../phase-other/session-turns.json', tempWorkspaceDir), false)

      // 2. Digest overflow hint must carry full absolute path when rawBaseDir provided
      const bigUser = '测'.repeat(13000)
      const bigReason = '思'.repeat(5000)
      const digest = buildTurnPhaseDigest(
        { turn: 2, seq: 20, userText: bigUser, initialReasoning: bigReason, fullText: 'ok' },
        null,
        { rawBaseDir: runDir },
      )
      assert.ok(
        digest.userInput.includes(path.join(runDir, 'raw', 'turn-002-user.md')),
        'overflow user hint must use absolute raw path',
      )
      assert.ok(
        digest.initialReasoning.includes(path.join(runDir, 'raw', 'turn-002-assistant.md')),
        'overflow reasoning hint must use absolute raw path',
      )

      // 3. Archived single-topic fallback (agent returns empty []) + cross-fork sync + message reporting
      const dir = path.join(root, 'archived-fallback-sync')
      const store = createAiTurnSummaryStore({ getSummaryDir: async () => dir })
      const baseTs = 1797200000000
      const recUser = {
        seq: 10,
        type: 'user/message',
        time: baseTs,
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: '排查归档会话单话题收尾问题' }] },
      }
      const recAsst = {
        seq: 11,
        type: 'assistant/message',
        time: baseTs + 60000,
        data: {
          turn: 1,
          message: { role: 'assistant', content: [{ type: 'text', text: '已确认是归档尾章规则导致。' }] },
        },
      }

      // Pre-index a native fork sibling sharing the exact same Turn 1
      await store.replaceScheduleSessionTurns({
        sessionId: 's-arch-sibling',
        asOfSeq: 11,
        turns: [
          {
            seq: 11,
            startSeq: 10,
            endSeq: 11,
            turn: 1,
            startTs: baseTs,
            endTs: baseTs + 60000,
            userPreview: '排查归档会话单话题收尾问题',
          },
        ],
      })

      let agentSeq = 0
      const fakeCtrl = {
        async events(req) {
          const sid = req.address && req.address.sessionId
          if (sid === 's-arch-main' || sid === 's-arch-fresh-fork') {
            return { records: [recUser, recAsst], hasMore: false }
          }
          // Agent returns empty phases [] despite allowTailCapAtTurn === 1 -> fallback must synthesize 1 closed chapter!
          return {
            records: [
              {
                seq: 1,
                type: 'assistant/message',
                data: { message: { role: 'assistant', content: [{ type: 'text', text: '{"phases":[]}' }] } },
              },
            ],
            hasMore: false,
          }
        },
        async create() {
          agentSeq += 1
          return { sessionId: `agent-fb-${agentSeq}` }
        },
        async prompt() {
          return { ok: true }
        },
        async state() {
          return { running: false }
        },
        cancel() {
          return undefined
        },
      }

      const svc = createAiPhaseService({
        store,
        dataDir: dir,
        sessionController: fakeCtrl,
        requireReadonlySandbox: false,
        agentPollMs: 5,
        agentIdleStartMaxTicks: 2,
      })

      try {
        await svc.startOrganizeHistory({ sessionId: 's-arch-main', scope: 'all', allowTailCap: true })
        const job = await waitJobDone(svc, 's-arch-main')
        assert.equal(job.status, 'done')
        assert.equal(job.addedCount, 1, 'archived single-topic fallback must synthesize 1 closed chapter')
        assert.equal(job.syncedForkCount, 1, 'must sync synthesized chapter to native fork sibling')
        assert.ok(job.message.includes('并同步至 1 个关联 fork'), `unexpected message: ${job.message}`)

        // Native fork sibling automatically received the chapter
        const sibPh = await store.getSessionPhases({ sessionId: 's-arch-sibling' })
        assert.equal(sibPh.phases.length, 1)
        assert.equal(sibPh.phases[0].startSeq, 10)
        assert.equal(sibPh.phases[0].endSeq, 11)

        // Brand-new native fork never indexed before -> getPhases lazily indexes & auto-backfills!
        const freshRes = await svc.getPhases({ sessionId: 's-arch-fresh-fork' })
        assert.equal(freshRes.phases.length, 1, 'brand-new native fork must auto-backfill on getPhases')
        assert.equal(freshRes.phases[0].startSeq, 10)

        // Manual rename on s-arch-main syncs to BOTH siblings
        const renamed = Object.assign({}, sibPh.phases[0], { title18: '手动改名归档章', titleManual: true })
        const manualRes = await svc.saveManual({ sessionId: 's-arch-main', phases: [renamed] })
        assert.equal(manualRes.syncedForkCount, 2)
        const sibAfterRename = await store.getSessionPhases({ sessionId: 's-arch-sibling' })
        assert.equal(sibAfterRename.phases[0].title18, '手动改名归档章')
      } finally {
        svc.dispose()
        await store.close()
      }
    },
  )

  await run(
    'Review fixes: summarizeSpans never truncates schedule_turn_index, capped getPhases skips indexing, and full-unorganized scope honors cross-month phases',
    async () => {
      const dir = path.join(root, 'review-fixes-service')
      const store = createAiTurnSummaryStore({ getSummaryDir: async () => dir })
      const baseTs = 1797220000000
      const sixEvents = []
      for (let t = 1; t <= 6; t += 1) {
        sixEvents.push({
          seq: t * 10 - 1,
          type: 'user/message',
          time: baseTs + t * 60000,
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: `第 ${t} 轮任务` }] },
        })
        sixEvents.push({
          seq: t * 10,
          type: 'assistant/message',
          time: baseTs + t * 60000 + 20000,
          data: {
            turn: t,
            message: { role: 'assistant', content: [{ type: 'text', text: `第 ${t} 轮完成。` }] },
          },
        })
      }

      let agentPromptCalls = 0
      let agentSeq = 0
      const fakeCtrl = {
        async events(req) {
          const sid = req && req.address ? req.address.sessionId : ''
          if (sid === 's-full-unorg') return { records: sixEvents, hasMore: false }
          if (sid === 's-capped') {
            // Simulate hitting the 80-page cap (paginating backward via beforeSeq) so loadAllSessionTurns returns complete: false
            const top = Number(req.beforeSeq) || 10000
            return {
              records: [
                {
                  seq: top - 2,
                  type: 'user/message',
                  time: baseTs + (top - 2) * 1000,
                  data: { source: { kind: 'user' }, content: [{ type: 'text', text: `页 ${top - 2}` }] },
                },
                {
                  seq: top - 1,
                  type: 'assistant/message',
                  time: baseTs + (top - 1) * 1000,
                  data: {
                    turn: 1,
                    message: { role: 'assistant', content: [{ type: 'text', text: '分页未完。' }] },
                  },
                },
              ],
              hasMore: true,
            }
          }
          return {
            records: [
              {
                seq: 1,
                type: 'assistant/message',
                data: {
                  message: {
                    role: 'assistant',
                    content: [
                      {
                        type: 'text',
                        text: JSON.stringify({
                          phases: [
                            {
                              startTurn: 3,
                              endTurn: 5,
                              phaseType: 'implement',
                              title18: '新增增量章节',
                              status: 'done',
                              oneLine36: '增量整理3到5轮',
                              recap200: '保留历史旧章并增量新增3到5轮。',
                            },
                          ],
                        }),
                      },
                    ],
                  },
                },
              },
            ],
            hasMore: false,
          }
        },
        async create() {
          agentSeq += 1
          return { sessionId: `agent-fu-${agentSeq}` }
        },
        async prompt() {
          agentPromptCalls += 1
          return { ok: true }
        },
        async state() {
          return { running: false }
        },
        cancel() {
          return undefined
        },
      }

      const svc = createAiPhaseService({
        store,
        dataDir: dir,
        sessionController: fakeCtrl,
        requireReadonlySandbox: false,
        readSettings: async () => ({ ai: { summaryModel: 'deepseek::deepseek-flash' } }),
        llm: makeFakeLlm(() =>
          JSON.stringify({
            spans: [
              {
                phaseId: 'ph-sub',
                phaseType: 'debug',
                title18: '局部总结',
                status: 'done',
                oneLine36: '局部总结一轮',
                recap200: '仅总结局部一轮',
              },
            ],
          }),
        ),
        retryDelayMs: 0,
        sleep: async () => {},
        agentPollMs: 5,
        agentIdleStartMaxTicks: 2,
      })

      try {
        // 1. summarizeSpans with partial client turns MUST NOT overwrite full schedule_turn_index
        await store.replaceScheduleSessionTurns({
          sessionId: 's-partial-idx',
          asOfSeq: 30,
          turns: [
            {
              seq: 10,
              startSeq: 9,
              endSeq: 10,
              turn: 1,
              startTs: baseTs + 1000,
              endTs: baseTs + 2000,
              userPreview: 'T1',
            },
            {
              seq: 20,
              startSeq: 19,
              endSeq: 20,
              turn: 2,
              startTs: baseTs + 3000,
              endTs: baseTs + 4000,
              userPreview: 'T2',
            },
            {
              seq: 30,
              startSeq: 29,
              endSeq: 30,
              turn: 3,
              startTs: baseTs + 5000,
              endTs: baseTs + 6000,
              userPreview: 'T3',
            },
          ],
        })
        await svc.summarizeSpans({
          sessionId: 's-partial-idx',
          turns: [makeTurn(1)],
          spans: [{ phaseId: 'ph-sub', startTurn: 1, endTurn: 1 }],
        })
        const indexedAfterSummarize = await store.getScheduleTurnsInWindow({
          sessionIds: ['s-partial-idx'],
          startMs: 0,
          endMs: Number.MAX_SAFE_INTEGER,
        })
        assert.equal(
          indexedAfterSummarize.length,
          3,
          'summarizeSpans with partial turns must NOT truncate existing 3-turn schedule_turn_index',
        )

        // 2. Truncated getPhases lazy load (hit page cap -> complete: false) MUST NOT write partial schedule_turn_index
        await svc.getPhases({ sessionId: 's-capped' })
        assert.equal(
          await store.hasScheduleSessionIndex('s-capped'),
          false,
          'incomplete page-capped getPhases lazy load must NOT persist truncated turns into schedule_turn_index',
        )

        // 3. scope: 'full-unorganized' with pre-existing earlier phase [1..2] + fromTurn: 3 chooses incremental & preserves [1..2]
        await store.replacePhasesInRange({
          sessionId: 's-full-unorg',
          fromSeq: 9,
          toSeq: 20,
          phases: [
            {
              phaseId: 'ph-earlier-month',
              startTurn: 1,
              endTurn: 2,
              startSeq: 9,
              endSeq: 20,
              title18: '上个月旧章节',
              frozen: true,
            },
          ],
        })
        await svc.startOrganizeHistory({
          sessionId: 's-full-unorg',
          scope: 'full-unorganized',
          fromTurn: 3,
        })
        const job = await waitJobDone(svc, 's-full-unorg')
        assert.equal(job.status, 'done')
        assert.equal(job.scope, 'incremental', 'full-unorganized after lastClosedPhase must resolve to incremental')
        const storedAfter = await store.getSessionPhases({ sessionId: 's-full-unorg' })
        assert.deepEqual(
          storedAfter.phases.map((p) => p.title18),
          ['上个月旧章节', '新增增量章节'],
          'cross-month earlier chapter must be preserved by full-unorganized scope',
        )
        assert.equal(agentPromptCalls, 1)
      } finally {
        svc.dispose()
        await store.close()
      }
    },
  )

  await run(
    'session-local agent.model.select avoids global sessionController.selectModel, and aborted turn/end surfaces explicit abort error',
    async () => {
      const dir = path.join(root, 'session-local-model-and-abort')
      const store = createAiTurnSummaryStore({ getSummaryDir: async () => dir })
      const baseTs = 1797806100000
      const sourceEvents = [
        {
          seq: 10,
          type: 'user/message',
          time: baseTs,
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: '设计第一个模块' }] },
        },
        {
          seq: 11,
          type: 'assistant/message',
          time: baseTs + 1000,
          data: { turn: 1, message: { role: 'assistant', content: [{ type: 'text', text: '模块设计完成。' }] } },
        },
        {
          seq: 20,
          type: 'user/message',
          time: baseTs + 2000,
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: '排查另一个渲染问题' }] },
        },
        {
          seq: 21,
          type: 'assistant/message',
          time: baseTs + 3000,
          data: { turn: 2, message: { role: 'assistant', content: [{ type: 'text', text: '正在排查渲染问题。' }] } },
        },
      ]

      const localModelSelections = []
      const globalSelectModelCalls = []
      const liveAgents = new Map()
      let agentSeq = 0
      const fakeCtrl = {
        async events(req) {
          const sid = req.address && req.address.sessionId
          if (sid === 's-abort-src') return { records: sourceEvents, hasMore: false }
          // Simulate an externally aborted phase agent (identical to session-0af4c5cd)
          return {
            records: [
              {
                seq: 18,
                type: 'tool/call',
                data: { name: 'read', arguments: JSON.stringify({ file_path: 'runs/phase-x/session-turns.json' }) },
              },
              {
                seq: 30,
                type: 'turn/end',
                data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } },
              },
            ],
            hasMore: false,
          }
        },
        async create() {
          agentSeq += 1
          const sid = `agent-local-${agentSeq}`
          liveAgents.set(sid, {
            id: sid,
            model: {
              select(sel) {
                localModelSelections.push({ sid, sel })
              },
            },
          })
          return { sessionId: sid }
        },
        async selectModel(req) {
          globalSelectModelCalls.push(req)
        },
        async prompt() {
          return { ok: true }
        },
        async state() {
          return { running: false }
        },
        cancel() {
          return undefined
        },
      }

      const svc = createAiPhaseService({
        store,
        dataDir: dir,
        agents: () => liveAgents,
        sessionController: fakeCtrl,
        modelController: {
          async catalog() {
            return {
              default: { provider: 'deepseek-official', model: 'deepseek-chat' },
              groups: [
                {
                  id: 'deepseek-official',
                  models: [
                    { id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash', reasoning: { efforts: ['low', 'high'] } },
                  ],
                },
              ],
            }
          },
        },
        requireReadonlySandbox: false,
        agentPollMs: 5,
        agentIdleStartMaxTicks: 2,
      })

      try {
        await svc.startOrganizeHistory({ sessionId: 's-abort-src', scope: 'all' })
        const job = await waitJobDone(svc, 's-abort-src')
        assert.equal(
          globalSelectModelCalls.length,
          0,
          'background phase agent MUST NOT call sessionController.selectModel (which rewrites cordis.patch.yml)',
        )
        assert.equal(localModelSelections.length, 1, 'must apply model via live agent.model.select')
        assert.deepEqual(localModelSelections[0].sel, {
          provider: 'deepseek-official',
          model: 'deepseek-flash',
          reasoningEffort: 'high',
        })
        assert.equal(job.status, 'error')
        assert.ok(
          job.error.includes('中断') || job.error.includes('停止'),
          `aborted turn/end must surface explicit abort message instead of empty-output: ${job.error}`,
        )
      } finally {
        svc.dispose()
        await store.close()
      }
    },
  )
} finally {
  await fsp.rm(root, { recursive: true, force: true }).catch(() => {})
}

if (failures.length > 0) {
  console.error(`ai-phase-service.unit.mjs FAILED (${passed} passed, ${failures.length} failed):`)
  for (const f of failures) console.error(' -', f)
  process.exit(1)
}
console.log(`ai-phase-service.unit.mjs PASS (${passed} cases)`)
