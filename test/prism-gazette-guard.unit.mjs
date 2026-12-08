// Unit tests for Gazette full-read size guards, code-level cross-issue deduplication,
// anti-padding topic quota pre-management, supplement edition splitter, and gazette v1 Spec Guard.
import { strict as assert } from 'node:assert'

import { GAZETTE_FULL_READ_LIMITS, isFullReadEligible, isPressPhotoCandidate } from '../lib/prism-scanner.js'
import {
  GAZETTE_NARRATIVE_STANCES,
  GAZETTE_SPEC_LIMITS,
  GAZETTE_TONE_STYLES,
  clipAtSentenceBoundary,
  computeGazetteMaterialDossier,
  detectAiStyleWarnings,
  hydrateAndVerifyCodeBlocks,
  isSensitiveRelPath,
  parseInlineDiffTarget,
  partitionTopicsIntoEditions,
  sanitizeInlineDiffTokens,
  sanitizeInteractiveWidgetHtml,
  scoreDossierObject,
  scoreFactCheckObject,
  scoreReviewObject,
  scoreStoryObject,
  validateAndRepairChiefEditorReview,
  validateAndRepairFactCheckResult,
  validateAndRepairGazetteSpec,
  validateAndRepairPitchSpec,
  validateAndRepairReportingDossier,
  validateAndRepairSingleStory,
} from '../lib/prism-lenses/gazette-guard.js'
import {
  GAZETTE_HOUSE_STYLE_RULES,
  GAZETTE_NARRATIVE_ARCS,
  GAZETTE_VOICE_STYLES,
  buildArchetypePitchGuidance,
  buildArchetypePublishGuidance,
  buildChiefEditorReviewPrompt,
  buildReporterDossierPrompt,
  buildSingleStoryWriterPrompt,
  inferDefaultGazetteVoice,
  normalizeGazetteArc,
  normalizeGazetteVoice,
  resolveEffectiveInteractiveWidgets,
} from '../lib/prism-lenses/gazette-styles.js'

let checks = 0
function ok(label, cond) {
  checks += 1
  assert.ok(cond, label)
}
function eq(actual, expected, label) {
  checks += 1
  assert.deepEqual(actual, expected, label)
}

// 1. Full-read size caps (no slicing) & press photo >= 4KB threshold
eq(GAZETTE_FULL_READ_LIMITS.tier1Bytes, 128 * 1024, 'Tier 1 full-read limit is 128 KB')
eq(GAZETTE_FULL_READ_LIMITS.tier2Bytes, 15 * 1024 * 1024, 'Tier 2 full-read limit is 15 MB')
eq(GAZETTE_FULL_READ_LIMITS.tier3Bytes, 10 * 1024 * 1024, 'Tier 3 full-read limit is 10 MB')
eq(GAZETTE_FULL_READ_LIMITS.minPressPhotoBytes, 4 * 1024, 'Press photo minimum size is 4 KB')

eq(isFullReadEligible({ tier: 1, sizeBytes: 120 * 1024, readable: true }).eligible, true, '120KB Tier 1 eligible')
eq(isFullReadEligible({ tier: 1, sizeBytes: 200 * 1024, readable: true }).eligible, false, '200KB Tier 1 rejected')
eq(
  isFullReadEligible({ tier: 2, sizeBytes: 14 * 1024 * 1024, readable: true }).eligible,
  true,
  '14MB Tier 2 PDF eligible',
)
eq(
  isFullReadEligible({ tier: 2, sizeBytes: 16 * 1024 * 1024, readable: true }).eligible,
  false,
  '16MB Tier 2 PPTX rejected',
)
eq(
  isFullReadEligible({ tier: 3, sizeBytes: 8 * 1024 * 1024, readable: true }).eligible,
  true,
  '8MB Tier 3 PNG eligible',
)
eq(
  isFullReadEligible({ tier: 3, sizeBytes: 12 * 1024 * 1024, readable: true }).eligible,
  false,
  '12MB Tier 3 JPG rejected',
)
eq(isFullReadEligible({ tier: 4, sizeBytes: 512, readable: false }).eligible, false, 'Tier 4 binary rejected')

eq(isPressPhotoCandidate({ tier: 3, sizeBytes: 2048, readable: true }), false, '2KB tiny icon rejected as press photo')
eq(
  isPressPhotoCandidate({ tier: 3, sizeBytes: 64 * 1024, readable: true }),
  true,
  '64KB screenshot accepted as press photo',
)

// 2. Built-in editorial enums
eq(
  Object.keys(GAZETTE_NARRATIVE_STANCES),
  ['independent', 'communicative', 'commentary'],
  '3 narrative stances defined',
)
eq(Object.keys(GAZETTE_TONE_STYLES), ['professional', 'accessible', 'relaxed'], '3 tone styles defined')
eq(GAZETTE_SPEC_LIMITS.maxTopicsPerIssue, 4, 'max 4 topics per issue')
eq(GAZETTE_SPEC_LIMITS.schemaVersion, 2, 'gazette spec schemaVersion upgraded to 2')
eq(GAZETTE_SPEC_LIMITS.maxParagraphChars, 1400, 'maxParagraphChars raised to 1400 for V3 deep journalism')
eq(GAZETTE_SPEC_LIMITS.maxBlocksLead, 28, 'maxBlocksLead raised to 28 for V3 deep journalism')
eq(GAZETTE_SPEC_LIMITS.maxFiguresPerStory, 3, 'max 3 figures per story (incl. vector diagrams)')
eq(GAZETTE_SPEC_LIMITS.maxRealFiguresPerStory, 2, 'max 2 real image/doc-page figures per story')
eq(GAZETTE_SPEC_LIMITS.maxFiguresPerIssue, 5, 'max 5 real figures per issue')

// 3. Code-level cross-issue deduplication, modification unlock, trackedPaths, 0-increment block & quota (Review Focus #1)
const baseFiles = [
  {
    relPath: 'README.md',
    name: 'README.md',
    tier: 1,
    sizeBytes: 2048,
    mtimeMs: 1700000001000,
    readable: true,
    isAnchor: true,
    isNoise: false,
  },
  {
    relPath: 'src/core.js',
    name: 'core.js',
    tier: 1,
    sizeBytes: 4096,
    mtimeMs: 1700000002000,
    readable: true,
    isAnchor: false,
    isNoise: false,
  },
  {
    relPath: 'experiments/run-1.md',
    name: 'run-1.md',
    tier: 1,
    sizeBytes: 3000,
    mtimeMs: 1700000003000,
    readable: true,
    isAnchor: false,
    isNoise: false,
  },
  {
    relPath: 'docs/tiny-icon.png',
    name: 'tiny-icon.png',
    tier: 3,
    sizeBytes: 1800,
    mtimeMs: 1700000004000,
    readable: true,
    isAnchor: false,
    isNoise: false,
  },
  {
    relPath: 'docs/arch.png',
    name: 'arch.png',
    tier: 3,
    sizeBytes: 45000,
    mtimeMs: 1700000005000,
    readable: true,
    isAnchor: false,
    isNoise: false,
  },
]
const baseCommits = [
  {
    hash: 'aaa111',
    shortHash: 'aaa111',
    date: '2026-11-30',
    author: 'dev',
    subject: 'fix: pointer cancel race',
    added: 42,
    removed: 12,
  },
  {
    hash: 'bbb222',
    shortHash: 'bbb222',
    date: '2026-11-29',
    author: 'dev',
    subject: 'chore: format prettier',
    added: 5,
    removed: 5,
  },
]

// Non-initial issue where ALL files & commits were already reported unchanged -> blockedEmptyIncrement: true
const reportedAll = {
  files: {
    'readme.md': { sizeBytes: 2048, mtimeMs: 1700000001000, issueId: 'gz-1' },
    'src/core.js': { sizeBytes: 4096, mtimeMs: 1700000002000, issueId: 'gz-1' },
    'experiments/run-1.md': { sizeBytes: 3000, mtimeMs: 1700000003000, issueId: 'gz-1' },
    'docs/tiny-icon.png': { sizeBytes: 1800, mtimeMs: 1700000004000, issueId: 'gz-1' },
    'docs/arch.png': { sizeBytes: 45000, mtimeMs: 1700000005000, issueId: 'gz-1' },
  },
  commits: ['aaa111', 'bbb222'],
}
const emptyDossier = computeGazetteMaterialDossier({
  scanResult: { rootPath: 'D:/Repo', files: baseFiles, git: { present: true, commits: baseCommits } },
  excludedPaths: [],
  editorialConfig: { trackedPaths: ['experiments'], wishlist: [], blocklist: [] },
  globalBlocklist: [],
  reportedSources: reportedAll,
  isInitialIssue: false,
})
eq(
  emptyDossier.blockedEmptyIncrement,
  true,
  'non-initial issue with zero changed files/commits/wishlist is blocked at 0 tokens',
)
eq(emptyDossier.trackedHits.length, 0, 'unchanged trackedPaths stays silent under dedup')
eq(emptyDossier.quota.maxStories, 0, 'blocked empty increment sets maxStories=0')

// Modifying src/core.js and adding a new file under tracked experiments/ unlocks them immediately
const updatedFiles = baseFiles.map((f) =>
  f.relPath === 'src/core.js' ? Object.assign({}, f, { sizeBytes: 4300, mtimeMs: 1700000099000 }) : f,
)
updatedFiles.push({
  relPath: 'experiments/run-2.md',
  name: 'run-2.md',
  tier: 1,
  sizeBytes: 3600,
  mtimeMs: 1700000099500,
  readable: true,
  isAnchor: false,
  isNoise: false,
})
const freshDossier = computeGazetteMaterialDossier({
  scanResult: { rootPath: 'D:/Repo', files: updatedFiles, git: { present: true, commits: baseCommits } },
  excludedPaths: [],
  editorialConfig: { trackedPaths: ['experiments'], wishlist: [], blocklist: ['format prettier'] },
  globalBlocklist: [],
  reportedSources: reportedAll,
  isInitialIssue: false,
})
eq(freshDossier.blockedEmptyIncrement, false, 'modified file + new tracked file unblocks new issue')
ok('unchanged README.md remains in lockedRelKeys', freshDossier.lockedRelKeys.has('readme.md'))
ok(
  'modified src/core.js unlocked into freshFiles',
  freshDossier.freshFiles.some((f) => f.relPath === 'src/core.js'),
)
ok(
  'new file under tracked experiments/ promoted into trackedHits',
  freshDossier.trackedHits.some((f) => f.relPath === 'experiments/run-2.md'),
)
eq(freshDossier.quota.maxStories, 1, 'light 2-file increment caps maxStories at 1 to prevent padding')

// Rich initial folder reaches standard/broadsheet quota up to max 4
const manyFiles = Array.from({ length: 22 }, (_, i) => ({
  relPath: `mod${i % 5}/file-${i}.js`,
  name: `file-${i}.js`,
  tier: 1,
  sizeBytes: 2400,
  mtimeMs: 1700000000000 + i * 1000,
  readable: true,
  isAnchor: i === 0,
  isNoise: false,
}))
const richDossier = computeGazetteMaterialDossier({
  scanResult: { rootPath: 'D:/BigRepo', files: manyFiles, git: { present: true, commits: baseCommits } },
  excludedPaths: [],
  editorialConfig: { wishlist: [], blocklist: ['format prettier'], trackedPaths: [] },
  globalBlocklist: [],
  reportedSources: { files: {}, commits: [] },
  isInitialIssue: true,
})
eq(richDossier.quota.maxStories, 4, 'rich multi-module repo gets broadsheet quota maxStories=4')
eq(
  richDossier.freshCommits.map((c) => c.hash),
  ['aaa111'],
  'blocklist filters matching commit subjects from freshCommits',
)

// 4. validateAndRepairPitchSpec filters hallucinated/locked/oversize paths
const pitchFileIndex = new Map([
  ['readme.md', baseFiles[0]],
  ['src/core.js', updatedFiles[1]],
  ['experiments/run-2.md', updatedFiles[5]],
  ['big.pdf', { relPath: 'big.pdf', tier: 2, sizeBytes: 18 * 1024 * 1024, readable: true }],
])
const repairedPitch = validateAndRepairPitchSpec(
  JSON.stringify({
    topics: [
      {
        id: 't1',
        title: '核心模块重构调查',
        angle: '剖析 core.js 的关键变更',
        narrativeStance: 'commentary',
        filePaths: ['src/core.js', 'README.md', 'big.pdf', 'ghost/missing.js'],
        commitHashes: ['aaa111', 'fake999'],
      },
      {
        id: 't2',
        title: '新实验追踪',
        angle: 'experiments 新数据',
        filePaths: ['experiments/run-2.md'],
        commitHashes: [],
      },
    ],
  }),
  {
    validRelPaths: ['README.md', 'src/core.js', 'experiments/run-2.md', 'big.pdf'],
    validCommitHashes: ['aaa111'],
    lockedRelKeys: new Set(['readme.md']),
    wishlistFileKeys: new Set(),
    fileByRelKey: pitchFileIndex,
    maxStories: 3,
  },
)
eq(repairedPitch.ok, true, 'pitch spec validates successfully')
eq(
  repairedPitch.topics[0].filePaths,
  ['src/core.js'],
  'pitch guard drops locked old file, oversize 18MB PDF, and hallucinated path',
)
eq(repairedPitch.topics[0].commitHashes, ['aaa111'], 'pitch guard drops hallucinated commit hash')

// 5. partitionTopicsIntoEditions (<=4 vs >4 topics & >32k token budget supplement splitting)
const smallFileMap = new Map([
  ['a.js', { relPath: 'a.js', tier: 1, sizeBytes: 4000 }],
  ['b.js', { relPath: 'b.js', tier: 1, sizeBytes: 4000 }],
  ['huge1.js', { relPath: 'huge1.js', tier: 1, sizeBytes: 70000 }],
  ['huge2.js', { relPath: 'huge2.js', tier: 1, sizeBytes: 70000 }],
])
const sixTopics = Array.from({ length: 6 }, (_, i) => ({
  id: `topic-${i + 1}`,
  title: `选题 ${i + 1}`,
  angle: '角度',
  filePaths: ['a.js'],
}))
const splitByCount = partitionTopicsIntoEditions(sixTopics, { fileByRelKey: smallFileMap })
eq(splitByCount.needsSupplement, true, '6 topics require supplement split')
eq(splitByCount.editions.length, 2, '6 topics split into Regular (4) + Supplement (2)')
eq(splitByCount.editions[0].supplementIndex, 0, 'first edition is regular (supplementIndex=0)')
eq(splitByCount.editions[0].topics.length, 4, 'regular edition holds 4 topics')
eq(splitByCount.editions[1].supplementIndex, 1, 'second edition is supplement (supplementIndex=1)')
eq(splitByCount.editions[1].topics.length, 2, 'supplement holds remaining 2 topics')

const splitByBudget = partitionTopicsIntoEditions(
  [
    { id: 'hb-1', title: '大题材1', angle: 'A', filePaths: ['huge1.js'] },
    { id: 'hb-2', title: '大题材2', angle: 'B', filePaths: ['huge2.js'] },
  ],
  { fileByRelKey: smallFileMap, tokenBudgetLimit: 32000 },
)
eq(splitByBudget.needsSupplement, true, '2 topics totaling ~40k tokens split into Regular + Supplement')
eq(splitByBudget.editions.length, 2, 'token overflow splits into 2 editions')

// 6. validateAndRepairGazetteSpec: mandatory approved-file injection + figure anti-hallucination/page clamping (Review Focus #1 & #3)
const issueFileMap = new Map([
  ['src/core.js', updatedFiles[1]],
  ['experiments/run-2.md', updatedFiles[5]],
  ['docs/tiny-icon.png', baseFiles[3]],
  ['docs/arch.png', baseFiles[4]],
  ['docs/paper.pdf', { relPath: 'docs/paper.pdf', tier: 2, sizeBytes: 3 * 1024 * 1024, readable: true }],
])
const guardedIssue = validateAndRepairGazetteSpec(
  '```json\n' +
    JSON.stringify({
      schemaVersion: 1,
      lensId: 'gazette',
      mastheadTitle: '《测试工程报》',
      editionSummary: '聚焦核心变更与新实验进展',
      leadStory: {
        kicker: '深度调查',
        headline: '核心模块迎来关键修复',
        deck: '深入分析本次改动的前因后果',
        narrativeStance: 'independent',
        paragraphs: ['第一段详细调查内容。', '第二段技术证据链分析。', '第三段结论与影响评估。'],
        pullQuote: '稳定性来自可验证的边界约束。',
        figures: [
          { kind: 'image', path: '../../etc/passwd.png', caption: '越界路径应被剔除' },
          { kind: 'image', path: 'docs/tiny-icon.png', caption: '小于 4KB 的小图标应被剔除' },
          { kind: 'image', path: 'docs/arch.png', caption: '真实架构图' },
          { kind: 'doc-page', path: 'docs/paper.pdf', page: 99, caption: '论文第4页实验图' },
          { kind: 'doc-page', path: 'docs/paper.pdf', page: 2, caption: '超出每篇2张上限应被截断' },
        ],
        evidencePaths: [], // Intentionally omitted mandatory file -> must be injected!
        evidenceCommits: ['aaa111', 'badsha'],
      },
      columns: [
        {
          kicker: '实验速递',
          headline: '第二轮实验完成记录',
          narrativeStance: 'commentary',
          paragraphs: ['实验记录一。', '实验记录二。'],
          figures: [],
          evidencePaths: [], // Intentionally omitted mandatory file -> must be injected!
          evidenceCommits: [],
        },
      ],
      briefs: [{ title: '版本快讯', text: '常规改动简讯。', evidencePaths: ['src/core.js'] }],
    }) +
    '\n```',
  {
    approvedTopics: [
      { id: 't1', title: '核心模块迎来关键修复', narrativeStance: 'independent', filePaths: ['src/core.js'] },
      { id: 't2', title: '第二轮实验完成记录', narrativeStance: 'commentary', filePaths: ['experiments/run-2.md'] },
    ],
    validRelPaths: Array.from(issueFileMap.values()).map((f) => f.relPath),
    fileByRelKey: issueFileMap,
    stagedReadSet: new Set(['src/core.js', 'experiments/run-2.md', 'docs/paper.pdf', 'docs/arch.png']),
    validCommitHashes: ['aaa111'],
    docPageCounts: new Map([['docs/paper.pdf', 4]]),
    narrativeStance: 'independent',
    toneStyle: 'accessible',
  },
)
eq(guardedIssue.ok, true, 'gazette v1 spec validates and repairs cleanly')
ok(
  'mandatory approved file src/core.js injected into leadStory.evidencePaths',
  guardedIssue.spec.leadStory.evidencePaths.includes('src/core.js'),
)
ok(
  'mandatory approved file experiments/run-2.md injected into columns[0].evidencePaths',
  guardedIssue.spec.columns[0].evidencePaths.includes('experiments/run-2.md'),
)
eq(
  guardedIssue.spec.leadStory.figures.length,
  2,
  'leadStory figures capped at 2 after stripping traversal and tiny icon',
)
eq(guardedIssue.spec.leadStory.figures[0].path, 'docs/arch.png', 'valid >=4KB press photo retained')
eq(guardedIssue.spec.leadStory.figures[1].path, 'docs/paper.pdf', 'valid doc-page figure retained')
eq(guardedIssue.spec.leadStory.figures[1].page, 4, 'out-of-range page 99 clamped to PDF total pages (4)')
eq(guardedIssue.spec.leadStory.evidenceCommits, ['aaa111'], 'hallucinated commit removed from leadStory')

// 7. Gazette V2 editorial archetypes, narrative arcs, legacy voice migration & widget defaults
eq(
  Object.keys(GAZETTE_VOICE_STYLES),
  ['auto', 'feature', 'economist', 'sciam', '3b1b', 'engblog', 'nature', 'poster'],
  '8 voice styles (auto + 7 concrete publication archetypes) defined',
)
eq(
  Object.keys(GAZETTE_NARRATIVE_ARCS),
  ['auto', 'micro-to-macro', 'macro-to-micro', 'intuition-first', 'diagnostic', 'assertion-first'],
  '6 narrative arcs defined',
)
ok(
  'global house style rules non-empty',
  Array.isArray(GAZETTE_HOUSE_STYLE_RULES) && GAZETTE_HOUSE_STYLE_RULES.length >= 4,
)

// Legacy toneStyle mapping + valid voice normalization
eq(normalizeGazetteVoice('professional'), 'economist', 'legacy professional maps to economist')
eq(normalizeGazetteVoice('accessible'), 'auto', 'legacy accessible maps to auto')
eq(normalizeGazetteVoice('relaxed'), 'feature', 'legacy relaxed maps to feature')
for (const v of ['auto', 'feature', 'economist', 'sciam', '3b1b', 'engblog', 'nature', 'poster']) {
  eq(normalizeGazetteVoice(v), v, `voice ${v} preserved`)
}
eq(normalizeGazetteVoice('unknown-style', 'feature'), 'feature', 'unknown voice uses fallback')
eq(normalizeGazetteArc('intuition-first'), 'intuition-first', 'valid narrative arc preserved')
eq(normalizeGazetteArc('invalid-arc', 'auto'), 'auto', 'invalid narrative arc uses fallback')

// Folder archetype inference
eq(
  inferDefaultGazetteVoice({
    stats: { totalFiles: 12 },
    spectrum: { docs: 9, code: 1, images: 2, other: 0 },
    files: [
      { relPath: 'paper-a.pdf', tier: 2, ext: '.pdf' },
      { relPath: 'paper-b.pdf', tier: 2, ext: '.pdf' },
      { relPath: 'references.bib', tier: 1, ext: '.bib' },
    ],
    git: { present: false, commits: [] },
  }),
  'nature',
  'PDF/academic-heavy folder defaults to nature archetype',
)
eq(
  inferDefaultGazetteVoice({
    stats: { totalFiles: 40 },
    spectrum: { code: 32, docs: 6, images: 1, other: 1 },
    files: [
      { relPath: 'src/index.js', tier: 1, ext: '.js' },
      { relPath: 'src/engine.ts', tier: 1, ext: '.ts' },
    ],
    git: { present: true, commits: [{ hash: 'abc123', subject: 'feat: core' }] },
  }),
  'engblog',
  'Git code repository defaults to engblog archetype',
)
eq(
  inferDefaultGazetteVoice({
    stats: { totalFiles: 8 },
    spectrum: { docs: 3, code: 1, images: 3, other: 1 },
    files: [
      { relPath: 'notes.md', tier: 1, ext: '.md' },
      { relPath: 'photo.jpg', tier: 3, ext: '.jpg' },
    ],
    git: { present: false, commits: [] },
  }),
  'feature',
  'general/mixed folder defaults to feature archetype',
)

// Interactive widget defaults + tri-state override
for (const onVoice of ['3b1b', 'sciam', 'engblog']) {
  eq(resolveEffectiveInteractiveWidgets(onVoice, null), true, `${onVoice} defaults interactive widgets ON`)
  eq(resolveEffectiveInteractiveWidgets(onVoice, false), false, `${onVoice} respects explicit false override`)
}
for (const offVoice of ['feature', 'economist', 'nature', 'poster']) {
  eq(resolveEffectiveInteractiveWidgets(offVoice, null), false, `${offVoice} defaults interactive widgets OFF`)
  eq(resolveEffectiveInteractiveWidgets(offVoice, true), true, `${offVoice} respects explicit true override`)
}

// Each concrete archetype has distinct playbook referencing its benchmark mechanics
const expectedBenchmarks = {
  feature: /Nut Graf|特写|in media res|冷开场/i,
  economist: /经济学人|Economist|干幽默|Dry Wit|猩红|直击/i,
  sciam: /科学美国人|Scientific American|类比|局限|边界/i,
  '3b1b': /3Blue1Brown|直觉|Pause & Ponder|停下来想想|顿悟/i,
  engblog: /Stripe|Cloudflare|Trade-offs|取舍|排查|弯路/i,
  nature: /Nature|Standfirst|News|Views|上标|\[\^1\]/i,
  poster: /BetterPoster|3 秒|断言|punchline|展板/i,
}
const seenPlaybooks = new Set()
for (const [voiceId, re] of Object.entries(expectedBenchmarks)) {
  const def = GAZETTE_VOICE_STYLES[voiceId]
  ok(`${voiceId} promptPlaybook non-empty`, typeof def.promptPlaybook === 'string' && def.promptPlaybook.length > 80)
  ok(`${voiceId} promptPlaybook matches benchmark rules`, re.test(def.promptPlaybook))
  ok(`${voiceId} promptPlaybook is distinct`, !seenPlaybooks.has(def.promptPlaybook))
  seenPlaybooks.add(def.promptPlaybook)
}
const publishGuide3b1b = buildArchetypePublishGuidance({
  voiceId: '3b1b',
  arcId: 'intuition-first',
  allowInteractiveWidgets: true,
})
ok('publish guidance includes house style anti-changelog rule', /流水账|路径/.test(publishGuide3b1b))
ok('publish guidance mentions interactive html widget when enabled', /widget|交互/.test(publishGuide3b1b))
const pitchGuideAuto = buildArchetypePitchGuidance({ requestedVoiceId: 'auto' })
ok('pitch guidance instructs recommendedVoice when auto', /recommendedVoice/.test(pitchGuideAuto))

// Task A RED: Anti-AI-ese House Style rules + 7 tailored Chinese few-shot exemplars (dynamically single-injected)
const houseJoined = GAZETTE_HOUSE_STYLE_RULES.join('\n')
ok(
  'house style explicitly bans 不是…而是 / 是…不是 / 而非 clichés',
  /不是.*而是/.test(houseJoined) && /而非/.test(houseJoined),
)
ok('house style explicitly caps em-dash —— overuse', /破折号|——/.test(houseJoined))
const voiceSignatureChecks = {
  feature: (s) => s.includes('## ') && s.includes('> '),
  economist: (s) => s.includes('## ') && /\d+/.test(s),
  sciam: (s) => s.includes('核心机制') && s.includes('局限与边界'),
  '3b1b': (s) => s.includes('停下来想想') && s.includes('$'),
  engblog: (s) => s.includes('```') && s.includes('设计取舍'),
  nature: (s) => s.includes('[^1]') && s.includes('In Brief') && s.includes('参考文献'),
  poster: (s) => s.includes('核心断言') && s.includes('实测') && s.includes('边界'),
}
for (const voiceId of ['feature', 'economist', 'sciam', '3b1b', 'engblog', 'nature', 'poster']) {
  const def = GAZETTE_VOICE_STYLES[voiceId]
  const paras = String(def.exemplar || '')
    .split(/\n\n+/)
    .map((p) => p.trim())
    .filter(Boolean)
  ok(
    `${voiceId} defines a full-length complete benchmark article (>=1000 chars prose / >=600 chars poster)`,
    paras.length >= (voiceId === 'poster' ? 5 : 6) && def.exemplar.length >= (voiceId === 'poster' ? 600 : 1000),
  )
  ok(
    `${voiceId} exemplar displays unmistakable publication signature markers`,
    voiceSignatureChecks[voiceId](def.exemplar),
  )
  ok(`${voiceId} exemplar itself contains zero em-dash ——`, !def.exemplar.includes('——'))
  ok(
    `${voiceId} exemplar itself avoids AI clichés (不是…而是 / 而非 / 与其说是 / 不是孤例 / 拉远镜头 / 综上所述)`,
    !/不是[^。！？\n]{1,24}而是|并非[^。！？\n]{1,24}而是|(?<![然反从进转])而非|与其说是|不是孤例|拉远镜头|综上所述|值得抄录/.test(
      def.exemplar,
    ),
  )
  ok(
    `${voiceId} exemplar uses cross-domain material (zero repo words: 棱镜/Gazette/mHC/Sinkhorn)`,
    !/棱镜|Gazette|mHC|Sinkhorn|file-manager/i.test(def.exemplar),
  )
  ok(
    `${voiceId} defines 2 pairs of bad->good AI contrast rewrites`,
    (String(def.badToGoodContrast || '').match(/❌/g) || []).length >= 2 &&
      (String(def.badToGoodContrast || '').match(/✅/g) || []).length >= 2,
  )
  ok(
    `${voiceId} defines a >=3-item investigative reportingChecklist & topicTasteGuide`,
    Array.isArray(def.reportingChecklist) &&
      def.reportingChecklist.length >= 3 &&
      typeof def.topicTasteGuide === 'string' &&
      def.topicTasteGuide.length > 30,
  )
  ok(
    `${voiceId} promptPlaybook avoids parrotable meta-phrase 拉远镜头`,
    !String(def.promptPlaybook || '').includes('拉远镜头'),
  )
  ok(
    `${voiceId} defines tiered codeInProseRule`,
    typeof def.codeInProseRule === 'string' && def.codeInProseRule.length > 20,
  )
}
const guideFeature = buildArchetypePublishGuidance({
  voiceId: 'feature',
  arcId: 'micro-to-macro',
  allowInteractiveWidgets: false,
})
const guideEngblog = buildArchetypePublishGuidance({
  voiceId: 'engblog',
  arcId: 'diagnostic',
  allowInteractiveWidgets: true,
})
ok(
  'feature guidance strictly restricts raw camelCase identifiers in prose & warns against parroting exemplar domain',
  /驼峰|标识符/.test(guideFeature) && /严禁复用样文题材/.test(guideFeature),
)
ok(
  'engblog guidance permits concise short identifiers in prose while pushing long symbols to code blocks',
  /短标识符|代码块/.test(guideEngblog),
)
// Newsroom V3 prompt builders
const dossierPrompt = buildReporterDossierPrompt({
  voiceId: 'sciam',
  topic: {
    title: '为什么残差流越宽越容易梯度爆炸',
    centralQuestion: '多流残差在什么条件下会破坏信号守恒，几何投影如何修复它？',
    angle: '从 12k 步崩溃实验切入',
    filePaths: ['docs/paper.pdf'],
  },
  editionOutline: ['1. 头版：为什么残差流越宽越容易梯度爆炸'],
  customEditorialNotes: '多用物理直觉类比，少堆砌公式推导',
  followUpQuestions: ['核实双随机投影引入的具体显存开销百分比'],
})
ok(
  'buildReporterDossierPrompt includes centralQuestion, voice reporting checklist, customEditorialNotes & followUpQuestions',
  dossierPrompt.includes('多流残差在什么条件下会破坏信号守恒') &&
    dossierPrompt.includes('多用物理直觉类比') &&
    dossierPrompt.includes('核实双随机投影引入的具体显存开销百分比'),
)
const singleWriterPrompt = buildSingleStoryWriterPrompt({
  voiceId: 'economist',
  arcId: 'macro-to-micro',
  narrativeStance: 'independent',
  allowInteractiveWidgets: false,
  isLead: true,
  topic: {
    title: '模块化为何反噬编译耗时',
    centralQuestion: '拆包解耦的真实协调成本由谁买单？',
    angle: '对照回归半径与编译账单',
  },
  editionOutline: ['1. 头版：模块化为何反噬编译耗时', '2. 专栏：测试矩阵迁移'],
  customEditorialNotes: '结尾保持克制冷峻，不要抒情',
  revisionDirectives: ['第二段像文件列表，请改写为因果论证'],
  aiWarnings: ['AI 味诊断提示：命中 1 处「不是…而是…」否定对照'],
})
ok(
  'buildSingleStoryWriterPrompt injects ONLY active full-length exemplar, centralQuestion, customEditorialNotes & revisionDirectives',
  singleWriterPrompt.includes(GAZETTE_VOICE_STYLES.economist.exemplar) &&
    !singleWriterPrompt.includes(GAZETTE_VOICE_STYLES.feature.exemplar) &&
    singleWriterPrompt.includes('拆包解耦的真实协调成本由谁买单') &&
    singleWriterPrompt.includes('结尾保持克制冷峻') &&
    singleWriterPrompt.includes('第二段像文件列表'),
)
const editorReviewPrompt = buildChiefEditorReviewPrompt({
  voiceId: 'feature',
  narrativeStance: 'independent',
  topic: { title: '静默的闸门', centralQuestion: '系统如何阻止无料硬写？' },
  customEditorialNotes: '读者偏爱具体细节',
  aiWarnings: ['AI 味诊断提示：正文共出现 3 处破折号'],
})
ok(
  'buildChiefEditorReviewPrompt enforces 5-dimension readability rubric & JSON verdict contract',
  editorReviewPrompt.includes('问题意识') &&
    editorReviewPrompt.includes('ai slop') &&
    editorReviewPrompt.includes('needMoreReporting') &&
    editorReviewPrompt.includes('followUpQuestions') &&
    editorReviewPrompt.includes('revisionDirectives') &&
    editorReviewPrompt.includes('读者偏爱具体细节'),
)
const guideNature = buildArchetypePublishGuidance({
  voiceId: 'nature',
  arcId: 'macro-to-micro',
  allowInteractiveWidgets: false,
})
ok(
  'publish guidance injects active archetype exemplar + AI bad/good contrast',
  guideNature.includes(GAZETTE_VOICE_STYLES.nature.exemplar) && /反面|AI 腔/.test(guideNature),
)
ok(
  'publish guidance injects ONLY active archetype exemplar (not all 7)',
  !guideNature.includes(GAZETTE_VOICE_STYLES.poster.exemplar),
)

// 8. Sentence-safe clipping (Review Focus #1)
const longZhEn =
  '第一句交代调度器为什么在并发竞争下失效。第二句深入分析 GazettePitchModal 的状态机约束与边界恢复策略。第三句补充后续性能基准测试结果以及极端情况下的退避行为。'
const clippedAt65 = clipAtSentenceBoundary(longZhEn, 65)
ok('clipAtSentenceBoundary trims cleanly at Chinese sentence punctuation', clippedAt65.endsWith('。'))
ok(
  'clipAtSentenceBoundary preserves complete GazettePitchModal when sentence fits',
  clippedAt65.includes('GazettePitchModal'),
)
const clippedMidWord = clipAtSentenceBoundary(longZhEn, 38)
eq(
  clippedMidWord,
  '第一句交代调度器为什么在并发竞争下失效。',
  'clipAtSentenceBoundary backs up to previous sentence instead of slicing GazettePitchModal mid-word',
)
ok('clipAtSentenceBoundary never leaves hanging ellipsis when sentence boundary exists', !clippedAt65.endsWith('…'))
const noPunctLong = 'prefix ' + 'GazettePitchModalController'.repeat(4)
const clippedNoPunct = clipAtSentenceBoundary(noPunctLong, 48)
ok(
  'clipAtSentenceBoundary without punctuation avoids splitting mid-identifier',
  !clippedNoPunct.includes('GazettePitchModa…'),
)
const shortText = '短句直接保留，不做截断。'
eq(clipAtSentenceBoundary(shortText, 120), shortText, 'clipAtSentenceBoundary keeps short strings untouched')

// 9. Offline interactive HTML widget sanitizer (Review Focus #2)
const safeWidgetHtml = `
<style>.box{color:var(--gz-fg);padding:8px}</style>
<div class="box"><input id="r" type="range" min="1" max="10" value="5"/><span id="o">5</span></div>
<script>const r=document.getElementById('r'),o=document.getElementById('o');r.oninput=()=>{o.textContent=r.value};</script>
`
const cleanWidget = sanitizeInteractiveWidgetHtml(safeWidgetHtml)
eq(cleanWidget.ok, true, 'clean offline slider widget accepted')
ok('clean widget html preserved', cleanWidget.html.includes('type="range"'))

const badWidgets = [
  ['external https', '<img src="https://evil.test/track.png"/>'],
  ['external http', '<link rel="stylesheet" href="http://evil.test/a.css"/>'],
  ['protocol-relative', '<script src="//cdn.evil.test/x.js"></script>'],
  ['fetch call', '<script>fetch("/api/secret")</script>'],
  ['XHR', '<script>new XMLHttpRequest()</script>'],
  ['WebSocket', '<script>new WebSocket("ws://localhost:9999")</script>'],
  ['window.parent', '<script>window.parent.postMessage("x","*")</script>'],
  ['window.top', '<script>top.location="about:blank"</script>'],
  ['document.cookie', '<script>console.log(document.cookie)</script>'],
  ['localStorage', '<script>localStorage.setItem("a","1")</script>'],
  ['eval call', '<script>eval("1+1")</script>'],
  ['Function constructor', '<script>new Function("return 1")()</script>'],
  ['nested iframe', '<iframe src="about:blank"></iframe>'],
  ['form tag', '<form action="/x"><input/></form>'],
  ['oversize > 6144 chars', '<div>' + 'a'.repeat(6200) + '</div>'],
  // Review Finding #4 static sanitizer bypass regressions
  [
    'cross-tag /* */ comment hiding external URL',
    '<div data-a="/*"><img src="https://evil.test/x"/><div data-b="*/"></div>',
  ],
  ['unquoted protocol-relative src', '<img src=//evil.test/x.png>'],
  ['srcset protocol-relative URL', '<img srcset="//evil.test/x.png 1x">'],
  ['HTML entity encoded https URL', '<img src="&#104;ttps://evil.test/x.png">'],
  ['hex entity encoded https URL', '<img src="&#x68;ttps://evil.test/x.png">'],
  ['window.open / open() call', '<script>open("//evil.test")</script>'],
  ['location navigation', '<script>location.href="about:blank"</script>'],
  ['bracket parent access', '<script>window["parent"].postMessage("x","*")</script>'],
  ['importScripts call', '<script>importScripts("a.js")</script>'],
  ['data:text/html URI', '<video src="data:text/html,<script>alert(1)</script>"></video>'],
]
for (const [label, html] of badWidgets) {
  const res = sanitizeInteractiveWidgetHtml(html)
  eq(res.ok, false, `sanitizeInteractiveWidgetHtml rejects ${label}`)
}

// 10. Pitch V2 fields: recommendedVoice, narrativeArc, suggestedVisual
const pitchV2 = validateAndRepairPitchSpec(
  JSON.stringify({
    mastheadTitle: '《直觉讲堂》',
    recommendedVoice: '3b1b',
    topics: [
      {
        id: 'p-1',
        title: '为什么哈希索引在倾斜负载下崩塌',
        angle: '从朴素直觉出发推演布隆过滤器',
        narrativeStance: 'independent',
        narrativeArc: 'intuition-first',
        suggestedVisual: 'widget',
        filePaths: ['src/core.js'],
        commitHashes: ['aaa111'],
      },
    ],
  }),
  {
    validRelPaths: ['src/core.js'],
    validCommitHashes: ['aaa111'],
    fileByRelKey: pitchFileIndex,
    maxStories: 3,
  },
)
eq(pitchV2.ok, true, 'pitch v2 validates')
eq(pitchV2.recommendedVoice, '3b1b', 'pitch v2 extracts recommendedVoice')
eq(pitchV2.topics[0].narrativeArc, 'intuition-first', 'pitch v2 extracts per-topic narrativeArc')
eq(pitchV2.topics[0].suggestedVisual, 'widget', 'pitch v2 extracts suggestedVisual')

// 11. Gazette V2 8-block Spec Guard (blocks[], 5 vector figures, code 18-line cap, equation, widget gate & quotas, punchline, references)
const twentyTwoLines = Array.from({ length: 22 }, (_, i) => `const line${i + 1} = ${i + 1}`).join('\n')
const v2PayloadRaw = {
  schemaVersion: 2,
  lensId: 'gazette',
  voiceStyle: '3b1b',
  mastheadTitle: '《系统直觉课》',
  editionSummary: '从朴素方案撞墙到核心不变量建立',
  leadStory: {
    kicker: '直觉课',
    headline: '为什么锁粒度决定吞吐上限',
    deck: '不用背定义，先看朴素全局锁在 4 核下如何排起长队。',
    punchline: '把写锁拆到分段队列，尾延迟直降 73%',
    punchlineHighlights: ['分段队列', '73%'],
    narrativeStance: 'independent',
    narrativeArc: 'intuition-first',
    blocks: [
      { type: 'paragraph', text: '先忘掉教科书里的锁分类[^1]，想象四个工人共用一把大门钥匙。' },
      { type: 'subhead', text: '朴素方案在哪里撞墙' },
      { type: 'callout', variant: 'ponder', title: '停下来想想', text: '如果读操作占 90%，单把互斥锁浪费了什么？' },
      {
        type: 'figure',
        kind: 'concept-flow',
        caption: '分段队列消除全局争用',
        nodes: [
          { id: 'in', label: '请求进入' },
          { id: 'shard', label: '哈希分片', accent: true },
          { id: 'out', label: '并行落盘' },
        ],
        edges: [
          { from: 'in', to: 'shard', label: 'hash(key)' },
          { from: 'shard', to: 'out' },
        ],
      },
      {
        type: 'figure',
        kind: 'before-after',
        caption: '改造前后对比',
        beforeTitle: '旧：单把大锁',
        beforeItems: ['全局串行', 'P99 抖动'],
        afterTitle: '新：分段无阻塞',
        afterItems: ['按槽并发', '延迟平稳'],
        deltaSummary: 'P99 下降 73%',
      },
      {
        type: 'figure',
        kind: 'economist-chart',
        tag: 'LATENCY',
        title: '不同并发度 P99 耗时',
        unit: 'ms',
        caption: '高并发下差异扩大',
        items: [
          { label: '单锁', value: 48 },
          { label: '分段锁', value: 13, highlight: true },
        ],
      },
      {
        type: 'code',
        path: 'src/core.js',
        lang: 'js',
        snippet: twentyTwoLines,
        highlightLines: [2, 5],
        caption: '核心分片代码',
      },
      { type: 'equation', tex: 'T(n) = T_s + \\frac{T_p}{n}', caption: 'Amdahl 定律加速上限' },
      { type: 'pullquote', text: '并发优化的本质不是写更快的锁，而是减少必须等待的共享状态。' },
      { type: 'widget', title: '并发排队模拟器', caption: '拖动线程数观察等待队列', html: safeWidgetHtml },
      { type: 'widget', title: '第二个超额组件', html: safeWidgetHtml },
    ],
    references: [{ index: 1, path: 'src/core.js', label: '核心调度实现' }],
    evidencePaths: ['src/core.js'],
    evidenceCommits: ['aaa111'],
  },
  columns: [
    {
      kicker: '延伸实验',
      headline: '实验数据复核',
      narrativeArc: 'diagnostic',
      blocks: [
        { type: 'paragraph', text: '复核第二轮基准实验结果。' },
        {
          type: 'figure',
          kind: 'evolution-timeline',
          caption: '三阶段演进',
          events: [
            { step: 'V1', title: '单锁原型' },
            { step: 'V2', title: '分段队列' },
          ],
        },
        {
          type: 'figure',
          kind: 'stat-strip',
          caption: '核心指标',
          stats: [
            { label: 'P99 延迟', value: '13 ms', delta: '-73%' },
            { label: '吞吐', value: '4.2x' },
          ],
        },
        { type: 'widget', title: '专栏合法组件', html: safeWidgetHtml },
      ],
      evidencePaths: ['experiments/run-2.md'],
      evidenceCommits: [],
    },
  ],
  briefs: [],
}

const guardedV2On = validateAndRepairGazetteSpec(JSON.stringify(v2PayloadRaw), {
  approvedTopics: [
    { id: 't1', title: '锁粒度', filePaths: ['src/core.js'] },
    { id: 't2', title: '实验复核', filePaths: ['experiments/run-2.md'] },
  ],
  validRelPaths: Array.from(issueFileMap.values()).map((f) => f.relPath),
  fileByRelKey: issueFileMap,
  validCommitHashes: ['aaa111'],
  narrativeStance: 'independent',
  toneStyle: '3b1b',
  allowInteractiveWidgets: true,
})
eq(guardedV2On.ok, true, 'gazette v2 spec validates cleanly')
eq(guardedV2On.spec.schemaVersion, 2, 'v2 spec stamps schemaVersion=2')
eq(guardedV2On.spec.voiceStyle, '3b1b', 'v2 spec stamps voiceStyle=3b1b')
eq(guardedV2On.spec.leadStory.punchline, '把写锁拆到分段队列，尾延迟直降 73%', 'punchline preserved')
eq(guardedV2On.spec.leadStory.punchlineHighlights, ['分段队列', '73%'], 'punchlineHighlights preserved')
eq(guardedV2On.spec.leadStory.references.length, 1, 'valid references preserved')
ok('fallback paragraphs[] synthesized from blocks[]', guardedV2On.spec.leadStory.paragraphs.length >= 1)
const codeBlk = guardedV2On.spec.leadStory.blocks.find((b) => b.type === 'code')
eq(codeBlk.snippet.split('\n').length, 18, 'code block capped strictly at 18 lines')
eq(
  guardedV2On.spec.leadStory.blocks.filter((b) => b.type === 'widget').length,
  1,
  'leadStory widgets capped at 1 per story',
)
eq(
  guardedV2On.spec.columns[0].blocks.filter((b) => b.type === 'widget').length,
  1,
  'second story gets 2nd issue widget (<=2 per issue)',
)
eq(
  guardedV2On.spec.leadStory.blocks.filter((b) => b.type === 'figure').length,
  3,
  'all 3 vector figures preserved in leadStory',
)

// Same payload with allowInteractiveWidgets: false strips ALL widget blocks
const guardedV2Off = validateAndRepairGazetteSpec(JSON.stringify(v2PayloadRaw), {
  approvedTopics: [
    { id: 't1', title: '锁粒度', filePaths: ['src/core.js'] },
    { id: 't2', title: '实验复核', filePaths: ['experiments/run-2.md'] },
  ],
  validRelPaths: Array.from(issueFileMap.values()).map((f) => f.relPath),
  fileByRelKey: issueFileMap,
  validCommitHashes: ['aaa111'],
  narrativeStance: 'independent',
  toneStyle: '3b1b',
  allowInteractiveWidgets: false,
})
eq(
  guardedV2Off.spec.leadStory.blocks.filter((b) => b.type === 'widget').length,
  0,
  'widget blocks dropped when allowInteractiveWidgets=false',
)
eq(
  guardedV2Off.spec.columns[0].blocks.filter((b) => b.type === 'widget').length,
  0,
  'column widget blocks dropped when allowInteractiveWidgets=false',
)

// Task A RED: doc-page region validation + non-destructive AI cliché diagnostic warnings
const aiClichéSpec = validateAndRepairGazetteSpec(
  JSON.stringify({
    schemaVersion: 2,
    lensId: 'gazette',
    voiceStyle: 'feature',
    mastheadTitle: '《诊断测试报》',
    editionSummary: '测试 AI 味观测与 doc-page 区域',
    leadStory: {
      kicker: '特写',
      headline: '病根不是深，而是信号不再守恒',
      deck: '测试导语',
      blocks: [
        {
          type: 'paragraph',
          text: '这是送审稿——不是定版。系统成了融合而非改造——结果极其显著——值得抄录的一句。',
        },
        { type: 'figure', kind: 'doc-page', path: 'docs/paper.pdf', page: 2, region: 'top', caption: '上半部主表' },
        {
          type: 'figure',
          kind: 'doc-page',
          path: 'docs/paper.pdf',
          page: 3,
          region: 'bogus',
          caption: '非法区域回退 full',
        },
      ],
      evidencePaths: ['docs/paper.pdf'],
    },
    columns: [],
    briefs: [],
  }),
  {
    approvedTopics: [{ id: 't1', title: '测试', filePaths: ['docs/paper.pdf'] }],
    validRelPaths: Array.from(issueFileMap.values()).map((f) => f.relPath),
    fileByRelKey: issueFileMap,
    stagedReadSet: new Set(['docs/paper.pdf']),
    docPageCounts: new Map([['docs/paper.pdf', 8]]),
    narrativeStance: 'independent',
    toneStyle: 'feature',
  },
)
eq(aiClichéSpec.ok, true, 'spec with doc-page region validates cleanly')
const regionFigs = aiClichéSpec.spec.leadStory.blocks.filter((b) => b.type === 'figure')
eq(regionFigs[0].region, 'top', 'valid doc-page region=top preserved')
eq(regionFigs[1].region, 'full', 'invalid doc-page region falls back to full')
ok(
  'non-destructive AI cliché diagnostic detects 不是…而是 / 而非 / excessive —— without mutating prose',
  aiClichéSpec.warnings.some((w) => /AI 味|不是.*而是|破折号/.test(w)) &&
    aiClichéSpec.spec.leadStory.blocks[0].text.includes('这是送审稿'),
)

// V2.1 review regression: 也就是说，不是 must NOT false-positive, and 与其说是…不如说是… MUST be caught
const cleanChineseSpec = validateAndRepairGazetteSpec(
  JSON.stringify({
    schemaVersion: 2,
    lensId: 'gazette',
    voiceStyle: 'feature',
    mastheadTitle: '《清净报》',
    editionSummary: '正常中文表达不应误报',
    leadStory: {
      kicker: '特写',
      headline: '缓存命中率回升到九成',
      deck: '测试导语',
      blocks: [{ type: 'paragraph', text: '也就是说，不是所有请求都走缓存。' }],
      evidencePaths: ['docs/paper.pdf'],
    },
    columns: [],
    briefs: [],
  }),
  {
    approvedTopics: [{ id: 't1', title: '缓存', filePaths: ['docs/paper.pdf'] }],
    validRelPaths: Array.from(issueFileMap.values()).map((f) => f.relPath),
    fileByRelKey: issueFileMap,
    narrativeStance: 'independent',
    toneStyle: 'feature',
  },
)
eq(
  cleanChineseSpec.warnings.filter((w) => w.includes('AI 味')).length,
  0,
  'detectAiStyleWarnings does not false-positive on ordinary 也就是说，不是',
)
const yuqishuoSpec = validateAndRepairGazetteSpec(
  JSON.stringify({
    schemaVersion: 2,
    lensId: 'gazette',
    voiceStyle: 'feature',
    mastheadTitle: '《诊断报》',
    editionSummary: '测试与其说是',
    leadStory: {
      kicker: '特写',
      headline: '重构之后',
      deck: '测试导语',
      blocks: [{ type: 'paragraph', text: '与其说是重写，不如说是把队列换了底盘。' }],
      evidencePaths: ['docs/paper.pdf'],
    },
    columns: [],
    briefs: [],
  }),
  {
    approvedTopics: [{ id: 't1', title: '重构', filePaths: ['docs/paper.pdf'] }],
    validRelPaths: Array.from(issueFileMap.values()).map((f) => f.relPath),
    fileByRelKey: issueFileMap,
    narrativeStance: 'independent',
    toneStyle: 'feature',
  },
)
ok(
  'detectAiStyleWarnings catches 与其说是…不如说是… cliché',
  yuqishuoSpec.warnings.some((w) => w.includes('与其说是')),
)
const metaEchoSpec = validateAndRepairGazetteSpec(
  JSON.stringify({
    schemaVersion: 2,
    lensId: 'gazette',
    voiceStyle: 'feature',
    mastheadTitle: '《诊断报》',
    editionSummary: '测试提示词复读与不是孤例',
    leadStory: {
      kicker: '特写',
      headline: '另一段测试',
      deck: '测试导语',
      blocks: [{ type: 'paragraph', text: '把镜头拉远，这类问题不是孤例，几乎每套系统都会撞上。' }],
      evidencePaths: ['docs/paper.pdf'],
    },
    columns: [],
    briefs: [],
  }),
  {
    approvedTopics: [{ id: 't1', title: '测试', filePaths: ['docs/paper.pdf'] }],
    validRelPaths: Array.from(issueFileMap.values()).map((f) => f.relPath),
    fileByRelKey: issueFileMap,
    narrativeStance: 'independent',
    toneStyle: 'feature',
  },
)
ok(
  'detectAiStyleWarnings flags 把镜头拉远 and 不是孤例 clichés',
  metaEchoSpec.warnings.some((w) => w.includes('不是孤例')) &&
    metaEchoSpec.warnings.some((w) => w.includes('镜头拉远')),
)

// V2.2 pro-review Nits #1 & #2: 然而非常/反而非常 must not false-positive on 而非; AUTO/accessible fallback resolves concrete feature exemplar
const ranerSpec = validateAndRepairGazetteSpec(
  JSON.stringify({
    schemaVersion: 2,
    lensId: 'gazette',
    voiceStyle: 'feature',
    mastheadTitle: '《清净报》',
    editionSummary: '天然中文不误报',
    leadStory: {
      kicker: '特写',
      headline: '实测延迟平稳',
      deck: '测试导语',
      blocks: [
        {
          type: 'paragraph',
          text: '旧路径看起来简单，然而非常容易在高峰期堆积，反而非常消耗内存，从而非阻塞队列派上了用场。',
        },
      ],
      evidencePaths: ['docs/paper.pdf'],
    },
    columns: [],
    briefs: [],
  }),
  {
    approvedTopics: [{ id: 't1', title: '测试', filePaths: ['docs/paper.pdf'] }],
    validRelPaths: Array.from(issueFileMap.values()).map((f) => f.relPath),
    fileByRelKey: issueFileMap,
    narrativeStance: 'independent',
    toneStyle: 'feature',
  },
)
eq(
  ranerSpec.warnings.filter((w) => w.includes('AI 味')).length,
  0,
  'detectAiStyleWarnings does not false-positive on 然而非常 / 反而非常 / 从而非阻塞',
)
const guideAutoUpper = buildArchetypePublishGuidance({ voiceId: 'AUTO', arcId: 'auto', allowInteractiveWidgets: false })
const guideLegacyAccessible = buildArchetypePublishGuidance({
  voiceId: 'accessible',
  arcId: 'auto',
  allowInteractiveWidgets: false,
})
ok(
  'buildArchetypePublishGuidance resolves AUTO and legacy accessible to concrete feature exemplar',
  guideAutoUpper.includes(GAZETTE_VOICE_STYLES.feature.exemplar) &&
    guideLegacyAccessible.includes(GAZETTE_VOICE_STYLES.feature.exemplar),
)

// 11. Gazette V3 Newsroom Guard validators: centralQuestion/coherenceScope, dossier, singleStory, chiefEditorReview, editorialNotes
ok('detectAiStyleWarnings exported for per-story newsroom critic', typeof detectAiStyleWarnings === 'function')
ok(
  'V3 scorers exported',
  typeof scoreDossierObject === 'function' &&
    typeof scoreStoryObject === 'function' &&
    typeof scoreReviewObject === 'function',
)

const v3Pitch = validateAndRepairPitchSpec(
  JSON.stringify({
    mastheadTitle: '《深读纪事》',
    recommendedVoice: 'engblog',
    topics: [
      {
        id: 'v3-p1',
        title: '为什么冷启动索引在 10 万行文件上卡顿 4 秒',
        angle: '追查冷启动扫描瓶颈',
        centralQuestion: '冷启动 4 秒延迟到底卡在磁盘遍历还是正则编译？',
        coherenceScope: '只追踪冷启动路径与缓存失效，不展开主题配色修改',
        filePaths: ['src/core.js'],
      },
    ],
  }),
  {
    validRelPaths: ['src/core.js'],
    validCommitHashes: [],
    fileByRelKey: pitchFileIndex,
    maxStories: 3,
  },
)
eq(v3Pitch.ok, true, 'V3 pitch with centralQuestion & coherenceScope validates')
eq(
  v3Pitch.topics[0].centralQuestion,
  '冷启动 4 秒延迟到底卡在磁盘遍历还是正则编译？',
  'validateAndRepairPitchSpec preserves centralQuestion',
)
eq(
  v3Pitch.topics[0].coherenceScope,
  '只追踪冷启动路径与缓存失效，不展开主题配色修改',
  'validateAndRepairPitchSpec preserves coherenceScope',
)

const validDossier = validateAndRepairReportingDossier(
  JSON.stringify({
    centralQuestion: '冷启动延迟从何而来？',
    coreTension: '全量扫描保证准确，但首次进入目录卡顿 4 秒',
    openingHook: '打开一个 10 万行仓库，滚动条冻结了整整 4120 毫秒。',
    keyFindings: ['78% 耗时花在重复编译 glob 正则', '命中索引缓存后降到 42 毫秒'],
    concreteEvidence: [
      { source: 'src/core.js', fact: '每次遍历重建 14 个 RegExp', page: 0 },
      { source: 'ghost/missing.js', fact: '幻觉路径应仍可作为文本备注或被剔除' },
    ],
    backgroundContext: '历史上为了兼容 Windows 路径分隔符引入了动态构造。',
    limitationsOrCosts: '预编译缓存额外占用 1.2 MB 内存。',
    visualRecommendations: ['用 before-after 对比优化前后耗时'],
    avoidTangents: ['不谈无关的 CSS 主题改造'],
    investigatedFiles: ['src/core.js', 'ghost/missing.js'],
    investigatedCommits: ['aaa111', 'deadbeef'],
  }),
  {
    validRelPaths: ['src/core.js', 'README.md'],
    validCommitHashes: ['aaa111'],
    fallbackQuestion: '默认问题',
  },
)
eq(validDossier.ok, true, 'validateAndRepairReportingDossier parses valid JSON dossier')
eq(validDossier.degraded, false, 'valid JSON dossier sets degraded=false')
eq(validDossier.dossier.investigatedFiles, ['src/core.js'], 'dossier filters hallucinated investigatedFiles')
eq(validDossier.dossier.investigatedCommits, ['aaa111'], 'dossier filters hallucinated investigatedCommits')

const plainFallbackDossier = validateAndRepairReportingDossier(
  '记者已查到核心事实：核心耗时来自同步遍历，优化后从 4 秒降至 42 毫秒。',
  { fallbackQuestion: '冷启动为何变慢？' },
)
eq(plainFallbackDossier.ok, true, 'validateAndRepairReportingDossier gracefully degrades plain-text notes')
eq(plainFallbackDossier.degraded, true, 'plain-text dossier sets degraded=true')
eq(plainFallbackDossier.dossier.centralQuestion, '冷启动为何变慢？', 'degraded dossier uses fallbackQuestion')

const singleStoryRes = validateAndRepairSingleStory(
  JSON.stringify({
    kicker: '工程深潜',
    headline: '从 4 秒到 42 毫秒：一次冷启动排查实录',
    deck: '我们在火焰图里抓住了重复编译的正则表达式。',
    blocks: [
      { type: 'paragraph', text: '测试段落一，讲述冷启动卡顿的现场。' },
      { type: 'paragraph', text: '测试段落二，给出实测数据与代价权衡。' },
    ],
    evidencePaths: ['src/core.js'],
    editorialNotes: {
      centralQuestion: '冷启动延迟从何而来？',
      investigatedSources: ['src/core.js', 'README.md'],
      rounds: 2,
      verdict: 'approve',
      revisionSummary: '第 2 轮补齐内存开销数据后过审。',
    },
  }),
  {
    isLead: true,
    topicHint: { id: 'v3-p1', title: '冷启动排查', filePaths: ['src/core.js'] },
    validRelPaths: ['src/core.js', 'README.md'],
    fileByRelKey: issueFileMap,
    validCommitHashes: ['aaa111'],
    narrativeStance: 'independent',
    voiceStyle: 'engblog',
  },
)
eq(singleStoryRes.ok, true, 'validateAndRepairSingleStory validates single story JSON')
eq(singleStoryRes.story.editorialNotes.rounds, 2, 'singleStory preserves editorialNotes.rounds')
eq(singleStoryRes.story.editorialNotes.verdict, 'approve', 'singleStory preserves editorialNotes.verdict')

// validateAndRepairGazetteSpec also preserves story.editorialNotes end-to-end
const issueWithNotes = validateAndRepairGazetteSpec(
  {
    schemaVersion: 2,
    lensId: 'gazette',
    voiceStyle: 'engblog',
    mastheadTitle: '《深读纪事》',
    editionSummary: '冷启动排查实录',
    leadStory: singleStoryRes.story,
    columns: [],
    briefs: [],
  },
  {
    approvedTopics: [{ id: 'v3-p1', title: '冷启动排查', filePaths: ['src/core.js'] }],
    validRelPaths: ['src/core.js', 'README.md'],
    fileByRelKey: issueFileMap,
    narrativeStance: 'independent',
    voiceStyle: 'engblog',
  },
)
eq(issueWithNotes.ok, true, 'validateAndRepairGazetteSpec accepts assembled V3 issue with editorialNotes')
eq(
  issueWithNotes.spec.leadStory.editorialNotes.revisionSummary,
  '第 2 轮补齐内存开销数据后过审。',
  'validateAndRepairGazetteSpec preserves leadStory.editorialNotes',
)

const reviewRevise = validateAndRepairChiefEditorReview(
  JSON.stringify({
    verdict: 'approve', // claims approve, but gave score=3 on narrativeCoherence -> must force revise!
    scores: {
      centralQuestionClarity: 4,
      narrativeCoherence: 3,
      concreteImpression: 4,
      antiSlopCleanliness: 5,
      visualEvidenceAlignment: 4,
    },
    needMoreReporting: true,
    followUpQuestions: ['请核查缓存淘汰策略的上限数值'],
    revisionDirectives: [],
    summary: '第二段与第三段衔接偏跳跃，且缺少缓存上限数据。',
  }),
)
eq(reviewRevise.ok, true, 'validateAndRepairChiefEditorReview parses review JSON')
eq(reviewRevise.review.verdict, 'revise', 'score <= 3 deterministically overrides optimistic approve to revise')
eq(reviewRevise.review.needMoreReporting, true, 'review preserves needMoreReporting=true')
eq(reviewRevise.review.followUpQuestions.length, 1, 'review preserves followUpQuestions')
ok(
  'review auto-synthesizes revisionDirective when verdict=revise and directives array was empty',
  reviewRevise.review.revisionDirectives.length >= 1,
)

const reviewBadJson = validateAndRepairChiefEditorReview('not json at all')
eq(reviewBadJson.ok, false, 'malformed review returns ok:false with safe fallback')
eq(reviewBadJson.review.verdict, 'approve', 'malformed review falls back safely to approve so valid draft is kept')

// 12. V3 pro-review regressions (Critical #1, #2; Important #8, #10; Nit #1)
for (const vid of ['feature', 'economist', 'sciam', '3b1b', 'engblog', 'nature', 'poster']) {
  const def = GAZETTE_VOICE_STYLES[vid]
  eq(
    detectAiStyleWarnings([{ blocks: [{ type: 'paragraph', text: def.exemplar }] }]).length,
    0,
    `${vid} exemplar triggers 0 detectAiStyleWarnings`,
  )
  ok(`${vid} exemplar avoids 没有…而是… negative contrast framing`, !/没有[^。！？\n]{1,24}而是/.test(def.exemplar))
  ok(
    `${vid} topicTasteGuide stays cross-domain without repo/paper-specific leakage`,
    !/Sinkhorn-Knopp|双随机流形|三条静默闸门|零同源双闸门沙盒|梯度增益峰值从 3000/.test(def.topicTasteGuide || ''),
  )
}

ok(
  'isSensitiveRelPath exported and flags .env, credentials, keys, secrets',
  isSensitiveRelPath('.env') &&
    isSensitiveRelPath('config/credentials.json') &&
    isSensitiveRelPath('keys/prod.pem') &&
    !isSensitiveRelPath('src/core.js'),
)

const sensitiveDossier = computeGazetteMaterialDossier({
  scanResult: {
    rootPath: 'D:/SecRepo',
    files: [
      { relPath: 'src/core.js', name: 'core.js', tier: 1, sizeBytes: 1024, mtimeMs: 1000, readable: true },
      {
        relPath: 'config/credentials.json',
        name: 'credentials.json',
        tier: 1,
        sizeBytes: 512,
        mtimeMs: 1001,
        readable: true,
      },
      { relPath: 'secrets.yaml', name: 'secrets.yaml', tier: 1, sizeBytes: 512, mtimeMs: 1002, readable: true },
      { relPath: 'secret-key.png', name: 'secret-key.png', tier: 3, sizeBytes: 12000, mtimeMs: 1003, readable: true },
    ],
    git: { present: false, commits: [] },
  },
  isInitialIssue: true,
})
eq(
  sensitiveDossier.freshFiles.map((f) => f.relPath),
  ['src/core.js'],
  'computeGazetteMaterialDossier strips sensitive files from freshFiles',
)
eq(
  sensitiveDossier.pressPhotoCandidates.length,
  0,
  'computeGazetteMaterialDossier strips sensitive images from pressPhotoCandidates',
)

const notesTraversal = validateAndRepairSingleStory(
  JSON.stringify({
    kicker: '测试',
    headline: '安全溯源检验',
    blocks: [{ type: 'paragraph', text: '测试正文。' }],
    evidencePaths: ['src/core.js'],
    editorialNotes: {
      centralQuestion: '核心问题',
      investigatedSources: ['src/core.js', '../../outside.txt', '.env', 'C:\\Windows\\win.ini', 'aaa111', 'v2.1.0'],
      rounds: 1,
      verdict: 'approve',
      revisionSummary: '通过',
    },
  }),
  {
    isLead: true,
    topicHint: { id: 'sec-1', title: '安全', filePaths: ['src/core.js'] },
    validRelPaths: ['src/core.js', 'README.md'],
    fileByRelKey: issueFileMap,
    validCommitHashes: ['aaa111'],
    narrativeStance: 'independent',
    voiceStyle: 'engblog',
  },
)
eq(
  notesTraversal.story.editorialNotes.investigatedSources,
  ['src/core.js', 'aaa111'],
  'sanitizeEditorialNotes keeps only verified non-sensitive paths and valid commit SHAs',
)

const figBudgetStory = validateAndRepairSingleStory(
  JSON.stringify({
    kicker: '预算',
    headline: '单篇实图配额测试',
    blocks: [
      { type: 'figure', kind: 'image', path: 'docs/arch.png', caption: '图1' },
      { type: 'figure', kind: 'doc-page', path: 'docs/paper.pdf', page: 1, caption: '图2' },
      { type: 'paragraph', text: '测试段落。' },
    ],
    evidencePaths: ['src/core.js'],
  }),
  {
    isLead: false,
    maxRealFigures: 1,
    topicHint: { id: 'fb-1', title: '配额', filePaths: ['src/core.js'] },
    validRelPaths: ['src/core.js', 'docs/arch.png', 'docs/paper.pdf'],
    fileByRelKey: issueFileMap,
    narrativeStance: 'independent',
    voiceStyle: 'engblog',
  },
)
eq(
  figBudgetStory.story.figures.length,
  1,
  'validateAndRepairSingleStory enforces per-story maxRealFigures budget up front',
)

// 13. Gazette V4: 8-item briefs, inline [[diff:...]] sanitizer, verbatim code hydration & Fact-Checker guard
eq(GAZETTE_SPEC_LIMITS.maxBriefs, 8, 'V4 raises maxBriefs cap to 8')
const parsedDiffTok = parseInlineDiffTarget('lib/http-routes.js@e264b9d#L285-L300', 'exact 路由注册')
eq(parsedDiffTok.path, 'lib/http-routes.js', 'parseInlineDiffTarget extracts path')
eq(parsedDiffTok.commit, 'e264b9d', 'parseInlineDiffTarget extracts single commit SHA')
eq(parsedDiffTok.startLine, 285, 'parseInlineDiffTarget extracts startLine')
eq(parsedDiffTok.endLine, 300, 'parseInlineDiffTarget extracts endLine')
eq(parsedDiffTok.label, 'exact 路由注册', 'parseInlineDiffTarget extracts label')

const parsedRangeTok = parseInlineDiffTarget('src/core.js@aaa1111..bbb2222#L10-L18', '两提交合并变更')
eq(parsedRangeTok.fromCommit, 'aaa1111', 'parseInlineDiffTarget extracts fromCommit in range')
eq(parsedRangeTok.toCommit, 'bbb2222', 'parseInlineDiffTarget extracts toCommit in range')

const diffWarn = []
const sanitizedProse = sanitizeInlineDiffTokens(
  '路由在 [[diff:src/core.js@aaa111#L10-L15|核心路由]] 改为精确匹配，而幻觉 [[diff:ghost/fake.js#L1-L5|无效路径]] 与 [[diff:../secret.js|越界]] 被降级。',
  {
    validRelPaths: ['src/core.js'],
    validCommitHashes: ['aaa111'],
    warnings: diffWarn,
  },
)
ok(
  'sanitizeInlineDiffTokens preserves valid [[diff:...]] token and downgrades hallucinated/traversal tokens to plain labels',
  sanitizedProse.includes('[[diff:src/core.js@aaa111#L10-L15|核心路由]]') &&
    !sanitizedProse.includes('ghost/fake.js') &&
    sanitizedProse.includes('无效路径') &&
    !sanitizedProse.includes('../secret.js') &&
    diffWarn.length === 2,
)

const storyForHydration = {
  headline: '代码水合测试',
  blocks: [
    {
      type: 'code',
      path: 'src/core.js',
      startLine: 20,
      endLine: 22,
      lang: 'js',
      snippet: '// model paraphrased fake snippet',
      highlightLines: [2],
    },
    {
      type: 'code',
      path: 'src/core.js',
      lang: 'js',
      snippet: '// missing startLine must be flagged',
    },
  ],
}
const hydRes = await hydrateAndVerifyCodeBlocks(storyForHydration, {
  validRelPaths: ['src/core.js'],
  defaultCommit: 'aaa111',
  readLineRange: async ({ relPath, startLine, endLine }) => ({
    ok: true,
    relPath,
    startLine,
    endLine,
    snippet: 'const a = 1\nconst b = 2\nconst c = 3',
  }),
})
eq(hydRes.hydratedCount, 1, 'hydrateAndVerifyCodeBlocks hydrates valid code block')
eq(
  storyForHydration.blocks[0].snippet,
  'const a = 1\nconst b = 2\nconst c = 3',
  'hydrateAndVerifyCodeBlocks unconditionally overwrites model snippet with verbatim source lines',
)
eq(storyForHydration.blocks[0].verifiedSource, true, 'hydrated code block stamped verifiedSource=true')
eq(storyForHydration.blocks[0].highlightLines, [21], 'relative highlightLine [2] shifted cleanly to absolute [21]')
eq(hydRes.unverifiedBlocks.length, 1, 'block missing startLine reported in unverifiedBlocks')
eq(storyForHydration.blocks[1].verifiedSource, false, 'unverified code block stamped verifiedSource=false')

const fcForcedRevise = validateAndRepairFactCheckResult(
  JSON.stringify({
    verdict: 'approve', // model mistakenly approved despite blocker!
    summary: '发现 1 处单位错误',
    blockers: [
      {
        dimension: 'unitsAndNumbers',
        claim: 'mtimeMs 是整秒时间戳',
        reality: 'stat.mtimeMs 为 13 位毫秒级时间戳',
        fixInstruction: '将整秒改为毫秒',
      },
    ],
    checkedClaims: [{ claim: '5 条 exact 路由', status: 'verified', source: 'lib/http-routes.js:L285' }],
  }),
)
eq(fcForcedRevise.ok, true, 'validateAndRepairFactCheckResult parses valid JSON')
eq(fcForcedRevise.factCheck.verdict, 'revise', 'ANY blocker deterministically forces verdict=revise')
eq(fcForcedRevise.factCheck.blockers.length, 1, 'preserves structured blocker')
eq(fcForcedRevise.factCheck.checkedClaims.length, 1, 'preserves checkedClaims')

const fcDegraded = validateAndRepairFactCheckResult(JSON.stringify({ centralQuestion: 'wrong schema' }))
eq(fcDegraded.degraded, true, 'unrecognized JSON degrades cleanly without false blockers')
eq(fcDegraded.factCheck.verdict, 'degraded', 'degraded Fact-Check returns verdict=degraded')
ok('scoreFactCheckObject scores valid fact check > 0', scoreFactCheckObject({ verdict: 'approve', blockers: [] }) > 0)

const eightBriefsRaw = Array.from({ length: 10 }, (_, i) => ({
  title: `快讯 ${i + 1}`,
  text: `调整 [[diff:src/core.js@aaa111#L${i + 1}|第 ${i + 1} 处改动]] 说明。`,
  evidencePaths: ['src/core.js'],
  evidenceCommits: ['aaa111'],
}))
const eightBriefSpec = validateAndRepairGazetteSpec(
  {
    schemaVersion: 2,
    lensId: 'gazette',
    selectionMode: 'commits',
    selectedCommits: ['aaa111'],
    leadStory: {
      headline: '八条快讯与事实核查持久化测试',
      blocks: [{ type: 'paragraph', text: '正文引用 [[diff:src/core.js@aaa111#L1-L5|核心补丁]]。' }],
      evidencePaths: ['src/core.js'],
      factCheckNotes: {
        verdict: 'approve',
        summary: '核查通过',
        rounds: 1,
        checkedClaims: [{ claim: '核心补丁有效', status: 'verified', source: 'src/core.js:L1-L5' }],
      },
    },
    columns: [],
    briefs: eightBriefsRaw,
  },
  {
    validRelPaths: ['src/core.js'],
    validCommitHashes: ['aaa111'],
    fileByRelKey: issueFileMap,
  },
)
eq(eightBriefSpec.ok, true, 'V4 spec with 8 briefs, selectionMode & factCheckNotes validates cleanly')
eq(eightBriefSpec.spec.briefs.length, 8, 'briefs capped at 8 (up from 3)')
eq(eightBriefSpec.spec.selectionMode, 'commits', 'spec preserves selectionMode=commits')
eq(eightBriefSpec.spec.selectedCommits, ['aaa111'], 'spec preserves selectedCommits')
eq(eightBriefSpec.spec.leadStory.factCheckNotes.verdict, 'approve', 'spec preserves leadStory.factCheckNotes')

console.log(`prism-gazette-guard unit: ${checks} checks passed`)
