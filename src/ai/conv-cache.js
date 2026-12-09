// Conversation cache shared by tab switching and prefetch.
// Keyed by session id; the most recently used conversations survive a remount so
// reopening a tab paints instantly.
function cloneValue(value) {
  if (!value || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((item) => cloneValue(item))
  if (value instanceof Map) {
    const out = new Map()
    for (const [k, v] of value.entries()) out.set(k, cloneValue(v))
    return out
  }
  if (value instanceof Set) {
    const out = new Set()
    for (const item of value.values()) out.add(cloneValue(item))
    return out
  }
  const out = {}
  for (const key of Object.keys(value)) {
    out[key] = cloneValue(value[key])
  }
  return out
}

export function createConvCache(deps) {
  const rpc = deps.rpc
  const createConversation = deps.createConversation
  const applyFrame = deps.applyFrame
  const LIMIT = 6
  const map = new Map()
  const prefetching = new Set()

  function get(sessionId) {
    return map.get(sessionId) || null
  }

  function set(sessionId, conv) {
    if (!sessionId || !conv) return
    // Re-insert so the Map order tracks recency.
    map.delete(sessionId)
    map.set(sessionId, conv)
    while (map.size > LIMIT) map.delete(map.keys().next().value)
  }

  /** Clone cached conversation rows under a new sessionId so promoted/moved sessions paint in 0ms. */
  function cloneTo(sourceSessionId, targetSessionId) {
    if (!sourceSessionId || !targetSessionId) return false
    const src = map.get(sourceSessionId)
    if (!src || !Array.isArray(src.rows) || src.rows.length === 0) return false
    const cloned = Object.assign({}, src, {
      sessionId: targetSessionId,
      rows: cloneValue(src.rows),
      tools: cloneValue(src.tools || {}),
      turns: cloneValue(src.turns || {}),
      presented: cloneValue(src.presented || {}),
      inbox: cloneValue(src.inbox || {}),
      changes: src.changes ? cloneValue(src.changes) : undefined,
      header: src.header ? cloneValue(src.header) : null,
      projections: src.projections ? cloneValue(src.projections) : null,
      requestConfig: src.requestConfig ? cloneValue(src.requestConfig) : null,
      cursor: 0,
      seq: 0,
      earliestSeq: 0,
      live: null,
    })
    if (src.bySeq instanceof Map) cloned.bySeq = cloneValue(src.bySeq)
    if (src.byId instanceof Map) cloned.byId = cloneValue(src.byId)
    set(targetSessionId, cloned)
    return true
  }

  /** Warm one session cleanly via stateless sessionEvents so hovering a tab never leaks Host pumps. */
  async function prefetch(sessionId) {
    if (!sessionId || prefetching.has(sessionId)) return
    const cached = map.get(sessionId)
    if (cached && cached.rows.length > 0) return
    prefetching.add(sessionId)
    try {
      const value = await rpc('sessionEvents', { sessionId, maxMessages: 60 })
      const records = value && Array.isArray(value.records) ? value.records : []
      if (records.length === 0) return
      const current = map.get(sessionId)
      if (current && Array.isArray(current.rows) && current.rows.length > 0) return
      const conv = createConversation(sessionId)
      applyFrame(conv, {
        type: 'snapshot',
        records,
        hasMore: Boolean(value && value.hasMore),
      })
      conv.cursor = 0
      set(sessionId, conv)
    } catch (error) {
      /* Prefetch is best effort. */
    } finally {
      prefetching.delete(sessionId)
    }
  }

  return {
    get,
    set,
    cloneTo,
    prefetch,
    stats: () => {
      let rows = 0
      let textChars = 0
      for (const conv of map.values()) {
        const list = conv && Array.isArray(conv.rows) ? conv.rows : []
        rows += list.length
        for (const row of list) {
          if (!row) continue
          textChars += String(row.text || '').length
          if (Array.isArray(row.blocks)) {
            for (const block of row.blocks) {
              if (block && (block.type === 'text' || block.type === 'reasoning'))
                textChars += String(block.text || '').length
            }
          }
        }
      }
      return { sessions: map.size, rows, textChars }
    },
  }
}
