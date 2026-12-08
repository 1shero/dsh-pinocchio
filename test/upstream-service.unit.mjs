// Unit tests for lib/upstream-service.js:
// - SpecGuard JSON extraction, clamping, red-line filtering, real filesystem coordinate grounding
// - Read-only Agent lifecycle (real cwd, sandbox:read-only preset, pendingInput circuit breaker)
// - Out-of-cwd extraFiles inline reading (<=64KB, truncated, binary skipped)
// - Full start -> expand (hot reuse + DAG linksToExisting) -> synthesize -> audit -> close -> get (0ms) -> reopen/rebuild -> delete
// - Full diagnostics telemetry (null-preserving usage) & atomic resetAll
import { strict as assert } from 'node:assert'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createUpstreamStore } from '../lib/upstream-store.js'
import { createUpstreamDiag } from '../lib/upstream-diag.js'
import { createUpstreamService, parseModelSpec, validateAndGroundTraceOutput } from '../lib/upstream-service.js'

async function makeTempDir(prefix) {
  return fsp.mkdtemp(path.join(os.tmpdir(), prefix))
}

function createFakeHost(options = {}) {
  let seqCounter = 0
  let sidCounter = 0
  const sessions = new Map() // sid -> { cwd, archived, running, pendingInput, events, preset, model, cancelled, dead }
  const liveObjects = new Map()
  const disposed = []
  const purged = []
  const archivedCalls = []
  const unarchivedCalls = []
  const promptCalls = []

  const responder = typeof options.onPrompt === 'function' ? options.onPrompt : null
  const prefix = String(options.prefix || 'fake-up-sess')

  const sessionController = {
    async create({ cwd }) {
      sidCounter += 1
      const sessionId = `${prefix}-${sidCounter}`
      sessions.set(sessionId, {
        sessionId,
        cwd,
        archived: false,
        running: false,
        pendingInput: [],
        events: [],
        preset: '',
        model: null,
        cancelled: false,
        dead: false,
      })
      liveObjects.set(sessionId, { id: sessionId })
      return { sessionId }
    },
    async selectModel(req) {
      const s = sessions.get(req.sessionId)
      if (s) s.model = req
      return { ok: true }
    },
    async prompt(req) {
      const s = sessions.get(req.sessionId)
      if (!s || s.dead) throw new Error('session not found')
      const text = (req.content && req.content[0] && req.content[0].text) || ''
      promptCalls.push({ sessionId: req.sessionId, text })
      s.cancelled = false
      s.running = true
      const replySpec = responder ? await responder(req.sessionId, text, s) : { reply: '{}' }

      if (replySpec && replySpec.triggerPendingInput) {
        s.pendingInput = [{ kind: 'approval', toolName: 'write_file' }]
        return { ok: true }
      }
      if (replySpec && replySpec.stayRunning) {
        return { ok: true }
      }

      if (Array.isArray(replySpec && replySpec.toolCalls)) {
        for (const tc of replySpec.toolCalls) {
          seqCounter += 1
          s.events.push({
            seq: seqCounter,
            event: {
              type: 'tool/call',
              seq: seqCounter,
              data: { id: tc.id || `tc-${seqCounter}`, name: tc.name, arguments: tc.args || {} },
            },
          })
          seqCounter += 1
          s.events.push({
            seq: seqCounter,
            event: {
              type: 'tool/result',
              seq: seqCounter,
              data: {
                id: tc.id || `tc-${seqCounter - 1}`,
                name: tc.name,
                message: { isError: Boolean(tc.isError), content: [{ type: 'text', text: tc.result || 'ok' }] },
              },
            },
          })
        }
      }

      seqCounter += 1
      s.events.push({
        seq: seqCounter,
        event: {
          type: 'assistant/message',
          seq: seqCounter,
          data: {
            message: { content: [{ type: 'text', text: String((replySpec && replySpec.reply) || '') }] },
            ...(replySpec && replySpec.usage ? { usage: replySpec.usage } : {}),
          },
        },
      })
      s.running = false
      return { ok: true }
    },
    async state({ sessionId }) {
      const s = sessions.get(sessionId)
      if (!s || s.dead) throw new Error('session missing')
      return { running: s.running, pendingInput: s.pendingInput }
    },
    async events({ address }) {
      const s = sessions.get(address.sessionId)
      if (!s || s.dead) throw new Error('session missing')
      return { records: s.events.slice() }
    },
    // Intentionally return synchronous undefined (non-Promise) to guard against
    // real Host `controller.cancel(...).catch is not a function` regression.
    cancel({ sessionId }) {
      const s = sessions.get(sessionId)
      if (s) {
        s.cancelled = true
        s.running = false
        s.pendingInput = []
      }
      return undefined
    },
  }

  const permissionPresets = {
    catalog() {
      return {
        options: [
          { value: 'workspace-write', label: 'Write' },
          { value: 'readonly-strict', label: 'ReadOnly Strict' },
        ],
      }
    },
    resolve(value) {
      if (value === 'readonly-strict') return { sandbox: 'read-only', approval: 'never' }
      return { sandbox: 'workspace-write', approval: 'on-failure' }
    },
    set(live, value) {
      const s = sessions.get(live.id)
      if (s) s.preset = value
    },
  }

  const sessionsApi = {
    get(sid) {
      return liveObjects.get(sid) || null
    },
  }

  return {
    sessions,
    disposed,
    purged,
    archivedCalls,
    unarchivedCalls,
    promptCalls,
    deps: {
      sessionController: () => sessionController,
      permissionPresets: () => permissionPresets,
      sessions: () => sessionsApi,
      archiveSessionById: async (sid) => {
        archivedCalls.push(sid)
        const s = sessions.get(sid)
        if (s) s.archived = true
      },
      unarchiveSessionById: async (sid) => {
        unarchivedCalls.push(sid)
        const s = sessions.get(sid)
        if (!s || s.dead) throw new Error('gone')
        s.archived = false
      },
      disposeDisposableSession: async (sid) => {
        disposed.push(sid)
        const s = sessions.get(sid)
        if (s) s.dead = true
        return { ok: true, cleanedIds: [sid] }
      },
      markPurged: (ids) => {
        purged.push(...ids)
      },
      agentPollMs: 10,
      agentTimeoutMs: 5000,
    },
  }
}

async function testSpecGuardAndAntiHallucination() {
  const wsDir = await makeTempDir('dsh-upstream-ws-')
  try {
    const srcFile = path.join(wsDir, 'math.js')
    await fsp.writeFile(
      srcFile,
      Array.from({ length: 20 }, (_, i) => `const line${i + 1} = ${i + 1} // real content`).join('\n'),
      'utf8',
    )

    // 1. Chatter-wrapped fenced JSON with trailing comma, >5 nodes, audit node while auditEnabled=false,
    //    one valid local ref, one out-of-bounds ref, one missing file ref.
    const rawChatter = `好的，我已完成只读核查：\n\`\`\`json\n{\n  "boardTitle": "超长标题超过十六个字符需要被自动截断处理",\n  "originSummary": "这是原点一句话直觉总结。",\n  "nodes": [\n    {\n      "id": "n1",\n      "label": "真实定义节点",\n      "kind": "local",\n      "brief35": "真实存在的行号引用",\n      "summary150": "核验后会保留 sourceVerified=true。",\n      "relationToTarget": "define",\n      "edgeLabel": "提供定义",\n      "sourceRef": { "path": "math.js", "lineStart": 5, "lineEnd": 7, "quote": "" }\n    },\n    {\n      "id": "n2",\n      "label": "越界行号幻觉",\n      "kind": "local",\n      "brief35": "行号 999 超出文件长度",\n      "summary150": "必须降级为未核实。",\n      "relationToTarget": "prove",\n      "edgeLabel": "支撑推导",\n      "sourceRef": { "path": "math.js", "lineStart": 999, "lineEnd": 1005, "quote": "fake" }\n    },\n    {\n      "id": "n3",\n      "label": "不存在文件幻觉",\n      "kind": "local",\n      "brief35": "指向幽灵文件",\n      "summary150": "必须降级。",\n      "relationToTarget": "context",\n      "edgeLabel": "上下文",\n      "sourceRef": { "path": "ghost/nope.js", "lineStart": 1, "lineEnd": 3 }\n    },\n    {\n      "id": "n4",\n      "label": "偷偷塞的审计红线",\n      "kind": "audit",\n      "brief35": "未开红线时必须过滤",\n      "summary150": "不应保留。",\n      "relationToTarget": "conflict",\n      "edgeLabel": "隐含前提"\n    },\n    {\n      "id": "n5",\n      "label": "前置概念四",\n      "kind": "concept",\n      "brief35": "第四个有效节点",\n      "summary150": "保留。",\n      "relationToTarget": "define",\n      "edgeLabel": "前置"\n    },\n    {\n      "id": "n6",\n      "label": "前置假设五",\n      "kind": "assumption",\n      "brief35": "第五个有效节点",\n      "summary150": "保留。",\n      "relationToTarget": "context",\n      "edgeLabel": "假设"\n    },\n    {\n      "id": "n7",\n      "label": "超出上限第六个",\n      "kind": "concept",\n      "brief35": "超过 5 个上限被裁剪",\n      "summary150": "不保留。",\n      "relationToTarget": "context",\n      "edgeLabel": "裁剪"\n    },\n  ]\n}\n\`\`\`\n希望有帮助。`

    const res = await validateAndGroundTraceOutput(rawChatter, {
      workspaceRoot: wsDir,
      originFilePath: srcFile,
      auditEnabled: false,
      targetNodeId: 'origin',
      targetDepth: 0,
    })

    assert.equal(res.specGuard.jsonExtracted, true)
    assert.equal(res.specGuard.filteredAuditCount, 1, 'audit node filtered when auditEnabled=false')
    assert.equal(res.nodes.length, 5, 'clamped to max 5 nodes')
    assert.ok(res.boardTitle.length <= 16, 'boardTitle clamped <=16 chars')

    const validLocal = res.nodes.find((n) => n.label === '真实定义节点')
    assert.equal(validLocal.kind, 'local')
    assert.equal(validLocal.sourceVerified, true)
    assert.equal(validLocal.sourceLineStart, 5)
    assert.equal(validLocal.sourceLineEnd, 7)
    assert.ok(validLocal.sourceQuote.includes('line5'), 'auto-backfills real quote snippet from verified lines')

    const oobNode = res.nodes.find((n) => n.label === '越界行号幻觉')
    assert.equal(oobNode.sourceVerified, false, 'out-of-bounds line downgraded to sourceVerified=false')
    assert.equal(oobNode.kind, 'concept', 'unverified local downgraded to concept')

    const ghostNode = res.nodes.find((n) => n.label === '不存在文件幻觉')
    assert.equal(ghostNode.sourceVerified, false, 'missing file downgraded to sourceVerified=false')
    assert.equal(ghostNode.kind, 'concept')

    const oobDetail = res.specGuard.grounding.find((g) => g.rawPath === 'math.js' && g.verified === false)
    assert.ok(oobDetail && oobDetail.downgradeReason === 'line-out-of-bounds', 'records downgrade reason')

    // 1b. originSummary soft buffer: ~135 chars passes untruncated, >180 chars clamps cleanly to 180.
    const summary135 = 'A'.repeat(135)
    const softBufRes = await validateAndGroundTraceOutput(
      JSON.stringify({
        boardTitle: '软缓冲测试',
        originSummary: summary135,
        nodes: [
          {
            id: 'n1',
            label: '节点一',
            kind: 'concept',
            brief35: '简述',
            summary150: '详述',
            relationToTarget: 'context',
            edgeLabel: '背景',
          },
        ],
      }),
      { workspaceRoot: wsDir, originFilePath: srcFile, auditEnabled: false, targetNodeId: 'origin', targetDepth: 0 },
    )
    assert.equal(softBufRes.originSummary, summary135, 'originSummary <=180 chars is not truncated')
    assert.ok(!softBufRes.specGuard.truncatedFields.includes('originSummary'))

    const summary210 = 'B'.repeat(210)
    const hardCapRes = await validateAndGroundTraceOutput(
      JSON.stringify({
        boardTitle: '硬上限测试',
        originSummary: summary210,
        nodes: [
          {
            id: 'n1',
            label: '节点一',
            kind: 'concept',
            brief35: '简述',
            summary150: '详述',
            relationToTarget: 'context',
            edgeLabel: '背景',
          },
        ],
      }),
      { workspaceRoot: wsDir, originFilePath: srcFile, auditEnabled: false, targetNodeId: 'origin', targetDepth: 0 },
    )
    assert.equal(hardCapRes.originSummary.length, 180, 'originSummary >180 chars clamps to 180')
    assert.ok(hardCapRes.originSummary.endsWith('…'))
    assert.ok(hardCapRes.specGuard.truncatedFields.includes('originSummary'))

    // 2. Non-JSON plain text falls back to single degraded card (never crashes).
    const fallback = await validateAndGroundTraceOutput('模型没按要求输出 JSON，直接给了一段解释文本。', {
      workspaceRoot: wsDir,
      originFilePath: srcFile,
      auditEnabled: false,
      targetNodeId: 'origin',
      targetDepth: 0,
    })
    assert.equal(fallback.specGuard.jsonExtracted, false)
    assert.equal(fallback.specGuard.parseMode, 'fallback_card')
    assert.equal(fallback.nodes.length, 1)
    assert.ok(fallback.nodes[0].summary150.includes('模型没按要求输出 JSON'))

    // 3. parseModelSpec handles provider::model@effort
    assert.deepEqual(parseModelSpec('deepseek::deepseek-reasoner@high'), {
      provider: 'deepseek',
      model: 'deepseek-reasoner',
      reasoningEffort: 'high',
    })
    assert.deepEqual(parseModelSpec('deepseek::deepseek-chat'), {
      provider: 'deepseek',
      model: 'deepseek-chat',
      reasoningEffort: '',
    })
    assert.equal(parseModelSpec(''), null)
  } finally {
    await fsp.rm(wsDir, { recursive: true, force: true })
  }
}

async function testReadonlyPendingInputCircuitBreaker() {
  const dir = await makeTempDir('dsh-upstream-sec-')
  const wsDir = path.join(dir, 'ws')
  await fsp.mkdir(wsDir, { recursive: true })
  try {
    const store = createUpstreamStore({ dataDir: dir })
    const diag = createUpstreamDiag({ dataDir: dir })
    const host = createFakeHost({
      onPrompt: () => ({ triggerPendingInput: true }),
    })
    const service = createUpstreamService({
      dataDir: dir,
      store,
      diag,
      ...host.deps,
    })

    const res = await service.startBoard({
      workspaceRoot: wsDir,
      originFilePath: path.join(wsDir, 'a.js'),
      originFileName: 'a.js',
      selectedText: 'foo()',
    })

    assert.equal(res.ok, false)
    assert.equal(res.code, 'pending-approval')
    assert.ok(res.error.includes('只读'), 'returns friendly readonly intercept message')
    const createdSess = Array.from(host.sessions.values())[0]
    assert.equal(createdSess.cancelled, true, 'immediately cancels session on pendingInput')
    assert.equal(createdSess.preset, 'readonly-strict', 'applies read-only permission preset')
    assert.equal(createdSess.cwd, wsDir, 'binds real workspace directory as cwd')

    const runs = await diag.getRuns({})
    assert.equal(runs.runs.length, 1)
    assert.equal(runs.runs[0].ok, false)
    assert.ok(runs.runs[0].events.some((e) => e.type === 'pending-input-blocked'))
    assert.equal(
      store.isHiddenSession(createdSess.sessionId),
      false,
      'failed startBoard unregisters orphan hidden session',
    )
    assert.ok(host.disposed.includes(createdSess.sessionId), 'failed startBoard disposes orphan session')
    assert.ok(host.purged.includes(createdSess.sessionId), 'failed startBoard marks orphan session purged')

    await service.dispose()
    await store.close()
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
}

async function testTimeoutWithSyncCancelAndOrphanSessionCleanup() {
  const dir = await makeTempDir('dsh-upstream-timeout-')
  const wsDir = path.join(dir, 'ws')
  await fsp.mkdir(wsDir, { recursive: true })
  try {
    const store = createUpstreamStore({ dataDir: dir })
    const diag = createUpstreamDiag({ dataDir: dir })
    const host = createFakeHost({
      prefix: 'fake-timeout-sess',
      onPrompt: () => ({ stayRunning: true }),
    })
    const service = createUpstreamService({
      dataDir: dir,
      store,
      diag,
      agentPollMs: 10,
      agentTimeoutMs: 200,
      ...host.deps,
    })

    const res = await service.startBoard({
      workspaceRoot: wsDir,
      originFilePath: path.join(wsDir, 'slow.js'),
      originFileName: 'slow.js',
      selectedText: 'slow()',
    })

    assert.equal(res.ok, false)
    assert.equal(res.code, 'timeout', 'returns clean timeout error even when controller.cancel returns undefined')
    const createdSess = Array.from(host.sessions.values())[0]
    assert.equal(createdSess.cancelled, true, 'cancels timed-out session safely')
    assert.equal(store.isHiddenSession(createdSess.sessionId), false, 'unregisters timed-out orphan hidden session')
    assert.equal(store.getHiddenSessionIds().length, 0, 'leaves no orphan sessions in hidden-sessions.json')
    assert.ok(host.disposed.includes(createdSess.sessionId), 'disposes timed-out orphan session')
    assert.ok(host.purged.includes(createdSess.sessionId), 'marks timed-out orphan session purged')

    const runs = await diag.getRuns({})
    assert.equal(runs.runs.length, 1, 'records diagnostics on timeout instead of crashing')
    assert.equal(runs.runs[0].ok, false)
    assert.equal(runs.runs[0].error.code, 'timeout')
    assert.ok(runs.runs[0].events.some((e) => e.type === 'timeout'))

    // Verify manual cancelRun also handles synchronous controller.cancel without throwing.
    const cancelPromise = service.startBoard({
      boardId: 'ub-manual-cancel',
      workspaceRoot: wsDir,
      originFilePath: path.join(wsDir, 'slow.js'),
      originFileName: 'slow.js',
      selectedText: 'slow()',
    })
    await new Promise((r) => setTimeout(r, 35))
    const cancelRes = await service.cancelRun({ boardId: 'ub-manual-cancel' })
    const aborted = await cancelPromise
    assert.equal(cancelRes.ok, true)
    assert.equal(cancelRes.cancelled, true)
    assert.equal(aborted.ok, false)
    assert.equal(aborted.code, 'cancelled')
    assert.equal(store.getHiddenSessionIds().length, 0, 'manual cancel also cleans up orphan hidden session')

    await service.dispose()
    await store.close()
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
}

async function testFullLifecycleExtraFilesDiagnosticsAndResetAll() {
  const dir = await makeTempDir('dsh-upstream-life-')
  const wsDir = path.join(dir, 'project')
  const extDir = path.join(dir, 'external-books')
  await fsp.mkdir(wsDir, { recursive: true })
  await fsp.mkdir(extDir, { recursive: true })
  try {
    const mainFile = path.join(wsDir, 'engine.js')
    const helperFile = path.join(wsDir, 'helper.js')
    const extNote = path.join(extDir, 'chapter1.txt')
    const extBin = path.join(extDir, 'blob.bin')
    await fsp.writeFile(mainFile, 'line1\nconst out = compute(x)\nline3\n', 'utf8')
    await fsp.writeFile(helperFile, 'export function compute(x) {\n  return x * 2\n}\n', 'utf8')
    await fsp.writeFile(extNote, '外部参考书第一章：定义核心公理。', 'utf8')
    await fsp.writeFile(extBin, Buffer.from([0x00, 0x01, 0x02, 0x03]))

    let turn = 0
    const host = createFakeHost({
      onPrompt: (sid, promptText) => {
        turn += 1
        if (turn === 1) {
          // startBoard
          return {
            toolCalls: [{ name: 'read_file', args: { path: 'helper.js' }, result: 'export function compute(x)...' }],
            usage: { uncachedInputTokens: 1200, outputTokens: 280 }, // cacheReadTokens omitted -> MUST stay null!
            reply: JSON.stringify({
              boardTitle: 'compute 调用溯源',
              originSummary: '第 2 行把 x 传入 compute 得到结果。',
              nodes: [
                {
                  id: 'n_compute',
                  label: 'compute 定义',
                  kind: 'local',
                  brief35: 'helper.js 中将输入乘以 2',
                  summary150: 'compute 接收 x 并返回 x * 2。',
                  relationToTarget: 'define',
                  edgeLabel: '调用定义',
                  sourceRef: { path: 'helper.js', lineStart: 1, lineEnd: 3, quote: 'export function compute(x)' },
                },
                {
                  id: 'n_scale',
                  label: '线性缩放概念',
                  kind: 'concept',
                  brief35: '标量乘法保持比例',
                  summary150: '乘以常数 2 属于最简单的线性算子。',
                  relationToTarget: 'context',
                  edgeLabel: '背后概念',
                },
              ],
            }),
          }
        }
        if (turn === 2) {
          // expandNode (same hot session + linksToExisting)
          return {
            reply: JSON.stringify({
              nodes: [
                {
                  id: 'n_axiom',
                  label: '标量运算前提',
                  kind: 'assumption',
                  brief35: '假设 x 为有限数值',
                  summary150: '输入 x 需满足数值类型契约。',
                  relationToTarget: 'prove',
                  edgeLabel: '成立前提',
                },
              ],
              linksToExisting: [
                { fromExistingId: 'n_scale', toNodeId: 'n_compute', relation: 'context', label: '数学对应' },
              ],
            }),
          }
        }
        if (turn === 3) {
          // synthesizeBoard
          return {
            reply: JSON.stringify({
              synthesisText: '将 compute 定义与数值前提代回第 2 行，这里就是把有限数值 x 线性放大两倍。',
            }),
          }
        }
        if (turn === 4) {
          // auditBoard
          return {
            reply: JSON.stringify({
              nodes: [
                {
                  id: 'n_audit_nan',
                  label: '未校验 NaN 输入',
                  kind: 'audit',
                  brief35: 'x 为 NaN 时结果传播异常',
                  summary150: 'compute 未对非数字输入做防护。',
                  relationToTarget: 'conflict',
                  edgeLabel: '隐含前提',
                },
              ],
            }),
          }
        }
        // turn 5: rebuilt session after old session died
        return {
          reply: JSON.stringify({
            nodes: [
              {
                id: 'n_rebuilt',
                label: '续接后的上游',
                kind: 'concept',
                brief35: '无缝重建会话产出',
                summary150: '旧会话失效后自动注入摘要续接成功。',
                relationToTarget: 'define',
                edgeLabel: '续接上游',
              },
            ],
          }),
        }
      },
    })

    const store = createUpstreamStore({ dataDir: dir })
    const diag = createUpstreamDiag({ dataDir: dir })
    const service = createUpstreamService({
      dataDir: dir,
      store,
      diag,
      isActive: () => true,
      orphanPatrolRegistered: () => true,
      ...host.deps,
    })

    // 1. Start board with 1 in-cwd extra file + 1 out-of-cwd text file + 1 out-of-cwd binary file
    const started = await service.startBoard({
      workspaceRoot: wsDir,
      originFilePath: mainFile,
      originFileName: 'engine.js',
      originLineStart: 2,
      originLineEnd: 2,
      selectedText: 'const out = compute(x)',
      contextBefore: 'line1',
      contextAfter: 'line3',
      extraFiles: [helperFile, extNote, extBin],
      modelSpec: 'deepseek::deepseek-chat@medium',
    })
    assert.equal(started.ok, true)
    assert.equal(started.nodes.length, 3, 'origin + 2 upstream nodes')
    assert.equal(started.edges.length, 2)
    assert.ok(host.promptCalls[0].text.includes('外部参考书第一章'), 'inlines out-of-cwd text extra file')
    assert.ok(
      host.promptCalls[0].text.includes('blob.bin') && host.promptCalls[0].text.includes('二进制文件'),
      'honestly notifies model about skipped binary extra file in prompt',
    )
    const boardId = started.board.boardId
    const firstSessionId = started.board.agentSessionId
    assert.equal(store.isHiddenSession(firstSessionId), true)

    // Verify diag captured exact fields & null-preserving usage
    const diag1 = await service.getDiagnostics({ boardId })
    assert.equal(diag1.runs.length, 1)
    assert.equal(diag1.runs[0].op, 'start')
    assert.equal(diag1.runs[0].sessionMode, 'created')
    assert.equal(diag1.runs[0].usage.uncachedInputTokens, 1200)
    assert.equal(diag1.runs[0].usage.cacheReadTokens, null, 'missing cacheReadTokens strictly stays null')
    assert.equal(diag1.runs[0].usage.outputTokens, 280)
    assert.equal(diag1.runs[0].toolCalls.length, 1)
    assert.equal(diag1.runs[0].toolCalls[0].toolName, 'read_file')
    assert.ok(diag1.runs[0].extraFiles.some((f) => f.mode === 'in-cwd'))
    assert.ok(diag1.runs[0].extraFiles.some((f) => f.mode === 'inline-read'))
    assert.ok(diag1.runs[0].extraFiles.some((f) => f.mode === 'skipped'))

    // 2. Expand node in same hot session + verify DAG edge
    const expanded = await service.expandNode({
      boardId,
      targetNodeId: 'n_compute',
      userQuestion: '它假设了什么前提？',
    })
    assert.equal(expanded.ok, true)
    assert.equal(expanded.board.agentSessionId, firstSessionId, 'reuses same hot session')
    assert.ok(expanded.nodes.some((n) => n.nodeId === 'n_axiom'))
    assert.ok(
      expanded.edges.some((e) => e.fromNodeId === 'n_scale' && e.toNodeId === 'n_compute'),
      'creates cross-link DAG edge via linksToExisting',
    )

    // 3. Synthesize back to origin — should only include expanded/understood branch (n_compute), NOT unexplored depth-1 sibling (n_scale)
    const synth = await service.synthesizeBoard({ boardId })
    assert.equal(synth.ok, true)
    assert.ok(synth.synthesisText.includes('线性放大两倍'))
    assert.ok(host.promptCalls[2].text.includes('compute 定义'), 'synthesize includes expanded branch node')
    assert.equal(
      host.promptCalls[2].text.includes('线性缩放概念'),
      false,
      'synthesize excludes unexplored/un-understood depth-1 sibling',
    )

    // 4. Audit board (after enabling audit)
    await service.updateBoard({ boardId, op: 'toggleAudit', auditEnabled: true })
    const audited = await service.auditBoard({ boardId })
    assert.equal(audited.ok, true)
    assert.ok(audited.nodes.some((n) => n.kind === 'audit'))
    assert.ok(audited.edges.some((e) => e.relation === 'conflict' && e.isAudit === true))

    // 5. Close archives hidden session; getBoard reads SQLite 0ms without touching Agent
    const closed = await service.closeBoard({ boardId })
    assert.equal(closed.ok, true)
    assert.equal(closed.archived, true)
    assert.deepEqual(host.archivedCalls, [firstSessionId])

    const promptCountBeforeGet = host.promptCalls.length
    const fetched = await service.getBoard({ boardId })
    assert.equal(fetched.ok, true)
    assert.equal(host.promptCalls.length, promptCountBeforeGet, 'getBoard does not wake Agent')

    // 6. Simulate old session gone -> expand seamlessly rebuilds readonly session with compact board seed
    host.sessions.get(firstSessionId).dead = true
    const rebuilt = await service.expandNode({ boardId, targetNodeId: 'n_axiom' })
    assert.equal(rebuilt.ok, true)
    assert.notEqual(rebuilt.board.agentSessionId, firstSessionId, 'created replacement readonly session')
    assert.equal(store.isHiddenSession(firstSessionId), false, 'stale replaced session removed from hidden index')
    assert.ok(host.purged.includes(firstSessionId), 'old replaced session immediately marked purged on rebuild')
    assert.ok(rebuilt.nodes.some((n) => n.nodeId === 'n_rebuilt'))
    const latestDiag = (await service.getDiagnostics({ boardId })).runs[0]
    assert.equal(latestDiag.sessionMode, 'rebuilt')
    assert.ok(latestDiag.promptText.includes('compute 定义'), 'seed summary injected into rebuilt session')

    // 7. 0-Token environment probe
    const probe = await service.probeDiagnostics({ cwd: wsDir })
    assert.equal(probe.ok, true)
    assert.equal(probe.componentActive, true)
    assert.equal(probe.hostCapabilities.readonlyPresetId, 'readonly-strict')
    assert.equal(probe.hostCapabilities.orphanPatrolWhitelisted, true)
    assert.equal(probe.cwdCheck.readable, true)

    // 8. Atomic resetAll with multiple boards + actively running turn + archived session + non-empty diagnostics
    // Create a second board in DB (archived) and kick off an in-flight run on a third board.
    await store.createBoard({
      boardId: 'ub-archived-extra',
      title: '已归档历史墙',
      originFilePath: mainFile,
      originFileName: 'engine.js',
      agentSessionId: 'fake-archived-old-sess',
      agentArchived: true,
      nodes: [{ nodeId: 'origin', label: '旧原点', kind: 'origin', depth: 0 }],
      edges: [],
    })
    const hostStuck = createFakeHost({
      prefix: 'fake-stuck-sess',
      onPrompt: () => ({ stayRunning: true }),
    })
    const service2 = createUpstreamService({
      dataDir: dir,
      store,
      diag,
      isActive: () => true,
      orphanPatrolRegistered: () => true,
      ...hostStuck.deps,
      disposeDisposableSession: async (sid) => {
        host.disposed.push(sid)
        return { ok: true, cleanedIds: [sid] }
      },
      markPurged: (ids) => host.purged.push(...ids),
    })

    const inFlightPromise = service2.startBoard({
      boardId: 'ub-inflight',
      workspaceRoot: wsDir,
      originFilePath: mainFile,
      selectedText: 'running forever',
    })
    // Wait until the in-flight run has registered its session and entered polling
    await new Promise((r) => setTimeout(r, 40))
    const statusRunning = service2.getStatus({ boardId: 'ub-inflight' })
    assert.equal(statusRunning.running, true, 'in-flight run reports running=true')

    const resetRes = await service2.resetAll()
    const inFlightRes = await inFlightPromise
    assert.equal(inFlightRes.ok, false, 'in-flight run aborted cleanly on resetAll')
    assert.equal(inFlightRes.code, 'cancelled')
    assert.equal(resetRes.ok, true)
    assert.equal(resetRes.clearedBoards, 2, 'cleared both stored boards')
    assert.ok(resetRes.purgedSessions >= 3, 'purged rebuilt + archived + in-flight sessions')
    assert.ok(host.purged.includes(firstSessionId), 'old session marked purged (not recycled)')
    assert.ok(host.purged.includes(rebuilt.board.agentSessionId), 'rebuilt session marked purged')
    assert.ok(host.purged.includes('fake-archived-old-sess'), 'archived board session marked purged')
    const inflightSession = Array.from(hostStuck.sessions.values())[0]
    assert.equal(inflightSession.cancelled, true, 'in-flight session received cancel')
    assert.ok(host.purged.includes(inflightSession.sessionId), 'in-flight session marked purged')
    assert.ok(resetRes.clearedDiagBytes > 0)
    // Re-check store & diag after in-flight promise settled:
    // Note: inFlightPromise may record its cancelled diag line after resetAll; check DB is 0 rows!
    const dbStatsAfter = await store.getStats()
    assert.equal(dbStatsAfter.boardCount, 0)
    assert.equal(dbStatsAfter.nodeCount, 0)
    assert.equal(dbStatsAfter.edgeCount, 0)
    assert.equal(store.getHiddenSessionIds().length, 0)
    const diagAfter = await diag.getRuns({})
    assert.equal(
      diagAfter.runs.length,
      0,
      'in-flight cancelled turn suppressed from dirtying diagnostics after resetAll',
    )
    assert.equal(diagAfter.logBytes, 0, 'diagnostics.jsonl remains 0 bytes after resetAll')

    await service2.dispose()
    await service.dispose()
    await store.close()
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
}

async function testReviewRegressionSecurityAndRaces() {
  const dir = await makeTempDir('dsh-upstream-review-')
  const wsDir = path.join(dir, 'ws')
  const outsideDir = path.join(dir, 'outside')
  await fsp.mkdir(wsDir, { recursive: true })
  await fsp.mkdir(outsideDir, { recursive: true })
  try {
    const insideFile = path.join(wsDir, 'core.js')
    const secretFile = path.join(outsideDir, 'secret.txt')
    const extraFile = path.join(outsideDir, 'allowed-extra.txt')
    await fsp.writeFile(insideFile, 'const alpha = 1\nconst beta = 2\n', 'utf8')
    await fsp.writeFile(secretFile, 'TOP_SECRET_TOKEN=xyz\n', 'utf8')
    await fsp.writeFile(extraFile, 'Extra clue line 1\nExtra clue line 2\n', 'utf8')

    // 1. Path confinement blocks ../ traversal and arbitrary outside absolute paths, while allowing extraFiles;
    //    mismatched quote is replaced with real slice without downgrading verified status.
    const guarded = await validateAndGroundTraceOutput(
      JSON.stringify({
        boardTitle: '安全边界测试',
        originSummary: '测试路径约束与引用保真。',
        nodes: [
          {
            id: 'n_traversal',
            label: '越界相对路径',
            kind: 'local',
            brief35: '试图越界读取',
            summary150: '必须被拦截。',
            relationToTarget: 'prove',
            edgeLabel: '越界',
            sourceRef: { path: '../outside/secret.txt', lineStart: 1, lineEnd: 1 },
          },
          {
            id: 'n_abs_outside',
            label: '越界绝对路径',
            kind: 'local',
            brief35: '试图绝对路径越界',
            summary150: '必须被拦截。',
            relationToTarget: 'prove',
            edgeLabel: '越界',
            sourceRef: { path: secretFile, lineStart: 1, lineEnd: 1 },
          },
          {
            id: 'n_extra_ok',
            label: '允许的线索文件',
            kind: 'local',
            brief35: '显式传入的 extraFiles',
            summary150: '应允许核验。',
            relationToTarget: 'context',
            edgeLabel: '线索',
            sourceRef: { path: extraFile, lineStart: 1, lineEnd: 2, quote: 'Extra clue line 1' },
          },
          {
            id: 'n_quote_fix',
            label: '引用不符自动纠正',
            kind: 'local',
            brief35: '真实行号但编造 quote',
            summary150: '应保留 verified 并替换为真实行片。',
            relationToTarget: 'define',
            edgeLabel: '定义',
            sourceRef: { path: 'core.js', lineStart: 1, lineEnd: 2, quote: 'completely hallucinated text' },
          },
        ],
      }),
      {
        workspaceRoot: wsDir,
        originFilePath: insideFile,
        extraFiles: [extraFile],
        auditEnabled: false,
        targetNodeId: 'origin',
        targetDepth: 0,
      },
    )
    const nTrav = guarded.nodes.find((n) => n.nodeId === 'n_traversal')
    const nAbs = guarded.nodes.find((n) => n.nodeId === 'n_abs_outside')
    const nExtra = guarded.nodes.find((n) => n.nodeId === 'n_extra_ok')
    const nQuote = guarded.nodes.find((n) => n.nodeId === 'n_quote_fix')
    assert.equal(nTrav.sourceVerified, false, 'blocks ../ traversal outside workspace')
    assert.equal(nTrav.sourceQuote, '', 'never leaks outside file content')
    assert.equal(nAbs.sourceVerified, false, 'blocks arbitrary outside absolute path')
    assert.equal(nAbs.sourceQuote, '')
    assert.ok(
      guarded.specGuard.grounding.filter((g) => g.downgradeReason === 'path-outside-scope').length === 2,
      'records path-outside-scope downgrade reason',
    )
    assert.equal(nExtra.sourceVerified, true, 'allows explicit extraFiles path')
    assert.equal(nQuote.sourceVerified, true, 'mismatched quote keeps valid coordinate verified')
    assert.ok(nQuote.sourceQuote.includes('const alpha = 1'), 'replaces mismatched quote with real line snippet')
    assert.equal(
      guarded.specGuard.grounding.find((g) => g.nodeId === 'n_quote_fix').quoteReplaced,
      true,
      'records quoteReplaced in grounding detail',
    )

    // 2. Fail-closed readonly permission preset & error-path diagnostics
    const store = createUpstreamStore({ dataDir: dir })
    const diag = createUpstreamDiag({ dataDir: dir })
    const hostNoReadonly = createFakeHost({ prefix: 'fake-noro' })
    const noReadonlyPresets = {
      catalog: () => ({ options: [{ value: 'workspace-write', label: 'Write' }] }),
      resolve: () => ({ sandbox: 'workspace-write', approval: 'on-failure' }),
      set: () => {},
    }
    const svcFailClosed = createUpstreamService({
      dataDir: dir,
      store,
      diag,
      ...hostNoReadonly.deps,
      permissionPresets: () => noReadonlyPresets,
    })
    const fcRes = await svcFailClosed.startBoard({
      workspaceRoot: wsDir,
      originFilePath: insideFile,
      selectedText: 'alpha',
    })
    assert.equal(fcRes.ok, false)
    assert.equal(fcRes.code, 'readonly-preset-failed', 'fails closed when no read-only preset exists')
    assert.equal(store.getHiddenSessionIds().length, 0, 'cleans up orphan session on fail-closed preset')
    assert.equal((await diag.getRuns({})).runs.length, 1, 'records fail-closed error in diagnostics')

    // 3. prompt() exception caught cleanly, orphan cleaned, diagnostics recorded
    const hostThrow = createFakeHost({
      prefix: 'fake-throw',
      onPrompt: () => {
        throw new Error('simulated rpc disconnect')
      },
    })
    const svcThrow = createUpstreamService({ dataDir: dir, store, diag, ...hostThrow.deps })
    const throwRes = await svcThrow.startBoard({
      workspaceRoot: wsDir,
      originFilePath: insideFile,
      selectedText: 'beta',
    })
    assert.equal(throwRes.ok, false)
    assert.equal(throwRes.code, 'prompt-failed', 'prompt() exception returns clean error object')
    assert.equal(store.getHiddenSessionIds().length, 0, 'prompt() exception disposes orphan session')
    assert.equal((await diag.getRuns({})).runs.length, 2, 'prompt() exception recorded in diagnostics')

    // 4. resetAll during in-flight synthesizeBoard must NOT write cancelled run back to diagnostics
    await store.createBoard({
      boardId: 'ub-race',
      title: '竞态测试',
      workspaceRoot: wsDir,
      originFilePath: insideFile,
      originNodeId: 'origin',
      agentSessionId: 'fake-race-init',
      nodes: [
        { nodeId: 'origin', label: '原点', kind: 'origin', depth: 0 },
        { nodeId: 'n1', label: '节点1', kind: 'concept', depth: 1, understood: true },
      ],
      edges: [{ edgeId: 'e1', fromNodeId: 'n1', toNodeId: 'origin', relation: 'context' }],
    })
    const hostSlowSynth = createFakeHost({
      prefix: 'fake-race-synth',
      onPrompt: () => ({ stayRunning: true }),
    })
    const svcRace = createUpstreamService({ dataDir: dir, store, diag, ...hostSlowSynth.deps })
    const synthPromise = svcRace.synthesizeBoard({ boardId: 'ub-race' })
    await new Promise((r) => setTimeout(r, 40))
    await svcRace.resetAll()
    const synthRes = await synthPromise
    assert.equal(synthRes.ok, false)
    assert.equal((await diag.getRuns({})).runs.length, 0, 'resetAll suppresses synthesizeBoard diag write-back')

    await svcRace.dispose()
    await svcThrow.dispose()
    await svcFailClosed.dispose()
    await store.close()
  } finally {
    await fsp.rm(dir, { recursive: true, force: true })
  }
}

async function main() {
  await testSpecGuardAndAntiHallucination()
  await testReadonlyPendingInputCircuitBreaker()
  await testTimeoutWithSyncCancelAndOrphanSessionCleanup()
  await testFullLifecycleExtraFilesDiagnosticsAndResetAll()
  await testReviewRegressionSecurityAndRaces()
  console.log('[upstream-service] ok')
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
