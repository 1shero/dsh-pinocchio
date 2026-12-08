/**
 * Single-Card Focus View (`src/upstream/board-focus.js`):
 * - Pinned path breadcrumb: `★ 原点 ← … ← 当前节点`
 * - High-contrast large reading typography for current node's ≤150-char summary + verified quote
 * - Clickable upstream capsules to step further upstream (or primary `↖ 继续向上溯流` button)
 * - 1-line follow-up question box + `✓ 我懂了`
 *
 * Zero module-level mutable state.
 */
import { buildPathToOrigin } from './layout.js'
import { UPSTREAM_KIND_META } from './board-canvas.js'
import { filterVisibleBoardGraph, formatSourceCoord } from './format.js'

export function createUpstreamBoardFocus(deps = {}) {
  const h = deps.h
  const React = deps.React

  function UpstreamBoardFocus(props) {
    const board = props.board || {}
    const allNodes = Array.isArray(props.nodes) ? props.nodes : []
    const allEdges = Array.isArray(props.edges) ? props.edges : []
    const auditEnabled = Boolean(board.auditEnabled)
    const originNodeId = String(board.originNodeId || 'origin')
    const busy = Boolean(props.busy)

    const onSelectFocusNode = typeof props.onSelectFocusNode === 'function' ? props.onSelectFocusNode : () => {}
    const onExpandNode = typeof props.onExpandNode === 'function' ? props.onExpandNode : () => {}
    const onToggleUnderstood = typeof props.onToggleUnderstood === 'function' ? props.onToggleUnderstood : () => {}
    const onJumpToSource = typeof props.onJumpToSource === 'function' ? props.onJumpToSource : () => {}

    const [draft, setDraft] = React.useState('')

    const { visibleNodes, visibleEdges } = filterVisibleBoardGraph(allNodes, allEdges, auditEnabled)

    const currentNode =
      visibleNodes.find((n) => n.nodeId === props.focusNodeId) ||
      visibleNodes.find((n) => n.nodeId === originNodeId) ||
      visibleNodes[0] ||
      null

    React.useEffect(() => {
      setDraft('')
    }, [currentNode && currentNode.nodeId])

    if (!currentNode) {
      return h('div', { className: 'fm-upstream-focus-empty' }, '暂无节点')
    }

    const crumbs = buildPathToOrigin(visibleNodes, visibleEdges, originNodeId, currentNode.nodeId)
    const upstreamEdges = visibleEdges.filter((e) => e.toNodeId === currentNode.nodeId)
    const upstreamNodes = upstreamEdges
      .map((e) => ({
        edge: e,
        node: visibleNodes.find((n) => n.nodeId === e.fromNodeId) || null,
      }))
      .filter((item) => item.node)
    const meta = UPSTREAM_KIND_META[currentNode.kind] || UPSTREAM_KIND_META.concept

    return h(
      'div',
      { className: 'fm-upstream-focus', 'data-upstream-focus-view': '1' },
      h(
        'nav',
        { className: 'fm-upstream-crumbs', 'aria-label': '溯流路径面包屑' },
        crumbs.map((node, idx) => {
          const isCurrent = node.nodeId === currentNode.nodeId
          const nMeta = UPSTREAM_KIND_META[node.kind] || UPSTREAM_KIND_META.concept
          return [
            idx > 0 ? h('span', { key: 'sep-' + idx, className: 'fm-upstream-crumb-sep' }, '←') : null,
            h(
              'button',
              {
                key: node.nodeId,
                type: 'button',
                className: 'fm-upstream-crumb-btn' + (isCurrent ? ' is-current' : ''),
                onClick: () => onSelectFocusNode(node.nodeId),
              },
              `${nMeta.icon} ${isCurrent && idx > 0 ? '正在看：' : ''}${node.label}`,
            ),
          ]
        }),
      ),
      h(
        'div',
        { className: 'fm-upstream-focus-scroll' },
        h(
          'article',
          { className: `fm-upstream-focus-card ${meta.cls}` },
          h(
            'div',
            { className: 'fm-upstream-focus-head' },
            h('span', { className: `fm-upstream-kind-pill ${meta.cls}` }, `${meta.icon} ${meta.label}`),
            h(
              'button',
              {
                type: 'button',
                className: 'fm-upstream-act-btn' + (currentNode.understood ? ' is-done' : ''),
                onClick: () => onToggleUnderstood(currentNode.nodeId, !currentNode.understood),
              },
              currentNode.understood ? '✓ 我已懂' : '✓ 我懂了',
            ),
          ),
          h('h3', { className: 'fm-upstream-focus-title' }, currentNode.label),
          h('p', { className: 'fm-upstream-focus-body' }, currentNode.summary150 || currentNode.brief35 || ''),
          currentNode.sourceVerified && currentNode.sourcePath
            ? h(
                'div',
                { className: 'fm-upstream-source-card is-large', 'data-upstream-verified-source': '1' },
                h(
                  'div',
                  { className: 'fm-upstream-source-head' },
                  h('span', { className: 'fm-upstream-source-coord' }, formatSourceCoord(currentNode)),
                  h(
                    'button',
                    {
                      type: 'button',
                      className: 'fm-upstream-jump-btn',
                      'data-upstream-jump-btn': '1',
                      onClick: () => onJumpToSource(currentNode),
                    },
                    '↗ 直达原文',
                  ),
                ),
                currentNode.sourceQuote
                  ? h('pre', { className: 'fm-upstream-source-quote' }, currentNode.sourceQuote)
                  : null,
              )
            : null,
        ),
        h(
          'section',
          { className: 'fm-upstream-focus-upstreams' },
          h(
            'div',
            { className: 'fm-upstream-focus-sec-head' },
            h(
              'span',
              null,
              upstreamNodes.length > 0 ? `直接上游前置（${upstreamNodes.length}）` : '尚未展开此节点的上游前置',
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'fm-upstream-act-btn is-primary',
                disabled: busy,
                onClick: () => onExpandNode(currentNode.nodeId, ''),
              },
              upstreamNodes.length > 0 ? '↖ 继续补充上游' : '↖ 继续向上溯流',
            ),
          ),
          upstreamNodes.length > 0
            ? h(
                'div',
                { className: 'fm-upstream-capsule-grid' },
                upstreamNodes.map(({ edge, node }) => {
                  const uMeta = UPSTREAM_KIND_META[node.kind] || UPSTREAM_KIND_META.concept
                  return h(
                    'button',
                    {
                      key: node.nodeId,
                      type: 'button',
                      className: `fm-upstream-capsule ${uMeta.cls}` + (node.understood ? ' is-understood' : ''),
                      onClick: () => onSelectFocusNode(node.nodeId),
                    },
                    h(
                      'div',
                      { className: 'fm-upstream-capsule-top' },
                      h('span', null, `${uMeta.icon} ${node.label}`),
                      edge.label ? h('span', { className: 'fm-upstream-capsule-rel' }, edge.label) : null,
                    ),
                    h('div', { className: 'fm-upstream-capsule-brief' }, node.brief35 || node.summary150 || ''),
                  )
                }),
              )
            : null,
        ),
      ),
      h(
        'form',
        {
          className: 'fm-upstream-focus-foot',
          onSubmit: (event) => {
            if (event && typeof event.preventDefault === 'function') event.preventDefault()
            const q = String(draft || '').trim()
            if (!q || busy) return
            setDraft('')
            onExpandNode(currentNode.nodeId, q)
          },
        },
        h('input', {
          type: 'text',
          className: 'fm-upstream-followup-input',
          disabled: busy,
          placeholder: `围绕「${currentNode.label}」继续追问（回车溯流）…`,
          value: draft,
          onChange: (e) => setDraft(e && e.target ? e.target.value : ''),
        }),
        h(
          'button',
          { type: 'submit', className: 'fm-upstream-act-btn is-primary', disabled: busy || !draft.trim() },
          '💬 追问',
        ),
      ),
    )
  }

  return { UpstreamBoardFocus }
}
