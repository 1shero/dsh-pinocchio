/**
 * Deterministic editorial vector diagrams, story-scoped data charts & code-excerpt frames
 * for Gazette ("专属报道") V2.
 *
 * Supports 9 visual kinds:
 * - New V2 editorial diagrams: `concept-flow`, `before-after`, `evolution-timeline`,
 *   `stat-strip`, `economist-chart`
 * - Upgraded story-scoped data charts: `commit-pulse`, `diff-balance`, `category-mix`, `code-excerpt`
 *
 * Pure rendering helpers — zero module-level mutable state, zero external chart libraries.
 */

const CATEGORY_COLORS = Object.freeze(['#5B89A6', '#5D7E5A', '#D4B23E', '#8D6A71', '#7EB4D4', '#90BC8D'])
const ECONOMIST_RED = '#E3120B'
const WIDE_CHAR_RE = /[\u2e80-\u9fff\uf900-\ufaff\ufe30-\ufe6f\uff00-\uffef]/

function visualWidth(str) {
  let cols = 0
  for (const ch of String(str || '')) {
    cols += WIDE_CHAR_RE.test(ch) ? 2 : 1
  }
  return cols
}

function truncateVisual(str, maxCols) {
  const raw = String(str || '').trim()
  if (!raw || maxCols <= 2 || visualWidth(raw) <= maxCols) return raw
  let cols = 0
  let out = ''
  for (const ch of raw) {
    const w = WIDE_CHAR_RE.test(ch) ? 2 : 1
    if (cols + w > maxCols - 2) break
    out += ch
    cols += w
  }
  return `${out}…`
}

/**
 * Pure layout resolver for `concept-flow`:
 * - `'grid'`       : 5–6 nodes render as a compact 2-row horizontal flow (3 + 2/3) so tall flows never carve empty voids
 * - `'vertical'`   : 2–4 nodes with explicit vertical direction, 4 nodes, or long labels/edges (float-eligible beside long prose)
 * - `'horizontal'` : 2–3 short nodes in a single clean row
 */
export function resolveConceptFlowLayout({ nodes = [], edges = [], direction = 'horizontal' } = {}) {
  const cleanNodes = Array.isArray(nodes) ? nodes.filter((n) => n && n.label).slice(0, 6) : []
  if (cleanNodes.length >= 5) return 'grid'
  if (direction === 'vertical') return 'vertical'
  if (cleanNodes.length >= 4) return 'vertical'
  if (cleanNodes.some((n) => visualWidth(n.label) > 14 || visualWidth(n.sub) > 18)) return 'vertical'
  const cleanEdges = Array.isArray(edges) ? edges : []
  if (cleanEdges.some((e) => e && visualWidth(e.label) > 10)) return 'vertical'
  return 'horizontal'
}

/**
 * Pure heuristic deciding whether a `concept-flow` diagram should stack vertically
 * (allowing float-wrap alongside long body prose and preventing horizontal overflow/collision).
 */
export function shouldConceptFlowBeVertical(opts = {}) {
  return resolveConceptFlowLayout(opts) === 'vertical'
}

function clampNumber(value, fallback = 0) {
  const n = Number(value)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

function normalizeHashList(rawList) {
  if (!Array.isArray(rawList)) return []
  return rawList
    .map((s) =>
      String(s || '')
        .trim()
        .toLowerCase(),
    )
    .filter(Boolean)
}

function filterScopedCommits(git, storyCommitHashes) {
  const all = Array.isArray(git && git.commits) ? git.commits : []
  const needles = normalizeHashList(storyCommitHashes)
  if (needles.length === 0) {
    return { commits: all, scoped: false }
  }
  const matched = all.filter((c) => {
    if (!c) return false
    const full = String(c.hash || '')
      .trim()
      .toLowerCase()
    const short = String(c.shortHash || '')
      .trim()
      .toLowerCase()
    return needles.some(
      (n) =>
        (full && (full === n || full.startsWith(n) || n.startsWith(full))) ||
        (short && (short === n || n.startsWith(short))),
    )
  })
  return { commits: matched, scoped: true }
}

function joinFigureClass(base, extra) {
  return extra ? `${base} ${extra}` : base
}

function renderCommitPulse(h, { git, storyCommitHashes, caption, accentColor, figureClass }) {
  const scoped = filterScopedCommits(git, storyCommitHashes)
  const sourceCommits = scoped.scoped ? scoped.commits : Array.isArray(git && git.commits) ? git.commits : []
  const commits = sourceCommits.slice(0, 12).reverse()
  const width = 320
  const height = 76
  const padX = 12
  const padY = 10
  const innerW = width - padX * 2
  const innerH = height - padY * 2
  const barColor = accentColor || '#fb923c'

  const magnitudes = commits.map((c) => Math.max(1, clampNumber(c && c.added) + clampNumber(c && c.removed)))
  const maxMag = Math.max(1, ...magnitudes)
  const barCount = Math.max(1, commits.length)
  const step = innerW / barCount
  const barW = Math.max(6, Math.min(18, step * 0.6))

  return h(
    'figure',
    {
      className: joinFigureClass('gazette-figure gazette-infographic gazette-chart-compact', figureClass),
      'data-gazette-chart': 'commit-pulse',
    },
    h(
      'svg',
      {
        className: 'gazette-svg',
        viewBox: `0 0 ${width} ${height}`,
        style: { maxWidth: `${width}px` },
        role: 'img',
        'aria-label': caption || '近期提交节奏图',
      },
      h('line', {
        x1: padX,
        y1: height - padY,
        x2: width - padX,
        y2: height - padY,
        stroke: 'currentColor',
        strokeOpacity: 0.22,
        strokeWidth: 1,
      }),
      commits.length === 0
        ? h(
            'text',
            {
              x: width / 2,
              y: height / 2 + 4,
              textAnchor: 'middle',
              fontSize: 11,
              fill: 'currentColor',
              opacity: 0.55,
            },
            '暂无 Git 提交波形',
          )
        : commits.map((c, idx) => {
            const mag = magnitudes[idx]
            const hPx = Math.max(5, Math.round((mag / maxMag) * innerH))
            const x = Math.round(padX + idx * step + (step - barW) / 2)
            const y = height - padY - hPx
            const label = `${(c && (c.shortHash || c.hash)) || `#${idx + 1}`}: +${clampNumber(c && c.added)} / -${clampNumber(c && c.removed)}`
            return h(
              'rect',
              {
                key: (c && c.hash) || `bar-${idx}`,
                x,
                y,
                width: barW,
                height: hPx,
                rx: 2,
                fill: barColor,
                fillOpacity: idx === commits.length - 1 ? 0.95 : 0.62,
              },
              h('title', null, label),
            )
          }),
    ),
    h('figcaption', { className: 'gazette-figcaption' }, caption || `提交脉冲（${commits.length} 笔）`),
  )
}

function renderDiffBalance(h, { git, storyCommitHashes, caption, figureClass }) {
  const res = filterScopedCommits(git, storyCommitHashes)
  const commits = res.commits
  // When storyCommitHashes matched specific commits, NEVER mix in unrelated repo-wide workingChanges
  const working = !res.scoped && Array.isArray(git && git.workingChanges) ? git.workingChanges : []
  let added = 0
  let removed = 0
  for (const c of commits) {
    added += clampNumber(c && c.added)
    removed += clampNumber(c && c.removed)
  }
  for (const w of working) {
    added += clampNumber(w && w.added)
    removed += clampNumber(w && w.removed)
  }
  const total = Math.max(1, added + removed)
  const width = 420
  const height = 42
  const barX = 6
  const barW = width - 12
  const addW = added + removed === 0 ? Math.round(barW / 2) : Math.max(4, Math.round((added / total) * barW))
  const delW = Math.max(0, barW - addW)

  return h(
    'figure',
    {
      className: joinFigureClass('gazette-figure gazette-infographic gazette-diff-compact', figureClass),
      'data-gazette-chart': 'diff-balance',
      'data-gazette-scoped': res.scoped ? 'story' : 'repo',
    },
    h(
      'svg',
      {
        className: 'gazette-svg gazette-svg-compact',
        viewBox: `0 0 ${width} ${height}`,
        style: { maxWidth: `${width}px` },
        role: 'img',
        'aria-label': caption || '代码增删平衡图',
      },
      h(
        'rect',
        {
          x: barX,
          y: 8,
          width: addW,
          height: 10,
          rx: 2,
          fill: '#10b981',
          fillOpacity: added + removed === 0 ? 0.25 : 0.88,
        },
        h('title', null, `新增 +${added} 行`),
      ),
      delW > 0
        ? h(
            'rect',
            {
              x: barX + addW + 2,
              y: 8,
              width: Math.max(2, delW - 2),
              height: 10,
              rx: 2,
              fill: '#f43f5e',
              fillOpacity: added + removed === 0 ? 0.2 : 0.86,
            },
            h('title', null, `删除 -${removed} 行`),
          )
        : null,
      h('text', { x: barX, y: 34, fontSize: 11, fill: '#10b981', fontWeight: 700 }, `+${added}`),
      h(
        'text',
        { x: width / 2, y: 34, textAnchor: 'middle', fontSize: 10, fill: 'currentColor', opacity: 0.58 },
        res.scoped ? `本篇关联 ${commits.length} 笔提交` : `共 ${commits.length} 笔提交`,
      ),
      h(
        'text',
        { x: width - barX, y: 34, textAnchor: 'end', fontSize: 11, fill: '#f43f5e', fontWeight: 700 },
        `-${removed}`,
      ),
    ),
    h('figcaption', { className: 'gazette-figcaption' }, caption || `代码增删平衡（+${added} / -${removed} 行）`),
  )
}

function renderCategoryMix(h, { spectrum, scanStats, caption, figureClass }) {
  const list =
    Array.isArray(spectrum) && spectrum.length > 0
      ? spectrum.filter((s) => s && clampNumber(s.count) > 0).slice(0, 6)
      : scanStats && clampNumber(scanStats.totalFiles) > 0
        ? [{ key: 'files', label: '文件', count: clampNumber(scanStats.totalFiles), color: CATEGORY_COLORS[0] }]
        : []

  const total = Math.max(
    1,
    list.reduce((acc, item) => acc + clampNumber(item.count), 0),
  )
  const width = 360
  const height = 36
  const barX = 8
  const barW = width - 16
  let cursor = barX
  const segments = list.map((item, idx) => {
    const count = clampNumber(item.count)
    const segW =
      idx === list.length - 1 ? Math.max(4, barX + barW - cursor) : Math.max(4, Math.round((count / total) * barW))
    const seg = {
      key: item.key || `cat-${idx}`,
      label: item.label || item.key || `分类 ${idx + 1}`,
      count,
      color: item.color || CATEGORY_COLORS[idx % CATEGORY_COLORS.length],
      x: cursor,
      w: segW,
    }
    cursor += segW + 2
    return seg
  })

  return h(
    'figure',
    {
      className: joinFigureClass('gazette-figure gazette-infographic gazette-chart-compact', figureClass),
      'data-gazette-chart': 'category-mix',
    },
    h(
      'svg',
      {
        className: 'gazette-svg gazette-svg-compact',
        viewBox: `0 0 ${width} ${height}`,
        style: { maxWidth: `${width}px` },
        role: 'img',
        'aria-label': caption || '目录文件构成图',
      },
      segments.length === 0
        ? h(
            'text',
            { x: width / 2, y: 22, textAnchor: 'middle', fontSize: 11, fill: 'currentColor', opacity: 0.55 },
            '暂无文件构成数据',
          )
        : segments.map((seg) =>
            h(
              'rect',
              {
                key: seg.key,
                x: seg.x,
                y: 10,
                width: seg.w,
                height: 14,
                rx: 3,
                fill: seg.color,
                fillOpacity: 0.85,
              },
              h('title', null, `${seg.label}: ${seg.count}`),
            ),
          ),
    ),
    segments.length > 0
      ? h(
          'div',
          { className: 'gazette-chart-legend' },
          segments.map((seg) =>
            h(
              'span',
              { key: seg.key, className: 'gazette-legend-item', title: `${seg.label} (${seg.count})` },
              h('span', { className: 'gazette-legend-dot', style: { backgroundColor: seg.color } }),
              `${seg.label} (${seg.count})`,
            ),
          ),
        )
      : null,
    h('figcaption', { className: 'gazette-figcaption' }, caption || '目录文件构成分布'),
  )
}

function renderFlowArrowSvg(h, vertical, accent) {
  if (vertical) {
    return h(
      'svg',
      {
        className: 'gazette-flow-arrow is-vertical',
        width: 16,
        height: 16,
        viewBox: '0 0 16 16',
        'aria-hidden': 'true',
      },
      h('line', {
        x1: 8,
        y1: 1,
        x2: 8,
        y2: 11.5,
        stroke: accent,
        strokeWidth: 1.7,
        strokeLinecap: 'round',
        strokeOpacity: 0.85,
      }),
      h('path', {
        d: 'M 4 9 L 8 14.5 L 12 9',
        fill: 'none',
        stroke: accent,
        strokeWidth: 1.7,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        strokeOpacity: 0.92,
      }),
    )
  }
  return h(
    'svg',
    {
      className: 'gazette-flow-arrow is-horizontal',
      width: 22,
      height: 14,
      viewBox: '0 0 22 14',
      'aria-hidden': 'true',
    },
    h('line', {
      x1: 1,
      y1: 7,
      x2: 16.5,
      y2: 7,
      stroke: accent,
      strokeWidth: 1.7,
      strokeLinecap: 'round',
      strokeOpacity: 0.85,
    }),
    h('path', {
      d: 'M 12.5 3 L 19 7 L 12.5 11',
      fill: 'none',
      stroke: accent,
      strokeWidth: 1.7,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      strokeOpacity: 0.92,
    }),
  )
}

function renderConceptFlow(
  h,
  { nodes = [], edges = [], direction = 'horizontal', caption, accentColor, figureClass, floatMode },
) {
  const cleanNodes = Array.isArray(nodes) ? nodes.filter((n) => n && n.label).slice(0, 6) : []
  if (cleanNodes.length === 0) return null
  const accent = accentColor || '#38bdf8'
  const layoutMode = resolveConceptFlowLayout({ nodes: cleanNodes, edges, direction })
  const vertical = layoutMode === 'vertical'
  const rawEdges = Array.isArray(edges) ? edges.filter((e) => e && e.from && e.to) : []
  const nodeLabelById = new Map(cleanNodes.map((n) => [String(n.id), String(n.label)]))
  const matchedEdgeIndices = new Set()

  const stepEdges = cleanNodes.slice(0, -1).map((node, idx) => {
    const nextNode = cleanNodes[idx + 1]
    const exactIdx = rawEdges.findIndex(
      (e, i) =>
        !matchedEdgeIndices.has(i) && String(e.from) === String(node.id) && String(e.to) === String(nextNode.id),
    )
    if (exactIdx >= 0) {
      matchedEdgeIndices.add(exactIdx)
      return rawEdges[exactIdx]
    }
    return { from: node.id, to: nextNode.id, label: '' }
  })

  const extraEdges = rawEdges.filter(
    (e, idx) => !matchedEdgeIndices.has(idx) && nodeLabelById.has(String(e.from)) && nodeLabelById.has(String(e.to)),
  )

  const renderNodeCard = (n, idx, showStepBadge) =>
    h(
      'div',
      {
        key: `n-${n.id || idx}`,
        className: n.accent ? 'gazette-flow-node is-accent' : 'gazette-flow-node',
        title: n.sub ? `${n.label} — ${n.sub}` : n.label,
      },
      showStepBadge ? h('span', { className: 'gazette-flow-step-num' }, String(idx + 1).padStart(2, '0')) : null,
      h('div', { className: 'gazette-flow-node-title' }, n.label),
      n.sub ? h('div', { className: 'gazette-flow-node-sub' }, n.sub) : null,
    )

  let boardChildren = null
  if (layoutMode === 'grid') {
    const row1 = cleanNodes.slice(0, 3)
    const row2 = cleanNodes.slice(3)
    const buildGridRow = (rowNodes, offset, rowKey) => {
      const cells = []
      rowNodes.forEach((n, localIdx) => {
        const globalIdx = offset + localIdx
        cells.push(renderNodeCard(n, globalIdx, true))
        if (localIdx < rowNodes.length - 1) {
          const edge = stepEdges[globalIdx]
          const edgeLabel = edge && edge.label ? String(edge.label).trim() : ''
          cells.push(
            h(
              'div',
              { key: `e-${globalIdx}`, className: 'gazette-flow-conn is-horizontal' },
              renderFlowArrowSvg(h, false, accent),
              edgeLabel ? h('span', { className: 'gazette-flow-edge-label', title: edgeLabel }, edgeLabel) : null,
            ),
          )
        }
      })
      return h('div', { key: rowKey, className: 'gazette-flow-row' }, cells)
    }
    const bridgeEdge = stepEdges[2]
    const bridgeLabel = bridgeEdge && bridgeEdge.label ? String(bridgeEdge.label).trim() : ''
    boardChildren = [
      buildGridRow(row1, 0, 'row-1'),
      h(
        'div',
        { key: 'row-bridge', className: 'gazette-flow-row-bridge' },
        renderFlowArrowSvg(h, true, accent),
        h(
          'span',
          { className: 'gazette-flow-edge-label', title: bridgeLabel || '接续第 04 步' },
          bridgeLabel ? `03 → 04 · ${bridgeLabel}` : '03 → 04',
        ),
      ),
      buildGridRow(row2, 3, 'row-2'),
    ]
  } else {
    const boardItems = []
    cleanNodes.forEach((n, idx) => {
      boardItems.push(renderNodeCard(n, idx, false))
      if (idx < cleanNodes.length - 1) {
        const edge = stepEdges[idx]
        const edgeLabel = edge && edge.label ? String(edge.label).trim() : ''
        boardItems.push(
          h(
            'div',
            {
              key: `e-${idx}`,
              className: vertical ? 'gazette-flow-conn is-vertical' : 'gazette-flow-conn is-horizontal',
            },
            renderFlowArrowSvg(h, vertical, accent),
            edgeLabel ? h('span', { className: 'gazette-flow-edge-label', title: edgeLabel }, edgeLabel) : null,
          ),
        )
      }
    })
    boardChildren = boardItems
  }

  return h(
    'figure',
    {
      className: joinFigureClass('gazette-figure gazette-concept-flow', figureClass),
      'data-gazette-chart': 'concept-flow',
      'data-gazette-flow-dir': layoutMode,
      ...(floatMode ? { 'data-gazette-float': floatMode } : {}),
    },
    h(
      'div',
      {
        className: `gazette-flow-board is-${layoutMode}`,
        style: { '--gazette-flow-accent': accent },
        role: 'group',
        'aria-label': caption || '机制原理流程图',
      },
      boardChildren,
    ),
    extraEdges.length > 0
      ? h(
          'div',
          { className: 'gazette-flow-extra-edges' },
          extraEdges.map((edge, idx) => {
            const fromLbl = nodeLabelById.get(String(edge.from)) || edge.from
            const toLbl = nodeLabelById.get(String(edge.to)) || edge.to
            const text = edge.label ? `${fromLbl} → ${toLbl}：${edge.label}` : `${fromLbl} → ${toLbl}`
            return h('span', { key: `ex-${idx}`, className: 'gazette-flow-edge-label', title: text }, text)
          }),
        )
      : null,
    caption ? h('figcaption', { className: 'gazette-figcaption' }, caption) : null,
  )
}

function renderBeforeAfter(
  h,
  { beforeTitle, beforeItems = [], afterTitle, afterItems = [], deltaSummary, caption, figureClass },
) {
  return h(
    'figure',
    {
      className: joinFigureClass('gazette-figure gazette-before-after', figureClass),
      'data-gazette-chart': 'before-after',
    },
    h(
      'div',
      { className: 'gazette-ba-grid' },
      h(
        'div',
        { className: 'gazette-ba-col is-before' },
        h('div', { className: 'gazette-ba-title' }, beforeTitle || '改造前'),
        h(
          'ul',
          { className: 'gazette-ba-list' },
          (Array.isArray(beforeItems) ? beforeItems : []).map((item, idx) => h('li', { key: `b-${idx}` }, item)),
        ),
      ),
      h(
        'div',
        { className: 'gazette-ba-col is-after' },
        h('div', { className: 'gazette-ba-title' }, afterTitle || '改造后'),
        h(
          'ul',
          { className: 'gazette-ba-list' },
          (Array.isArray(afterItems) ? afterItems : []).map((item, idx) => h('li', { key: `a-${idx}` }, item)),
        ),
      ),
    ),
    deltaSummary ? h('div', { className: 'gazette-ba-delta' }, `✦ ${deltaSummary}`) : null,
    caption ? h('figcaption', { className: 'gazette-figcaption' }, caption) : null,
  )
}

function renderEvolutionTimeline(h, { events = [], caption, figureClass }) {
  const list = Array.isArray(events) ? events.filter((e) => e && e.title).slice(0, 6) : []
  if (list.length === 0) return null
  return h(
    'figure',
    {
      className: joinFigureClass('gazette-figure gazette-timeline', figureClass),
      'data-gazette-chart': 'evolution-timeline',
    },
    h(
      'ol',
      { className: 'gazette-tl-track' },
      list.map((ev, idx) =>
        h(
          'li',
          { key: `tl-${idx}`, className: 'gazette-tl-node' },
          h('span', { className: 'gazette-tl-step' }, ev.step || `0${idx + 1}`),
          h('div', { className: 'gazette-tl-title', title: ev.title }, ev.title),
          ev.detail ? h('div', { className: 'gazette-tl-detail', title: ev.detail }, ev.detail) : null,
        ),
      ),
    ),
    caption ? h('figcaption', { className: 'gazette-figcaption' }, caption) : null,
  )
}

function renderStatStrip(h, { stats = [], caption, figureClass }) {
  const list = Array.isArray(stats) ? stats.filter((s) => s && s.label && s.value != null).slice(0, 4) : []
  if (list.length === 0) return null
  return h(
    'figure',
    {
      className: joinFigureClass('gazette-figure gazette-stat-strip', figureClass),
      'data-gazette-chart': 'stat-strip',
    },
    h(
      'div',
      { className: 'gazette-stat-grid' },
      list.map((item, idx) =>
        h(
          'div',
          { key: `st-${idx}`, className: `gazette-stat-card tone-${item.tone || 'neutral'}` },
          h('div', { className: 'gazette-stat-value', title: String(item.value) }, String(item.value)),
          h('div', { className: 'gazette-stat-label', title: item.label }, item.label),
          item.delta ? h('div', { className: 'gazette-stat-delta', title: item.delta }, item.delta) : null,
        ),
      ),
    ),
    caption ? h('figcaption', { className: 'gazette-figcaption' }, caption) : null,
  )
}

function renderEconomistChart(h, { tag = 'DATA', title = '', unit = '', items = [], caption, figureClass }) {
  const list = Array.isArray(items)
    ? items.filter((it) => it && it.label && Number.isFinite(Number(it.value))).slice(0, 8)
    : []
  if (list.length === 0) return null
  const maxVal = Math.max(1e-6, ...list.map((it) => Math.abs(Number(it.value))))
  const width = 460
  const maxLabelCols = Math.max(8, ...list.map((it) => visualWidth(it.label)))
  const labelW = Math.max(124, Math.min(188, Math.round(maxLabelCols * 6.5) + 14))
  const maxLabelColsAllowed = Math.max(12, Math.floor((labelW - 14) / 6.2))
  const formattedValues = list.map((it) => {
    const val = Number(it.value)
    return unit ? `${val} ${unit}` : String(val)
  })
  const maxValCols = Math.max(5, ...formattedValues.map((s) => visualWidth(s)))
  const valueW = Math.max(56, Math.min(96, Math.round(maxValCols * 6.6) + 12))
  const maxValColsAllowed = Math.max(7, Math.floor((valueW - 8) / 6.4))
  const plotW = Math.max(120, width - labelW - valueW - 12)
  const rowH = 26
  const topPad = 10
  const height = topPad + list.length * rowH + 14

  return h(
    'figure',
    {
      className: joinFigureClass('gazette-figure gazette-econ-chart', figureClass),
      'data-gazette-chart': 'economist-chart',
    },
    h(
      'div',
      { className: 'gazette-econ-chart-head' },
      h('span', { className: 'gazette-econ-tag', style: { backgroundColor: ECONOMIST_RED } }, tag),
      title ? h('div', { className: 'gazette-econ-chart-title', title }, title) : null,
      unit ? h('div', { className: 'gazette-econ-chart-unit' }, `单位：${unit}`) : null,
    ),
    h(
      'svg',
      {
        className: 'gazette-svg gazette-econ-svg',
        viewBox: `0 0 ${width} ${height}`,
        style: { maxWidth: `${width}px` },
        role: 'img',
        'aria-label': title || caption || '数据对照图',
      },
      [0, 0.5, 1].map((frac, idx) => {
        const x = labelW + Math.round(plotW * frac)
        return h('line', {
          key: `grid-${idx}`,
          x1: x,
          y1: 4,
          x2: x,
          y2: height - 8,
          stroke: 'currentColor',
          strokeOpacity: idx === 0 ? 0.35 : 0.14,
          strokeWidth: 1,
        })
      }),
      list.map((it, idx) => {
        const val = Number(it.value)
        const valText = formattedValues[idx]
        const displayLabel = truncateVisual(it.label, maxLabelColsAllowed)
        const barW = Math.max(4, Math.round((Math.abs(val) / maxVal) * plotW))
        const y = topPad + idx * rowH
        const fill = it.highlight ? ECONOMIST_RED : 'currentColor'
        return h(
          'g',
          { key: `row-${idx}` },
          h('title', null, `${it.label}: ${valText}`),
          h(
            'text',
            {
              x: labelW - 8,
              y: y + 14,
              textAnchor: 'end',
              fontSize: 11,
              fontWeight: it.highlight ? 700 : 400,
              fill: 'currentColor',
              opacity: it.highlight ? 0.96 : 0.78,
            },
            displayLabel,
          ),
          h('rect', {
            x: labelW,
            y: y + 4,
            width: barW,
            height: 14,
            rx: 1.5,
            fill,
            fillOpacity: it.highlight ? 0.95 : 0.36,
          }),
          h(
            'text',
            {
              x: labelW + barW + 6,
              y: y + 14,
              fontSize: 11,
              fontWeight: it.highlight ? 700 : 500,
              fill: it.highlight ? ECONOMIST_RED : 'currentColor',
              opacity: it.highlight ? 1 : 0.78,
            },
            truncateVisual(valText, maxValColsAllowed),
          ),
        )
      }),
    ),
    caption ? h('figcaption', { className: 'gazette-figcaption' }, caption) : null,
  )
}

function renderCodeExcerpt(h, { codeExcerpt, path, caption, figureClass }) {
  const lines = String(codeExcerpt || '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .slice(0, 10)
    .join('\n')
  return h(
    'figure',
    {
      className: joinFigureClass('gazette-figure gazette-code-frame', figureClass),
      'data-gazette-chart': 'code-excerpt',
    },
    path ? h('div', { className: 'gazette-code-head' }, path) : null,
    h('pre', { className: 'gazette-code-pre' }, lines || '// 无代码节选'),
    caption ? h('figcaption', { className: 'gazette-figcaption' }, caption) : null,
  )
}

export function renderGazetteInfographic(h, options = {}) {
  const kind = String(options.chartKind || options.kind || 'commit-pulse')
    .trim()
    .toLowerCase()
  if (kind === 'concept-flow') return renderConceptFlow(h, options)
  if (kind === 'before-after') return renderBeforeAfter(h, options)
  if (kind === 'evolution-timeline') return renderEvolutionTimeline(h, options)
  if (kind === 'stat-strip') return renderStatStrip(h, options)
  if (kind === 'economist-chart') return renderEconomistChart(h, options)
  if (kind === 'code-excerpt') return renderCodeExcerpt(h, options)
  if (kind === 'diff-balance') return renderDiffBalance(h, options)
  if (kind === 'category-mix') return renderCategoryMix(h, options)
  return renderCommitPulse(h, options)
}
