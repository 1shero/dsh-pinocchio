// Pure presets, model tiers, prompt starter templates, path placeholders, and
// human-readable summary helpers for the 2-Step Toaster Wizard & Manager Console (v4).
// Zero module-level mutable state.

export const WIZARD_MODEL_TIERS = Object.freeze([
  Object.freeze({
    id: 'flash',
    icon: '⚡',
    title: '极速省流',
    badge: '默认推荐',
    desc: '自动选用 Flash 模型 + 极低开销，适合日常文档总结、翻译与快速整理。',
    engine: 'agent',
    model: '',
    effort: '',
  }),
  Object.freeze({
    id: 'pro',
    icon: '🧠',
    title: '深度思考',
    badge: '高质量',
    desc: '启用更强推理档位，适合长论文精读、代码评审与多文件对比综合分析。',
    engine: 'agent',
    model: '',
    effort: 'high',
  }),
  Object.freeze({
    id: 'llm',
    icon: '🪶',
    title: '轻量直调',
    badge: '超快纯文本',
    desc: '跳过 Agent 工具直接单轮调用轻量模型，毫秒级返回纯文本或通知摘要。',
    engine: 'llm',
    model: '',
    effort: '',
  }),
])

export const WIZARD_PATH_PLACEHOLDERS = Object.freeze([
  Object.freeze({
    token: '{{workspace_dir}}',
    label: '🏠 当前工作区根目录',
    hint: '保存在当前打开的工作区文件夹下',
    insertSuffix: '/Toaster',
  }),
  Object.freeze({
    token: '{{source_dir}}',
    label: '📂 原文件同目录',
    hint: '保存在输入文件所在的同一个文件夹下',
    insertSuffix: '/已整理',
  }),
  Object.freeze({
    token: '{{parent_dir}}',
    label: '⬆️ 原文件上级文件夹',
    hint: '保存在输入文件所在文件夹的上一级目录中',
    insertSuffix: '/输出',
  }),
])

export const WIZARD_PROMPT_TEMPLATES = Object.freeze([
  // ---- File-triggered templates ----
  Object.freeze({
    id: 'tpl-paper-summary',
    inputMode: 'file',
    deliveryMode: 'file',
    icon: '📄',
    color: '#f59e0b',
    name: '论文总结',
    tag: '学术阅读',
    desc: '提炼动机、方法创新、核心实验数据与局限性',
    extensions: '.pdf,.md,.txt,.docx,.pptx',
    outputFilenameTemplate: '{{stem}}.summary.md',
    prompt: [
      '请仔细阅读提供的论文或文档，并编写一份结构清晰、信息高密度的 Markdown 深度总结：',
      '1. **基本信息**：标题、作者、一句话核心结论',
      '2. **研究动机与痛点**：现有方法不足与本文目标',
      '3. **核心方法与创新**：关键设计思路与直觉解释',
      '4. **主要实验与数据**：核心指标、基线对比与消融结论',
      '5. **局限与启发**：局限性及值得延伸的方向',
    ].join('\n'),
  }),
  Object.freeze({
    id: 'tpl-meeting-notes',
    inputMode: 'file',
    deliveryMode: 'file',
    icon: '📝',
    color: '#38bdf8',
    name: '会议纪要整理',
    tag: '效率办公',
    desc: '从记录稿中提取决议、待办负责人与截止时间',
    extensions: '.md,.txt,.docx,.pdf',
    outputFilenameTemplate: '{{stem}}.纪要.md',
    prompt: [
      '请将提供的会议记录整理为标准 Markdown 会议纪要：',
      '- **会议主题与核心结论**（3 条以内）',
      '- **关键讨论要点**（按议题分组）',
      '- **Action Items 待办清单**（表格：事项 | 负责人 | 截止时间 | 状态）',
      '- **待确认风险与下步安排**',
    ].join('\n'),
  }),
  Object.freeze({
    id: 'tpl-bilingual-translate',
    inputMode: 'file',
    deliveryMode: 'file',
    icon: '🌐',
    color: '#34d399',
    name: '中英双语精译',
    tag: '翻译润色',
    desc: '保留专业术语与排版，输出流畅的中文精译稿',
    extensions: '.md,.txt,.pdf,.docx,.html',
    outputFilenameTemplate: '{{stem}}.zh.md',
    prompt: [
      '请将输入文档精准翻译为自然流畅的简体中文 Markdown：',
      '- 保留原有标题层级、列表、公式与代码块结构；',
      '- 专有名词与核心术语首次出现时用括号保留英文原文；',
      '- 译文追求信达雅，避免生硬机翻腔。',
    ].join('\n'),
  }),
  Object.freeze({
    id: 'tpl-code-review',
    inputMode: 'file',
    deliveryMode: 'file',
    icon: '🔍',
    color: '#a78bfa',
    name: '代码审查笔记',
    tag: '工程开发',
    desc: '排查边界缺陷、性能隐患与可维护性建议',
    extensions: '.js,.ts,.tsx,.py,.go,.rs,.java,.md',
    outputFilenameTemplate: '{{stem}}.review.md',
    prompt: [
      '请对提供的代码文件进行结构化审查，输出 Markdown 审查报告：',
      '1. **高风险缺陷 / 边界问题**（指出行号或函数名与修复建议）',
      '2. **安全性与资源泄漏隐患**',
      '3. **性能与架构可维护性建议**',
      '4. **总体评分与优先修改清单**',
    ].join('\n'),
  }),
  Object.freeze({
    id: 'tpl-file-alert',
    inputMode: 'file',
    deliveryMode: 'notification',
    icon: '🔔',
    color: '#fb7185',
    name: '新文件速览提醒',
    tag: '仅发通知',
    desc: '不生成额外文件，直接弹出 3 句话核心速览通知',
    extensions: '.pdf,.md,.txt,.docx,.csv,.json',
    outputFilenameTemplate: '{{stem}}.summary.md',
    prompt: [
      '请用 3 条极简 Markdown 要点概括这个新文件的核心内容、关键数字以及是否需要我立即处理。',
      '控制在 150 字以内，便于在通知栏一眼读完。',
    ].join('\n'),
  }),
  // ---- Event-triggered templates ----
  Object.freeze({
    id: 'tpl-daily-brief',
    inputMode: 'event',
    deliveryMode: 'notification',
    icon: '☀️',
    color: '#f59e0b',
    name: '每日早报简讯',
    tag: '每日一次',
    desc: '每天首次打开桌面时整理关注主题并推送简讯',
    triggerKind: 'daily-open',
    intervalMinutes: 0,
    prompt: [
      '请为我生成今日简洁的 Markdown 工作晨报（包含今日日期、建议聚焦的 3 个重点方向与一条简短提醒）。',
      '风格精炼克制，控制在 200 字以内。',
    ].join('\n'),
  }),
  Object.freeze({
    id: 'tpl-periodic-watch',
    inputMode: 'event',
    deliveryMode: 'notification',
    icon: '📡',
    color: '#22d3ee',
    name: '定时巡检提醒',
    tag: '定时运行',
    desc: '按设定间隔巡检重点信息，无更新时自动静默',
    triggerKind: 'interval',
    intervalMinutes: 60,
    prompt: [
      '请检查当前重点任务或目标来源是否有值得关注的新进展。',
      '如有重要更新，请输出精炼 Markdown 摘要并附带关键链接；若没有任何新变化，请仅回复 [NO_UPDATE]。',
    ].join('\n'),
  }),
  Object.freeze({
    id: 'tpl-weekly-report',
    inputMode: 'event',
    deliveryMode: 'file',
    icon: '📊',
    color: '#34d399',
    name: '一键工作报告',
    tag: '点击生成文件',
    desc: '手动点击后生成结构化 Markdown 阶段汇报文档',
    triggerKind: 'manual',
    intervalMinutes: 0,
    outputFilenameTemplate: '工作汇报_{{date}}.md',
    prompt: [
      '请根据当前工作上下文生成一份结构清晰的 Markdown 阶段工作报告：',
      '1. 本阶段核心产出',
      '2. 关键进展与数据亮点',
      '3. 风险阻塞与下阶段计划',
    ].join('\n'),
  }),
])

export function createInitialWizardDraft(options = {}) {
  const mode = options.inputMode === 'event' ? 'event' : 'file'
  const firstTpl = WIZARD_PROMPT_TEMPLATES.find((t) => t.inputMode === mode) || WIZARD_PROMPT_TEMPLATES[0]
  return {
    name: firstTpl ? firstTpl.name : '论文精读助手',
    icon: (firstTpl && firstTpl.icon) || '📄',
    color: (firstTpl && firstTpl.color) || '#f59e0b',
    description: (firstTpl && firstTpl.desc) || '',
    inputMode: mode,
    trigger: {
      kind: mode === 'event' && firstTpl && firstTpl.triggerKind ? firstTpl.triggerKind : 'manual',
      dailyOnOpen: Boolean(mode === 'event' && firstTpl && firstTpl.triggerKind === 'daily-open'),
      intervalMinutes: (firstTpl && firstTpl.intervalMinutes) || 60,
      cooldownMinutes: 15,
      paused: false,
    },
    modelTier: 'flash',
    engine: 'agent',
    model: '',
    effort: '',
    prompt: (firstTpl && firstTpl.prompt) || '',
    deliveryMode: mode === 'event' ? (firstTpl && firstTpl.deliveryMode) || 'notification' : 'file',
    outputMode: mode === 'event' && (!firstTpl || firstTpl.deliveryMode === 'notification') ? 'tray' : 'store',
    outputDir: '',
    managedOutputDir: true,
    storeDir: '',
    toastEnabled: true,
    muted: false,
    batchMode: (firstTpl && firstTpl.batchMode) || 'per-file',
    extensionsText: (firstTpl && firstTpl.extensions) || '',
    outputFilenameTemplate: (firstTpl && firstTpl.outputFilenameTemplate) || '{{stem}}.summary.md',
    mergedFilenameTemplate: '{{folder_or_toaster}}_{{date}}.summary.md',
    railPinned: true,
    pinned: true,
    topbarPinned: false,
    placeInWorkspace: true,
  }
}

export function applyModelTier(draft, tierId) {
  const tier = WIZARD_MODEL_TIERS.find((t) => t.id === tierId) || WIZARD_MODEL_TIERS[0]
  return Object.assign({}, draft, {
    modelTier: tier.id,
    engine: tier.engine,
    model: tier.model,
    effort: tier.effort,
  })
}

export function inferModelTier(toaster) {
  if (!toaster || typeof toaster !== 'object') return 'flash'
  if (toaster.engine === 'code') return 'code'
  if (toaster.engine === 'llm') return 'llm'
  if (toaster.effort === 'high' || toaster.effort === 'xhigh') return 'pro'
  return 'flash'
}

export function isAbsoluteLikePath(rawPath) {
  const s = String(rawPath || '').trim()
  return /^[A-Za-z]:[\\/]/.test(s) || s.startsWith('/') || s.startsWith('\\\\')
}

function joinPreviewPath(base, sub) {
  const cleanBase = String(base || '').replace(/[\\/]+$/, '')
  const cleanSub = String(sub || '').replace(/^[\\/]+/, '')
  if (!cleanBase) return cleanSub
  if (!cleanSub) return cleanBase
  const sep = cleanBase.includes('\\') && !cleanBase.includes('/') ? '\\' : '/'
  return cleanBase + sep + cleanSub.replace(/[\\/]+/g, sep)
}

export function explainStorePath(rawStoreDir, context = {}) {
  const raw = String(rawStoreDir || '').trim()
  const wsPath = String((context && context.workspacePath) || '').trim()
  if (!raw) {
    const safeName = String((context && context.toasterName) || '').trim()
    const managedRel = safeName ? `面包机工作区/${safeName}` : '面包机工作区'
    return {
      kind: 'managed',
      summary: managedRel,
      preview: managedRel,
      detail: '未指定自定义目录时，将存放在专属的面包机托管工作区内。',
    }
  }
  if (/^\{\{workspace_dir\}\}/i.test(raw)) {
    const rest = raw.replace(/^\{\{workspace_dir\}\}[\\/]*/i, '')
    return {
      kind: 'placeholder',
      summary: rest ? `当前工作区根目录 / ${rest}` : '当前工作区根目录',
      preview: wsPath ? joinPreviewPath(wsPath, rest) : rest ? `（当前打开的工作区）/${rest}` : '（当前打开的工作区）',
      detail: '相对当前工作区动态定位：切换工作区后会自动存到对应工作区目录下。',
    }
  }
  if (/^\{\{source_dir\}\}/i.test(raw)) {
    const rest = raw.replace(/^\{\{source_dir\}\}[\\/]*/i, '')
    return {
      kind: 'placeholder',
      summary: rest ? `原文件同目录 / ${rest}` : '原文件同目录',
      preview: rest ? `（输入文件所在目录）/${rest}` : '（输入文件所在目录）',
      detail: '跟随输入文件位置：产物会直接保存到原文件所在文件夹附近。',
    }
  }
  if (/^\{\{parent_dir\}\}/i.test(raw)) {
    const rest = raw.replace(/^\{\{parent_dir\}\}[\\/]*/i, '')
    return {
      kind: 'placeholder',
      summary: rest ? `原文件上级目录 / ${rest}` : '原文件上级目录',
      preview: rest ? `（输入文件上级目录）/${rest}` : '（输入文件上级目录）',
      detail: '跟随输入文件的上一级文件夹保存，适合做同级「输出」目录。',
    }
  }
  if (isAbsoluteLikePath(raw)) {
    return {
      kind: 'fixed',
      summary: raw,
      preview: raw,
      detail: '固定文件夹路径：无论从哪里拖入文件，产出都会直接写入这个文件夹。',
    }
  }
  return {
    kind: 'relative',
    summary: `当前工作区根目录 / ${raw}`,
    preview: wsPath ? joinPreviewPath(wsPath, raw) : `（当前打开的工作区）/${raw}`,
    detail: `相对路径会保存在「当前打开的工作区根目录」下的 ${raw} 文件夹内；如需固定位置请点右侧「选择文件夹…」。`,
  }
}

export function describePathTemplate(rawStoreDir) {
  return explainStorePath(rawStoreDir).summary
}

export function buildWizardSummary(draft) {
  const d = draft && typeof draft === 'object' ? draft : {}
  const triggerText =
    d.inputMode === 'event'
      ? d.trigger && d.trigger.kind === 'daily-open'
        ? '每天首次打开桌面时自动运行'
        : d.trigger && d.trigger.kind === 'interval'
          ? `每隔 ${Math.max(5, Number(d.trigger.intervalMinutes) || 60)} 分钟定时自动运行`
          : '点击卡片或顶栏胶囊时立即触发'
      : d.batchMode === 'merged'
        ? '拖入多个文件或文件夹时合并为一份总分析'
        : '拖入文件（或拖到已绑定监听的文件夹）时逐个处理'

  const tier = WIZARD_MODEL_TIERS.find((t) => t.id === (d.modelTier || inferModelTier(d))) || WIZARD_MODEL_TIERS[0]
  const modelText = `${tier.icon} ${tier.title}` + (d.model ? `（${d.model}）` : '')

  const outDir = String(d.outputDir || d.storeDir || '').trim()
  const safeName = String(d.name || '').trim() || '未命名面包机'
  const outLabel = outDir ? describePathTemplate(outDir) : `面包机工作区/${safeName}`
  const deliveryText =
    d.deliveryMode === 'notification'
      ? `仅发送 Markdown 通知${d.toastEnabled !== false ? '并弹出桌面提示' : '（静默记录，不弹窗）'}`
      : d.deliveryMode === 'hybrid'
        ? `直接写入产出目录「${outLabel}」并发送 Markdown 通知`
        : `直接写入产出目录「${outLabel}」`

  return {
    triggerText,
    modelText,
    deliveryText,
  }
}

export function draftToToasterPayload(draft) {
  const d = draft && typeof draft === 'object' ? draft : {}
  const exts = String(d.extensionsText || '')
    .split(/[\s,;，；]+/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => (s.startsWith('.') ? s : '.' + s))
  const isEvent = d.inputMode === 'event'
  const trigKind = isEvent && d.trigger ? d.trigger.kind || 'manual' : 'manual'
  const customOutDir = String(d.outputDir !== undefined ? d.outputDir : d.storeDir || '').trim()
  const managed = customOutDir ? Boolean(d.managedOutputDir) : true
  const railPin = d.railPinned !== undefined ? Boolean(d.railPinned) : Boolean(d.pinned)
  const rawCode = d.code && typeof d.code === 'object' ? d.code : {}
  const codeMode =
    rawCode.mode === 'script-only' || rawCode.mode === 'pre-script' || rawCode.mode === 'post-script'
      ? rawCode.mode
      : 'none'
  const codeRuntime = rawCode.runtime === 'python' || rawCode.runtime === 'pwsh' ? rawCode.runtime : 'node'
  return {
    name: String(d.name || '').trim() || '未命名面包机',
    icon: String(d.icon || '🍞').trim() || '🍞',
    color: d.color || '#f59e0b',
    description: String(d.description || '').trim(),
    inputMode: isEvent ? 'event' : 'file',
    engine: d.engine === 'llm' ? 'llm' : d.engine === 'code' ? 'code' : 'agent',
    model: String(d.model || '').trim(),
    effort: String(d.effort || '').trim(),
    permission: typeof d.permission === 'string' ? d.permission.trim() : '',
    useSourceWorkspaceCwd: Boolean(d.useSourceWorkspaceCwd),
    prompt: String(d.prompt || ''),
    code: {
      mode: codeMode,
      runtime: codeRuntime,
      entry: typeof rawCode.entry === 'string' ? rawCode.entry.trim() : '',
      script: typeof rawCode.script === 'string' ? rawCode.script : '',
    },
    deliveryMode: d.deliveryMode === 'notification' ? 'notification' : d.deliveryMode === 'hybrid' ? 'hybrid' : 'file',
    outputMode: d.deliveryMode === 'notification' ? 'tray' : 'store',
    outputDir: customOutDir,
    managedOutputDir: managed,
    storeDir: customOutDir,
    toastEnabled: d.toastEnabled !== false,
    muted: Boolean(d.muted),
    batchMode: d.batchMode === 'merged' ? 'merged' : 'per-file',
    fileFilter: {
      extensions: exts,
      excludeGlobs: Array.isArray(d.excludeGlobs) ? d.excludeGlobs.slice() : [],
      maxSizeMb:
        Number.isFinite(Number(d.maxSizeMb)) && Number(d.maxSizeMb) > 0 ? Math.round(Number(d.maxSizeMb)) : 100,
    },
    outputFilenameTemplate: String(d.outputFilenameTemplate || '').trim() || '{{stem}}.summary.md',
    mergedFilenameTemplate:
      String(d.mergedFilenameTemplate || '').trim() || '{{folder_or_toaster}}_{{date}}.summary.md',
    trigger: {
      kind: trigKind,
      dailyOnOpen: trigKind === 'daily-open',
      intervalMinutes:
        trigKind === 'interval' ? Math.max(5, Math.floor(Number(d.trigger && d.trigger.intervalMinutes) || 60)) : 0,
      cooldownMinutes: (() => {
        const raw = Number(d.trigger && d.trigger.cooldownMinutes)
        return Number.isFinite(raw) ? Math.max(0, Math.floor(raw)) : 15
      })(),
      paused: Boolean(d.trigger && d.trigger.paused),
    },
    railPinned: railPin,
    pinned: railPin,
    topbarPinned: Boolean(d.topbarPinned),
  }
}
