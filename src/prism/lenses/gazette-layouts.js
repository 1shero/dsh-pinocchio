/**
 * Seven tailored publication layout shells for Gazette ("专属报道") V2:
 * 1. `feature`   — NYT Feature / Guardian Long Read (68ch essay + ear pulse + sub-columns)
 * 2. `economist` — The Economist (high-density analytical grid + #E3120B red rules & flush tags)
 * 3. `sciam`     — Scientific American (visual-anchored science magazine + mechanism/limitation callouts)
 * 4. `3b1b`      — 3Blue1Brown Chalkboard Theater (no news briefs, full-width step flow + appendix lessons)
 * 5. `engblog`   — Stripe / Cloudflare Engineering Blog (tech deep-dive + TOC/meta rail + related posts)
 * 6. `nature`    — Nature Communications / News & Views (Subject Strapline + Standfirst + 2-col body + In Brief + bottom references)
 * 7. `poster`    — BetterPoster 2.0 (3-zone horizontal roadshow board, massive highlighted punchline, visual ammo, file dock, no news briefs)
 *
 * Pure rendering helpers — zero module-level mutable state.
 */
import { splitEditorialHeadline } from './briefing.js'
import { normalizeStoryBlocks } from './gazette-rich.js'

const ECONOMIST_RED = '#E3120B'

function renderEditorialHeadline(
  h,
  rawHeadline,
  { tag = 'h2', className = 'gazette-lead-headline', tone = 'cerulean', size = 'is-lg', key } = {},
) {
  const clean = String(rawHeadline || '').trim()
  const parts = splitEditorialHeadline(clean)
  if (parts.block) {
    return h(
      tag,
      {
        key,
        className: `${className} prism-m4-combo ${size}`,
        'data-prism-tone': tone,
      },
      h('span', { className: 'prism-m4-block' }, parts.block),
      h('span', { className: 'prism-m4-tail' }, parts.tail),
    )
  }
  return h(tag, { key, className }, clean)
}

function renderWaistOverlapHeadline(
  h,
  rawHeadline,
  {
    tag = 'h2',
    className = 'gazette-lead-headline',
    num = '01',
    waistTag = 'Deep',
    tone = 'mauve',
    isHero = false,
    key,
  } = {},
) {
  const clean = String(rawHeadline || '').trim()
  const parts = splitEditorialHeadline(clean)
  return h(
    'div',
    { key, className: `prism-m2-lockup${isHero ? ' is-hero' : ''}`, 'data-prism-tone': tone },
    h(
      'span',
      { className: 'prism-m2-num-wrap' },
      h('span', { className: 'prism-m2-num' }, num),
      h('span', { className: 'prism-m2-waist-tag' }, waistTag),
    ),
    h(
      tag,
      { className: `${className} prism-m2-lines` },
      parts.block
        ? [
            h('span', { key: 'b', className: 'prism-m2-line-block' }, parts.block),
            h('span', { key: 't', className: 'prism-m2-line-ink' }, parts.tail),
          ]
        : clean.length <= 16
          ? h('span', { className: 'prism-m2-line-block' }, clean)
          : h('span', { className: 'prism-m2-line-ink' }, clean),
    ),
  )
}

function renderBracketColumnHeadline(
  h,
  rawHeadline,
  { num = '01', shoulder = 'Keyword', tone = 'cerulean', className = 'gazette-col-headline', key } = {},
) {
  return h(
    'div',
    { key, className: 'prism-m1-lockup', 'data-prism-tone': tone },
    h(
      'span',
      { className: 'prism-m1-num-wrap' },
      h('span', { className: 'prism-m1-shoulder' }, shoulder),
      h('span', { className: 'prism-m1-num' }, num),
    ),
    h('h3', { className: `${className} prism-m1-bracket-box` }, String(rawHeadline || '').trim()),
  )
}

function defaultBaseName(p) {
  const parts = String(p || '')
    .split(/[\\/]+/)
    .filter(Boolean)
  return parts[parts.length - 1] || String(p || '')
}

function joinFullPath(rootPath, relPath) {
  const root = String(rootPath || '').replace(/[\\/]+$/, '')
  const rel = String(relPath || '').replace(/^[\\/]+/, '')
  if (!root) return rel
  if (!rel) return root
  const sep = root.includes('\\') ? '\\' : '/'
  return `${root}${sep}${rel.replace(/[\\/]+/g, sep)}`
}

function renderHighlightedPunchline(h, text, highlights = []) {
  const source = String(text || '').trim()
  if (!source) return ''
  const terms = (Array.isArray(highlights) ? highlights : [])
    .map((s) => String(s || '').trim())
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)
  if (terms.length === 0) return source

  const escaped = terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const re = new RegExp(`(${escaped.join('|')})`, 'gi')
  const parts = source.split(re)
  return parts.map((part, idx) => {
    if (!part) return null
    const matched = terms.some((t) => t.toLowerCase() === part.toLowerCase())
    return matched ? h('mark', { key: `mk-${idx}`, className: 'gazette-poster-mark' }, part) : part
  })
}

function renderReferencesList(h, references, { win, rootPath, onPreviewFile }) {
  const list = Array.isArray(references) ? references.filter((r) => r && r.path) : []
  if (list.length === 0) return null
  return h(
    'section',
    { className: 'gazette-references', 'data-gazette-references': '1' },
    h('div', { className: 'gazette-ref-heading' }, 'REFERENCES · 参考文献与本地溯源'),
    h(
      'ol',
      { className: 'gazette-ref-list' },
      list.map((ref, idx) => {
        const num = ref.index || idx + 1
        return h(
          'li',
          { key: `ref-${num}-${ref.path}`, className: 'gazette-ref-item', 'data-gazette-ref-index': String(num) },
          h('span', { className: 'gazette-ref-num' }, `[${num}]`),
          h(
            'button',
            {
              type: 'button',
              className: 'gazette-ref-link',
              title: ref.path,
              onClick: () => onPreviewFile(win.id, joinFullPath(rootPath, ref.path)),
            },
            ref.label || defaultBaseName(ref.path),
          ),
          h('span', { className: 'gazette-ref-file' }, defaultBaseName(ref.path)),
        )
      }),
    ),
  )
}

function isSafeRelativeNotePath(src) {
  const s = String(src || '').trim()
  if (!s || s.includes('\0') || s.includes(':')) return false
  if (s.startsWith('/') || s.startsWith('\\') || /^[a-zA-Z]:/.test(s)) return false
  if (s.split(/[\\/]+/).includes('..')) return false
  return s.includes('/') || /^[^/\s]+\.[a-z][a-z0-9]{0,7}$/i.test(s)
}

function renderEditorialNotes(h, story, { win, rootPath, onPreviewFile, prismClient }) {
  const notes = story && story.editorialNotes && typeof story.editorialNotes === 'object' ? story.editorialNotes : null
  const fc = story && story.factCheckNotes && typeof story.factCheckNotes === 'object' ? story.factCheckNotes : null
  if (!notes && !fc) return null
  const sources = Array.isArray(notes && notes.investigatedSources)
    ? notes.investigatedSources.filter((s) => {
        const clean = String(s || '').trim()
        return Boolean(clean && !clean.includes('\0') && !clean.split(/[\\/]+/).includes('..'))
      })
    : []
  const history = Array.isArray(notes && notes.revisionHistory) ? notes.revisionHistory.filter(Boolean) : []
  const rounds = Math.max(0, Math.round(Number(notes && notes.rounds) || 0))
  const verdictLabel =
    notes && notes.verdict === 'approve'
      ? '终审通过'
      : notes && notes.verdict === 'revise'
        ? '精修定稿'
        : notes && notes.verdict === 'fast'
          ? '快编直出'
          : ''
  const fcVerdictLabel = fc
    ? fc.verdict === 'approve'
      ? '事实核查通过'
      : fc.verdict === 'revise'
        ? '事实核查待复核'
        : fc.verdict === 'degraded'
          ? '事实核查降级'
          : ''
    : ''
  const fcClaims = Array.isArray(fc && fc.checkedClaims) ? fc.checkedClaims.filter((c) => c && c.claim) : []
  const fcResolved = Array.isArray(fc && fc.resolvedBlockers) ? fc.resolvedBlockers.filter(Boolean) : []
  const fcWarnings = Array.isArray(fc && fc.warnings) ? fc.warnings.filter(Boolean) : []

  return h(
    'details',
    { className: 'gazette-editorial-notes', 'data-gazette-editorial-notes': '1' },
    h(
      'summary',
      { className: 'gazette-editorial-notes-summary' },
      h('span', { className: 'gazette-editorial-notes-title' }, '采访底稿与主编审稿手记'),
      fcVerdictLabel
        ? h(
            'span',
            {
              className: 'gazette-editorial-notes-pill' + (fc.verdict === 'approve' ? ' is-fact-ok' : ' is-warn'),
              'data-gazette-factcheck-pill': fc.verdict || 'approve',
            },
            fcVerdictLabel,
          )
        : null,
      rounds > 0 ? h('span', { className: 'gazette-editorial-notes-pill' }, `经 ${rounds} 轮终审`) : null,
      verdictLabel ? h('span', { className: 'gazette-editorial-notes-pill is-verdict' }, verdictLabel) : null,
      notes && notes.degradedNotice
        ? h('span', { className: 'gazette-editorial-notes-pill is-warn' }, '采风降级')
        : null,
    ),
    h(
      'div',
      { className: 'gazette-editorial-notes-body' },
      fc
        ? h(
            'div',
            { className: 'gazette-factcheck-box', 'data-gazette-factcheck-notes': '1' },
            h(
              'div',
              { className: 'gazette-factcheck-head' },
              h('strong', null, '独立事实核查结论（Fact-Checker）'),
              fc.rounds > 0 ? h('span', { className: 'gazette-editorial-notes-pill' }, `${fc.rounds} 轮核查`) : null,
            ),
            fc.summary ? h('div', { className: 'gazette-editorial-notes-row' }, h('span', null, fc.summary)) : null,
            fcResolved.length > 0
              ? h(
                  'div',
                  { className: 'gazette-factcheck-resolved' },
                  h('span', { className: 'gazette-editorial-notes-src-label' }, '审校期间已修正硬伤：'),
                  h(
                    'ul',
                    { className: 'gazette-editorial-notes-history' },
                    fcResolved.map((item, idx) => h('li', { key: `fcr-${idx}` }, item)),
                  ),
                )
              : null,
            fcClaims.length > 0
              ? h(
                  'ul',
                  { className: 'gazette-factcheck-claims' },
                  fcClaims.slice(0, 8).map((c, idx) => {
                    const icon = c.status === 'refuted' ? '✗' : c.status === 'corrected' ? '✎' : '✓'
                    return h(
                      'li',
                      { key: `fcc-${idx}`, className: `gazette-factcheck-claim is-${c.status || 'verified'}` },
                      h('span', { className: 'gazette-factcheck-mark' }, icon),
                      h('span', null, c.claim),
                      c.source ? h('code', { className: 'gazette-inline-code' }, c.source) : null,
                    )
                  }),
                )
              : null,
            fcWarnings.length > 0
              ? h(
                  'div',
                  { className: 'gazette-editorial-notes-row is-warn' },
                  h('strong', null, '核查提醒：'),
                  h('span', null, fcWarnings.join('；')),
                )
              : null,
          )
        : null,
      notes && notes.centralQuestion
        ? h(
            'div',
            { className: 'gazette-editorial-notes-row' },
            h('strong', null, '核心问题：'),
            h('span', null, notes.centralQuestion),
          )
        : null,
      notes && notes.coreTension
        ? h(
            'div',
            { className: 'gazette-editorial-notes-row' },
            h('strong', null, '核心张力：'),
            h('span', null, notes.coreTension),
          )
        : null,
      notes && notes.revisionSummary
        ? h(
            'div',
            { className: 'gazette-editorial-notes-row' },
            h('strong', null, '主编评语：'),
            h('span', null, notes.revisionSummary),
          )
        : null,
      notes && notes.degradedNotice
        ? h(
            'div',
            { className: 'gazette-editorial-notes-row is-warn' },
            h('strong', null, '采编说明：'),
            h('span', null, notes.degradedNotice),
          )
        : null,
      history.length > 0
        ? h(
            'ul',
            { className: 'gazette-editorial-notes-history' },
            history.map((item, idx) => h('li', { key: `rh-${idx}` }, item)),
          )
        : null,
      sources.length > 0
        ? h(
            'div',
            { className: 'gazette-editorial-notes-sources' },
            h('span', { className: 'gazette-editorial-notes-src-label' }, '调阅来源：'),
            sources.map((src, sIdx) => {
              const isCommitSha = /^[0-9a-f]{7,40}$/i.test(src)
              if (isCommitSha) {
                return h(
                  'button',
                  {
                    key: `src-${sIdx}`,
                    type: 'button',
                    className: 'gazette-evidence-chip is-commit',
                    title: `查看提交 ${src.slice(0, 7)} Diff`,
                    onClick: () =>
                      prismClient &&
                      typeof prismClient.openGitDiff === 'function' &&
                      prismClient.openGitDiff(win.id, rootPath, { commit: src }),
                  },
                  `commit ${src.slice(0, 7)}`,
                )
              }
              if (isSafeRelativeNotePath(src)) {
                return h(
                  'button',
                  {
                    key: `src-${sIdx}`,
                    type: 'button',
                    className: 'gazette-evidence-chip',
                    title: `预览：${src}`,
                    onClick: () => onPreviewFile(win.id, joinFullPath(rootPath, src)),
                  },
                  defaultBaseName(src),
                )
              }
              return h('span', { key: `src-${sIdx}`, className: 'gazette-editorial-notes-pill' }, src)
            }),
          )
        : null,
    ),
  )
}

export function createGazetteLayouts(deps = {}) {
  const h = deps.h
  const renderStoryBlocks = deps.renderStoryBlocks
  const renderEvidenceBar = deps.renderEvidenceBar
  const renderEarPulse = deps.renderEarPulse
  const renderBriefs = deps.renderBriefs
  const prismClient = deps.prismClient || null
  const onPreviewFile = typeof deps.onPreviewFile === 'function' ? deps.onPreviewFile : () => {}
  const stanceLabels = deps.stanceLabels || {}

  function renderPendingStorySlot(story, { isLead = false, slotIndex = 0 } = {}) {
    const st = story || {}
    const slotTag = st.kicker || (isLead ? '头版头条 · 采编中' : `专栏 #${slotIndex} · 采编中`)
    const roleText = st.pendingRoleLabel || '编辑部并行采编中'
    const roundSuffix = Number(st.pendingRound) > 0 ? ` · 第 ${st.pendingRound} 轮` : ''
    return h(
      'div',
      {
        className: `gazette-pending-story${isLead ? ' is-lead' : ' is-column'}`,
        'data-gazette-pending-story': '1',
        'data-gazette-pending-slot': isLead ? 'lead' : `column-${slotIndex}`,
      },
      h(
        'div',
        { className: 'gazette-pending-head' },
        h('span', { className: 'gazette-pending-dot', 'aria-hidden': 'true' }),
        h('span', { className: 'gazette-kicker' }, slotTag),
        h('span', { className: 'gazette-pending-role' }, `${roleText}${roundSuffix}`),
      ),
      h(
        isLead ? 'h2' : 'h3',
        { className: isLead ? 'gazette-lead-headline' : 'gazette-col-headline' },
        st.headline || (isLead ? '头版头条采编中…' : `专栏 ${slotIndex} 采编中…`),
      ),
      st.deck ? h('p', { className: isLead ? 'gazette-lead-deck' : 'gazette-col-deck' }, st.deck) : null,
      h(
        'div',
        { className: 'gazette-pending-status' },
        st.pendingDetail || '该报道正在并行采风、撰稿与事实核查，成稿后将原地自动呈现（您可先阅读其他已出稿报道）。',
      ),
    )
  }

  function renderColumnsGrid({
    columns,
    voiceStyle,
    isEconomist,
    paperLight,
    accentColor,
    win,
    rootPath,
    stats,
    spectrum,
    git,
    commitLookup,
    onCiteClick,
  }) {
    if (!Array.isArray(columns) || columns.length === 0) return null
    const isEng = voiceStyle === 'engblog'
    const useTintedIslands = voiceStyle === 'feature' || voiceStyle === 'sciam' || isEng
    const islandTones = ['is-tone-sage', 'is-tone-mauve', 'is-tone-cerulean']
    const bracketTones = ['cerulean', 'mauve', 'sage']
    return h(
      'section',
      {
        className: `gazette-columns is-cols-${columns.length}${useTintedIslands ? ' is-tinted-islands' : ' is-clean-cols'}`,
      },
      columns.map((col, cIdx) => {
        if (col && col.pending === true) {
          return h(
            'div',
            { key: `col-${cIdx}`, className: 'gazette-column is-pending' },
            renderPendingStorySlot(col, { isLead: false, slotIndex: cIdx + 1 }),
          )
        }
        const colHeadlineText = col.headline || `专栏报道 ${cIdx + 1}`
        const colToneClass = useTintedIslands ? islandTones[cIdx % islandTones.length] : 'is-clean'
        const colNum = String(cIdx + 1).padStart(2, '0')
        let colHeaderNode = null
        if (isEconomist) {
          colHeaderNode = [
            h(
              'div',
              { key: 'ek', className: 'gazette-econ-bar', 'data-gazette-econ-tag': '1' },
              h(
                'span',
                { className: 'gazette-econ-tag', style: { backgroundColor: ECONOMIST_RED } },
                col.kicker || `COLUMN ${cIdx + 1}`,
              ),
            ),
            h('h3', { key: 'eh', className: 'gazette-col-headline' }, colHeadlineText),
          ]
        } else if (useTintedIslands) {
          colHeaderNode = [
            cIdx % 2 === 1
              ? renderWaistOverlapHeadline(h, colHeadlineText, {
                  key: 'wh',
                  tag: 'h3',
                  className: 'gazette-col-headline',
                  num: colNum,
                  waistTag: isEng ? 'Deep' : 'Tips',
                  tone: 'mauve',
                  isHero: false,
                })
              : renderBracketColumnHeadline(h, colHeadlineText, {
                  key: 'bh',
                  num: colNum,
                  shoulder: isEng ? 'Section' : cIdx === 0 ? 'Keyword' : 'Note',
                  tone: bracketTones[cIdx % bracketTones.length],
                  className: 'gazette-col-headline',
                }),
          ]
        } else {
          colHeaderNode = [
            h(
              'div',
              { key: 'kr', className: 'gazette-kicker-row' },
              h('span', { className: 'gazette-kicker prism-ed-slash' }, col.kicker || `专栏 ${colNum}`),
              col.narrativeStance
                ? h(
                    'span',
                    { className: 'gazette-stance-pill' },
                    stanceLabels[col.narrativeStance] || col.narrativeStance,
                  )
                : null,
            ),
            h('h3', { key: 'ch', className: 'gazette-col-headline' }, colHeadlineText),
          ]
        }
        return h(
          'div',
          { key: `col-${cIdx}`, className: `gazette-column ${colToneClass}` },
          colHeaderNode,
          col.deck ? h('p', { className: 'gazette-col-deck' }, col.deck) : null,
          renderStoryBlocks({
            story: col,
            voiceStyle,
            isLead: false,
            paperLight,
            accentColor,
            rootPath,
            stats,
            spectrum,
            git,
            onCiteClick: (num) => onCiteClick(col, num),
          }),
          renderReferencesList(h, col.references, { win, rootPath, onPreviewFile }),
          renderEvidenceBar({
            win,
            rootPath,
            evidencePaths: col.evidencePaths,
            evidenceCommits: col.evidenceCommits,
            commitLookup,
          }),
          renderEditorialNotes(h, col, { win, rootPath, onPreviewFile, prismClient }),
        )
      }),
    )
  }

  function renderPosterLayout({
    leadStory,
    columns,
    activePosterIdx,
    setActivePosterIdx,
    paperLight,
    accentColor,
    win,
    rootPath,
    stats,
    spectrum,
    git,
    commitLookup,
    onCiteClick,
  }) {
    const boards = [leadStory, ...columns].filter((s) => s && (s.headline || s.punchline))
    const safeIdx = Math.max(0, Math.min(boards.length - 1, Number(activePosterIdx) || 0))
    const active = boards[safeIdx] || leadStory || {}
    const blocks = normalizeStoryBlocks(active)
    const visualBlocks = blocks.filter(
      (b) => b.type === 'figure' || b.type === 'equation' || b.type === 'code' || b.type === 'widget',
    )
    const proseBlocks = blocks.filter(
      (b) => b.type !== 'figure' && b.type !== 'equation' && b.type !== 'code' && b.type !== 'widget',
    )
    const punchlineText = active.punchline || active.deck || active.headline || ''

    return h(
      'div',
      { className: 'gazette-poster-shell' },
      boards.length > 1
        ? h(
            'div',
            { className: 'gazette-poster-tabs', role: 'tablist' },
            boards.map((b, idx) =>
              h(
                'button',
                {
                  key: `ptab-${idx}`,
                  type: 'button',
                  role: 'tab',
                  'aria-selected': idx === safeIdx ? 'true' : 'false',
                  'data-gazette-poster-tab': String(idx),
                  className: idx === safeIdx ? 'gazette-poster-tab is-active' : 'gazette-poster-tab',
                  onClick: () => setActivePosterIdx(idx),
                },
                `展板 ${idx + 1} · ${b.headline || b.kicker || '主题'}${b && b.pending ? '（采编中）' : ''}`,
              ),
            ),
          )
        : null,
      active && active.pending === true
        ? h(
            'section',
            { className: 'gazette-poster-board', 'data-gazette-poster-board': String(safeIdx) },
            renderPendingStorySlot(active, { isLead: safeIdx === 0, slotIndex: safeIdx }),
          )
        : h(
            'section',
            { className: 'gazette-poster-board', 'data-gazette-poster-board': String(safeIdx) },
            h(
              'div',
              { className: 'gazette-poster-hero' },
              h(
                'div',
                { className: 'gazette-poster-kicker prism-m4-combo is-md', 'data-prism-tone': 'ochre' },
                h('span', { className: 'prism-m4-block' }, `核心断言 ${String(safeIdx + 1).padStart(2, '0')}`),
                h('span', { className: 'prism-m4-tail' }, active.kicker || 'RESEARCH & ENGINEERING POSTER'),
              ),
              h('h2', { className: 'gazette-poster-title' }, active.headline || '核心议题展板'),
              h(
                'div',
                { className: 'gazette-poster-punchline', 'data-gazette-poster-punchline': '1' },
                renderHighlightedPunchline(h, punchlineText, active.punchlineHighlights),
              ),
            ),
            h(
              'div',
              { className: 'gazette-poster-grid' },
              h(
                'div',
                { className: 'gazette-poster-ammo' },
                visualBlocks.length > 0
                  ? renderStoryBlocks({
                      story: Object.assign({}, active, { blocks: visualBlocks }),
                      voiceStyle: 'poster',
                      isLead: false,
                      paperLight,
                      accentColor,
                      rootPath,
                      stats,
                      spectrum,
                      git,
                      onCiteClick: (num) => onCiteClick(active, num),
                    })
                  : renderEarPulse({ stats, spectrum, git }),
              ),
              h(
                'div',
                { className: 'gazette-poster-notes' },
                renderStoryBlocks({
                  story: Object.assign({}, active, { blocks: proseBlocks }),
                  voiceStyle: 'poster',
                  isLead: false,
                  paperLight,
                  accentColor,
                  rootPath,
                  stats,
                  spectrum,
                  git,
                  onCiteClick: (num) => onCiteClick(active, num),
                }),
              ),
            ),
            h(
              'div',
              { className: 'gazette-poster-dock' },
              h('span', { className: 'gazette-poster-dock-label' }, '数字展板直达素材'),
              renderEvidenceBar({
                win,
                rootPath,
                evidencePaths: active.evidencePaths,
                evidenceCommits: active.evidenceCommits,
                commitLookup,
              }),
            ),
            renderEditorialNotes(h, active, { win, rootPath, onPreviewFile, prismClient }),
          ),
    )
  }

  function renderChalkboard3b1bLayout({
    leadStory,
    columns,
    paperLight,
    accentColor,
    win,
    rootPath,
    stats,
    spectrum,
    git,
    commitLookup,
    onCiteClick,
  }) {
    return h(
      'div',
      { className: 'gazette-3b1b-stage' },
      h(
        'section',
        { className: 'gazette-3b1b-lesson' },
        leadStory && leadStory.pending === true
          ? renderPendingStorySlot(leadStory, { isLead: true })
          : [
              h(
                'div',
                { key: 'kicker', className: 'gazette-kicker-row' },
                h('span', { className: 'gazette-kicker prism-ed-slash' }, leadStory.kicker || 'INTUITION LESSON'),
                h('span', { className: 'gazette-stance-pill' }, '直觉推演课堂'),
              ),
              renderEditorialHeadline(h, leadStory.headline || '直觉课', {
                key: 'hl',
                tag: 'h2',
                className: 'gazette-lead-headline',
                tone: '3b1b',
                size: 'is-lg',
              }),
              leadStory.deck ? h('p', { key: 'dk', className: 'gazette-lead-deck' }, leadStory.deck) : null,
              renderStoryBlocks({
                story: leadStory,
                voiceStyle: '3b1b',
                isLead: true,
                paperLight,
                accentColor,
                rootPath,
                stats,
                spectrum,
                git,
                onCiteClick: (num) => onCiteClick(leadStory, num),
              }),
              renderEvidenceBar({
                win,
                rootPath,
                evidencePaths: leadStory.evidencePaths,
                evidenceCommits: leadStory.evidenceCommits,
                commitLookup,
              }),
              renderEditorialNotes(h, leadStory, { win, rootPath, onPreviewFile, prismClient }),
            ],
      ),
      columns.length > 0
        ? h(
            'section',
            { className: 'gazette-3b1b-appendix' },
            h('div', { className: 'gazette-ear-title' }, 'EXTENDED LESSONS · 延伸思考课'),
            renderColumnsGrid({
              columns,
              voiceStyle: '3b1b',
              isEconomist: false,
              paperLight,
              accentColor,
              win,
              rootPath,
              stats,
              spectrum,
              git,
              commitLookup,
              onCiteClick,
            }),
          )
        : null,
    )
  }

  function renderNatureLayout({
    leadStory,
    columns,
    briefs,
    paperLight,
    accentColor,
    win,
    rootPath,
    stats,
    spectrum,
    git,
    commitLookup,
    onCiteClick,
  }) {
    const allBlocks = normalizeStoryBlocks(leadStory)
    const inBriefCallouts = allBlocks.filter((b) => b.type === 'callout' && b.variant === 'in-brief')
    const mainBlocks =
      inBriefCallouts.length > 0
        ? allBlocks.filter((b) => !(b.type === 'callout' && b.variant === 'in-brief'))
        : allBlocks
    const combinedRefs =
      Array.isArray(leadStory.references) && leadStory.references.length > 0
        ? leadStory.references
        : (leadStory.evidencePaths || []).map((p, idx) => ({ index: idx + 1, path: p, label: defaultBaseName(p) }))

    return h(
      'div',
      { className: 'gazette-nature-shell' },
      h(
        'header',
        { className: 'gazette-nature-header' },
        h('div', { className: 'gazette-nature-strapline' }, leadStory.kicker || 'NEWS & VIEWS'),
        h('h2', { className: 'gazette-nature-headline' }, leadStory.headline || '学术通讯'),
        leadStory.deck
          ? h('p', { className: 'gazette-nature-standfirst', 'data-gazette-standfirst': '1' }, leadStory.deck)
          : null,
      ),
      h(
        'section',
        { className: 'gazette-hero gazette-nature-grid' },
        h(
          'div',
          { className: 'gazette-lead gazette-nature-body' },
          leadStory && leadStory.pending === true
            ? renderPendingStorySlot(leadStory, { isLead: true })
            : [
                renderStoryBlocks({
                  story: Object.assign({}, leadStory, { blocks: mainBlocks }),
                  voiceStyle: 'nature',
                  isLead: true,
                  paperLight,
                  accentColor,
                  rootPath,
                  stats,
                  spectrum,
                  git,
                  onCiteClick: (num) => onCiteClick(leadStory, num),
                }),
                renderReferencesList(h, combinedRefs, { win, rootPath, onPreviewFile }),
                renderEvidenceBar({
                  win,
                  rootPath,
                  evidencePaths: leadStory.evidencePaths,
                  evidenceCommits: leadStory.evidenceCommits,
                  commitLookup,
                }),
                renderEditorialNotes(h, leadStory, { win, rootPath, onPreviewFile, prismClient }),
              ],
        ),
        h(
          'aside',
          { className: 'gazette-ear gazette-nature-rail' },
          inBriefCallouts.length > 0
            ? renderStoryBlocks({
                story: Object.assign({}, leadStory, { blocks: inBriefCallouts }),
                voiceStyle: 'nature',
                isLead: false,
                paperLight,
                accentColor,
                rootPath,
                stats,
                spectrum,
                git,
                onCiteClick: (num) => onCiteClick(leadStory, num),
              })
            : null,
          renderEarPulse({ stats, spectrum, git }),
          renderBriefs({ briefs, win, rootPath, commitLookup }),
        ),
        h('div', { className: 'prism-ed-spine gazette-spine', 'aria-hidden': 'true' }, 'COMMUNICATIONS'),
      ),
      renderColumnsGrid({
        columns,
        voiceStyle: 'nature',
        isEconomist: false,
        paperLight,
        accentColor,
        win,
        rootPath,
        stats,
        spectrum,
        git,
        commitLookup,
        onCiteClick,
      }),
    )
  }

  function renderEngBlogLayout({
    leadStory,
    columns,
    briefs,
    paperLight,
    accentColor,
    win,
    rootPath,
    stats,
    spectrum,
    git,
    commitLookup,
    onCiteClick,
  }) {
    const blocks = normalizeStoryBlocks(leadStory)
    const subheads = blocks.filter((b) => b.type === 'subhead' && b.text).map((b) => b.text)

    return h(
      'div',
      { className: 'gazette-engblog-shell' },
      h(
        'section',
        { className: 'gazette-hero gazette-engblog-grid' },
        h(
          'div',
          { className: 'gazette-lead' },
          leadStory && leadStory.pending === true
            ? renderPendingStorySlot(leadStory, { isLead: true })
            : [
                renderWaistOverlapHeadline(h, leadStory.headline || '工程深潜', {
                  key: 'hl',
                  tag: 'h2',
                  className: 'gazette-lead-headline',
                  num: '01',
                  waistTag: 'Deep',
                  tone: 'mauve',
                  isHero: true,
                }),
                leadStory.deck ? h('p', { key: 'dk', className: 'gazette-lead-deck' }, leadStory.deck) : null,
                renderStoryBlocks({
                  story: leadStory,
                  voiceStyle: 'engblog',
                  isLead: true,
                  paperLight,
                  accentColor,
                  rootPath,
                  stats,
                  spectrum,
                  git,
                  onCiteClick: (num) => onCiteClick(leadStory, num),
                }),
                renderReferencesList(h, leadStory.references, { win, rootPath, onPreviewFile }),
                renderEvidenceBar({
                  win,
                  rootPath,
                  evidencePaths: leadStory.evidencePaths,
                  evidenceCommits: leadStory.evidenceCommits,
                  commitLookup,
                }),
                renderEditorialNotes(h, leadStory, { win, rootPath, onPreviewFile, prismClient }),
              ],
        ),
        h(
          'aside',
          { className: 'gazette-ear gazette-engblog-rail' },
          subheads.length > 0
            ? h(
                'div',
                { className: 'gazette-ear-box gazette-toc-box' },
                h(
                  'div',
                  { className: 'gazette-ear-title prism-m4-combo is-sm', 'data-prism-tone': 'mauve' },
                  h('span', { className: 'prism-m4-block' }, '章节导览'),
                  h('span', { className: 'prism-m4-tail' }, 'OUTLINE'),
                ),
                h(
                  'ol',
                  { className: 'gazette-toc-list' },
                  subheads.map((title, idx) => h('li', { key: `toc-${idx}`, className: 'gazette-toc-item' }, title)),
                ),
              )
            : null,
          renderEarPulse({ stats, spectrum, git }),
          renderBriefs({ briefs, win, rootPath, commitLookup }),
        ),
        h('div', { className: 'prism-ed-spine gazette-spine', 'aria-hidden': 'true' }, 'DEEP DIVE'),
      ),
      renderColumnsGrid({
        columns,
        voiceStyle: 'engblog',
        isEconomist: false,
        paperLight,
        accentColor,
        win,
        rootPath,
        stats,
        spectrum,
        git,
        commitLookup,
        onCiteClick,
      }),
    )
  }

  function renderEditorialMagazineLayout({
    voiceStyle,
    leadStory,
    columns,
    briefs,
    paperLight,
    accentColor,
    win,
    rootPath,
    stats,
    spectrum,
    git,
    commitLookup,
    onCiteClick,
  }) {
    const isEconomist = voiceStyle === 'economist'
    const isSci = voiceStyle === 'sciam'
    const leadTone = isEconomist ? 'econ' : isSci ? 'cerulean' : 'sage'
    const spineLabel = isEconomist ? 'BRIEFING' : isSci ? 'MECHANISM' : 'FEATURE'
    return h(
      'div',
      { className: `gazette-editorial-shell is-${voiceStyle}` },
      h(
        'section',
        { className: 'gazette-hero' },
        h(
          'div',
          { className: 'gazette-lead' },
          leadStory && leadStory.pending === true
            ? renderPendingStorySlot(leadStory, { isLead: true })
            : [
                isEconomist
                  ? h(
                      'div',
                      { key: 'kicker', className: 'gazette-econ-bar', 'data-gazette-econ-tag': '1' },
                      h(
                        'span',
                        { className: 'gazette-econ-tag', style: { backgroundColor: ECONOMIST_RED } },
                        leadStory.kicker || 'LEADERS',
                      ),
                      leadStory.narrativeStance
                        ? h(
                            'span',
                            { className: 'gazette-stance-pill' },
                            stanceLabels[leadStory.narrativeStance] || leadStory.narrativeStance,
                          )
                        : null,
                    )
                  : h(
                      'div',
                      { key: 'kicker', className: 'gazette-kicker-row' },
                      h(
                        'span',
                        { className: 'gazette-kicker prism-ed-slash' },
                        leadStory.kicker || (isSci ? '科学深潜' : '头版特写'),
                      ),
                      leadStory.narrativeStance
                        ? h(
                            'span',
                            { className: 'gazette-stance-pill' },
                            stanceLabels[leadStory.narrativeStance] || leadStory.narrativeStance,
                          )
                        : null,
                    ),
                renderEditorialHeadline(h, leadStory.headline || '本期头条报道', {
                  key: 'hl',
                  tag: 'h2',
                  className: 'gazette-lead-headline',
                  tone: leadTone,
                  size: 'is-lg',
                }),
                leadStory.deck ? h('p', { key: 'dk', className: 'gazette-lead-deck' }, leadStory.deck) : null,
                renderStoryBlocks({
                  story: leadStory,
                  voiceStyle,
                  isLead: true,
                  paperLight,
                  accentColor,
                  rootPath,
                  stats,
                  spectrum,
                  git,
                  onCiteClick: (num) => onCiteClick(leadStory, num),
                }),
                renderReferencesList(h, leadStory.references, { win, rootPath, onPreviewFile }),
                renderEvidenceBar({
                  win,
                  rootPath,
                  evidencePaths: leadStory.evidencePaths,
                  evidenceCommits: leadStory.evidenceCommits,
                  commitLookup,
                }),
                renderEditorialNotes(h, leadStory, { win, rootPath, onPreviewFile, prismClient }),
              ],
        ),
        h(
          'aside',
          { className: 'gazette-ear' },
          renderEarPulse({ stats, spectrum, git, isEconomist }),
          renderBriefs({ briefs, win, rootPath, commitLookup, isEconomist }),
        ),
        h('div', { className: 'prism-ed-spine gazette-spine', 'aria-hidden': 'true' }, spineLabel),
      ),
      renderColumnsGrid({
        columns,
        voiceStyle,
        isEconomist,
        paperLight,
        accentColor,
        win,
        rootPath,
        stats,
        spectrum,
        git,
        commitLookup,
        onCiteClick,
      }),
    )
  }

  function renderVoiceBody(ctx) {
    const voice = String(ctx.voiceStyle || 'feature').toLowerCase()
    if (voice === 'poster') return renderPosterLayout(ctx)
    if (voice === '3b1b') return renderChalkboard3b1bLayout(ctx)
    if (voice === 'nature') return renderNatureLayout(ctx)
    if (voice === 'engblog') return renderEngBlogLayout(ctx)
    return renderEditorialMagazineLayout(ctx)
  }

  return { renderVoiceBody }
}
