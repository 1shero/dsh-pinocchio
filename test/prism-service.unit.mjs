// Unit tests for Prism service: dual-channel LLM routing, pre-delete real token
// accounting, offline/error fallback, visibility-gated watchers, cooldown refresh,
// path relocation, and disabled component gate.
import { strict as assert } from 'node:assert'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { hasAction, summarizeAction } from '../lib/action-catalog.js'
import { createInternalWorkspaceManager } from '../lib/internal-workspaces.js'
import { createBriefingHostLens } from '../lib/prism-lenses/briefing.js'
import {
  computePrismProgressPercent,
  createPrismService,
  extractRealUsage,
  resolveEffectiveModelSpecString,
} from '../lib/prism-service.js'
import { normalizePrismPathKey } from '../lib/prism-store.js'
import { createSessionTrash } from '../lib/session-trash.js'

let checks = 0
function ok(label, cond) {
  checks += 1
  assert.ok(cond, label)
}
function eq(actual, expected, label) {
  checks += 1
  assert.deepEqual(actual, expected, label)
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-prism-svc-'))

try {
  // 1. Disabled component gate
  const disabledSvc = createPrismService({
    dataDir: path.join(tmpRoot, 'data-disabled'),
    getCacheDir: async () => path.join(tmpRoot, 'cache-disabled'),
    isActive: () => false,
  })
  const disabledRes = await disabledSvc.getState({ path: tmpRoot })
  eq(disabledRes.ok, false, 'disabled service returns ok=false')
  eq(disabledRes.disabled, true, 'disabled service returns disabled=true')
  await disabledSvc.dispose()

  // 2. Action catalog checks
  for (const name of ['prismState', 'prismPreflight', 'prismGenerate', 'prismConfig', 'prismGitDiff']) {
    ok(`action catalog includes ${name}`, hasAction(name))
  }
  const genSummary = summarizeAction('prismGenerate', {
    path: 'D:\\Proj',
    presetId: 'project',
    secretContent: 'should never appear',
  })
  eq('secretContent' in genSummary, false, 'summarizeAction redacts unknown payload fields')

  // 3. extractRealUsage preserves null strictly when usage is missing
  eq(
    extractRealUsage(null),
    { uncachedInputTokens: null, cacheReadTokens: null, outputTokens: null, totalTokens: null },
    'null input produces all-null usage',
  )
  eq(
    extractRealUsage({ inputTokens: 120, outputTokens: 30 }),
    { uncachedInputTokens: 120, cacheReadTokens: null, outputTokens: 30, totalTokens: 150 },
    'derives total when input/output present, preserves null cacheReadTokens',
  )

  // Prepare fixture directories
  const dataDir = path.join(tmpRoot, 'app-data')
  const cacheDir = path.join(tmpRoot, 'app-cache')
  const tier1Dir = path.join(tmpRoot, 'tier1-proj')
  const mixedDir = path.join(tmpRoot, 'mixed-proj')
  await fsp.mkdir(path.join(tier1Dir, 'src'), { recursive: true })
  await fsp.mkdir(path.join(mixedDir, 'docs'), { recursive: true })
  await fsp.writeFile(path.join(tier1Dir, 'README.md'), '# Tier 1 Only\nFast lane project.', 'utf8')
  await fsp.writeFile(path.join(tier1Dir, 'src', 'main.js'), 'export const ok = true\n', 'utf8')
  await fsp.writeFile(path.join(mixedDir, 'README.md'), '# Mixed Docs\nContains pdf.', 'utf8')
  await fsp.writeFile(path.join(mixedDir, 'docs', 'design.pdf'), '%PDF-1.4 mock', 'utf8')

  const validBriefJson = JSON.stringify({
    schemaVersion: 1,
    archetype: 'project',
    headline: '基于真实代码与文档的目录简报',
    stageLabel: '推进中',
    sections: [
      { key: 's1', title: '成果', items: [{ text: '核心代码就绪', evidencePaths: ['README.md'] }] },
      { key: 's2', title: '推进', items: [{ text: '新增模块逻辑', evidencePaths: ['src/main.js'] }] },
    ],
    timelineAnnotations: { today: '今日更新核心脚本' },
    fileGroups: [{ title: '关键文件', files: [{ path: 'README.md', role: '项目入口说明' }] }],
  })

  // 4. Channel 1 fast lane (Tier 1 only -> llm.stream, 0 sessions created, missing usage -> null)
  let streamCalls = 0
  let sessionCreates = 0
  const callOrder = []
  let shouldFailStream = false
  let nowTick = 1_700_000_000_000

  const fakeInternalWs = {
    async ensureWorkspace(kind) {
      return { dir: path.join(dataDir, 'internal-workspace', kind), workspaceId: 'ws-prism-internal' }
    },
    async attachSessionTo() {
      return { ok: true, attached: true }
    },
    async disposeDisposableSession(sid, opts) {
      callOrder.push(`deleteSession:${sid}`)
      for (const d of opts.runDirs || []) {
        await fsp.rm(d, { recursive: true, force: true }).catch(() => {})
      }
      return { ok: true, sessionId: sid, physicalDeleted: true }
    },
  }

  const fakeController = {
    async modelCatalog() {
      return {
        default: { provider: 'deepseek', model: 'deepseek-chat' },
        groups: [{ id: 'deepseek', models: [{ id: 'deepseek-chat', name: 'DeepSeek Flash' }] }],
      }
    },
    async create() {
      sessionCreates += 1
      const sid = `prism-sess-${sessionCreates}`
      callOrder.push(`create:${sid}`)
      return { sessionId: sid }
    },
    async selectModel() {},
    async prompt({ sessionId }) {
      callOrder.push(`prompt:${sessionId}`)
    },
    async state() {
      return { running: false, status: 'idle' }
    },
    async projections({ sessionId }) {
      callOrder.push(`readUsage:${sessionId}`)
      return {
        values: {
          tokenUsage: {
            uncachedInputTokens: 900,
            cacheReadTokens: 150,
            outputTokens: 210,
          },
        },
      }
    },
    async events(req) {
      ok(
        'controller.events receives DSH address { kind: "session", sessionId }',
        Boolean(
          req &&
          req.address &&
          req.address.kind === 'session' &&
          typeof req.address.sessionId === 'string' &&
          req.address.sessionId,
        ),
      )
      return {
        records: [
          {
            event: {
              type: 'assistant/message',
              data: {
                message: {
                  content: [
                    {
                      type: 'text',
                      text: JSON.stringify({
                        schemaVersion: 1,
                        archetype: 'project',
                        headline: '含 PDF 的混合目录简报',
                        stageLabel: '已读 PDF',
                        sections: [
                          {
                            key: 's1',
                            title: '成果',
                            items: [{ text: 'PDF 已读取', evidencePaths: ['docs/design.pdf'] }],
                          },
                        ],
                        fileGroups: [{ title: '文档', files: [{ path: 'docs/design.pdf', role: '设计 PDF' }] }],
                      }),
                    },
                  ],
                },
              },
            },
          },
        ],
      }
    },
  }

  const fakePersistence = {
    async flush() {
      callOrder.push('flush')
    },
  }

  const diagServiceLogs = []
  const svc = createPrismService({
    dataDir,
    getCacheDir: async () => cacheDir,
    isActive: () => true,
    now: () => nowTick,
    onLog: (ev) => diagServiceLogs.push(ev),
    internalWorkspaces: fakeInternalWs,
    modelController: () => ({ catalog: () => fakeController.modelCatalog() }),
    sessionController: () => fakeController,
    sessionPersistence: () => fakePersistence,
    agentPollMs: 5,
    llm: () => ({
      async stream() {
        streamCalls += 1
        if (shouldFailStream) throw new Error('network down')
        return (async function* () {
          yield { type: 'text-delta', delta: validBriefJson }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    }),
  })

  const gen1 = await svc.generate({ path: tier1Dir, includeGit: false })
  eq(gen1.ok, true, 'Tier 1 generate succeeds')
  eq(gen1.channel, 'llm.stream', 'Tier 1 routes through llm.stream')
  eq(streamCalls, 1, 'called llm.stream once')
  eq(sessionCreates, 0, 'Tier 1 creates zero disposable agent sessions')
  eq(gen1.usage.totalTokens, null, 'stream without usage logs strictly null totalTokens')

  // 5. Fallback preserves previous cached briefing when llm.stream throws
  shouldFailStream = true
  const genFail = await svc.generate({ path: tier1Dir, includeGit: false, force: true })
  eq(genFail.ok, false, 'failed generate returns ok=false')
  ok(
    'failed generate returns fallbackBriefing',
    Boolean(genFail.fallbackBriefing && genFail.fallbackBriefing.payload.headline.includes('目录简报')),
  )

  const stateAfterFail = await svc.getState({ path: tier1Dir })
  eq(stateAfterFail.ok, true, 'getState succeeds')
  ok(
    'cachedBriefing intact after failed refresh',
    Boolean(stateAfterFail.cachedBriefing && stateAfterFail.cachedBriefing.payload),
  )

  // 6. Channel 2 readonly agent session for Tier 2/3 + strict flush -> readUsage -> deleteSession order (Review Focus #2)
  shouldFailStream = false
  const gen2 = await svc.generate({ path: mixedDir, includeGit: false })
  eq(gen2.ok, true, 'mixed Tier 2 generate succeeds')
  eq(gen2.channel, 'agent-readonly', 'mixed Tier 2 routes through agent-readonly')
  eq(sessionCreates, 1, 'created exactly one disposable session')
  eq(gen2.usage.uncachedInputTokens, 900, 'read real uncachedInputTokens')
  eq(gen2.usage.cacheReadTokens, 150, 'read real cacheReadTokens')
  eq(gen2.usage.outputTokens, 210, 'read real outputTokens')
  eq(gen2.usage.totalTokens, 1260, 'computed real totalTokens')

  const flushIdx = callOrder.indexOf('flush')
  const readIdx = callOrder.indexOf('readUsage:prism-sess-1')
  const delIdx = callOrder.indexOf('deleteSession:prism-sess-1')
  ok('strict order: flush -> readUsage -> deleteSession', flushIdx >= 0 && readIdx > flushIdx && delIdx > readIdx)

  // Verify run directory cleaned up
  const prismRunsDir = path.join(dataDir, 'internal-workspace', 'prism', 'runs')
  const leftoverRuns = fs.existsSync(prismRunsDir) ? fs.readdirSync(prismRunsDir) : []
  eq(leftoverRuns.length, 0, 'disposable runDir cleaned up after session')

  // 7. Visibility-gated fs.watch + cooldown + rename relocation (Review Focus #5)
  await svc.updateConfig({
    op: 'saveFolder',
    path: tier1Dir,
    config: { autoRefresh: false, cooldownSec: 60 },
  })
  await svc.syncVisibleWatchers([tier1Dir])
  eq(svc.watcherCount(), 1, 'watches visible configured folder')
  // Modify a file inside tier1Dir and trigger watcher path check
  await fsp.writeFile(path.join(tier1Dir, 'README.md'), '# Tier 1 Only\nChanged locally.', 'utf8')
  const stChanged = await svc.getState({ path: tier1Dir })
  eq(stChanged.hasChanges, true, 'detects fingerprint change as hasChanges:true without auto LLM call')
  eq(streamCalls, 2, 'manual mode did not auto-call llm.stream')

  // Relocate tier1Dir -> tier1Moved
  const tier1Moved = path.join(tmpRoot, 'tier1-proj-moved')
  await svc.prepareFileMutation([tier1Dir])
  eq(svc.watcherCount(), 0, 'prepareFileMutation closes watcher handle before rename')
  await fsp.rename(tier1Dir, tier1Moved)
  await svc.onFilesMutated({ moved: [{ from: tier1Dir, to: tier1Moved }], deleted: [] })
  eq(svc.watcherCount(), 1, 're-arms watcher on moved visible folder')
  await svc.syncVisibleWatchers([])
  eq(svc.watcherCount(), 0, 'removing from visiblePaths immediately closes watcher')
  const stMoved = await svc.getState({ path: tier1Moved })
  ok(
    'relocated path retains configuredPathKeys & cachedBriefing',
    stMoved.configuredPathKeys.includes(normalizePrismPathKey(tier1Moved)) && Boolean(stMoved.cachedBriefing),
  )

  // 8. Polling race, transient state() failure, pendingInput abort, tool-call fallback, stream fallback, diagnostics ops
  const diagBefore = await svc.updateConfig({ op: 'diagnostics' })
  eq(diagBefore.ok, true, 'diagnostics op returns ok=true')
  ok(
    'diagnostics includes recent runs and env capabilities',
    diagBefore.runs.length >= 3 && diagBefore.env.capabilities.sessionController,
  )
  const probeRes = await svc.updateConfig({ op: 'probeDiagnostics', path: mixedDir })
  eq(probeRes.ok, true, 'probeDiagnostics succeeds')
  eq(probeRes.env.store.ok, true, 'probeDiagnostics SQLite store check succeeds via ensureReady')
  eq(
    probeRes.env.defaultModelSpec.model,
    'deepseek-chat',
    'probeDiagnostics resolves model via controller.modelCatalog',
  )
  ok(
    'probeDiagnostics validates sessionController, modelSpec, sqliteStore, and target scan',
    probeRes.checks.some((c) => c.id === 'session-controller' && c.status === 'ok') &&
      probeRes.checks.some((c) => c.id === 'sqlite-store' && c.status === 'ok') &&
      probeRes.checks.some((c) => c.id === 'model-spec' && c.status === 'ok') &&
      probeRes.checks.some((c) => c.id === 'target-scan' && c.status === 'ok'),
  )
  ok(
    'onLog emitted prism-generate-done and prism-generate-error events',
    diagServiceLogs.some((e) => e && e.event === 'prism-generate-done'),
  )

  let pollTick = 0
  let cancelCalled = 0
  let scenario = 'race-and-fallback'
  let sawStagedFileInPrompt = false
  let selectedPresetName = ''

  const raceController = {
    async modelCatalog() {
      return {
        default: { provider: 'deepseek', model: 'deepseek-chat' },
        groups: [{ id: 'deepseek', models: [{ id: 'deepseek-chat', name: 'DeepSeek Flash' }] }],
      }
    },
    async create() {
      sessionCreates += 1
      pollTick = 0
      return { sessionId: `race-sess-${sessionCreates}` }
    },
    async selectModel() {},
    async resolveAgent() {
      return null
    },
    async prompt({ content }) {
      const promptText = String((content && content[0] && content[0].text) || '')
      const m = /readPath:\s*([^\n(]+)/.exec(promptText)
      if (m) {
        const readPath = m[1].trim()
        if (fs.existsSync(readPath) && readPath.includes(`${path.sep}in${path.sep}`)) {
          sawStagedFileInPrompt = true
        }
      }
    },
    async state() {
      pollTick += 1
      if (scenario === 'pending-approval') {
        return { running: false, pendingInput: [{ kind: 'approval', toolName: 'read' }] }
      }
      if (pollTick === 1) throw new Error('transient state rpc hiccup')
      if (pollTick <= 3) return { running: false, pendingInput: [] } // async start race!
      if (pollTick <= 5) return { running: true, busy: true, pendingInput: [] }
      return { running: false, busy: false, pendingInput: [] }
    },
    // Intentionally return synchronous undefined (non-Promise) to guard against
    // real Host `controller.cancel(...).catch is not a function` regression.
    cancel() {
      cancelCalled += 1
      return undefined
    },
    async projections() {
      return { values: { tokenUsage: { inputTokens: 320, outputTokens: 80 } } }
    },
    async events(req) {
      ok('raceController.events receives DSH address', Boolean(req && req.address && req.address.kind === 'session'))
      if (scenario === 'turn-error') {
        return {
          records: [
            {
              event: {
                type: 'assistant/message',
                data: { message: { content: [{ type: 'toolCall', name: 'read' }] } },
              },
            },
            {
              event: {
                type: 'turn/error',
                data: { error: { code: 'provider-rate-limit', message: '429 rate limit' } },
              },
            },
          ],
        }
      }
      return {
        records: [
          {
            event: {
              type: 'assistant/message',
              data: {
                message: {
                  content: [
                    {
                      type: 'text',
                      text: JSON.stringify({
                        schemaVersion: 1,
                        archetype: 'project',
                        headline: '延迟启动且前一条正文有效',
                        stageLabel: '正常',
                        sections: [
                          {
                            key: 's1',
                            title: '成果',
                            items: [{ text: '通过轮询', evidencePaths: ['docs/design.pdf'] }],
                          },
                        ],
                        fileGroups: [{ title: '文档', files: [{ path: 'docs/design.pdf', role: 'PDF' }] }],
                      }),
                    },
                  ],
                },
              },
            },
          },
          { event: { type: 'tool/call', data: { name: 'read' } } },
          {
            event: {
              type: 'tool/result',
              data: { message: { isError: false, content: [{ type: 'text', text: 'ok' }] } },
            },
          },
          {
            event: {
              type: 'assistant/message',
              data: {
                message: {
                  content: [
                    { type: 'toolCall', name: 'read' },
                    { type: 'text', text: '已完成以上只读文档分析，供参考。' },
                  ],
                },
              },
            },
          },
        ],
      }
    },
  }

  const svc2 = createPrismService({
    dataDir,
    getCacheDir: async () => cacheDir,
    isActive: () => true,
    now: () => nowTick,
    agentPollMs: 5,
    agentIdleStartMaxTicks: 12,
    internalWorkspaces: fakeInternalWs,
    modelController: () => ({ catalog: () => raceController.modelCatalog() }),
    sessionController: () => raceController,
    sessionPersistence: () => fakePersistence,
    permissionPresets: {
      catalog: () => ({ options: [{ value: 'ro-never', name: 'Readonly Never' }] }),
      resolve: () => ({ sandbox: 'read-only', approval: 'never' }),
      set: (_live, val) => {
        selectedPresetName = val
      },
    },
    sessions: {
      get: (sid) => ({ id: sid }),
    },
    llm: () => ({
      async stream() {
        return (async function* () {
          yield {
            type: 'finish',
            message: {
              usage: { inputTokens: 44, outputTokens: 16 },
              content: [{ type: 'output_text', text: validBriefJson }],
            },
          }
        })()
      },
    }),
  })

  const genRace = await svc2.generate({ path: mixedDir, includeGit: false, force: true })
  eq(genRace.ok, true, 'survives transient state error + async start delay + tool-call final msg')
  eq(sawStagedFileInPrompt, true, 'stages Tier 2 file into internal-workspace/prism/runs/*/in/')
  eq(selectedPresetName, 'ro-never', 'applies sandbox=read-only permission preset when available')

  scenario = 'pending-approval'
  const genPending = await svc2.generate({ path: mixedDir, includeGit: false, force: true })
  eq(genPending.ok, false, 'aborts cleanly on pendingInput')
  eq(genPending.errorCode, 'pending-approval', 'reports pending-approval errorCode')
  eq(cancelCalled, 1, 'cancels session when pendingInput triggered')

  scenario = 'turn-error'
  const genTurnErr = await svc2.generate({ path: mixedDir, includeGit: false, force: true })
  eq(genTurnErr.ok, false, 'surfaces session error event')
  eq(genTurnErr.errorCode, 'provider-rate-limit', 'extracts turn/error code into diagnostics')

  const genStreamFallback = await svc2.generate({ path: tier1Moved, includeGit: false, force: true })
  eq(genStreamFallback.ok, true, 'llm.stream extracts finish message content & nested usage')
  eq(genStreamFallback.usage.totalTokens, 60, 'extracts nested usage from finish chunk')

  const diagSvc2 = await svc2.updateConfig({ op: 'diagnostics' })
  eq(diagSvc2.runs[0].streamTrace.fallbackUsed, true, 'streamTrace records fallbackUsed')
  eq(diagSvc2.runs[1].sessionTrace.lastErrorEvent.code, 'provider-rate-limit', 'sessionTrace records lastErrorEvent')
  eq(diagSvc2.runs[2].sessionTrace.pendingInput.kind, 'approval', 'sessionTrace records pendingInput')
  eq(diagSvc2.runs[3].sessionTrace.toolCalls.length, 2, 'sessionTrace records toolCalls')

  const clearedRes = await svc2.updateConfig({ op: 'clearDiagnostics' })
  eq(clearedRes.ok, true, 'clearDiagnostics clears run traces')
  const diagCleared = await svc2.updateConfig({ op: 'diagnostics' })
  eq(diagCleared.runs.length, 0, 'diagnostics runs empty after clearDiagnostics')

  // 9. Decoupled two-layer caching: switching presets reuses fileGroups + timelineAnnotations, and restoring prior preset is 0 tokens
  const cacheDirTest = path.join(tmpRoot, 'cache-layer-proj')
  await fsp.mkdir(cacheDirTest, { recursive: true })
  await fsp.writeFile(path.join(cacheDirTest, 'README.md'), '# Two-Layer Cache\nProject readme.', 'utf8')
  await fsp.writeFile(path.join(cacheDirTest, 'index.js'), 'export const v = 1\n', 'utf8')
  let layerStreamCalls = 0
  let semanticOnlyMode = false

  const svcLayer = createPrismService({
    dataDir,
    getCacheDir: async () => cacheDir,
    isActive: () => true,
    now: () => nowTick,
    modelController: () => ({ catalog: () => raceController.modelCatalog() }),
    sessionController: () => raceController,
    llm: () => ({
      async stream(req) {
        layerStreamCalls += 1
        const sysText = String((req && req.messages && req.messages[0] && req.messages[0].content[0].text) || '')
        const isSemOnly = sysText.includes('无需重复生成 timelineAnnotations 和 fileGroups')
        const payload = isSemOnly
          ? {
              schemaVersion: 1,
              archetype: 'collection',
              headline: '仅重算后的资料文献库概览',
              stageLabel: '文献库',
              sections: [
                {
                  key: 's1',
                  title: '📚 核心主题脉络',
                  items: [{ text: '已按文献视角梳理', evidencePaths: ['README.md'] }],
                },
              ],
            }
          : {
              schemaVersion: 1,
              archetype: 'project',
              headline: '初次生成的项目推进概览',
              stageLabel: '推进中',
              sections: [
                {
                  key: 's1',
                  title: '✅ 已达成 / 现有成果',
                  items: [{ text: '核心脚本已创建', evidencePaths: ['index.js'] }],
                },
              ],
              timelineAnnotations: { today: '初次缓存的时间线注释' },
              fileGroups: [{ title: '初次缓存的核心导览', files: [{ path: 'README.md', role: '项目入口文档' }] }],
            }
        semanticOnlyMode = isSemOnly
        return (async function* () {
          yield { type: 'text-delta', delta: JSON.stringify(payload) }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    }),
  })

  const layerGen1 = await svcLayer.generate({ path: cacheDirTest, presetId: 'project', includeGit: false })
  eq(layerGen1.ok, true, 'layer run 1 succeeds')
  eq(layerGen1.baseCacheHit, false, 'layer run 1 is full generation (baseCacheHit=false)')
  eq(layerGen1.briefing.model, 'deepseek-chat', 'resolves real model via modelCatalog')

  const layerGen2 = await svcLayer.generate({ path: cacheDirTest, presetId: 'collection', includeGit: false })
  eq(layerGen2.ok, true, 'layer run 2 succeeds on preset switch')
  eq(layerGen2.baseCacheHit, true, 'layer run 2 reuses cached base (baseCacheHit=true)')
  eq(semanticOnlyMode, true, 'layer run 2 sends semantic-only prompt')
  eq(layerGen2.briefing.payload.headline, '仅重算后的资料文献库概览', 'updates semantic headline for new preset')

  // Same unchanged directory + same preset -> full cache hit (0 LLM calls)
  const callsBeforeFullCache = layerStreamCalls
  const fullCacheHitRes = await svcLayer.generate({ path: cacheDirTest, presetId: 'collection', includeGit: false })
  eq(fullCacheHitRes.ok, true, 'unchanged dir generate returns ok:true from full cache')
  eq(fullCacheHitRes.cacheHit, true, 'unchanged dir generate reports cacheHit:true')
  eq(fullCacheHitRes.channel, 'cache', 'unchanged dir generate uses cache channel')
  eq(layerStreamCalls, callsBeforeFullCache, 'unchanged dir generate makes 0 LLM calls')

  // Explicit force:true bypasses full cache and calls LLM
  const forcedRes = await svcLayer.generate({
    path: cacheDirTest,
    presetId: 'collection',
    includeGit: false,
    force: true,
    forceFull: true,
  })
  eq(forcedRes.ok, true, 'forced generate succeeds')
  eq(forcedRes.cacheHit, false, 'forced generate sets cacheHit:false')
  eq(layerStreamCalls, callsBeforeFullCache + 1, 'forced generate invokes LLM stream')
  eq(
    layerGen2.briefing.payload.timelineAnnotations.today,
    '初次缓存的时间线注释',
    'preserves cached timelineAnnotations verbatim',
  )
  eq(layerGen2.briefing.payload.fileGroups[0].title, '初次缓存的核心导览', 'preserves cached fileGroups verbatim')

  // Switch preset back to project and verify getState restores 0-token cached semantic + base
  await svcLayer.updateConfig({
    op: 'saveFolder',
    path: cacheDirTest,
    config: { presetId: 'project', includeGit: false },
  })
  const callsBeforeState = layerStreamCalls
  const stRestored = await svcLayer.getState({ path: cacheDirTest })
  eq(layerStreamCalls, callsBeforeState, 'restoring prior preset in getState uses 0 LLM calls')
  eq(stRestored.baseCached, true, 'getState reports baseCached=true')
  eq(stRestored.presetCached, true, 'getState reports presetCached=true')
  eq(stRestored.presetMismatch, false, 'getState reports presetMismatch=false when prior preset cached')
  eq(stRestored.cachedBriefing.payload.headline, '初次生成的项目推进概览', 'restores project semantic headline')
  eq(stRestored.cachedBriefing.payload.fileGroups[0].title, '初次缓存的核心导览', 'keeps cached fileGroups on restore')

  // Switch to a brand new un-generated preset -> presetMismatch=true while keeping base
  await svcLayer.updateConfig({
    op: 'saveFolder',
    path: cacheDirTest,
    config: { presetId: 'general', includeGit: false },
  })
  const stMismatch = await svcLayer.getState({ path: cacheDirTest })
  eq(stMismatch.baseCached, true, 'preset switch retains baseCached=true')
  eq(stMismatch.presetCached, false, 'un-generated preset gives presetCached=false')
  eq(stMismatch.presetMismatch, true, 'un-generated preset gives presetMismatch=true')

  // Mutate a file -> fingerprint changes -> baseCacheHit=false
  await fsp.writeFile(path.join(cacheDirTest, 'index.js'), 'export const v = 2 // modified\n', 'utf8')
  const layerGen3 = await svcLayer.generate({ path: cacheDirTest, presetId: 'general', includeGit: false })
  eq(layerGen3.ok, true, 'regenerates after real folder change')
  eq(layerGen3.baseCacheHit, false, 'invalidates base cache when directory fingerprint changes')

  // 7. Mid-flight live progress tracking via updateConfig({ op: 'generateStatus', path })
  let resolveSlowStream
  const slowStreamPromise = new Promise((resolve) => {
    resolveSlowStream = resolve
  })
  const svcProgress = createPrismService({
    dataDir: path.join(tmpRoot, 'data-progress'),
    getCacheDir: async () => path.join(tmpRoot, 'cache-progress'),
    isActive: () => true,
    modelController: () => ({ catalog: () => fakeController.modelCatalog() }),
    sessionController: () => fakeController,
    llm: () => ({
      async stream() {
        return (async function* () {
          yield { type: 'text-delta', delta: '{"schemaVersion":1,"archetype":"project",' }
          await slowStreamPromise
          yield {
            type: 'text-delta',
            delta:
              '"headline":"进度追踪测试","stageLabel":"进行中","sections":[{"id":"done","title":"✅ 已达成","focusNote":"成果","items":[{"text":"验证实时进度","evidencePaths":["index.js"]}]}],"timelineAnnotations":{},"fileGroups":[{"title":"核心文件","files":[{"path":"index.js","role":"入口"}]}]}',
          }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    }),
  })

  const genInFlight = svcProgress.generate({
    path: cacheDirTest,
    presetId: 'project',
    includeGit: false,
    modelSpec: 'deepseek::deepseek-chat',
  })
  let midStatus = null
  for (let i = 0; i < 40; i += 1) {
    midStatus = await svcProgress.updateConfig({ op: 'generateStatus', path: cacheDirTest })
    if (
      midStatus &&
      midStatus.active &&
      midStatus.progress &&
      midStatus.progress.files.length > 0 &&
      midStatus.progress.percent >= 45
    ) {
      break
    }
    await new Promise((r) => setTimeout(r, 15))
  }
  eq(Boolean(midStatus && midStatus.ok && midStatus.active), true, 'generateStatus reports active:true mid-flight')
  ok(
    'generateStatus exposes analyzed files, totalFiles, completedFiles, activeAction, and positive percent mid-flight',
    Boolean(
      midStatus &&
      midStatus.progress &&
      midStatus.progress.files.length > 0 &&
      midStatus.progress.totalFiles > 0 &&
      midStatus.progress.completedFiles > 0 &&
      midStatus.progress.activeAction &&
      midStatus.progress.percent > 0,
    ),
  )

  // File-count-coupled progress percentage helper checks
  const pctLow = computePrismProgressPercent({ stage: 'read', totalFiles: 10, completedFiles: 2 })
  const pctHigh = computePrismProgressPercent({ stage: 'read', totalFiles: 10, completedFiles: 8 })
  ok('computePrismProgressPercent increases monotonically with completedFiles', pctHigh > pctLow && pctLow > 10)
  const pctModelLow = computePrismProgressPercent({
    stage: 'model',
    channel: 'agent-readonly',
    totalFiles: 10,
    tier1Done: 3,
    readonlyReadDone: 0,
    pollCount: 2,
  })
  const pctModelHigh = computePrismProgressPercent({
    stage: 'model',
    channel: 'agent-readonly',
    totalFiles: 10,
    tier1Done: 3,
    readonlyReadDone: 4,
    pollCount: 2,
  })
  ok('computePrismProgressPercent advances during model phase as readonly files are read', pctModelHigh > pctModelLow)

  // Agent readonly toolCall path mapping marks active document & readonlyReadDone
  let agentPollTick = 0
  let midAgentStatus = null
  const svcAgentProg = createPrismService({
    dataDir: path.join(tmpRoot, 'data-agent-prog'),
    getCacheDir: async () => path.join(tmpRoot, 'cache-agent-prog'),
    isActive: () => true,
    agentPollMs: 12,
    internalWorkspaces: fakeInternalWs,
    sessionPersistence: () => fakePersistence,
    modelController: () => ({
      async catalog() {
        return { default: { provider: 'deepseek', model: 'deepseek-chat' }, groups: [] }
      },
    }),
    sessionController: () => ({
      async create() {
        return { sessionId: 'sess-agent-prog' }
      },
      async selectModel() {},
      async prompt() {},
      async state() {
        agentPollTick += 1
        return { running: agentPollTick < 4, pendingInput: [] }
      },
      async events() {
        if (agentPollTick < 3) {
          return {
            records: [
              {
                event: {
                  type: 'assistant/message',
                  data: {
                    message: {
                      content: [{ type: 'toolCall', name: 'read', arguments: { path: '01_design.pdf' } }],
                    },
                  },
                },
              },
            ],
          }
        }
        return {
          records: [
            {
              event: {
                type: 'assistant/message',
                data: {
                  message: {
                    content: [
                      {
                        type: 'text',
                        text: JSON.stringify({
                          schemaVersion: 1,
                          archetype: 'project',
                          headline: '只读文档跟踪测试',
                          stageLabel: '完成',
                          sections: [
                            {
                              key: 's1',
                              title: '成果',
                              items: [{ text: '已分析 PDF', evidencePaths: ['docs/design.pdf'] }],
                            },
                          ],
                          timelineAnnotations: {},
                          fileGroups: [{ title: '文档', files: [{ path: 'docs/design.pdf', role: '设计稿' }] }],
                        }),
                      },
                    ],
                  },
                },
              },
            },
          ],
        }
      },
    }),
  })
  const agentProgRun = svcAgentProg.generate({
    path: mixedDir,
    includeGit: false,
    force: true,
    modelSpec: 'deepseek::deepseek-chat',
  })
  for (let i = 0; i < 40; i += 1) {
    const st = await svcAgentProg.updateConfig({ op: 'generateStatus', path: mixedDir })
    if (
      st &&
      st.active &&
      st.progress &&
      st.progress.activeFile &&
      st.progress.activeFile.relPath === 'docs/design.pdf'
    ) {
      midAgentStatus = st
      break
    }
    await new Promise((r) => setTimeout(r, 8))
  }
  ok(
    'agent-readonly polling maps staged tool path back to activeFile docs/design.pdf',
    Boolean(midAgentStatus && midAgentStatus.progress.activeAction.includes('docs/design.pdf')),
  )
  await agentProgRun
  await svcAgentProg.dispose()
  resolveSlowStream()
  const genProgressRes = await genInFlight
  eq(genProgressRes.ok, true, 'deferred generate finishes cleanly')
  const afterStatus = await svcProgress.updateConfig({ op: 'generateStatus', path: cacheDirTest })
  eq(afterStatus.active, false, 'generateStatus reports active:false after settle')

  // 10. Global model@effort fallback, inline customColumns semantic reuse, history ops & 3-commit prompt slicing
  let recordedRequests = []
  const advDataDir = path.join(tmpRoot, 'adv-data')
  const advCacheDir = path.join(tmpRoot, 'adv-cache')
  const advProjDir = path.join(tmpRoot, 'adv-proj')
  await fsp.mkdir(advProjDir, { recursive: true })
  await fsp.writeFile(path.join(advProjDir, 'README.md'), '# Advanced Prism\n', 'utf8')
  await fsp.writeFile(path.join(advProjDir, 'app.js'), 'export const a = 1\n', 'utf8')

  const tenCommitsStdout = Array.from({ length: 10 }, (_, idx) => {
    const hash = `100000000000000000000000000000000000000${idx}`.slice(-40)
    return `${hash}\x1f2026-11-2${Math.max(1, 9 - idx)}T09:00:00Z\x1fDev\x1fgit-msg-${idx + 1}\n 1 file changed, 2 insertions(+)\n`
  }).join('')

  const svcAdv = createPrismService({
    dataDir: advDataDir,
    getCacheDir: async () => advCacheDir,
    isActive: () => true,
    execGit: async (args) => {
      if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return { stdout: 'feat/test\n' }
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') return { stdout: '1000000000000000000000000000000000000000\n' }
      if (args[0] === 'log') return { stdout: tenCommitsStdout }
      return { stdout: '' }
    },
    modelController: () => ({
      async catalog() {
        return {
          default: { provider: 'deepseek', model: 'deepseek-chat' },
          groups: [
            {
              id: 'deepseek',
              models: [
                {
                  id: 'deepseek-chat',
                  reasoning: { efforts: ['low', 'medium', 'high'], defaultEffort: 'low' },
                },
              ],
            },
          ],
        }
      },
    }),
    llm: () => ({
      async stream(req) {
        recordedRequests.push(req)
        const payload = {
          schemaVersion: 1,
          archetype: 'custom',
          headline: `简报-${recordedRequests.length}`,
          stageLabel: '推进中',
          sections: [
            { key: 's1', title: '架构概览', items: [{ text: '核心结构清晰', evidencePaths: ['app.js'] }] },
            { key: 's2', title: '近期计划', items: [{ text: '继续完善文档', evidencePaths: ['README.md'] }] },
          ],
          timelineAnnotations: { today: '今天修改了入口' },
          fileGroups: [{ title: '核心文件', files: [{ path: 'README.md', role: '说明' }] }],
        }
        return (async function* () {
          yield { type: 'text-delta', delta: JSON.stringify(payload) }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    }),
  })

  await svcAdv.updateConfig({
    op: 'saveGlobalSettings',
    settings: { modelSpec: 'deepseek::deepseek-chat@high' },
  })
  const advState1 = await svcAdv.getState({ path: advProjDir, recordHistory: true })
  eq(advState1.globalSettings.modelSpec, 'deepseek::deepseek-chat@high', 'getState returns globalSettings')
  eq(advState1.git.commits.length, 10, 'getState returns up to 10+ Git commits for timeline')
  ok('recordHistory records directory in history', advState1.history.length === 1)

  const preRes = await svcAdv.preflight({ path: advProjDir })
  ok('preflight returns presets catalog', Array.isArray(preRes.presets) && preRes.presets.length >= 3)

  const inlineCols = [
    { title: '模块分工', focusNote: '按职责梳理' },
    { title: '迭代建议', focusNote: '指出下一步' },
  ]
  const genAdv1 = await svcAdv.generate({
    path: advProjDir,
    presetId: 'custom-inline',
    customColumns: inlineCols,
    includeGit: true,
  })
  eq(genAdv1.ok, true, 'generate succeeds with global model@effort and inline customColumns')
  eq(recordedRequests[0].reasoningEffort, 'high', 'global @high reasoningEffort passed to llm.stream')
  const userPromptText = String(recordedRequests[0].messages[1].content[0].text || '')
  ok(
    'prompt includes latest 3 Git commits',
    userPromptText.includes('git-msg-1') && userPromptText.includes('git-msg-3'),
  )
  ok('prompt excludes 4th+ Git commit', !userPromptText.includes('git-msg-4'))

  // Same inline customColumns hits 0-token cache
  const callsBeforeInlineHit = recordedRequests.length
  const genAdvHit = await svcAdv.generate({
    path: advProjDir,
    presetId: 'custom-inline',
    customColumns: inlineCols,
    includeGit: true,
  })
  eq(genAdvHit.cacheHit, true, 'identical inline customColumns hits 0-token semantic cache')
  eq(recordedRequests.length, callsBeforeInlineHit, 'no extra LLM call on unchanged inline customColumns')

  // Editing inline customColumns reuses baseCache (semantic-only)
  const genAdvEdited = await svcAdv.generate({
    path: advProjDir,
    presetId: 'custom-inline',
    customColumns: [
      { title: '模块分工V2', focusNote: '更细致职责' },
      { title: '迭代建议', focusNote: '指出下一步' },
    ],
    includeGit: true,
  })
  eq(genAdvEdited.ok, true, 'edited inline customColumns succeeds')
  eq(genAdvEdited.baseCacheHit, true, 'edited inline customColumns reuses cached base layer')

  // openHistory validates directory & auto-prunes deleted folder
  const missingHistDir = path.join(tmpRoot, 'vanished-proj')
  await fsp.mkdir(missingHistDir, { recursive: true })
  await svcAdv.getState({ path: missingHistDir, recordHistory: true })
  await fsp.rm(missingHistDir, { recursive: true, force: true })
  const missingOpenRes = await svcAdv.updateConfig({ op: 'openHistory', path: missingHistDir })
  eq(missingOpenRes.ok, false, 'openHistory rejects deleted folder')
  eq(missingOpenRes.missing, true, 'openHistory returns missing:true')
  ok(
    'openHistory auto-prunes deleted folder from history',
    !missingOpenRes.history.some((h) => h.rawPath === missingHistDir),
  )

  // autoEnterPathKeys sync across getState / saveFolder / saveGlobalSettings
  eq(advState1.autoEnterPathKeys, [], 'autoEnterPathKeys starts empty when global & folder autoEnterPrism are false')
  const folderAutoOnRes = await svcAdv.updateConfig({
    op: 'saveFolder',
    path: advProjDir,
    config: { presetId: 'custom-inline', autoEnterPrism: true, refreshOnOpen: true },
  })
  eq(folderAutoOnRes.ok, true, 'saveFolder persists autoEnterPrism/refreshOnOpen')
  ok(
    'saveFolder returns updated autoEnterPathKeys containing bound directory',
    Array.isArray(folderAutoOnRes.autoEnterPathKeys) && folderAutoOnRes.autoEnterPathKeys.length === 1,
  )
  const globalSettingsRes = await svcAdv.updateConfig({
    op: 'saveGlobalSettings',
    settings: {
      modelSpec: 'deepseek::deepseek-chat@high',
      refreshOnOpen: true,
      autoEnterPrism: true,
    },
  })
  eq(globalSettingsRes.globalSettings.refreshOnOpen, true, 'saveGlobalSettings persists refreshOnOpen')
  eq(globalSettingsRes.globalSettings.autoEnterPrism, true, 'saveGlobalSettings persists autoEnterPrism')
  ok(
    'saveGlobalSettings returns autoEnterDisabledPathKeys array',
    Array.isArray(globalSettingsRes.autoEnterDisabledPathKeys),
  )
  const folderOptOutRes = await svcAdv.updateConfig({
    op: 'saveFolder',
    path: advProjDir,
    config: { presetId: 'custom-inline', autoEnterPrism: false, refreshOnOpen: false },
  })
  ok(
    'folder explicit autoEnterPrism:false excludes directory from autoEnterPathKeys even when global is true',
    !folderOptOutRes.autoEnterPathKeys.some((k) => k.endsWith('/adv-proj')),
  )
  ok(
    'saveFolder returns autoEnterDisabledPathKeys containing explicit opt-out directory',
    Array.isArray(folderOptOutRes.autoEnterDisabledPathKeys) &&
      folderOptOutRes.autoEnterDisabledPathKeys.some((k) => k.endsWith('/adv-proj')),
  )
  const getFolderRes = await svcAdv.updateConfig({ op: 'getFolder', path: advProjDir })
  eq(getFolderRes.ok, true, 'op:getFolder succeeds')
  eq(getFolderRes.config && getFolderRes.config.autoEnterPrism, false, 'op:getFolder returns autoEnterPrism override')
  eq(getFolderRes.config && getFolderRes.config.refreshOnOpen, false, 'op:getFolder returns refreshOnOpen override')

  // savePreset with bindPath binds folder presetId & copies semantic cache with 0 LLM calls
  const callsBeforeBindPreset = recordedRequests.length
  const bindPresetRes = await svcAdv.updateConfig({
    op: 'savePreset',
    bindPath: advProjDir,
    preset: {
      id: 'saved-auto-tpl',
      name: '保存的自动模板',
      columns: [
        { title: '模块分工V2', focusNote: '更细致职责' },
        { title: '迭代建议', focusNote: '指出下一步' },
      ],
    },
  })
  eq(bindPresetRes.ok, true, 'savePreset with bindPath succeeds')
  eq(recordedRequests.length, callsBeforeBindPreset, 'savePreset with bindPath makes 0 LLM calls')
  const stateAfterBind = await svcAdv.getState({ path: advProjDir })
  eq(stateAfterBind.config.presetId, 'saved-auto-tpl', 'savePreset bindPath binds folder presetId')
  eq(stateAfterBind.presetMismatch, false, 'bound preset shares active semantic cache with presetMismatch:false')

  // 11. Prism internal workspace retains only the 3 most recent archived sessions and detaches+purges excess
  const trimDataDir = path.join(tmpRoot, 'trim-data')
  const trimCacheDir = path.join(tmpRoot, 'trim-cache')
  const trimProjDir = path.join(tmpRoot, 'trim-proj')
  await fsp.mkdir(trimProjDir, { recursive: true })
  await fsp.writeFile(path.join(trimProjDir, 'design.pdf'), 'fake-pdf-for-trim', 'utf8')

  const wsStore = new Map()
  const archivedSet = new Set()
  const pinnedSet = new Set()
  const sessionListRows = []
  let trimCreateIdx = 0

  const makeWsEntity = (id, dirPath, title) => {
    const entity = {
      id,
      workspaceId: id,
      path: dirPath,
      title,
      sessionIds: [],
      async attachSession(sid) {
        if (!entity.sessionIds.includes(sid)) entity.sessionIds.push(sid)
      },
      async detachSession(sid) {
        entity.sessionIds = entity.sessionIds.filter((x) => x !== sid)
      },
    }
    return entity
  }

  const trimWsRegistry = {
    list: () => Array.from(wsStore.values()),
    get: (id) => wsStore.get(id) || null,
    async resolveByPath(p) {
      const target = path.resolve(p).toLowerCase()
      return Array.from(wsStore.values()).find((w) => path.resolve(w.path).toLowerCase() === target) || null
    },
    async create(p, title) {
      const id = `ws-${wsStore.size + 1}`
      const entity = makeWsEntity(id, p, title || path.basename(p))
      wsStore.set(id, entity)
      return entity
    },
  }

  const trimWsController = {
    async archiveSession({ sessionId }) {
      archivedSet.add(sessionId)
      const row = sessionListRows.find((r) => r.sessionId === sessionId)
      if (row) row.archived = true
      return { archivedSessionIds: Array.from(archivedSet) }
    },
    async unpinSession({ sessionId }) {
      pinnedSet.delete(sessionId)
      return { pinnedSessionIds: Array.from(pinnedSet) }
    },
  }

  const trimSessionTrash = createSessionTrash({
    dataDir: trimDataDir,
    workspaceRegistry: () => trimWsRegistry,
    workspaceController: () => trimWsController,
    archivedSessionIds: () => Array.from(archivedSet),
    pinnedSessionIds: () => Array.from(pinnedSet),
  })

  // Simulate historical already-purged orphan still lingering inside prism workspace before startup trim
  const prePrismDir = path.join(trimDataDir, 'internal-workspace', 'prism')
  await fsp.mkdir(prePrismDir, { recursive: true })
  const preRootEntity = await trimWsRegistry.create(path.join(trimDataDir, 'internal-workspace'), '匹诺曹桌面（内部）')
  const prePrismEntity = await trimWsRegistry.create(prePrismDir, '棱镜')
  await prePrismEntity.attachSession('legacy-purged-1')
  sessionListRows.push({
    sessionId: 'legacy-purged-1',
    workspaceId: prePrismEntity.id,
    cwd: prePrismDir,
    running: false,
    archived: true,
    updatedAt: 500,
  })
  await trimSessionTrash.markPurged(['legacy-purged-1'])
  ok(
    'legacy-purged-1 starts inside prism workspace entity before trim',
    prePrismEntity.sessionIds.includes('legacy-purged-1'),
  )

  const trimInternalWs = createInternalWorkspaceManager({
    dataDir: trimDataDir,
    workspaceRegistry: () => trimWsRegistry,
    workspaceController: () => trimWsController,
    sessionController: () => trimController,
    markPurged: (ids) => trimSessionTrash.markPurged(ids),
    isPurged: (sid) => trimSessionTrash.isPurged(sid),
  })

  const trimController = {
    async modelCatalog() {
      return {
        default: { provider: 'deepseek', model: 'deepseek-chat' },
        groups: [{ id: 'deepseek', models: [{ id: 'deepseek-chat', name: 'DeepSeek Flash' }] }],
      }
    },
    async create(req) {
      trimCreateIdx += 1
      const sid = `trim-sess-${trimCreateIdx}`
      const ws = req && req.workspaceId ? trimWsRegistry.get(req.workspaceId) : null
      if (ws) await ws.attachSession(sid)
      sessionListRows.push({
        sessionId: sid,
        workspaceId: ws ? ws.id : null,
        cwd: prePrismDir,
        running: false,
        archived: false,
        updatedAt: 1000 + trimCreateIdx * 100,
      })
      return { sessionId: sid }
    },
    async selectModel() {},
    async prompt() {},
    async state() {
      return { running: false, pendingInput: [] }
    },
    async list() {
      return sessionListRows.slice()
    },
    async events() {
      return {
        records: [
          {
            event: {
              type: 'assistant/message',
              data: {
                message: {
                  content: [
                    {
                      type: 'text',
                      text: JSON.stringify({
                        schemaVersion: 1,
                        archetype: 'project',
                        headline: '归档裁剪测试',
                        stageLabel: '完成',
                        sections: [
                          { key: 's1', title: '成果', items: [{ text: 'PDF 已读', evidencePaths: ['design.pdf'] }] },
                        ],
                        fileGroups: [{ title: '文档', files: [{ path: 'design.pdf', role: '设计稿' }] }],
                      }),
                    },
                  ],
                },
              },
            },
          },
        ],
      }
    },
  }

  const svcTrim = createPrismService({
    dataDir: trimDataDir,
    getCacheDir: async () => trimCacheDir,
    isActive: () => true,
    agentPollMs: 5,
    internalWorkspaces: trimInternalWs,
    modelController: () => ({ catalog: () => trimController.modelCatalog() }),
    sessionController: () => trimController,
    sessionPersistence: () => ({ async flush() {} }),
  })

  // Startup trim on getState detaches historical already-purged session
  await svcTrim.getState({ path: trimProjDir })
  await new Promise((r) => setTimeout(r, 40))
  eq(
    prePrismEntity.sessionIds.includes('legacy-purged-1'),
    false,
    'startup trim detaches lingering historical purged session from prism workspace',
  )

  for (let i = 1; i <= 5; i += 1) {
    const res = await svcTrim.generate({ path: trimProjDir, includeGit: false, force: true })
    eq(res.ok, true, `trim test run ${i} succeeds`)
  }
  eq(
    prePrismEntity.sessionIds,
    ['trim-sess-3', 'trim-sess-4', 'trim-sess-5'],
    'prism workspace retains only the 3 most recent archived sessions',
  )
  ok(
    'recent 3 sessions are archived and NOT marked purged/hidden',
    ['trim-sess-3', 'trim-sess-4', 'trim-sess-5'].every(
      (sid) => archivedSet.has(sid) && !trimSessionTrash.isPurged(sid) && !trimSessionTrash.isHidden(sid),
    ),
  )
  ok(
    'excess older sessions are detached, archived, and marked purged (not placed into Recycle Bin)',
    ['trim-sess-1', 'trim-sess-2'].every(
      (sid) => archivedSet.has(sid) && trimSessionTrash.isPurged(sid) && trimSessionTrash.isHidden(sid),
    ) && trimSessionTrash.list().entries.length === 0,
  )

  // 12. Prism V2: recordHistory:'if-configured', appliedLensesByPathKey, and op:'resetFolder'
  const uninitDir = path.join(tmpRoot, 'uninit-proj')
  await fsp.mkdir(uninitDir, { recursive: true })
  await fsp.writeFile(path.join(uninitDir, 'notes.md'), '# Uninitialized', 'utf8')
  const uninitKey = uninitDir.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()

  const uninitState = await svcAdv.getState({ path: uninitDir, recordHistory: 'if-configured' })
  ok(
    "recordHistory:'if-configured' does NOT record uninitialized folder in history",
    !uninitState.history.some((h) => h.pathKey === uninitKey),
  )
  eq(
    uninitState.appliedLensesByPathKey && uninitState.appliedLensesByPathKey[uninitKey],
    undefined,
    'uninitialized folder absent from appliedLensesByPathKey',
  )

  const saveUninitRes = await svcAdv.updateConfig({
    op: 'saveFolder',
    path: uninitDir,
    config: { presetId: 'auto' },
  })
  eq(
    saveUninitRes.appliedLensesByPathKey && saveUninitRes.appliedLensesByPathKey[uninitKey],
    ['briefing'],
    'saveFolder returns appliedLensesByPathKey with briefing lens for configured folder',
  )
  const configuredState = await svcAdv.getState({ path: uninitDir, recordHistory: 'if-configured' })
  ok(
    "recordHistory:'if-configured' DOES record folder in history once configured",
    configuredState.history.some((h) => h.pathKey === uninitKey),
  )

  const advKey = advProjDir.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
  const usageBeforeReset = await svcAdv.updateConfig({ op: 'listUsageLogs', path: advProjDir })
  ok(
    'advProjDir has token usage logs prior to resetFolder',
    Array.isArray(usageBeforeReset.rows) && usageBeforeReset.rows.length >= 1,
  )
  const resetRes = await svcAdv.updateConfig({ op: 'resetFolder', path: advProjDir })
  eq(resetRes.ok, true, 'op:resetFolder returns ok:true')
  ok(
    'op:resetFolder removes path from configuredPathKeys & appliedLensesByPathKey',
    !resetRes.configuredPathKeys.includes(advKey) &&
      !(resetRes.appliedLensesByPathKey && resetRes.appliedLensesByPathKey[advKey]),
  )
  ok('op:resetFolder removes path from prism history', !resetRes.history.some((h) => h.pathKey === advKey))
  const stateAfterReset = await svcAdv.getState({ path: advProjDir, recordHistory: 'if-configured' })
  eq(stateAfterReset.config, null, 'getState after resetFolder has null config')
  eq(stateAfterReset.cachedBriefing, null, 'getState after resetFolder has null cachedBriefing')
  eq(stateAfterReset.hasChanges, false, 'getState after resetFolder has hasChanges:false')
  ok(
    "getState after resetFolder with recordHistory:'if-configured' keeps history empty for reset path",
    !stateAfterReset.history.some((h) => h.pathKey === advKey),
  )
  const usageAfterReset = await svcAdv.updateConfig({ op: 'listUsageLogs', path: advProjDir })
  eq(
    usageAfterReset.rows.length,
    usageBeforeReset.rows.length,
    'op:resetFolder preserves token_usage_logs audit ledger',
  )

  // 13. Modular briefing host lens, per-lens model precedence, lensId ledger tagging & op:resetLens
  ok('createBriefingHostLens is exported and creates briefing lens', typeof createBriefingHostLens === 'function')
  eq(
    resolveEffectiveModelSpecString({
      requestModelSpec: '',
      lensId: 'gazette',
      folderConfig: { modelSpec: 'deepseek::folder-default', lensModels: { gazette: 'deepseek::folder-gazette@high' } },
      globalSettings: { modelSpec: 'deepseek::global-default', lensModels: { gazette: 'deepseek::global-gazette' } },
    }),
    'deepseek::folder-gazette@high',
    'per-lens model precedence prefers folder.lensModels[lensId] over folder.modelSpec & global',
  )
  eq(
    resolveEffectiveModelSpecString({
      requestModelSpec: '',
      lensId: 'gazette',
      folderConfig: { modelSpec: '', lensModels: {} },
      globalSettings: {
        modelSpec: 'deepseek::global-default',
        lensModels: { gazette: 'deepseek::global-gazette@medium' },
      },
    }),
    'deepseek::global-gazette@medium',
    'per-lens model precedence falls back to global.lensModels[lensId] over global.modelSpec',
  )
  eq(
    resolveEffectiveModelSpecString({
      requestModelSpec: '',
      lensId: 'briefing',
      folderConfig: { modelSpec: 'deepseek::folder-default', lensModels: { gazette: 'deepseek::folder-gazette' } },
      globalSettings: { modelSpec: 'deepseek::global-default', lensModels: { gazette: 'deepseek::global-gazette' } },
    }),
    'deepseek::folder-default',
    'briefing lens falls back to folder.modelSpec without leaking gazette override',
  )

  const multiLensDir = path.join(tmpRoot, 'multi-lens-router-dir')
  await fsp.mkdir(multiLensDir, { recursive: true })
  await fsp.writeFile(path.join(multiLensDir, 'README.md'), '# Multi-Lens Router', 'utf8')
  const routerModelsSeen = []
  const routerSvc = createPrismService({
    dataDir: path.join(tmpRoot, 'router-data'),
    getCacheDir: async () => path.join(tmpRoot, 'router-cache'),
    isActive: () => true,
    modelController: () => ({ catalog: () => fakeController.modelCatalog() }),
    sessionController: () => fakeController,
    llm: () => ({
      async stream(req) {
        routerModelsSeen.push(`${req.provider}::${req.model}`)
        return (async function* () {
          yield { type: 'text-delta', delta: validBriefJson }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    }),
  })
  await routerSvc.updateConfig({
    op: 'saveFolder',
    path: multiLensDir,
    config: {
      excludedPaths: ['ignored-sub'],
      lensModels: { briefing: 'deepseek::briefing-fast-model' },
    },
  })
  const briefViaRouter = await routerSvc.generate({ path: multiLensDir, lensId: 'briefing', includeGit: false })
  eq(briefViaRouter.ok, true, 'briefing generates via modular host lens')
  eq(routerModelsSeen[0], 'deepseek::briefing-fast-model', 'briefing uses folder.lensModels.briefing')
  const briefUsageRows = await routerSvc.updateConfig({ op: 'listUsageLogs', path: multiLensDir, lensId: 'briefing' })
  eq(briefUsageRows.rows.length, 1, 'listUsageLogs filters by lensId=briefing')
  eq(briefUsageRows.rows[0].lensId, 'briefing', 'token usage log tagged with lensId=briefing')

  const resetLensRes = await routerSvc.updateConfig({ op: 'resetLens', path: multiLensDir, lensId: 'briefing' })
  eq(resetLensRes.ok, true, 'op:resetLens returns ok:true')
  const stateAfterResetLens = await routerSvc.getState({ path: multiLensDir })
  eq(stateAfterResetLens.cachedBriefing, null, 'op:resetLens clears briefing cache')
  eq(
    stateAfterResetLens.config && stateAfterResetLens.config.excludedPaths,
    ['ignored-sub'],
    'op:resetLens preserves shared folder excludedPaths',
  )
  await routerSvc.dispose()

  // 14. Gazette V3 service core: forceReadonlyAgent, stepTimeoutMs, cancelGenerate (stream + agent), storyStatuses snapshot
  const v3CoreDir = path.join(tmpRoot, 'v3-core-dir')
  await fsp.mkdir(v3CoreDir, { recursive: true })
  await fsp.writeFile(path.join(v3CoreDir, 'README.md'), '# V3 Core Test', 'utf8')

  let v3AgentCancelCount = 0
  let v3AgentCreateCount = 0
  let v3AgentHold = true
  let v3StreamAborted = false
  const v3Controller = {
    async modelCatalog() {
      return { providers: [{ id: 'deepseek', models: [{ id: 'deepseek-chat', label: 'DeepSeek' }] }] }
    },
    async create() {
      v3AgentCreateCount += 1
      return { sessionId: `v3-sess-${v3AgentCreateCount}` }
    },
    async selectModel() {},
    async resolveAgent() {
      return null
    },
    async prompt() {},
    async state() {
      return { running: v3AgentHold, busy: v3AgentHold, pendingInput: [] }
    },
    // Intentionally return synchronous undefined (non-Promise) to guard against
    // real Host `controller.cancel(...).catch is not a function` regression.
    cancel() {
      v3AgentCancelCount += 1
      v3AgentHold = false
      return undefined
    },
    async events() {
      return {
        records: [
          {
            event: {
              type: 'assistant/message',
              data: { message: { content: [{ type: 'text', text: '{"ok":true,"from":"readonly-agent"}' }] } },
            },
          },
        ],
      }
    },
  }

  let releaseStreamGate = null
  const streamStarted = new Promise((resolve) => {
    releaseStreamGate = resolve
  })

  const v3ExtraLens = {
    id: 'v3probe',
    async getStateSlice() {
      return {}
    },
    async generate({ body, targetPath, runTrace, liveProgress, core }) {
      const spec = { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: '' }
      if (body.probeMode === 'force-agent') {
        ok('core.hasReadonlyAgent() is true when sessionController exists', core.hasReadonlyAgent() === true)
        const res = await core.runModelText({
          spec,
          systemPrompt: 'sys',
          userPrompt: 'user',
          readonlyTargets: [],
          forceReadonlyAgent: true,
          investigateRootPath: targetPath,
          silentProgress: true,
          runTrace,
          liveProgress,
        })
        return { ok: res.ok, errorCode: res.errorCode, text: res.text }
      }
      if (body.probeMode === 'cancel-agent') {
        liveProgress.storyStatuses = [{ id: 'lead', title: '头条', status: 'reporting', roleLabel: '🕵️ 记者采风' }]
        const res = await core.runModelText({
          spec,
          systemPrompt: 'sys',
          userPrompt: 'user',
          readonlyTargets: [],
          forceReadonlyAgent: true,
          investigateRootPath: targetPath,
          stepTimeoutMs: 10000,
          silentProgress: true,
          runTrace,
          liveProgress,
        })
        return { ok: res.ok, errorCode: res.errorCode, cancelledFlag: core.isCancelled() }
      }
      if (body.probeMode === 'cancel-stream') {
        const res = await core.runModelText({
          spec,
          systemPrompt: 'sys',
          userPrompt: 'user',
          stepTimeoutMs: 10000,
          silentProgress: true,
          runTrace,
          liveProgress,
        })
        return { ok: res.ok, errorCode: res.errorCode, cancelledFlag: core.isCancelled() }
      }
      if (body.probeMode === 'step-timeout') {
        const res = await core.runModelText({
          spec,
          systemPrompt: 'sys',
          userPrompt: 'user',
          readonlyTargets: [],
          forceReadonlyAgent: true,
          stepTimeoutMs: 60,
          silentProgress: true,
          runTrace,
          liveProgress,
        })
        return { ok: res.ok, errorCode: res.errorCode }
      }
      return { ok: true }
    },
  }

  const v3Svc = createPrismService({
    dataDir: path.join(tmpRoot, 'v3-core-data'),
    getCacheDir: async () => path.join(tmpRoot, 'v3-core-cache'),
    isActive: () => true,
    agentPollMs: 10,
    agentIdleStartMaxTicks: 4,
    modelController: () => ({ catalog: () => v3Controller.modelCatalog() }),
    sessionController: () => v3Controller,
    extraHostLenses: [v3ExtraLens],
    llm: () => ({
      async stream(_req, signal) {
        if (releaseStreamGate) releaseStreamGate()
        return (async function* () {
          await new Promise((resolve) => {
            if (signal && signal.aborted) {
              v3StreamAborted = true
              resolve()
              return
            }
            const timer = setTimeout(resolve, 4000)
            if (signal) {
              signal.addEventListener(
                'abort',
                () => {
                  v3StreamAborted = true
                  clearTimeout(timer)
                  resolve()
                },
                { once: true },
              )
            }
          })
          yield { type: 'text-delta', delta: 'late' }
        })()
      },
    }),
  })

  // 14a: forceReadonlyAgent routes empty readonlyTargets through readonly agent session
  v3AgentHold = false
  const forceAgentRes = await v3Svc.generate({ path: v3CoreDir, lensId: 'v3probe', probeMode: 'force-agent' })
  eq(forceAgentRes.ok, true, 'forceReadonlyAgent with empty readonlyTargets runs readonly agent session')
  ok('forceReadonlyAgent returns agent assistant reply', forceAgentRes.text.includes('readonly-agent'))

  // 14b: cancelGenerate cancels active readonly agent session & exposes storyStatuses + cancelling in generateStatus
  v3AgentHold = true
  const cancelAgentPromise = v3Svc.generate({ path: v3CoreDir, lensId: 'v3probe', probeMode: 'cancel-agent' })
  await new Promise((r) => setTimeout(r, 40))
  const statusBeforeCancel = await v3Svc.updateConfig({
    op: 'generateStatus',
    path: v3CoreDir,
    lensId: 'v3probe',
  })
  eq(statusBeforeCancel.active, true, 'generateStatus reports active run for v3probe')
  eq(statusBeforeCancel.progress.cancellable, true, 'liveProgress marks run cancellable')
  eq(statusBeforeCancel.progress.storyStatuses.length, 1, 'generateStatus clones storyStatuses array in snapshot')
  const cancelAgentReq = await v3Svc.updateConfig({
    op: 'cancelGenerate',
    path: v3CoreDir,
    lensId: 'v3probe',
  })
  eq(cancelAgentReq.ok, true, 'cancelGenerate returns ok:true')
  eq(cancelAgentReq.cancelled, true, 'cancelGenerate reports cancelled:true for active flight')
  const cancelAgentOut = await cancelAgentPromise
  eq(cancelAgentOut.ok, false, 'cancelled agent run returns ok:false')
  eq(cancelAgentOut.errorCode, 'cancelled', 'cancelled agent run returns errorCode:cancelled')
  eq(cancelAgentOut.cancelledFlag, true, 'core.isCancelled() flips true after cancelGenerate')
  ok('cancelGenerate invokes controller.cancel on active agent session', v3AgentCancelCount >= 1)

  // 14c: cancelGenerate aborts active llm.stream flight
  const cancelStreamPromise = v3Svc.generate({ path: v3CoreDir, lensId: 'v3probe', probeMode: 'cancel-stream' })
  await streamStarted
  const cancelStreamReq = await v3Svc.updateConfig({
    op: 'cancelGenerate',
    path: v3CoreDir,
    lensId: 'v3probe',
  })
  eq(cancelStreamReq.cancelled, true, 'cancelGenerate cancels active stream flight')
  const cancelStreamOut = await cancelStreamPromise
  eq(cancelStreamOut.errorCode, 'cancelled', 'cancelled stream returns errorCode:cancelled')
  eq(v3StreamAborted, true, 'cancelGenerate aborts AbortSignal passed to llm.stream')

  // 14d: stepTimeoutMs enforces per-step timeout on readonly agent session
  v3AgentHold = true
  const timeoutRes = await v3Svc.generate({ path: v3CoreDir, lensId: 'v3probe', probeMode: 'step-timeout' })
  eq(timeoutRes.ok, false, 'stepTimeoutMs terminates stuck agent step')
  eq(timeoutRes.errorCode, 'timeout', 'stepTimeoutMs reports timeout errorCode')

  await v3Svc.dispose()

  // 15. Smart Git depth (100 first-open vs 20 initialized), (pathKey, headSha) cache hit & loadMoreGitCommits pagination
  const gitDepthDir = path.join(tmpRoot, 'git-depth-repo')
  await fsp.mkdir(path.join(gitDepthDir, '.git'), { recursive: true })
  await fsp.writeFile(path.join(gitDepthDir, 'index.js'), 'export const v = 1\n', 'utf8')
  const totalRepoCommits = 45
  let currentMockHead = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
  const allMockCommits = Array.from({ length: totalRepoCommits }, (_, idx) => {
    const hash = `${String(idx + 1).padStart(4, '0')}aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`.slice(0, 40)
    const iso = new Date(Date.now() - idx * 3600 * 1000).toISOString()
    return `${hash}\x1f${iso}\x1fDev\x1fcommit-${idx + 1}\n 1 file changed, ${idx + 2} insertions(+), 1 deletion(-)\n`
  })
  const gitLogInvocations = []
  const gitSvc = createPrismService({
    dataDir: path.join(tmpRoot, 'git-depth-data'),
    getCacheDir: async () => path.join(tmpRoot, 'git-depth-cache'),
    isActive: () => true,
    execGit: async (args) => {
      if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return { stdout: 'main\n' }
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') return { stdout: `${currentMockHead}\n` }
      if (args[0] === 'log') {
        const nIdx = args.indexOf('-n')
        const skipIdx = args.indexOf('--skip')
        const nVal = nIdx >= 0 ? Number(args[nIdx + 1]) : 100
        const skipVal = skipIdx >= 0 ? Number(args[skipIdx + 1]) : 0
        gitLogInvocations.push({ skip: skipVal, n: nVal })
        return { stdout: allMockCommits.slice(skipVal, skipVal + nVal).join('') }
      }
      return { stdout: '' }
    },
  })

  // 15a: Uninitialized directory pulls 100 commits on first open
  const firstOpenState = await gitSvc.getState({ path: gitDepthDir })
  eq(firstOpenState.ok, true, 'first open getState succeeds')
  eq(gitLogInvocations.length, 1, 'first open invokes git log once')
  eq(gitLogInvocations[0].n, 100, 'uninitialized directory requests 100 commits on first open')
  eq(firstOpenState.git.commits.length, 45, 'first open returns all 45 available commits')
  eq(firstOpenState.git.hasMoreCommits, false, '45 < 100 commits marks hasMoreCommits:false')

  // 15b: Repeat getState with unchanged HEAD hits (pathKey, headSha) cache -> 0 extra git log calls
  const repeatOpenState = await gitSvc.getState({ path: gitDepthDir })
  eq(gitLogInvocations.length, 1, 'same HEAD reuses (pathKey, headSha) cache with zero extra git log calls')
  eq(repeatOpenState.git.commits.length, 45, 'cache hit returns all 45 commits')

  // 15c: After directory is formally initialized (folder_configs saved) & HEAD changes, getState pulls only 20 commits
  const saveInitRes = await gitSvc.updateConfig({ op: 'saveFolder', path: gitDepthDir, config: { presetId: 'auto' } })
  eq(saveInitRes.ok, true, 'saveFolder succeeds and marks directory as initialized')
  currentMockHead = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
  const initOpenState = await gitSvc.getState({ path: gitDepthDir })
  eq(gitLogInvocations.length, 2, 'new HEAD invalidates old cache and runs git log')
  eq(gitLogInvocations[1].n, 20, 'initialized directory defaults to 20 commits on subsequent opens')
  eq(initOpenState.git.commits.length, 20, 'initialized directory initially loads 20 commits')
  eq(initOpenState.git.loadedCommitCount, 20, 'initialized state exposes loadedCommitCount:20')
  eq(initOpenState.git.hasMoreCommits, true, 'initialized directory with 20 returned commits sets hasMoreCommits:true')
  eq(initOpenState.gazette.hasMoreCommits, true, 'gazette slice mirrors hasMoreCommits:true')
  eq(initOpenState.gazette.loadedCommitCount, 20, 'gazette slice mirrors loadedCommitCount:20')

  // 15d: loadMoreGitCommits appends +20 commits, updates cache, and subsequent getState preserves all 40 with 0 git log calls
  const page2 = await gitSvc.updateConfig({ op: 'loadMoreGitCommits', path: gitDepthDir, skip: 20, limit: 20 })
  eq(page2.ok, true, 'loadMoreGitCommits page 2 succeeds')
  eq(page2.commits.length, 20, 'page 2 returns 20 older commits')
  eq(page2.loadedCommitCount, 40, 'page 2 updates loadedCommitCount to 40')
  eq(page2.hasMoreCommits, true, 'page 2 detects remaining 5 commits via limit+1 probe')
  eq(page2.freshCommits.length, 20, 'page 2 returns filtered freshCommits for Gazette')
  ok(
    'page 2 returns timelineBuckets for Briefing merge',
    Boolean(page2.timelineBuckets && Array.isArray(page2.timelineBuckets.today)),
  )
  const logCountAfterPage2 = gitLogInvocations.length
  const afterExpandState = await gitSvc.getState({ path: gitDepthDir })
  eq(gitLogInvocations.length, logCountAfterPage2, 'getState after loadMoreGitCommits hits expanded cache (0 git log)')
  eq(afterExpandState.git.commits.length, 40, 'expanded cache preserves all 40 commits across getState')

  // 15e: Final page returns remaining 5 commits and flips hasMoreCommits:false
  const page3 = await gitSvc.updateConfig({ op: 'loadMoreGitCommits', path: gitDepthDir, skip: 40, limit: 20 })
  eq(page3.ok, true, 'loadMoreGitCommits tail page succeeds')
  eq(page3.commits.length, 5, 'tail page returns remaining 5 commits')
  eq(page3.loadedCommitCount, 45, 'tail page reaches 45 total commits')
  eq(page3.hasMoreCommits, false, 'tail page sets hasMoreCommits:false')

  // 15f: Non-zero skip on uncached HEAD does NOT poison prefix cache
  currentMockHead = 'cccccccccccccccccccccccccccccccccccccccc'
  const uncachedSkipPage = await gitSvc.updateConfig({
    op: 'loadMoreGitCommits',
    path: gitDepthDir,
    skip: 20,
    limit: 20,
  })
  eq(uncachedSkipPage.ok, true, 'loadMoreGitCommits succeeds even after external HEAD advance')
  eq(uncachedSkipPage.loadedCommitCount, 40, 'uncached non-zero skip keeps cursor at skip + returned length')
  const postExternalHeadState = await gitSvc.getState({ path: gitDepthDir })
  eq(
    postExternalHeadState.git.commits[0].subject,
    'commit-1',
    'uncached non-zero skip did NOT poison prefix cache (getState still reads from commit-1)',
  )

  await gitSvc.dispose()

  await svcTrim.dispose()
  await svcAdv.dispose()
  await svcProgress.dispose()
  await svcLayer.dispose()
  await svc2.dispose()
  await svc.dispose()
  console.log(`prism-service unit: ${checks} checks passed`)
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true })
}
