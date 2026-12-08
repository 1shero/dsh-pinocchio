// Conversation cache shared by tab switching and prefetch.
// Keyed by session id; the most recently used conversations survive a remount so
// reopening a tab paints instantly.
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
      rows: src.rows.map((row) => (row && typeof row === 'object' ? Object.assign({}, row) : row)),
    })
    if (src.bySeq instanceof Map) cloned.bySeq = new Map(src.bySeq)
    if (src.byId instanceof Map) cloned.byId = new Map(src.byId)
    set(targetSessionId, cloned)
    return true
  }

  /** Warm one session so clicking its tab paints immediately. */
  async function prefetch(sessionId) {
    if (!sessionId || prefetching.has(sessionId)) return
    const cached = map.get(sessionId)
    if (cached && cached.rows.length > 0) return
    prefetching.add(sessionId)
    try {
      await rpc('sessionFollow', { sessionId, activate: false })
      const batch = await rpc('sessionDrain', { sessionId, cursor: 0 })
      if (!batch || batch.missing) return
      const frames = Array.isArray(batch.frames) ? batch.frames : []
      if (frames.length === 0) return
      const conv = createConversation(sessionId)
      for (const frame of frames) applyFrame(conv, frame)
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
