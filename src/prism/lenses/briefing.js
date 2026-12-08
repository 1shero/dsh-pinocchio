/**
 * Extracted Briefing Client Lens (`src/prism/lenses/briefing.js`):
 * Owns Layout B dual-column workbench view (`BriefingLensView`) and pure editorial
 * typography/accent helpers. Re-exported from `src/prism/canvas.js` for backward compatibility.
 *
 * Zero module-level mutable state.
 */
import { formatBytes } from '../../core/format.js'
import {
  DEFAULT_BRIEFING_LENS,
  PRISM_BUCKET_LABELS,
  PRISM_BUCKET_ORDER,
  normalizePrismClientKey,
  partitionTimelineBuckets,
} from '../state.js'

function joinAbsPath(rootPath, relPath) {
  const root = String(rootPath || '').replace(/[\\/]+$/, '')
  const rel = String(relPath || '').replace(/^[\\/]+/, '')
  if (!root) return rel
  if (!rel) return root
  const sep = root.includes('\\') && !root.includes('/') ? '\\' : '/'
  return root + sep + rel.split(/[\\/]+/).join(sep)
}

function baseLeaf(relOrAbs) {
  const parts = String(relOrAbs || '')
    .split(/[\\/]+/)
    .filter(Boolean)
  return parts[parts.length - 1] || String(relOrAbs || '')
}

function formatShortTime(ms) {
  const ts = Number(ms) || 0
  if (ts <= 0) return '—'
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return '—'
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function formatNewspaperDateline(ms) {
  const ts = Number(ms) || 0
  if (ts <= 0) return ''
  const d = new Date(ts)
  if (Number.isNaN(d.getTime())) return ''
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function formatBylineModelName(rawModel) {
  const clean = String(rawModel == null ? '' : rawModel).trim()
  if (!clean) return ''
  const parts = clean.split('::')
  return parts[parts.length - 1] || clean
}

function formatSpanLabel(earliestMs, latestMs) {
  const a = Number(earliestMs) || 0
  const b = Number(latestMs) || 0
  if (!a || !b) return '—'
  const days = Math.max(1, Math.round((b - a) / 86400000))
  return days <= 1 ? '1 天内' : `${days} 天跨度`
}

function splitMetricValueUnit(formatted) {
  const clean = String(formatted == null ? '' : formatted).trim()
  if (!clean || clean === '—') return { val: '—', unit: '' }
  const match = /^([0-9.,]+)\s*(.+)$/.exec(clean)
  if (!match) return { val: clean, unit: '' }
  return { val: match[1], unit: match[2] }
}

const BRIEFING_TONE_KEYS = Object.freeze(['sage', 'cerulean', 'mauve', 'ochre'])

export const PRISM_LEFT_COL_ACCENTS = Object.freeze(['#5D7E5A', '#5B89A6', '#8D6A71', '#C9A227'])

export const PRISM_RIGHT_GRP_ACCENTS = Object.freeze([
  Object.freeze({ bar: '#6F8F6B', guide: 'rgba(93, 126, 90, 0.28)' }),
  Object.freeze({ bar: '#4E7D9A', guide: 'rgba(91, 137, 166, 0.28)' }),
  Object.freeze({ bar: '#9B757D', guide: 'rgba(141, 106, 113, 0.28)' }),
  Object.freeze({ bar: '#B8973A', guide: 'rgba(184, 151, 58, 0.28)' }),
])

/**
 * Deterministic editorial headline splitter for Motif 4 (solid color block + trailing phrase
 * with matching thick underline). Splits on colons (`：`, `: `) and middle dots (` · `) when the
 * leading label is 2–15 chars, and on wider editorial breaks (`——`, `—`, `｜`, `，`, ` - `) when
 * 4–15 chars (trailing clause always >= 4 chars); otherwise returns `{ block: '', tail }`.
 */
export function splitEditorialHeadline(rawHeadline, opts = {}) {
  const clean = String(rawHeadline == null ? '' : rawHeadline).trim()
  if (!clean) return { block: '', tail: '' }
  const minColonBlock = Number.isFinite(opts.minColonBlock) ? opts.minColonBlock : 2
  const delims = [
    { d: '：', minBlock: minColonBlock },
    { d: ': ', minBlock: minColonBlock },
    { d: ' · ', minBlock: minColonBlock },
    { d: '——', minBlock: 4 },
    { d: '—', minBlock: 4 },
    { d: '｜', minBlock: 4 },
    { d: '，', minBlock: 4 },
    { d: ' - ', minBlock: 4 },
  ]
  for (const { d, minBlock } of delims) {
    const idx = clean.indexOf(d)
    if (idx >= minBlock && idx <= 15 && clean.length - (idx + d.length) >= 4) {
      return {
        block: clean.slice(0, idx).trim(),
        tail: clean.slice(idx + d.length).trim(),
      }
    }
  }
  return { block: '', tail: clean }
}

export function formatShortRelPath(relPath) {
  return baseLeaf(relPath)
}

export function splitRelDirAndLeaf(relPath) {
  const clean = String(relPath || '').replace(/\\/g, '/')
  const idx = clean.lastIndexOf('/')
  if (idx < 0) return { dir: '', leaf: clean }
  return { dir: clean.slice(0, idx + 1), leaf: clean.slice(idx + 1) }
}

export function splitBulletinLead(text) {
  const raw = String(text == null ? '' : text)
  const colonIdx = raw.indexOf('：')
  if (colonIdx > 0 && colonIdx <= 20) {
    return { lead: raw.slice(0, colonIdx + 1), rest: raw.slice(colonIdx + 1) }
  }
  const asciiColonIdx = raw.indexOf(': ')
  if (asciiColonIdx > 0 && asciiColonIdx <= 20) {
    return { lead: raw.slice(0, asciiColonIdx + 1), rest: raw.slice(asciiColonIdx + 1) }
  }
  const commaIdx = raw.indexOf('，')
  if (commaIdx > 0 && commaIdx <= 22) {
    return { lead: raw.slice(0, commaIdx + 1), rest: raw.slice(commaIdx + 1) }
  }
  return { lead: '', rest: raw }
}

export function createBriefingClientLens(deps = {}) {
  const h = deps.h
  const getState = deps.getState
  const prismClient = deps.prismClient
  const onPreviewFile = typeof deps.onPreviewFile === 'function' ? deps.onPreviewFile : () => {}
  const onOpenEntry = typeof deps.onOpenEntry === 'function' ? deps.onOpenEntry : () => {}
  const onContextMenu = typeof deps.onContextMenu === 'function' ? deps.onContextMenu : () => {}
  const drag = deps.drag || null

  function BriefingLensView(ctx) {
    const {
      win,
      winState,
      data,
      selectedRel,
      setSelectedRel,
      tlFilter,
      setTlFilter,
      expandedBuckets,
      toggleBucket,
      guideQuery,
      setGuideQuery,
      timelineScrollRef,
    } = ctx

    const rootPath = (data && data.rootPath) || win.path || ''
    const cached = data && data.cachedBriefing ? data.cachedBriefing : null
    const spec = cached && cached.payload ? cached.payload : null
    const stats = (data && data.stats) || { totalFiles: 0, totalDirs: 0, totalBytes: 0, earliestMs: 0, latestMs: 0 }
    const spectrum = Array.isArray(data && data.spectrum) ? data.spectrum : []
    const git = (data && data.git) || { present: false, branch: '', commits: [] }
    const buckets = partitionTimelineBuckets(data && data.timelineBuckets, {
      filter: tlFilter,
      expandedBuckets,
    })

    const makeFileEntry = (relPath, absPath, isDir = false, sizeBytes = 0, mtimeMs = 0) => ({
      path: absPath || joinAbsPath(rootPath, relPath),
      relPath,
      name: baseLeaf(relPath || absPath),
      dir: Boolean(isDir),
      size: Number(sizeBytes) || 0,
      mtime: Number(mtimeMs) || 0,
    })

    const bindFileInteractions = (entry, extraProps = {}) => {
      const absPath = entry.path
      return Object.assign(
        {
          draggable: true,
          onClick: (event) => {
            if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
            setSelectedRel(entry.relPath || absPath)
            if (!entry.dir) onPreviewFile(win.id, absPath)
          },
          onDoubleClick: (event) => {
            if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
            onOpenEntry(entry, win)
          },
          onContextMenu: (event) => {
            if (event) {
              if (typeof event.preventDefault === 'function') event.preventDefault()
              if (typeof event.stopPropagation === 'function') event.stopPropagation()
            }
            setSelectedRel(entry.relPath || absPath)
            onContextMenu(event, entry, win)
          },
          onDragStart: (event) => {
            if (drag && typeof drag.startPaths === 'function') {
              drag.startPaths(event, [absPath], { defaultMode: 'copy' })
            } else if (event && event.dataTransfer) {
              try {
                event.dataTransfer.setData('text/plain', absPath)
              } catch {
                /* ignore */
              }
            }
          },
        },
        extraProps,
      )
    }

    const scrollToBucket = (bucketKey) => {
      const container = timelineScrollRef && timelineScrollRef.current
      if (!container || typeof container.querySelector !== 'function') return
      const target = container.querySelector(`[data-prism-bucket="${bucketKey}"]`)
      if (target && typeof target.scrollIntoView === 'function') {
        target.scrollIntoView({ behavior: 'smooth', block: 'start' })
      }
    }

    const lastDiag = winState.lastDiagnostic || null
    const diagHint = lastDiag
      ? `通道: ${lastDiag.channel || '—'} · 模型: ${lastDiag.model || '—'} · 轮询: ${lastDiag.pollCount ?? '—'} · 事件: ${lastDiag.recordCount ?? '—'} · 错误码: ${lastDiag.errorCode || '—'}`
      : ''

    const hasSemanticSpec = Boolean(
      spec && (spec.headline || (Array.isArray(spec.sections) && spec.sections.length > 0)),
    )
    const presetMismatchNotice = Boolean(!winState.generateError && data && data.presetMismatch)

    const noticeBanner = winState.generateError
      ? h(
          'div',
          { className: 'prism-local-notice' },
          h(
            'div',
            null,
            h('div', { className: 'prism-local-notice-title' }, 'AI 简报生成失败（已保留本地视图与旧缓存）'),
            h('div', { className: 'prism-local-notice-desc' }, winState.generateError),
            diagHint ? h('div', { className: 'prism-local-notice-meta' }, diagHint) : null,
          ),
          h(
            'div',
            { className: 'prism-actions' },
            h(
              'button',
              {
                type: 'button',
                className: 'prism-action-btn',
                onClick: () => prismClient && prismClient.openSettings(win.id, 'diagnostics'),
              },
              '查看诊断',
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'prism-action-btn',
                onClick: () => prismClient && prismClient.openPreflight(win.id),
              },
              '调整预检树',
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'prism-action-btn primary',
                onClick: () => prismClient && prismClient.generateBriefing(win.id),
              },
              '重试',
            ),
          ),
        )
      : presetMismatchNotice
        ? h(
            'div',
            { className: 'prism-local-notice' },
            h(
              'div',
              null,
              h('div', { className: 'prism-local-notice-title' }, '语义预设已切换'),
              h(
                'div',
                { className: 'prism-local-notice-desc' },
                '语义预设已切换（时间线与核心文件导览已缓存复用，点击刷新仅重算语义概览）。',
              ),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'prism-action-btn primary',
                disabled: Boolean(winState.generating),
                onClick: () => prismClient && prismClient.generateBriefing(win.id),
              },
              winState.generating ? '生成中…' : '仅更新语义概览',
            ),
          )
        : !hasSemanticSpec
          ? h(
              'div',
              { className: 'prism-local-notice' },
              h(
                'div',
                null,
                h('div', { className: 'prism-local-notice-title' }, '当前为纯本地确定性视图'),
                h(
                  'div',
                  { className: 'prism-local-notice-desc' },
                  '尚未生成 AI 语义简报。本地统计、光谱分布与时间线已就绪，可随时确认预检树后生成。',
                ),
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'prism-action-btn primary',
                  onClick: () => prismClient && prismClient.openPreflight(win.id),
                },
                '打开预检树生成简报',
              ),
            )
          : null

    const bylineAuthor = (() => {
      const cfg = (data && data.config) || {}
      if (Array.isArray(cfg.customColumns) && cfg.customColumns.length >= 2) return '自定义栏目'
      const pid = cfg.presetId || (cached && cached.presetId) || 'auto'
      if (pid === 'auto') return '自由撰稿'
      if (String(pid).startsWith('custom-inline')) return '自定义栏目'
      const presets = (getState().prism && getState().prism.presets) || []
      const hit = presets.find((p) => p.id === pid)
      return hit ? hit.name : pid
    })()
    const bylineModel = formatBylineModelName(cached && cached.model)
    const datelineText = formatNewspaperDateline(cached && cached.updatedAt)
    const hasStaleChanges = Boolean(data && data.hasChanges)
    const headlineParts = hasSemanticSpec ? splitEditorialHeadline(spec.headline) : { block: '', tail: '' }

    const semanticCard = hasSemanticSpec
      ? h(
          'section',
          { className: 'prism-card prism-card-semantic' },
          h('span', { className: 'prism-ed-spine prism-brief-spine', 'aria-hidden': 'true' }, 'BRIEFING'),
          h(
            'div',
            { className: 'prism-headline-wrap' },
            h(
              'div',
              { className: 'prism-masthead-row' },
              h(
                'div',
                { className: 'prism-masthead-left' },
                h('span', { className: 'prism-ed-slash' }, spec.stageLabel || '目录简报'),
              ),
              h(
                'div',
                { className: 'prism-masthead-byline', 'data-prism-masthead-byline': '1' },
                h('span', { className: 'prism-byline-author' }, bylineAuthor),
                bylineModel ? h('span', { className: 'prism-byline-model' }, bylineModel) : null,
                hasStaleChanges
                  ? [
                      datelineText ? h('span', { key: 'dt', className: 'prism-byline-dateline' }, datelineText) : null,
                      h(
                        'button',
                        {
                          key: 'upd',
                          type: 'button',
                          className: 'prism-byline-update-btn',
                          'data-prism-action': 'refresh',
                          disabled: Boolean(winState.generating || winState.blockedReason),
                          title: '检测到目录有新文件变动，点击更新简报报道',
                          onClick: () => prismClient && prismClient.generateBriefing(win.id),
                        },
                        winState.generating ? '采编中…' : '更新报道',
                      ),
                    ]
                  : datelineText
                    ? h(
                        'span',
                        { className: 'prism-byline-dateline' },
                        datelineText,
                        ' ',
                        h('span', { className: 'prism-byline-fresh' }, '最新报道'),
                      )
                    : null,
              ),
            ),
            headlineParts.block
              ? h(
                  'h2',
                  {
                    className: 'prism-headline prism-m4-combo is-xl',
                    'data-prism-tone': 'cerulean',
                  },
                  h('span', { className: 'prism-m4-block' }, headlineParts.block),
                  h('span', { className: 'prism-m4-tail' }, headlineParts.tail),
                )
              : h(
                  'h2',
                  { className: 'prism-headline' },
                  h('span', { className: 'prism-hl-ribbon' }, headlineParts.tail || spec.headline),
                ),
          ),
          h(
            'div',
            { className: 'prism-sec-grid' },
            (spec.sections || []).map((sec, idx) => {
              const colAccent = PRISM_LEFT_COL_ACCENTS[idx % PRISM_LEFT_COL_ACCENTS.length]
              const toneKey = BRIEFING_TONE_KEYS[idx % BRIEFING_TONE_KEYS.length]
              return h(
                'div',
                {
                  key: sec.key || `sec-${idx}`,
                  className: 'prism-sec-box',
                  'data-prism-tone': toneKey,
                  style: { '--prism-col-accent': colAccent },
                },
                h(
                  'div',
                  { className: 'prism-sec-head' },
                  h('div', { className: 'prism-sec-title' }, sec.title),
                  sec.focusNote
                    ? h('div', { className: 'prism-sec-focus', title: sec.focusNote }, sec.focusNote)
                    : null,
                ),
                h(
                  'ul',
                  { className: 'prism-sec-list' },
                  (sec.items || []).map((item, itemIdx) => {
                    const { lead, rest } = splitBulletinLead(item.text)
                    return h(
                      'li',
                      { key: `item-${itemIdx}`, className: 'prism-sec-item' },
                      h('span', { className: 'prism-bulletin-dot', 'aria-hidden': 'true' }),
                      h(
                        'span',
                        { className: 'prism-sec-text' },
                        lead
                          ? h(
                              'strong',
                              { className: `prism-sec-lead ${itemIdx === 0 ? 'is-accent' : 'is-under'}` },
                              lead,
                            )
                          : null,
                        h('span', null, rest),
                        Array.isArray(item.evidencePaths) && item.evidencePaths.length > 0
                          ? h(
                              'span',
                              { className: 'prism-evidence-row' },
                              item.evidencePaths.map((relPath) => {
                                const entry = makeFileEntry(relPath)
                                const isSel = selectedRel === relPath
                                return h(
                                  'button',
                                  Object.assign(
                                    {
                                      key: relPath,
                                      type: 'button',
                                      className: 'prism-file-chip' + (isSel ? ' sel' : ''),
                                      title: entry.path,
                                    },
                                    bindFileInteractions(entry),
                                  ),
                                  formatShortRelPath(relPath),
                                )
                              }),
                            )
                          : null,
                      ),
                    )
                  }),
                ),
              )
            }),
          ),
        )
      : null

    const loadedGitCount = Math.max(
      Array.isArray(git.commits) ? git.commits.length : 0,
      Number(git.loadedCommitCount) || 0,
    )
    const canLoadMoreGit = Boolean(
      tlFilter === 'git' && git && git.present && git.hasMoreCommits && loadedGitCount < 200,
    )
    const loadingMoreGit = Boolean(winState && winState.loadingMoreGit)

    const timelineCard = h(
      'section',
      { className: 'prism-card prism-card-fill prism-card-timeline' },
      h(
        'div',
        { className: 'prism-card-head' },
        h(
          'div',
          { className: 'prism-card-title' },
          h(
            'span',
            { className: 'prism-m4-combo is-sm', 'data-prism-tone': 'cerulean' },
            h('span', { className: 'prism-m4-block' }, '演进时间线'),
            h('span', { className: 'prism-m4-tail' }, '多维文件变动'),
          ),
          h(
            'div',
            { className: 'prism-tl-anchors' },
            PRISM_BUCKET_ORDER.map((bk) =>
              h(
                'button',
                {
                  key: bk,
                  type: 'button',
                  className: 'prism-anchor-btn',
                  onClick: () => scrollToBucket(bk),
                },
                PRISM_BUCKET_LABELS[bk],
              ),
            ),
          ),
        ),
        h(
          'div',
          { className: 'prism-filter-tabs' },
          [
            ['all', '全部'],
            ['created', '新建'],
            ['modified', '修改'],
            ['git', 'Git'],
          ].map(([key, label]) =>
            h(
              'button',
              {
                key,
                type: 'button',
                className: tlFilter === key ? 'active' : undefined,
                onClick: () => setTlFilter(key),
              },
              label,
            ),
          ),
        ),
      ),
      h(
        'div',
        { className: 'prism-card-scroll', ref: timelineScrollRef },
        PRISM_BUCKET_ORDER.every((k) => buckets[k].totalCount === 0)
          ? h('div', { className: 'fm-note' }, '当前筛选条件下暂无变动记录')
          : PRISM_BUCKET_ORDER.map((bucketKey) => {
              const bucket = buckets[bucketKey]
              if (!bucket || bucket.totalCount === 0) return null
              const annotation =
                spec && spec.timelineAnnotations && spec.timelineAnnotations[bucketKey]
                  ? spec.timelineAnnotations[bucketKey]
                  : ''
              return h(
                'div',
                { key: bucketKey, className: 'prism-bucket', 'data-prism-bucket': bucketKey },
                h(
                  'div',
                  { className: 'prism-bucket-head' },
                  h(
                    'div',
                    { className: 'prism-bucket-title-wrap' },
                    h('span', { className: 'prism-bucket-title' }, bucket.label),
                    h('span', { className: 'prism-bucket-count' }, `${bucket.totalCount} 条`),
                  ),
                  annotation ? h('span', { className: 'prism-bucket-ai' }, annotation) : null,
                ),
                bucket.visibleItems.map((item) => {
                  if (item.eventKind === 'git') {
                    const hasDiff = item.diffAdded !== null || item.diffRemoved !== null
                    return h(
                      'div',
                      { key: item.id, className: 'prism-tl-row' },
                      h('span', { className: 'prism-kind-tag git' }, item.shortHash || 'GIT'),
                      h('span', { className: 'prism-tl-path', title: item.subject }, item.subject || '(无提交说明)'),
                      h('span', { className: 'prism-tl-meta' }, item.author || ''),
                      hasDiff
                        ? h(
                            'button',
                            {
                              type: 'button',
                              className: 'prism-diff-pill',
                              title: '在右侧预览面板查看 Git Diff',
                              onClick: (event) => {
                                if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                                if (prismClient) {
                                  prismClient.openGitDiff(win.id, rootPath, { commit: item.commitHash })
                                }
                              },
                            },
                            h('span', { className: 'prism-diff-add' }, `+${item.diffAdded || 0}`),
                            h('span', { className: 'prism-diff-del' }, `-${item.diffRemoved || 0}`),
                          )
                        : null,
                    )
                  }
                  const entry = makeFileEntry(item.relPath, item.absPath, false, item.sizeBytes, item.mtimeMs)
                  const isSel = selectedRel === item.relPath
                  const hasDiff = item.diffAdded !== null || item.diffRemoved !== null
                  return h(
                    'div',
                    Object.assign(
                      {
                        key: item.id,
                        className: 'prism-tl-row' + (isSel ? ' sel' : ''),
                        title: entry.path,
                      },
                      bindFileInteractions(entry),
                    ),
                    h(
                      'span',
                      { className: `prism-kind-tag ${item.eventKind === 'created' ? 'created' : 'modified'}` },
                      item.eventKind === 'created' ? '新建' : '修改',
                    ),
                    h('span', { className: 'prism-tl-path' }, item.relPath),
                    h(
                      'span',
                      { className: 'prism-tl-meta' },
                      `${formatBytes(item.sizeBytes)} · ${formatShortTime(item.mtimeMs)}`,
                    ),
                    hasDiff
                      ? h(
                          'button',
                          {
                            type: 'button',
                            className: 'prism-diff-pill',
                            title: '在右侧预览面板查看工作区 Diff',
                            onClick: (event) => {
                              if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
                              if (prismClient) {
                                prismClient.openGitDiff(win.id, rootPath, { relPath: item.relPath })
                              }
                            },
                          },
                          h('span', { className: 'prism-diff-add' }, `+${item.diffAdded || 0}`),
                          h('span', { className: 'prism-diff-del' }, `-${item.diffRemoved || 0}`),
                        )
                      : null,
                  )
                }),
                bucket.remainingCount > 0 || (bucket.expanded && bucket.totalCount > 10)
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'prism-fold-bar',
                        onClick: () => toggleBucket(bucketKey),
                      },
                      bucket.expanded ? '▴ 收起批量变动' : `▾ 展开其余 ${bucket.remainingCount} 条变动`,
                    )
                  : null,
              )
            }),
        canLoadMoreGit
          ? h(
              'button',
              {
                type: 'button',
                className: 'prism-fold-bar prism-tl-load-more-btn',
                'data-prism-action': 'load-more-git-commits',
                disabled: loadingMoreGit,
                onClick: () =>
                  prismClient &&
                  typeof prismClient.loadMoreGitCommits === 'function' &&
                  prismClient.loadMoreGitCommits(win.id, rootPath, { limit: 20 }),
              },
              loadingMoreGit ? '正在加载更早提交…' : `↓ 加载更早提交（+20 条 · 已加载 ${loadedGitCount} 条）`,
            )
          : null,
      ),
    )

    const bytesMetric = splitMetricValueUnit(formatBytes(stats.totalBytes || 0))
    const spanMetric = splitMetricValueUnit(formatSpanLabel(stats.earliestMs, stats.latestMs))

    const metricsCard = h(
      'section',
      { className: 'prism-metrics' },
      h(
        'div',
        { className: 'prism-metrics-head' },
        h('span', { className: 'prism-metrics-kicker' }, '目录体量与光谱'),
        git && git.present
          ? h(
              'span',
              { className: 'prism-git-badge', title: (git.commits && git.commits[0] && git.commits[0].subject) || '' },
              `${git.branch || 'HEAD'}`,
              git.commits && git.commits[0] ? ` · ${git.commits[0].shortHash}` : '',
            )
          : null,
      ),
      h(
        'div',
        { className: 'prism-kpi-row' },
        h(
          'span',
          { className: 'prism-kpi' },
          h('span', { className: 'prism-kpi-val' }, String(stats.totalFiles || 0)),
          h('span', { className: 'prism-kpi-lbl' }, '文件'),
        ),
        h(
          'span',
          { className: 'prism-kpi' },
          h('span', { className: 'prism-kpi-val' }, String(stats.totalDirs || 0)),
          h('span', { className: 'prism-kpi-lbl' }, '子目录'),
        ),
        h(
          'span',
          { className: 'prism-kpi' },
          h(
            'span',
            { className: 'prism-kpi-val' },
            bytesMetric.val,
            bytesMetric.unit ? h('span', { className: 'prism-kpi-unit' }, ` ${bytesMetric.unit}`) : null,
          ),
          h('span', { className: 'prism-kpi-lbl' }, '总大小'),
        ),
        h(
          'span',
          { className: 'prism-kpi' },
          h(
            'span',
            { className: 'prism-kpi-val' },
            spanMetric.val,
            spanMetric.unit ? h('span', { className: 'prism-kpi-unit' }, ` ${spanMetric.unit}`) : null,
          ),
          h('span', { className: 'prism-kpi-lbl' }, '活跃跨度'),
        ),
      ),
      spectrum.length > 0
        ? h(
            'div',
            { className: 'prism-spectrum-bar' },
            spectrum.map((seg) =>
              h('div', {
                key: seg.category,
                className: 'prism-spectrum-seg',
                style: {
                  width: `${Math.max(4, Math.round((seg.ratio || 0) * 100))}%`,
                  background: seg.color || '#5B89A6',
                },
                title: `${seg.label}: ${seg.count} 个 (${formatBytes(seg.bytes)})`,
              }),
            ),
          )
        : null,
      spectrum.length > 0
        ? h(
            'div',
            { className: 'prism-spectrum-legend' },
            spectrum.map((seg) =>
              h(
                'span',
                { key: seg.category, className: 'prism-legend-item' },
                h('span', { className: 'prism-legend-dot', style: { background: seg.color || '#5B89A6' } }),
                `${seg.label} ${seg.count}`,
              ),
            ),
          )
        : null,
    )

    const trimmedQuery = String(guideQuery || '')
      .trim()
      .toLowerCase()
    const fileGroups = spec && Array.isArray(spec.fileGroups) ? spec.fileGroups : []
    const filteredGroups = fileGroups
      .map((grp) => ({
        title: grp.title,
        files: (grp.files || []).filter(
          (f) => !trimmedQuery || `${f.path} ${f.role}`.toLowerCase().includes(trimmedQuery),
        ),
      }))
      .filter((grp) => grp.files.length > 0)

    const fileGuideCard = h(
      'section',
      { className: 'prism-card prism-card-fill prism-card-guide' },
      h(
        'div',
        { className: 'prism-card-head' },
        h(
          'div',
          { className: 'prism-card-title' },
          h(
            'span',
            { className: 'prism-m4-combo is-sm', 'data-prism-tone': 'mauve' },
            h('span', { className: 'prism-m4-block' }, '核心导览'),
            h('span', { className: 'prism-m4-tail' }, '按职能分组'),
          ),
        ),
        h('input', {
          type: 'text',
          className: 'prism-guide-search',
          placeholder: '本地过滤导览…',
          value: guideQuery,
          onChange: (event) => setGuideQuery(event && event.target ? event.target.value : ''),
        }),
      ),
      h(
        'div',
        { className: 'prism-card-scroll' },
        filteredGroups.length === 0
          ? h(
              'div',
              { className: 'fm-note' },
              spec ? '无匹配导览条目' : '生成简报后展示按职能分组的核心文件导览（路径均经本地实盘校验）',
            )
          : filteredGroups.map((grp, gIdx) => {
              const pal = PRISM_RIGHT_GRP_ACCENTS[gIdx % PRISM_RIGHT_GRP_ACCENTS.length]
              const toneKey = BRIEFING_TONE_KEYS[gIdx % BRIEFING_TONE_KEYS.length]
              return h(
                'div',
                {
                  key: `${grp.title}-${gIdx}`,
                  className: 'prism-fg-group',
                  'data-prism-tone': toneKey,
                  style: { '--prism-grp-accent': pal.bar, '--prism-grp-guide': pal.guide },
                },
                h(
                  'div',
                  { className: 'prism-fg-head' },
                  h('div', { className: 'prism-fg-title' }, h('span', { className: 'prism-fg-bar' }), grp.title),
                  h('span', { className: 'prism-fg-count' }, `${grp.files.length} 项`),
                ),
                h(
                  'div',
                  { className: 'prism-fg-list' },
                  grp.files.map((item) => {
                    const entry = makeFileEntry(item.path)
                    const isSel = selectedRel === item.path
                    const { dir, leaf } = splitRelDirAndLeaf(item.path)
                    return h(
                      'div',
                      Object.assign(
                        {
                          key: item.path,
                          className: 'prism-fg-item' + (isSel ? ' sel' : ''),
                          title: entry.path,
                        },
                        bindFileInteractions(entry),
                      ),
                      h(
                        'div',
                        { className: 'prism-fg-top' },
                        h('span', { className: 'prism-fg-name' }, leaf),
                        dir ? h('span', { className: 'prism-fg-dir' }, dir) : null,
                      ),
                      h('div', { className: 'prism-fg-role' }, item.role),
                    )
                  }),
                ),
              )
            }),
      ),
    )

    return h(
      'div',
      { className: 'prism-scroll is-workbench-b' },
      noticeBanner,
      h(
        'div',
        {
          key: `${normalizePrismClientKey((data && data.rootPath) || win.path || '')}|${win.prismLens || 'briefing'}`,
          className: 'prism-workbench-B' + (ctx.animateReveal ? ' prism-reveal' : ''),
        },
        h('div', { className: 'prism-col-stack is-left' }, semanticCard, timelineCard),
        h('div', { className: 'prism-col-stack is-right' }, metricsCard, fileGuideCard),
      ),
    )
  }

  return {
    descriptor: Object.assign({}, DEFAULT_BRIEFING_LENS, {
      render: BriefingLensView,
    }),
    renderCanvas: BriefingLensView,
  }
}
