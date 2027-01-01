// Unit tests for Gazette Host Lens Orchestrator (`lib/prism-lenses/gazette.js`):
// - Stage 1 pitch, 0-increment block, Stage 2 publish (Channel 1 & Channel 2 full-read)
// - Built-in 3x3 stance/tone prompt injection & fast-publish
// - Sequential Regular + Supplement partial-failure consistency (Review Focus #2)
// - Arbitrary PDF/PPT page figure rendering with clamping & traversal guard (Review Focus #3)
import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { createPrismService } from '../lib/prism-service.js'
import { createGazetteHostLens } from '../lib/prism-lenses/gazette.js'
import { cropAndTrimPng, probeImageDimensions } from '../lib/thumbs.js'

let checks = 0
function ok(label, cond) {
  checks += 1
  assert.ok(cond, label)
}
function eq(actual, expected, label) {
  checks += 1
  assert.deepEqual(actual, expected, label)
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-prism-gazette-svc-'))

try {
  ok('createGazetteHostLens is exported', typeof createGazetteHostLens === 'function')

  const repoDir = path.join(tmpRoot, 'gazette-repo')
  await fsp.mkdir(path.join(repoDir, 'src'), { recursive: true })
  await fsp.mkdir(path.join(repoDir, 'slides'), { recursive: true })
  await fsp.writeFile(path.join(repoDir, 'README.md'), '# DSH Gazette Target\nLong history project.', 'utf8')
  await fsp.writeFile(path.join(repoDir, 'src', 'engine.js'), 'export function runEngine() { return 42 }\n', 'utf8')
  await fsp.writeFile(path.join(repoDir, 'src', 'worker.js'), 'export function runWorker() { return 7 }\n', 'utf8')
  await fsp.writeFile(path.join(repoDir, 'src', 'cache.js'), 'export function runCache() { return 9 }\n', 'utf8')
  await fsp.writeFile(path.join(repoDir, 'src', 'theme.js'), 'export function runTheme() { return 3 }\n', 'utf8')
  await fsp.writeFile(path.join(repoDir, 'src', 'extra.js'), 'export function runExtra() { return 11 }\n', 'utf8')
  await fsp.writeFile(path.join(repoDir, 'slides', 'deck.pptx'), Buffer.alloc(16 * 1024, 0x50))
  await fsp.writeFile(path.join(repoDir, 'slides', 'tiny.png'), Buffer.alloc(1024, 0x89))
  await fsp.writeFile(path.join(tmpRoot, 'secret.pdf'), '%PDF-1.4 secret outside root', 'utf8')

  let streamCallCount = 0
  let nextStreamResponses = []
  const capturedPrompts = []
  let agentSessionCreates = 0

  const fakeInternalWs = {
    async ensureWorkspace(kind) {
      return { dir: path.join(tmpRoot, 'internal-workspace', kind), workspaceId: 'ws-prism-gz' }
    },
    async attachSessionTo() {
      return { ok: true }
    },
    async disposeDisposableSession(sid, opts) {
      for (const d of opts.runDirs || []) {
        await fsp.rm(d, { recursive: true, force: true }).catch(() => {})
      }
      return { ok: true }
    },
  }

  const fakeController = {
    async modelCatalog() {
      return {
        default: { provider: 'deepseek', model: 'deepseek-chat' },
        groups: [{ id: 'deepseek', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] }],
      }
    },
    async create() {
      agentSessionCreates += 1
      return { sessionId: `gz-sess-${agentSessionCreates}` }
    },
    async selectModel() {},
    async prompt({ content }) {
      capturedPrompts.push({ channel: 'agent-readonly', text: content[0].text })
    },
    async state() {
      return { running: false, status: 'idle' }
    },
    async projections() {
      return { values: { tokenUsage: { uncachedInputTokens: 1500, cacheReadTokens: 0, outputTokens: 600 } } }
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
                        lensId: 'gazette',
                        mastheadTitle: '《工程周报》',
                        editionSummary: '解读最新演示文稿内容',
                        leadStory: {
                          kicker: '专题报道',
                          headline: '技术汇报文稿全览',
                          deck: '从演示文稿看系统演进方向',
                          narrativeStance: 'communicative',
                          paragraphs: ['基于完整读取的演示文稿内容展开剖析。', '第二段进一步补充关键里程碑。'],
                          figures: [{ kind: 'doc-page', path: 'slides/deck.pptx', page: 3, caption: '第三页架构图' }],
                          evidencePaths: ['slides/deck.pptx'],
                          evidenceCommits: [],
                        },
                        columns: [],
                        briefs: [],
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

  const convertedPdfPath = path.join(tmpRoot, 'converted-deck.pdf')
  await fsp.writeFile(convertedPdfPath, '%PDF-1.4 converted', 'utf8')
  const renderedPageCalls = []

  const svc = createPrismService({
    dataDir: path.join(tmpRoot, 'app-data'),
    getCacheDir: async () => path.join(tmpRoot, 'app-cache'),
    isActive: () => true,
    internalWorkspaces: fakeInternalWs,
    modelController: () => ({ catalog: () => fakeController.modelCatalog() }),
    sessionController: () => fakeController,
    sessionPersistence: () => ({ async flush() {} }),
    agentPollMs: 5,
    officeToPdf: async () => ({ ok: true, pdfPath: convertedPdfPath }),
    renderPdfPreview: async (file, opts) => {
      renderedPageCalls.push({ file, page: opts.page })
      const clampedPage = Math.min(Math.max(1, Number(opts.page) || 1), 4)
      return {
        mime: 'image/png',
        bytes: Buffer.from(`PNG-PAGE-${clampedPage}`).toString('base64'),
        pages: 4,
        page: clampedPage,
        width: 800,
        height: 600,
      }
    },
    llm: () => ({
      async stream(req) {
        streamCallCount += 1
        capturedPrompts.push({
          channel: 'llm.stream',
          maxTokens: req.maxTokens,
          system: req.messages[0].content[0].text,
          user: req.messages[1].content[0].text,
        })
        const next = nextStreamResponses.shift()
        if (next instanceof Error) throw next
        return (async function* () {
          yield { type: 'text-delta', delta: String(next || '{}') }
          yield {
            type: 'finish',
            reason: { kind: 'stop' },
            usage: { inputTokens: 800, outputTokens: 320, totalTokens: 1120 },
          }
        })()
      },
    }),
  })

  // Configure fast single-pass mode for legacy V1/V2 contract tests (Tests 1-7); V3 deep newsroom is tested in Section 8.
  await svc.updateConfig({
    op: 'saveGazetteEditorial',
    path: repoDir,
    lensId: 'gazette',
    editorial: { editorialDepth: 'fast' },
  })

  // 1. Stage 1 pitch succeeds via llm.stream
  nextStreamResponses.push(
    JSON.stringify({
      mastheadTitle: '《工程周报》',
      topics: [
        {
          id: 't1',
          title: '核心引擎升级调查',
          angle: '梳理 engine.js 与 README 的设计脉络',
          narrativeStance: 'independent',
          filePaths: ['src/engine.js', 'README.md'],
          commitHashes: [],
        },
      ],
    }),
  )
  const pitchRes = await svc.generate({
    path: repoDir,
    lensId: 'gazette',
    mode: 'pitch',
    includeGit: false,
  })
  eq(pitchRes.ok, true, 'gazette mode:pitch succeeds')
  eq(pitchRes.stage, 'pitch', 'gazette pitch returns stage=pitch')
  eq(pitchRes.topics.length, 1, 'pitch returns validated topic')
  eq(pitchRes.topics[0].filePaths, ['src/engine.js', 'README.md'], 'pitch preserves valid filePaths')
  ok(
    'pitch includes fileEligibilityMap',
    Boolean(pitchRes.fileEligibilityMap && pitchRes.fileEligibilityMap['src/engine.js'].eligible),
  )

  // 2. Stage 2 publish (Tier 1 -> Channel 1, injects stance/tone + professionalism guardrails, persists NO.01)
  nextStreamResponses.push(
    JSON.stringify({
      schemaVersion: 1,
      lensId: 'gazette',
      mastheadTitle: '《工程周报》',
      editionSummary: '本期聚焦核心引擎演进',
      leadStory: {
        kicker: '深度调查',
        headline: '核心引擎重构背后的权衡',
        deck: '从入口说明与源码切入观察',
        narrativeStance: 'commentary',
        paragraphs: ['第一段调查正文。', '第二段证据链拆解。'],
        pullQuote: '清晰边界决定演进速度。',
        figures: [{ kind: 'infographic', chartKind: 'category-mix', caption: '目录构成图' }],
        evidencePaths: ['src/engine.js'],
        evidenceCommits: [],
      },
      columns: [],
      briefs: [{ title: '简讯', text: '项目入口文档完善。', evidencePaths: ['README.md'] }],
    }),
  )
  const pubRes = await svc.generate({
    path: repoDir,
    lensId: 'gazette',
    mode: 'publish',
    includeGit: false,
    narrativeStance: 'commentary',
    toneStyle: 'relaxed',
    mastheadTitle: '《工程周报》',
    approvedTopics: [
      {
        id: 't1',
        title: '核心引擎重构背后的权衡',
        angle: '剖析设计取舍',
        narrativeStance: 'commentary',
        filePaths: ['src/engine.js', 'README.md'],
      },
    ],
  })
  eq(pubRes.ok, true, 'gazette mode:publish succeeds')
  eq(pubRes.issues.length, 1, 'publish returns 1 regular issue')
  eq(pubRes.issues[0].issueLabel, 'NO.01', 'first issue labeled NO.01')
  ok(
    'publish prompt injects narrative stance, mapped archetype playbook & anti-changelog guardrails',
    capturedPrompts[capturedPrompts.length - 1].system.includes('评论性报道') &&
      /深度特写|Nut Graf/.test(capturedPrompts[capturedPrompts.length - 1].system) &&
      capturedPrompts[capturedPrompts.length - 1].system.includes('流水账'),
  )
  const gzUsageLogs = await svc.updateConfig({ op: 'listUsageLogs', path: repoDir, lensId: 'gazette' })
  ok('gazette pitch + publish logged with lensId=gazette', gzUsageLogs.rows.length >= 2)

  // 3. Stage 2 Channel 2 (Tier 2 PPTX <= 15MB full read via agent-readonly)
  const pubPptx = await svc.generate({
    path: repoDir,
    lensId: 'gazette',
    mode: 'publish',
    includeGit: false,
    narrativeStance: 'communicative',
    toneStyle: 'professional',
    approvedTopics: [
      {
        id: 't-pptx',
        title: '技术汇报文稿全览',
        angle: '全文解读 PPTX',
        narrativeStance: 'communicative',
        filePaths: ['slides/deck.pptx'],
      },
    ],
  })
  eq(pubPptx.ok, true, 'gazette Tier 2 PPTX publish succeeds via Channel 2')
  eq(agentSessionCreates, 1, 'Channel 2 agent session created once for Tier 2 PPTX')
  eq(pubPptx.issues[0].issueLabel, 'NO.02', 'second issue increments to NO.02')
  eq(pubPptx.issues[0].payload.leadStory.figures[0].page, 3, 'LLM-chosen doc-page 3 preserved')

  // 4. Sequential Regular + Supplement partial-failure consistency (Review Focus #2)
  await svc.updateConfig({
    op: 'saveGazetteEditorial',
    path: repoDir,
    editorial: {
      wishlist: [
        { id: 'wish-reg', topic: '追踪 worker.js 变动', persistent: false, targetPaths: ['src/worker.js'] },
        { id: 'wish-sup', topic: '追踪 extra.js 变动', persistent: false, targetPaths: ['src/extra.js'] },
      ],
    },
  })
  nextStreamResponses.push(
    JSON.stringify({
      schemaVersion: 1,
      lensId: 'gazette',
      mastheadTitle: '《工程周报》',
      editionSummary: '正刊 4 篇报道',
      leadStory: {
        kicker: '头版',
        headline: 'Worker 专题',
        deck: '导语',
        paragraphs: ['Worker 深度正文。'],
        evidencePaths: ['src/worker.js'],
      },
      columns: [
        { kicker: '专栏', headline: 'Cache 专题', paragraphs: ['Cache 正文。'], evidencePaths: ['src/cache.js'] },
        { kicker: '专栏', headline: 'Theme 专题', paragraphs: ['Theme 正文。'], evidencePaths: ['src/theme.js'] },
        { kicker: '专栏', headline: 'Engine 追踪', paragraphs: ['Engine 正文。'], evidencePaths: ['src/engine.js'] },
      ],
      briefs: [],
    }),
    new Error('supplement timeout error'),
  )
  const partialSupRes = await svc.generate({
    path: repoDir,
    lensId: 'gazette',
    mode: 'publish',
    includeGit: false,
    splitSupplements: true,
    approvedTopics: [
      { id: 'a1', title: 'Worker 专题', filePaths: ['src/worker.js'], wishlistId: 'wish-reg' },
      { id: 'a2', title: 'Cache 专题', filePaths: ['src/cache.js'] },
      { id: 'a3', title: 'Theme 专题', filePaths: ['src/theme.js'] },
      { id: 'a4', title: 'Engine 追踪', filePaths: ['src/engine.js'] },
      { id: 'a5', title: 'Extra 增刊专题', filePaths: ['src/extra.js'], wishlistId: 'wish-sup' },
    ],
  })
  eq(partialSupRes.ok, true, 'partial supplement failure still returns ok:true with regular issue persisted')
  eq(partialSupRes.partialFailure, true, 'flags partialFailure=true when supplement failed')
  eq(partialSupRes.issues.length, 1, 'returns the 1 succeeded regular issue (NO.03)')
  eq(partialSupRes.issues[0].issueLabel, 'NO.03', 'regular issue NO.03 persisted')
  eq(partialSupRes.failedEditions.length, 1, 'records 1 failed supplement edition')
  const stateAfterPartial = await svc.getState({ path: repoDir })
  eq(
    stateAfterPartial.gazette.editorialConfig.wishlist.map((w) => w.id),
    ['wish-sup'],
    'only NO.03 consumed wishlist archived; failed supplement wishlist preserved (Review Focus #2)',
  )

  // Publish extra.js cleanly, then verify immediate re-pitch with zero fresh files returns no-fresh-material at 0 tokens
  nextStreamResponses.push(
    JSON.stringify({
      schemaVersion: 1,
      lensId: 'gazette',
      mastheadTitle: '《工程周报》',
      editionSummary: '补发 Extra 专题',
      leadStory: {
        kicker: '补刊',
        headline: 'Extra 专题',
        deck: '导语',
        paragraphs: ['Extra 正文。'],
        evidencePaths: ['src/extra.js'],
      },
      columns: [],
      briefs: [],
    }),
  )
  const pubExtra = await svc.generate({
    path: repoDir,
    lensId: 'gazette',
    mode: 'publish',
    includeGit: false,
    approvedTopics: [{ id: 'a5', title: 'Extra 专题', filePaths: ['src/extra.js'], wishlistId: 'wish-sup' }],
  })
  eq(pubExtra.ok, true, 'Extra published cleanly')

  const callsBeforeEmptyPitch = streamCallCount
  const emptyPitch = await svc.generate({
    path: repoDir,
    lensId: 'gazette',
    mode: 'pitch',
    includeGit: false,
  })
  eq(emptyPitch.ok, false, 'empty increment pitch returns ok:false')
  eq(emptyPitch.errorCode, 'no-fresh-material', 'empty increment returns errorCode=no-fresh-material')
  eq(streamCallCount, callsBeforeEmptyPitch, 'empty increment consumes 0 LLM calls')
  eq(
    emptyPitch.fileEligibilityMap['slides/tiny.png'] && emptyPitch.fileEligibilityMap['slides/tiny.png'].eligible,
    false,
    'fileEligibilityMap marks <4KB tiny icon ineligible for pitch tree consistency',
  )

  // 4b. Markdown-fenced pitch preserves LLM suggested mastheadTitle & reprintCurrent preserves current issue number
  await svc.updateConfig({
    op: 'saveGazetteEditorial',
    path: repoDir,
    lensId: 'gazette',
    editorial: { mastheadTitle: '' },
  })
  nextStreamResponses.push(
    '这是主编的侦察回复：\n```json\n' +
      JSON.stringify({
        mastheadTitle: '《围栏刊名测试报》',
        topics: [{ id: 'rp1', title: '重排特稿', angle: '全新角度解读', filePaths: ['src/extra.js'] }],
      }) +
      '\n```\n请审阅。',
  )
  const fencedReprintPitch = await svc.generate({
    path: repoDir,
    lensId: 'gazette',
    mode: 'pitch',
    includeGit: false,
    reprintCurrent: true,
  })
  eq(fencedReprintPitch.ok, true, 'fenced reprintCurrent pitch succeeds')
  eq(
    fencedReprintPitch.mastheadTitle,
    '《围栏刊名测试报》',
    'fenced pitch extracts LLM mastheadTitle instead of raw JSON.parse fallback',
  )
  eq(fencedReprintPitch.reprintCurrent, true, 'pitch response forwards reprintCurrent=true flag')

  // 5. renderFigure: arbitrary PPTX page clamping + traversal, consecutive-dot filename & tiny-icon rejection
  await fsp.writeFile(path.join(repoDir, 'slides', 'report..v2.pptx'), Buffer.alloc(4096, 1))
  const figDots = await svc.updateConfig({
    op: 'renderFigure',
    path: repoDir,
    lensId: 'gazette',
    relPath: 'slides/report..v2.pptx',
    page: 1,
  })
  eq(figDots.ok, true, 'renderFigure allows valid filename containing consecutive dots (report..v2.pptx)')
  const figOk = await svc.updateConfig({
    op: 'renderFigure',
    path: repoDir,
    lensId: 'gazette',
    relPath: 'slides/deck.pptx',
    page: 99,
    region: 'top',
  })
  eq(figOk.ok, true, 'renderFigure renders PPTX via officeToPdf + renderPdfPreview')
  eq(figOk.page, 4, 'renderFigure clamps out-of-range page 99 to total pages (4)')
  eq(figOk.pages, 4, 'renderFigure reports total pages')
  eq(figOk.region, 'top', 'renderFigure echoes normalized region')
  ok('renderFigure reports rendered width & height dimensions', Number(figOk.width) > 0 && Number(figOk.height) > 0)
  ok(
    'renderFigure returns PNG dataUrl',
    typeof figOk.dataUrl === 'string' && figOk.dataUrl.startsWith('data:image/png;base64,'),
  )

  const figTraversal = await svc.updateConfig({
    op: 'renderFigure',
    path: repoDir,
    lensId: 'gazette',
    relPath: '../secret.pdf',
    page: 1,
  })
  eq(figTraversal.ok, false, 'renderFigure blocks path traversal outside rootDir')

  const figTiny = await svc.updateConfig({
    op: 'renderFigure',
    path: repoDir,
    lensId: 'gazette',
    relPath: 'slides/tiny.png',
  })
  eq(figTiny.ok, false, 'renderFigure blocks <4KB tiny icon')

  // 6. fast-publish end-to-end (runs pitch internally then publish)
  await fsp.writeFile(path.join(repoDir, 'src', 'new-feature.js'), 'export const fast = true\n', 'utf8')
  nextStreamResponses.push(
    JSON.stringify({
      mastheadTitle: '《工程周报》',
      topics: [{ id: 'fp1', title: '新特性速递', angle: 'new-feature.js', filePaths: ['src/new-feature.js'] }],
    }),
    JSON.stringify({
      schemaVersion: 1,
      lensId: 'gazette',
      mastheadTitle: '《工程周报》',
      editionSummary: '快编新特性',
      leadStory: {
        kicker: '快讯特稿',
        headline: '新特性模块上线',
        deck: '一键免审直出',
        paragraphs: ['fast-publish 完整链路验证通过。'],
        evidencePaths: ['src/new-feature.js'],
      },
      columns: [],
      briefs: [],
    }),
  )
  const fastRes = await svc.generate({
    path: repoDir,
    lensId: 'gazette',
    mode: 'fast-publish',
    includeGit: false,
  })
  eq(fastRes.ok, true, 'mode:fast-publish succeeds end-to-end')
  eq(fastRes.issues[0].payload.leadStory.headline, '新特性模块上线', 'fast-publish persists generated issue')

  // 7. Gazette V2 end-to-end: recommendedVoice, per-topic narrativeArc, maxOutputTokens=8192 & schemaVersion=2 blocks[]
  await fsp.writeFile(path.join(repoDir, 'src', 'intuition.js'), 'export const intuition = (x) => x * 2\n', 'utf8')
  nextStreamResponses.push(
    JSON.stringify({
      mastheadTitle: '《直觉黑板报》',
      recommendedVoice: '3b1b',
      topics: [
        {
          id: 'v2-t1',
          title: '为什么倍增变换保留线性结构',
          angle: '从几何直观切入线性映射',
          narrativeStance: 'independent',
          narrativeArc: 'intuition-first',
          suggestedVisual: 'widget',
          filePaths: ['src/intuition.js'],
        },
      ],
    }),
  )
  const pitchV2Res = await svc.generate({
    path: repoDir,
    lensId: 'gazette',
    mode: 'pitch',
    toneStyle: 'auto',
    includeGit: false,
  })
  eq(pitchV2Res.ok, true, 'V2 pitch succeeds')
  eq(pitchV2Res.recommendedVoice, '3b1b', 'V2 pitch returns recommendedVoice=3b1b')
  eq(pitchV2Res.allowInteractiveWidgets, true, 'V2 pitch resolves allowInteractiveWidgets=true for 3b1b')
  eq(pitchV2Res.topics[0].narrativeArc, 'intuition-first', 'V2 pitch returns per-topic narrativeArc')

  nextStreamResponses.push(
    JSON.stringify({
      schemaVersion: 2,
      lensId: 'gazette',
      voiceStyle: '3b1b',
      mastheadTitle: '《直觉黑板报》',
      editionSummary: '一节 3 分钟线性直觉课',
      leadStory: {
        kicker: '直觉课',
        headline: '当数轴被均匀拉伸两倍',
        deck: '先别急着背线性代数定义，看网格如何移动。',
        narrativeStance: 'independent',
        narrativeArc: 'intuition-first',
        blocks: [
          { type: 'paragraph', text: '把每个坐标乘以 2，整条数轴就像一根被均匀拉长的橡皮筋。' },
          { type: 'callout', variant: 'ponder', title: '停下来想想', text: '原点为什么一动不动？' },
          { type: 'equation', tex: 'f(x) = 2x', caption: '最简线性伸缩' },
        ],
        evidencePaths: ['src/intuition.js'],
        evidenceCommits: [],
      },
      columns: [],
      briefs: [],
    }),
  )
  const pubV2Res = await svc.generate({
    path: repoDir,
    lensId: 'gazette',
    mode: 'publish',
    toneStyle: '3b1b',
    allowInteractiveWidgets: true,
    includeGit: false,
    approvedTopics: [
      {
        id: 'v2-t1',
        title: '当数轴被均匀拉伸两倍',
        angle: '几何直觉',
        narrativeStance: 'independent',
        narrativeArc: 'intuition-first',
        filePaths: ['src/intuition.js'],
      },
    ],
  })
  eq(pubV2Res.ok, true, 'V2 publish succeeds')
  eq(capturedPrompts[capturedPrompts.length - 1].maxTokens, 8192, 'Stage 2 lifts maxOutputTokens to 8192')
  eq(pubV2Res.issues[0].payload.schemaVersion, 2, 'persisted V2 issue has schemaVersion=2')
  eq(pubV2Res.issues[0].payload.voiceStyle, '3b1b', 'persisted V2 issue has voiceStyle=3b1b')
  eq(pubV2Res.issues[0].payload.leadStory.blocks.length, 3, 'persisted V2 issue preserves rich blocks[]')
  eq(pubV2Res.issues[0].toneStyle, '3b1b', 'persisted V2 issue DB toneStyle=3b1b')

  // Review Finding #6 regression: auto stays auto and reprintCurrent does NOT overwrite folder default toneStyle
  await svc.updateConfig({
    op: 'saveGazetteEditorial',
    path: repoDir,
    lensId: 'gazette',
    editorial: { toneStyle: 'auto' },
  })
  nextStreamResponses.push(
    JSON.stringify({
      schemaVersion: 2,
      lensId: 'gazette',
      voiceStyle: 'engblog',
      mastheadTitle: '《直觉黑板报》',
      editionSummary: '自动匹配工程深潜',
      leadStory: {
        kicker: '工程深潜',
        headline: '自动匹配验证',
        blocks: [{ type: 'paragraph', text: '验证自动匹配不覆盖目录默认设置。' }],
        evidencePaths: ['src/intuition.js'],
      },
      columns: [],
      briefs: [],
    }),
  )
  const autoPubRes = await svc.generate({
    path: repoDir,
    lensId: 'gazette',
    mode: 'publish',
    toneStyle: 'auto',
    includeGit: false,
    approvedTopics: [{ id: 'a-auto', title: '自动匹配验证', filePaths: ['src/intuition.js'] }],
  })
  eq(autoPubRes.ok, true, 'publish under auto voice succeeds')
  eq(
    autoPubRes.editorialConfig.toneStyle,
    'auto',
    'publishing under auto preserves saved editorialConfig.toneStyle=auto',
  )

  await svc.updateConfig({
    op: 'saveGazetteEditorial',
    path: repoDir,
    lensId: 'gazette',
    editorial: { toneStyle: 'feature' },
  })
  nextStreamResponses.push(
    JSON.stringify({
      schemaVersion: 2,
      lensId: 'gazette',
      voiceStyle: 'poster',
      mastheadTitle: '《直觉黑板报》',
      editionSummary: '重排对比路演海报',
      leadStory: {
        kicker: 'POSTER',
        headline: '重排路演海报对比',
        punchline: '对比重排不覆盖原目录默认文风',
        blocks: [{ type: 'paragraph', text: '重排对比测试。' }],
        evidencePaths: ['src/intuition.js'],
      },
      columns: [],
      briefs: [],
    }),
  )
  const reprintVoiceRes = await svc.generate({
    path: repoDir,
    lensId: 'gazette',
    mode: 'publish',
    reprintCurrent: true,
    toneStyle: 'poster',
    includeGit: false,
    approvedTopics: [{ id: 'a-rp', title: '重排对比', filePaths: ['src/intuition.js'] }],
  })
  eq(reprintVoiceRes.ok, true, 'reprintCurrent with ad-hoc poster voice succeeds')
  eq(reprintVoiceRes.issues[0].toneStyle, 'poster', 'reprinted issue stores poster voiceStyle')
  eq(
    reprintVoiceRes.editorialConfig.toneStyle,
    'feature',
    'reprintCurrent ad-hoc voice comparison preserves folder default toneStyle=feature',
  )

  // V2.1 review regression (Important #6): real-header probeImageDimensions & full cropAndTrimPng pipeline tests
  const pngHdr = Buffer.alloc(32)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(pngHdr, 0)
  pngHdr.writeUInt32BE(13, 8)
  pngHdr.write('IHDR', 12, 'ascii')
  pngHdr.writeUInt32BE(720, 16)
  pngHdr.writeUInt32BE(1040, 20)
  const probedPng = await probeImageDimensions(pngHdr)
  eq(probedPng, { width: 720, height: 1040 }, 'probeImageDimensions parses PNG IHDR dimensions even without sharp')

  const gifHdr = Buffer.alloc(16)
  gifHdr.write('GIF89a', 0, 'ascii')
  gifHdr.writeUInt16LE(640, 6)
  gifHdr.writeUInt16LE(480, 8)
  eq(await probeImageDimensions(gifHdr), { width: 640, height: 480 }, 'probeImageDimensions parses GIF dimensions')

  // Full sharp pipeline exercise for cropAndTrimPng (trim -> region extract -> re-trim -> padding extend + null/NaN resilience)
  const sharpOps = []
  const fakeSharp = (buf) => {
    let curW = buf.readUInt32BE(0)
    let curH = buf.readUInt32BE(4)
    const makeOut = (w, h) => {
      const b = Buffer.alloc(8)
      b.writeUInt32BE(w, 0)
      b.writeUInt32BE(h, 4)
      return b
    }
    const api = {
      async metadata() {
        return { width: curW, height: curH }
      },
      trim(arg) {
        sharpOps.push({ op: 'trim', arg })
        curW = Math.max(40, curW - 80)
        curH = Math.max(40, curH - 100)
        return api
      },
      extract(box) {
        sharpOps.push({ op: 'extract', box })
        assert.ok(box.top >= 0 && box.top + box.height <= curH, 'extract stays within height bounds')
        assert.ok(box.left >= 0 && box.left + box.width <= curW, 'extract stays within width bounds')
        curW = box.width
        curH = box.height
        return api
      },
      extend(pad) {
        sharpOps.push({ op: 'extend', pad })
        curW += pad.left + pad.right
        curH += pad.top + pad.bottom
        return api
      },
      png() {
        return api
      },
      async toBuffer(opts) {
        const data = makeOut(curW, curH)
        return opts && opts.resolveWithObject ? { data, info: { width: curW, height: curH } } : data
      },
    }
    return api
  }
  const srcFake = Buffer.alloc(8)
  srcFake.writeUInt32BE(1200, 0)
  srcFake.writeUInt32BE(1600, 4)
  const croppedTop = await cropAndTrimPng(srcFake, { region: 'top', padding: 10, _sharp: fakeSharp })
  ok(
    'cropAndTrimPng executes trim -> extract(top) -> re-trim -> extend(10)',
    Boolean(croppedTop && croppedTop.width > 0 && croppedTop.height > 0),
  )
  ok(
    'cropAndTrimPng recorded trim, extract, and extend ops',
    sharpOps.some((o) => o.op === 'trim') &&
      sharpOps.some((o) => o.op === 'extract') &&
      sharpOps.some((o) => o.op === 'extend'),
  )
  const croppedMiddle = await cropAndTrimPng(srcFake, { region: 'middle', padding: NaN, _sharp: fakeSharp })
  ok(
    'cropAndTrimPng handles region=middle and padding=NaN safely (falls back to default 12px padding)',
    Boolean(croppedMiddle && sharpOps[sharpOps.length - 1].pad.top === 12),
  )
  const croppedBottom = await cropAndTrimPng(srcFake, {
    region: 'bottom',
    trimWhitespace: false,
    padding: 0,
    _sharp: fakeSharp,
  })
  eq(croppedBottom.width, 1200, 'cropAndTrimPng region=bottom with trim=false & padding=0 preserves full width')
  const nullOptsRes = await cropAndTrimPng(srcFake, null)
  ok('cropAndTrimPng tolerates options=null without throwing', nullOptsRes === null || typeof nullOptsRes === 'object')

  // 8. Gazette V3 Real Newsroom Engine (default editorialDepth='deep'):
  //    Active readonly scout -> Parallel Lead & Column reporters/writers -> Chief Editor bounce-back (max 2 rounds) ->
  //    editorialNotes persistence, partial column failure isolation, reporter timeout degradation & cancelGenerate.
  const v3Dir = path.join(tmpRoot, 'v3-newsroom-repo')
  await fsp.mkdir(path.join(v3Dir, 'src'), { recursive: true })
  await fsp.mkdir(path.join(v3Dir, 'docs'), { recursive: true })
  await fsp.writeFile(path.join(v3Dir, 'README.md'), '# V3 Newsroom Repo\nDeep journalism target.', 'utf8')
  await fsp.writeFile(path.join(v3Dir, 'src', 'scheduler.js'), 'export const maxQueue = 128\n', 'utf8')
  await fsp.writeFile(path.join(v3Dir, 'src', 'metrics.js'), 'export const p99Ms = 42\n', 'utf8')
  await fsp.writeFile(path.join(v3Dir, 'src', 'retry.js'), 'export const backoff = 2\n', 'utf8')
  await fsp.writeFile(path.join(v3Dir, 'docs', 'architecture.md'), '# Architecture\nQueue and metrics design.', 'utf8')
  await fsp.writeFile(path.join(v3Dir, '.env'), 'SECRET_TOKEN=must-never-leak\n', 'utf8')

  let v3AgentCalls = 0
  let v3AgentScenario = 'normal'
  const v3AgentPrompts = []
  let v3InFlightWriterCount = 0
  let v3MaxParallelWriters = 0
  const v3StreamPurposes = []
  const v3ReviewRoundsByStory = new Map()
  let v3LeadFollowUpSeen = false
  let v3FailColumn = false

  const v3FakeController = {
    async modelCatalog() {
      return {
        default: { provider: 'deepseek', model: 'deepseek-chat' },
        groups: [{ id: 'deepseek', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] }],
      }
    },
    async create() {
      v3AgentCalls += 1
      return { sessionId: `v3-nr-sess-${v3AgentCalls}` }
    },
    async selectModel() {},
    async prompt({ sessionId, content }) {
      const txt = String((content && content[0] && content[0].text) || '')
      v3AgentPrompts.push({ sessionId, text: txt })
      if (txt.includes('补查') || txt.includes('退稿补查清单')) {
        v3LeadFollowUpSeen = true
      }
    },
    async state() {
      if (v3AgentScenario === 'timeout') {
        return { running: true, busy: true, status: 'running' }
      }
      return { running: false, status: 'idle' }
    },
    async cancel() {},
    async projections() {
      return { values: { tokenUsage: { uncachedInputTokens: 600, cacheReadTokens: 0, outputTokens: 250 } } }
    },
    async events({ address }) {
      const sid = address && address.sessionId
      const entry = v3AgentPrompts.find((p) => p.sessionId === sid)
      const txt = entry ? entry.text : ''
      let replyObj
      if (txt.includes('第一阶段：编辑部选题侦察')) {
        replyObj = {
          mastheadTitle: '《深度编辑部周刊》',
          recommendedVoice: 'engblog',
          topics: [
            {
              id: 'nr-lead',
              title: '调度队列为何把上限钉死在 128',
              angle: '拆解 scheduler.js 的反压设计',
              centralQuestion: '为什么队列上限设为 128 而不是动态扩容？',
              coherenceScope: '只追踪调度反压与尾延迟，不涉及 UI 皮肤',
              narrativeStance: 'independent',
              narrativeArc: 'diagnostic',
              filePaths: ['src/scheduler.js'],
            },
            {
              id: 'nr-col1',
              title: '指标采集如何守住 42 毫秒 p99',
              angle: '拆解 metrics.js 的无锁采样',
              centralQuestion: '指标上报如何避免拖慢主线程尾延迟？',
              coherenceScope: '仅聚焦采样环与 p99 指标',
              narrativeStance: 'commentary',
              narrativeArc: 'micro-to-macro',
              filePaths: ['src/metrics.js'],
            },
          ],
        }
      } else {
        const isMetrics = txt.includes('【本篇主题】指标采集')
        replyObj = {
          centralQuestion: isMetrics ? '指标上报如何避免拖慢主线程？' : '为什么队列上限钉死在 128？',
          coreTension: isMetrics ? '高频采集与零阻塞的拉扯' : '吞吐弹性与内存可预测性的取舍',
          openingHook: isMetrics ? 'p99 指标曲线稳定贴在 42 毫秒基线上。' : '调度器常量表第一行写着 maxQueue = 128。',
          keyFindings: isMetrics
            ? ['无锁环形缓冲将采样开销压到 0.3 毫秒']
            : ['超过 128 个任务直接反压上游，避免 OOM', '补查核实：上游调用方自带指数退避重试'],
          concreteEvidence: [
            {
              source: isMetrics ? 'src/metrics.js' : 'src/scheduler.js',
              fact: isMetrics ? 'p99Ms = 42' : 'maxQueue = 128',
            },
          ],
          backgroundContext: '源自历史一次高峰期内存溢出复盘。',
          limitationsOrCosts: '极端突发流量下上游会短暂看到排队拒绝。',
          visualRecommendations: ['配合 before-after 或 stat-strip 展示数据'],
          avoidTangents: ['不谈无关配置项'],
          investigatedFiles: [isMetrics ? 'src/metrics.js' : 'src/scheduler.js', 'README.md'],
          investigatedCommits: [],
        }
      }
      return {
        records: [
          {
            event: {
              type: 'assistant/message',
              data: { message: { content: [{ type: 'text', text: JSON.stringify(replyObj) }] } },
            },
          },
        ],
      }
    },
  }

  const v3Svc = createPrismService({
    dataDir: path.join(tmpRoot, 'v3-nr-data'),
    getCacheDir: async () => path.join(tmpRoot, 'v3-nr-cache'),
    isActive: () => true,
    internalWorkspaces: fakeInternalWs,
    modelController: () => ({ catalog: () => v3FakeController.modelCatalog() }),
    sessionController: () => v3FakeController,
    sessionPersistence: () => ({ async flush() {} }),
    agentPollMs: 5,
    agentTimeoutMs: 120,
    llm: () => ({
      async stream(req) {
        v3StreamPurposes.push(req.purpose)
        const sys = String(req.messages[0].content[0].text || '')
        const usr = String(req.messages[1].content[0].text || '')
        const isMetrics =
          sys.includes('【本篇主题】指标采集') || sys.includes('【原定主题】指标采集') || usr.includes('标题：指标采集')
        const storyKey = isMetrics ? 'col1' : 'lead'

        if (req.purpose === 'prism-gazette-writer') {
          if (v3FailColumn && isMetrics) {
            throw new Error('simulated column writer crash')
          }
          v3InFlightWriterCount += 1
          v3MaxParallelWriters = Math.max(v3MaxParallelWriters, v3InFlightWriterCount)
          await new Promise((r) => setTimeout(r, 35))
          v3InFlightWriterCount -= 1

          const isRewrite = sys.includes('退稿修改意见')
          const storyPayload = isMetrics
            ? {
                kicker: '专栏深潜',
                headline: '无锁采样守住 42 毫秒基线',
                deck: '用环形缓冲把上报抖动留在主线程之外。',
                blocks: [
                  { type: 'paragraph', text: '在压测曲线里，metrics.js 把 p99 牢牢压在 42 毫秒以内。' },
                  { type: 'paragraph', text: '环形槽位覆盖旧样本，避免了堆内存抖动。' },
                ],
                evidencePaths: ['src/metrics.js'],
                evidenceCommits: [],
              }
            : {
                kicker: '头版深潜',
                headline: isRewrite ? '钉死 128：调度器用硬上限换内存确定性（精修版）' : '调度器上限 128 调查初稿',
                deck: isRewrite
                  ? '补查上游退避机制后，128 这条红线的代价与收益完整浮出水面。'
                  : '看看 scheduler.js 里的 128。',
                blocks: isRewrite
                  ? [
                      {
                        type: 'paragraph',
                        text: '在 scheduler.js 第一行，maxQueue 被钉死在 128。上游调用方配合指数退避，把过载拦截在进程边缘。',
                      },
                      {
                        type: 'paragraph',
                        text: '这条硬边界牺牲了短时排队弹性，换来高峰期稳定的内存水位与可预测的恢复时间。',
                      },
                    ]
                  : [
                      {
                        type: 'paragraph',
                        text: '这不是简单的数字，而是架构选择——把镜头拉远看，maxQueue 等于 128。',
                      },
                    ],
                evidencePaths: ['src/scheduler.js'],
                evidenceCommits: [],
              }
          return (async function* () {
            yield { type: 'text-delta', delta: JSON.stringify(storyPayload) }
            yield {
              type: 'finish',
              reason: { kind: 'stop' },
              usage: { inputTokens: 900, outputTokens: 450, totalTokens: 1350 },
            }
          })()
        }

        if (req.purpose === 'prism-gazette-chief-editor') {
          const prevRounds = v3ReviewRoundsByStory.get(storyKey) || 0
          const curRound = prevRounds + 1
          v3ReviewRoundsByStory.set(storyKey, curRound)
          // Lead bounces back on round 1 (with needMoreReporting:true) and approves on round 2;
          // Column approves immediately on round 1.
          const reviewObj =
            storyKey === 'lead' && curRound === 1
              ? {
                  verdict: 'revise',
                  scores: {
                    centralQuestionClarity: 4,
                    narrativeCoherence: 3,
                    concreteImpression: 3,
                    antiSlopCleanliness: 2,
                    visualEvidenceAlignment: 4,
                  },
                  needMoreReporting: true,
                  followUpQuestions: ['请回目录核实上游在队列满 128 时的重试策略'],
                  revisionDirectives: ['清除首段「不是…而是…」与「把镜头拉远」AI 腔', '补入上游退避证据与取舍代价'],
                  summary: '初稿 AI 味偏重且缺上游重试证据，退回补查重修。',
                }
              : {
                  verdict: 'approve',
                  scores: {
                    centralQuestionClarity: 5,
                    narrativeCoherence: 5,
                    concreteImpression: 5,
                    antiSlopCleanliness: 5,
                    visualEvidenceAlignment: 4,
                  },
                  needMoreReporting: false,
                  followUpQuestions: [],
                  revisionDirectives: [],
                  summary:
                    storyKey === 'lead' ? '精修版清零 AI 腔并补齐反压证据，准予发刊。' : '专栏叙事凝练，一审过关。',
                }
          return (async function* () {
            yield { type: 'text-delta', delta: JSON.stringify(reviewObj) }
            yield {
              type: 'finish',
              reason: { kind: 'stop' },
              usage: { inputTokens: 500, outputTokens: 180, totalTokens: 680 },
            }
          })()
        }

        return (async function* () {
          yield { type: 'text-delta', delta: '{}' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    }),
  })

  // 8a. Deep Stage 1 Editor Scout uses readonly agent by default & returns centralQuestion + coherenceScope
  const v3PitchRes = await v3Svc.generate({
    path: v3Dir,
    lensId: 'gazette',
    mode: 'pitch',
    includeGit: false,
  })
  eq(v3PitchRes.ok, true, 'V3 deep pitch succeeds via active readonly scout')
  eq(v3PitchRes.topics.length, 2, 'V3 scout proposes 2 distinct topics')
  ok(
    'V3 scout prompt forbids .env/secret reading and includes rootPath',
    v3AgentPrompts[0] && v3AgentPrompts[0].text.includes('.env') && v3AgentPrompts[0].text.includes(v3Dir),
  )
  eq(
    v3PitchRes.topics[0].centralQuestion,
    '为什么队列上限设为 128 而不是动态扩容？',
    'V3 pitch forwards centralQuestion',
  )

  // 8b. Deep Stage 2 Publish runs Lead + Column IN PARALLEL, bounces Lead back to Reporter+Writer (round 1 -> approve round 2)
  const v3PubRes = await v3Svc.generate({
    path: v3Dir,
    lensId: 'gazette',
    mode: 'publish',
    voiceStyle: 'engblog',
    includeGit: false,
    approvedTopics: v3PitchRes.topics,
  })
  eq(v3PubRes.ok, true, 'V3 deep parallel newsroom publish succeeds')
  ok('Lead and Column writers ran concurrently in parallel', v3MaxParallelWriters >= 2)
  eq(v3LeadFollowUpSeen, true, 'Chief Editor needMoreReporting triggered targeted Reporter follow-up')
  eq(v3ReviewRoundsByStory.get('lead'), 2, 'Lead completed 2 review rounds (revise -> rewrite -> approve)')
  eq(v3ReviewRoundsByStory.get('col1'), 1, 'Column approved on round 1')
  const v3Lead = v3PubRes.issues[0].payload.leadStory
  eq(
    v3Lead.headline,
    '钉死 128：调度器用硬上限换内存确定性（精修版）',
    'Final persisted Lead Story is the Chief-Editor-approved rewrite',
  )
  eq(v3Lead.editorialNotes.rounds, 2, 'Persisted leadStory.editorialNotes records rounds=2')
  eq(v3Lead.editorialNotes.verdict, 'approve', 'Persisted leadStory.editorialNotes records verdict=approve')
  ok(
    'Persisted leadStory.editorialNotes preserves revisionSummary & investigatedSources',
    v3Lead.editorialNotes.revisionSummary.includes('准予发刊') &&
      v3Lead.editorialNotes.investigatedSources.includes('src/scheduler.js'),
  )
  eq(v3PubRes.issues[0].payload.columns.length, 1, 'Column story assembled alongside Lead')
  eq(v3PubRes.issues[0].payload.columns[0].editorialNotes.rounds, 1, 'Column editorialNotes records rounds=1')
  const v3Usage = await v3Svc.updateConfig({ op: 'listUsageLogs', path: v3Dir, lensId: 'gazette' })
  ok('All newsroom steps logged real token usage into ledger', v3Usage.rows.length >= 6)

  // 8c. Partial-success isolation (Column fails -> Lead still publishes cleanly with warning) + Reporter timeout degradation
  v3FailColumn = true
  v3AgentScenario = 'timeout'
  v3ReviewRoundsByStory.clear()
  const v3DegradedRes = await v3Svc.generate({
    path: v3Dir,
    lensId: 'gazette',
    mode: 'publish',
    reprintCurrent: true,
    voiceStyle: 'engblog',
    includeGit: false,
    approvedTopics: v3PitchRes.topics,
  })
  eq(v3DegradedRes.ok, true, 'Reporter timeout degrades gracefully and Column crash does not ruin Lead Story')
  eq(v3DegradedRes.issues[0].payload.columns.length, 0, 'Failed column isolated cleanly')
  ok(
    'Degraded notice attached to editorialNotes when Reporter times out',
    Boolean(v3DegradedRes.issues[0].payload.leadStory.editorialNotes.degradedNotice),
  )
  ok(
    'Warning recorded for skipped failed column',
    v3DegradedRes.warnings.some((w) => w.includes('指标采集') || w.includes('专栏')),
  )

  // 8d. V3 pro-review regressions:
  // - Critical #1: excludedPaths & sensitive files never leak into pitch/publish prompts, fileEligibilityMap, or renderFigure
  // - Important #6: failed column's file (src/metrics.js) is NOT locked in gazette_reported_sources
  const secDir = path.join(tmpRoot, 'v3-sec-repo')
  await fsp.mkdir(path.join(secDir, 'src'), { recursive: true })
  await fsp.mkdir(path.join(secDir, 'private'), { recursive: true })
  await fsp.writeFile(path.join(secDir, 'src', 'public.js'), 'export const pub = 1\n', 'utf8')
  await fsp.writeFile(path.join(secDir, 'src', 'col-fail.js'), 'export const fail = 2\n', 'utf8')
  await fsp.writeFile(path.join(secDir, 'src', 'other1.js'), 'export const o1 = 3\n', 'utf8')
  await fsp.writeFile(path.join(secDir, 'src', 'other2.js'), 'export const o2 = 4\n', 'utf8')
  await fsp.writeFile(path.join(secDir, 'private', 'excluded-note.md'), '# Excluded Secret Note', 'utf8')
  await fsp.writeFile(path.join(secDir, 'private', 'excluded-deck.pdf'), Buffer.alloc(8192, 0x25))
  await fsp.writeFile(path.join(secDir, 'secret-photo.png'), Buffer.alloc(8192, 0x89))
  await fsp.writeFile(path.join(secDir, 'config-credentials.json'), '{"apiKey":"top-secret"}', 'utf8')
  await fsp.writeFile(path.join(secDir, '.env'), 'DB_PASS=supersecret\n', 'utf8')

  const secCapturedPrompts = []
  let secFailCol = true
  const secSvc = createPrismService({
    dataDir: path.join(tmpRoot, 'v3-sec-data'),
    getCacheDir: async () => path.join(tmpRoot, 'v3-sec-cache'),
    isActive: () => true,
    renderPdfPreview: async () => ({
      mime: 'image/png',
      bytes: Buffer.from('PDFPNG').toString('base64'),
      pages: 2,
      page: 1,
      width: 600,
      height: 800,
    }),
    llm: () => ({
      async stream(req) {
        secCapturedPrompts.push({
          purpose: req.purpose,
          sys: req.messages[0].content[0].text,
          usr: req.messages[1].content[0].text,
        })
        if (req.purpose === 'prism-gazette-pitch') {
          return (async function* () {
            yield {
              type: 'text-delta',
              delta: JSON.stringify({
                mastheadTitle: '《安全专刊》',
                topics: [
                  {
                    id: 's1',
                    title: '公开模块调查',
                    centralQuestion: '核心机制？',
                    filePaths: ['src/public.js', 'private/excluded-note.md', '.env'],
                  },
                  { id: 's2', title: '失败专栏测试', centralQuestion: '失败处理？', filePaths: ['src/col-fail.js'] },
                ],
              }),
            }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        }
        if (req.purpose === 'prism-gazette-reporter') {
          return (async function* () {
            yield {
              type: 'text-delta',
              delta: JSON.stringify({
                centralQuestion: '核心机制？',
                keyFindings: ['公开模块稳定'],
                concreteEvidence: [{ source: 'src/public.js', fact: 'pub = 1' }],
                investigatedFiles: ['src/public.js', '.env', '../../escape.txt'],
              }),
            }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        }
        if (req.purpose === 'prism-gazette-writer') {
          if (secFailCol && req.messages[0].content[0].text.includes('【本篇主题】失败专栏测试')) {
            throw new Error('forced column failure')
          }
          return (async function* () {
            yield {
              type: 'text-delta',
              delta: JSON.stringify({
                kicker: '安全',
                headline: '公开模块正常成稿',
                blocks: [{ type: 'paragraph', text: '仅基于公开模块展开。' }],
                evidencePaths: ['src/public.js'],
              }),
            }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        }
        return (async function* () {
          yield {
            type: 'text-delta',
            delta: JSON.stringify({
              verdict: 'approve',
              scores: {
                centralQuestionClarity: 5,
                narrativeCoherence: 5,
                concreteImpression: 5,
                antiSlopCleanliness: 5,
                visualEvidenceAlignment: 5,
              },
              summary: '合规通过',
            }),
          }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    }),
  })

  await secSvc.updateConfig({
    op: 'saveFolder',
    path: secDir,
    config: { excludedPaths: ['private'], modelSpec: 'deepseek::deepseek-chat' },
  })
  const secPitch = await secSvc.generate({ path: secDir, lensId: 'gazette', mode: 'pitch', includeGit: false })
  eq(secPitch.ok, true, 'security pitch succeeds')
  eq(
    secPitch.fileEligibilityMap['config-credentials.json'] &&
      secPitch.fileEligibilityMap['config-credentials.json'].eligible,
    false,
    'fileEligibilityMap marks sensitive credentials file ineligible',
  )
  eq(
    secPitch.pressPhotoCandidates.some((p) => p.relPath === 'secret-photo.png'),
    false,
    'pitch pressPhotoCandidates excludes sensitive secret-photo.png',
  )
  eq(secPitch.topics[0].filePaths, ['src/public.js'], 'pitch guard rejects excluded private/ file and .env')
  ok(
    'scout prompt compact tree omits .env and excluded private/ files',
    !secCapturedPrompts[0].usr.includes('.env') && !secCapturedPrompts[0].usr.includes('excluded-note.md'),
  )

  const secPub = await secSvc.generate({
    path: secDir,
    lensId: 'gazette',
    mode: 'publish',
    includeGit: false,
    approvedTopics: [
      { id: 's1', title: '公开模块调查', filePaths: ['src/public.js', 'private/excluded-note.md'] },
      { id: 's2', title: '失败专栏测试', filePaths: ['src/col-fail.js'] },
    ],
  })
  eq(secPub.ok, true, 'security publish succeeds with Lead even when Column fails')
  const pubPromptsText = secCapturedPrompts
    .slice(1)
    .map((p) => p.usr)
    .join('\n')
  ok(
    'publish prompts NEVER include excluded private/ files or sensitive secret-photo.png / excluded-deck.pdf',
    !pubPromptsText.includes('excluded-note.md') &&
      !pubPromptsText.includes('excluded-deck.pdf') &&
      !pubPromptsText.includes('secret-photo.png') &&
      !pubPromptsText.includes('DB_PASS'),
  )
  eq(
    secPub.issues[0].payload.leadStory.editorialNotes.investigatedSources,
    ['src/public.js'],
    'editorialNotes.investigatedSources drops .env and ../../escape.txt',
  )

  // Important #6: src/col-fail.js must NOT be locked as reported since its column failed!
  const secStateAfter = await secSvc.getState({ path: secDir })
  ok(
    'failed column file src/col-fail.js keeps freshFileCount >= 1 (not locked as reported)',
    secStateAfter.gazette.freshFileCount >= 1,
  )
  const secRepitch = await secSvc.generate({ path: secDir, lensId: 'gazette', mode: 'pitch', includeGit: false })
  eq(
    secRepitch.fileEligibilityMap['src/col-fail.js'] && secRepitch.fileEligibilityMap['src/col-fail.js'].lockedOldNews,
    false,
    'failed column file src/col-fail.js is NOT lockedOldNews on next pitch',
  )

  // Critical #1: renderFigure rejects both excludedPaths PDF and sensitive image!
  const figExcluded = await secSvc.updateConfig({
    op: 'renderFigure',
    path: secDir,
    lensId: 'gazette',
    relPath: 'private/excluded-deck.pdf',
    page: 1,
  })
  eq(figExcluded.ok, false, 'renderFigure rejects file inside excludedPaths (private/excluded-deck.pdf)')
  const figSensitive = await secSvc.updateConfig({
    op: 'renderFigure',
    path: secDir,
    lensId: 'gazette',
    relPath: 'secret-photo.png',
  })
  eq(figSensitive.ok, false, 'renderFigure rejects sensitive image (secret-photo.png)')

  await secSvc.dispose()

  // 9. Gazette V4: Commit-Scoped Edition, Full Multi-File Diffs, Verbatim Code Hydration,
  //    Independent Read-Only Fact-Checker Blocker Rewrite, 8-item Sidebar Briefs & Selective Commit Tracking
  const v4Dir = path.join(tmpRoot, 'v4-commit-repo')
  await fsp.mkdir(path.join(v4Dir, 'lib'), { recursive: true })
  await fsp.mkdir(path.join(v4Dir, 'docs', 'dev'), { recursive: true })
  const runGit = (args) =>
    execFileSync('git', args, {
      cwd: v4Dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
  runGit(['init'])
  runGit(['config', 'user.name', 'DSH Test'])
  runGit(['config', 'user.email', 'test@dsh.local'])

  await fsp.writeFile(
    path.join(v4Dir, 'lib', 'router.js'),
    'export function route(url) {\n  return url.startsWith("/api/")\n}\n',
    'utf8',
  )
  await fsp.writeFile(path.join(v4Dir, 'lib', 'cache.js'), 'export const ttlMs = 1000\n', 'utf8')
  await fsp.writeFile(path.join(v4Dir, 'lib', 'minor-util.js'), 'export const ver = 1\n', 'utf8')
  await fsp.writeFile(
    path.join(v4Dir, 'docs', 'dev', 'pitfalls.md'),
    '# Pitfalls\n#33 prefix trailing slash fails\n',
    'utf8',
  )
  await fsp.writeFile(path.join(v4Dir, 'package-lock.json'), '{"lockfileVersion":3}\n', 'utf8')
  runGit(['add', '.'])
  runGit(['commit', '-m', 'feat: initial commit'])
  const shaC1 = runGit(['rev-parse', 'HEAD'])

  await fsp.writeFile(path.join(v4Dir, 'lib', 'cache.js'), 'export const ttlMs = 2000\n', 'utf8')
  runGit(['add', '.'])
  runGit(['commit', '-m', 'chore: bump cache ttl'])
  const shaC2 = runGit(['rev-parse', 'HEAD'])

  await fsp.writeFile(
    path.join(v4Dir, 'lib', 'router.js'),
    [
      'export const EXACT_ROUTES = ["/api/a", "/api/b"]',
      'export function route(url) {',
      '  const pathname = new URL(url, "http://localhost").pathname',
      '  return EXACT_ROUTES.includes(pathname)',
      '}',
      '',
    ].join('\n'),
    'utf8',
  )
  await fsp.writeFile(
    path.join(v4Dir, 'lib', 'cache.js'),
    'export const ttlMs = 5000\nexport const etagUnit = "ms"\n',
    'utf8',
  )
  await fsp.writeFile(path.join(v4Dir, 'lib', 'minor-util.js'), 'export const ver = 2\n', 'utf8')
  await fsp.writeFile(path.join(v4Dir, 'package-lock.json'), '{"lockfileVersion":3,"rev":2}\n', 'utf8')
  runGit(['add', '.'])
  runGit(['commit', '-m', 'fix: exact routes and ms cache etag'])
  const shaC3 = runGit(['rev-parse', 'HEAD'])

  const v4Captured = []
  let v4FactRound = 0
  let v4WriterRound = 0
  let v4AgentSeq = 0
  const v4AgentMap = new Map()
  const v4FactRoundBySid = new Map()

  const v4Controller = {
    async modelCatalog() {
      return {
        default: { provider: 'deepseek', model: 'deepseek-chat' },
        groups: [{ id: 'deepseek', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] }],
      }
    },
    async create() {
      v4AgentSeq += 1
      return { sessionId: `v4-sess-${v4AgentSeq}` }
    },
    async selectModel() {},
    async prompt({ sessionId, content }) {
      const txt = String((content && content[0] && content[0].text) || '')
      v4AgentMap.set(sessionId, txt)
      if (txt.includes('独立事实核查官（Fact-Checker）')) {
        v4FactRound += 1
        v4FactRoundBySid.set(sessionId, v4FactRound)
      }
      v4Captured.push({ channel: 'agent-readonly', text: txt })
    },
    async state() {
      return { running: false, status: 'idle' }
    },
    async projections() {
      return { values: { tokenUsage: { uncachedInputTokens: 400, cacheReadTokens: 0, outputTokens: 180 } } }
    },
    async events({ address }) {
      const sid = address && address.sessionId
      const txt = v4AgentMap.get(sid) || ''
      let reply
      if (txt.includes('Commit 专刊选题侦察')) {
        reply = {
          mastheadTitle: '《提交专刊报》',
          recommendedVoice: 'engblog',
          topics: [
            {
              id: 'v4-t1',
              title: 'exact 路由替代 trailing-slash prefix 的根因调查',
              angle: '拆解 router.js 与 cache.js 的同步修复',
              centralQuestion: '为什么要从 prefix 改为 exact 路由？',
              coherenceScope: '聚焦 router.js 与 cache.js 两个核心文件',
              narrativeStance: 'independent',
              filePaths: ['lib/router.js', 'lib/cache.js'],
              commitHashes: [shaC3],
            },
          ],
          briefCandidates: [],
        }
      } else if (txt.includes('独立事实核查官（Fact-Checker）')) {
        const sidRound = v4FactRoundBySid.get(sid) || 1
        reply =
          sidRound === 1
            ? {
                verdict: 'revise',
                summary: '检出 1 处时间单位硬伤：把毫秒写成整秒。',
                blockers: [
                  {
                    dimension: 'unitsAndNumbers',
                    claim: 'ttlMs 为 5000 秒',
                    reality: 'lib/cache.js L1 定义 ttlMs = 5000 且单位为毫秒 (ms)',
                    fixInstruction: '将 5000 秒修正为 5000 毫秒',
                  },
                ],
                warnings: [],
                checkedClaims: [
                  { claim: 'ttlMs 为 5000 秒', status: 'refuted', source: 'lib/cache.js:L1' },
                  { claim: 'EXACT_ROUTES 包含 2 条精确路径', status: 'verified', source: 'lib/router.js:L1' },
                ],
              }
            : {
                verdict: 'approve',
                summary: '第 2 轮复核通过：单位与源码逐行一致。',
                blockers: [],
                warnings: [],
                checkedClaims: [
                  { claim: 'ttlMs = 5000 毫秒', status: 'corrected', source: 'lib/cache.js:L1' },
                  { claim: 'EXACT_ROUTES 包含 2 条精确路径', status: 'verified', source: 'lib/router.js:L1' },
                ],
              }
      } else {
        reply = {
          centralQuestion: '为什么要从 prefix 改为 exact 路由？',
          coreTension: '前缀路由排序陷阱与精确白名单契约的取舍',
          openingHook: 'pitfalls #33 记录了尾斜杠 prefix 404 故障。',
          keyFindings: ['router.js 改为 EXACT_ROUTES 精确匹配', 'cache.js ttlMs 设为 5000 ms'],
          concreteEvidence: [
            { source: 'lib/router.js', fact: 'L1-L5 使用 EXACT_ROUTES.includes(pathname)' },
            { source: 'lib/cache.js', fact: 'L1 ttlMs = 5000, etagUnit = "ms"' },
          ],
          backgroundContext: '对照 docs/dev/pitfalls.md #33 根因。',
          limitationsOrCosts: '新增路由需维护白名单数组。',
          investigatedFiles: ['lib/router.js', 'lib/cache.js', 'docs/dev/pitfalls.md'],
          investigatedCommits: [shaC3],
        }
      }
      return {
        records: [
          {
            event: {
              type: 'assistant/message',
              data: { message: { content: [{ type: 'text', text: JSON.stringify(reply) }] } },
            },
          },
        ],
      }
    },
  }

  const v4Svc = createPrismService({
    dataDir: path.join(tmpRoot, 'v4-data'),
    getCacheDir: async () => path.join(tmpRoot, 'v4-cache'),
    isActive: () => true,
    internalWorkspaces: fakeInternalWs,
    modelController: () => ({ catalog: () => v4Controller.modelCatalog() }),
    sessionController: () => v4Controller,
    sessionPersistence: () => ({ async flush() {} }),
    agentPollMs: 5,
    llm: () => ({
      async stream(req) {
        const sys = String(req.messages[0].content[0].text || '')
        const usr = String(req.messages[1].content[0].text || '')
        v4Captured.push({ channel: 'llm.stream', purpose: req.purpose, sys, usr })
        if (req.purpose === 'prism-gazette-writer') {
          v4WriterRound += 1
          const story =
            v4WriterRound === 1
              ? {
                  kicker: '工程深潜',
                  headline: '从 prefix 到 exact：两条精确路由堵住 404',
                  deck: '查看 [[diff:lib/router.js@' + shaC3.slice(0, 7) + '#L1-L5|exact 路由]]。',
                  blocks: [
                    {
                      type: 'paragraph',
                      text:
                        '本次在 [[diff:lib/router.js@' +
                        shaC3.slice(0, 7) +
                        '#L1-L5|路由白名单]] 改用精确路径，并把 ttlMs 设为 5000 秒。',
                    },
                    {
                      type: 'code',
                      path: 'lib/router.js',
                      startLine: 1,
                      endLine: 4,
                      lang: 'js',
                      snippet: '// MODEL PARAPHRASED FAKE CODE MUST BE OVERWRITTEN BY HOST',
                      highlightLines: [1, 4],
                      caption: '精确路由实现',
                    },
                  ],
                  evidencePaths: ['lib/router.js', 'lib/cache.js'],
                  evidenceCommits: [shaC3],
                }
              : {
                  kicker: '工程深潜',
                  headline: '从 prefix 到 exact：两条精确路由堵住 404',
                  deck: '查看 [[diff:lib/router.js@' + shaC3.slice(0, 7) + '#L1-L5|exact 路由]]。',
                  blocks: [
                    {
                      type: 'paragraph',
                      text:
                        '本次在 [[diff:lib/router.js@' +
                        shaC3.slice(0, 7) +
                        '#L1-L5|路由白名单]] 改用精确路径，并把 ttlMs 修正为 5000 毫秒。',
                    },
                    {
                      type: 'code',
                      path: 'lib/router.js',
                      startLine: 1,
                      endLine: 4,
                      lang: 'js',
                      snippet: '// STILL PARAPHRASED — HOST MUST HYDRATE VERBATIM AGAIN',
                      highlightLines: [1, 4],
                      caption: '精确路由实现',
                    },
                  ],
                  evidencePaths: ['lib/router.js', 'lib/cache.js'],
                  evidenceCommits: [shaC3],
                }
          return (async function* () {
            yield { type: 'text-delta', delta: JSON.stringify(story) }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        }
        // Chief Editor approves immediately on round 1 -> proves Fact-Checker ALONE triggers rewrite!
        return (async function* () {
          yield {
            type: 'text-delta',
            delta: JSON.stringify({
              verdict: 'approve',
              scores: {
                centralQuestionClarity: 5,
                narrativeCoherence: 5,
                concreteImpression: 5,
                antiSlopCleanliness: 5,
                visualEvidenceAlignment: 5,
              },
              summary: '文风流畅，可读性达标。',
            }),
          }
          yield { type: 'finish', reason: { kind: 'stop' } }
        })()
      },
    }),
  })

  // 9a. getState exposes isGitRepo + all 3 freshCommits at 0 tokens for 0-Token Commit Scope Picker
  const v4StateBefore = await v4Svc.getState({ path: v4Dir })
  eq(v4StateBefore.gazette.isGitRepo, true, 'V4 getState reports isGitRepo=true')
  eq(v4StateBefore.gazette.freshCommits.length, 3, 'V4 getState exposes all 3 unreported commits for scope picker')

  // 9b. Pitch scoped to ONLY C3 includes full commit manifest, pitfalls clue & separates package-lock.json
  const v4Pitch = await v4Svc.generate({
    path: v4Dir,
    lensId: 'gazette',
    mode: 'pitch',
    selectionMode: 'commits',
    selectedCommits: [shaC3],
  })
  eq(v4Pitch.ok, true, 'V4 commit-scoped pitch succeeds')
  eq(v4Pitch.selectionMode, 'commits', 'V4 pitch returns selectionMode=commits')
  eq(v4Pitch.selectedCommits, [shaC3], 'V4 pitch returns selectedCommits=[C3]')
  ok(
    'V4 pitch prompt passes full handwritten manifest (router.js, cache.js, minor-util.js), generated summary & pitfalls.md clue',
    v4Captured[0] &&
      v4Captured[0].text.includes('lib/router.js') &&
      v4Captured[0].text.includes('lib/cache.js') &&
      v4Captured[0].text.includes('lib/minor-util.js') &&
      v4Captured[0].text.includes('package-lock.json') &&
      v4Captured[0].text.includes('docs/dev/pitfalls.md'),
  )

  // 9c. Publish fetches per-file diffs for ALL bound files, hydrates code verbatim, runs Fact-Checker rewrite,
  //     puts uncovered minor-util.js into sidebar briefs, and ONLY marks C3 reported!
  const v4Pub = await v4Svc.generate({
    path: v4Dir,
    lensId: 'gazette',
    mode: 'publish',
    selectionMode: 'commits',
    selectedCommits: [shaC3],
    approvedTopics: v4Pitch.topics,
    briefCandidates: v4Pitch.briefCandidates,
  })
  eq(v4Pub.ok, true, 'V4 commit-scoped publish succeeds')
  const v4IssuePayload = v4Pub.issues[0].payload
  const v4CodeBlk = v4IssuePayload.leadStory.blocks.find((b) => b.type === 'code')
  ok(
    'V4 Host verbatim code hydration overwrites paraphrased snippet with exact router.js L1-L4 source',
    Boolean(
      v4CodeBlk &&
      v4CodeBlk.verifiedSource === true &&
      v4CodeBlk.startLine === 1 &&
      v4CodeBlk.endLine === 4 &&
      v4CodeBlk.snippet.includes('EXACT_ROUTES') &&
      !v4CodeBlk.snippet.includes('PARAPHRASED'),
    ),
  )
  eq(v4FactRound, 2, 'Fact-Checker blocker alone triggered rewrite even though Chief Editor approved Round 1')
  eq(v4WriterRound, 2, 'Writer rewrote story to fix Fact-Checker unit blocker (5000 秒 -> 5000 毫秒)')
  ok(
    'Final story reflects Fact-Checker fix & persists factCheckNotes',
    v4IssuePayload.leadStory.blocks[0].text.includes('5000 毫秒') &&
      v4IssuePayload.leadStory.factCheckNotes &&
      v4IssuePayload.leadStory.factCheckNotes.verdict === 'approve' &&
      v4IssuePayload.leadStory.factCheckNotes.resolvedBlockers.length >= 1,
  )
  const reporterPromptTxt =
    (v4Captured.find((c) => c.channel === 'agent-readonly' && c.text.includes('本篇采访委托单')) || {}).text || ''
  ok(
    'Reporter receives per-file diffs for BOTH lib/router.js AND lib/cache.js (not just filePaths[0]!)',
    reporterPromptTxt.includes('## DIFF: lib/router.js') && reporterPromptTxt.includes('## DIFF: lib/cache.js'),
  )
  ok(
    'Uncovered handwritten file lib/minor-util.js automatically placed into clickable sidebar briefs',
    v4IssuePayload.briefs.some((b) => (b.evidencePaths || []).includes('lib/minor-util.js')),
  )
  eq(v4IssuePayload.selectionMode, 'commits', 'Persisted issue stores selectionMode=commits')
  eq(v4IssuePayload.selectedCommits, [shaC3], 'Persisted issue stores selectedCommits=[C3]')

  // Verify ONLY C3 was marked reported -> C2 and C1 remain in freshCommits for subsequent issues!
  const v4StateAfter = await v4Svc.getState({ path: v4Dir })
  const remainingHashes = v4StateAfter.gazette.freshCommits.map((c) => c.hash)
  eq(remainingHashes.includes(shaC3), false, 'Selected commit C3 is marked reported')
  eq(remainingHashes.includes(shaC2), true, 'Unselected commit C2 remains fresh for next issue')
  eq(remainingHashes.includes(shaC1), true, 'Unselected commit C1 remains fresh for next issue')

  await v4Svc.dispose()

  // 10. Async Gazette Job Runner, Progressive Per-Story Partial Saves, `activeRun` Reattach & Result Cache
  const asyncDir = path.join(tmpRoot, 'v5-async-progressive')
  await fsp.mkdir(path.join(asyncDir, 'src'), { recursive: true })
  await fsp.writeFile(path.join(asyncDir, 'src', 'lead.js'), 'export const leadVal = 42\n', 'utf8')
  await fsp.writeFile(path.join(asyncDir, 'src', 'col.js'), 'export const colVal = 99\n', 'utf8')

  let releaseLeadWriter = null
  const leadWriterGate = new Promise((resolve) => {
    releaseLeadWriter = resolve
  })
  let asyncAgentSeq = 0
  const asyncPromptBySid = new Map()
  const asyncController = {
    async modelCatalog() {
      return {
        default: { provider: 'deepseek', model: 'deepseek-chat' },
        groups: [{ id: 'deepseek', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] }],
      }
    },
    async create() {
      asyncAgentSeq += 1
      return { sessionId: `async-sess-${asyncAgentSeq}` }
    },
    async selectModel() {},
    async prompt({ sessionId, content }) {
      asyncPromptBySid.set(sessionId, String((content && content[0] && content[0].text) || ''))
    },
    async state() {
      return { running: false, status: 'idle' }
    },
    async projections() {
      return { values: { tokenUsage: { uncachedInputTokens: 200, cacheReadTokens: 0, outputTokens: 120 } } }
    },
    async events({ address }) {
      const txt = asyncPromptBySid.get(address && address.sessionId) || ''
      const isFact = txt.includes('独立事实核查官（Fact-Checker）')
      const isLeadRep = txt.includes('头版头条选题')
      const reply = isFact
        ? { verdict: 'approve', summary: '核查通过。', blockers: [], warnings: [], checkedClaims: [] }
        : {
            centralQuestion: isLeadRep ? 'Lead 为什么是 42？' : 'Col 为什么是 99？',
            coreTension: '异步并发与逐篇落盘验证',
            investigatedFiles: [isLeadRep ? 'src/lead.js' : 'src/col.js'],
            concreteEvidence: [
              {
                fact: isLeadRep ? 'leadVal = 42' : 'colVal = 99',
                source: isLeadRep ? 'src/lead.js' : 'src/col.js',
              },
            ],
            narrativeArcSuggestion: 'diagnostic',
            quotesOrHighlights: [],
          }
      return {
        records: [
          {
            event: {
              type: 'assistant/message',
              data: { message: { content: [{ type: 'text', text: JSON.stringify(reply) }] } },
            },
          },
        ],
      }
    },
    async delete() {},
  }
  const asyncSvc = createPrismService({
    dataDir: path.join(tmpRoot, 'v5-async-data'),
    getCacheDir: async () => path.join(tmpRoot, 'v5-async-cache'),
    isActive: () => true,
    internalWorkspaces: fakeInternalWs,
    modelController: () => ({ catalog: () => asyncController.modelCatalog() }),
    sessionController: () => asyncController,
    sessionPersistence: () => ({ async flush() {} }),
    agentPollMs: 5,
    llm: () => ({
      async stream(req) {
        const usr = String((req.messages && req.messages[1] && req.messages[1].content[0].text) || '')
        let outObj
        if (req.purpose === 'prism-gazette-chief-editor') {
          outObj = {
            verdict: 'approve',
            scores: { accuracy: 9, depth: 9, freshness: 9, styleFit: 9 },
            needMoreReporting: false,
            followUpQuestions: [],
            revisionDirectives: [],
            summary: '终审通过。',
          }
        } else {
          const isLeadStory = usr.includes('标题方向：头版头条选题')
          if (isLeadStory) {
            await leadWriterGate
          }
          outObj = isLeadStory
            ? {
                kicker: '头版头条',
                headline: '后完成但稳居头条的正文',
                deck: '验证后完成的头条会原地替换占位卡片，不乱位。',
                narrativeStance: 'independent',
                blocks: [{ type: 'paragraph', text: '头条文章验证 src/lead.js 导出的 leadVal 为 42。' }],
                evidencePaths: ['src/lead.js'],
              }
            : {
                kicker: '专栏 #1',
                headline: '先完成即可先读的专栏',
                deck: '验证专栏先完成时立即落盘可读，不抢占头条槽位。',
                narrativeStance: 'independent',
                blocks: [{ type: 'paragraph', text: '专栏文章验证 src/col.js 导出的 colVal 为 99。' }],
                evidencePaths: ['src/col.js'],
              }
        }
        const text = JSON.stringify(outObj)
        return (async function* () {
          yield { type: 'text-delta', delta: text }
          yield { type: 'finish', usage: { inputTokens: 120, outputTokens: 80, totalTokens: 200 } }
        })()
      },
    }),
  })

  const acceptedRes = await asyncSvc.generate({
    path: asyncDir,
    lensId: 'gazette',
    mode: 'publish',
    async: true,
    mastheadTitle: '《异步渐进专刊》',
    approvedTopics: [
      { id: 'at-lead', title: '头版头条选题', angle: '分析 lead.js', filePaths: ['src/lead.js'], commitHashes: [] },
      { id: 'at-col', title: '专栏优先选题', angle: '分析 col.js', filePaths: ['src/col.js'], commitHashes: [] },
    ],
  })
  eq(acceptedRes.ok, true, 'Async generate returns ok:true immediately')
  eq(acceptedRes.accepted, true, 'Async generate returns accepted:true without waiting for slow stories')
  ok('Async generate returns a non-empty runId', Boolean(acceptedRes.runId))

  // Poll generateStatus until Column #1 finishes & writes the progressive partial issue while Lead is still blocked
  let partialStatus = null
  for (let i = 0; i < 120; i += 1) {
    const st = await asyncSvc.updateConfig({
      op: 'generateStatus',
      path: asyncDir,
      lensId: 'gazette',
      runId: acceptedRes.runId,
    })
    if (st && st.active && st.progress && Number(st.progress.partialRevision) >= 1) {
      partialStatus = st
      break
    }
    await new Promise((r) => setTimeout(r, 15))
  }
  ok(
    'Mid-run generateStatus exposes partialRevision>=1, completedStoryCount=1 & completedStoryEvents for column-1',
    Boolean(
      partialStatus &&
      partialStatus.status === 'running' &&
      partialStatus.progress.completedStoryCount === 1 &&
      partialStatus.progress.totalStoryCount === 2 &&
      partialStatus.progress.storyStatuses.length === 2 &&
      partialStatus.progress.completedStoryEvents.some((e) => e.slot === 'column-1'),
    ),
  )

  // Check getState mid-flight: exposes activeRun AND progressive partial issue with true slots & ZERO premature locks!
  const midState = await asyncSvc.getState({ path: asyncDir })
  eq(
    midState.gazette && midState.gazette.activeRun && midState.gazette.activeRun.runId,
    acceptedRes.runId,
    'prismState exposes activeRun while Gazette job is in-flight for window reopen auto-reattach',
  )
  const partialIssue = midState.gazette && midState.gazette.currentIssue
  ok(
    'Partial issue is already persisted with inProgress=true, pending Lead slot, and readable Column #1',
    Boolean(
      partialIssue &&
      partialIssue.payload &&
      partialIssue.payload.inProgress === true &&
      partialIssue.payload.leadStory &&
      partialIssue.payload.leadStory.pending === true &&
      partialIssue.payload.columns &&
      partialIssue.payload.columns[0] &&
      !partialIssue.payload.columns[0].pending &&
      partialIssue.payload.columns[0].headline === '先完成即可先读的专栏',
    ),
  )
  eq(
    midState.gazette && midState.gazette.freshFileCount,
    2,
    'Progressive partial save does NOT prematurely lock reportedFiles (both files remain fresh until edition settles)',
  )

  // Now release Lead writer and wait for terminal completion in completedRuns cache
  releaseLeadWriter()
  let finalStatus = null
  for (let i = 0; i < 120; i += 1) {
    const st = await asyncSvc.updateConfig({
      op: 'generateStatus',
      path: asyncDir,
      lensId: 'gazette',
      runId: acceptedRes.runId,
    })
    if (st && st.active === false && st.status === 'done') {
      finalStatus = st
      break
    }
    await new Promise((r) => setTimeout(r, 15))
  }
  ok(
    'Terminal generateStatus returns cached done result with same issue id and both completed stories',
    Boolean(
      finalStatus &&
      finalStatus.result &&
      finalStatus.result.ok === true &&
      finalStatus.result.issues[0].id === partialIssue.id &&
      !finalStatus.result.issues[0].payload.inProgress &&
      !finalStatus.result.issues[0].payload.leadStory.pending &&
      finalStatus.result.issues[0].payload.leadStory.headline === '后完成但稳居头条的正文' &&
      finalStatus.result.issues[0].payload.columns[0].headline === '先完成即可先读的专栏',
    ),
  )
  const postAsyncState = await asyncSvc.getState({ path: asyncDir })
  eq(postAsyncState.gazette.activeRun || null, null, 'activeRun clears once async job completes')
  eq(
    postAsyncState.gazette && postAsyncState.gazette.freshFileCount,
    0,
    'reportedFiles are committed after full edition settles (0 fresh files remain)',
  )
  await asyncSvc.dispose()

  await v3Svc.dispose()

  await svc.dispose()
  console.log(`prism-gazette-service unit: ${checks} checks passed`)
} finally {
  try {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  } catch {
    /* Windows temp dir cleanup best-effort so original test errors are never masked */
  }
}
