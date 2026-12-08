/**
 * Non-intrusive top-right floating briefing progress toast for M9.8 Prism
 * (`src/prism/progress-modal.js`).
 *
 * Visually aligned with `.fm-file-op-card`: floats at top-right without blocking the
 * main Prism workbench, couples the bar to stage + processed file count, displays the
 * active document currently being extracted or read by the model, expands a flat
 * file-list drawer via the down-arrow chevron, holds for 5s on completion, and can
 * minimize into a circular SVG progress ring in the Prism canvas toolbar.
 *
 * Zero module-level mutable state.
 */
import { formatBytes } from '../core/format.js'
import { renderPrismChevronIcon, renderPrismCloseIcon, renderPrismMinimizeIcon } from './icons.js'

const FILE_STATUS_LABELS = Object.freeze({
  pending: { cls: 'pending', text: '排队中' },
  reading: { cls: 'reading', text: '读取中' },
  read: { cls: 'done', text: '已抽取' },
  staged: { cls: 'staged', text: '已入站' },
  'model-reading': { cls: 'model-reading', text: '模型读取中' },
  'model-read': { cls: 'done', text: '模型已读' },
  done: { cls: 'done', text: '已分析' },
  error: { cls: 'err', text: '跳过' },
})

const TIER_LABELS = Object.freeze({
  1: '全文',
  2: '富文档',
  3: '图片',
})

const STEP_CHIPS = Object.freeze([
  { id: 'scan', label: '1 扫描' },
  { id: 'read', label: '2 提取' },
  { id: 'model', label: '3 模型' },
  { id: 'save', label: '4 落盘' },
])

const GAZETTE_STEP_CHIPS = Object.freeze([
  { id: 'scout', label: '1 侦察' },
  { id: 'reporting', label: '2 采风' },
  { id: 'writing', label: '3 撰稿' },
  { id: 'reviewing', label: '4 终审' },
])

const STORY_MICRO_STEPS = Object.freeze([
  { id: 'reporting', label: '采风' },
  { id: 'writing', label: '撰稿' },
  { id: 'reviewing', label: '终审' },
  { id: 'done', label: '成稿' },
])

function storyMicroStepIndex(st) {
  if (!st || typeof st !== 'object') return 1
  if (st.status === 'done' || st.stage === 'done') return 4
  if (st.stage === 'reviewing' || st.stage === 'followup' || st.stage === 'rewriting') return 3
  if (st.stage === 'writing') return 2
  return 1
}

function storyRowPercent(st) {
  if (!st || typeof st !== 'object') return 15
  if (st.status === 'done' || st.stage === 'done') return 100
  if (Number.isFinite(Number(st.percent))) {
    return Math.max(5, Math.min(100, Math.round(Number(st.percent))))
  }
  const idx = storyMicroStepIndex(st)
  if (idx === 3) return Number(st.round) >= 2 ? 86 : 74
  if (idx === 2) return 52
  return 22
}

function stepIndexForStage(stage, done, isGazette = false) {
  if (done || stage === 'done') return 4
  if (isGazette) {
    if (
      stage === 'reviewing' ||
      stage === 'followup' ||
      stage === 'rewriting' ||
      stage === 'save' ||
      stage === 'guard'
    ) {
      return 4
    }
    if (stage === 'writing' || stage === 'model') return 3
    if (stage === 'reporting' || stage === 'read' || stage === 'stage') return 2
    return 1
  }
  if (stage === 'save' || stage === 'guard') return 4
  if (stage === 'model') return 3
  if (stage === 'stage' || stage === 'read') return 2
  return 1
}

export function createPrismProgressModal(deps = {}) {
  const h = deps.h
  const React = deps.React
  const getState = deps.getState
  const prismClient = deps.prismClient
  const icons = deps.icons || null
  const glyphFor = typeof deps.glyphFor === 'function' ? deps.glyphFor : null

  function PrismProgressModal(props) {
    const inline = Boolean(props && props.inline)
    const modal = getState().prismProgress
    const [nowTick, setNowTick] = React.useState(() => Date.now())
    const [expanded, setExpanded] = React.useState(false)

    const isVisible = Boolean(modal && modal.open && !modal.minimized)
    const isDone = Boolean(modal && (modal.status === 'done' || modal.stage === 'done'))
    React.useEffect(() => {
      if (!isVisible || isDone) return undefined
      setNowTick(Date.now())
      const timer = setInterval(() => setNowTick(Date.now()), 500)
      if (timer && typeof timer.unref === 'function') timer.unref()
      return () => clearInterval(timer)
    }, [isVisible, isDone, modal && modal.startedAt])

    if (!isVisible) return null

    const percent = isDone ? 100 : Math.max(0, Math.min(100, Math.round(Number(modal.percent) || 0)))
    const files = Array.isArray(modal.files) ? modal.files : []
    const storyStatuses = Array.isArray(modal.storyStatuses) ? modal.storyStatuses : []
    const isGazetteNewsroom = Boolean(modal.lensId === 'gazette' || storyStatuses.length > 0)
    const activeStepChips = isGazetteNewsroom ? GAZETTE_STEP_CHIPS : STEP_CHIPS
    const totalFiles = Math.max(files.length, Number(modal.totalFiles) || 0)
    const completedFiles = Math.min(totalFiles, Math.max(0, Number(modal.completedFiles) || 0))
    const endClock = isDone && modal.finishedAt ? Number(modal.finishedAt) : nowTick
    const elapsedSec = modal.startedAt ? Math.max(0, Math.floor((endClock - Number(modal.startedAt)) / 1000)) : 0
    const gitCommitsCount = Number(modal.gitCommitsCount) || 0
    const stepNum = stepIndexForStage(modal.stage, isDone, isGazetteNewsroom)
    const activeFile = modal.activeFile && typeof modal.activeFile === 'object' ? modal.activeFile : null
    const activeRelPath = activeFile && activeFile.relPath ? String(activeFile.relPath) : ''
    const activeTool = String(modal.activeTool || modal.stage || '')
    const activeAction = String(modal.activeAction || modal.stageLabel || '正在处理…')
    const canStopGazette = Boolean(
      !isDone &&
      isGazetteNewsroom &&
      modal.cancellable !== false &&
      prismClient &&
      typeof prismClient.cancelGazetteGenerate === 'function',
    )

    const stop = (event) => {
      if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
    }

    const renderFileGlyph = (absPath, relPath, name, sizeBytes, fallbackChar = '📄') => {
      const entry = {
        path: absPath || relPath || '',
        name: name || relPath || '',
        dir: false,
        size: Number(sizeBytes) || 0,
      }
      return h(
        'span',
        {
          className: 'prism-tree-glyph fm-glyph',
          ref: (el) => {
            if (!el || !icons || typeof icons.attachIcon !== 'function' || !absPath) return
            if (el.dataset && el.dataset.prismIconPath === absPath && el.querySelector && el.querySelector('img')) {
              return
            }
            if (el.dataset) el.dataset.prismIconPath = absPath
            icons.attachIcon(el, entry)
          },
        },
        glyphFor && entry.path ? glyphFor(entry) : fallbackChar,
      )
    }

    const doneStoryCount = storyStatuses.filter((s) => s && s.status === 'done').length
    const runningStoryCount = storyStatuses.filter((s) => s && s.status === 'running').length
    const stepMetaText = isDone
      ? `已完成 · ${totalFiles > 0 ? `${totalFiles}/${totalFiles} 个文件` : '已写入缓存'}`
      : isGazetteNewsroom && storyStatuses.length > 0
        ? `并行采编 · 已成稿 ${doneStoryCount}/${storyStatuses.length} 篇${runningStoryCount > 0 ? ` · ${runningStoryCount} 篇进行中` : ''}`
        : `步骤 ${stepNum}/4${totalFiles > 0 ? ` · ${completedFiles}/${totalFiles} 个文件` : ''}${modal.channel ? ` · ${modal.channel}` : ''}`

    const card = h(
      'div',
      {
        className: 'prism-float-card' + (inline ? ' is-inline' : '') + (isDone ? ' is-done' : ''),
        'data-prism-float-progress': inline ? '1' : undefined,
        onPointerDown: stop,
        onClick: stop,
      },
      h(
        'div',
        { className: 'prism-float-head' },
        isDone
          ? h('span', { className: 'prism-float-done-ico', 'aria-hidden': 'true' }, '✓')
          : h('span', { className: 'prism-float-spin', 'aria-hidden': 'true' }),
        h(
          'span',
          { className: 'prism-float-title', title: modal.stageLabel || '正在生成简报…' },
          modal.stageLabel || '正在生成简报…',
        ),
        h('span', { className: 'prism-float-pct' }, `${percent}%`),
        canStopGazette
          ? h(
              'button',
              {
                type: 'button',
                className: 'prism-progress-stop',
                'data-prism-action': 'cancel-generate',
                disabled: Boolean(modal.cancelling),
                title: '停止当前专属报道采编任务',
                onPointerDown: stop,
                onClick: (event) => {
                  stop(event)
                  if (!modal.cancelling && prismClient && prismClient.cancelGazetteGenerate) {
                    prismClient.cancelGazetteGenerate(modal.winId, modal.path)
                  }
                },
              },
              modal.cancelling ? '停止中…' : '⏹ 停止',
            )
          : null,
        h(
          'button',
          {
            type: 'button',
            className: 'prism-float-icon-btn',
            'data-prism-action': 'minimize-progress',
            title: isGazetteNewsroom ? '最小化并收入通知中心抽屉' : '最小化到工具栏进度环',
            'aria-label': isGazetteNewsroom ? '最小化并收入通知中心抽屉' : '最小化到工具栏进度环',
            onPointerDown: stop,
            onClick: (event) => {
              stop(event)
              if (prismClient && prismClient.minimizeProgress) prismClient.minimizeProgress()
            },
          },
          renderPrismMinimizeIcon(h),
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'prism-float-icon-btn',
            'data-prism-action': 'toggle-progress-files',
            'aria-expanded': expanded ? 'true' : 'false',
            title: expanded ? '收起详细文件列表' : '展开详细文件列表',
            'aria-label': expanded ? '收起详细文件列表' : '展开详细文件列表',
            onPointerDown: stop,
            onClick: (event) => {
              stop(event)
              setExpanded((prev) => !prev)
            },
          },
          renderPrismChevronIcon(h, expanded),
        ),
        !isGazetteNewsroom && isDone && prismClient && typeof prismClient.dismissProgress === 'function'
          ? h(
              'button',
              {
                type: 'button',
                className: 'prism-float-icon-btn',
                'data-prism-action': 'dismiss-progress',
                title: '关闭提示',
                'aria-label': '关闭提示',
                onPointerDown: stop,
                onClick: (event) => {
                  stop(event)
                  prismClient.dismissProgress()
                },
              },
              renderPrismCloseIcon(h),
            )
          : null,
      ),
      h(
        'div',
        {
          className: 'prism-float-track',
          role: 'progressbar',
          'aria-valuenow': percent,
          'aria-valuemin': 0,
          'aria-valuemax': 100,
        },
        h('div', { className: 'prism-float-fill', style: { width: `${percent}%` } }),
      ),
      h(
        'div',
        { className: 'prism-float-meta' },
        h('span', { className: 'prism-float-step-meta', title: stepMetaText }, stepMetaText),
        h('span', { className: 'prism-float-elapsed' }, `${elapsedSec}s`),
      ),
      h(
        'div',
        { className: 'prism-float-active-doc' + (isDone ? ' is-done' : '') },
        !isDone ? h('span', { className: 'prism-float-live-dot', 'aria-hidden': 'true' }) : null,
        activeFile
          ? renderFileGlyph(activeFile.absPath, activeFile.relPath, activeFile.name, 0)
          : h('span', { className: 'prism-float-doc-glyph', 'aria-hidden': 'true' }, isDone ? '✓' : '△'),
        h('span', { className: 'prism-float-active-text', title: activeAction }, activeAction),
        activeTool ? h('span', { className: 'prism-float-tool-tag' }, activeTool) : null,
      ),
      storyStatuses.length > 0
        ? h(
            'div',
            { className: 'prism-progress-stories-list', 'data-prism-story-statuses': '1' },
            storyStatuses.map((st, sIdx) => {
              const stCls =
                st && st.status === 'done' ? ' is-done' : st && st.status === 'error' ? ' is-err' : ' is-running'
              const maxRounds = Number(st && st.maxRounds) || 0
              const roundNum = Number(st && st.round) || 0
              const roundTxt =
                roundNum > 0 && st && st.status !== 'done' ? ` R${roundNum}${maxRounds > 0 ? `/${maxRounds}` : ''}` : ''
              const stepIdx = storyMicroStepIndex(st)
              const stPct = storyRowPercent(st)
              const storyTitle = (st && (st.headline || st.title)) || `稿件 ${sIdx + 1}`
              const storyElapsed =
                st && st.startedAt
                  ? Math.max(0, Math.floor(((Number(st.finishedAt) || endClock) - Number(st.startedAt)) / 1000))
                  : null
              return h(
                'div',
                {
                  key: (st && st.id) || `st-${sIdx}`,
                  className: `prism-story-row${stCls}`,
                  'data-prism-story-row': (st && st.id) || String(sIdx),
                  title: (st && (st.detail || storyTitle)) || '',
                },
                h(
                  'div',
                  { className: 'prism-story-row-head' },
                  h('span', { className: 'prism-story-slot' }, (st && st.slotLabel) || `稿件 ${sIdx + 1}`),
                  h('span', { className: 'prism-story-title', title: storyTitle }, storyTitle),
                  h(
                    'span',
                    { className: `prism-story-role${stCls}` },
                    `${(st && st.roleLabel) || '采编中'}${roundTxt}`,
                  ),
                  storyElapsed != null ? h('span', { className: 'prism-story-elapsed' }, `${storyElapsed}s`) : null,
                ),
                h(
                  'div',
                  { className: 'prism-story-bar-row' },
                  h(
                    'div',
                    { className: 'prism-story-steps' },
                    STORY_MICRO_STEPS.map((ms, mIdx) => {
                      const no = mIdx + 1
                      const mCls =
                        st && st.status === 'done'
                          ? 'is-done'
                          : no < stepIdx
                            ? 'is-done'
                            : no === stepIdx
                              ? 'is-active'
                              : ''
                      return h('span', { key: ms.id, className: `prism-story-step ${mCls}` }, ms.label)
                    }),
                  ),
                  h(
                    'div',
                    { className: 'prism-story-track' },
                    h('div', { className: `prism-story-fill${stCls}`, style: { width: `${stPct}%` } }),
                  ),
                ),
                st && st.detail ? h('div', { className: 'prism-story-detail', title: st.detail }, st.detail) : null,
              )
            }),
          )
        : null,
      expanded
        ? h(
            'div',
            { className: 'prism-float-drawer' },
            h(
              'div',
              { className: 'prism-float-step-strip' },
              activeStepChips.map((chip, idx) => {
                const chipNo = idx + 1
                const cls = isDone || chipNo < stepNum ? 'is-done' : chipNo === stepNum ? 'is-active' : ''
                return h('span', { key: chip.id, className: `prism-float-step-chip ${cls}` }, chip.label)
              }),
            ),
            h(
              'div',
              { className: 'prism-float-drawer-head' },
              h('span', null, `已纳入分析的文件 (${files.length})`),
              h(
                'div',
                { className: 'prism-float-drawer-badges' },
                modal.model ? h('span', { className: 'prism-float-mini-pill' }, modal.model) : null,
                gitCommitsCount > 0 ? h('span', { className: 'prism-float-mini-pill' }, `⎇ ${gitCommitsCount}`) : null,
                Number(modal.outputChars) > 0
                  ? h('span', { className: 'prism-float-mini-pill' }, `${modal.outputChars} 字`)
                  : null,
              ),
            ),
            h(
              'div',
              { className: 'prism-float-files-list' },
              files.length === 0
                ? h('div', { className: 'fm-note' }, '正在扫描目录结构与白名单文件…')
                : files.map((file) => {
                    const st = FILE_STATUS_LABELS[file.status] || FILE_STATUS_LABELS.pending
                    const isActiveRow = Boolean(
                      activeRelPath && activeRelPath === file.relPath && !isDone && st.cls !== 'done',
                    )
                    return h(
                      'div',
                      {
                        key: file.relPath,
                        className: 'prism-float-file-row' + (isActiveRow ? ' is-active' : ''),
                      },
                      renderFileGlyph(file.absPath, file.relPath, file.name, file.sizeBytes),
                      h('span', { className: 'tree-name', title: file.relPath }, file.relPath),
                      h('span', { className: 'tree-badge recent' }, TIER_LABELS[file.tier] || `T${file.tier || 1}`),
                      h('span', { className: `prism-prog-status is-${st.cls}` }, st.text),
                      h('span', { className: 'tree-stat' }, formatBytes(file.sizeBytes || 0)),
                    )
                  }),
            ),
          )
        : null,
    )
    if (inline) return card
    return h(
      'div',
      {
        className: 'prism-float-ops',
        'data-prism-float-progress': '1',
        role: 'status',
        'aria-live': 'polite',
      },
      card,
    )
  }

  return { PrismProgressModal }
}
