/**
 * Gazette ("专属报道") Host Lens (`lib/prism-lenses/gazette.js`):
 * - Stage 1 (`mode: 'pitch'`): code-level cross-issue deduplication, anti-padding quota,
 *   tracked-path promotion, wishlist/blocklist filtering & editorial pitch generation
 * - Stage 2 (`mode: 'publish'`): full-read Tier 1 (`<=128KB`) / Tier 2 (`<=15MB`) / Tier 3 (`<=10MB`)
 *   investigation, 3x3 stance/tone prompt injection, sequential Regular + Supplement printing
 * - Fast-track (`mode: 'fast-publish'`): pitch -> auto-approve -> publish
 * - On-demand `renderFigure` for local >=4KB press photos & arbitrary PDF/PPT/Office pages
 *
 * Zero module-level mutable state.
 */
import crypto from 'node:crypto'
import path from 'node:path'

import { rawFsp } from '../raw-fs.js'
import { classifyPrismFile, isFullReadEligible, isPressPhotoCandidate, readTier1FileText } from '../prism-scanner.js'
import { cropAndTrimPng, probeImageDimensions } from '../thumbs.js'
import { buildCompactTreeLines } from './briefing.js'
import {
  GAZETTE_NARRATIVE_ARCS,
  GAZETTE_NARRATIVE_STANCES,
  GAZETTE_SPEC_LIMITS,
  GAZETTE_VOICE_STYLES,
  computeGazetteMaterialDossier,
  hydrateAndVerifyCodeBlocks,
  inferDefaultGazetteVoice,
  isExcludedBySet,
  isSensitiveRelPath,
  normalizeGazetteArc,
  normalizeGazetteStance,
  normalizeGazetteVoice,
  partitionTopicsIntoEditions,
  resolveEffectiveInteractiveWidgets,
  scoreDossierObject,
  scoreFactCheckObject,
  scoreGazetteObject,
  scorePitchObject,
  scoreReviewObject,
  scoreStoryObject,
  validateAndRepairChiefEditorReview,
  validateAndRepairFactCheckResult,
  validateAndRepairGazetteSpec,
  validateAndRepairPitchSpec,
  validateAndRepairReportingDossier,
  validateAndRepairSingleStory,
} from './gazette-guard.js'
import {
  buildArchetypePitchGuidance,
  buildArchetypePublishGuidance,
  buildChiefEditorReviewPrompt,
  buildFactCheckSystemPrompt,
  buildReporterDossierPrompt,
  buildSingleStoryWriterPrompt,
} from './gazette-styles.js'

const MAX_CHIEF_EDITOR_ROUNDS = 2
const SCOUT_STEP_TIMEOUT_MS = 120000
const REPORTER_STEP_TIMEOUT_MS = 180000
const WRITER_STEP_TIMEOUT_MS = 150000
const REVIEW_STEP_TIMEOUT_MS = 90000
const FACT_CHECK_STEP_TIMEOUT_MS = 120000
const PREP_IO_CONCURRENCY = 6

async function runWithConcurrency(items, concurrency, worker) {
  const list = Array.isArray(items) ? items : []
  if (list.length === 0) return
  const limit = Math.max(1, Math.min(Number(concurrency) || PREP_IO_CONCURRENCY, list.length))
  let cursor = 0
  const runners = Array.from({ length: limit }, async () => {
    while (cursor < list.length) {
      const idx = cursor
      cursor += 1
      await worker(list[idx], idx)
    }
  })
  await Promise.all(runners)
}

function normalizeEditorialDepth(raw, fallback = 'deep') {
  const clean = String(raw || '')
    .trim()
    .toLowerCase()
  if (clean === 'deep' || clean === 'fast') return clean
  return fallback === 'fast' ? 'fast' : 'deep'
}

const MIME_BY_IMAGE_EXT = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
})

function normalizeRelKey(value) {
  return String(value == null ? '' : value)
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+|\/+$/g, '')
    .toLowerCase()
}

function formatIssueLabel(issueNo, supplementIndex = 0) {
  const base = `NO.${String(Math.max(1, Number(issueNo) || 1)).padStart(2, '0')}`
  const idx = Math.max(0, Math.round(Number(supplementIndex) || 0))
  if (idx === 0) return base
  if (idx === 1) return `${base} · 增刊`
  return `${base} · 增刊 ${String.fromCharCode(64 + idx)}`
}

function formatNumberedSource(text, maxChars = 14000) {
  const raw = String(text || '').replace(/\r\n/g, '\n')
  if (!raw) return ''
  const lines = raw.split('\n')
  const out = []
  let chars = 0
  for (let i = 0; i < lines.length; i += 1) {
    const row = `${String(i + 1).padStart(4, ' ')} | ${lines[i]}`
    if (chars + row.length + 1 > maxChars && out.length > 0) {
      out.push(`... (截断于第 ${i} 行，共 ${lines.length} 行)`)
      break
    }
    out.push(row)
    chars += row.length + 1
  }
  return out.join('\n')
}

function detectRepoBackgroundDocs(scanResult, excludedSet = new Set()) {
  const files = scanResult && Array.isArray(scanResult.files) ? scanResult.files : []
  const scored = []
  for (const f of files) {
    if (!f || !f.relPath || f.tier !== 1) continue
    if (isExcludedBySet(f.relPath, excludedSet) || isSensitiveRelPath(f.relPath)) continue
    const rel = String(f.relPath).replace(/\\/g, '/')
    const lower = rel.toLowerCase()
    let priority = 0
    if (/(?:^|\/)pitfalls\.md$/.test(lower)) priority = 100
    else if (/(?:^|\/)changelog\.md$/.test(lower)) priority = 90
    else if (/docs\/dev\/.*\.md$/.test(lower)) priority = 80
    else if (/docs\/superpowers\/plans\/.*\.md$/.test(lower)) priority = 70
    else if (/docs\/wiki\/.*\.md$/.test(lower)) priority = 60
    else if (/(?:^|\/)(?:architecture|decisions|adr)\.md$/.test(lower)) priority = 55
    if (priority > 0) scored.push({ rel, priority, mtimeMs: Number(f.mtimeMs) || 0 })
  }
  scored.sort((a, b) => b.priority - a.priority || b.mtimeMs - a.mtimeMs)
  return scored.slice(0, 10).map((s) => s.rel)
}

function resolveCommitSelection({ body = {}, scanResult, dossier = null } = {}) {
  const gitCommits =
    scanResult && scanResult.git && scanResult.git.present && Array.isArray(scanResult.git.commits)
      ? scanResult.git.commits
      : []
  const commitByKey = new Map()
  const indexByHash = new Map()
  gitCommits.forEach((c, idx) => {
    if (!c || !c.hash) return
    const h = String(c.hash).trim()
    indexByHash.set(h.toLowerCase(), idx)
    commitByKey.set(h.toLowerCase(), h)
    if (c.shortHash) commitByKey.set(String(c.shortHash).trim().toLowerCase(), h)
    if (h.length >= 7) commitByKey.set(h.slice(0, 7).toLowerCase(), h)
  })

  const rawMode = String(body.selectionMode || '')
    .trim()
    .toLowerCase()
  const freshCommits = dossier && Array.isArray(dossier.freshCommits) ? dossier.freshCommits : []
  const rawSelected = Array.isArray(body.selectedCommits) ? body.selectedCommits : []
  const resolvedSelected = []
  const seen = new Set()
  for (const sha of rawSelected) {
    const matched = commitByKey.get(
      String(sha || '')
        .trim()
        .toLowerCase(),
    )
    if (!matched || seen.has(matched.toLowerCase())) continue
    seen.add(matched.toLowerCase())
    resolvedSelected.push(matched)
  }

  let selectionMode = 'folder'
  if (rawMode === 'folder') {
    selectionMode = 'folder'
  } else if (rawMode === 'commits') {
    selectionMode = gitCommits.length > 0 ? 'commits' : 'folder'
  } else if (resolvedSelected.length > 0 && gitCommits.length > 0 && body.includeGit !== false) {
    selectionMode = 'commits'
  } else if (gitCommits.length > 0 && freshCommits.length > 0 && body.includeGit !== false && !body.reprintCurrent) {
    selectionMode = 'commits'
  }

  let selectedCommits = []
  if (selectionMode === 'commits') {
    if (resolvedSelected.length > 0) {
      selectedCommits = resolvedSelected
    } else if (freshCommits.length > 0) {
      selectedCommits = [freshCommits[0].hash]
    } else if (gitCommits.length > 0) {
      selectedCommits = [gitCommits[0].hash]
    }
    // Sort newest-first matching git log order
    selectedCommits.sort((a, b) => {
      const ia = indexByHash.has(a.toLowerCase()) ? indexByHash.get(a.toLowerCase()) : 9999
      const ib = indexByHash.has(b.toLowerCase()) ? indexByHash.get(b.toLowerCase()) : 9999
      return ia - ib
    })
  }

  const singleCommit = selectedCommits.length === 1 ? selectedCommits[0] : ''
  const toCommit = selectedCommits.length > 1 ? selectedCommits[0] : ''
  const fromCommit = selectedCommits.length > 1 ? selectedCommits[selectedCommits.length - 1] : ''
  return { selectionMode, selectedCommits, singleCommit, fromCommit, toCommit }
}

function formatCommitManifestSummary(manifest) {
  if (!manifest || !manifest.ok) return ''
  const parts = []
  const commits = Array.isArray(manifest.commits) ? manifest.commits : []
  if (commits.length > 0) {
    const commitLines = commits.map((c) => {
      const bodySnippet = c.body ? `\n  说明：${String(c.body).replace(/\s+/g, ' ').slice(0, 320)}` : ''
      return `- ${c.shortHash} (${c.date}) ${c.author}: ${c.subject}${bodySnippet}`
    })
    parts.push(`## 选定 Commit 列表（共 ${commits.length} 条）\n${commitLines.join('\n')}`)
  }
  const hw = Array.isArray(manifest.handwrittenFiles) ? manifest.handwrittenFiles : []
  if (hw.length > 0) {
    const hwLines = hw.map(
      (f) =>
        `- [${f.status || 'M'}] ${f.relPath} (+${f.added || 0} -${f.removed || 0}${f.prevPath ? `, 改名自 ${f.prevPath}` : ''})`,
    )
    parts.push(
      `## 本次提交全部手写改动文件清单（共 ${hw.length} 个，必须 100% 分配至头版/专栏或侧栏快讯）\n${hwLines.join('\n')}`,
    )
  }
  const gen = Array.isArray(manifest.generatedFiles) ? manifest.generatedFiles : []
  if (gen.length > 0) {
    const addSum = gen.reduce((s, f) => s + (Number(f.added) || 0), 0)
    const delSum = gen.reduce((s, f) => s + (Number(f.removed) || 0), 0)
    const names = gen
      .slice(0, 6)
      .map((f) => f.relPath)
      .join(', ')
    parts.push(
      `## 构建产物 / 锁文件体量变动摘要（仅作体量背景，严禁单独成栏或通读）\n共 ${gen.length} 个文件（${names}${gen.length > 6 ? ' 等' : ''}），合计 +${addSum} / -${delSum} 行`,
    )
  }
  return parts.join('\n\n')
}

function buildSidebarBriefsForEdition({
  voiceStyle,
  rawBriefCandidates = [],
  commitManifest = null,
  editionStories = [],
  selectedCommits = [],
  validRelPaths = [],
}) {
  if (voiceStyle === 'poster' || voiceStyle === '3b1b') return []
  const validPathMap = new Map()
  for (const p of validRelPaths) {
    const clean = String(p || '')
      .trim()
      .replace(/\\/g, '/')
      .replace(/^\/+|\/+$/g, '')
    if (clean) validPathMap.set(clean.toLowerCase(), clean)
  }
  const coveredKeys = new Set()
  for (const st of editionStories) {
    if (!st) continue
    for (const p of Array.isArray(st.evidencePaths) ? st.evidencePaths : []) {
      const k = normalizeRelKey(p)
      if (k) coveredKeys.add(k)
    }
  }
  const out = []
  const briefPathKeys = new Set()
  const fallbackCommits = Array.isArray(selectedCommits) ? selectedCommits.slice(0, 2) : []

  for (const cand of Array.isArray(rawBriefCandidates) ? rawBriefCandidates : []) {
    if (out.length >= GAZETTE_SPEC_LIMITS.maxBriefs) break
    if (!cand || typeof cand !== 'object') continue
    const files = (Array.isArray(cand.filePaths) ? cand.filePaths : [])
      .map((p) => validPathMap.get(normalizeRelKey(p)) || '')
      .filter(Boolean)
    const text = String(cand.summary || cand.text || '').trim()
    if (!text && files.length === 0) continue
    const primaryKey = files[0] ? normalizeRelKey(files[0]) : ''
    if (primaryKey && briefPathKeys.has(primaryKey)) continue
    if (primaryKey) briefPathKeys.add(primaryKey)
    out.push({
      title: String(cand.title || (files[0] ? path.basename(files[0]) : '变更快讯')).slice(0, 34),
      text: text || `同步调整 ${files.join('、')}。`,
      evidencePaths: files.slice(0, 3),
      evidenceCommits:
        Array.isArray(cand.commitHashes) && cand.commitHashes.length > 0
          ? cand.commitHashes.slice(0, 2)
          : fallbackCommits,
    })
  }

  const hwFiles =
    commitManifest && Array.isArray(commitManifest.handwrittenFiles) ? commitManifest.handwrittenFiles : []
  for (const f of hwFiles) {
    if (out.length >= GAZETTE_SPEC_LIMITS.maxBriefs) break
    const k = normalizeRelKey(f.relPath)
    if (!k || coveredKeys.has(k) || briefPathKeys.has(k)) continue
    const real = validPathMap.get(k) || f.relPath
    if (!real || isSensitiveRelPath(real)) continue
    briefPathKeys.add(k)
    const statusLabel =
      f.status === 'A' ? '新增' : f.status === 'D' ? '移除' : f.status === 'R' ? '重命名并调整' : '更新'
    out.push({
      title: path.basename(real).slice(0, 34),
      text: `${statusLabel} ${real}（+${f.added || 0} / -${f.removed || 0} 行），点击下方 Diff 胶囊可查看逐行改动。`,
      evidencePaths: [real],
      evidenceCommits: fallbackCommits,
    })
  }

  const genFiles = commitManifest && Array.isArray(commitManifest.generatedFiles) ? commitManifest.generatedFiles : []
  if (genFiles.length > 0 && out.length < GAZETTE_SPEC_LIMITS.maxBriefs) {
    const addSum = genFiles.reduce((s, f) => s + (Number(f.added) || 0), 0)
    const delSum = genFiles.reduce((s, f) => s + (Number(f.removed) || 0), 0)
    out.push({
      title: '构建产物与锁文件体量同步',
      text: `同步刷新 ${genFiles.length} 份构建产物/锁文件（合计 +${addSum} / -${delSum} 行），无手写业务逻辑变更。`,
      evidencePaths: genFiles
        .slice(0, 2)
        .map((f) => validPathMap.get(normalizeRelKey(f.relPath)) || '')
        .filter(Boolean),
      evidenceCommits: fallbackCommits,
    })
  }

  return out.slice(0, GAZETTE_SPEC_LIMITS.maxBriefs)
}

function buildPitchSystemPrompt({
  minStories,
  maxStories,
  narrativeStance,
  toneStyle,
  customEditorialNotes = '',
  useReadonlyScout = false,
  investigateRootPath = '',
  excludedPaths = [],
  selectionMode = 'folder',
  selectedCommits = [],
  backgroundDocPaths = [],
}) {
  const stanceMeta = GAZETTE_NARRATIVE_STANCES[narrativeStance] || GAZETTE_NARRATIVE_STANCES.independent
  const voiceId = normalizeGazetteVoice(toneStyle, 'auto')
  const archetypePitch = buildArchetypePitchGuidance({ requestedVoiceId: voiceId, customEditorialNotes })
  const isCommitMode = selectionMode === 'commits' && Array.isArray(selectedCommits) && selectedCommits.length > 0
  const lines = [
    '你是匹诺曹桌面（DSH Pinocchio）「棱镜 · 专属报道（Gazette）」的调查报刊主编。',
    isCommitMode
      ? `现在是【第一阶段：Commit 专刊选题侦察】，本期锁定聚焦于用户选定的 ${selectedCommits.length} 条提交（${selectedCommits.map((s) => String(s).slice(0, 7)).join(', ')}）。你的职责是审视本次提交的完整手写改动清单与背景文档，按子系统/工程主题拆分深度报道并把零碎改动编排进侧栏快讯。`
      : '现在是【第一阶段：编辑部选题侦察】，你的职责是从新鲜未报道的目录素材与 Git 演进脉络中，找出真正值得写进本期报纸的故事选题，并点名最相关的白名单文件。',
    `本期叙事立场：${stanceMeta.label} — ${stanceMeta.promptRule}`,
    archetypePitch,
  ]
  if (useReadonlyScout && investigateRootPath) {
    lines.push(
      '【主动只读侦察权限与红线】',
      `- 你已获得目标目录（${investigateRootPath}）的纯本地只读侦察权限，可按需读取/检索关键文件或只读 git show/diff/log 来验证选题是否真有干货，而不是只凭文件名或 commit summary 盲猜。`,
      '- 严禁写入/修改任何文件，严禁联网请求，严禁读取 .env / *.pem / *.key / *secret* / *credential* / .git/config 等敏感凭据。',
      excludedPaths.length > 0 ? `- 严禁进入或读取用户排除路径：${excludedPaths.join(', ')}。` : '',
    )
  }
  if (Array.isArray(backgroundDocPaths) && backgroundDocPaths.length > 0) {
    lines.push(`- 仓库背景文档线索（可只读查阅以理解改动根因与坑点）：${backgroundDocPaths.slice(0, 8).join(', ')}。`)
  }
  lines.push(
    '硬性编辑铁律：',
    `1. 严禁为了凑数硬找选题！本期篇数范围严格为 ${minStories}～${maxStories} 篇：若真实独立高价值故事只有 1～2 个，就只提 1～2 个；若单次 commit 跨越多个子系统，按主题拆成 1 篇头版 + 0～3 篇深度专栏，绝不把毫不相干的改动硬拼成“文件清单大杂烩”。`,
    isCommitMode
      ? '2. 【Commit 专刊 100% 覆盖铁律】：下方【本次提交全部手写改动文件清单】中的每一个手写文件，都必须明确分配去处——核心子系统改动归入 topics[].filePaths（每篇可绑定最多 8 个核心文件），一两句话就能说清的小改/文档/测试同步归入 briefCandidates[]（最多 8 条侧栏快讯）；构建产物/锁文件只作体量背景，不单独占专栏！'
      : '2. 严禁把未改动的旧闻文件重新当作主选题；严禁臆造目录中不存在的文件路径或 Git commit hash。',
    isCommitMode
      ? '3. 每个深度选题绑定 1～8 个核心改动文件并附上关联 commitHashes，给出尖锐具体的 centralQuestion 与 coherenceScope（必须追问「为什么改、为什么有必要、解决了什么问题」）。'
      : '3. 每个选题最多绑定 4 个核心相关文件（仅可从下方【新鲜可选文件】或【点名指定路径】中选择），并给出尖锐具体的 centralQuestion 与 coherenceScope。',
    '严格只输出一个合法 JSON 对象（以 { 开头，以 } 结束，不要任何前后寒暄）：',
    '{',
    '  "mastheadTitle": "若尚未定刊名，结合目录气质拟定一个高品位报纸刊名（如《DSH 工程纪事》），已有刊名则沿用",',
    '  "recommendedVoice": "feature | economist | sciam | 3b1b | engblog | nature | poster",',
    '  "topics": [',
    '    {',
    '      "id": "topic-1",',
    '      "title": "拟定新闻标题（<= 48 字，拒绝公文腔）",',
    '      "angle": "一句话说明为什么值得报道及切入角度（<= 110 字）",',
    '      "centralQuestion": "本篇报道必须回答的单一核心问题（<= 80 字，让读完的人记住一个清晰答案）",',
    '      "coherenceScope": "聚焦边界：明确本篇主写什么、主动舍弃哪些无关枝节（<= 110 字）",',
    `      "narrativeStance": "independent | communicative | commentary（默认 ${stanceMeta.id}）",`,
    '      "narrativeArc": "auto | micro-to-macro | macro-to-micro | intuition-first | diagnostic | assertion-first",',
    '      "suggestedVisual": "concept-flow | before-after | evolution-timeline | stat-strip | economist-chart | doc-page | code | widget",',
    '      "filePaths": ["relative/path/to/file.js"],',
    '      "commitHashes": ["shortOrFullSha"],',
    '      "wishlistId": "若响应了下方点名选题则填其 id，否则留空字符串"',
    '    }',
    '  ],',
    '  "briefCandidates": [',
    '    { "title": "1-2句话说明白的次要改动标题", "summary": "一两句话讲清改了什么以及为什么改", "filePaths": ["relative/path.js"], "commitHashes": ["shortSha"] }',
    '  ]',
    '}',
  )
  return lines.filter(Boolean).join('\n')
}

function buildPitchUserPrompt({
  scanResult,
  excludedSet,
  dossier,
  editorialConfig,
  previousIssues,
  anchorSnippets,
  selectionMode = 'folder',
  commitManifest = null,
  backgroundDocPaths = [],
}) {
  const parts = []
  parts.push(`# 目标目录\n${scanResult.rootPath}`)
  if (editorialConfig && editorialConfig.mastheadTitle) {
    parts.push(`# 已有刊名（请沿用）\n${editorialConfig.mastheadTitle}`)
  }
  parts.push(
    `# 目录概况\n总文件: ${scanResult.stats.totalFiles}, 子目录: ${scanResult.stats.totalDirs}, 总大小: ${scanResult.stats.totalBytes} B\n发刊模式: ${selectionMode === 'commits' ? 'Commit 专刊模式' : '目录综合采编模式'}\n本期建议篇数上限: ${dossier.quota.minStories}～${dossier.quota.maxStories} 篇（档位: ${dossier.quota.tier}）`,
  )

  if (selectionMode === 'commits' && commitManifest && commitManifest.ok) {
    parts.push(
      `# 🎯 本期锁定 Commit 完整改动清单（最高优先级采编范围）\n${formatCommitManifestSummary(commitManifest)}`,
    )
  }

  if (Array.isArray(backgroundDocPaths) && backgroundDocPaths.length > 0) {
    parts.push(
      `# 📚 仓库背景文档线索（建议核查 pitfalls / CHANGELOG / 设计文档）\n${backgroundDocPaths.map((p) => `- ${p}`).join('\n')}`,
    )
  }

  if (dossier.activeWishlist.length > 0) {
    const wishLines = dossier.activeWishlist.map(
      (w) =>
        `- [id=${w.id}] (${w.persistent ? '常驻关注' : '本期单次点名'}) ${w.topic}` +
        (w.targetPaths && w.targetPaths.length > 0 ? ` | 关联路径: ${w.targetPaths.join(', ')}` : ''),
    )
    parts.push(`# 📌 读者点名选题（高优先级满足）\n${wishLines.join('\n')}`)
  }

  if (dossier.trackedHits.length > 0) {
    const hitLines = dossier.trackedHits.map(
      (f) => `- ${f.relPath} (Tier ${f.tier}, ${f.sizeBytes} B, 持续追踪有新变动)`,
    )
    if (dossier.trackedOverflowNotes.length > 0)
      hitLines.push(...dossier.trackedOverflowNotes.map((n) => `- 说明: ${n}`))
    parts.push(`# 📡 持续追踪素材本期新变动（优先保送）\n${hitLines.join('\n')}`)
  }

  if (dossier.effectiveBlocklist.length > 0) {
    parts.push(`# 🚫 话题黑名单（严禁围绕以下题材立项）\n${dossier.effectiveBlocklist.map((b) => `- ${b}`).join('\n')}`)
  }

  if (Array.isArray(previousIssues) && previousIssues.length > 0) {
    const prevLines = previousIssues.slice(0, 6).map((iss) => `- ${iss.issueLabel}: ${iss.headline || iss.issueLabel}`)
    parts.push(`# 往期已发刊目（避免重复旧闻角度）\n${prevLines.join('\n')}`)
  }

  parts.push(`# 目录结构概览\n${buildCompactTreeLines(scanResult, excludedSet, { isSkippedPath: isSensitiveRelPath })}`)

  const freshSample = dossier.freshFiles.slice(0, 60)
  if (freshSample.length > 0) {
    const fileLines = freshSample.map(
      (f) => `- ${f.relPath} (T${f.tier}, ${f.sizeBytes} B${f.isAnchor ? ', 锚点' : ''})`,
    )
    parts.push(
      `# 新鲜可选文件（已通过代码去重与体积上限校验，共 ${dossier.freshFiles.length} 个）\n${fileLines.join('\n')}`,
    )
  }

  if (dossier.freshCommits.length > 0) {
    const cLines = dossier.freshCommits
      .slice(0, 35)
      .map((c) => `- ${c.shortHash} (${c.date}) ${c.author}: ${c.subject} [+${c.added} -${c.removed}]`)
    parts.push(
      `# 新鲜未报 Git 提交历史（分支 ${(scanResult.git && scanResult.git.branch) || 'HEAD'}）\n${cLines.join('\n')}`,
    )
  }

  if (anchorSnippets.length > 0) {
    parts.push(
      `# 锚点文档摘录（供理解项目背景）\n${anchorSnippets.map((a) => `## ${a.relPath}\n${a.text}`).join('\n\n')}`,
    )
  }

  return parts.join('\n\n')
}

function buildPublishSystemPrompt({
  narrativeStance,
  voiceStyle,
  allowInteractiveWidgets,
  customEditorialNotes = '',
  approvedTopics,
  isSupplement,
  issueLabel,
}) {
  const defaultStanceMeta = GAZETTE_NARRATIVE_STANCES[narrativeStance] || GAZETTE_NARRATIVE_STANCES.independent
  const resolvedVoice = voiceStyle === 'auto' ? 'feature' : normalizeGazetteVoice(voiceStyle, 'feature')
  const voiceDef = GAZETTE_VOICE_STYLES[resolvedVoice] || GAZETTE_VOICE_STYLES.feature
  const archetypeGuide = buildArchetypePublishGuidance({
    voiceId: resolvedVoice,
    arcId: voiceDef.defaultArc,
    allowInteractiveWidgets,
    customEditorialNotes,
  })
  const topicCount = Math.max(1, approvedTopics.length)
  return [
    `你是匹诺曹桌面（DSH Pinocchio）「棱镜 · 专属报道（Gazette）」的资深主笔，正在以【${voiceDef.label} · ${voiceDef.benchmark}】流派出版 ${issueLabel}${isSupplement ? '（增刊特辑）' : ''}。`,
    `整刊默认叙事立场：${defaultStanceMeta.label} — ${defaultStanceMeta.promptRule}`,
    archetypeGuide,
    '篇幅与结构要求：',
    resolvedVoice === 'poster'
      ? '- BetterPoster 展板模式：每篇必须给出 C 位大字 punchline（18～42 字完整断言）与 punchlineHighlights（2～4 个关键词/指标），正文保持短促断言 + 视觉证据弹药，briefs 返回空数组 []；'
      : '- leadStory（头版头条）：自然展开 650～1200 字，使用 blocks[] 有机穿插 paragraph、subhead、callout、figure、pullquote（以及在契合处穿插 code / equation / widget），段落句意完整；',
    `- columns（副刊专栏/延伸展板）：严格对应除头版外的其余 ${Math.max(0, topicCount - 1)} 个核准选题（若核准选题只有 1 个，columns 返回空数组 []，严禁凑数）；`,
    resolvedVoice === '3b1b' || resolvedVoice === 'poster'
      ? '- briefs：当前流派不设报眼快讯，返回空数组 []；'
      : '- briefs（报眼快讯）：0～8 条（每条 <= 150 字），补充一两句话能说明白的次要改动线索；',
    '- 行内富文本：paragraph.text 支持 **核心词/概念**（流派强调色加粗）、==关键判断句==（墨色加粗+主题色细下划线）、*斜体*、`短概念`、$行内LaTeX公式$、[^1] 上标引用与 [[diff:relative/path.js@sha#L10-L25|简短说明]] 局部 Diff 胶囊；请克制使用 **加粗** 与 ==下划线重点==（平均每 2～3 段 1 处，切忌整段标亮）。',
    '- figure 块（每篇 0～3 张，其中真实本地图片 image 与文档页 doc-page 仍受每篇 <= 2、整刊 <= 5 约束）：支持 kind="image" | "doc-page" | "concept-flow" | "before-after" | "evolution-timeline" | "stat-strip" | "economist-chart" | "commit-pulse" | "diff-balance" | "category-mix"；',
    '- 证据铁律：每个核准选题绑定的文件必须真正采纳进报道与 evidencePaths；code 块请填写精确 path + startLine + endLine（宿主将逐行水合真实源码），严禁臆造路径或 commit hash。',
    '严格只输出一个合法 JSON 对象（直接以 { 开头、以 } 结束，不要输出任何前置思考或额外解释），符合 gazette v2 契约：',
    '{',
    '  "schemaVersion": 2,',
    '  "lensId": "gazette",',
    `  "voiceStyle": "${resolvedVoice}",`,
    '  "mastheadTitle": "报纸刊名",',
    '  "editionSummary": "一句话本期导读（<= 88 字）",',
    '  "leadStory": {',
    '    "kicker": "栏目眉题 / 学科 Strapline",',
    '    "headline": "主标题",',
    '    "deck": "引题导语 / Nature Standfirst",',
    '    "punchline": "核心断言（poster 必填，其余流派可选）",',
    '    "punchlineHighlights": ["高亮关键词或数字"],',
    '    "narrativeStance": "independent | communicative | commentary",',
    '    "narrativeArc": "micro-to-macro | macro-to-micro | intuition-first | diagnostic | assertion-first",',
    '    "blocks": [',
    '      { "type": "paragraph", "text": "完整段落，克制使用 **核心词**、==关键判断==、`概念`、$E=mc^2$ 与 [^1]" },',
    '      { "type": "subhead", "text": "小节副标题（推荐「2~10字短锚词：后半句展开」双段结构）" },',
    '      { "type": "callout", "variant": "ponder | mechanism | limitation | tradeoff | in-brief | note", "title": "卡片标题（可带「短标签：具体问题/结论」结构）", "text": "正文", "items": ["要点1"] },',
    '      { "type": "figure", "kind": "concept-flow", "caption": "图注", "nodes": [{ "id": "a", "label": "输入" }, { "id": "b", "label": "处理", "accent": true }], "edges": [{ "from": "a", "to": "b", "label": "流转" }] },',
    '      { "type": "figure", "kind": "before-after", "caption": "前后对比", "beforeTitle": "旧方案", "beforeItems": ["问题"], "afterTitle": "新方案", "afterItems": ["改进"], "deltaSummary": "核心收益" },',
    '      { "type": "figure", "kind": "economist-chart", "tag": "DATA", "title": "图标题", "unit": "ms", "items": [{ "label": "基线", "value": 42 }, { "label": "优化后", "value": 12, "highlight": true }], "caption": "图注" },',
    '      { "type": "figure", "kind": "stat-strip", "stats": [{ "label": "指标", "value": "12ms", "delta": "-71%", "tone": "positive" }], "caption": "图注" },',
    '      { "type": "figure", "kind": "evolution-timeline", "events": [{ "step": "01", "title": "阶段一", "detail": "简述" }], "caption": "图注" },',
    '      { "type": "figure", "kind": "image | doc-page", "path": "relative/path", "page": 1, "region": "full | top | middle | bottom", "caption": "图注" },',
    '      { "type": "code", "path": "relative/path", "lang": "js", "snippet": "最多 18 行关键代码", "highlightLines": [2], "caption": "代码说明" },',
    '      { "type": "equation", "tex": "T(n) = T_s + \\\\frac{T_p}{n}", "caption": "公式说明" },',
    '      { "type": "pullquote", "text": "拔萃金句" }',
    allowInteractiveWidgets
      ? '      ,{ "type": "widget", "title": "交互实验标题", "caption": "操作提示", "html": "<style>...</style><div>...</div><script>...</script>", "height": 280 }'
      : '',
    '    ],',
    '    "references": [{ "index": 1, "path": "relative/path", "label": "简短文献/模块说明" }],',
    '    "evidencePaths": ["relative/path"],',
    '    "evidenceCommits": ["sha"]',
    '  },',
    '  "columns": [],',
    '  "briefs": []',
    '}',
  ]
    .filter(Boolean)
    .join('\n')
}

function buildPublishUserPrompt({
  scanResult,
  mastheadTitle,
  approvedTopics,
  tier1Contents,
  readonlyTargets,
  commitPatches,
  pressPhotoCandidates,
  defaultStance,
}) {
  const parts = []
  parts.push(
    `# 报刊信息\n目标目录: ${scanResult.rootPath}\n指定刊名: ${mastheadTitle || '（请由主编结合目录气质拟定）'}`,
  )

  const topicLines = approvedTopics.map((t, idx) => {
    const stId = normalizeGazetteStance(t.narrativeStance, defaultStance)
    const stMeta = GAZETTE_NARRATIVE_STANCES[stId] || GAZETTE_NARRATIVE_STANCES.independent
    const arcId = normalizeGazetteArc(t.narrativeArc, 'auto')
    const arcMeta = GAZETTE_NARRATIVE_ARCS[arcId] || GAZETTE_NARRATIVE_ARCS.auto
    const slot = idx === 0 ? '头版头条 leadStory' : `副刊专栏 columns[${idx - 1}]`
    return [
      `${idx + 1}. [${slot}] 标题：${t.title}`,
      t.angle ? `   切入角度：${t.angle}` : '',
      `   本篇叙事立场：${stMeta.label}（${stMeta.id}）— ${stMeta.promptRule}`,
      arcId !== 'auto' ? `   本篇指定叙事弧光：${arcMeta.label}（${arcMeta.id}）— ${arcMeta.hint}` : '',
      t.suggestedVisual ? `   建议主力视觉块：${t.suggestedVisual}` : '',
      `   必采核心文件：${(t.filePaths || []).length > 0 ? t.filePaths.join(', ') : '（结合上下文自由采证）'}`,
      (t.commitHashes || []).length > 0 ? `   关联提交：${t.commitHashes.join(', ')}` : '',
    ]
      .filter(Boolean)
      .join('\n')
  })
  parts.push(`# 编辑部核准签发选题（请严格按序采写，严禁遗漏必采文件）\n${topicLines.join('\n\n')}`)

  if (pressPhotoCandidates.length > 0) {
    const photoLines = pressPhotoCandidates
      .slice(0, 16)
      .map((f) => `- ${f.relPath} (${Math.round((Number(f.sizeBytes) || 0) / 1024)} KB)`)
    parts.push(`# 目录可用真实图片候选（kind="image"，每篇最多选 2 张，不合适可不选）\n${photoLines.join('\n')}`)
  }

  if (tier1Contents.length > 0) {
    const blocks = tier1Contents.map((item) => `## FILE: ${item.relPath}\n${item.text}`)
    parts.push(`# 已全文读取的核准素材（Tier 1）\n${blocks.join('\n\n')}`)
  }

  if (commitPatches.length > 0) {
    const blocks = commitPatches.map((c) => `## COMMIT: ${c.hash} (${c.date}) ${c.author} — ${c.subject}\n${c.patch}`)
    parts.push(`# 核准关联 Git 提交 Diff 摘录\n${blocks.join('\n\n')}`)
  }

  if (readonlyTargets.length > 0) {
    const allowLines = readonlyTargets.map(
      (f) => `- relPath: ${f.relPath} | readPath: ${f.stagedPath || f.absPath} (Tier ${f.tier})`,
    )
    parts.push(
      [
        '# 核准富文档/图片全文读取白名单（Channel 2）',
        '请通过内置只读文档/视觉读取工具完整阅读下列 readPath（在最终 JSON 的 evidencePaths 与 figures.path 中严格写对应的 relPath）；',
        '对于 PDF / PPT / Word，阅读完后如需配图，可在 figures 中以 kind="doc-page" 自由指定最能佐证报道的任意页码 page（不限于第 1 页），每篇最多 2 张；',
        '严禁执行终端/Shell 命令，严禁扫描未列出的路径：',
        ...allowLines,
      ].join('\n'),
    )
  }

  return parts.join('\n\n')
}

function buildReporterUserPrompt({
  scanResult,
  topic,
  tier1Contents = [],
  commitPatches = [],
  fileDiffs = [],
  commitManifestSummary = '',
  backgroundDocPaths = [],
  readonlyTargets = [],
  pressPhotoCandidates = [],
  excludedSet = new Set(),
  blocklist = [],
  previousDossier = null,
  followUpQuestions = [],
}) {
  const parts = []
  parts.push(`# 调查根目录\n${scanResult.rootPath}`)
  parts.push(
    [
      '# 本篇采访委托单',
      `标题：${topic.title}`,
      topic.centralQuestion ? `核心问题：${topic.centralQuestion}` : '',
      topic.angle ? `切入角度：${topic.angle}` : '',
      topic.coherenceScope ? `聚焦边界：${topic.coherenceScope}` : '',
      (topic.filePaths || []).length > 0 ? `核心必查文件：${topic.filePaths.join(', ')}` : '',
      (topic.commitHashes || []).length > 0 ? `起点提交：${topic.commitHashes.join(', ')}` : '',
    ]
      .filter(Boolean)
      .join('\n'),
  )

  if (commitManifestSummary) {
    parts.push(`# 本次提交完整文件与说明清单\n${commitManifestSummary}`)
  }

  if (Array.isArray(backgroundDocPaths) && backgroundDocPaths.length > 0) {
    parts.push(
      `# 仓库背景文档线索（建议检索 pitfalls / CHANGELOG / 设计文档核对根因）\n${backgroundDocPaths.map((p) => `- ${p}`).join('\n')}`,
    )
  }

  if (Array.isArray(blocklist) && blocklist.length > 0) {
    parts.push(`# 🚫 话题黑名单（严禁围绕以下题材取材）\n${blocklist.map((b) => `- ${b}`).join('\n')}`)
  }

  parts.push(`# 目录结构概览\n${buildCompactTreeLines(scanResult, excludedSet, { isSkippedPath: isSensitiveRelPath })}`)

  if (previousDossier && Array.isArray(followUpQuestions) && followUpQuestions.length > 0) {
    parts.push(
      `# 已有采访底稿（请在此基础上补充核查，不要丢弃已核实证据）\n${JSON.stringify(previousDossier, null, 2)}`,
    )
  }

  if (tier1Contents.length > 0) {
    parts.push(
      `# 核心文件带真实 1-based 行号全文参考（Tier 1）\n${tier1Contents
        .map((item) => `## FILE: ${item.relPath}\n${formatNumberedSource(item.text, 16000)}`)
        .join('\n\n')}`,
    )
  }

  if (fileDiffs.length > 0) {
    parts.push(
      `# 本篇全部绑定文件的逐文件 Git Diff（必须逐一查透为什么改、为什么有必要、解决了什么问题）\n${fileDiffs
        .map((d) => `## DIFF: ${d.relPath}${d.revLabel ? ` (${d.revLabel})` : ''}\n${d.patch}`)
        .join('\n\n')}`,
    )
  } else if (commitPatches.length > 0) {
    parts.push(
      `# 关联 Git 提交 Diff\n${commitPatches.map((c) => `## COMMIT: ${c.hash} (${c.date}) ${c.author} — ${c.subject}\n${c.patch}`).join('\n\n')}`,
    )
  }

  if (readonlyTargets.length > 0) {
    const allowLines = readonlyTargets.map(
      (f) => `- relPath: ${f.relPath} | readPath: ${f.stagedPath || f.absPath} (Tier ${f.tier})`,
    )
    parts.push(`# 起点富文档/图片只读参考（可记录关键页码供配图）\n${allowLines.join('\n')}`)
  }

  if (pressPhotoCandidates.length > 0) {
    parts.push(
      `# 目录可用真实图片候选\n${pressPhotoCandidates
        .slice(0, 12)
        .map((f) => `- ${f.relPath} (${Math.round((Number(f.sizeBytes) || 0) / 1024)} KB)`)
        .join('\n')}`,
    )
  }

  return parts.join('\n\n')
}

function buildFallbackDossier({ topic, tier1Contents = [], commitPatches = [] }) {
  const findings = []
  const concreteEvidence = []
  for (const item of tier1Contents.slice(0, 4)) {
    const firstNonEmpty = String(item.text || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(0, 3)
      .join(' ')
      .slice(0, 180)
    if (firstNonEmpty) {
      concreteEvidence.push({ source: item.relPath, fact: firstNonEmpty })
    }
  }
  for (const c of commitPatches.slice(0, 4)) {
    findings.push(`提交 ${String(c.hash || '').slice(0, 7)}：${c.subject || '代码更新'}`)
  }
  if (findings.length === 0 && topic.angle) findings.push(topic.angle)
  return {
    centralQuestion: topic.centralQuestion || topic.title,
    coreTension: topic.angle || '',
    openingHook: '',
    keyFindings: findings,
    concreteEvidence,
    backgroundContext: topic.coherenceScope || '',
    limitationsOrCosts: '',
    visualRecommendations: topic.suggestedVisual ? [`优先考虑 ${topic.suggestedVisual} 视觉块`] : [],
    avoidTangents: [],
    investigatedFiles: Array.isArray(topic.filePaths) ? topic.filePaths.slice(0, 6) : [],
    investigatedCommits: Array.isArray(topic.commitHashes) ? topic.commitHashes.slice(0, 4) : [],
  }
}

function mergeFollowUpDossier(baseDossier, followUpDossier) {
  if (!followUpDossier || typeof followUpDossier !== 'object') return baseDossier
  const uniq = (a, b, max) => Array.from(new Set([].concat(a || [], b || []).filter(Boolean))).slice(0, max)
  const mergedEvidence = []
  const seenEv = new Set()
  for (const ev of [].concat(baseDossier.concreteEvidence || [], followUpDossier.concreteEvidence || [])) {
    if (!ev || !ev.fact) continue
    const key = `${ev.source || ''}::${ev.fact.slice(0, 60)}`
    if (seenEv.has(key)) continue
    seenEv.add(key)
    mergedEvidence.push(ev)
    if (mergedEvidence.length >= 16) break
  }
  return {
    centralQuestion: followUpDossier.centralQuestion || baseDossier.centralQuestion,
    coreTension: followUpDossier.coreTension || baseDossier.coreTension,
    openingHook: followUpDossier.openingHook || baseDossier.openingHook,
    keyFindings: uniq(baseDossier.keyFindings, followUpDossier.keyFindings, 8),
    concreteEvidence: mergedEvidence,
    backgroundContext: [baseDossier.backgroundContext, followUpDossier.backgroundContext]
      .filter(Boolean)
      .join('\n')
      .slice(0, 800),
    limitationsOrCosts: followUpDossier.limitationsOrCosts || baseDossier.limitationsOrCosts,
    visualRecommendations: uniq(baseDossier.visualRecommendations, followUpDossier.visualRecommendations, 6),
    avoidTangents: uniq(baseDossier.avoidTangents, followUpDossier.avoidTangents, 6),
    investigatedFiles: uniq(baseDossier.investigatedFiles, followUpDossier.investigatedFiles, 12),
    investigatedCommits: uniq(baseDossier.investigatedCommits, followUpDossier.investigatedCommits, 8),
  }
}

function buildWriterUserPrompt({
  scanResult,
  mastheadTitle,
  topic,
  dossier,
  tier1Contents = [],
  commitPatches = [],
  fileDiffs = [],
  commitManifestSummary = '',
  pressPhotoCandidates = [],
  docCandidates = [],
  previousStory = null,
}) {
  const parts = []
  parts.push(`# 报刊信息\n目标目录: ${scanResult.rootPath}\n刊名: ${mastheadTitle || '《棱镜专属报道》'}`)
  parts.push(
    [
      '# 核准选题任务书',
      `标题方向：${topic.title}`,
      topic.centralQuestion ? `核心问题：${topic.centralQuestion}` : '',
      topic.angle ? `切入角度：${topic.angle}` : '',
      topic.coherenceScope ? `裁剪边界：${topic.coherenceScope}` : '',
      topic.suggestedVisual ? `建议视觉形式：${topic.suggestedVisual}` : '',
      `必采核心文件：${(topic.filePaths || []).length > 0 ? topic.filePaths.join(', ') : '（按采访底稿采证）'}`,
    ]
      .filter(Boolean)
      .join('\n'),
  )
  parts.push(`# 一手采访底稿（Reporting Dossier，严格以事实与数据为基础展开叙事）\n${JSON.stringify(dossier, null, 2)}`)
  if (previousStory) {
    parts.push(
      `# 上一轮待修改稿件（请根据系统提示中的事实核查官与终审主编意见彻底改写，保留已核实的准确证据）\n${JSON.stringify(previousStory, null, 2)}`,
    )
  }
  if (commitManifestSummary) {
    parts.push(`# 本次提交上下文清单\n${commitManifestSummary}`)
  }
  if (tier1Contents.length > 0) {
    parts.push(
      `# 核心原始文件带行号正文（请直接读取左侧真实 1-based 行号填写 code 块的 startLine / endLine / highlightLines 以及 [[diff:path#L..]] 胶囊）\n${tier1Contents
        .map((item) => `## FILE: ${item.relPath}\n${formatNumberedSource(item.text, 14000)}`)
        .join('\n\n')}`,
    )
  }
  if (fileDiffs.length > 0) {
    parts.push(
      `# 关联逐文件 Git Diff（供核对精确变更并生成 [[diff:path@sha#L..|说明]] 内联胶囊）\n${fileDiffs
        .map((d) => `## DIFF: ${d.relPath}${d.revLabel ? ` (${d.revLabel})` : ''}\n${d.patch}`)
        .join('\n\n')}`,
    )
  } else if (commitPatches.length > 0) {
    parts.push(
      `# 关联 Git 提交 Diff\n${commitPatches.map((c) => `## COMMIT: ${c.hash} (${c.date}) ${c.subject}\n${c.patch}`).join('\n\n')}`,
    )
  }
  if (pressPhotoCandidates.length > 0) {
    parts.push(
      `# 可用真实图片候选（kind="image"，每篇 <= 2 张）\n${pressPhotoCandidates
        .slice(0, 12)
        .map((f) => `- ${f.relPath} (${Math.round((Number(f.sizeBytes) || 0) / 1024)} KB)`)
        .join('\n')}`,
    )
  }
  if (docCandidates.length > 0) {
    parts.push(
      `# 可用富文档插图候选（kind="doc-page"，可指定任意页码 page 与裁剪区 region="full"|"top"|"middle"|"bottom"）\n${docCandidates
        .slice(0, 10)
        .map((f) => `- ${f.relPath}`)
        .join('\n')}`,
    )
  }
  return parts.join('\n\n')
}

function buildFactCheckUserPrompt({
  topic,
  dossier,
  story,
  commitManifestSummary = '',
  fileDiffs = [],
  unverifiedBlocks = [],
}) {
  const parts = [
    `# 待核查篇目\n标题：${topic.title}\n核心问题：${topic.centralQuestion || dossier.centralQuestion || topic.title}\n必采文件：${(topic.filePaths || []).join(', ') || '（见稿件）'}`,
  ]
  if (Array.isArray(unverifiedBlocks) && unverifiedBlocks.length > 0) {
    parts.push(
      `# ⚠️ 宿主源码行号水合失败项（必须一并列入 blocker 要求主笔修正行号或路径）\n${unverifiedBlocks
        .map((u) => `- ${u.reason}`)
        .join('\n')}`,
    )
  }
  if (commitManifestSummary) {
    parts.push(`# 本次提交文件与说明清单\n${commitManifestSummary}`)
  }
  if (fileDiffs.length > 0) {
    parts.push(
      `# 真实逐文件 Diff 摘录（供快速比对，必要时请直接只读打开源码文件验证）\n${fileDiffs
        .slice(0, 8)
        .map(
          (d) =>
            `## DIFF: ${d.relPath}${d.revLabel ? ` (${d.revLabel})` : ''}\n${String(d.patch || '').slice(0, 3200)}`,
        )
        .join('\n\n')}`,
    )
  }
  parts.push(
    `# 记者底稿证据参考\n${JSON.stringify(
      {
        centralQuestion: dossier.centralQuestion,
        keyFindings: dossier.keyFindings,
        concreteEvidence: (dossier.concreteEvidence || []).slice(0, 12),
        backgroundContext: dossier.backgroundContext,
        limitationsOrCosts: dossier.limitationsOrCosts,
      },
      null,
      2,
    )}`,
  )
  parts.push(
    `# 待审计稿件全文 JSON（其中 verifiedSource=true 的代码块 snippet 已由宿主从真实源码回填）\n${JSON.stringify(story, null, 2)}`,
  )
  return parts.join('\n\n')
}

function buildReviewUserPrompt({ topic, dossier, story }) {
  return [
    `# 原定选题\n标题：${topic.title}\n核心问题：${topic.centralQuestion || dossier.centralQuestion || topic.title}`,
    `# 记者采访底稿摘要（供核查稿件是否遗漏关键事实或捏造数据）\n${JSON.stringify(
      {
        centralQuestion: dossier.centralQuestion,
        coreTension: dossier.coreTension,
        keyFindings: dossier.keyFindings,
        concreteEvidence: (dossier.concreteEvidence || []).slice(0, 10),
        limitationsOrCosts: dossier.limitationsOrCosts,
      },
      null,
      2,
    )}`,
    `# 待审稿件全文 JSON\n${JSON.stringify(story, null, 2)}`,
  ].join('\n\n')
}

export function createGazetteHostLens(deps = {}) {
  const store = deps.store
  const renderPdfPreview = typeof deps.renderPdfPreview === 'function' ? deps.renderPdfPreview : null
  const officeToPdf = typeof deps.officeToPdf === 'function' ? deps.officeToPdf : null
  const readImageThumb = typeof deps.readImageThumb === 'function' ? deps.readImageThumb : null

  async function getStateSlice({ targetPath, config, scanResult }) {
    const editorialConfig =
      typeof store.getGazetteEditorialConfig === 'function'
        ? await store.getGazetteEditorialConfig(targetPath).catch(() => null)
        : null
    const issuesList =
      typeof store.listGazetteIssues === 'function' ? await store.listGazetteIssues(targetPath, 10).catch(() => []) : []
    const currentIssue =
      issuesList.length > 0 && typeof store.getGazetteIssue === 'function'
        ? await store.getGazetteIssue(targetPath, issuesList[0].id).catch(() => null)
        : null
    const reportedSources =
      typeof store.listGazetteReportedSources === 'function'
        ? await store.listGazetteReportedSources(targetPath).catch(() => ({ files: {}, commits: [] }))
        : { files: {}, commits: [] }
    const globalSettings =
      typeof store.getGlobalSettings === 'function'
        ? await store.getGlobalSettings().catch(() => ({ gazetteGlobalBlocklist: [] }))
        : { gazetteGlobalBlocklist: [] }

    let hasFreshMaterial = true
    let freshFileCount = 0
    let freshCommitCount = 0
    let freshCommits = []
    const isGitRepo = Boolean(scanResult && scanResult.ok && scanResult.git && scanResult.git.present)
    const gitBranch = isGitRepo && scanResult.git.branch ? String(scanResult.git.branch) : ''
    const hasMoreCommits = Boolean(isGitRepo && scanResult.git && scanResult.git.hasMoreCommits)
    const loadedCommitCount = isGitRepo && Array.isArray(scanResult.git.commits) ? scanResult.git.commits.length : 0
    if (scanResult && scanResult.ok) {
      const dossier = computeGazetteMaterialDossier({
        scanResult,
        excludedPaths: (config && config.excludedPaths) || [],
        editorialConfig,
        globalBlocklist: (globalSettings && globalSettings.gazetteGlobalBlocklist) || [],
        reportedSources,
        isInitialIssue: issuesList.length === 0,
      })
      hasFreshMaterial = !dossier.blockedEmptyIncrement
      freshFileCount = dossier.freshFiles.length
      freshCommitCount = dossier.freshCommits.length
      freshCommits = dossier.freshCommits.slice(0, 200).map((c) => ({
        hash: c.hash,
        shortHash: c.shortHash || String(c.hash || '').slice(0, 7),
        date: c.date || '',
        author: c.author || '',
        subject: c.subject || '',
        added: Number(c.added) || 0,
        removed: Number(c.removed) || 0,
        files: Number(c.files) || 0,
      }))
    }

    return {
      hasInitializedGazette: Boolean(editorialConfig || issuesList.length > 0),
      editorialConfig: editorialConfig || {
        mastheadTitle: '',
        narrativeStance: 'independent',
        toneStyle: 'auto',
        autoPublish: false,
        allowInteractiveWidgets: null,
        editorialDepth: 'deep',
        customEditorialNotes: '',
        wishlist: [],
        blocklist: [],
        trackedPaths: [],
      },
      currentIssue,
      issuesList,
      hasFreshMaterial,
      freshFileCount,
      freshCommitCount,
      isGitRepo,
      gitBranch,
      freshCommits,
      hasMoreCommits,
      loadedCommitCount,
    }
  }

  async function filterFreshCommits(targetPath, commits = []) {
    const list = Array.isArray(commits) ? commits : []
    if (list.length === 0) return []
    const editorialConfig =
      typeof store.getGazetteEditorialConfig === 'function'
        ? await store.getGazetteEditorialConfig(targetPath).catch(() => null)
        : null
    const reportedSources =
      typeof store.listGazetteReportedSources === 'function'
        ? await store.listGazetteReportedSources(targetPath).catch(() => ({ files: {}, commits: [] }))
        : { files: {}, commits: [] }
    const globalSettings =
      typeof store.getGlobalSettings === 'function'
        ? await store.getGlobalSettings().catch(() => ({ gazetteGlobalBlocklist: [] }))
        : { gazetteGlobalBlocklist: [] }
    const dossier = computeGazetteMaterialDossier({
      scanResult: {
        ok: true,
        files: [],
        git: { present: true, commits: list },
      },
      excludedPaths: [],
      editorialConfig,
      globalBlocklist: (globalSettings && globalSettings.gazetteGlobalBlocklist) || [],
      reportedSources,
      isInitialIssue: false,
    })
    return dossier.freshCommits.slice(0, 200).map((c) => ({
      hash: c.hash,
      shortHash: c.shortHash || String(c.hash || '').slice(0, 7),
      date: c.date || '',
      author: c.author || '',
      subject: c.subject || '',
      added: Number(c.added) || 0,
      removed: Number(c.removed) || 0,
      files: Number(c.files) || 0,
    }))
  }

  async function runPitchPhase({
    body,
    targetPath,
    pathKey,
    startedAt,
    runTrace,
    liveProgress,
    core,
    scanResult,
    savedConfig,
  }) {
    const editorialConfig = (await store.getGazetteEditorialConfig(targetPath).catch(() => null)) || {
      mastheadTitle: '',
      narrativeStance: 'independent',
      toneStyle: 'auto',
      autoPublish: false,
      allowInteractiveWidgets: null,
      editorialDepth: 'deep',
      customEditorialNotes: '',
      wishlist: [],
      blocklist: [],
      trackedPaths: [],
    }
    const globalSettings =
      typeof store.getGlobalSettings === 'function'
        ? await store.getGlobalSettings().catch(() => ({ gazetteGlobalBlocklist: [] }))
        : { gazetteGlobalBlocklist: [] }
    const prevIssues = await store.listGazetteIssues(targetPath, 10).catch(() => [])
    const reportedSources = await store.listGazetteReportedSources(targetPath).catch(() => ({ files: {}, commits: [] }))

    const editorialDepth = normalizeEditorialDepth(body.editorialDepth, editorialConfig.editorialDepth || 'deep')
    const customEditorialNotes =
      typeof body.customEditorialNotes === 'string'
        ? body.customEditorialNotes.trim().slice(0, 1000)
        : String(editorialConfig.customEditorialNotes || '').trim()

    const requestedVoice = normalizeGazetteVoice(
      body.toneStyle,
      normalizeGazetteVoice(editorialConfig.toneStyle, 'auto'),
    )
    const effectiveEditorial = Object.assign({}, editorialConfig, {
      narrativeStance: normalizeGazetteStance(body.narrativeStance, editorialConfig.narrativeStance),
      toneStyle: requestedVoice,
      editorialDepth,
      customEditorialNotes,
      ...(typeof body.allowInteractiveWidgets === 'boolean' || body.allowInteractiveWidgets === null
        ? { allowInteractiveWidgets: body.allowInteractiveWidgets }
        : {}),
      ...(Array.isArray(body.wishlist) ? { wishlist: body.wishlist } : {}),
      ...(Array.isArray(body.blocklist) ? { blocklist: body.blocklist } : {}),
      ...(Array.isArray(body.trackedPaths) ? { trackedPaths: body.trackedPaths } : {}),
    })
    if (typeof body.extraTopicTip === 'string' && body.extraTopicTip.trim()) {
      effectiveEditorial.wishlist = [
        {
          id: `tip-${core.now()}`,
          topic: body.extraTopicTip.trim().slice(0, 140),
          persistent: false,
          targetPaths: [],
        },
        ...(effectiveEditorial.wishlist || []),
      ]
    }

    const dossier = computeGazetteMaterialDossier({
      scanResult,
      excludedPaths: savedConfig.excludedPaths,
      editorialConfig: effectiveEditorial,
      globalBlocklist: (globalSettings && globalSettings.gazetteGlobalBlocklist) || [],
      reportedSources,
      isInitialIssue: prevIssues.length === 0,
      reprintCurrent: Boolean(body.reprintCurrent),
    })

    const excludedSet = new Set((savedConfig.excludedPaths || []).map(normalizeRelKey).filter(Boolean))
    const safeValidRelPaths = (scanResult.allRelPaths || []).filter(
      (p) => !isExcludedBySet(p, excludedSet) && !isSensitiveRelPath(p),
    )
    const backgroundDocPaths = detectRepoBackgroundDocs(scanResult, excludedSet)
    const commitSelection = resolveCommitSelection({ body, scanResult, dossier })
    let commitManifest = null
    if (
      commitSelection.selectionMode === 'commits' &&
      commitSelection.selectedCommits.length > 0 &&
      typeof core.extractCommitFileManifest === 'function'
    ) {
      const rawManifest = await core
        .extractCommitFileManifest({
          rootPath: scanResult.rootPath,
          commits: commitSelection.selectedCommits,
        })
        .catch(() => null)
      if (rawManifest && rawManifest.ok) {
        const filterSafe = (arr) =>
          (Array.isArray(arr) ? arr : []).filter(
            (f) => f && f.relPath && !isExcludedBySet(f.relPath, excludedSet) && !isSensitiveRelPath(f.relPath),
          )
        commitManifest = {
          ok: true,
          commits: rawManifest.commits || [],
          files: filterSafe(rawManifest.files),
          handwrittenFiles: filterSafe(rawManifest.handwrittenFiles),
          generatedFiles: filterSafe(rawManifest.generatedFiles),
        }
        // Unlock files modified in the selected commit(s) so commit-scoped editions can always report them
        for (const f of commitManifest.handwrittenFiles) {
          dossier.lockedRelKeys.delete(normalizeRelKey(f.relPath))
        }
      }
    }

    const fileEligibilityMap = {}
    const fileByRelKey = new Map()
    for (const f of scanResult.files || []) {
      const k = normalizeRelKey(f.relPath)
      const isExcluded = isExcludedBySet(f.relPath, excludedSet)
      const isSensitive = isSensitiveRelPath(f.relPath)
      if (!isExcluded && !isSensitive) fileByRelKey.set(k, f)
      const elig = isExcluded
        ? { eligible: false, reason: 'excluded-path' }
        : isSensitive
          ? { eligible: false, reason: 'sensitive-path' }
          : Number(f.tier) === 3 && !isPressPhotoCandidate(f)
            ? { eligible: false, reason: 'tiny-icon-below-4kb' }
            : isFullReadEligible(f)
      fileEligibilityMap[f.relPath] = {
        eligible: elig.eligible,
        reason: elig.reason,
        lockedOldNews: dossier.lockedRelKeys.has(k),
        tier: f.tier,
        sizeBytes: f.sizeBytes,
      }
    }

    if (
      dossier.blockedEmptyIncrement &&
      !(commitSelection.selectionMode === 'commits' && commitSelection.selectedCommits.length > 0)
    ) {
      runTrace.status = 'ok'
      runTrace.channel = 'guard-skip'
      core.pushStep(runTrace, 'gazette-dedup-gate', 'ok', '0 fresh files/commits/wishlist -> skipped at 0 tokens')
      return {
        ok: false,
        lensId: 'gazette',
        stage: 'pitch',
        errorCode: 'no-fresh-material',
        error: '自上期出刊以来暂无新改动素材（可选择「重排当前期」或在设置中新增点名选题）',
        quota: dossier.quota,
        editorial: effectiveEditorial,
        tree: scanResult.tree,
        fileEligibilityMap,
        pressPhotoCandidates: dossier.pressPhotoCandidates.map((f) => ({ relPath: f.relPath, sizeBytes: f.sizeBytes })),
      }
    }

    // Lightly read Tier 1 preview files (skipping sensitive credential paths) to orient the editor on project background
    const useReadonlyScout =
      editorialDepth === 'deep' && typeof core.hasReadonlyAgent === 'function' && core.hasReadonlyAgent()
    const previewLimit = editorialDepth === 'deep' && !useReadonlyScout ? 4 : 2
    const previewCandidates = []
    const seenPreviewKeys = new Set()
    for (const f of dossier.freshFiles) {
      if (previewCandidates.length >= previewLimit) break
      if (f.tier !== 1 || isSensitiveRelPath(f.relPath)) continue
      if (f.isAnchor) {
        seenPreviewKeys.add(f.relPath)
        previewCandidates.push(f)
      }
    }
    if (editorialDepth === 'deep' && !useReadonlyScout) {
      for (const f of dossier.freshFiles) {
        if (previewCandidates.length >= previewLimit) break
        if (f.tier !== 1 || isSensitiveRelPath(f.relPath) || seenPreviewKeys.has(f.relPath)) continue
        seenPreviewKeys.add(f.relPath)
        previewCandidates.push(f)
      }
    }
    const anchorSnippets = []
    for (const f of previewCandidates) {
      try {
        const text = await readTier1FileText(f.absPath, 8192)
        anchorSnippets.push({ relPath: f.relPath, text: text.slice(0, 3500) })
      } catch {
        /* skip unreadable anchor */
      }
    }

    const previousIssueHints = []
    for (const summary of prevIssues.slice(0, 5)) {
      const full = await store.getGazetteIssue(targetPath, summary.id).catch(() => null)
      const headline = (full && full.payload && full.payload.leadStory && full.payload.leadStory.headline) || ''
      previousIssueHints.push({ issueLabel: summary.issueLabel, headline })
    }

    const spec = await core.resolveModelSpec({
      config: savedConfig,
      lensId: 'gazette',
      requestModelSpec: typeof body.modelSpec === 'string' ? body.modelSpec.trim() : '',
    })
    let scoutChannel = useReadonlyScout ? 'agent-readonly' : 'llm.stream'
    runTrace.channel = scoutChannel
    runTrace.modelSpec = {
      provider: (spec && spec.provider) || '',
      model: (spec && spec.model) || '',
      reasoningEffort: (spec && spec.reasoningEffort) || '',
    }
    liveProgress.channel = scoutChannel
    liveProgress.provider = runTrace.modelSpec.provider
    liveProgress.model = runTrace.modelSpec.model
    liveProgress.stage = 'scout'
    liveProgress.stageLabel = useReadonlyScout
      ? '🕵️ 主编正在只读深度侦察目录并提炼选题…'
      : '主编正在侦察目录线索并拟定本期选题…'
    liveProgress.activeAction = useReadonlyScout
      ? '只读查阅目录源码/文档与提交脉络，聚焦高价值问题…'
      : '正在分析新鲜文件与 Git 历史，筛选高价值选题…'
    liveProgress.percent = 40

    const systemPrompt = buildPitchSystemPrompt({
      minStories: dossier.quota.minStories,
      maxStories: dossier.quota.maxStories,
      narrativeStance: effectiveEditorial.narrativeStance,
      toneStyle: effectiveEditorial.toneStyle,
      customEditorialNotes,
      useReadonlyScout,
      investigateRootPath: scanResult.rootPath,
      excludedPaths: savedConfig.excludedPaths || [],
      selectionMode: commitSelection.selectionMode,
      selectedCommits: commitSelection.selectedCommits,
      backgroundDocPaths,
    })
    const userPrompt = buildPitchUserPrompt({
      scanResult,
      excludedSet,
      dossier,
      editorialConfig: effectiveEditorial,
      previousIssues: previousIssueHints,
      anchorSnippets,
      selectionMode: commitSelection.selectionMode,
      commitManifest,
      backgroundDocPaths,
    })

    const pitchStart = core.now()
    let execRes = await core.runModelText({
      spec,
      systemPrompt,
      userPrompt,
      readonlyTargets: [],
      forceReadonlyAgent: useReadonlyScout,
      investigateRootPath: useReadonlyScout ? scanResult.rootPath : '',
      stepTimeoutMs: useReadonlyScout ? SCOUT_STEP_TIMEOUT_MS : 60000,
      silentProgress: useReadonlyScout,
      jsonScorer: scorePitchObject,
      maxOutputTokens: 2048,
      purpose: 'prism-gazette-pitch',
      runTrace,
      liveProgress,
    })
    if (
      !execRes.ok &&
      useReadonlyScout &&
      execRes.errorCode !== 'cancelled' &&
      !(typeof core.isCancelled === 'function' && core.isCancelled()) &&
      (execRes.errorCode === 'timeout' || execRes.errorCode === 'session-controller-unavailable')
    ) {
      // Graceful fallback to llm.stream when active scout times out
      scoutChannel = 'llm.stream'
      runTrace.channel = scoutChannel
      liveProgress.channel = scoutChannel
      liveProgress.activeAction = '只读侦察超时，已切换快速通道完成选题…'
      execRes = await core.runModelText({
        spec,
        systemPrompt: buildPitchSystemPrompt({
          minStories: dossier.quota.minStories,
          maxStories: dossier.quota.maxStories,
          narrativeStance: effectiveEditorial.narrativeStance,
          toneStyle: effectiveEditorial.toneStyle,
          customEditorialNotes,
          useReadonlyScout: false,
          selectionMode: commitSelection.selectionMode,
          selectedCommits: commitSelection.selectedCommits,
          backgroundDocPaths,
        }),
        userPrompt,
        readonlyTargets: [],
        forceReadonlyAgent: false,
        stepTimeoutMs: 60000,
        jsonScorer: scorePitchObject,
        maxOutputTokens: 2048,
        purpose: 'prism-gazette-pitch',
        runTrace,
        liveProgress,
      })
    }
    const pitchDurationMs = Math.max(0, core.now() - pitchStart)
    const pitchUsage = execRes.usage || core.extractRealUsage(null)

    await store
      .appendTokenUsage({
        pathKey,
        rawPath: scanResult.rootPath,
        lensId: 'gazette',
        channel: scoutChannel,
        provider: (spec && spec.provider) || null,
        model: (spec && spec.model) || null,
        ...pitchUsage,
        durationMs: pitchDurationMs,
        status: execRes.ok ? 'ok' : 'error',
        errorCode: execRes.ok ? null : execRes.errorCode || 'pitch-failed',
      })
      .catch(() => {})

    const stampPitchDuration = () => {
      runTrace.finishedAt = core.now()
      runTrace.durationMs = Math.max(0, runTrace.finishedAt - startedAt)
    }

    if (!execRes.ok) {
      runTrace.status = 'error'
      runTrace.errorCode = execRes.errorCode || 'pitch-failed'
      runTrace.error = execRes.error || '第一阶段选题侦察失败'
      stampPitchDuration()
      return {
        ok: false,
        lensId: 'gazette',
        stage: 'pitch',
        errorCode: runTrace.errorCode,
        error: runTrace.error,
        usage: pitchUsage,
        diagnosticRunId: runTrace.runId,
        diagnosticSummary: core.buildDiagnosticSummary(runTrace),
      }
    }

    const allValidPitchCommits = Array.from(
      new Set([].concat(commitSelection.selectedCommits || []).concat(dossier.freshCommits.map((c) => c.hash))),
    )
    const guarded = validateAndRepairPitchSpec(execRes.text, {
      validRelPaths: safeValidRelPaths,
      validCommitHashes: allValidPitchCommits,
      lockedRelKeys: dossier.lockedRelKeys,
      wishlistFileKeys: dossier.wishlistFileKeys,
      fileByRelKey,
      defaultStance: effectiveEditorial.narrativeStance,
      maxStories: dossier.quota.maxStories,
      maxFilesPerTopic: commitSelection.selectionMode === 'commits' ? GAZETTE_SPEC_LIMITS.maxFilesPerPitchTopic : 6,
    })

    if (!guarded.ok) {
      runTrace.status = 'error'
      runTrace.errorCode = 'pitch-spec-invalid'
      runTrace.error = guarded.warnings.join('；') || '阶段 1 选题格式解析失败'
      stampPitchDuration()
      return {
        ok: false,
        lensId: 'gazette',
        stage: 'pitch',
        errorCode: runTrace.errorCode,
        error: runTrace.error,
        usage: pitchUsage,
        diagnosticRunId: runTrace.runId,
        diagnosticSummary: core.buildDiagnosticSummary(runTrace),
      }
    }

    const suggestedMasthead =
      effectiveEditorial.mastheadTitle || guarded.mastheadTitle || `《${path.basename(scanResult.rootPath)} 专刊》`
    const recommendedVoice =
      requestedVoice !== 'auto' ? requestedVoice : guarded.recommendedVoice || inferDefaultGazetteVoice(scanResult)
    const allowInteractiveWidgets = resolveEffectiveInteractiveWidgets(
      recommendedVoice,
      effectiveEditorial.allowInteractiveWidgets,
    )

    runTrace.status = 'ok'
    runTrace.usage = pitchUsage
    stampPitchDuration()
    return {
      ok: true,
      lensId: 'gazette',
      stage: 'pitch',
      reprintCurrent: Boolean(body.reprintCurrent),
      selectionMode: commitSelection.selectionMode,
      selectedCommits: commitSelection.selectedCommits,
      briefCandidates: Array.isArray(guarded.briefCandidates) ? guarded.briefCandidates : [],
      commitManifest: commitManifest
        ? {
            commits: commitManifest.commits,
            handwrittenCount: commitManifest.handwrittenFiles.length,
            generatedCount: commitManifest.generatedFiles.length,
          }
        : null,
      rootPath: scanResult.rootPath,
      mastheadTitle: suggestedMasthead,
      recommendedVoice,
      allowInteractiveWidgets,
      quota: dossier.quota,
      editorial: effectiveEditorial,
      topics: guarded.topics,
      tree: scanResult.tree,
      fileEligibilityMap,
      pressPhotoCandidates: dossier.pressPhotoCandidates.map((f) => ({ relPath: f.relPath, sizeBytes: f.sizeBytes })),
      warnings: guarded.warnings,
      usage: pitchUsage,
      diagnosticRunId: runTrace.runId,
      diagnosticSummary: core.buildDiagnosticSummary(runTrace),
    }
  }

  async function runPublishPhase({
    body,
    targetPath,
    pathKey,
    startedAt,
    runTrace,
    liveProgress,
    core,
    scanResult,
    savedConfig,
    approvedTopicsInput,
  }) {
    const editorialConfig = (await store.getGazetteEditorialConfig(targetPath).catch(() => null)) || {
      mastheadTitle: '',
      narrativeStance: 'independent',
      toneStyle: 'auto',
      autoPublish: false,
      allowInteractiveWidgets: null,
      editorialDepth: 'deep',
      customEditorialNotes: '',
      wishlist: [],
      blocklist: [],
      trackedPaths: [],
    }
    const editorialDepth = normalizeEditorialDepth(body.editorialDepth, editorialConfig.editorialDepth || 'deep')
    const customEditorialNotes =
      typeof body.customEditorialNotes === 'string'
        ? body.customEditorialNotes.trim().slice(0, 1000)
        : String(editorialConfig.customEditorialNotes || '').trim()
    const narrativeStance = normalizeGazetteStance(body.narrativeStance, editorialConfig.narrativeStance)
    const rawVoice = normalizeGazetteVoice(
      body.voiceStyle || body.toneStyle,
      normalizeGazetteVoice(editorialConfig.toneStyle, 'auto'),
    )
    const voiceStyle = rawVoice === 'auto' ? inferDefaultGazetteVoice(scanResult) : rawVoice
    const toneStyle = voiceStyle
    const allowInteractiveWidgets = resolveEffectiveInteractiveWidgets(
      voiceStyle,
      typeof body.allowInteractiveWidgets === 'boolean'
        ? body.allowInteractiveWidgets
        : editorialConfig.allowInteractiveWidgets,
    )
    const requestedMasthead =
      typeof body.mastheadTitle === 'string' && body.mastheadTitle.trim()
        ? body.mastheadTitle.trim().slice(0, 48)
        : editorialConfig.mastheadTitle

    const excludedSet = new Set((savedConfig.excludedPaths || []).map(normalizeRelKey).filter(Boolean))
    const globalSettings =
      typeof store.getGlobalSettings === 'function'
        ? await store.getGlobalSettings().catch(() => ({ gazetteGlobalBlocklist: [] }))
        : { gazetteGlobalBlocklist: [] }
    const effectiveBlocklist = Array.from(
      new Set(
        []
          .concat((globalSettings && globalSettings.gazetteGlobalBlocklist) || [])
          .concat(editorialConfig.blocklist || []),
      ),
    )

    const lowerBlocklist = effectiveBlocklist
      .map((s) =>
        String(s || '')
          .trim()
          .toLowerCase(),
      )
      .filter(Boolean)
    const matchesBlocklist = (rel) => {
      const lower = String(rel || '').toLowerCase()
      return lowerBlocklist.some((kw) => kw && lower.includes(kw))
    }
    const safeValidRelPaths = (scanResult.allRelPaths || []).filter(
      (p) => !isExcludedBySet(p, excludedSet) && !isSensitiveRelPath(p),
    )
    const backgroundDocPaths = detectRepoBackgroundDocs(scanResult, excludedSet)
    const commitSelection = resolveCommitSelection({ body, scanResult, dossier: null })
    const rawBriefCandidates = Array.isArray(body.briefCandidates) ? body.briefCandidates : []
    let commitManifest = null
    if (
      commitSelection.selectionMode === 'commits' &&
      commitSelection.selectedCommits.length > 0 &&
      typeof core.extractCommitFileManifest === 'function'
    ) {
      const rawManifest = await core
        .extractCommitFileManifest({
          rootPath: scanResult.rootPath,
          commits: commitSelection.selectedCommits,
        })
        .catch(() => null)
      if (rawManifest && rawManifest.ok) {
        const filterSafe = (arr) =>
          (Array.isArray(arr) ? arr : []).filter(
            (f) => f && f.relPath && !isExcludedBySet(f.relPath, excludedSet) && !isSensitiveRelPath(f.relPath),
          )
        commitManifest = {
          ok: true,
          commits: rawManifest.commits || [],
          files: filterSafe(rawManifest.files),
          handwrittenFiles: filterSafe(rawManifest.handwrittenFiles),
          generatedFiles: filterSafe(rawManifest.generatedFiles),
        }
      }
    }
    const commitManifestSummary = formatCommitManifestSummary(commitManifest)
    const hydrateStoryCodeBlocks = async (storyOrSpec, topicCommits = []) => {
      if (typeof core.readSourceLineRange !== 'function') {
        return { hydratedCount: 0, unverifiedBlocks: [], warnings: [] }
      }
      const fallbackCommit =
        commitSelection.singleCommit ||
        commitSelection.toCommit ||
        (Array.isArray(topicCommits) && topicCommits[0]) ||
        ''
      return hydrateAndVerifyCodeBlocks(storyOrSpec, {
        readLineRange: (opts) =>
          core.readSourceLineRange({
            rootPath: scanResult.rootPath,
            relPath: opts.relPath,
            startLine: opts.startLine,
            endLine: opts.endLine,
            commit: opts.commit || '',
            maxLines: opts.maxLines || GAZETTE_SPEC_LIMITS.maxCodeLines,
          }),
        validRelPaths: safeValidRelPaths,
        defaultCommit: fallbackCommit,
        defaultFromCommit: commitSelection.fromCommit,
        defaultToCommit: commitSelection.toCommit,
      })
    }

    const fileByRelKey = new Map()
    const pressPhotoCandidates = []
    const docCandidates = []
    for (const f of scanResult.files || []) {
      if (!f || !f.relPath) continue
      if (isExcludedBySet(f.relPath, excludedSet) || f.isNoise || isSensitiveRelPath(f.relPath)) continue
      const k = normalizeRelKey(f.relPath)
      fileByRelKey.set(k, f)
      if (matchesBlocklist(f.relPath)) continue
      if (isPressPhotoCandidate(f)) pressPhotoCandidates.push(f)
      if (Number(f.tier) === 2 && isFullReadEligible(f).eligible) docCandidates.push(f)
    }
    const commitByKey = new Map()
    const validCommitHashes = []
    for (const c of (scanResult.git && scanResult.git.commits) || []) {
      if (!c || !c.hash) continue
      validCommitHashes.push(c.hash)
      commitByKey.set(c.hash.toLowerCase(), c)
      if (c.shortHash) commitByKey.set(c.shortHash.toLowerCase(), c)
    }

    const rawApproved = Array.isArray(approvedTopicsInput)
      ? approvedTopicsInput
      : Array.isArray(body.approvedTopics)
        ? body.approvedTopics
        : []
    const cleanedApproved = rawApproved
      .filter((t) => t && String(t.title || '').trim())
      .map((t, idx) => ({
        id: String(t.id || `topic-${idx + 1}`).trim(),
        title: String(t.title || '')
          .trim()
          .slice(0, 64),
        angle: String(t.angle || '')
          .trim()
          .slice(0, 140),
        centralQuestion: String(t.centralQuestion || '')
          .trim()
          .slice(0, 100),
        coherenceScope: String(t.coherenceScope || '')
          .trim()
          .slice(0, 140),
        narrativeStance: normalizeGazetteStance(t.narrativeStance, narrativeStance),
        narrativeArc: normalizeGazetteArc(t.narrativeArc, 'auto'),
        suggestedVisual: typeof t.suggestedVisual === 'string' ? t.suggestedVisual.trim().slice(0, 32) : '',
        filePaths: Array.from(
          new Set(
            (Array.isArray(t.filePaths) ? t.filePaths : [])
              .map((p) => {
                const meta = fileByRelKey.get(normalizeRelKey(p))
                if (!meta || isSensitiveRelPath(meta.relPath)) return ''
                if (Number(meta.tier) === 3 && !isPressPhotoCandidate(meta)) return ''
                return isFullReadEligible(meta).eligible ? meta.relPath : ''
              })
              .filter(Boolean),
          ),
        ),
        commitHashes: Array.from(
          new Set(
            (Array.isArray(t.commitHashes) ? t.commitHashes : [])
              .map((s) => {
                const hit = commitByKey.get(
                  String(s || '')
                    .trim()
                    .toLowerCase(),
                )
                return hit ? hit.hash : ''
              })
              .filter(Boolean),
          ),
        ),
        wishlistId: t.wishlistId ? String(t.wishlistId).trim() : '',
      }))

    if (cleanedApproved.length === 0) {
      return { ok: false, lensId: 'gazette', errorCode: 'empty-topics', error: '至少需要 1 个核准选题才能发稿' }
    }

    const partition = partitionTopicsIntoEditions(cleanedApproved, { fileByRelKey })
    const editionsToPrint = body.splitSupplements === false ? partition.editions.slice(0, 1) : partition.editions

    const existingIssues = await store.listGazetteIssues(targetPath, 50).catch(() => [])
    const maxIssueNo = existingIssues.reduce((mx, row) => Math.max(mx, Number(row.issueNo) || 0), 0)
    const nextIssueNo = body.reprintCurrent && maxIssueNo > 0 ? maxIssueNo : maxIssueNo + 1

    const spec = await core.resolveModelSpec({
      config: savedConfig,
      lensId: 'gazette',
      requestModelSpec: typeof body.modelSpec === 'string' ? body.modelSpec.trim() : '',
    })
    runTrace.modelSpec = {
      provider: (spec && spec.provider) || '',
      model: (spec && spec.model) || '',
      reasoningEffort: (spec && spec.reasoningEffort) || '',
    }

    const publishedIssues = []
    const failedEditions = []
    const allWarnings = []
    let persistedMasthead = requestedMasthead
    let cancelledByUser = false
    const checkCancelled = () => Boolean(typeof core.isCancelled === 'function' && core.isCancelled())

    const logNewsroomStepUsage = async ({ channel, durationMs, usage, status, errorCode }) => {
      const realUsage = usage || core.extractRealUsage(null)
      await store
        .appendTokenUsage({
          pathKey,
          rawPath: scanResult.rootPath,
          lensId: 'gazette',
          channel,
          provider: (spec && spec.provider) || null,
          model: (spec && spec.model) || null,
          ...realUsage,
          durationMs: Math.max(0, Math.round(Number(durationMs) || 0)),
          status: status || 'ok',
          errorCode: errorCode || null,
        })
        .catch(() => {})
    }

    for (let edIdx = 0; edIdx < editionsToPrint.length; edIdx += 1) {
      if (checkCancelled()) {
        cancelledByUser = true
        if (publishedIssues.length > 0) {
          failedEditions.push({
            issueLabel: formatIssueLabel(nextIssueNo, editionsToPrint[edIdx].supplementIndex),
            supplementIndex: editionsToPrint[edIdx].supplementIndex,
            errorCode: 'cancelled',
            error: '用户已停止后续增刊采编',
          })
        }
        break
      }
      const edition = editionsToPrint[edIdx]
      const issueLabel = formatIssueLabel(nextIssueNo, edition.supplementIndex)
      const isSupplement = edition.supplementIndex > 0

      liveProgress.stage = 'read'
      liveProgress.stageLabel =
        editionsToPrint.length > 1
          ? `正在印制${isSupplement ? '增刊' : '正刊'} ${issueLabel} (${edIdx + 1}/${editionsToPrint.length})…`
          : editorialDepth === 'deep'
            ? `编辑部已立项，正在调阅核准素材 ${issueLabel}…`
            : `正在全文读取核准素材并撰稿 ${issueLabel}…`
      liveProgress.activeAction = liveProgress.stageLabel

      const uniqueFiles = []
      const seenFileKeys = new Set()
      for (const topic of edition.topics) {
        for (const rel of topic.filePaths) {
          const k = normalizeRelKey(rel)
          if (seenFileKeys.has(k)) continue
          const meta = fileByRelKey.get(k)
          if (!meta || isSensitiveRelPath(meta.relPath) || !isFullReadEligible(meta).eligible) continue
          seenFileKeys.add(k)
          uniqueFiles.push(meta)
        }
      }

      const tier1Contents = []
      const tier1ByRelKey = new Map()
      const readonlyTargets = []
      liveProgress.files = uniqueFiles.map((f) => ({
        relPath: f.relPath,
        absPath: f.absPath || '',
        name: f.name || path.basename(f.relPath),
        tier: f.tier,
        sizeBytes: Number(f.sizeBytes) || 0,
        status: 'pending',
      }))
      liveProgress.totalFiles = uniqueFiles.length
      liveProgress.tier1Total = uniqueFiles.filter((f) => f.tier === 1).length
      liveProgress.readonlyTotal = uniqueFiles.filter((f) => f.tier === 2 || f.tier === 3).length
      liveProgress.tier1Done = 0
      liveProgress.completedFiles = 0

      const progressByRel = new Map(liveProgress.files.map((item) => [item.relPath, item]))
      const tier1Files = []
      for (const file of uniqueFiles) {
        if (file.tier === 1) {
          tier1Files.push(file)
        } else if (file.tier === 2 || file.tier === 3) {
          readonlyTargets.push(file)
        }
      }
      const tier1Slots = new Array(tier1Files.length)
      await runWithConcurrency(tier1Files, PREP_IO_CONCURRENCY, async (file, idx) => {
        if (checkCancelled()) {
          cancelledByUser = true
          return
        }
        const pf = progressByRel.get(file.relPath)
        if (pf) pf.status = 'reading'
        liveProgress.activeFile = {
          relPath: file.relPath,
          absPath: file.absPath || '',
          name: file.name,
          tier: 1,
          action: '正在全文读取',
        }
        liveProgress.activeAction = `记者正在并行调阅：${file.relPath}`
        try {
          const text = await readTier1FileText(file.absPath, 128 * 1024)
          const entry = { relPath: file.relPath, text }
          tier1Slots[idx] = entry
          tier1ByRelKey.set(normalizeRelKey(file.relPath), entry)
          if (pf) pf.status = 'read'
        } catch {
          if (pf) pf.status = 'error'
        }
        liveProgress.tier1Done += 1
        liveProgress.completedFiles = liveProgress.tier1Done
      })
      for (const entry of tier1Slots) {
        if (entry) tier1Contents.push(entry)
      }
      if (cancelledByUser || checkCancelled()) {
        cancelledByUser = true
        break
      }

      const commitPatches = []
      const commitPatchBySha = new Map()
      const seenCommitShas = new Set()
      const fileDiffByRelKey = new Map()
      const diffRevLabel =
        commitSelection.fromCommit && commitSelection.toCommit
          ? `${commitSelection.fromCommit.slice(0, 7)}..${commitSelection.toCommit.slice(0, 7)}`
          : commitSelection.singleCommit
            ? commitSelection.singleCommit.slice(0, 7)
            : ''

      // Fetch per-file unified diff concurrently for EVERY bound file across the selected commit(s) or topic commit(s)
      const uniqueDiffRelPaths = Array.from(
        new Set(edition.topics.flatMap((t) => (Array.isArray(t.filePaths) ? t.filePaths : [])).filter(Boolean)),
      )
      const diffTaskItems = []
      const seenDiffKeys = new Set()
      for (const relPath of uniqueDiffRelPaths) {
        const k = normalizeRelKey(relPath)
        if (!k || seenDiffKeys.has(k)) continue
        seenDiffKeys.add(k)
        const topicOwner = edition.topics.find((t) => (t.filePaths || []).some((p) => normalizeRelKey(p) === k))
        const topicCommits = (topicOwner && topicOwner.commitHashes) || []
        const hasRange = Boolean(commitSelection.fromCommit && commitSelection.toCommit)
        const singleSha = commitSelection.singleCommit || (topicCommits.length > 0 ? topicCommits[0] : '')
        if (!hasRange && !singleSha && !(scanResult.git && scanResult.git.present)) continue
        const diffArgs = hasRange
          ? {
              rootPath: scanResult.rootPath,
              relPath,
              fromCommit: commitSelection.fromCommit,
              toCommit: commitSelection.toCommit,
            }
          : singleSha
            ? { rootPath: scanResult.rootPath, relPath, commit: singleSha }
            : { rootPath: scanResult.rootPath, relPath }
        diffTaskItems.push({ k, relPath, singleSha, diffArgs })
      }
      await runWithConcurrency(diffTaskItems, PREP_IO_CONCURRENCY, async ({ k, relPath, singleSha, diffArgs }) => {
        if (checkCancelled()) {
          cancelledByUser = true
          return
        }
        const diffRes = await core.extractGitDiff(diffArgs).catch(() => null)
        if (diffRes && diffRes.ok && diffRes.unifiedDiff) {
          fileDiffByRelKey.set(k, {
            relPath,
            revLabel: diffRevLabel || (singleSha ? singleSha.slice(0, 7) : 'working-tree'),
            patch: diffRes.unifiedDiff.slice(0, 4500),
          })
        }
      })
      if (cancelledByUser || checkCancelled()) {
        cancelledByUser = true
        break
      }

      for (const topic of edition.topics) {
        const shasToInspect =
          Array.isArray(topic.commitHashes) && topic.commitHashes.length > 0
            ? topic.commitHashes
            : commitSelection.selectedCommits
        for (const sha of shasToInspect || []) {
          if (seenCommitShas.has(sha)) continue
          seenCommitShas.add(sha)
          const cMeta = commitByKey.get(sha.toLowerCase())
          if (!cMeta) continue
          const topicDiffParts = (topic.filePaths || [])
            .map((p) => fileDiffByRelKey.get(normalizeRelKey(p)))
            .filter(Boolean)
            .slice(0, 6)
            .map((d) => d.patch)
          let patchText =
            topicDiffParts.length > 0
              ? topicDiffParts.join('\n\n').slice(0, 12000)
              : `[+${cMeta.added || 0} -${cMeta.removed || 0}, ${cMeta.files || 0} files]`
          const patchItem = {
            hash: cMeta.hash,
            date: cMeta.date || '',
            author: cMeta.author || '',
            subject: cMeta.subject || '',
            patch: patchText,
          }
          commitPatches.push(patchItem)
          commitPatchBySha.set(cMeta.hash.toLowerCase(), patchItem)
        }
      }

      const editionIssueId = `gz-${crypto.randomUUID().slice(0, 12)}`
      let guarded = null
      let editionChannel = readonlyTargets.length > 0 ? 'agent-readonly' : 'llm.stream'
      let editionTopicsUsed = edition.topics

      if (editorialDepth === 'fast') {
        runTrace.channel = editionChannel
        liveProgress.channel = editionChannel
        liveProgress.provider = runTrace.modelSpec.provider
        liveProgress.model = runTrace.modelSpec.model
        liveProgress.stage = 'model'
        liveProgress.percent = Math.max(liveProgress.percent || 30, 45)

        const systemPrompt = buildPublishSystemPrompt({
          narrativeStance,
          voiceStyle,
          allowInteractiveWidgets,
          customEditorialNotes,
          approvedTopics: edition.topics,
          isSupplement,
          issueLabel,
        })

        const edStart = core.now()
        const execRes = await core.runModelText({
          spec,
          systemPrompt,
          readonlyTargets,
          stepTimeoutMs: WRITER_STEP_TIMEOUT_MS,
          jsonScorer: scoreGazetteObject,
          maxOutputTokens: 8192,
          purpose: 'prism-gazette-publish',
          buildUserPrompt: (stagedTargets) =>
            buildPublishUserPrompt({
              scanResult,
              mastheadTitle: persistedMasthead,
              approvedTopics: edition.topics,
              tier1Contents,
              readonlyTargets: stagedTargets,
              commitPatches,
              pressPhotoCandidates,
              defaultStance: narrativeStance,
            }),
          runTrace,
          liveProgress,
        })
        const edDurationMs = Math.max(0, core.now() - edStart)
        const edUsage = execRes.usage || core.extractRealUsage(null)

        if (!execRes.ok) {
          await logNewsroomStepUsage({
            channel: editionChannel,
            durationMs: edDurationMs,
            usage: edUsage,
            status: 'error',
            errorCode: execRes.errorCode || 'gazette-publish-failed',
          })
          if (execRes.errorCode === 'cancelled' || checkCancelled()) {
            cancelledByUser = true
            break
          }
          failedEditions.push({
            issueLabel,
            supplementIndex: edition.supplementIndex,
            errorCode: execRes.errorCode || 'gazette-publish-failed',
            error: execRes.error || `${issueLabel} 撰稿失败`,
          })
          continue
        }

        const stagedReadSet = new Set(uniqueFiles.map((f) => f.relPath))
        guarded = validateAndRepairGazetteSpec(execRes.text, {
          approvedTopics: edition.topics,
          validRelPaths: safeValidRelPaths,
          fileByRelKey,
          stagedReadSet,
          validCommitHashes,
          mastheadTitle: persistedMasthead,
          narrativeStance,
          voiceStyle,
          toneStyle,
          allowInteractiveWidgets,
          selectionMode: commitSelection.selectionMode,
          selectedCommits: commitSelection.selectedCommits,
        })
        if (!guarded.ok || !guarded.spec) {
          await logNewsroomStepUsage({
            channel: editionChannel,
            durationMs: edDurationMs,
            usage: edUsage,
            status: 'error',
            errorCode: 'gazette-spec-invalid',
          })
          failedEditions.push({
            issueLabel,
            supplementIndex: edition.supplementIndex,
            errorCode: 'gazette-spec-invalid',
            error: guarded.warnings.join('；') || `${issueLabel} 输出格式校验失败`,
          })
          continue
        }
        await hydrateStoryCodeBlocks(guarded.spec, commitSelection.selectedCommits)

        await logNewsroomStepUsage({
          channel: editionChannel,
          durationMs: edDurationMs,
          usage: edUsage,
          status: 'ok',
          errorCode: null,
        })
      } else {
        // V3 Real Newsroom: 4-step parallel pipeline (Step 2A Reporter -> Step 2B Writer -> Step 2C Chief Editor max 2 rounds)
        const useReadonlyReporter = typeof core.hasReadonlyAgent === 'function' && core.hasReadonlyAgent()
        editionChannel = useReadonlyReporter ? 'newsroom-deep' : 'llm.stream'
        runTrace.channel = editionChannel
        liveProgress.channel = editionChannel
        liveProgress.provider = runTrace.modelSpec.provider
        liveProgress.model = runTrace.modelSpec.model

        const editionOutline = edition.topics.map(
          (t, i) =>
            `${i === 0 ? '[头版头条]' : `[专栏 ${i}]`} ${t.title}${t.centralQuestion ? ` — 核心问题：${t.centralQuestion}` : ''}${t.coherenceScope ? `（边界：${t.coherenceScope}）` : ''}`,
        )

        const storyStartedNow = core.now()
        liveProgress.totalStoryCount = edition.topics.length
        liveProgress.completedStoryCount = 0
        if (!Array.isArray(liveProgress.completedStoryEvents)) liveProgress.completedStoryEvents = []
        liveProgress.storyStatuses = edition.topics.map((t, i) => ({
          id: t.id,
          slot: i === 0 ? 'lead' : `column-${i}`,
          slotLabel: i === 0 ? '头版头条' : `专栏 ${i}`,
          title: t.title,
          headline: '',
          stage: 'reporting',
          roleLabel: '🕵️ 记者采风',
          round: 0,
          maxRounds: MAX_CHIEF_EDITOR_ROUNDS,
          percent: 15,
          startedAt: storyStartedNow,
          finishedAt: 0,
          status: 'running',
          detail: '启动只读深度采访…',
        }))

        const editionBasePct = Math.round((edIdx / Math.max(1, editionsToPrint.length)) * 80) + 12
        const editionSpanPct = Math.max(10, Math.round(80 / Math.max(1, editionsToPrint.length)))
        liveProgress.percent = editionBasePct
        if (!Array.isArray(runTrace.storyTraces)) runTrace.storyTraces = []

        const computeStoryPercent = (storyState) => {
          const st = storyState || {}
          const round = Number(st.round) || 0
          if (st.status === 'done' || st.stage === 'done') return 100
          if (st.status === 'error' || st.stage === 'error') return 100
          if (st.stage === 'reporting') return 22
          if (st.stage === 'writing') return 52
          if (st.stage === 'reviewing') return round >= 2 ? 84 : 72
          if (st.stage === 'followup') return round >= 2 ? 86 : 78
          if (st.stage === 'rewriting') return round >= 2 ? 93 : 86
          return 18
        }

        const syncNewsroomProgress = () => {
          const list = Array.isArray(liveProgress.storyStatuses) ? liveProgress.storyStatuses : []
          let pctSum = 0
          let doneCount = 0
          let runningCount = 0
          for (const s of list) {
            const p = Number.isFinite(Number(s.percent)) ? Number(s.percent) : computeStoryPercent(s)
            s.percent = p
            pctSum += p / 100
            if (s.status === 'done') doneCount += 1
            else if (s.status === 'running') runningCount += 1
          }
          const avg = list.length > 0 ? pctSum / list.length : 0.5
          liveProgress.completedStoryCount = doneCount
          liveProgress.totalStoryCount = list.length
          liveProgress.percent = Math.min(
            96,
            Math.max(editionBasePct, Math.round(editionBasePct + avg * editionSpanPct)),
          )
          const active = list.find((s) => s.status === 'running') || list[0]
          if (active) {
            liveProgress.stage = runningCount > 0 ? active.stage : 'done'
            liveProgress.stageLabel =
              list.length > 1
                ? `并行采编 ${issueLabel}（已成稿 ${doneCount}/${list.length}${runningCount > 0 ? ` · ${runningCount} 篇进行中` : ''}）`
                : `${active.roleLabel} · ${active.slotLabel}《${active.title.slice(0, 18)}》`
            liveProgress.activeAction =
              runningCount > 0
                ? `${active.slotLabel} · ${active.detail || active.roleLabel}`
                : `${issueLabel} 全部 ${doneCount} 篇稿件已成稿，正在拼版发行…`
          }
        }
        syncNewsroomProgress()

        // Progressive partial-issue persistence: as each individual story completes in parallel,
        // upsert the same `editionIssueId` row keeping true assigned slots (unfinished slots render
        // live placeholders; reportedFiles/reportedCommits are ONLY committed when the edition settles).
        const completedByIdx = new Map()
        let partialSaveChain = Promise.resolve()
        let partialSaved = false
        let editionFinalized = false

        const buildPendingStoryPlaceholder = (topic, slotIdx) => {
          const st = (liveProgress.storyStatuses && liveProgress.storyStatuses[slotIdx]) || {}
          const isLeadSlot = slotIdx === 0
          return {
            pending: true,
            kicker: isLeadSlot ? '头版头条 · 采编中' : `专栏 ${slotIdx} · 采编中`,
            headline: String((topic && topic.title) || (isLeadSlot ? '头版头条采编中…' : `专栏 ${slotIdx} 采编中…`)),
            deck: String((topic && (topic.centralQuestion || topic.angle)) || '编辑部正在并行采风、撰稿与事实核查中…'),
            pendingStage: String(st.stage || 'reporting'),
            pendingRoleLabel: String(st.roleLabel || '🕵️ 记者采风'),
            pendingRound: Number(st.round) || 0,
            pendingDetail: String(st.detail || '编辑部正在并行采编中…'),
            narrativeStance: normalizeGazetteStance(topic && topic.narrativeStance, narrativeStance),
            narrativeArc: normalizeGazetteArc(topic && topic.narrativeArc, 'auto'),
            blocks: [],
            paragraphs: [],
            figures: [],
            evidencePaths: Array.isArray(topic && topic.filePaths) ? topic.filePaths.slice(0, 6) : [],
            evidenceCommits: Array.isArray(topic && topic.commitHashes) ? topic.commitHashes.slice(0, 4) : [],
          }
        }

        const enqueuePartialSave = (completedIdx, completedTopic, completedStory) => {
          completedByIdx.set(completedIdx, { topic: completedTopic, story: completedStory })
          const completedCountSnap = completedByIdx.size
          const totalCountSnap = edition.topics.length
          if (totalCountSnap <= 1 || completedCountSnap >= totalCountSnap) return

          const completedSnapshot = new Map(completedByIdx)
          const leadEntry = completedSnapshot.get(0)
          const firstCompletedStory = (leadEntry && leadEntry.story) || completedStory
          const partialPayload = {
            schemaVersion: GAZETTE_SPEC_LIMITS.schemaVersion,
            lensId: 'gazette',
            voiceStyle,
            mastheadTitle: persistedMasthead || `《${path.basename(scanResult.rootPath)} 专刊》`,
            editionSummary:
              (firstCompletedStory &&
                (firstCompletedStory.deck || firstCompletedStory.punchline || firstCompletedStory.headline)) ||
              '',
            narrativeStance,
            toneStyle: voiceStyle,
            ...(commitSelection.selectionMode ? { selectionMode: commitSelection.selectionMode } : {}),
            ...(commitSelection.selectedCommits.length > 0 ? { selectedCommits: commitSelection.selectedCommits } : {}),
            inProgress: true,
            completedStoryCount: completedCountSnap,
            totalStoryCount: totalCountSnap,
            leadStory: leadEntry ? leadEntry.story : buildPendingStoryPlaceholder(edition.topics[0], 0),
            columns: edition.topics.slice(1).map((t, offset) => {
              const colIdx = offset + 1
              const colEntry = completedSnapshot.get(colIdx)
              return colEntry ? colEntry.story : buildPendingStoryPlaceholder(t, colIdx)
            }),
            briefs: [],
          }
          const isLeadCompleted = completedIdx === 0
          const eventSlot = isLeadCompleted ? 'lead' : `column-${completedIdx}`
          const eventSlotLabel = isLeadCompleted ? '头版头条' : `专栏 ${completedIdx}`

          partialSaveChain = partialSaveChain
            .then(async () => {
              if (editionFinalized || checkCancelled()) return
              await store.saveGazetteIssue({
                id: editionIssueId,
                path: scanResult.rootPath,
                issueNo: nextIssueNo,
                supplementIndex: edition.supplementIndex,
                issueLabel,
                fingerprint: scanResult.fingerprint,
                narrativeStance,
                toneStyle,
                channel: editionChannel,
                model: (spec && spec.model) || null,
                payload: partialPayload,
                reportedFiles: [],
                reportedCommits: [],
                consumedWishlistIds: [],
              })
              partialSaved = true
              const nextRev = (Number(liveProgress.partialRevision) || 0) + 1
              liveProgress.partialRevision = nextRev
              liveProgress.partialIssueId = editionIssueId
              if (!Array.isArray(liveProgress.completedStoryEvents)) liveProgress.completedStoryEvents = []
              liveProgress.completedStoryEvents.push({
                seq: nextRev,
                slot: eventSlot,
                slotLabel: eventSlotLabel,
                title: String((completedTopic && completedTopic.title) || ''),
                headline: String((completedStory && completedStory.headline) || ''),
                issueId: editionIssueId,
                issueLabel,
                completedCount: completedCountSnap,
                totalCount: totalCountSnap,
                at: core.now(),
              })
              if (liveProgress.completedStoryEvents.length > 24) {
                liveProgress.completedStoryEvents = liveProgress.completedStoryEvents.slice(-24)
              }
            })
            .catch(() => {})
        }

        // Up-front per-story real-figure & widget budget allocation so edition assembly never silently strips approved content
        const topicCount = edition.topics.length
        const perStoryRealFigureBudget = (idx) => {
          if (topicCount <= 2) return 2
          if (topicCount === 3) return idx < 2 ? 2 : 1
          return idx === 0 ? 2 : 1
        }
        const perStoryAllowWidgets = (idx) =>
          Boolean(allowInteractiveWidgets && idx < GAZETTE_SPEC_LIMITS.maxWidgetsPerIssue)

        const runDeepStoryPipeline = async (topic, idx) => {
          const isLead = idx === 0
          const slotLabel = isLead ? '头版头条' : `专栏 ${idx}`
          const storyAllowWidgets = perStoryAllowWidgets(idx)
          const storyMaxRealFigures = perStoryRealFigureBudget(idx)
          const topicStance = normalizeGazetteStance(topic.narrativeStance, narrativeStance)
          const topicStanceRule = (GAZETTE_NARRATIVE_STANCES[topicStance] || GAZETTE_NARRATIVE_STANCES.independent)
            .promptRule
          const topicArc = normalizeGazetteArc(topic.narrativeArc, 'auto')
          const storyTrace = {
            slot: isLead ? 'lead' : `column-${idx}`,
            title: topic.title,
            steps: [],
            sessionTraces: [],
            streamTraces: [],
          }
          runTrace.storyTraces.push(storyTrace)

          const runIsolatedStep = async (roleTag, opts) => {
            const stepTrace = { steps: [] }
            const res = await core.runModelText(Object.assign({}, opts, { runTrace: stepTrace }))
            for (const st of stepTrace.steps) {
              storyTrace.steps.push(Object.assign({}, st, { step: `${roleTag}:${st.step}` }))
              core.pushStep(runTrace, `[${slotLabel}/${roleTag}] ${st.step}`, st.status, st.detail)
            }
            if (stepTrace.sessionTrace) {
              storyTrace.sessionTraces.push(stepTrace.sessionTrace)
              if (!res.ok || !runTrace.sessionTrace) runTrace.sessionTrace = stepTrace.sessionTrace
            }
            if (stepTrace.streamTrace) {
              storyTrace.streamTraces.push(stepTrace.streamTrace)
              if (!res.ok || !runTrace.streamTrace) runTrace.streamTrace = stepTrace.streamTrace
            }
            return res
          }

          const updateStory = (patch) => {
            if (liveProgress.storyStatuses && liveProgress.storyStatuses[idx]) {
              const target = liveProgress.storyStatuses[idx]
              Object.assign(target, patch)
              if (patch && patch.percent == null) {
                target.percent = computeStoryPercent(target)
              }
              if ((target.status === 'done' || target.status === 'error') && !target.finishedAt) {
                target.finishedAt = core.now()
              }
              syncNewsroomProgress()
            }
          }

          const topicTier1 = []
          const topicReadonly = []
          for (const rel of topic.filePaths || []) {
            const k = normalizeRelKey(rel)
            if (tier1ByRelKey.has(k)) {
              topicTier1.push(tier1ByRelKey.get(k))
            } else {
              const meta = fileByRelKey.get(k)
              if (meta && (meta.tier === 2 || meta.tier === 3) && !isSensitiveRelPath(meta.relPath)) {
                topicReadonly.push(meta)
              }
            }
          }
          const topicPatches = (topic.commitHashes || [])
            .map((sha) => commitPatchBySha.get(sha.toLowerCase()))
            .filter(Boolean)
          const topicFileDiffs = (topic.filePaths || [])
            .map((rel) => fileDiffByRelKey.get(normalizeRelKey(rel)))
            .filter(Boolean)

          if (checkCancelled()) return { ok: false, cancelled: true, errorCode: 'cancelled' }

          // Step 2A: Investigative Reporter
          updateStory({
            stage: 'reporting',
            roleLabel: '🕵️ 记者采风',
            detail: '只读查阅全部改动文件 Diff 与背景文档，挖掘根因与核心冲突…',
          })
          for (const rf of topicReadonly) {
            const pf = progressByRel.get(rf.relPath)
            if (pf && pf.status === 'pending') pf.status = 'model-reading'
          }
          const repSys = buildReporterDossierPrompt({
            voiceId: voiceStyle,
            topic,
            editionOutline,
            customEditorialNotes,
            investigateRootPath: scanResult.rootPath,
            excludedPaths: savedConfig.excludedPaths || [],
            selectionMode: commitSelection.selectionMode,
            selectedCommits: commitSelection.selectedCommits,
            backgroundDocPaths,
          })
          const repChannel = useReadonlyReporter || topicReadonly.length > 0 ? 'agent-readonly' : 'llm.stream'
          const repStart = core.now()
          const repRes = await runIsolatedStep('reporter', {
            spec,
            systemPrompt: repSys,
            readonlyTargets: topicReadonly,
            forceReadonlyAgent: useReadonlyReporter,
            investigateRootPath: scanResult.rootPath,
            stepTimeoutMs: REPORTER_STEP_TIMEOUT_MS,
            silentProgress: true,
            jsonScorer: scoreDossierObject,
            maxOutputTokens: 3200,
            purpose: 'prism-gazette-reporter',
            buildUserPrompt: (stagedTargets) =>
              buildReporterUserPrompt({
                scanResult,
                topic,
                tier1Contents: topicTier1,
                commitPatches: topicPatches,
                fileDiffs: topicFileDiffs,
                commitManifestSummary,
                backgroundDocPaths,
                readonlyTargets: stagedTargets,
                pressPhotoCandidates,
                excludedSet,
                blocklist: effectiveBlocklist,
              }),
            liveProgress,
          })
          await logNewsroomStepUsage({
            channel: repChannel,
            durationMs: core.now() - repStart,
            usage: repRes.usage,
            status: repRes.ok ? 'ok' : 'error',
            errorCode: repRes.ok ? null : repRes.errorCode || 'reporter-failed',
          })
          for (const rf of topicReadonly) {
            const pf = progressByRel.get(rf.relPath)
            if (pf) pf.status = repRes.ok ? 'model-read' : 'error'
          }
          liveProgress.readonlyReadDone = liveProgress.files.filter((f) => f.status === 'model-read').length
          liveProgress.completedFiles = Math.min(
            liveProgress.totalFiles || 0,
            (liveProgress.tier1Done || 0) + liveProgress.readonlyReadDone,
          )

          if (repRes.errorCode === 'cancelled' || checkCancelled()) {
            return { ok: false, cancelled: true, errorCode: 'cancelled' }
          }

          let dossier = null
          let degradedNotice = ''
          if (repRes.ok) {
            const parsedDossier = validateAndRepairReportingDossier(repRes.text, {
              validRelPaths: safeValidRelPaths,
              validCommitHashes,
              fallbackQuestion: topic.centralQuestion || topic.title,
            })
            if (parsedDossier.ok && parsedDossier.dossier) {
              dossier = parsedDossier.dossier
              if (parsedDossier.degraded) {
                degradedNotice = '记者采访底稿格式不规范，已提取文字线索降级成稿'
              }
            }
          }
          if (!dossier) {
            degradedNotice =
              repRes.errorCode === 'timeout'
                ? '记者深度采风超时，已基于已提取的本地素材与目录线索继续成稿'
                : `记者采风通道降级（${repRes.errorCode || 'fallback'}），已基于本地素材继续成稿`
            dossier = buildFallbackDossier({ topic, tier1Contents: topicTier1, commitPatches: topicPatches })
          }

          if (checkCancelled()) return { ok: false, cancelled: true, errorCode: 'cancelled' }

          // Step 2B: Dedicated Per-Story Writer (Initial Draft)
          updateStory({ stage: 'writing', roleLabel: '✍️ 主笔撰稿', round: 1, detail: '对照刊物完整样文独立撰写初稿…' })
          const writerSys = buildSingleStoryWriterPrompt({
            voiceId: voiceStyle,
            arcId: topicArc,
            narrativeStance: topicStance,
            stanceRule: topicStanceRule,
            allowInteractiveWidgets: storyAllowWidgets,
            isLead,
            topic,
            editionOutline,
            customEditorialNotes,
          })
          const writerUser = buildWriterUserPrompt({
            scanResult,
            mastheadTitle: persistedMasthead,
            topic,
            dossier,
            tier1Contents: topicTier1,
            commitPatches: topicPatches,
            fileDiffs: topicFileDiffs,
            commitManifestSummary,
            pressPhotoCandidates,
            docCandidates,
          })
          const writerStart = core.now()
          const writerRes = await runIsolatedStep('writer', {
            spec,
            systemPrompt: writerSys,
            userPrompt: writerUser,
            readonlyTargets: [],
            forceReadonlyAgent: false,
            stepTimeoutMs: WRITER_STEP_TIMEOUT_MS,
            silentProgress: true,
            jsonScorer: scoreStoryObject,
            maxOutputTokens: 8192,
            purpose: 'prism-gazette-writer',
            liveProgress,
          })
          await logNewsroomStepUsage({
            channel: 'llm.stream',
            durationMs: core.now() - writerStart,
            usage: writerRes.usage,
            status: writerRes.ok ? 'ok' : 'error',
            errorCode: writerRes.ok ? null : writerRes.errorCode || 'writer-failed',
          })

          if (writerRes.errorCode === 'cancelled' || checkCancelled()) {
            return { ok: false, cancelled: true, errorCode: 'cancelled' }
          }
          if (!writerRes.ok) {
            updateStory({
              status: 'error',
              stage: 'error',
              roleLabel: '⚠️ 撰稿失败',
              detail: writerRes.error || '撰稿失败',
            })
            return {
              ok: false,
              isLead,
              topic,
              errorCode: writerRes.errorCode || 'writer-failed',
              error: writerRes.error || '主笔撰稿失败',
            }
          }

          const initialGuarded = validateAndRepairSingleStory(writerRes.text, {
            isLead,
            maxRealFigures: storyMaxRealFigures,
            topicHint: topic,
            validRelPaths: safeValidRelPaths,
            fileByRelKey,
            stagedReadSet: new Set(),
            validCommitHashes,
            mastheadTitle: persistedMasthead,
            narrativeStance: topicStance,
            voiceStyle,
            allowInteractiveWidgets: storyAllowWidgets,
          })
          if (!initialGuarded.ok || !initialGuarded.story) {
            const errMsg = (initialGuarded.warnings || []).join('；') || '单篇格式校验失败'
            updateStory({ status: 'error', stage: 'error', roleLabel: '⚠️ 校验失败', detail: errMsg })
            return { ok: false, isLead, topic, errorCode: 'story-spec-invalid', error: errMsg }
          }

          let currentStory = initialGuarded.story
          let currentWarnings = initialGuarded.warnings
          let currentAiWarnings = initialGuarded.aiWarnings
          let currentHydration = await hydrateStoryCodeBlocks(currentStory, topic.commitHashes)

          // Step 2C: Dual-Track Parallel Gate (Independent Read-Only Fact-Checker + Chief Editor) & Bounce-Back Loop
          let reviewRoundsCompleted = 0
          let finalVerdict = 'approve'
          let finalReviewSummary = ''
          let finalFactCheck = {
            verdict: 'approve',
            summary: '',
            rounds: 0,
            blockers: [],
            warnings: [],
            checkedClaims: [],
            resolvedBlockers: [],
          }
          const revisionHistory = []

          for (let round = 1; round <= MAX_CHIEF_EDITOR_ROUNDS; round += 1) {
            if (checkCancelled()) return { ok: false, cancelled: true, errorCode: 'cancelled' }
            updateStory({
              stage: 'reviewing',
              roleLabel: '🔍 事实核查 & 主编终审',
              round,
              detail: `第 ${round}/${MAX_CHIEF_EDITOR_ROUNDS} 轮独立事实核查官与终审主编并行审计…`,
            })
            const reviewSys = buildChiefEditorReviewPrompt({
              voiceId: voiceStyle,
              narrativeStance: topicStance,
              topic,
              customEditorialNotes,
              aiWarnings: currentAiWarnings,
              round,
              maxRounds: MAX_CHIEF_EDITOR_ROUNDS,
            })
            const reviewUser = buildReviewUserPrompt({ topic, dossier, story: currentStory })
            const factSys = buildFactCheckSystemPrompt({
              topic,
              investigateRootPath: scanResult.rootPath,
              excludedPaths: savedConfig.excludedPaths || [],
              backgroundDocPaths,
              selectionMode: commitSelection.selectionMode,
              selectedCommits: commitSelection.selectedCommits,
              round,
              maxRounds: MAX_CHIEF_EDITOR_ROUNDS,
            })
            const factUser = buildFactCheckUserPrompt({
              topic,
              dossier,
              story: currentStory,
              commitManifestSummary,
              fileDiffs: topicFileDiffs,
              unverifiedBlocks: currentHydration.unverifiedBlocks,
            })
            const factChannel = useReadonlyReporter ? 'agent-readonly' : 'llm.stream'
            const revStart = core.now()
            const [revRes, factRes] = await Promise.all([
              runIsolatedStep(`chief-r${round}`, {
                spec,
                systemPrompt: reviewSys,
                userPrompt: reviewUser,
                readonlyTargets: [],
                forceReadonlyAgent: false,
                stepTimeoutMs: REVIEW_STEP_TIMEOUT_MS,
                silentProgress: true,
                jsonScorer: scoreReviewObject,
                maxOutputTokens: 2048,
                purpose: 'prism-gazette-chief-editor',
                liveProgress,
              }),
              runIsolatedStep(`factcheck-r${round}`, {
                spec,
                systemPrompt: factSys,
                userPrompt: factUser,
                readonlyTargets: [],
                forceReadonlyAgent: useReadonlyReporter,
                investigateRootPath: useReadonlyReporter ? scanResult.rootPath : '',
                stepTimeoutMs: FACT_CHECK_STEP_TIMEOUT_MS,
                silentProgress: true,
                jsonScorer: scoreFactCheckObject,
                maxOutputTokens: 2048,
                purpose: 'prism-gazette-factcheck',
                liveProgress,
              }),
            ])
            const parallelDur = core.now() - revStart
            await Promise.all([
              logNewsroomStepUsage({
                channel: 'llm.stream',
                durationMs: parallelDur,
                usage: revRes.usage,
                status: revRes.ok ? 'ok' : 'error',
                errorCode: revRes.ok ? null : revRes.errorCode || 'chief-editor-failed',
              }),
              logNewsroomStepUsage({
                channel: factChannel,
                durationMs: parallelDur,
                usage: factRes.usage,
                status: factRes.ok ? 'ok' : 'error',
                errorCode: factRes.ok ? null : factRes.errorCode || 'factcheck-failed',
              }),
            ])

            if (revRes.errorCode === 'cancelled' || factRes.errorCode === 'cancelled' || checkCancelled()) {
              return { ok: false, cancelled: true, errorCode: 'cancelled' }
            }

            const reviewOutcome = revRes.ok
              ? validateAndRepairChiefEditorReview(revRes.text, { aiWarnings: currentAiWarnings }).review
              : {
                  verdict: 'approve',
                  scores: {},
                  needMoreReporting: false,
                  followUpQuestions: [],
                  revisionDirectives: [],
                  summary: '终审主编通道暂时不可用，已按既有程序质检放行。',
                }
            const factOutcome = factRes.ok
              ? validateAndRepairFactCheckResult(factRes.text).factCheck
              : {
                  verdict: 'degraded',
                  summary:
                    factRes.errorCode === 'timeout'
                      ? '事实核查官只读审计超时，已按既有程序质检放行。'
                      : '事实核查官通道降级，已按既有程序质检放行。',
                  blockers: [],
                  warnings: [],
                  checkedClaims: [],
                }

            reviewRoundsCompleted = round
            finalReviewSummary = reviewOutcome.summary
            const factBlockers = Array.isArray(factOutcome.blockers) ? factOutcome.blockers : []
            const codeBlockers = Array.isArray(currentHydration.unverifiedBlocks)
              ? currentHydration.unverifiedBlocks
              : []
            const needsRevision =
              reviewOutcome.verdict === 'revise' ||
              factOutcome.verdict === 'revise' ||
              factBlockers.length > 0 ||
              codeBlockers.length > 0

            finalVerdict = needsRevision ? 'revise' : 'approve'
            finalFactCheck = {
              verdict:
                codeBlockers.length > 0 && factOutcome.verdict === 'approve'
                  ? 'revise'
                  : factOutcome.verdict || 'approve',
              summary: factOutcome.summary || finalFactCheck.summary,
              rounds: round,
              blockers: factBlockers,
              warnings: Array.from(
                new Set([].concat(factOutcome.warnings || []).concat(codeBlockers.map((u) => u.reason))),
              ).slice(0, 6),
              checkedClaims: Array.isArray(factOutcome.checkedClaims) ? factOutcome.checkedClaims : [],
              resolvedBlockers: finalFactCheck.resolvedBlockers,
            }

            if (!needsRevision) {
              revisionHistory.push(`第 ${round} 轮双轨终审通过：${reviewOutcome.summary}`)
              break
            }

            const mergedDirectives = []
            for (const u of codeBlockers) {
              mergedDirectives.push(
                `[代码原文校验失败，必须修正] ${u.reason}。请对照带行号的原始文件修正该 code 块的 path、startLine 与 endLine（1-based 真实行号，跨度 <= 18 行）。`,
              )
            }
            for (const b of factBlockers) {
              const summaryLine = `[事实核查硬伤/${b.dimension}，必须修正] 误述「${b.claim}」→ 事实为「${b.reality}」；要求：${b.fixInstruction}`
              mergedDirectives.push(summaryLine)
              if (finalFactCheck.resolvedBlockers.length < 8) {
                finalFactCheck.resolvedBlockers.push(`R${round}: ${b.claim} → ${b.reality}`)
              }
            }
            for (const d of reviewOutcome.revisionDirectives || []) {
              mergedDirectives.push(d)
            }
            if (mergedDirectives.length === 0) {
              mergedDirectives.push('请严格对照核查意见修正文中不准确表述并精修叙事衔接。')
            }

            revisionHistory.push(
              `第 ${round} 轮双轨打回（事实硬伤 ${factBlockers.length + codeBlockers.length} 项）：${mergedDirectives.slice(0, 2).join('；')}`,
            )

            // Targeted Reporter Follow-up if Chief Editor detected missing facts/data
            if (reviewOutcome.needMoreReporting && reviewOutcome.followUpQuestions.length > 0) {
              if (checkCancelled()) return { ok: false, cancelled: true, errorCode: 'cancelled' }
              updateStory({
                stage: 'followup',
                roleLabel: '🕵️ 记者补查',
                round,
                detail: `响应第 ${round} 轮追问回目录核实事实…`,
              })
              const followSys = buildReporterDossierPrompt({
                voiceId: voiceStyle,
                topic,
                editionOutline,
                customEditorialNotes,
                followUpQuestions: reviewOutcome.followUpQuestions,
                investigateRootPath: scanResult.rootPath,
                excludedPaths: savedConfig.excludedPaths || [],
                selectionMode: commitSelection.selectionMode,
                selectedCommits: commitSelection.selectedCommits,
                backgroundDocPaths,
              })
              const followStart = core.now()
              const followRes = await runIsolatedStep(`followup-r${round}`, {
                spec,
                systemPrompt: followSys,
                readonlyTargets: topicReadonly,
                forceReadonlyAgent: useReadonlyReporter,
                investigateRootPath: scanResult.rootPath,
                stepTimeoutMs: REPORTER_STEP_TIMEOUT_MS,
                silentProgress: true,
                jsonScorer: scoreDossierObject,
                maxOutputTokens: 2800,
                purpose: 'prism-gazette-reporter-followup',
                buildUserPrompt: (stagedTargets) =>
                  buildReporterUserPrompt({
                    scanResult,
                    topic,
                    tier1Contents: topicTier1,
                    commitPatches: topicPatches,
                    fileDiffs: topicFileDiffs,
                    commitManifestSummary,
                    backgroundDocPaths,
                    readonlyTargets: stagedTargets,
                    pressPhotoCandidates,
                    excludedSet,
                    blocklist: effectiveBlocklist,
                    previousDossier: dossier,
                    followUpQuestions: reviewOutcome.followUpQuestions,
                  }),
                liveProgress,
              })
              await logNewsroomStepUsage({
                channel: repChannel,
                durationMs: core.now() - followStart,
                usage: followRes.usage,
                status: followRes.ok ? 'ok' : 'error',
                errorCode: followRes.ok ? null : followRes.errorCode || 'followup-failed',
              })
              if (followRes.errorCode === 'cancelled' || checkCancelled()) {
                return { ok: false, cancelled: true, errorCode: 'cancelled' }
              }
              if (followRes.ok) {
                const parsedFollow = validateAndRepairReportingDossier(followRes.text, {
                  validRelPaths: safeValidRelPaths,
                  validCommitHashes,
                  fallbackQuestion: dossier.centralQuestion || topic.title,
                })
                if (parsedFollow.ok && parsedFollow.dossier) {
                  dossier = mergeFollowUpDossier(dossier, parsedFollow.dossier)
                }
              }
            }

            // Writer Rewrite Pass (merging Fact-Checker + Code Hydration + Chief Editor directives)
            if (checkCancelled()) return { ok: false, cancelled: true, errorCode: 'cancelled' }
            updateStory({
              stage: 'rewriting',
              roleLabel: '✍️ 主笔精修',
              round,
              detail: `按第 ${round} 轮事实核查与主编意见重写…`,
            })
            const rewriteSys = buildSingleStoryWriterPrompt({
              voiceId: voiceStyle,
              arcId: topicArc,
              narrativeStance: topicStance,
              stanceRule: topicStanceRule,
              allowInteractiveWidgets: storyAllowWidgets,
              isLead,
              topic,
              editionOutline,
              customEditorialNotes,
              revisionDirectives: mergedDirectives.slice(0, 8),
              aiWarnings: currentAiWarnings,
            })
            const rewriteUser = buildWriterUserPrompt({
              scanResult,
              mastheadTitle: persistedMasthead,
              topic,
              dossier,
              tier1Contents: topicTier1,
              commitPatches: topicPatches,
              fileDiffs: topicFileDiffs,
              commitManifestSummary,
              pressPhotoCandidates,
              docCandidates,
              previousStory: currentStory,
            })
            const rwStart = core.now()
            const rwRes = await runIsolatedStep(`rewrite-r${round}`, {
              spec,
              systemPrompt: rewriteSys,
              userPrompt: rewriteUser,
              readonlyTargets: [],
              forceReadonlyAgent: false,
              stepTimeoutMs: WRITER_STEP_TIMEOUT_MS,
              silentProgress: true,
              jsonScorer: scoreStoryObject,
              maxOutputTokens: 8192,
              purpose: 'prism-gazette-writer',
              liveProgress,
            })
            await logNewsroomStepUsage({
              channel: 'llm.stream',
              durationMs: core.now() - rwStart,
              usage: rwRes.usage,
              status: rwRes.ok ? 'ok' : 'error',
              errorCode: rwRes.ok ? null : rwRes.errorCode || 'rewrite-failed',
            })
            if (rwRes.errorCode === 'cancelled' || checkCancelled()) {
              return { ok: false, cancelled: true, errorCode: 'cancelled' }
            }
            let rewriteApplied = false
            if (rwRes.ok) {
              const rwGuarded = validateAndRepairSingleStory(rwRes.text, {
                isLead,
                maxRealFigures: storyMaxRealFigures,
                topicHint: topic,
                validRelPaths: safeValidRelPaths,
                fileByRelKey,
                stagedReadSet: new Set(),
                validCommitHashes,
                mastheadTitle: persistedMasthead,
                narrativeStance: topicStance,
                voiceStyle,
                allowInteractiveWidgets: storyAllowWidgets,
              })
              if (rwGuarded.ok && rwGuarded.story) {
                currentStory = rwGuarded.story
                currentWarnings = rwGuarded.warnings
                currentAiWarnings = rwGuarded.aiWarnings
                currentHydration = await hydrateStoryCodeBlocks(currentStory, topic.commitHashes)
                rewriteApplied = true
              }
            }
            if (!rewriteApplied) {
              revisionHistory.push(`第 ${round} 轮精修未生成有效新稿，已保留上一版成稿。`)
              break
            }
            if (round === MAX_CHIEF_EDITOR_ROUNDS) {
              const cleanLabel =
                currentAiWarnings.length === 0 ? '程序去 AI 味质检清零' : `残留 ${currentAiWarnings.length} 项提示`
              revisionHistory.push(`第 ${round} 轮已按事实核查与主编意见精修定稿（${cleanLabel}）`)
              finalReviewSummary = `已完成第 ${round} 轮双轨审校精修定稿（${cleanLabel}）`
              if (finalFactCheck.blockers.length > 0 && currentHydration.unverifiedBlocks.length === 0) {
                finalFactCheck.verdict = 'approve'
                finalFactCheck.blockers = []
                finalFactCheck.summary = `第 ${round} 轮已按事实核查官意见完成定向修订。`
              }
            }
          }

          const investigatedSources = Array.from(
            new Set(
              []
                .concat(topic.filePaths || [])
                .concat(dossier.investigatedFiles || [])
                .concat((dossier.concreteEvidence || []).map((e) => e && e.source).filter(Boolean)),
            ),
          ).slice(0, 12)

          currentStory.editorialNotes = {
            centralQuestion: dossier.centralQuestion || topic.centralQuestion || topic.title,
            coreTension: dossier.coreTension || '',
            investigatedSources,
            rounds: reviewRoundsCompleted,
            verdict: finalVerdict,
            revisionSummary:
              finalReviewSummary ||
              (reviewRoundsCompleted > 0 ? `经 ${reviewRoundsCompleted} 轮编辑部双轨终审定稿` : '已完成采编定稿'),
            revisionHistory,
            ...(degradedNotice ? { degradedNotice } : {}),
          }
          if (
            finalFactCheck.summary ||
            finalFactCheck.checkedClaims.length > 0 ||
            finalFactCheck.resolvedBlockers.length > 0 ||
            finalFactCheck.blockers.length > 0
          ) {
            currentStory.factCheckNotes = finalFactCheck
          }

          updateStory({
            status: 'done',
            stage: 'done',
            roleLabel: '✓ 成稿',
            percent: 100,
            finishedAt: core.now(),
            headline: currentStory.headline,
            detail: currentStory.headline,
          })
          enqueuePartialSave(idx, topic, currentStory)
          return { ok: true, isLead, topic, story: currentStory, warnings: currentWarnings }
        }

        const settledStories = await Promise.allSettled(edition.topics.map((t, i) => runDeepStoryPipeline(t, i)))
        editionFinalized = true
        await partialSaveChain.catch(() => {})
        const storyOutcomes = settledStories.map((res, i) =>
          res.status === 'fulfilled'
            ? res.value
            : {
                ok: false,
                isLead: i === 0,
                topic: edition.topics[i],
                errorCode: 'story-exception',
                error: String((res.reason && res.reason.message) || res.reason || '单篇采编异常'),
              },
        )

        if (checkCancelled() || storyOutcomes.some((o) => o && (o.cancelled || o.errorCode === 'cancelled'))) {
          cancelledByUser = true
          // If a partial issue was already written to SQLite before cancellation, strip pending
          // placeholders so the already-completed stories remain cleanly readable without zombie cards.
          if (partialSaved && completedByIdx.size > 0) {
            const doneEntries = Array.from(completedByIdx.entries())
              .sort((a, b) => a[0] - b[0])
              .map(([, entry]) => entry)
            const partialLead = (completedByIdx.get(0) || doneEntries[0]).story
            const partialCols = doneEntries.map((e) => e.story).filter((s) => s !== partialLead)
            await store
              .saveGazetteIssue({
                id: editionIssueId,
                path: scanResult.rootPath,
                issueNo: nextIssueNo,
                supplementIndex: edition.supplementIndex,
                issueLabel,
                fingerprint: scanResult.fingerprint,
                narrativeStance,
                toneStyle,
                channel: editionChannel,
                model: (spec && spec.model) || null,
                payload: {
                  schemaVersion: GAZETTE_SPEC_LIMITS.schemaVersion,
                  lensId: 'gazette',
                  voiceStyle,
                  mastheadTitle: persistedMasthead || `《${path.basename(scanResult.rootPath)} 专刊》`,
                  editionSummary: partialLead.deck || partialLead.punchline || partialLead.headline,
                  narrativeStance,
                  toneStyle: voiceStyle,
                  ...(commitSelection.selectionMode ? { selectionMode: commitSelection.selectionMode } : {}),
                  ...(commitSelection.selectedCommits.length > 0
                    ? { selectedCommits: commitSelection.selectedCommits }
                    : {}),
                  inProgress: false,
                  cancelledPartial: true,
                  completedStoryCount: doneEntries.length,
                  totalStoryCount: edition.topics.length,
                  leadStory: partialLead,
                  columns: partialCols,
                  briefs: [],
                },
                reportedFiles: [],
                reportedCommits: [],
                consumedWishlistIds: [],
              })
              .catch(() => {})
          }
          if (publishedIssues.length > 0) {
            failedEditions.push({
              issueLabel,
              supplementIndex: edition.supplementIndex,
              errorCode: 'cancelled',
              error: `用户已停止 ${issueLabel} 采编`,
            })
          }
          break
        }

        const succeeded = storyOutcomes.filter((o) => o && o.ok && o.story)
        const failed = storyOutcomes.filter((o) => !o || !o.ok)
        for (const f of failed) {
          const tTitle = (f && f.topic && f.topic.title) || '未知选题'
          allWarnings.push(
            `${f && f.isLead ? '头版' : '专栏'}《${tTitle}》采编失败已跳过：${(f && f.error) || '未知错误'}`,
          )
        }

        if (succeeded.length === 0) {
          const firstFail = failed[0] || {
            errorCode: 'gazette-publish-failed',
            error: `${issueLabel} 全部稿件采编失败`,
          }
          failedEditions.push({
            issueLabel,
            supplementIndex: edition.supplementIndex,
            errorCode: firstFail.errorCode || 'gazette-publish-failed',
            error: firstFail.error || `${issueLabel} 撰稿失败`,
          })
          continue
        }

        const leadOutcome = succeeded.find((o) => o.isLead) || succeeded[0]
        const colOutcomes = succeeded.filter((o) => o !== leadOutcome)
        editionTopicsUsed = [leadOutcome.topic, ...colOutcomes.map((o) => o.topic)]
        const assembledBriefs = buildSidebarBriefsForEdition({
          voiceStyle,
          rawBriefCandidates,
          commitManifest,
          editionStories: [leadOutcome.story, ...colOutcomes.map((o) => o.story)],
          selectedCommits: commitSelection.selectedCommits,
          validRelPaths: safeValidRelPaths,
        })

        const assembledRaw = {
          schemaVersion: 2,
          lensId: 'gazette',
          voiceStyle,
          mastheadTitle: persistedMasthead || `《${path.basename(scanResult.rootPath)} 专刊》`,
          editionSummary: leadOutcome.story.deck || leadOutcome.story.punchline || leadOutcome.story.headline,
          selectionMode: commitSelection.selectionMode,
          selectedCommits: commitSelection.selectedCommits,
          leadStory: leadOutcome.story,
          columns: colOutcomes.map((o) => o.story),
          briefs: assembledBriefs,
        }

        guarded = validateAndRepairGazetteSpec(assembledRaw, {
          approvedTopics: editionTopicsUsed,
          validRelPaths: safeValidRelPaths,
          fileByRelKey,
          stagedReadSet: new Set(),
          validCommitHashes,
          mastheadTitle: persistedMasthead,
          narrativeStance,
          voiceStyle,
          toneStyle,
          allowInteractiveWidgets,
          selectionMode: commitSelection.selectionMode,
          selectedCommits: commitSelection.selectedCommits,
        })
        if (!guarded.ok || !guarded.spec) {
          failedEditions.push({
            issueLabel,
            supplementIndex: edition.supplementIndex,
            errorCode: 'gazette-spec-invalid',
            error: (guarded.warnings || []).join('；') || `${issueLabel} 拼版校验失败`,
          })
          continue
        }
      }

      allWarnings.push(...guarded.warnings)
      if (!persistedMasthead && guarded.spec.mastheadTitle) {
        persistedMasthead = guarded.spec.mastheadTitle
      }

      // Collect ONLY files and commits belonging to SUCCEEDED topics/stories (never lock failed columns' files)
      const editionReportedFiles = []
      const seenReported = new Set()
      const addReportedRel = (rel) => {
        const k = normalizeRelKey(rel)
        if (!k || seenReported.has(k)) return
        const meta = fileByRelKey.get(k)
        if (!meta) return
        seenReported.add(k)
        editionReportedFiles.push({
          relPath: meta.relPath,
          sizeBytes: meta.sizeBytes,
          mtimeMs: meta.mtimeMs,
        })
      }
      for (const topic of editionTopicsUsed) {
        for (const rel of topic.filePaths || []) addReportedRel(rel)
      }
      for (const story of [guarded.spec.leadStory, ...(guarded.spec.columns || [])]) {
        for (const p of story.evidencePaths || []) addReportedRel(p)
      }
      const editionReportedCommits =
        commitSelection.selectionMode === 'commits' && commitSelection.selectedCommits.length > 0
          ? Array.from(new Set(commitSelection.selectedCommits))
          : Array.from(
              new Set(
                []
                  .concat(...editionTopicsUsed.map((t) => t.commitHashes || []))
                  .concat(guarded.spec.leadStory.evidenceCommits || [])
                  .concat(...(guarded.spec.columns || []).map((c) => c.evidenceCommits || [])),
              ),
            )
      const consumedWishlistIds = editionTopicsUsed.map((t) => t.wishlistId).filter(Boolean)

      const savedIssue = await store.saveGazetteIssue({
        id: editionIssueId,
        path: scanResult.rootPath,
        issueNo: nextIssueNo,
        supplementIndex: edition.supplementIndex,
        issueLabel,
        fingerprint: scanResult.fingerprint,
        narrativeStance,
        toneStyle,
        channel: editionChannel,
        model: (spec && spec.model) || null,
        payload: guarded.spec,
        reportedFiles: editionReportedFiles,
        reportedCommits: editionReportedCommits,
        consumedWishlistIds,
      })
      publishedIssues.push(savedIssue)
      if (editionsToPrint.length > 1 && edIdx < editionsToPrint.length - 1) {
        const nextRev = (Number(liveProgress.partialRevision) || 0) + 1
        liveProgress.partialRevision = nextRev
        liveProgress.partialIssueId = savedIssue.id || editionIssueId
        if (!Array.isArray(liveProgress.completedStoryEvents)) liveProgress.completedStoryEvents = []
        liveProgress.completedStoryEvents.push({
          seq: nextRev,
          slot: 'edition',
          slotLabel: issueLabel,
          title: (guarded.spec && guarded.spec.leadStory && guarded.spec.leadStory.headline) || issueLabel,
          headline: (guarded.spec && guarded.spec.leadStory && guarded.spec.leadStory.headline) || issueLabel,
          issueId: savedIssue.id || editionIssueId,
          issueLabel,
          completedCount: edIdx + 1,
          totalCount: editionsToPrint.length,
          at: core.now(),
        })
      }
    }

    if (cancelledByUser && publishedIssues.length === 0) {
      runTrace.status = 'error'
      runTrace.errorCode = 'cancelled'
      runTrace.error = '用户已停止采编任务'
      runTrace.finishedAt = core.now()
      runTrace.durationMs = Math.max(0, runTrace.finishedAt - startedAt)
      return {
        ok: false,
        lensId: 'gazette',
        stage: 'publish',
        errorCode: 'cancelled',
        error: '用户已停止采编任务',
        failedEditions,
        diagnosticRunId: runTrace.runId,
        diagnosticSummary: core.buildDiagnosticSummary(runTrace),
      }
    }

    if (publishedIssues.length === 0) {
      const firstErr = failedEditions[0] || { errorCode: 'gazette-publish-failed', error: '专属报道生成失败' }
      runTrace.status = 'error'
      runTrace.errorCode = firstErr.errorCode
      runTrace.error = firstErr.error
      runTrace.finishedAt = core.now()
      runTrace.durationMs = Math.max(0, runTrace.finishedAt - startedAt)
      return {
        ok: false,
        lensId: 'gazette',
        stage: 'publish',
        errorCode: firstErr.errorCode,
        error: firstErr.error,
        failedEditions,
        diagnosticRunId: runTrace.runId,
        diagnosticSummary: core.buildDiagnosticSummary(runTrace),
      }
    }

    // Persist mastheadTitle / stance / tone on editorial config (preserve 'auto' and reprintCurrent defaults)
    const latestEd = (await store.getGazetteEditorialConfig(targetPath).catch(() => null)) || editorialConfig
    const requestedTone =
      typeof body.voiceStyle === 'string' && body.voiceStyle.trim()
        ? normalizeGazetteVoice(body.voiceStyle, '')
        : typeof body.toneStyle === 'string' && body.toneStyle.trim()
          ? normalizeGazetteVoice(body.toneStyle, '')
          : ''
    const nextSavedToneStyle = body.reprintCurrent
      ? latestEd.toneStyle
      : requestedTone === 'auto' || (!requestedTone && latestEd.toneStyle === 'auto')
        ? 'auto'
        : requestedTone || latestEd.toneStyle || toneStyle
    await store.saveGazetteEditorialConfig(scanResult.rootPath, {
      mastheadTitle: persistedMasthead || latestEd.mastheadTitle,
      narrativeStance,
      toneStyle: nextSavedToneStyle,
    })

    core.markFreshAfterGenerate(pathKey, scanResult.rootPath, 'gazette')
    runTrace.status = 'ok'
    runTrace.finishedAt = core.now()
    runTrace.durationMs = Math.max(0, runTrace.finishedAt - startedAt)
    const summary = core.buildDiagnosticSummary(runTrace)
    core.onLog({ event: 'prism-gazette-publish-done', ...summary, editions: publishedIssues.length })
    const syncPayload = await core.collectSyncMetadata()
    const issuesList = await store.listGazetteIssues(targetPath, 10).catch(() => [])
    const updatedEditorial = await store.getGazetteEditorialConfig(targetPath).catch(() => null)

    return Object.assign(
      {
        ok: true,
        lensId: 'gazette',
        stage: 'publish',
        partialFailure: failedEditions.length > 0 || cancelledByUser,
        cancelledPartial: Boolean(cancelledByUser),
        issues: publishedIssues,
        currentIssue: publishedIssues[0],
        issuesList,
        editorialConfig: updatedEditorial,
        failedEditions,
        warnings: allWarnings,
        diagnosticRunId: runTrace.runId,
        diagnosticSummary: summary,
      },
      syncPayload,
    )
  }

  async function generate({ body, targetPath, pathKey, startedAt, runTrace, liveProgress, core }) {
    const mode = String(body.mode || 'pitch')
      .trim()
      .toLowerCase()
    const storedConfig = await store.getFolderConfig(targetPath)
    const savedConfig = await store.saveFolderConfig(targetPath, {
      rawPath: targetPath,
      excludedPaths: Array.isArray(body.excludedPaths)
        ? body.excludedPaths
        : storedConfig
          ? storedConfig.excludedPaths
          : [],
      anchorPaths: Array.isArray(body.anchorPaths) ? body.anchorPaths : storedConfig ? storedConfig.anchorPaths : [],
      includeGit:
        typeof body.includeGit === 'boolean' ? body.includeGit : storedConfig ? storedConfig.includeGit : true,
      activeLensId: 'gazette',
    })

    const scanResult = await core.scanDirectory(targetPath, {
      includeGit: savedConfig.includeGit,
      recentSampleCount: savedConfig.recentSampleCount,
    })
    if (!scanResult.ok) {
      runTrace.status = 'error'
      runTrace.errorCode = scanResult.blockedReason || 'scan-failed'
      runTrace.error = scanResult.error || '目录扫描失败'
      return Object.assign({}, scanResult, {
        lensId: 'gazette',
        diagnosticRunId: runTrace.runId,
        diagnosticSummary: core.buildDiagnosticSummary(runTrace),
      })
    }
    if (typeof store.recordPrismHistory === 'function') {
      await store.recordPrismHistory(scanResult.rootPath).catch(() => {})
    }

    if (mode === 'pitch') {
      return runPitchPhase({
        body,
        targetPath,
        pathKey,
        startedAt,
        runTrace,
        liveProgress,
        core,
        scanResult,
        savedConfig,
      })
    }
    if (mode === 'fast-publish') {
      const pitch = await runPitchPhase({
        body,
        targetPath,
        pathKey,
        startedAt,
        runTrace,
        liveProgress,
        core,
        scanResult,
        savedConfig,
      })
      if (!pitch.ok) return pitch
      return runPublishPhase({
        body: Object.assign({}, body, {
          mastheadTitle: body.mastheadTitle || pitch.mastheadTitle,
          narrativeStance: body.narrativeStance || (pitch.editorial && pitch.editorial.narrativeStance),
          toneStyle:
            body.toneStyle && body.toneStyle !== 'auto'
              ? body.toneStyle
              : pitch.recommendedVoice || (pitch.editorial && pitch.editorial.toneStyle),
          allowInteractiveWidgets:
            typeof body.allowInteractiveWidgets === 'boolean'
              ? body.allowInteractiveWidgets
              : pitch.allowInteractiveWidgets,
          selectionMode: body.selectionMode || pitch.selectionMode || '',
          selectedCommits:
            Array.isArray(body.selectedCommits) && body.selectedCommits.length > 0
              ? body.selectedCommits
              : pitch.selectedCommits || [],
          briefCandidates: Array.isArray(pitch.briefCandidates) ? pitch.briefCandidates : [],
          splitSupplements: false,
        }),
        targetPath,
        pathKey,
        startedAt,
        runTrace,
        liveProgress,
        core,
        scanResult,
        savedConfig,
        approvedTopicsInput: pitch.topics.slice(0, GAZETTE_SPEC_LIMITS.maxTopicsPerIssue),
      })
    }
    return runPublishPhase({
      body,
      targetPath,
      pathKey,
      startedAt,
      runTrace,
      liveProgress,
      core,
      scanResult,
      savedConfig,
    })
  }

  async function renderGazetteFigure({ rootPath, relPath, page = 1, region = 'full' }) {
    const cleanRoot = String(rootPath || '').trim()
    const cleanRel = String(relPath || '').trim()
    const rawRegion = String(region || 'full')
      .trim()
      .toLowerCase()
    const cleanRegion = ['full', 'top', 'middle', 'bottom'].includes(rawRegion) ? rawRegion : 'full'
    if (!cleanRoot || !cleanRel) return { ok: false, error: '插图路径为空' }
    if (cleanRel.includes('\0') || cleanRel.split(/[\\/]+/).includes('..') || path.isAbsolute(cleanRel)) {
      return { ok: false, error: '非法插图相对路径' }
    }
    const resolvedRoot = path.resolve(cleanRoot)
    const resolvedTarget = path.resolve(resolvedRoot, cleanRel)
    const relCheck = path.relative(resolvedRoot, resolvedTarget)
    if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
      return { ok: false, error: '拒绝访问目录外的插图文件' }
    }
    if (isSensitiveRelPath(relCheck)) {
      return { ok: false, error: '拒绝访问敏感凭据类文件' }
    }
    if (typeof store.getFolderConfig === 'function') {
      const folderCfg = await store.getFolderConfig(resolvedRoot).catch(() => null)
      const excluded = Array.isArray(folderCfg && folderCfg.excludedPaths) ? folderCfg.excludedPaths : []
      if (excluded.length > 0) {
        const excludedSet = new Set(excluded.map(normalizeRelKey).filter(Boolean))
        if (isExcludedBySet(relCheck, excludedSet)) {
          return { ok: false, error: '拒绝访问用户排除目录内的插图文件' }
        }
      }
    }

    let stat = null
    try {
      stat = await rawFsp.lstat(resolvedTarget)
    } catch {
      return { ok: false, error: '插图源文件不存在' }
    }
    if (!stat || !stat.isFile()) return { ok: false, error: '插图源不是常规文件' }

    const cls = classifyPrismFile(path.basename(resolvedTarget), stat.size)
    const fileInfo = { tier: cls.tier, sizeBytes: stat.size, readable: cls.readable }
    const ext = path.extname(resolvedTarget).toLowerCase()

    if (cls.tier === 3) {
      if (!isPressPhotoCandidate(fileInfo)) {
        return { ok: false, error: '图片体积过小（<4KB）或超过 10MB，不可作为新闻配图' }
      }
      if (readImageThumb && ext !== '.svg') {
        const th = await readImageThumb(resolvedTarget, { maxBytes: 1024 * 1024 }).catch(() => null)
        if (th && (th.dataUrl || th.bytes)) {
          const thMime = th.mime || MIME_BY_IMAGE_EXT[ext] || 'image/png'
          const dataUrl = th.dataUrl || `data:${thMime};base64,${th.bytes}`
          const dims = th.bytes ? await probeImageDimensions(Buffer.from(th.bytes, 'base64')).catch(() => null) : null
          return {
            ok: true,
            mime: thMime,
            dataUrl,
            page: 1,
            pages: 1,
            width: (dims && dims.width) || Number(th.width) || 0,
            height: (dims && dims.height) || Number(th.height) || 0,
            region: 'full',
          }
        }
      }
      const mime = MIME_BY_IMAGE_EXT[ext] || 'image/png'
      const buf = await rawFsp.readFile(resolvedTarget)
      const dims = ext !== '.svg' ? await probeImageDimensions(buf).catch(() => null) : null
      return {
        ok: true,
        mime,
        dataUrl: `data:${mime};base64,${buf.toString('base64')}`,
        page: 1,
        pages: 1,
        width: (dims && dims.width) || 0,
        height: (dims && dims.height) || 0,
        region: 'full',
      }
    }

    if (cls.tier === 2) {
      if (!isFullReadEligible(fileInfo).eligible) {
        return { ok: false, error: '富文档超过 15MB 上限，无法渲染插图页' }
      }
      if (!renderPdfPreview) return { ok: false, error: 'PDF 渲染器不可用' }
      let pdfFile = resolvedTarget
      if (ext !== '.pdf') {
        if (!officeToPdf) return { ok: false, error: 'Office 转换引擎不可用' }
        const conv = await officeToPdf(resolvedTarget).catch((e) => ({ ok: false, reason: String(e && e.message) }))
        if (!conv || !conv.ok || !conv.pdfPath) {
          return { ok: false, error: (conv && conv.reason) || 'Office 文档转换 PDF 失败' }
        }
        pdfFile = conv.pdfPath
      }
      const reqPage = Math.max(1, Math.round(Number(page) || 1))
      const rendered = await renderPdfPreview(pdfFile, { page: reqPage, maxWidth: 1200 }).catch(() => null)
      if (!rendered || !rendered.bytes) {
        return { ok: false, error: '渲染文档插图页失败' }
      }
      const totalPages = Math.max(1, Number(rendered.pages) || 1)
      const actualPage = Math.min(Math.max(1, Number(rendered.page) || reqPage), totalPages)
      let outBytes = rendered.bytes
      let outMime = rendered.mime || 'image/png'
      let outWidth = Math.max(0, Math.round(Number(rendered.width) || 0))
      let outHeight = Math.max(0, Math.round(Number(rendered.height) || 0))
      const processed = await cropAndTrimPng(Buffer.from(rendered.bytes, 'base64'), {
        trimWhitespace: true,
        region: cleanRegion,
        padding: 12,
      }).catch(() => null)
      if (processed && processed.buffer && processed.buffer.length > 0) {
        outBytes = processed.buffer.toString('base64')
        outMime = 'image/png'
        outWidth = processed.width || outWidth
        outHeight = processed.height || outHeight
      }
      return {
        ok: true,
        mime: outMime,
        dataUrl: `data:${outMime};base64,${outBytes}`,
        page: actualPage,
        pages: totalPages,
        width: outWidth,
        height: outHeight,
        region: cleanRegion,
      }
    }

    return { ok: false, error: '仅支持图片或 PDF/Office 富文档作为报纸插图' }
  }

  async function applyConfigOp(op, body, core) {
    if (op === 'getGazetteEditorial') {
      const targetPath = String(body.path || '').trim()
      if (!targetPath) return { ok: true, editorialConfig: null, issuesList: [] }
      const editorialConfig = await store.getGazetteEditorialConfig(targetPath)
      const issuesList = await store.listGazetteIssues(targetPath, 10)
      return { ok: true, editorialConfig, issuesList }
    }
    if (op === 'saveGazetteEditorial') {
      const targetPath = String(body.path || '').trim()
      if (!targetPath) return { ok: false, error: '目录路径为空' }
      const editorialConfig = await store.saveGazetteEditorialConfig(targetPath, body.editorial || {})
      const syncPayload = await core.collectSyncMetadata()
      return Object.assign({ ok: true, editorialConfig }, syncPayload)
    }
    if (op === 'selectGazetteIssue') {
      const targetPath = String(body.path || '').trim()
      if (!targetPath) return { ok: false, error: '目录路径为空' }
      const issue = await store.getGazetteIssue(targetPath, body.issueId || '')
      const issuesList = await store.listGazetteIssues(targetPath, 10)
      return { ok: Boolean(issue), issue, issuesList }
    }
    if (op === 'renderFigure') {
      return renderGazetteFigure({
        rootPath: body.path || body.rootPath,
        relPath: body.relPath,
        page: body.page,
        region: body.region,
      })
    }
    return null
  }

  return {
    id: 'gazette',
    getStateSlice,
    filterFreshCommits,
    generate,
    applyConfigOp,
  }
}
