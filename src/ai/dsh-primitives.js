// Runtime adapter for native DeepSeek Harness UI primitives (`@deepseek-ai/dsh-client-ui-primitives`)
// and `#dsw-icon-<glyph>-<weight>` document icon sprite, with lightweight fallbacks for
// standalone/test environments where the host package is not mounted.
//
// Ported/adapted from deepseek-harness (commit 4b399c39):
//   - packages/client/ui-primitives/src/icons/index.tsx
//   - packages/client/ui-chat/src/client/chat/ChatGroupSeat.tsx
//   - packages/client/ui-chat/src/client/chat/RunningWhaleTail.tsx
//   - packages/client/ui-conversation/src/client/skeleton/InputBar.tsx
//   - packages/client/ui-tool/src/client/tool/models/primitive-labels.ts
// Copyright (c) DeepSeek — MIT. See THIRD_PARTY_NOTICES.md.

const RUNNING_WHALE_REST_PATH =
  'M8.844 13.742C8.967 12.328 8.45 10.4 8.45 9.65C8.45 8.94 8.88 8.43 9.6 8.43C11.285 8.43 12.106 8.281 12.685 8.104C13.71 7.791 14.585 6.768 15.055 5.945C15.137 5.803 14.99 5.641 14.829 5.671C13.829 5.86 12.828 5.376 11.827 4.978C10.659 4.514 9.491 4.707 8.935 4.876C8.805 4.915 8.658 4.819 8.636 4.686C8.468 3.643 7.405 2.615 5.498 2.238C4.54 2.048 3.748 1.574 3.347 1.202C3.252 1.113 3.088 1.125 3.03 1.242C2.628 2.059 2.168 3.82 5.248 6.115C5.82 6.494 6.31 6.785 6.574 7.637C6.72 8.104 6.157 9.168 6.061 9.368C5.157 11.27 5.089 12.19 4.926 13.742'

const SEND_ARROW_PATH =
  'M8.3125 0.980183C8.66767 1.0531 8.97902 1.20418 9.2627 1.43233C9.48724 1.61297 9.73029 1.85793 9.97949 2.10714L14.707 6.83468L13.293 8.24874L9 3.95577V15.0417H7V3.95577L2.70703 8.24874L1.29297 6.83468L6.02051 2.10714C6.26971 1.85793 6.51277 1.61297 6.7373 1.43233C6.97662 1.23986 7.28445 1.04402 7.6875 0.980183C7.8973 0.947006 8.1031 0.95516 8.3125 0.980183Z'

/** Map icon glyph name -> `@deepseek-ai/dsh-client-ui-primitives` export base name. */
export const GLYPH_EXPORT_BASES = Object.freeze({
  'think-outline': 'IconThinkOutline',
  'browse-outline': 'IconBrowseOutline',
  'search-outline': 'IconSearchOutline',
  'edit-outline': 'IconEditOutline',
  'api-outline': 'IconApiOutline',
  'code-outline': 'IconCodeOutline',
  'globe-outline': 'IconGlobeOutline',
  'agent-preset-outline': 'IconAgentPresetOutline',
  'plan-outline': 'IconPlanOutline',
  'question-outline': 'IconQuestionOutline',
  sparkle: 'IconSparkle',
  'context-injection-outline': 'IconContextInjectionOutline',
  'chevron-down-outline': 'IconChevronDownOutline',
  'chevron-up-outline': 'IconChevronUpOutline',
  'chevron-right-outline': 'IconChevronRightOutline',
  'copy-outline': 'IconCopyOutline',
  'check-outline': 'IconCheckOutline',
  'checklist-outline': 'IconChecklistOutline',
  'branch-outline': 'IconBranchOutline',
  'database-outline': 'IconDatabaseOutline',
  'queue-outline': 'IconQueueOutline',
  'trash-outline': 'IconTrashOutline',
  'send-outline': 'IconSendOutline',
  'close-outline': 'IconCloseOutline',
  'stop-fill': 'IconStopFill',
  'plus-outline': 'IconPlusOutline',
  'warning-outline': 'IconWarningOutline',
  'paperclip-outline': 'IconPaperclipOutline',
  'goal-outline': 'IconGoalOutline',
  'paper-plane-outline': 'IconPaperPlaneOutline',
  'compact-outline': 'IconCompactOutline',
  'download-outline': 'IconDownloadOutline',
  'deliver-doc-outline': 'IconDeliverDoc',
  'folder-open-outline': 'IconFolderOpenOutline',
  'folder-close': 'IconFolderClose',
  'right-up-outline': 'IconRightUpOutline',
  'wrap-fill': 'IconWrapFill',
  'nowrap-fill': 'IconNowrapFill',
  'refresh-outline': 'IconRefreshOutline',
  'loading-outline': 'IconLoadingOutline',
  'users-outline': 'IconUsersOutline',
  'clock-outline': 'IconClockOutline',
  'play-outline': 'IconPlayOutline',
  'cordis-plugin-outline': 'IconCordisPluginOutline',
  'cursor-outline': 'IconCursorOutline',
})

/** Native `PROCESS_ICONS` glyph table from ChatGroupSeat.tsx. */
export const ACTIVITY_GLYPHS = Object.freeze({
  thinking: 'think-outline',
  read: 'browse-outline',
  readImage: 'browse-outline',
  search: 'search-outline',
  edit: 'edit-outline',
  write: 'edit-outline',
  commands: 'api-outline',
  code: 'code-outline',
  webSearch: 'globe-outline',
  webFetch: 'browse-outline',
  subagents: 'agent-preset-outline',
  plan: 'plan-outline',
  questions: 'question-outline',
  tools: 'sparkle',
  context: 'context-injection-outline',
})

/** Localized Chinese labels matching native `ui-tool` `primitive-labels.ts`. */
export const CODE_TOOLBAR_LABELS = Object.freeze({
  codeLabel: '代码块',
  wrapLabel: '自动换行',
  unwrapLabel: '取消自动换行',
})

export const IMAGE_LIGHTBOX_LABELS = Object.freeze({
  dialog: '查看原图',
  close: '关闭预览',
})

export const MARKDOWN_LABELS = Object.freeze({
  code: Object.freeze({
    copyLabel: '复制',
    copiedLabel: '已复制',
    toolbarLabels: CODE_TOOLBAR_LABELS,
  }),
  footnotes: '脚注',
})

export const DIFF_BLOCK_LABELS = Object.freeze({
  codeLabel: '代码',
  wrapLabel: '自动换行',
  unwrapLabel: '取消自动换行',
  copy: '复制',
  copied: '已复制',
  collapseAria: '收起差异',
  expandAria: (count) => '展开其余 ' + count + ' 行差异',
  collapse: '收起',
  expand: (count) => '… 其余 ' + count + ' 行',
})

export const TERMINAL_BLOCK_LABELS = Object.freeze({
  commandLine: (line) => '命令第 ' + line + ' 行',
  signal: (signal) => '信号 ' + signal,
  exitCode: (code) => '退出码 ' + code,
  noExitCode: '未正常退出',
  running: '运行中',
  failed: '失败',
  done: '已完成',
  copy: '复制',
  copied: '已复制',
  noOutput: '无输出',
  collapseAria: '收起输出',
  collapse: '收起',
  expandAria: (count) => '展开其余 ' + count + ' 行输出',
  expand: (count) => '… 其余 ' + count + ' 行',
})

export const READ_BLOCK_LABELS = Object.freeze({
  codeLabel: '代码',
  wrapLabel: '自动换行',
  unwrapLabel: '取消自动换行',
  window: (shown, total) => '显示 ' + shown + ' / ' + total + ' 行',
  copy: '复制',
  copied: '已复制',
  collapseAria: '收起内容',
  expandAria: (count) => '展开其余 ' + count + ' 行',
  collapse: '收起',
  expand: (count) => '… 其余 ' + count + ' 行',
})

export const SEARCH_BLOCK_LABELS = Object.freeze({
  pathsSummary: (shown, total, truncated) =>
    truncated ? '显示 ' + shown + ' / 共 ' + total + ' 个路径' : shown + ' 个路径',
  matchesSummary: (shown, total, files, truncated) =>
    truncated
      ? '显示 ' + shown + ' / 共 ' + total + ' 处匹配 · ' + files + ' 个文件'
      : shown + ' 处匹配 · ' + files + ' 个文件',
  copy: '复制',
  copied: '已复制',
  noResults: '无结果',
  collapseAria: '收起结果',
  expandAria: (count) => '展开其余 ' + count + ' 行结果',
  collapse: '收起',
  expand: (count) => '… 其余 ' + count + ' 行',
})

export const WEB_BLOCK_LABELS = Object.freeze({
  noResults: '未找到结果',
  sourcesTruncated: '来源列表已截断',
  http: 'HTTP',
  contentTruncated: '内容已截断',
  markdown: MARKDOWN_LABELS,
})

/** Resolve native glyph name for a process activity category. */
export function activityGlyph(activity) {
  return ACTIVITY_GLYPHS[String(activity || '')] || 'think-outline'
}

/** Resolve native glyph name for a tool call (name takes precedence over generic variant). */
export function toolGlyph(variant, toolName) {
  const name = String(toolName || '')
  if (name === 'present' || name === 'document_convert' || name === 'office_convert') return 'deliver-doc-outline'
  if (
    name === 'read' ||
    name === 'read_image' ||
    name === 'readImage' ||
    name === 'web_fetch' ||
    name === 'webFetch' ||
    name === 'document_render' ||
    name === 'office_render'
  ) {
    return 'browse-outline'
  }
  if (name === 'web_search' || name === 'webSearch') return 'globe-outline'
  if (name === 'grep' || name === 'glob' || name.endsWith('_inspect') || name.startsWith('cordis_inspect_')) {
    return 'search-outline'
  }
  if (
    name === 'write' ||
    name === 'edit' ||
    name === 'apply_patch' ||
    name === 'document_recalculate' ||
    name === 'office_recalculate'
  ) {
    return 'edit-outline'
  }
  if (
    name === 'bash' ||
    name === 'pwsh' ||
    name === 'shell' ||
    name === 'terminal' ||
    name === 'exec_command' ||
    name === 'write_stdin' ||
    name.startsWith('terminal_')
  ) {
    return 'api-outline'
  }
  if (name === 'run_code' || name === 'cua_run_code' || name === 'code') return 'code-outline'
  if (name === 'cua') return 'cursor-outline'
  if (
    name === 'subagent' ||
    name === 'subagent_fork' ||
    name === 'list_subagent_models' ||
    name === 'spawn_teammate' ||
    name === 'list_agents' ||
    name === 'send_message' ||
    name === 'session_send_message' ||
    name === 'interrupt_agent' ||
    name === 'wait_agent'
  ) {
    return 'users-outline'
  }
  if (name.startsWith('schedule_')) return 'clock-outline'
  if (name.endsWith('_goal')) return 'goal-outline'
  if (name.startsWith('cordis_')) return 'cordis-plugin-outline'
  if (name.startsWith('job_') || name.startsWith('team_task_')) return 'checklist-outline'
  if (name === 'workflow' || name === 'ralph' || name === 'enter_worktree' || name === 'create_worktree') {
    return 'branch-outline'
  }
  if (name === 'todo_write') {
    return 'plan-outline'
  }
  if (name === 'ask_user_question' || name === 'request_user_input') return 'question-outline'
  switch (String(variant || '')) {
    case 'read':
      return 'browse-outline'
    case 'write':
    case 'edit':
      return 'edit-outline'
    case 'bash':
      return 'api-outline'
    case 'code':
      return 'code-outline'
    case 'search':
      return 'search-outline'
    default:
      return 'sparkle'
  }
}

/** Build the runtime-reusing DSH primitives kit for one plugin instance. */
export function createDshPrimitives(deps) {
  const h = deps.h
  const ui = deps.uiPrimitives && typeof deps.uiPrimitives === 'object' ? deps.uiPrimitives : null

  function nativeIconComponent(glyph, weight) {
    if (!ui) return null
    const base = GLYPH_EXPORT_BASES[glyph]
    if (!base) return null
    const suffix = weight === 'medium' ? 'Medium' : 'Regular'
    const candidate = ui[base + suffix]
    return typeof candidate === 'function' ? candidate : null
  }

  /**
   * Render one native DSH icon: prefers the live component exported by
   * `@deepseek-ai/dsh-client-ui-primitives`, otherwise references the live
   * `#dsw-icon-<glyph>-<weight>` `<symbol>` in the host document sprite.
   */
  function Icon(props) {
    const glyph = String((props && props.glyph) || 'sparkle')
    const weight = props && props.weight === 'medium' ? 'medium' : 'regular'
    const size = Number(props && props.size) > 0 ? Number(props.size) : 14
    const className = props && props.className ? props.className : undefined
    const Native = nativeIconComponent(glyph, weight)
    if (Native) {
      return h(Native, { size, className })
    }
    const id = 'dsw-icon-' + glyph + '-' + weight
    return h(
      'svg',
      {
        width: size,
        height: size,
        className,
        'data-icon': id,
        'aria-hidden': 'true',
      },
      h('use', { href: '#' + id }),
    )
  }

  function renderIcon(glyph, size = 14, className, weight = 'regular') {
    return Icon({ glyph, size, className, weight })
  }

  function activityIcon(activity, size = 14, className) {
    return renderIcon(activityGlyph(activity), size, className)
  }

  function toolIcon(variant, toolName, size = 14, className) {
    return renderIcon(toolGlyph(variant, toolName), size, className)
  }

  /** Native TextShimmer when mounted in DSH, lightweight CSS fallback otherwise. */
  function TextShimmer(props) {
    if (ui && typeof ui.TextShimmer === 'function') {
      return h(
        ui.TextShimmer,
        {
          active: props.active === true,
          className: props.className,
          contentClassName: props.contentClassName,
        },
        props.children,
      )
    }
    const active = props.active === true
    const cls = [props.className || '', active ? 'fm-ai-shimmer-active' : ''].filter(Boolean).join(' ')
    return h('span', { className: cls || undefined, 'data-shimmer': active ? '' : undefined }, props.children)
  }

  /** Native StateDot when mounted in DSH, clean dot/spinner fallback otherwise. */
  function StateDot(props) {
    const state = String((props && props.state) || 'idle')
    const size = props && props.size
    const className = props && props.className
    if (ui && typeof ui.StateDot === 'function') {
      return h(ui.StateDot, { state, size, className, appearance: props && props.appearance })
    }
    const edge = Number(size) > 0 ? Number(size) : state === 'ongoing' ? 14 : 10
    return h('span', {
      className: ['fm-ai-state-dot', className || ''].filter(Boolean).join(' '),
      'data-state': state,
      style: { width: edge + 'px', height: edge + 'px' },
      'aria-hidden': 'true',
    })
  }

  /** Native RunningWhaleTail SVG icon from ui-chat RunningWhaleTail.tsx. */
  function RunningWhaleTail(props) {
    const className = ['fm-ai-running-whale', (props && props.className) || ''].filter(Boolean).join(' ')
    return h(
      'span',
      { className, 'aria-hidden': 'true' },
      h(
        'svg',
        { width: '100%', height: '100%', viewBox: '0 0 16 16', fill: 'none' },
        h('path', { d: RUNNING_WHALE_REST_PATH, stroke: 'currentColor', strokeWidth: 1.15 }),
      ),
    )
  }

  /** Native composer action icons (exact geometry from ui-conversation InputBar.tsx). */
  function SendArrowIcon(props) {
    const size = Number(props && props.size) > 0 ? Number(props.size) : 16
    return h(
      'svg',
      { viewBox: '0 0 16 16', width: size, height: size, 'aria-hidden': 'true' },
      h('path', { d: SEND_ARROW_PATH, fill: 'currentColor' }),
    )
  }

  function StopSquareIcon(props) {
    const size = Number(props && props.size) > 0 ? Number(props.size) : 16
    return h(
      'svg',
      { viewBox: '0 0 16 16', width: size, height: size, 'aria-hidden': 'true' },
      h('rect', { x: 3, y: 3, width: 10, height: 10, rx: 3, fill: 'currentColor' }),
    )
  }

  function SendingSpinnerIcon(props) {
    const size = Number(props && props.size) > 0 ? Number(props.size) : 16
    return h(
      'svg',
      { className: 'fm-cmd-sending-spinner', viewBox: '0 0 16 16', width: size, height: size, 'aria-hidden': 'true' },
      h('circle', { cx: 8, cy: 8, r: 6, fill: 'none', stroke: 'currentColor', strokeOpacity: 0.35, strokeWidth: 2 }),
      h('path', {
        d: 'M8 2a6 6 0 0 1 6 6',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 2,
        strokeLinecap: 'round',
      }),
    )
  }

  return {
    hasNativePrimitives: Boolean(ui),
    native: ui,
    DisclosureRow: ui && typeof ui.DisclosureRow === 'function' ? ui.DisclosureRow : null,
    DiffBlock: ui && typeof ui.DiffBlock === 'function' ? ui.DiffBlock : null,
    diffTotals: ui && typeof ui.diffTotals === 'function' ? ui.diffTotals : null,
    TerminalBlock: ui && typeof ui.TerminalBlock === 'function' ? ui.TerminalBlock : null,
    ReadBlock: ui && typeof ui.ReadBlock === 'function' ? ui.ReadBlock : null,
    SearchBlock: ui && typeof ui.SearchBlock === 'function' ? ui.SearchBlock : null,
    WebBlock: ui && typeof ui.WebBlock === 'function' ? ui.WebBlock : null,
    CodeBlock: ui && typeof ui.CodeBlock === 'function' ? ui.CodeBlock : null,
    ImageLightbox: ui && typeof ui.ImageLightbox === 'function' ? ui.ImageLightbox : null,
    FileTypeIcon: ui && typeof ui.FileTypeIcon === 'function' ? ui.FileTypeIcon : null,
    fileExtension: ui && typeof ui.fileExtension === 'function' ? ui.fileExtension : null,
    LinkIconMedium: ui && typeof ui.LinkIconMedium === 'function' ? ui.LinkIconMedium : null,
    LinkIconRegular: ui && typeof ui.LinkIconRegular === 'function' ? ui.LinkIconRegular : null,
    classifyLinkPath: ui && typeof ui.classifyLinkPath === 'function' ? ui.classifyLinkPath : null,
    InlineEditor: ui && typeof ui.InlineEditor === 'function' ? ui.InlineEditor : null,
    Tooltip: ui && typeof ui.Tooltip === 'function' ? ui.Tooltip : null,
    Icon,
    renderIcon,
    activityIcon,
    toolIcon,
    TextShimmer,
    StateDot,
    RunningWhaleTail,
    SendArrowIcon,
    StopSquareIcon,
    SendingSpinnerIcon,
    CODE_TOOLBAR_LABELS,
    IMAGE_LIGHTBOX_LABELS,
    MARKDOWN_LABELS,
    DIFF_BLOCK_LABELS,
    TERMINAL_BLOCK_LABELS,
    READ_BLOCK_LABELS,
    SEARCH_BLOCK_LABELS,
    WEB_BLOCK_LABELS,
  }
}

/** Shared display badge renderer for primary turns (`#N`) vs non-primary pills (`插话` / `子智能体` / `后台任务`). */
export function renderTurnBadge(h, item, { fallbackTurn = 0, turnClassName = 'fm-ai-timeline-turn' } = {}) {
  if (item && item.displayBadgeKind && item.displayBadgeKind !== 'turn') {
    const kind = String(item.displayBadgeKind)
    const label = String(
      item.displayBadgeLabel || (kind === 'steer' ? '插话' : kind === 'job' ? '后台任务' : '子智能体'),
    )
    return h('span', { className: `fm-ai-timeline-badge is-${kind}`, 'data-turn-badge': kind }, label)
  }
  const n =
    Number(item && item.displayTurn) > 0
      ? Number(item.displayTurn)
      : Number(fallbackTurn) > 0
        ? Number(fallbackTurn)
        : Number(item && item.turn) || 0
  return h('span', { className: turnClassName }, `#${n}`)
}
