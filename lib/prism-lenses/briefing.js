/**
 * Briefing Host Lens (`lib/prism-lenses/briefing.js`):
 * Extracted first-class Prism lens owning Briefing v1 prompts, layered base+semantic
 * cache composition, preset hashing, and Spec Guard validation/repair.
 */
import crypto from 'node:crypto'
import path from 'node:path'

import { DEFAULT_SCAN_LIMITS, readTier1FileText, resolveEffectiveSelection } from '../prism-scanner.js'
import { validateAndRepairBriefingSpec } from '../prism-spec-guard.js'

export function buildCompactTreeLines(scanResult, excludedSet, opts = {}) {
  const isSkippedPath = typeof opts.isSkippedPath === 'function' ? opts.isSkippedPath : null
  const lines = []
  let truncated = false
  function walk(node, depth) {
    if (!node || truncated) return
    if (node.type === 'dir') {
      if (node.relPath && excludedSet.has(node.relPath.toLowerCase())) return
      if (node.relPath) {
        lines.push(`${'  '.repeat(depth)}[DIR] ${node.relPath}/ (${node.fileCount} files, ${node.totalBytes} B)`)
      }
      for (const child of node.children || []) {
        if (lines.length >= 240) {
          truncated = true
          break
        }
        walk(child, node.relPath ? depth + 1 : depth)
      }
      return
    }
    if (excludedSet.has(String(node.relPath || '').toLowerCase())) return
    if (isSkippedPath && isSkippedPath(node.relPath)) return
    lines.push(`${'  '.repeat(depth)}${node.relPath} (T${node.tier}, ${node.sizeBytes} B)`)
  }
  walk(scanResult.tree, 0)
  if (truncated) lines.push('... (其余目录树节点已省略)')
  return lines.join('\n')
}

export function buildBriefingSystemPrompt({ semanticOnly = false } = {}) {
  const lines = [
    '你是匹诺曹桌面（DSH Pinocchio）的「棱镜（Prism）」目录简报分析器。',
    '所有目录遍历、统计与时间线分桶已由宿主代码确定性完成，你只负责提炼高密度语义洞察。',
    '严格只输出一个合法的 JSON 对象（不要用 Markdown 以外的多余寒暄），必须符合 briefing v1 契约：',
    '{',
    '  "schemaVersion": 1,',
    '  "archetype": "project | collection | general | custom",',
    '  "headline": "一句话说明目录定位（<= 60 字；推荐「核心定位：/，展开重点」两段式结构，便于主标题色块与下划线排版）",',
    '  "stageLabel": "2~6 字状态短标签",',
    '  "sections": [',
    '    { "key": "section_1", "title": "栏目名称", "focusNote": "6~12 字精炼侧重点（同行右对齐，切忌超过 14 字）", "items": [{ "text": "以「4~10 字短主题词：具体事实说明」格式撰写（<= 50 字）", "evidencePaths": ["relative/path"] }] }',
  ]
  if (semanticOnly) {
    lines.push('  ]')
    lines.push('}')
    lines.push(
      '说明：该目录快照的时间线变动注释（timelineAnnotations）与核心文件导览（fileGroups）已由缓存复用，本次只需生成并输出 headline、stageLabel 与 sections，无需重复生成 timelineAnnotations 和 fileGroups。',
    )
  } else {
    lines.push('  ],')
    lines.push(
      '  "timelineAnnotations": { "today": "15~30字", "week": "15~30字", "month": "15~30字", "earlier": "15~30字" },',
    )
    lines.push(
      '  "fileGroups": [ { "title": "分组名", "files": [{ "path": "relative/path", "role": "职责说明 <= 36 字" }] } ]',
    )
    lines.push('}')
  }
  lines.push(
    '硬性铁律：evidencePaths' +
      (semanticOnly ? '' : ' 和 fileGroups[].files[].path') +
      ' 只能引用下方真实存在的相对路径，严禁臆造路径。',
  )
  lines.push('严禁在 JSON 前后输出任何前置分析、思考过程或客套话，必须直接以 { 开头并以 } 结束。')
  return lines.join('\n')
}

export function normalizeHashList(list) {
  return Array.from(
    new Set(
      (Array.isArray(list) ? list : [])
        .map((v) =>
          String(v == null ? '' : v)
            .trim()
            .replace(/\\/g, '/')
            .replace(/^\/+|\/+$/g, '')
            .toLowerCase(),
        )
        .filter(Boolean),
    ),
  ).sort()
}

export function computeSelectionHash(config = {}, selection = {}) {
  const payload = {
    excludedPaths: normalizeHashList(config.excludedPaths),
    anchorPaths: normalizeHashList(config.anchorPaths),
    includeGit: config.includeGit !== false,
    recentSampleCount: Number.isFinite(Number(config.recentSampleCount)) ? Number(config.recentSampleCount) : 5,
    readFiles: normalizeHashList((selection.readFiles || []).map((f) => f && f.relPath)),
  }
  return crypto.createHash('sha1').update(JSON.stringify(payload)).digest('hex')
}

export function computePresetKey(presetId, activePreset) {
  const cleanId = String(presetId || 'auto').trim() || 'auto'
  if (activePreset && activePreset.isInlineCustom) {
    const colsHash = crypto
      .createHash('sha1')
      .update(JSON.stringify(Array.isArray(activePreset.columns) ? activePreset.columns : []))
      .digest('hex')
      .slice(0, 12)
    return `custom-inline:${colsHash}`
  }
  if (cleanId === 'auto' || !activePreset) return 'auto'
  const colsHash = crypto
    .createHash('sha1')
    .update(JSON.stringify(Array.isArray(activePreset.columns) ? activePreset.columns : []))
    .digest('hex')
    .slice(0, 12)
  return `${activePreset.id}:${colsHash}`
}

export function composeBriefingFromLayers({ cachedBriefing, cachedBase, cachedSemantic, fallbackPresetId = 'auto' }) {
  const baseTl =
    cachedBase && cachedBase.timelineAnnotations && typeof cachedBase.timelineAnnotations === 'object'
      ? cachedBase.timelineAnnotations
      : cachedBriefing && cachedBriefing.payload && cachedBriefing.payload.timelineAnnotations
        ? cachedBriefing.payload.timelineAnnotations
        : {}
  const baseGroups =
    cachedBase && Array.isArray(cachedBase.fileGroups) && cachedBase.fileGroups.length > 0
      ? cachedBase.fileGroups
      : cachedBriefing && cachedBriefing.payload && Array.isArray(cachedBriefing.payload.fileGroups)
        ? cachedBriefing.payload.fileGroups
        : []

  if (cachedSemantic) {
    return {
      pathKey: cachedSemantic.pathKey,
      fingerprint: cachedSemantic.fingerprint,
      schemaVersion: cachedSemantic.schemaVersion || 1,
      archetype: cachedSemantic.archetype || 'general',
      presetId: cachedSemantic.presetId || fallbackPresetId,
      channel: cachedSemantic.channel || (cachedBriefing && cachedBriefing.channel) || 'llm.stream',
      model: cachedSemantic.model || (cachedBriefing && cachedBriefing.model) || null,
      updatedAt: cachedSemantic.updatedAt || (cachedBriefing && cachedBriefing.updatedAt) || 0,
      payload: {
        schemaVersion: cachedSemantic.schemaVersion || 1,
        archetype: cachedSemantic.archetype || 'general',
        headline: cachedSemantic.headline || '',
        stageLabel: cachedSemantic.stageLabel || '',
        sections: Array.isArray(cachedSemantic.sections) ? cachedSemantic.sections : [],
        timelineAnnotations: baseTl,
        fileGroups: baseGroups,
      },
    }
  }
  if (cachedBriefing) {
    return Object.assign({}, cachedBriefing, {
      payload: Object.assign({}, cachedBriefing.payload, {
        timelineAnnotations:
          Object.keys(baseTl).length > 0
            ? baseTl
            : (cachedBriefing.payload && cachedBriefing.payload.timelineAnnotations) || {},
        fileGroups:
          baseGroups.length > 0 ? baseGroups : (cachedBriefing.payload && cachedBriefing.payload.fileGroups) || [],
      }),
    })
  }
  if (cachedBase) {
    return {
      pathKey: cachedBase.pathKey,
      fingerprint: cachedBase.fingerprint,
      schemaVersion: 1,
      archetype: 'general',
      presetId: fallbackPresetId,
      channel: 'base-cache',
      model: null,
      updatedAt: cachedBase.updatedAt || 0,
      payload: {
        schemaVersion: 1,
        archetype: 'general',
        headline: '',
        stageLabel: '',
        sections: [],
        timelineAnnotations: baseTl,
        fileGroups: baseGroups,
      },
    }
  }
  return null
}

export function buildBriefingUserPrompt({ scanResult, selection, preset, tier1Contents, readonlyTargets }) {
  const excludedSet = new Set((selection.excludedRelPaths || []).map((p) => p.toLowerCase()))
  const presetCols = preset && Array.isArray(preset.columns) ? preset.columns : []
  const parts = []

  parts.push(`# 目标目录\n${scanResult.rootPath}`)
  parts.push(
    `# 本地统计\n文件总数: ${scanResult.stats.totalFiles}, 子目录数: ${scanResult.stats.totalDirs}, 总大小: ${scanResult.stats.totalBytes} 字节`,
  )
  if (preset) {
    parts.push(
      `# 语义预设 (${preset.id} · ${preset.name})\n请严格按以下栏目顺序与侧重点组织 sections：\n` +
        presetCols.map((c, idx) => `${idx + 1}. ${c.title} — 侧重点：${c.focusNote || '无'}`).join('\n'),
    )
  } else {
    parts.push('# 语义预设\n自动判定最适合的 archetype（project / collection / general）并输出 3 个结构化栏目。')
  }

  parts.push(`# 允许引用的目录结构（已剔除用户排除项）\n${buildCompactTreeLines(scanResult, excludedSet)}`)

  if (scanResult.git && scanResult.git.present && scanResult.git.commits.length > 0) {
    const promptCommits = scanResult.git.commits.slice(0, DEFAULT_SCAN_LIMITS.maxGitPromptCommits || 3)
    const commitLines = promptCommits.map(
      (c) => `- ${c.shortHash} (${c.date}) ${c.author}: ${c.subject} [+${c.added} -${c.removed}]`,
    )
    parts.push(`# 最近 Git 提交（分支 ${scanResult.git.branch || 'HEAD'}）\n${commitLines.join('\n')}`)
  }

  if (tier1Contents.length > 0) {
    const docBlocks = tier1Contents.map((item) => `## FILE: ${item.relPath}\n${item.text}`)
    parts.push(`# 已抽取全文内容（Tier 1）\n${docBlocks.join('\n\n')}`)
  }

  if (readonlyTargets.length > 0) {
    const allowLines = readonlyTargets.map(
      (f) => `- relPath: ${f.relPath} | readPath: ${f.stagedPath || f.absPath} (Tier ${f.tier})`,
    )
    parts.push(
      [
        '# 受限只读文档/图片白名单（Channel 2）',
        '以下文件必须通过内置只读文档/视觉读取工具读取其 readPath（并在最终 JSON 中严格填写对应的 relPath）；',
        '严禁执行终端/Shell 命令，严禁扫描未列出的目录或路径，若某文件读取报错则跳过该文件不要重试循环：',
        ...allowLines,
      ].join('\n'),
    )
  }

  return parts.join('\n\n')
}

export function createBriefingHostLens({ store }) {
  async function resolvePresetForConfig(config) {
    const presets = await store.listPresets()
    if (config && Array.isArray(config.customColumns) && config.customColumns.length >= 2) {
      return {
        presets,
        activePreset: {
          id: 'custom-inline',
          name: '当前目录自定义栏目',
          isBuiltin: false,
          isInlineCustom: true,
          columns: config.customColumns,
        },
      }
    }
    if (!config || !config.presetId || config.presetId === 'auto') {
      return { presets, activePreset: null }
    }
    const matched = presets.find((p) => p.id === config.presetId) || null
    return { presets, activePreset: matched }
  }

  async function getStateSlice({ targetPath, config, scanResult, dirtyKeys, pathKey }) {
    const { activePreset } = await resolvePresetForConfig(config)
    const targetPresetId = config && config.presetId ? config.presetId : 'auto'
    const presetKey = computePresetKey(targetPresetId, activePreset)
    const effectivePresetId = activePreset && activePreset.isInlineCustom ? presetKey : targetPresetId
    const cachedBriefing = await store.getCachedBriefing(targetPath)
    const cachedBase =
      typeof store.getCachedBase === 'function' ? await store.getCachedBase(targetPath).catch(() => null) : null
    const cachedSemantic =
      typeof store.getCachedSemantic === 'function'
        ? await store.getCachedSemantic(targetPath, presetKey).catch(() => null)
        : null

    if (!scanResult || !scanResult.ok) {
      return {
        cachedBriefing: composeBriefingFromLayers({
          cachedBriefing,
          cachedBase,
          cachedSemantic,
          fallbackPresetId: effectivePresetId,
        }),
        hasInitializedBriefing: Boolean(cachedBriefing || cachedBase),
      }
    }

    const baseCached = Boolean(cachedBase && cachedBase.fingerprint === scanResult.fingerprint)
    const presetCached = Boolean(cachedSemantic && cachedSemantic.fingerprint === scanResult.fingerprint)
    const effectiveBriefing = composeBriefingFromLayers({
      cachedBriefing,
      cachedBase: baseCached || !cachedBriefing ? cachedBase : null,
      cachedSemantic: presetCached ? cachedSemantic : null,
      fallbackPresetId: effectivePresetId,
    })
    const presetMismatch = Boolean(
      !presetCached &&
      ((cachedBase && cachedBase.fingerprint === scanResult.fingerprint) ||
        (cachedBriefing && cachedBriefing.presetId !== effectivePresetId)),
    )
    const activeFingerprint =
      (presetCached && cachedSemantic && cachedSemantic.fingerprint) ||
      (effectiveBriefing && effectiveBriefing.fingerprint) ||
      ''
    if (activeFingerprint && activeFingerprint === scanResult.fingerprint && dirtyKeys) {
      dirtyKeys.delete(pathKey)
    }
    const hasChanges = Boolean(
      (dirtyKeys && dirtyKeys.has(pathKey)) || (activeFingerprint && activeFingerprint !== scanResult.fingerprint),
    )

    return {
      hasInitializedBriefing: Boolean(cachedBriefing || cachedBase),
      hasChanges,
      baseCached,
      presetCached,
      presetMismatch,
      cachedBriefing: effectiveBriefing,
    }
  }

  async function generate({ body, targetPath, pathKey, startedAt, runTrace, liveProgress, core }) {
    const existingBriefing = await store.getCachedBriefing(targetPath).catch(() => null)
    try {
      const storedConfig = await store.getFolderConfig(targetPath)
      const configPatch = {
        rawPath: targetPath,
        excludedPaths: Array.isArray(body.excludedPaths)
          ? body.excludedPaths
          : storedConfig
            ? storedConfig.excludedPaths
            : [],
        anchorPaths: Array.isArray(body.anchorPaths) ? body.anchorPaths : storedConfig ? storedConfig.anchorPaths : [],
        includeGit:
          typeof body.includeGit === 'boolean' ? body.includeGit : storedConfig ? storedConfig.includeGit : true,
        recentSampleCount:
          body.recentSampleCount !== undefined
            ? body.recentSampleCount
            : storedConfig
              ? storedConfig.recentSampleCount
              : DEFAULT_SCAN_LIMITS.recentSampleCount,
        presetId:
          typeof body.presetId === 'string' && body.presetId.trim()
            ? body.presetId.trim()
            : storedConfig
              ? storedConfig.presetId
              : 'auto',
        modelSpec:
          typeof body.modelSpec === 'string' ? body.modelSpec.trim() : storedConfig ? storedConfig.modelSpec : '',
        activeLensId: 'briefing',
        ...(Object.prototype.hasOwnProperty.call(body, 'customColumns') && body.customColumns !== undefined
          ? { customColumns: body.customColumns }
          : body.clearCustomColumns === true
            ? { customColumns: [] }
            : {}),
      }
      const savedConfig = await store.saveFolderConfig(targetPath, configPatch)

      const scanResult = await core.scanDirectory(targetPath, {
        includeGit: savedConfig.includeGit,
        recentSampleCount: savedConfig.recentSampleCount,
      })
      if (!scanResult.ok) {
        runTrace.status = 'error'
        runTrace.errorCode = scanResult.blockedReason || 'scan-failed'
        runTrace.error = scanResult.error || '目录扫描失败'
        runTrace.finishedAt = core.now()
        runTrace.durationMs = Math.max(0, runTrace.finishedAt - startedAt)
        core.pushStep(runTrace, 'scan-directory', 'error', runTrace.error)
        return Object.assign({}, scanResult, {
          diagnosticRunId: runTrace.runId,
          diagnosticSummary: core.buildDiagnosticSummary(runTrace),
        })
      }
      if (typeof store.recordPrismHistory === 'function') {
        await store.recordPrismHistory(scanResult.rootPath).catch(() => {})
      }

      const selection = resolveEffectiveSelection(scanResult, {
        excludedPaths: savedConfig.excludedPaths,
        anchorPaths: savedConfig.anchorPaths,
        explicitAnchors: Array.isArray(body.anchorPaths)
          ? body.anchorPaths.length > 0 || body.explicitAnchors === true
          : savedConfig.anchorPaths.length > 0,
        extraIncludePaths: Array.isArray(body.extraIncludePaths) ? body.extraIncludePaths : [],
        recentSampleCount: savedConfig.recentSampleCount,
      })

      const { activePreset } = await resolvePresetForConfig(savedConfig)
      const presetKey = computePresetKey(savedConfig.presetId, activePreset)
      const effectivePresetId = activePreset && activePreset.isInlineCustom ? presetKey : savedConfig.presetId
      const selectionHash = computeSelectionHash(savedConfig, selection)
      const extraIncludeCount = Array.isArray(body.extraIncludePaths) ? body.extraIncludePaths.length : 0
      const selectionChanged = Boolean(
        extraIncludeCount > 0 ||
        (storedConfig &&
          (JSON.stringify(normalizeHashList(storedConfig.excludedPaths)) !==
            JSON.stringify(normalizeHashList(savedConfig.excludedPaths)) ||
            JSON.stringify(normalizeHashList(storedConfig.anchorPaths)) !==
              JSON.stringify(normalizeHashList(savedConfig.anchorPaths)) ||
            Boolean(storedConfig.includeGit !== false) !== Boolean(savedConfig.includeGit !== false) ||
            Number(storedConfig.recentSampleCount ?? DEFAULT_SCAN_LIMITS.recentSampleCount) !==
              Number(savedConfig.recentSampleCount ?? DEFAULT_SCAN_LIMITS.recentSampleCount))),
      )

      const cachedBase =
        typeof store.getCachedBase === 'function' ? await store.getCachedBase(targetPath).catch(() => null) : null
      const cachedSemantic =
        typeof store.getCachedSemantic === 'function'
          ? await store.getCachedSemantic(targetPath, presetKey).catch(() => null)
          : null
      const legacyBase =
        !cachedBase &&
        existingBriefing &&
        existingBriefing.fingerprint === scanResult.fingerprint &&
        existingBriefing.payload &&
        Array.isArray(existingBriefing.payload.fileGroups) &&
        existingBriefing.payload.fileGroups.length > 0
          ? {
              fingerprint: existingBriefing.fingerprint,
              selectionHash: '',
              timelineAnnotations: existingBriefing.payload.timelineAnnotations || {},
              fileGroups: existingBriefing.payload.fileGroups,
            }
          : null
      const effectiveBase = cachedBase || legacyBase
      const force = Boolean(body.force === true || body.forceFull === true)
      const forceFull = Boolean(body.forceFull === true || body.force === true)

      const hasValidBase = Boolean(
        effectiveBase &&
        effectiveBase.fingerprint === scanResult.fingerprint &&
        (!effectiveBase.selectionHash || effectiveBase.selectionHash === selectionHash) &&
        Array.isArray(effectiveBase.fileGroups) &&
        effectiveBase.fileGroups.length > 0,
      )
      const hasValidSemantic = Boolean(
        cachedSemantic &&
        cachedSemantic.fingerprint === scanResult.fingerprint &&
        (!cachedSemantic.selectionHash || cachedSemantic.selectionHash === selectionHash) &&
        cachedSemantic.headline &&
        Array.isArray(cachedSemantic.sections) &&
        cachedSemantic.sections.length > 0,
      )
      const hasValidLegacy = Boolean(
        !hasValidSemantic &&
        !selectionChanged &&
        existingBriefing &&
        existingBriefing.fingerprint === scanResult.fingerprint &&
        existingBriefing.presetId === effectivePresetId &&
        existingBriefing.payload &&
        existingBriefing.payload.headline &&
        Array.isArray(existingBriefing.payload.sections) &&
        existingBriefing.payload.sections.length > 0 &&
        Array.isArray(existingBriefing.payload.fileGroups) &&
        existingBriefing.payload.fileGroups.length > 0,
      )
      const canReuseAll = Boolean(!force && ((hasValidBase && hasValidSemantic) || hasValidLegacy))

      if (canReuseAll) {
        let reusedBriefing = composeBriefingFromLayers({
          cachedBriefing: existingBriefing,
          cachedBase: effectiveBase,
          cachedSemantic: hasValidSemantic ? cachedSemantic : null,
          fallbackPresetId: effectivePresetId,
        })
        if (
          reusedBriefing &&
          reusedBriefing.payload &&
          (!existingBriefing ||
            existingBriefing.presetId !== effectivePresetId ||
            existingBriefing.fingerprint !== scanResult.fingerprint)
        ) {
          reusedBriefing = await store.saveCachedBriefing(scanResult.rootPath, {
            fingerprint: scanResult.fingerprint,
            schemaVersion: reusedBriefing.schemaVersion || 1,
            archetype: reusedBriefing.archetype || 'general',
            presetId: effectivePresetId,
            channel: reusedBriefing.channel || 'llm.stream',
            model: reusedBriefing.model || null,
            payload: reusedBriefing.payload,
          })
        }
        core.markFreshAfterGenerate(pathKey, scanResult.rootPath)

        runTrace.channel = 'cache'
        runTrace.cacheHit = true
        runTrace.baseCacheHit = true
        runTrace.status = 'ok'
        runTrace.finishedAt = core.now()
        runTrace.durationMs = Math.max(0, runTrace.finishedAt - startedAt)
        core.pushStep(runTrace, 'cache-full', 'ok', 'reused cached base & semantic briefing (0 tokens)')
        const summary = core.buildDiagnosticSummary(runTrace)
        core.onLog({ event: 'prism-generate-cache-hit', ...summary })
        const syncPayload = await core.collectSyncMetadata()
        return Object.assign(
          {
            ok: true,
            lensId: 'briefing',
            channel: 'cache',
            cacheHit: true,
            baseCacheHit: true,
            briefing: reusedBriefing,
            usage: core.extractRealUsage(null),
            warnings: [],
            diagnosticRunId: runTrace.runId,
            diagnosticSummary: summary,
          },
          syncPayload,
        )
      }

      liveProgress.gitCommitsCount =
        scanResult.git && Array.isArray(scanResult.git.commits) ? scanResult.git.commits.length : 0
      liveProgress.files = selection.readFiles.map((f) => ({
        relPath: f.relPath,
        absPath: f.absPath || '',
        name: f.name || path.basename(f.relPath || ''),
        tier: f.tier,
        sizeBytes: Number(f.sizeBytes) || 0,
        status: 'pending',
      }))
      const tier1List = selection.readFiles.filter((f) => f.tier === 1)
      const readonlyList = selection.readFiles.filter((f) => f.tier === 2 || f.tier === 3)
      liveProgress.totalFiles = selection.readFiles.length
      liveProgress.tier1Total = tier1List.length
      liveProgress.readonlyTotal = readonlyList.length
      liveProgress.stage = 'read'
      liveProgress.stageLabel = '正在提取已选文件内容…'
      liveProgress.percent = Math.max(liveProgress.percent, core.computeProgressPercent(liveProgress))
      const progressByRel = new Map(liveProgress.files.map((item) => [item.relPath, item]))

      const tier1Contents = []
      const readonlyTargets = []
      let tier1Done = 0
      for (const file of selection.readFiles) {
        const pf = progressByRel.get(file.relPath)
        if (file.tier === 1) {
          if (pf) pf.status = 'reading'
          liveProgress.activeFile = {
            relPath: file.relPath,
            absPath: file.absPath || '',
            name: (pf && pf.name) || path.basename(file.relPath || ''),
            tier: file.tier,
            action: '正在提取',
          }
          liveProgress.activeAction = `正在提取：${file.relPath}`
          liveProgress.activeTool = 'Tier 1'
          try {
            const text = await readTier1FileText(file.absPath)
            tier1Contents.push({ relPath: file.relPath, text })
            if (pf) pf.status = 'read'
          } catch {
            if (pf) pf.status = 'error'
          }
          tier1Done += 1
          liveProgress.tier1Done = tier1Done
          liveProgress.completedFiles = tier1Done
          liveProgress.percent = Math.max(liveProgress.percent, core.computeProgressPercent(liveProgress))
        } else if (file.tier === 2 || file.tier === 3) {
          readonlyTargets.push(file)
        }
      }

      const channel = readonlyTargets.length > 0 ? 'agent-readonly' : 'llm.stream'
      runTrace.channel = channel
      runTrace.scanSummary = {
        totalFiles: scanResult.stats ? scanResult.stats.totalFiles : 0,
        tier1Count: tier1Contents.length,
        readonlyCount: readonlyTargets.length,
        overflow: Boolean(scanResult.overflow),
      }
      core.pushStep(
        runTrace,
        'scan-directory',
        'ok',
        `files=${runTrace.scanSummary.totalFiles}, tier1=${tier1Contents.length}, readonly=${readonlyTargets.length}, channel=${channel}`,
      )

      const canReuseBase = Boolean(!forceFull && hasValidBase)
      runTrace.baseCacheHit = canReuseBase
      core.pushStep(
        runTrace,
        'cache-base',
        canReuseBase ? 'ok' : 'info',
        canReuseBase ? 'reused timelineAnnotations & fileGroups (semantic-only)' : 'full-generation',
      )

      const spec = await core.resolveModelSpec({
        config: savedConfig,
        lensId: 'briefing',
        requestModelSpec: typeof body.modelSpec === 'string' ? body.modelSpec.trim() : '',
      })
      runTrace.modelSpec = {
        provider: spec && spec.provider ? spec.provider : '',
        model: spec && spec.model ? spec.model : '',
        reasoningEffort: spec && spec.reasoningEffort ? spec.reasoningEffort : '',
      }
      liveProgress.channel = channel
      liveProgress.baseCacheHit = canReuseBase
      liveProgress.provider = runTrace.modelSpec.provider
      liveProgress.model = runTrace.modelSpec.model
      const systemPrompt = buildBriefingSystemPrompt({ semanticOnly: canReuseBase })

      const execRes = await core.runModelText({
        spec,
        systemPrompt,
        readonlyTargets,
        buildUserPrompt: (stagedTargets) =>
          buildBriefingUserPrompt({
            scanResult,
            selection,
            preset: activePreset,
            tier1Contents,
            readonlyTargets: stagedTargets,
          }),
        runTrace,
        liveProgress,
      })

      const finishedAt = core.now()
      const durationMs = Math.max(0, finishedAt - startedAt)
      runTrace.finishedAt = finishedAt
      runTrace.durationMs = durationMs
      const realUsage = execRes.usage || core.extractRealUsage(null)
      runTrace.usage = realUsage

      if (!execRes.ok) {
        runTrace.status = 'error'
        runTrace.errorCode = execRes.errorCode || 'unknown'
        runTrace.error = execRes.error || '简报生成失败'
        await store.appendTokenUsage({
          pathKey,
          rawPath: scanResult.rootPath,
          lensId: 'briefing',
          channel,
          provider: spec.provider || null,
          model: spec.model || null,
          ...realUsage,
          durationMs,
          status: 'error',
          errorCode: runTrace.errorCode,
        })
        const summary = core.buildDiagnosticSummary(runTrace)
        core.onLog({ event: 'prism-generate-error', ...summary, error: runTrace.error.slice(0, 160) })
        return {
          ok: false,
          lensId: 'briefing',
          channel,
          errorCode: runTrace.errorCode,
          error: runTrace.error,
          usage: realUsage,
          fallbackBriefing: existingBriefing,
          diagnosticRunId: runTrace.runId,
          diagnosticSummary: summary,
        }
      }

      liveProgress.stage = 'guard'
      liveProgress.stageLabel = '正在校验简报结构与文件路径…'
      liveProgress.activeFile = null
      liveProgress.activeAction = '正在校验路径并过滤幻觉引用…'
      liveProgress.activeTool = 'SpecGuard'
      liveProgress.percent = Math.max(liveProgress.percent || 0, core.computeProgressPercent(liveProgress))

      const guarded = validateAndRepairBriefingSpec(execRes.text, {
        archetype:
          activePreset && ['project', 'collection', 'general'].includes(activePreset.id) ? activePreset.id : undefined,
        presetColumns: activePreset ? activePreset.columns : [],
        validRelPaths: scanResult.allRelPaths,
        semanticOnly: canReuseBase,
        reusedTimelineAnnotations: canReuseBase ? effectiveBase.timelineAnnotations : undefined,
        reusedFileGroups: canReuseBase ? effectiveBase.fileGroups : undefined,
      })
      runTrace.specGuard = {
        ok: Boolean(guarded.ok && guarded.spec),
        warnings: Array.isArray(guarded.warnings) ? guarded.warnings.slice(0, 20) : [],
      }

      if (!guarded.ok || !guarded.spec) {
        runTrace.status = 'error'
        runTrace.errorCode = 'spec-invalid'
        runTrace.error = guarded.warnings.join('；') || '简报输出格式校验失败'
        core.pushStep(runTrace, 'spec-guard', 'error', runTrace.error)
        await store.appendTokenUsage({
          pathKey,
          rawPath: scanResult.rootPath,
          lensId: 'briefing',
          channel,
          provider: spec.provider || null,
          model: spec.model || null,
          ...realUsage,
          durationMs,
          status: 'error',
          errorCode: 'spec-invalid',
        })
        const summary = core.buildDiagnosticSummary(runTrace)
        core.onLog({ event: 'prism-generate-error', ...summary, error: runTrace.error.slice(0, 160) })
        return {
          ok: false,
          lensId: 'briefing',
          channel,
          errorCode: 'spec-invalid',
          error: runTrace.error,
          usage: realUsage,
          fallbackBriefing: existingBriefing,
          diagnosticRunId: runTrace.runId,
          diagnosticSummary: summary,
        }
      }

      core.pushStep(
        runTrace,
        'spec-guard',
        runTrace.specGuard.warnings.length > 0 ? 'warn' : 'ok',
        `warnings=${runTrace.specGuard.warnings.length}`,
      )

      liveProgress.stage = 'save'
      liveProgress.stageLabel = '正在写入 SQLite 缓存与账本…'
      liveProgress.activeFile = null
      liveProgress.activeAction = '正在写入 SQLite 双库缓存与账本…'
      liveProgress.activeTool = 'SQLite'
      liveProgress.percent = Math.max(liveProgress.percent || 0, core.computeProgressPercent(liveProgress))

      const usageRecord = await store.appendTokenUsage({
        pathKey,
        rawPath: scanResult.rootPath,
        lensId: 'briefing',
        channel,
        provider: spec.provider || null,
        model: spec.model || null,
        ...realUsage,
        durationMs,
        status: 'ok',
        errorCode: null,
      })

      if ((!canReuseBase || !cachedBase) && typeof store.saveCachedBase === 'function') {
        await store.saveCachedBase(scanResult.rootPath, {
          fingerprint: scanResult.fingerprint,
          selectionHash,
          timelineAnnotations: guarded.spec.timelineAnnotations || {},
          fileGroups: guarded.spec.fileGroups || [],
        })
      }
      if (typeof store.saveCachedSemantic === 'function') {
        await store.saveCachedSemantic(scanResult.rootPath, {
          presetKey,
          fingerprint: scanResult.fingerprint,
          selectionHash,
          schemaVersion: guarded.spec.schemaVersion,
          archetype: guarded.spec.archetype,
          presetId: effectivePresetId,
          channel,
          model: spec.model || null,
          headline: guarded.spec.headline,
          stageLabel: guarded.spec.stageLabel,
          sections: guarded.spec.sections || [],
        })
      }

      const savedBriefing = await store.saveCachedBriefing(scanResult.rootPath, {
        fingerprint: scanResult.fingerprint,
        schemaVersion: guarded.spec.schemaVersion,
        archetype: guarded.spec.archetype,
        presetId: effectivePresetId,
        channel,
        model: spec.model || null,
        payload: guarded.spec,
      })

      core.markFreshAfterGenerate(pathKey, scanResult.rootPath)

      runTrace.status = 'ok'
      const summary = core.buildDiagnosticSummary(runTrace)
      core.onLog({ event: 'prism-generate-done', ...summary })

      const syncPayload = await core.collectSyncMetadata()
      return Object.assign(
        {
          ok: true,
          lensId: 'briefing',
          channel,
          cacheHit: false,
          baseCacheHit: canReuseBase,
          briefing: savedBriefing,
          usage: usageRecord || realUsage,
          warnings: guarded.warnings,
          diagnosticRunId: runTrace.runId,
          diagnosticSummary: summary,
        },
        syncPayload,
      )
    } catch (error) {
      runTrace.status = 'error'
      runTrace.errorCode = String((error && error.code) || 'internal-error')
      runTrace.error = String((error && error.message) || error || '简报生成异常')
      runTrace.finishedAt = core.now()
      runTrace.durationMs = Math.max(0, runTrace.finishedAt - startedAt)
      core.pushStep(runTrace, 'generate-exception', 'error', runTrace.error)
      const summary = core.buildDiagnosticSummary(runTrace)
      core.onLog({ event: 'prism-generate-error', ...summary, error: runTrace.error.slice(0, 160) })
      return {
        ok: false,
        lensId: 'briefing',
        channel: runTrace.channel || '',
        errorCode: runTrace.errorCode,
        error: runTrace.error,
        usage: core.extractRealUsage(null),
        fallbackBriefing: existingBriefing,
        diagnosticRunId: runTrace.runId,
        diagnosticSummary: summary,
      }
    }
  }

  async function applyConfigOp(op, body, core) {
    if (op === 'listPresets') {
      return { ok: true, presets: await store.listPresets() }
    }
    if (op === 'savePreset') {
      const preset = await store.savePreset(body.preset || {})
      const bindPath = String(body.bindPath || '').trim()
      let boundConfig = null
      if (bindPath) {
        boundConfig = await store.saveFolderConfig(bindPath, { presetId: preset.id, customColumns: [] })
        const existingBriefing = await store.getCachedBriefing(bindPath).catch(() => null)
        const existingBase =
          typeof store.getCachedBase === 'function' ? await store.getCachedBase(bindPath).catch(() => null) : null
        if (
          existingBriefing &&
          existingBriefing.payload &&
          Array.isArray(existingBriefing.payload.sections) &&
          existingBriefing.payload.sections.length > 0
        ) {
          const presetKey = computePresetKey(preset.id, preset)
          if (typeof store.saveCachedSemantic === 'function') {
            await store.saveCachedSemantic(bindPath, {
              presetKey,
              fingerprint: existingBriefing.fingerprint,
              selectionHash: (existingBase && existingBase.selectionHash) || '',
              schemaVersion: existingBriefing.schemaVersion || 1,
              archetype: existingBriefing.archetype || 'custom',
              presetId: preset.id,
              channel: existingBriefing.channel || 'llm.stream',
              model: existingBriefing.model || null,
              headline: existingBriefing.payload.headline || '',
              stageLabel: existingBriefing.payload.stageLabel || '',
              sections: existingBriefing.payload.sections,
            })
          }
          await store.saveCachedBriefing(
            bindPath,
            Object.assign({}, existingBriefing, {
              presetId: preset.id,
            }),
          )
        }
      }
      const syncPayload = bindPath ? await core.collectSyncMetadata() : {}
      return Object.assign(
        {
          ok: true,
          preset,
          presets: await store.listPresets(),
        },
        bindPath ? Object.assign({ boundConfig }, syncPayload) : {},
      )
    }
    if (op === 'deletePreset') {
      const res = await store.deletePreset(body.id)
      return Object.assign({}, res, { presets: await store.listPresets() })
    }
    return null
  }

  return {
    id: 'briefing',
    getStateSlice,
    generate,
    applyConfigOp,
  }
}
