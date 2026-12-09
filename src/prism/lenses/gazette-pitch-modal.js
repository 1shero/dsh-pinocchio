/**
 * Stage 1.5 Editorial Pitch Sign-Off Modal for Gazette ("专属报道").
 *
 * Two-column Editor's Desk:
 * - Left: editable topic list (title, angle, per-topic stance override, add/remove, bound file chips)
 * - Right: interactive file tree enforcing full-read caps (Tier 1 <=128KB, Tier 2 <=15MB, Tier 3 <=10MB)
 *          with 📌 persistent tracked-path toggles
 * - Footer: live budget readout + automatic Supplement split (>4 topics or >32,000 est tokens)
 *
 * Zero module-level mutable state.
 */
import { newspaperSvg } from '../../ui/chrome-icons.js'
import {
  GAZETTE_ARC_OPTIONS,
  GAZETTE_CLIENT_FULL_READ_LIMITS,
  GAZETTE_STANCE_OPTIONS,
  GAZETTE_VOICE_OPTIONS,
  estimatePitchTopicsBudget,
  normalizeClientGazetteVoice,
} from '../state.js'

function normalizeRelKey(value) {
  return String(value == null ? '' : value)
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .toLowerCase()
}

function defaultFormatBytes(n) {
  const bytes = Number(n) || 0
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`
  return `${bytes} B`
}

function checkNodeFullReadEligibility(node, eligibilityMap) {
  if (!node || node.type !== 'file') return { eligible: false, reason: 'not-file' }
  const rel = String(node.relPath || '')
  if (eligibilityMap && eligibilityMap[rel]) {
    return eligibilityMap[rel]
  }
  const tier = Number(node.tier) || 4
  const sizeBytes = Math.max(0, Number(node.sizeBytes) || 0)
  if (node.readable === false || tier === 4) return { eligible: false, reason: 'unsupported-tier4' }
  if (tier === 1 && sizeBytes > GAZETTE_CLIENT_FULL_READ_LIMITS.tier1Bytes) {
    return { eligible: false, reason: 'tier1-over-128kb' }
  }
  if (tier === 2 && sizeBytes > GAZETTE_CLIENT_FULL_READ_LIMITS.tier2Bytes) {
    return { eligible: false, reason: 'tier2-over-15mb' }
  }
  if (tier === 3 && sizeBytes > GAZETTE_CLIENT_FULL_READ_LIMITS.tier3Bytes) {
    return { eligible: false, reason: 'tier3-over-10mb' }
  }
  return { eligible: true, reason: 'ok' }
}

function describeIneligibleReason(reason) {
  if (reason === 'tier1-over-128kb') return '超过 128 KB 全文上限'
  if (reason === 'tier2-over-15mb') return '超过 15 MB 富文档上限'
  if (reason === 'tier3-over-10mb') return '超过 10 MB 图片上限'
  if (reason === 'tiny-icon-below-4kb') return '小于 4 KB 图标'
  return '暂不支持全文读取'
}

function indexTreeFiles(node, outMap) {
  if (!node || typeof node !== 'object') return
  if (node.type === 'file' && node.relPath) {
    outMap.set(normalizeRelKey(node.relPath), node)
    outMap.set(node.relPath, node)
    return
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) indexTreeFiles(child, outMap)
  }
}

function derivePitchSeed(modal) {
  const data = (modal && modal.data) || {}
  const editorial = (data && data.editorial) || {}
  const rawTopics = Array.isArray(data.topics) ? data.topics : []
  const topics = rawTopics.map((t, idx) => ({
    id: String((t && t.id) || `topic-${idx + 1}`),
    title: String((t && t.title) || '').trim(),
    angle: String((t && t.angle) || '').trim(),
    centralQuestion: String((t && t.centralQuestion) || '').trim(),
    coherenceScope: String((t && t.coherenceScope) || '').trim(),
    narrativeStance: String((t && t.narrativeStance) || ''),
    narrativeArc: String((t && t.narrativeArc) || 'auto'),
    suggestedVisual: String((t && t.suggestedVisual) || ''),
    filePaths: Array.isArray(t && t.filePaths) ? t.filePaths.slice() : [],
    commitHashes: Array.isArray(t && t.commitHashes) ? t.commitHashes.slice() : [],
    wishlistId: String((t && t.wishlistId) || ''),
    manual: Boolean(t && t.manual),
  }))
  const recommendedVoice = data.recommendedVoice ? normalizeClientGazetteVoice(data.recommendedVoice, '') : ''
  const rawVoice = normalizeClientGazetteVoice(
    recommendedVoice && recommendedVoice !== 'auto' ? recommendedVoice : editorial.toneStyle,
    'auto',
  )
  const voiceDef = GAZETTE_VOICE_OPTIONS.find((v) => v.id === rawVoice) || GAZETTE_VOICE_OPTIONS[0]
  const allowInteractiveWidgets =
    typeof data.allowInteractiveWidgets === 'boolean'
      ? data.allowInteractiveWidgets
      : typeof editorial.allowInteractiveWidgets === 'boolean'
        ? editorial.allowInteractiveWidgets
        : Boolean(voiceDef && voiceDef.widgetsDefaultOn)
  return {
    mastheadTitle: String(data.mastheadTitle || editorial.mastheadTitle || '').trim(),
    narrativeStance: String(editorial.narrativeStance || 'independent'),
    toneStyle: rawVoice,
    recommendedVoice,
    allowInteractiveWidgets,
    topics,
    selectedTopicId: topics[0] ? topics[0].id : '',
    trackedPaths: Array.isArray(editorial.trackedPaths) ? editorial.trackedPaths.slice() : [],
  }
}

export function createGazettePitchModal(deps = {}) {
  const h = deps.h
  const React = deps.React
  const getState = deps.getState
  const prismClient = deps.prismClient
  const formatBytes = typeof deps.formatBytes === 'function' ? deps.formatBytes : defaultFormatBytes

  function GazettePitchModal() {
    const modal = getState().prismPitch
    const seed = derivePitchSeed(modal)

    const [mastheadTitle, setMastheadTitle] = React.useState(seed.mastheadTitle)
    const [narrativeStance, setNarrativeStance] = React.useState(seed.narrativeStance)
    const [toneStyle, setToneStyle] = React.useState(seed.toneStyle)
    const [allowInteractiveWidgets, setAllowInteractiveWidgets] = React.useState(seed.allowInteractiveWidgets)
    const [topics, setTopics] = React.useState(seed.topics)
    const [selectedTopicId, setSelectedTopicId] = React.useState(seed.selectedTopicId)
    const [trackedPaths, setTrackedPaths] = React.useState(seed.trackedPaths)
    const [expandedDirs, setExpandedDirs] = React.useState({})
    const rawFreshCommits = Array.isArray(modal && modal.freshCommits) ? modal.freshCommits : []
    const [scopeMode, setScopeMode] = React.useState('commits')
    const [selectedCommitHashes, setSelectedCommitHashes] = React.useState(() =>
      rawFreshCommits.length > 0 && rawFreshCommits[0] && rawFreshCommits[0].hash ? [rawFreshCommits[0].hash] : [],
    )
    const lastClickedCommitIdx = React.useRef(-1)
    const lastSeedKey = React.useRef('')

    const topicSig =
      modal && modal.data && Array.isArray(modal.data.topics)
        ? modal.data.topics.map((t) => `${(t && t.id) || ''}:${(t && t.title) || ''}`).join(',')
        : ''
    const scopeSig = rawFreshCommits[0] && rawFreshCommits[0].hash ? String(rawFreshCommits[0].hash) : ''
    const openKey =
      modal && modal.open
        ? `${modal.phase || 'pitch'}|${modal.winId || ''}|${modal.path || ''}|${modal.loading ? 'loading' : 'ready'}|${modal.noFreshMaterial ? 'zero' : 'fresh'}|${(modal.data && modal.data.diagnosticRunId) || ''}|${topicSig}|${scopeSig}`
        : ''

    React.useEffect(() => {
      if (!modal || !modal.open) {
        lastSeedKey.current = ''
        lastClickedCommitIdx.current = -1
        return
      }
      if (lastSeedKey.current === openKey) return
      lastSeedKey.current = openKey
      if (modal.phase === 'select-scope') {
        const list = Array.isArray(modal.freshCommits) ? modal.freshCommits : []
        setScopeMode(list.length > 0 ? 'commits' : 'folder')
        setSelectedCommitHashes(list.length > 0 && list[0] && list[0].hash ? [list[0].hash] : [])
        lastClickedCommitIdx.current = list.length > 0 ? 0 : -1
        return
      }
      const next = derivePitchSeed(modal)
      setMastheadTitle(next.mastheadTitle)
      setNarrativeStance(next.narrativeStance)
      setToneStyle(next.toneStyle)
      setAllowInteractiveWidgets(next.allowInteractiveWidgets)
      setTopics(next.topics)
      setSelectedTopicId(next.selectedTopicId)
      setTrackedPaths(next.trackedPaths)
    }, [openKey])

    if (!modal || !modal.open) return null

    if (modal.phase === 'select-scope') {
      const commits = rawFreshCommits
      const selectedSet = new Set(selectedCommitHashes)
      const toggleCommitRow = (idx, event) => {
        const item = commits[idx]
        if (!item || !item.hash) return
        const isShift = Boolean(event && event.shiftKey)
        if (isShift && lastClickedCommitIdx.current >= 0 && lastClickedCommitIdx.current < commits.length) {
          const lo = Math.min(lastClickedCommitIdx.current, idx)
          const hi = Math.max(lastClickedCommitIdx.current, idx)
          const nextSet = new Set(selectedCommitHashes)
          for (let i = lo; i <= hi; i += 1) {
            if (commits[i] && commits[i].hash) nextSet.add(commits[i].hash)
          }
          setSelectedCommitHashes(commits.map((c) => c.hash).filter((sha) => nextSet.has(sha)))
        } else {
          const nextSet = new Set(selectedCommitHashes)
          if (nextSet.has(item.hash)) nextSet.delete(item.hash)
          else nextSet.add(item.hash)
          setSelectedCommitHashes(commits.map((c) => c.hash).filter((sha) => nextSet.has(sha)))
        }
        lastClickedCommitIdx.current = idx
      }
      const canStartScopePitch = scopeMode === 'folder' || selectedCommitHashes.length > 0
      const scopeAddedSum = commits
        .filter((c) => selectedSet.has(c.hash))
        .reduce((sum, c) => sum + (Number(c.added) || 0), 0)
      const scopeRemovedSum = commits
        .filter((c) => selectedSet.has(c.hash))
        .reduce((sum, c) => sum + (Number(c.removed) || 0), 0)
      const loadedCommitCount = Math.max(commits.length, Number(modal.loadedCommitCount) || 0)
      const canLoadMoreCommits = Boolean(modal.hasMoreCommits && loadedCommitCount < 200)
      const loadingMoreCommits = Boolean(modal.loadingMoreCommits)

      return h(
        'div',
        {
          className: 'prism-modal-backdrop open',
          onClick: (event) => {
            if (event && event.target === event.currentTarget && prismClient) {
              prismClient.closeGazettePitch()
            }
          },
        },
        h(
          'div',
          {
            className: 'prism-modal-card prism-pitch-modal gazette-scope-modal',
            role: 'dialog',
            'aria-label': '选择本期报道范围',
            'data-gazette-scope-picker': '1',
          },
          h(
            'div',
            { className: 'prism-modal-head' },
            h(
              'div',
              { className: 'prism-modal-title' },
              '🎯 选择本期报道范围',
              h('span', { className: 'prism-modal-sub' }, '0-Token 本地预选 · 未勾选的提交保留至下期'),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'fm-icon-btn',
                onClick: () => prismClient && prismClient.closeGazettePitch(),
              },
              '✕',
            ),
          ),
          h(
            'div',
            { className: 'prism-modal-body gazette-scope-body' },
            h(
              'div',
              { className: 'gazette-scope-mode-tabs', role: 'tablist' },
              h(
                'button',
                {
                  type: 'button',
                  role: 'tab',
                  'aria-selected': scopeMode === 'commits' ? 'true' : 'false',
                  'data-gazette-scope-mode': 'commits',
                  className: 'gazette-scope-mode-btn' + (scopeMode === 'commits' ? ' is-active' : ''),
                  onClick: () => setScopeMode('commits'),
                },
                `⎇ 按 Commit 专刊（推荐 · ${commits.length} 条未报）`,
              ),
              h(
                'button',
                {
                  type: 'button',
                  role: 'tab',
                  'aria-selected': scopeMode === 'folder' ? 'true' : 'false',
                  'data-gazette-scope-mode': 'folder',
                  className: 'gazette-scope-mode-btn' + (scopeMode === 'folder' ? ' is-active' : ''),
                  onClick: () => setScopeMode('folder'),
                },
                '📁 按目录综合采编',
              ),
            ),
            scopeMode === 'commits'
              ? h(
                  'div',
                  { className: 'gazette-commit-picker-wrap' },
                  h(
                    'div',
                    { className: 'gazette-commit-picker-bar' },
                    h(
                      'span',
                      { className: 'tree-stat' },
                      `${modal.gitBranch ? `分支 ${modal.gitBranch} · ` : ''}已选 ${selectedCommitHashes.length}/${commits.length} 条（+${scopeAddedSum} -${scopeRemovedSum} 行）· 支持 Shift 连选合并多条提交`,
                    ),
                    h(
                      'div',
                      { className: 'prism-actions' },
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'prism-action-btn',
                          'data-gazette-scope-quick': 'latest-one',
                          onClick: () => {
                            setSelectedCommitHashes(commits[0] ? [commits[0].hash] : [])
                            lastClickedCommitIdx.current = commits[0] ? 0 : -1
                          },
                        },
                        '仅选最新 1 条',
                      ),
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'prism-action-btn',
                          'data-gazette-scope-quick': 'select-all',
                          onClick: () => {
                            setSelectedCommitHashes(commits.map((c) => c.hash).filter(Boolean))
                            lastClickedCommitIdx.current = commits.length - 1
                          },
                        },
                        '全选本批',
                      ),
                    ),
                  ),
                  h(
                    'div',
                    { className: 'gazette-commit-list' },
                    commits.map((c, idx) => {
                      const checked = selectedSet.has(c.hash)
                      return h(
                        'div',
                        {
                          key: c.hash || `c-${idx}`,
                          className: 'gazette-commit-row' + (checked ? ' is-checked' : ''),
                          'data-gazette-commit-row': c.hash,
                          onClick: (e) => toggleCommitRow(idx, e),
                        },
                        h('input', {
                          type: 'checkbox',
                          'data-gazette-commit-check': c.hash,
                          checked,
                          onClick: (e) => {
                            if (e && typeof e.stopPropagation === 'function') e.stopPropagation()
                          },
                          onChange: (e) => toggleCommitRow(idx, e),
                        }),
                        h('span', { className: 'gazette-commit-sha' }, c.shortHash || String(c.hash || '').slice(0, 7)),
                        h(
                          'span',
                          { className: 'gazette-commit-subject', title: c.subject || '' },
                          c.subject || '(无标题)',
                        ),
                        h(
                          'span',
                          { className: 'gazette-commit-meta' },
                          h('span', { className: 'prism-diff-add' }, `+${c.added || 0}`),
                          h('span', { className: 'prism-diff-del' }, `-${c.removed || 0}`),
                          c.files ? h('span', { className: 'tree-stat' }, `${c.files} 文件`) : null,
                          c.date ? h('span', { className: 'tree-stat' }, c.date) : null,
                        ),
                      )
                    }),
                    canLoadMoreCommits
                      ? h(
                          'button',
                          {
                            type: 'button',
                            className: 'prism-fold-bar gazette-commit-load-more',
                            'data-gazette-action': 'load-more-commits',
                            disabled: loadingMoreCommits,
                            onClick: () =>
                              prismClient &&
                              typeof prismClient.loadMoreGitCommits === 'function' &&
                              prismClient.loadMoreGitCommits(modal.winId, modal.path, {
                                skip: loadedCommitCount,
                                limit: 20,
                              }),
                          },
                          loadingMoreCommits
                            ? '⏳ 正在加载更多提交…'
                            : `↓ 加载更多提交（+20 条 · 已扫 ${loadedCommitCount} 条）`,
                        )
                      : null,
                  ),
                )
              : h(
                  'div',
                  { className: 'form-card' },
                  h('strong', null, '目录综合采编模式'),
                  h(
                    'div',
                    { className: 'tree-stat' },
                    '主编将扫描整个目录的新鲜文件、持续追踪目录与近期提交历史，自动提炼跨模块综合选题。',
                  ),
                ),
          ),
          h(
            'div',
            { className: 'prism-modal-foot' },
            h(
              'span',
              { className: 'tree-stat' },
              scopeMode === 'commits'
                ? '本期将完整核查所选 Commit 的全部手写改动文件，大改动自动拆分专栏，小改动归入侧栏快讯'
                : '将扫描目录内全部未报增量素材',
            ),
            h(
              'div',
              { className: 'prism-actions' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'prism-action-btn',
                  onClick: () => prismClient && prismClient.closeGazettePitch(),
                },
                '取消',
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'prism-action-btn primary',
                  'data-gazette-action': 'confirm-scope',
                  disabled: !canStartScopePitch,
                  onClick: () => {
                    if (!prismClient || !canStartScopePitch) return
                    const baseOpts = Object.assign({}, modal.defaultOptions || {}, {
                      path: modal.path,
                      selectionMode: scopeMode,
                      selectedCommits: scopeMode === 'commits' ? selectedCommitHashes : [],
                    })
                    delete baseOpts.freshCommits
                    delete baseOpts.gitBranch
                    prismClient.startGazettePitch(modal.winId, baseOpts)
                  },
                },
                scopeMode === 'commits'
                  ? `🚀 开始主编采风（${selectedCommitHashes.length} 条 Commit）`
                  : '🚀 开始目录综合采风',
              ),
            ),
          ),
        ),
      )
    }

    const data = modal.data || {}
    const tree = data.tree || null
    const eligibilityMap = (data && data.fileEligibilityMap) || {}
    const fileByRelKey = new Map()
    if (tree) indexTreeFiles(tree, fileByRelKey)
    for (const rel of Object.keys(eligibilityMap)) {
      const entry = eligibilityMap[rel]
      if (entry && !fileByRelKey.has(normalizeRelKey(rel))) {
        fileByRelKey.set(normalizeRelKey(rel), {
          relPath: rel,
          tier: entry.tier,
          sizeBytes: entry.sizeBytes,
        })
      }
    }

    const activeTopic = topics.find((t) => t.id === selectedTopicId) || (topics.length > 0 ? topics[0] : null)
    const activeTopicId = activeTopic ? activeTopic.id : ''
    const activeFileKeys = new Set((activeTopic ? activeTopic.filePaths : []).map(normalizeRelKey))
    const trackedKeySet = new Set(trackedPaths.map(normalizeRelKey))

    const budget = estimatePitchTopicsBudget(topics, fileByRelKey)
    const validTopics = topics.filter((t) => String(t.title || '').trim())
    const canSubmit = !modal.loading && !modal.submitting && validTopics.length > 0

    const updateTopic = (id, patchObj) => {
      setTopics((prev) => prev.map((t) => (t.id === id ? Object.assign({}, t, patchObj) : t)))
    }

    const addManualTopic = () => {
      const nextId = `manual-${Date.now()}-${topics.length + 1}`
      const nextTopic = {
        id: nextId,
        title: `新报道选题 ${topics.length + 1}`,
        angle: '围绕选定文件展开深度调查报道',
        centralQuestion: '',
        coherenceScope: '',
        narrativeStance: '',
        narrativeArc: 'auto',
        suggestedVisual: '',
        filePaths: [],
        commitHashes: [],
        wishlistId: '',
        manual: true,
      }
      setTopics((prev) => prev.concat([nextTopic]))
      setSelectedTopicId(nextId)
    }

    const removeTopic = (id) => {
      setTopics((prev) => {
        const filtered = prev.filter((t) => t.id !== id)
        if (selectedTopicId === id) {
          setSelectedTopicId(filtered[0] ? filtered[0].id : '')
        }
        return filtered
      })
    }

    const toggleFileOnActiveTopic = (relPath) => {
      if (!activeTopicId) return
      const key = normalizeRelKey(relPath)
      setTopics((prev) =>
        prev.map((t) => {
          if (t.id !== activeTopicId) return t
          const exists = (t.filePaths || []).some((p) => normalizeRelKey(p) === key)
          const nextFiles = exists
            ? (t.filePaths || []).filter((p) => normalizeRelKey(p) !== key)
            : (t.filePaths || []).concat([relPath])
          return Object.assign({}, t, { filePaths: nextFiles })
        }),
      )
    }

    const toggleTrackedPath = (relPath) => {
      const key = normalizeRelKey(relPath)
      setTrackedPaths((prev) => {
        const exists = prev.some((p) => normalizeRelKey(p) === key)
        return exists ? prev.filter((p) => normalizeRelKey(p) !== key) : prev.concat([relPath])
      })
    }

    const renderTreeNodes = (node, depth = 0) => {
      if (!node) return null
      if (node.type === 'dir') {
        const children = Array.isArray(node.children) ? node.children : []
        if (depth === 0) {
          return children.map((child) => renderTreeNodes(child, depth + 1))
        }
        const rel = String(node.relPath || node.name || '')
        const isOpen = expandedDirs[rel] !== false
        const isPinned = trackedKeySet.has(normalizeRelKey(rel))
        return h(
          'div',
          { key: `dir-${rel}`, className: 'prism-pitch-tree-dir' },
          h(
            'div',
            { className: 'prism-pitch-tree-row is-dir', style: { paddingLeft: `${(depth - 1) * 14}px` } },
            h(
              'button',
              {
                type: 'button',
                className: 'fm-icon-btn prism-tree-exp',
                onClick: () => setExpandedDirs((prev) => Object.assign({}, prev, { [rel]: !isOpen })),
              },
              isOpen ? '▾' : '▸',
            ),
            h('span', { className: 'prism-pitch-tree-name' }, `📁 ${node.name}`),
            h(
              'button',
              {
                type: 'button',
                className: 'fm-icon-btn prism-pitch-pin' + (isPinned ? ' is-pinned' : ''),
                'data-gazette-track-toggle': rel,
                'aria-pressed': isPinned ? 'true' : 'false',
                title: isPinned ? '取消持续追踪此目录' : '持续追踪此目录（未来有新改动自动优先报道）',
                onClick: (e) => {
                  if (e && e.stopPropagation) e.stopPropagation()
                  toggleTrackedPath(rel)
                },
              },
              '📌',
            ),
          ),
          isOpen ? children.map((child) => renderTreeNodes(child, depth + 1)) : null,
        )
      }

      const rel = String(node.relPath || node.name || '')
      const elig = checkNodeFullReadEligibility(node, eligibilityMap)
      const disabled = !elig.eligible || !activeTopicId
      const checked = activeFileKeys.has(normalizeRelKey(rel))
      const isPinned = trackedKeySet.has(normalizeRelKey(rel))
      return h(
        'div',
        {
          key: `file-${rel}`,
          className:
            'prism-pitch-tree-row is-file' + (!elig.eligible ? ' is-ineligible' : '') + (checked ? ' is-bound' : ''),
          style: { paddingLeft: `${Math.max(0, depth - 1) * 14}px` },
          title: elig.eligible ? rel : `${rel} — ${describeIneligibleReason(elig.reason)}`,
        },
        h('input', {
          type: 'checkbox',
          'data-gazette-file-check': rel,
          checked,
          disabled,
          onChange: () => {
            if (!disabled) toggleFileOnActiveTopic(rel)
          },
        }),
        h('span', { className: 'prism-pitch-tree-name' }, node.name || rel),
        h('span', { className: 'tree-stat prism-pitch-tree-size' }, formatBytes(node.sizeBytes)),
        !elig.eligible
          ? h('span', { className: 'prism-pill is-warn' }, describeIneligibleReason(elig.reason))
          : Number(node.tier) === 2
            ? h('span', { className: 'prism-pill' }, '全文可读')
            : null,
        h(
          'button',
          {
            type: 'button',
            className: 'fm-icon-btn prism-pitch-pin' + (isPinned ? ' is-pinned' : ''),
            'data-gazette-track-toggle': rel,
            'aria-pressed': isPinned ? 'true' : 'false',
            title: isPinned ? '取消持续追踪此文件' : '持续追踪此文件（修改时自动优先报道）',
            onClick: (e) => {
              if (e && e.stopPropagation) e.stopPropagation()
              toggleTrackedPath(rel)
            },
          },
          '📌',
        ),
      )
    }

    return h(
      'div',
      {
        className: 'prism-modal-backdrop open',
        onClick: (event) => {
          if (event && event.target === event.currentTarget && !modal.submitting && prismClient) {
            prismClient.closeGazettePitch()
          }
        },
      },
      h(
        'div',
        { className: 'prism-modal-card prism-pitch-modal', role: 'dialog', 'aria-label': '专属报道选题定稿台' },
        h(
          'div',
          { className: 'prism-modal-head' },
          h('div', { className: 'prism-modal-title' }, newspaperSvg(h, { size: 14 }), '编辑部选题定稿台'),
          h(
            'button',
            {
              type: 'button',
              className: 'fm-icon-btn',
              disabled: Boolean(modal.submitting),
              onClick: () => prismClient && prismClient.closeGazettePitch(),
            },
            '✕',
          ),
        ),
        modal.loading
          ? h(
              'div',
              { className: 'prism-modal-body' },
              h('div', { className: 'fm-note' }, '主编正在侦察目录新鲜素材与 Git 演进脉络，请稍候…'),
            )
          : h(
              'div',
              { className: 'prism-modal-body prism-pitch-body' },
              modal.noFreshMaterial
                ? h(
                    'div',
                    { className: 'form-card prism-pitch-zero-banner', 'data-gazette-zero-banner': '1' },
                    h('strong', null, '自上期出刊以来暂无新改动素材（已零 Token 拦截重复报道）'),
                    h(
                      'div',
                      { className: 'tree-stat' },
                      modal.error ||
                        '你可以选择「重排当前期」用全新角度重写，或点击下方「+ 手动新增选题」自行指定文件出刊。',
                    ),
                    h(
                      'div',
                      { className: 'prism-actions' },
                      h(
                        'button',
                        {
                          type: 'button',
                          className: 'prism-action-btn primary',
                          'data-gazette-action': 'reprint-current',
                          onClick: () => {
                            if (!prismClient) return
                            if (typeof prismClient.closeGazettePitch === 'function') prismClient.closeGazettePitch()
                            prismClient.startGazettePitch(modal.winId, { path: modal.path, reprintCurrent: true })
                          },
                        },
                        '↻ 重排当前期',
                      ),
                    ),
                  )
                : modal.error
                  ? h('div', { className: 'form-card prism-danger-card' }, h('span', null, modal.error))
                  : null,
              data.selectionMode === 'commits' && Array.isArray(data.selectedCommits) && data.selectedCommits.length > 0
                ? h(
                    'div',
                    { className: 'form-card gazette-pitch-scope-banner', 'data-gazette-pitch-scope': 'commits' },
                    h(
                      'strong',
                      null,
                      `🎯 Commit 专刊范围：${data.selectedCommits.map((s) => String(s).slice(0, 7)).join(' · ')}`,
                    ),
                    h(
                      'span',
                      { className: 'tree-stat' },
                      data.commitManifest
                        ? `手写改动 ${data.commitManifest.handwrittenCount || 0} 个文件${data.commitManifest.generatedCount ? `（另含 ${data.commitManifest.generatedCount} 份构建产物摘要）` : ''}${Array.isArray(data.briefCandidates) && data.briefCandidates.length > 0 ? ` · 侧栏快讯 ${data.briefCandidates.length} 条` : ''}`
                        : `共锁定 ${data.selectedCommits.length} 条提交`,
                    ),
                  )
                : null,
              h(
                'div',
                { className: 'prism-pitch-controls form-card' },
                h(
                  'div',
                  { className: 'form-row' },
                  h('span', null, '刊头名称'),
                  h('input', {
                    type: 'text',
                    className: 'form-input',
                    'data-gazette-masthead-input': '1',
                    placeholder: '留空则由主编自动拟定刊名',
                    maxLength: 48,
                    value: mastheadTitle,
                    onChange: (e) => setMastheadTitle((e && e.target && e.target.value) || ''),
                  }),
                ),
                h(
                  'div',
                  { className: 'form-row prism-pitch-style-row' },
                  h(
                    'label',
                    { className: 'prism-pitch-select-group' },
                    h(
                      'span',
                      null,
                      seed.recommendedVoice ? `刊物文风（主编推荐：${seed.recommendedVoice}）` : '刊物文风流派',
                    ),
                    h(
                      'select',
                      {
                        className: 'form-select',
                        'data-gazette-tone': '1',
                        value: toneStyle,
                        onChange: (e) => {
                          const nextVoice = (e && e.target && e.target.value) || 'auto'
                          setToneStyle(nextVoice)
                          const def = GAZETTE_VOICE_OPTIONS.find((v) => v.id === nextVoice)
                          if (def && nextVoice !== 'auto') {
                            setAllowInteractiveWidgets(Boolean(def.widgetsDefaultOn))
                          }
                        },
                      },
                      GAZETTE_VOICE_OPTIONS.map((opt) =>
                        h('option', { key: opt.id, value: opt.id }, `${opt.label} (${opt.badge}) — ${opt.desc}`),
                      ),
                    ),
                  ),
                  h(
                    'label',
                    { className: 'prism-pitch-select-group' },
                    h('span', null, '默认叙事立场'),
                    h(
                      'select',
                      {
                        className: 'form-select',
                        'data-gazette-stance': '1',
                        value: narrativeStance,
                        onChange: (e) => setNarrativeStance((e && e.target && e.target.value) || 'independent'),
                      },
                      GAZETTE_STANCE_OPTIONS.map((opt) =>
                        h('option', { key: opt.id, value: opt.id }, `${opt.label}（${opt.desc}）`),
                      ),
                    ),
                  ),
                ),
                h(
                  'div',
                  { className: 'form-row' },
                  h(
                    'label',
                    { className: 'prism-check-label' },
                    h('input', {
                      type: 'checkbox',
                      'data-gazette-allow-widgets': '1',
                      checked: Boolean(allowInteractiveWidgets),
                      onChange: (e) => setAllowInteractiveWidgets(Boolean(e && e.target && e.target.checked)),
                    }),
                    '⚡ 允许嵌入离线沙盒可交互 HTML 演示组件（3b1b / 科学画报 / 工程深潜 默认开启）',
                  ),
                ),
              ),
              h(
                'div',
                { className: 'prism-pitch-split' },
                h(
                  'div',
                  { className: 'prism-pitch-col-left' },
                  h(
                    'div',
                    { className: 'prism-pitch-col-head' },
                    h('strong', null, `拟定选题列表（${topics.length} 篇 · 默认上限 4 篇）`),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'prism-action-btn',
                        'data-gazette-action': 'add-topic',
                        onClick: addManualTopic,
                      },
                      '+ 手动新增选题',
                    ),
                  ),
                  topics.length === 0
                    ? h(
                        'div',
                        { className: 'fm-note' },
                        '当前暂无选题，点击右上角「+ 手动新增选题」并在右侧勾选相关文件。',
                      )
                    : topics.map((topic, idx) => {
                        const isSelected = topic.id === activeTopicId
                        return h(
                          'div',
                          {
                            key: topic.id,
                            className: 'form-card prism-pitch-topic-card' + (isSelected ? ' is-selected' : ''),
                            'data-gazette-topic-card': topic.id,
                            onClick: () => setSelectedTopicId(topic.id),
                          },
                          h(
                            'div',
                            { className: 'prism-pitch-topic-head' },
                            h('span', { className: 'prism-pill' }, idx === 0 ? '头版头条' : `专栏 #${idx}`),
                            topic.wishlistId ? h('span', { className: 'prism-pill' }, '点名必报') : null,
                            topic.manual ? h('span', { className: 'prism-pill' }, '手动新增') : null,
                            h(
                              'button',
                              {
                                type: 'button',
                                className: 'fm-icon-btn',
                                'data-gazette-action': 'remove-topic',
                                'data-topic-id': topic.id,
                                title: '删除此选题',
                                onClick: (e) => {
                                  if (e && e.stopPropagation) e.stopPropagation()
                                  removeTopic(topic.id)
                                },
                              },
                              '✕',
                            ),
                          ),
                          h('input', {
                            type: 'text',
                            className: 'form-input',
                            'data-gazette-topic-title': topic.id,
                            placeholder: '报道标题（≤48字）',
                            maxLength: 64,
                            value: topic.title,
                            onChange: (e) => updateTopic(topic.id, { title: (e && e.target && e.target.value) || '' }),
                          }),
                          h('input', {
                            type: 'text',
                            className: 'form-input',
                            'data-gazette-topic-question': topic.id,
                            placeholder: '核心问题意识（这篇报道究竟要回答哪一个具体问题？≤80字）',
                            maxLength: 100,
                            value: topic.centralQuestion || '',
                            onChange: (e) =>
                              updateTopic(topic.id, { centralQuestion: (e && e.target && e.target.value) || '' }),
                          }),
                          h('input', {
                            type: 'text',
                            className: 'form-input',
                            'data-gazette-topic-angle': topic.id,
                            placeholder: '采写角度与核心关注点',
                            maxLength: 140,
                            value: topic.angle,
                            onChange: (e) => updateTopic(topic.id, { angle: (e && e.target && e.target.value) || '' }),
                          }),
                          h(
                            'div',
                            { className: 'form-row' },
                            h('span', { className: 'tree-stat' }, '单篇立场'),
                            h(
                              'select',
                              {
                                className: 'form-select',
                                'data-gazette-topic-stance': topic.id,
                                value: topic.narrativeStance || '',
                                onChange: (e) =>
                                  updateTopic(topic.id, { narrativeStance: (e && e.target && e.target.value) || '' }),
                              },
                              h('option', { value: '' }, '跟随默认'),
                              GAZETTE_STANCE_OPTIONS.map((opt) =>
                                h('option', { key: opt.id, value: opt.id }, opt.label),
                              ),
                            ),
                            h('span', { className: 'tree-stat' }, '叙事弧光'),
                            h(
                              'select',
                              {
                                className: 'form-select',
                                'data-gazette-topic-arc': topic.id,
                                value: topic.narrativeArc || 'auto',
                                onChange: (e) =>
                                  updateTopic(topic.id, { narrativeArc: (e && e.target && e.target.value) || 'auto' }),
                              },
                              GAZETTE_ARC_OPTIONS.map((opt) => h('option', { key: opt.id, value: opt.id }, opt.label)),
                            ),
                          ),
                          h(
                            'div',
                            { className: 'prism-pitch-topic-files' },
                            (topic.filePaths || []).length === 0
                              ? h('span', { className: 'tree-stat' }, '未绑定文件（点击此卡片后在右侧勾选）')
                              : (topic.filePaths || []).map((fp) =>
                                  h(
                                    'span',
                                    { key: fp, className: 'prism-pill' },
                                    fp,
                                    h(
                                      'button',
                                      {
                                        type: 'button',
                                        className: 'prism-pill-x',
                                        onClick: (e) => {
                                          if (e && e.stopPropagation) e.stopPropagation()
                                          setSelectedTopicId(topic.id)
                                          updateTopic(topic.id, {
                                            filePaths: (topic.filePaths || []).filter((p) => p !== fp),
                                          })
                                        },
                                      },
                                      '×',
                                    ),
                                  ),
                                ),
                          ),
                        )
                      }),
                ),
                h(
                  'div',
                  { className: 'prism-pitch-col-right' },
                  h(
                    'div',
                    { className: 'prism-pitch-col-head' },
                    h(
                      'strong',
                      null,
                      activeTopic ? `为「${activeTopic.title || '当前选题'}」勾选全文素材` : '目录素材树',
                    ),
                    h('span', { className: 'tree-stat' }, `📌 已追踪 ${trackedPaths.length} 项`),
                  ),
                  h(
                    'div',
                    { className: 'prism-pitch-tree-box' },
                    tree ? renderTreeNodes(tree, 0) : h('div', { className: 'fm-note' }, '当前目录暂无可展示文件树'),
                  ),
                ),
              ),
              budget.needsSupplement
                ? h(
                    'div',
                    { className: 'form-card prism-pitch-supplement-banner', 'data-gazette-supplement-banner': '1' },
                    h(
                      'strong',
                      null,
                      `📰 本期选材超出单期版面容量（${budget.topicCount} 篇 / 预计约 ${budget.totalTokens.toLocaleString()} Tokens）`,
                    ),
                    h(
                      'div',
                      { className: 'tree-stat' },
                      '为保证每篇报道深度与全文质量，系统将按序拆分为「正刊（前 4 篇）」+「增刊」连续印制并分别归档。',
                    ),
                  )
                : null,
            ),
        h(
          'div',
          { className: 'prism-modal-foot' },
          h(
            'span',
            { className: 'tree-stat' },
            `已选 ${validTopics.length} 篇选题 · 预估全文投入约 ${budget.totalTokens.toLocaleString()} Tokens（严格全文读取，不切片）`,
          ),
          h(
            'div',
            { className: 'prism-actions' },
            h(
              'button',
              {
                type: 'button',
                className: 'prism-action-btn',
                disabled: Boolean(modal.submitting),
                onClick: () => prismClient && prismClient.closeGazettePitch(),
              },
              '取消',
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'prism-action-btn primary',
                'data-gazette-action': 'confirm-publish',
                disabled: !canSubmit,
                onClick: () => {
                  if (!prismClient || !canSubmit) return
                  prismClient.confirmGazettePublish(modal.winId, {
                    path: modal.path,
                    mastheadTitle,
                    narrativeStance,
                    toneStyle,
                    allowInteractiveWidgets: Boolean(allowInteractiveWidgets),
                    approvedTopics: validTopics.map((t) => ({
                      id: t.id,
                      title: t.title.trim(),
                      angle: t.angle.trim(),
                      centralQuestion: String(t.centralQuestion || '').trim(),
                      coherenceScope: String(t.coherenceScope || '').trim(),
                      narrativeStance: t.narrativeStance || narrativeStance,
                      narrativeArc: t.narrativeArc || 'auto',
                      suggestedVisual: t.suggestedVisual || '',
                      filePaths: t.filePaths || [],
                      commitHashes: t.commitHashes || [],
                      wishlistId: t.wishlistId || '',
                    })),
                    trackedPaths,
                    selectionMode: data.selectionMode || undefined,
                    selectedCommits: Array.isArray(data.selectedCommits) ? data.selectedCommits : undefined,
                    briefCandidates: Array.isArray(data.briefCandidates) ? data.briefCandidates : undefined,
                    splitSupplements: Boolean(budget.needsSupplement),
                    reprintCurrent: Boolean((modal.data && modal.data.reprintCurrent) || modal.reprintCurrent),
                  })
                },
              },
              modal.submitting
                ? '撰稿印制中…'
                : budget.needsSupplement
                  ? '📰 拆分为正刊 + 增刊并签发'
                  : '✍️ 签发定稿 · 开始撰稿',
            ),
          ),
        ),
      ),
    )
  }

  return { GazettePitchModal }
}
