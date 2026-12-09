/**
 * Wave 1 hybrid conversation search: 0ms local keyword filtering over original
 * text + optional user-instructed AI curation (✨ AI 精选) drawer.
 * Zero module-level mutable state.
 */

import { renderTurnBadge } from './dsh-primitives.js'
import { PHASE_TYPES } from './phase-editor.js'

function firstOriginalLine(text, maxChars = 48) {
  const clean = String(text || '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l && !/^(```|~~~)/.test(l))
  if (!clean) return ''
  const compact = clean.replace(/\s+/g, ' ').trim()
  const chars = Array.from(compact)
  return chars.length <= maxChars ? compact : chars.slice(0, maxChars).join('') + '…'
}

function makeSnippet(text, token) {
  const clean = String(text || '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!clean) return ''
  const chars = Array.from(clean)
  if (!token) return chars.length <= 88 ? clean : chars.slice(0, 88).join('') + '…'
  const lowerChars = Array.from(clean.toLowerCase())
  const tokenChars = Array.from(String(token).toLowerCase())
  let idx = -1
  for (let i = 0; i <= lowerChars.length - tokenChars.length; i += 1) {
    let ok = true
    for (let j = 0; j < tokenChars.length; j += 1) {
      if (lowerChars[i + j] !== tokenChars[j]) {
        ok = false
        break
      }
    }
    if (ok) {
      idx = i
      break
    }
  }
  if (idx < 0) return chars.length <= 88 ? clean : chars.slice(0, 88).join('') + '…'
  const start = Math.max(0, idx - 22)
  const end = Math.min(chars.length, idx + tokenChars.length + 58)
  return (start > 0 ? '…' : '') + chars.slice(start, end).join('') + (end < chars.length ? '…' : '')
}

/**
 * Exclude turns already surfaced in AI curation from the local keyword hit list
 * below so each turn appears once. Pure function.
 */
export function excludeAiMatchesFromLocalHits(localHits, aiMatches) {
  const hits = Array.isArray(localHits) ? localHits : []
  const matches = Array.isArray(aiMatches) ? aiMatches : []
  if (hits.length === 0 || matches.length === 0) return hits
  const aiTurnSet = new Set(matches.map((m) => Number(m && m.turn)).filter((n) => Number.isFinite(n) && n > 0))
  if (aiTurnSet.size === 0) return hits
  return hits.filter((hit) => !aiTurnSet.has(Number(hit && hit.turn)))
}

/**
 * 0ms client-side whitespace-tokenized keyword filter across original user prompts,
 * original assistant full texts, and changed file names. Always renders original
 * text snippets (never compacted summaries).
 */
export function filterTurnsLocally(turns, rawQuery) {
  const list = Array.isArray(turns) ? turns : []
  const query = String(rawQuery == null ? '' : rawQuery).trim()
  if (!query || list.length === 0) return []

  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return []

  const results = []
  for (const turn of list) {
    if (!turn || typeof turn !== 'object') continue
    const userRaw = String(turn.userText || turn.userExcerpt || '')
    const fullRaw = String(turn.fullText || '')
    const filesStr = Array.isArray(turn.changedFiles) ? turn.changedFiles.join(' ') : ''
    const userLower = userRaw.toLowerCase()
    const fullLower = fullRaw.toLowerCase()
    const filesLower = filesStr.toLowerCase()

    let score = 0
    let matchedAll = true
    let matchedField = 'fullText'
    for (const token of tokens) {
      let tokenScore = 0
      if (filesLower.includes(token)) {
        tokenScore = Math.max(tokenScore, 5)
        matchedField = 'changedFiles'
      }
      if (userLower.includes(token)) {
        tokenScore = Math.max(tokenScore, 3)
        if (matchedField === 'fullText') matchedField = 'user'
      }
      if (fullLower.includes(token)) {
        tokenScore = Math.max(tokenScore, 1)
      }
      if (tokenScore === 0) {
        matchedAll = false
        break
      }
      score += tokenScore
    }
    if (!matchedAll) continue

    const primaryToken = tokens[0]
    let snippetSource = fullRaw || userRaw
    if (matchedField === 'changedFiles') snippetSource = filesStr
    else if (matchedField === 'user') snippetSource = userRaw || fullRaw
    else if (!fullLower.includes(primaryToken) && userLower.includes(primaryToken)) {
      snippetSource = userRaw
    }

    results.push({
      turn: turn.turn,
      displayTurn: turn.displayTurn,
      displayBadgeKind: turn.displayBadgeKind,
      displayBadgeLabel: turn.displayBadgeLabel,
      seq: turn.seq,
      anchorKey: turn.anchorKey,
      title22: turn.title22,
      userExcerpt: turn.userExcerpt || firstOriginalLine(userRaw),
      fullText: fullRaw,
      score,
      matchedField,
      snippet: makeSnippet(snippetSource, primaryToken),
    })
  }

  results.sort((a, b) => b.score - a.score || b.turn - a.turn)
  return results
}

export function createTurnSearchBar(deps) {
  const h = deps.h
  const React = deps.React
  const primitives = deps.primitives
  const rpc = deps.rpc

  function TurnSearchBar(props) {
    const sessionId = String(props.sessionId || '')
    const turns = Array.isArray(props.turns) ? props.turns : []
    const phases = Array.isArray(props.phases) ? props.phases : []
    const phaseChaptersEnabled = props.phaseChaptersEnabled === true
    const hasMore = Boolean(props.hasMore)
    const aiSearchEnabled = props.aiSearchEnabled !== false
    const turnSummaryClient = props.turnSummaryClient || null
    const onLoadEarlier = typeof props.onLoadEarlier === 'function' ? props.onLoadEarlier : null
    const onJumpToTurn = typeof props.onJumpToTurn === 'function' ? props.onJumpToTurn : null
    const onClose = typeof props.onClose === 'function' ? props.onClose : null

    const renderSearchTurnBadge = (item, fallbackTurn) =>
      renderTurnBadge(h, item, { fallbackTurn, turnClassName: 'fm-ai-search-turn' })

    const renderPhaseBadgeForTurn = (turnNum, turnSeq = 0) => {
      if (!phaseChaptersEnabled || phases.length === 0) return null
      const seq = Number(turnSeq) || 0
      const owner = phases.find((p) => {
        const ps = Number(p && p.startSeq) || 0
        const pe = Number(p && p.endSeq) || 0
        if (ps > 0 && pe >= ps && seq > 0) return seq >= ps && seq <= pe
        return turnNum >= p.startTurn && turnNum <= p.endTurn
      })
      if (!owner) {
        return h('span', { className: 'fm-ph-meta-tag' }, '进行中')
      }
      const info = PHASE_TYPES[owner.phaseType] || PHASE_TYPES.implement
      return h(
        'span',
        { className: `fm-ph-pill fm-ph-type-${info.key}` },
        h('span', { className: 'fm-ph-pill-dot', 'aria-hidden': 'true' }),
        owner.title18 || `阶段 ${owner.ordinal}`,
      )
    }

    const readSaved = (sid) =>
      sid && turnSummaryClient && typeof turnSummaryClient.getSearchState === 'function'
        ? turnSummaryClient.getSearchState(sid)
        : {
            query: '',
            aiOpen: false,
            aiPrompt: '',
            aiState: { loading: false, query: '', mode: '', matches: [], error: '', cached: false },
          }

    const initialSaved = readSaved(sessionId)
    const [query, setQueryRaw] = React.useState(initialSaved.query)
    const [aiOpen, setAiOpenRaw] = React.useState(initialSaved.aiOpen && aiSearchEnabled)
    const [aiPrompt, setAiPromptRaw] = React.useState(initialSaved.aiPrompt)
    const [aiState, setAiStateRaw] = React.useState(initialSaved.aiState)
    const [historyItems, setHistoryItems] = React.useState([])
    const inputRef = React.useRef(null)
    const aiInputRef = React.useRef(null)
    const tokenBySessionRef = React.useRef(null)
    const lastSessionRef = React.useRef(sessionId)
    const mountedRef = React.useRef(true)

    const tokenMap = () => {
      if (!tokenBySessionRef.current) tokenBySessionRef.current = new Map()
      return tokenBySessionRef.current
    }
    const currentTokenFor = (sid) => (sid ? tokenMap().get(sid) || 0 : 0)
    const nextTokenFor = (sid) => {
      if (!sid) return 0
      const next = currentTokenFor(sid) + 1
      tokenMap().set(sid, next)
      return next
    }

    const persistPatch = (patch, targetSid = sessionId) => {
      if (targetSid && turnSummaryClient && typeof turnSummaryClient.setSearchState === 'function') {
        turnSummaryClient.setSearchState(targetSid, patch)
      }
    }
    const setQuery = (next) => {
      setQueryRaw(next)
      persistPatch({ query: next })
    }
    const setAiOpen = (next) => {
      setAiOpenRaw(next)
      persistPatch({ aiOpen: next })
    }
    const setAiPrompt = (next) => {
      setAiPromptRaw(next)
      persistPatch({ aiPrompt: next })
    }
    const setAiState = (next, targetSid = sessionId) => {
      if (targetSid === lastSessionRef.current && mountedRef.current) setAiStateRaw(next)
      persistPatch({ aiState: next }, targetSid)
    }

    const recordHistory = (kind, rawText) => {
      const clean = String(rawText || '').trim()
      const reqSessionId = sessionId
      if (!reqSessionId || !clean || typeof rpc !== 'function') return
      rpc('aiTurnSearchHistory', {
        sessionId: reqSessionId,
        op: 'add',
        kind: kind === 'ai' ? 'ai' : 'keyword',
        query: clean,
      })
        .then((res) => {
          if (mountedRef.current && lastSessionRef.current === reqSessionId && res && Array.isArray(res.items)) {
            setHistoryItems(res.items)
          }
        })
        .catch(() => {})
    }

    const clearHistory = () => {
      setHistoryItems([])
      if (!sessionId || typeof rpc !== 'function') return
      rpc('aiTurnSearchHistory', { sessionId, op: 'clear' }).catch(() => {})
    }

    if (typeof React.useEffect === 'function') {
      React.useEffect(() => {
        mountedRef.current = true
        if (inputRef.current && typeof inputRef.current.focus === 'function') {
          inputRef.current.focus()
        }
        return () => {
          mountedRef.current = false
        }
      }, [])

      React.useEffect(() => {
        if (!sessionId || !turnSummaryClient || typeof turnSummaryClient.subscribeSearch !== 'function') {
          return undefined
        }
        return turnSummaryClient.subscribeSearch((changedSid) => {
          if (!mountedRef.current || changedSid !== lastSessionRef.current) return
          const synced = readSaved(changedSid)
          setQueryRaw(synced.query)
          setAiOpenRaw(synced.aiOpen && aiSearchEnabled)
          setAiPromptRaw(synced.aiPrompt)
          setAiStateRaw(synced.aiState)
        })
      }, [turnSummaryClient, sessionId, aiSearchEnabled])

      React.useEffect(() => {
        if (aiOpen && aiSearchEnabled && aiInputRef.current && typeof aiInputRef.current.focus === 'function') {
          aiInputRef.current.focus()
        }
      }, [aiOpen, aiSearchEnabled])

      React.useEffect(() => {
        if (lastSessionRef.current !== sessionId) {
          lastSessionRef.current = sessionId
          const restored = readSaved(sessionId)
          setQueryRaw(restored.query)
          setAiOpenRaw(restored.aiOpen && aiSearchEnabled)
          setAiPromptRaw(restored.aiPrompt)
          setAiStateRaw(restored.aiState)
        }
        if (!sessionId || typeof rpc !== 'function') {
          setHistoryItems([])
          return undefined
        }
        let alive = true
        rpc('aiTurnSearchHistory', { sessionId, op: 'list', limit: 20 })
          .then((res) => {
            if (alive && res && Array.isArray(res.items)) setHistoryItems(res.items)
          })
          .catch(() => {})
        return () => {
          alive = false
        }
      }, [sessionId])

      React.useEffect(() => {
        if (!aiSearchEnabled) {
          nextTokenFor(sessionId)
          setAiOpen(false)
          setAiState({ loading: false, query: '', mode: '', matches: [], error: '', cached: false })
        }
      }, [aiSearchEnabled])
    }

    const localHits = filterTurnsLocally(turns, query)
    const activeAiMatches = aiSearchEnabled && Array.isArray(aiState.matches) ? aiState.matches : []
    const visibleLocalHits = excludeAiMatchesFromLocalHits(localHits, activeAiMatches)
    const turnByNum = new Map(turns.map((t) => [t.turn, t]))

    const closeAiCuration = () => {
      nextTokenFor(sessionId)
      setAiOpen(false)
      setAiState({ loading: false, query: '', mode: '', matches: [], error: '', cached: false })
    }

    const toggleAiCuration = () => {
      if (!aiSearchEnabled) return
      if (aiOpen) {
        closeAiCuration()
        return
      }
      if (!aiPrompt.trim() && query.trim()) {
        setAiPrompt(query.trim())
      }
      setAiOpen(true)
    }

    const runAiSearch = async (rawInstruction) => {
      if (!aiSearchEnabled) return
      const reqSessionId = sessionId
      const cleanPrompt = String(rawInstruction !== undefined ? rawInstruction : aiPrompt || query).trim()
      if (!cleanPrompt || !reqSessionId || typeof rpc !== 'function') return
      const myToken = nextTokenFor(reqSessionId)
      setAiState({ loading: true, query: cleanPrompt, mode: '', matches: [], error: '', cached: false }, reqSessionId)

      const promptLocalHits = filterTurnsLocally(turns, cleanPrompt)
      const localCandidateTurns = (promptLocalHits.length > 0 ? promptLocalHits : localHits)
        .slice(0, 20)
        .map((item) => item.turn)
      const turnsDigest = turns.map((t) => ({
        turn: t.turn,
        seq: t.seq,
        userExcerpt: t.userExcerpt,
        title22: t.title22,
        summary200: t.summary200,
        fallbackText: t.summary200 ? '' : String(t.fullText || '').slice(0, 600),
        changedFiles: t.changedFiles,
      }))

      try {
        const res = await rpc('aiTurnSearch', {
          sessionId: reqSessionId,
          query: cleanPrompt,
          localCandidateTurns,
          turnsDigest,
        })
        if (currentTokenFor(reqSessionId) !== myToken) return
        if (res && res.ok) {
          setAiState(
            {
              loading: false,
              query: cleanPrompt,
              mode: String(res.mode || ''),
              matches: Array.isArray(res.matches) ? res.matches : [],
              error: '',
              cached: res.cached === true,
            },
            reqSessionId,
          )
          // Refresh history list since Host persists AI query history automatically.
          rpc('aiTurnSearchHistory', { sessionId: reqSessionId, op: 'list', limit: 20 })
            .then((histRes) => {
              if (
                mountedRef.current &&
                lastSessionRef.current === reqSessionId &&
                histRes &&
                Array.isArray(histRes.items)
              ) {
                setHistoryItems(histRes.items)
              }
            })
            .catch(() => {})
        } else {
          const diagText =
            res && res.diagnostic && typeof res.diagnostic.message === 'string' && res.diagnostic.message
              ? res.diagnostic.message
              : String((res && (res.code || res.error)) || 'AI 精选失败')
          setAiState(
            {
              loading: false,
              query: cleanPrompt,
              mode: '',
              matches: [],
              error: diagText,
              cached: false,
            },
            reqSessionId,
          )
        }
      } catch (error) {
        if (currentTokenFor(reqSessionId) !== myToken) return
        setAiState(
          {
            loading: false,
            query: cleanPrompt,
            mode: '',
            matches: [],
            error: String((error && error.message) || error || 'AI 精选失败'),
            cached: false,
          },
          reqSessionId,
        )
      }
    }

    const applyHistoryItem = (item) => {
      if (!item || !item.query) return
      if (item.kind === 'ai' && aiSearchEnabled) {
        setAiOpen(true)
        setAiPrompt(item.query)
        runAiSearch(item.query).catch(() => {})
      } else {
        setQuery(item.query)
      }
    }

    const jumpTo = (turnNum) => {
      const target = turnByNum.get(turnNum)
      if (!target || !onJumpToTurn) return
      if (query.trim()) recordHistory('keyword', query.trim())
      onJumpToTurn(target, { expandToFull: true, fromSearch: true })
      if (onClose) onClose()
    }

    const hasAiActivity = Boolean(
      aiSearchEnabled && (aiState.loading || activeAiMatches.length > 0 || aiState.error || aiState.query),
    )
    const showDrawer = Boolean(query.trim() || hasAiActivity)
    const showHistoryPopover = Boolean(!query.trim() && !hasAiActivity && historyItems.length > 0)

    const closeIcon =
      primitives && typeof primitives.renderIcon === 'function' ? primitives.renderIcon('close-outline', 13) : '×'

    return h(
      'div',
      { className: 'fm-ai-search-wrap', 'data-fm-ai-search': '1' },
      h(
        'div',
        { className: 'fm-ai-search-bar' },
        h('input', {
          ref: inputRef,
          type: 'text',
          className: 'fm-ai-search-input',
          value: query,
          placeholder: '搜索当前对话原文关键词…',
          'aria-label': '搜索当前对话',
          onChange: (event) => {
            const next = event && event.target ? String(event.target.value || '') : ''
            setQuery(next)
          },
          onKeyDown: (event) => {
            if (!event) return
            if (event.key === 'Escape') {
              event.preventDefault()
              if (typeof event.stopPropagation === 'function') event.stopPropagation()
              if (onClose) onClose()
            } else if (event.key === 'Enter' && query.trim()) {
              recordHistory('keyword', query.trim())
            }
          },
        }),
        aiSearchEnabled
          ? h(
              'button',
              {
                type: 'button',
                className:
                  'fm-ai-search-ai-btn' + (aiOpen ? ' is-active' : '') + (aiState.loading ? ' is-loading' : ''),
                'aria-expanded': aiOpen ? 'true' : 'false',
                title: aiOpen ? '关闭 AI 精选' : '打开 AI 精选（用一句话告诉 AI 你想找的内容）',
                onClick: toggleAiCuration,
              },
              aiState.loading ? '精选中…' : '✨ AI 精选',
            )
          : null,
        h(
          'button',
          {
            type: 'button',
            className: 'fm-icon-btn fm-ai-search-close',
            'aria-label': '关闭搜索',
            title: '关闭搜索 (Esc)',
            onClick: () => onClose && onClose(),
          },
          closeIcon,
        ),
      ),
      aiSearchEnabled && aiOpen
        ? h(
            'div',
            { className: 'fm-ai-search-ai-bar', 'data-ai-search-bar': '1' },
            h('input', {
              ref: aiInputRef,
              type: 'text',
              className: 'fm-ai-search-ai-input',
              value: aiPrompt,
              placeholder: '告诉 AI 要找什么，例如：XX功能在第几轮引入',
              'aria-label': 'AI 精选指令',
              onChange: (event) => {
                setAiPrompt(event && event.target ? String(event.target.value || '') : '')
              },
              onKeyDown: (event) => {
                if (!event) return
                if (event.key === 'Escape') {
                  event.preventDefault()
                  if (typeof event.stopPropagation === 'function') event.stopPropagation()
                  closeAiCuration()
                } else if (event.key === 'Enter') {
                  event.preventDefault()
                  runAiSearch(aiPrompt)
                }
              },
            }),
            h(
              'button',
              {
                type: 'button',
                className: 'fm-ai-search-ai-run',
                disabled: !aiPrompt.trim() || aiState.loading,
                onClick: () => runAiSearch(aiPrompt),
              },
              aiState.loading ? '精选中…' : '精选',
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'fm-icon-btn fm-ai-search-ai-close',
                'data-ai-search-close': '1',
                'aria-label': '关闭 AI 精选',
                title: '关闭并清空 AI 精选',
                onClick: closeAiCuration,
              },
              closeIcon,
            ),
          )
        : null,
      showHistoryPopover
        ? h(
            'div',
            {
              className: 'fm-ai-search-history',
              role: 'region',
              'aria-label': '搜索历史',
              'data-search-history': '1',
            },
            h(
              'div',
              { className: 'fm-ai-search-history-head' },
              h('span', null, '搜索历史'),
              h(
                'button',
                {
                  type: 'button',
                  className: 'fm-ai-search-history-clear',
                  'data-search-history-clear': '1',
                  onClick: clearHistory,
                },
                '清除搜索历史',
              ),
            ),
            h(
              'div',
              { className: 'fm-ai-search-history-list' },
              historyItems.map((item, idx) =>
                h(
                  'button',
                  {
                    key: `${item.kind}:${item.query}:${idx}`,
                    type: 'button',
                    className: 'fm-ai-search-history-item',
                    onClick: () => applyHistoryItem(item),
                  },
                  h(
                    'span',
                    { className: 'fm-ai-search-history-tag' + (item.kind === 'ai' ? ' is-ai' : '') },
                    item.kind === 'ai' ? '✨ AI' : '关键词',
                  ),
                  h('span', { className: 'fm-ai-search-history-text' }, item.query),
                ),
              ),
            ),
          )
        : null,
      showDrawer
        ? h(
            'div',
            { className: 'fm-ai-search-drawer', role: 'region', 'aria-label': '搜索结果' },
            aiSearchEnabled && aiState.loading
              ? h('div', { className: 'fm-ai-search-section-note' }, '✨ 正在由 AI 精选相关轮次…')
              : null,
            aiSearchEnabled && aiState.error ? h('div', { className: 'fm-ai-search-error' }, aiState.error) : null,
            aiSearchEnabled && activeAiMatches.length > 0
              ? h(
                  'div',
                  { className: 'fm-ai-search-section', 'data-search-section': 'ai' },
                  h(
                    'div',
                    { className: 'fm-ai-search-section-head fm-ai-search-section-head-row' },
                    h(
                      'span',
                      { className: 'fm-ai-search-section-title' },
                      `✨ AI 精选（Top ${activeAiMatches.length}）`,
                      aiState.cached ? h('span', { className: 'fm-ai-search-cache-badge' }, '已缓存') : null,
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'fm-ai-search-section-close',
                        'data-ai-search-close': '1',
                        'aria-label': '关闭 AI 精选结果',
                        title: '关闭 AI 精选结果',
                        onClick: closeAiCuration,
                      },
                      '×',
                    ),
                  ),
                  activeAiMatches.map((match) => {
                    const meta = turnByNum.get(match.turn)
                    const heading =
                      (meta && (meta.userExcerpt || firstOriginalLine(meta.fullText))) || `第 ${match.turn} 轮`
                    const origPreview = meta && meta.fullText ? makeSnippet(meta.fullText, '') : ''
                    return h(
                      'button',
                      {
                        key: 'ai-' + match.turn,
                        type: 'button',
                        className: 'fm-ai-search-item is-ai-match',
                        onClick: () => jumpTo(match.turn),
                      },
                      h(
                        'div',
                        { className: 'fm-ai-search-item-head' },
                        renderSearchTurnBadge(meta, match.turn),
                        renderPhaseBadgeForTurn(match.turn, match.seq),
                        h('span', { className: 'fm-ai-search-title' }, heading),
                      ),
                      h('div', { className: 'fm-ai-search-reason' }, match.reason),
                      origPreview ? h('div', { className: 'fm-ai-search-snippet' }, origPreview) : null,
                    )
                  }),
                )
              : aiSearchEnabled && !aiState.loading && aiState.query && !aiState.error
                ? h('div', { className: 'fm-ai-search-section-note' }, 'AI 未发现语义相关的历史轮次')
                : null,
            query.trim()
              ? h(
                  'div',
                  { className: 'fm-ai-search-section', 'data-search-section': 'local' },
                  h('div', { className: 'fm-ai-search-section-head' }, `关键词命中（${visibleLocalHits.length}）`),
                  visibleLocalHits.length === 0
                    ? h(
                        'div',
                        { className: 'fm-ai-search-empty' },
                        activeAiMatches.length > 0 && localHits.length > 0
                          ? '其余关键词命中已展示在上方 AI 精选'
                          : aiSearchEnabled
                            ? '无直接关键词命中，可点击「✨ AI 精选」输入一句话让 AI 定位'
                            : '无直接关键词命中',
                      )
                    : visibleLocalHits.slice(0, 20).map((hit) =>
                        h(
                          'button',
                          {
                            key: 'local-' + hit.turn,
                            type: 'button',
                            className: 'fm-ai-search-item',
                            onClick: () => jumpTo(hit.turn),
                          },
                          h(
                            'div',
                            { className: 'fm-ai-search-item-head' },
                            renderSearchTurnBadge(hit, hit.turn),
                            renderPhaseBadgeForTurn(hit.turn, hit.seq),
                            h(
                              'span',
                              { className: 'fm-ai-search-title' },
                              hit.userExcerpt || firstOriginalLine(hit.fullText) || `第 ${hit.turn} 轮`,
                            ),
                          ),
                          hit.snippet ? h('div', { className: 'fm-ai-search-snippet' }, hit.snippet) : null,
                        ),
                      ),
                )
              : null,
          )
        : null,
    )
  }

  return { TurnSearchBar }
}
