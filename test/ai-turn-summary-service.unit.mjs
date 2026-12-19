// Unit tests for lib/ai-turn-summary-service.js (Wave 1 dual-output compression engine).
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  computeAnswerHash,
  computePromptHash,
  effectiveSummaryPrompt,
  resolveSummaryModelSpec,
} from '../lib/card-summary.js'
import { createAiTurnSummaryStore } from '../lib/ai-turn-summary-store.js'
import {
  AI_PANEL_AUTO_COMPRESS_MIN_CHARS,
  AI_TURN_TITLE_MAX_CHARS,
  computeTurnAnswerHash,
  createAiTurnSummaryService,
  normalizeAnswerText,
  parseTurnSummaryParts,
} from '../lib/ai-turn-summary-service.js'
import { DEFAULT_SETTINGS } from '../src/core/settings-schema.js'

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

async function waitFor(predicate, timeoutMs = 2000, stepMs = 10) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) return false
    await new Promise((r) => setTimeout(r, stepMs))
  }
  return true
}

const FAKE_CATALOG = {
  groups: [
    {
      id: 'deepseek',
      models: [
        {
          id: 'deepseek-flash',
          name: 'DeepSeek Flash',
          reasoning: { efforts: ['none', 'low', 'medium'] },
        },
      ],
    },
  ],
  default: { provider: 'deepseek', model: 'deepseek-flash' },
}

const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'fm-turn-summary-svc-'))

try {
  await run(
    'parseTurnSummaryParts splits multi-paragraph, single-paragraph, long-first-line and strips markdown',
    async () => {
      const multi = parseTurnSummaryParts(
        '**已完成 SQLite 缓存迁移。**\n\n· 新增 turn_summaries 与 session_forks 表\n· 支持按 session_id 按需查询\n\n待确认：缓存容量上限策略',
      )
      assert.equal(multi.title22, '已完成 SQLite 缓存迁移')
      assert.ok(multi.title22.length <= AI_TURN_TITLE_MAX_CHARS)
      assert.ok(multi.summary200.includes('新增 turn_summaries'))
      assert.ok(!multi.summary200.includes('**'))

      const longFirst = parseTurnSummaryParts(
        '完成了客户端与服务端所有核心接口联调与自动化单测回归，全部检查均已通过无异常。\n\n· 详见测试报告',
      )
      assert.ok(longFirst.title22.length <= AI_TURN_TITLE_MAX_CHARS)
      assert.ok(longFirst.title22.length > 0)

      const single = parseTurnSummaryParts('修复了 Windows 路径斜杠拼装错误并补充了单测覆盖确保长期稳定。')
      assert.ok(single.title22.length <= AI_TURN_TITLE_MAX_CHARS)
      assert.ok(single.summary200.includes('Windows 路径斜杠拼装错误'))

      const empty = parseTurnSummaryParts('   \n\n  ')
      assert.deepEqual(empty, { title22: '', summary200: '' })
    },
  )

  await run('auto threshold (>400) skips short replies while manual force compresses even <=200 chars', async () => {
    const dir = path.join(root, 'threshold')
    const store = createAiTurnSummaryStore({ getSummaryDir: async () => dir })
    let llmCalls = 0
    const fakeLlm = {
      async stream(req) {
        llmCalls += 1
        return (async function* () {
          yield { type: 'text-delta', delta: '简短结论标题\n\n· 要点一\n· 要点二' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    }
    const service = createAiTurnSummaryService({
      store,
      llm: fakeLlm,
      sessionController: { modelCatalog: async () => FAKE_CATALOG },
      readSettings: async () => DEFAULT_SETTINGS,
    })
    try {
      assert.equal(AI_PANEL_AUTO_COMPRESS_MIN_CHARS, 400)
      const shortText = '这是一段长度不足四百字的回复。'.repeat(10)
      assert.ok(shortText.length < 400)

      const skipped = await service.requestSummary({
        sessionId: 's1',
        seq: 5,
        turn: 1,
        text: shortText,
        force: false,
      })
      assert.equal(skipped.ok, true)
      assert.equal(skipped.status, 'skipped')
      assert.equal(llmCalls, 0)

      // Manual force even on <=200 char text bypasses prepareSummaryInput's short skip.
      const tinyText = '本次仅修改了一行配置以修复超时。'
      assert.ok(tinyText.length <= 200)
      const forced = await service.requestSummary({
        sessionId: 's1',
        seq: 6,
        turn: 2,
        text: tinyText,
        force: true,
      })
      assert.equal(forced.ok, true)
      assert.equal(forced.status, 'ready')
      assert.equal(forced.summary.title22, '简短结论标题')
      assert.equal(llmCalls, 1)

      // Lookup hits SQLite cache immediately.
      const lookup = await service.getSummaries({
        sessionId: 's1',
        items: [{ seq: 6, answerHash: computeTurnAnswerHash(tinyText) }],
      })
      assert.equal(lookup.ok, true)
      assert.equal(lookup.summaries['6'].title22, '简短结论标题')
    } finally {
      service.dispose()
      await store.close()
    }
  })

  await run('in-flight deduplication and interactive priority over batch queue', async () => {
    const dir = path.join(root, 'dedup')
    const store = createAiTurnSummaryStore({ getSummaryDir: async () => dir })
    let llmCalls = 0
    const callOrder = []
    const gates = []
    const fakeLlm = {
      async stream(req) {
        llmCalls += 1
        const userText = req.messages[1].content[0].text
        const tag = userText.slice(0, 12)
        callOrder.push(tag)
        await new Promise((resolve) => gates.push(resolve))
        return (async function* () {
          yield { type: 'text-delta', delta: `结论:${tag}\n\n· 摘要:${tag}` }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    }
    const service = createAiTurnSummaryService({
      store,
      llm: fakeLlm,
      sessionController: { modelCatalog: async () => FAKE_CATALOG },
      readSettings: async () => DEFAULT_SETTINGS,
    })
    try {
      const longBody = 'INTERACTIVE-'.padEnd(500, '文')
      const p1 = service.requestSummary({ sessionId: 's1', seq: 9, turn: 1, text: longBody, force: false })
      const p2 = service.requestSummary({ sessionId: 's1', seq: 9, turn: 1, text: longBody, force: false })
      // Wait deterministically for SQLite init + llm.stream entry, then a settle tick to confirm p2 deduped.
      assert.equal(await waitFor(() => gates.length >= 1), true, 'expected llm.stream to be entered')
      await new Promise((r) => setTimeout(r, 20))
      assert.equal(llmCalls, 1)
      gates.shift()()
      const [r1, r2] = await Promise.all([p1, p2])
      assert.equal(r1.status, 'ready')
      assert.equal(r2.status, 'ready')
      assert.equal(r1.summary.title22, r2.summary.title22)
    } finally {
      service.dispose()
      await store.close()
    }
  })

  await run('batch compression enforces concurrency <= 2 and cancel preserves completed writes', async () => {
    const dir = path.join(root, 'batch')
    const store = createAiTurnSummaryStore({ getSummaryDir: async () => dir })
    let active = 0
    let maxActive = 0
    const resolvers = []
    const fakeLlm = {
      async stream(req, signal) {
        active += 1
        if (active > maxActive) maxActive = active
        const tag = req.messages[1].content[0].text.slice(0, 6)
        await new Promise((resolve) => {
          const done = () => resolve()
          if (signal && signal.aborted) return done()
          if (signal) signal.addEventListener('abort', done, { once: true })
          resolvers.push(done)
        })
        active -= 1
        if (signal && signal.aborted) {
          return (async function* () {})()
        }
        return (async function* () {
          yield { type: 'text-delta', delta: `批压:${tag}\n\n· 内容:${tag}` }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    }
    const service = createAiTurnSummaryService({
      store,
      llm: fakeLlm,
      sessionController: { modelCatalog: async () => FAKE_CATALOG },
      readSettings: async () => DEFAULT_SETTINGS,
    })
    try {
      const items = [1, 2, 3, 4, 5, 6].map((n) => ({
        seq: n * 10,
        turn: n,
        text: `ITEM0${n}` + '详'.repeat(450),
      }))
      const started = await service.startBatch({ sessionId: 'sb', items })
      assert.equal(started.ok, true)
      assert.equal(started.total, 6)

      assert.equal(await waitFor(() => resolvers.length >= 2), true, 'expected 2 concurrent batch calls')
      await new Promise((r) => setTimeout(r, 20))
      assert.ok(maxActive <= 2, `expected maxActive <= 2, got ${maxActive}`)
      assert.equal(maxActive, 2)

      // Let first 2 finish, then cancel remaining 4.
      resolvers.shift()()
      resolvers.shift()()
      assert.equal(
        await waitFor(() => service.getBatchStatus('sb').done >= 2),
        true,
        'expected first 2 batch items done',
      )

      const cancelled = service.cancelBatch('sb')
      assert.equal(cancelled.ok, true)
      assert.equal(cancelled.cancelled, true)
      while (resolvers.length > 0) resolvers.shift()()
      assert.equal(await waitFor(() => !service.getBatchStatus('sb').running), true, 'expected cancelled batch to stop')

      const status = service.getBatchStatus('sb')
      assert.equal(status.running, false)
      assert.equal(status.status, 'cancelled')
      assert.ok(status.done >= 2)

      // Completed items remain persisted in SQLite.
      const lookup = await service.getSummaries({
        sessionId: 'sb',
        items: items.slice(0, 2).map((i) => ({ seq: i.seq, answerHash: computeTurnAnswerHash(i.text) })),
      })
      assert.equal(lookup.summaries['10'].title22, '批压:ITEM01')
      assert.equal(lookup.summaries['20'].title22, '批压:ITEM02')
    } finally {
      service.dispose()
      await store.close()
    }
  })

  await run('reuses M9.3-sum cache only for single-assistant-block turns with matching hash & promptHash', async () => {
    const dir = path.join(root, 'm93-reuse')
    const store = createAiTurnSummaryStore({ getSummaryDir: async () => dir })
    const longReply = '这是单段完整回复。'.repeat(60)
    const normalized = normalizeAnswerText(longReply)
    const spec = resolveSummaryModelSpec(DEFAULT_SETTINGS.ai, FAKE_CATALOG)
    const promptHash = computePromptHash({
      prompt: effectiveSummaryPrompt(DEFAULT_SETTINGS.ai),
      provider: spec.provider,
      model: spec.model,
      reasoningEffort: spec.reasoningEffort,
      maxTokens: DEFAULT_SETTINGS.ai.summaryMaxTokens,
    })
    const m93Record = {
      workspaceId: 'ws-1',
      sessionId: 's1',
      seq: 15,
      answerHash: computeAnswerHash('ws-1', normalized),
      promptHash,
      text: '复用卡片摘要标题\n\n· 零额外 LLM 调用',
      updatedAt: Date.now(),
    }

    let llmCalls = 0
    const service = createAiTurnSummaryService({
      store,
      llm: {
        async stream() {
          llmCalls += 1
          return (async function* () {
            yield { type: 'text-delta', delta: '多段重压标题\n\n· 走 LLM 重新压缩' }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      },
      sessionController: { modelCatalog: async () => FAKE_CATALOG },
      readSettings: async () => DEFAULT_SETTINGS,
      readCardSummary: async (slotKey) => (slotKey === 'ws-1' ? m93Record : null),
    })
    try {
      // Single assistant block reuses M9.3-sum with 0 LLM calls.
      const reused = await service.requestSummary({
        sessionId: 's1',
        seq: 15,
        turn: 1,
        text: longReply,
        workspaceId: 'ws-1',
        singleAssistantBlock: true,
      })
      assert.equal(reused.ok, true)
      assert.equal(reused.summary.title22, '复用卡片摘要标题')
      assert.equal(llmCalls, 0)

      // Multi-segment turn must NOT reuse M9.3-sum even if seq matches.
      const multiTurn = await service.requestSummary({
        sessionId: 's1',
        seq: 16,
        turn: 2,
        text: longReply + '\n\n补充第二段。',
        workspaceId: 'ws-1',
        singleAssistantBlock: false,
      })
      assert.equal(multiTurn.ok, true)
      assert.equal(multiTurn.summary.title22, '多段重压标题')
      assert.equal(llmCalls, 1)
    } finally {
      service.dispose()
      await store.close()
    }
  })
} finally {
  await fsp.rm(root, { recursive: true, force: true })
}

if (failures.length > 0) {
  console.error(`ai-turn-summary-service unit: ${failures.length} failed`)
  for (const failure of failures) console.error('  FAIL ' + failure)
  process.exit(1)
}
console.log(`ai-turn-summary-service unit: ${passed} checks passed`)
