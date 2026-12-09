// DOM nodes and scroll positions owned by the window/AI views.
//
// Keeping these in one instance means plugin reload clears them through dispose()
// instead of retaining detached nodes forever.
export function createWindowViewState() {
  // Window body nodes and remembered scroll offsets, keyed "<windowId>|<path>".
  const bodyNodes = new Map()
  const inputNodes = new Map()
  const flowNodes = new Map()
  const scrollMemory = new Map()
  const pathDrafts = new Map()
  const pagingAnchors = new Map()
  const pagingAnchorListeners = new Set()
  // Per-flow scroll intent. The AI list is variable-height (Markdown, tool
  // details and variable-height row measurements), so "scroll to end" must keep
  // pinning across a few layout passes and must stop as soon as the user takes
  // the list back.
  const flowState = new WeakMap()

  function infoFor(node) {
    let info = flowState.get(node)
    if (info) return info
    info = {
      pinned: true,
      raf: 0,
      pinUntil: 0,
      unpinUntil: 0,
      userInput: false,
      lastScrollHeight: Number(node.scrollHeight) || 0,
    }
    node.addEventListener(
      'scroll',
      () => {
        const scrollH = Number(node.scrollHeight) || 0
        const gap = scrollH - node.scrollTop - node.clientHeight
        const shrank = info.lastScrollHeight > 0 && scrollH < info.lastScrollHeight - 2
        info.lastScrollHeight = scrollH
        if (gap > 24) {
          // A variable-height row can change its measured height while we are
          // deliberately pinning; that is not the user leaving the bottom.
          if (info.pinUntil > performance.now() && !info.userInput) return
          info.pinned = false
          if (info.raf) {
            cancelAnimationFrame(info.raf)
            info.raf = 0
          }
          return
        }
        // Passive content shrink (e.g., batch compression shrinking rows), an
        // active unpin hold (e.g., loadEarlier prepending history), or non-overflowing
        // top position must NEVER auto-pin an unpinned viewport back to the bottom.
        if (
          !info.pinned &&
          (shrank || info.unpinUntil > performance.now() || node.scrollTop <= 1 || scrollH <= node.clientHeight + 24)
        ) {
          return
        }
        // Programmatic pinning lands at gap 0.
        info.pinned = true
      },
      { passive: true },
    )
    node.addEventListener(
      'wheel',
      (event) => {
        if (event.deltaY < 0) {
          info.userInput = true
          info.pinned = false
          if (info.raf) {
            cancelAnimationFrame(info.raf)
            info.raf = 0
          }
        } else if (event.deltaY > 0) {
          info.unpinUntil = 0
        }
      },
      { passive: true },
    )
    node.addEventListener(
      'touchstart',
      () => {
        info.userInput = true
      },
      { passive: true },
    )
    node.addEventListener(
      'touchmove',
      () => {
        info.userInput = true
      },
      { passive: true },
    )
    flowState.set(node, info)
    return info
  }

  /**
   * Native DSH has no "pin the sent user message" mode: after sending it
   * follows the physical bottom and keeps following while the answer grows.
   * Keep the old name at call sites but use the native behaviour.
   */
  function scrollToUser(id) {
    scrollToEnd(id, true)
  }

  /**
   * Pin the message flow to the newest message, but only while the user was
   * already at/near the bottom. Keep pinning across several frames because a
   * variable-height row can change its measured height after React
   * has already committed the new list; a one-frame `scrollTop = scrollHeight`
   * then leaves the viewport above the newest message.
   */
  function scrollToEnd(id, force = false) {
    const node = flowNodes.get(id)
    if (!node) return
    const info = infoFor(node)
    if (force) {
      info.pinned = true
      info.userInput = false
      info.unpinUntil = 0
      const prefix = 'ai|' + id + '|'
      for (const [k, saved] of scrollMemory.entries()) {
        if (k.startsWith(prefix) && saved && typeof saved === 'object' && saved.pinned === false) {
          scrollMemory.set(k, { top: Number(node.scrollHeight) || 0, pinned: true })
        }
      }
    }
    if (!info.pinned) return
    if (info.raf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(info.raf)
    if (node.isConnected !== false) {
      info.lastScrollHeight = Number(node.scrollHeight) || 0
      node.scrollTop = node.scrollHeight
    }
    if (typeof requestAnimationFrame !== 'function') return
    const until = performance.now() + 800
    info.pinUntil = until
    const tick = () => {
      info.raf = 0
      if (!info.pinned || !node.isConnected) return
      info.lastScrollHeight = Number(node.scrollHeight) || 0
      node.scrollTop = node.scrollHeight
      if (performance.now() < until) info.raf = requestAnimationFrame(tick)
      else info.pinUntil = 0
    }
    info.raf = requestAnimationFrame(tick)
  }

  function setFlowPinned(id, pinned, options = null) {
    const node = flowNodes.get(id)
    if (!node) return
    const info = infoFor(node)
    info.pinned = Boolean(pinned)
    info.userInput = !pinned
    info.lastScrollHeight = Number(node.scrollHeight) || 0
    const holdMs = options && Number(options.holdMs) > 0 ? Math.floor(Number(options.holdMs)) : 0
    if (pinned) {
      info.unpinUntil = 0
      info.pinUntil = holdMs > 0 ? performance.now() + holdMs : 0
    } else {
      info.unpinUntil = holdMs > 0 ? performance.now() + holdMs : 0
      info.pinUntil = 0
    }
    if (info.raf) {
      cancelAnimationFrame(info.raf)
      info.raf = 0
    }
  }

  function isFlowPinned(id) {
    const node = flowNodes.get(id)
    if (!node) return true
    const info = infoFor(node)
    return Boolean(info && info.pinned)
  }

  function setPagingAnchorKey(id, rowKey, meta = null) {
    const wid = String(id || '')
    if (!wid) return
    const next = String(rowKey || '')
    const prev = pagingAnchors.get(wid) || null
    const prevKey = prev ? prev.key : ''
    const silent = Boolean(meta && meta.silent === true)
    if (!next) {
      if (!prev) return
      pagingAnchors.delete(wid)
    } else {
      const m = meta && typeof meta === 'object' ? meta : null
      const entry = {
        key: next,
        sessionId: m && m.sessionId ? String(m.sessionId) : '',
        offset: m && Number.isFinite(Number(m.offset)) ? Number(m.offset) : null,
        top: m && Number.isFinite(Number(m.top)) ? Number(m.top) : null,
        segment: m ? m.segment !== false : true,
        prevScrollHeight: m && Number.isFinite(Number(m.prevScrollHeight)) ? Number(m.prevScrollHeight) : 0,
        prevScrollTop: m && Number.isFinite(Number(m.prevScrollTop)) ? Number(m.prevScrollTop) : 0,
        wasPinned: Boolean(m && m.wasPinned === true),
        applied: false,
      }
      if (prev && prevKey === next && !m) return
      pagingAnchors.set(wid, entry)
    }
    if (silent || (prevKey === next && !next)) return
    for (const fn of pagingAnchorListeners) {
      try {
        fn(wid, next)
      } catch {}
    }
  }

  function getPagingAnchorKey(id) {
    const entry = pagingAnchors.get(String(id || ''))
    return entry ? entry.key : ''
  }

  function getPagingAnchor(id) {
    return pagingAnchors.get(String(id || '')) || null
  }

  function markPagingAnchorApplied(id, expected = null, options = null) {
    const wid = String(id || '')
    if (!wid) return
    const entry = pagingAnchors.get(wid)
    if (!entry) return
    if (expected && entry !== expected) return
    entry.applied = true
    if (options && options.superseded === true) {
      entry.superseded = true
      pagingAnchors.delete(wid)
      return
    }
    if (entry.wasPinned) pagingAnchors.delete(wid)
  }

  function subscribePagingAnchor(fn) {
    if (typeof fn !== 'function') return () => {}
    pagingAnchorListeners.add(fn)
    return () => {
      pagingAnchorListeners.delete(fn)
    }
  }

  function focusInput(id) {
    const node = inputNodes.get(id)
    if (node && typeof node.focus === 'function') node.focus()
  }

  function dispose() {
    bodyNodes.clear()
    inputNodes.clear()
    flowNodes.clear()
    scrollMemory.clear()
    pathDrafts.clear()
    pagingAnchors.clear()
    pagingAnchorListeners.clear()
  }

  return {
    bodyNodes,
    inputNodes,
    flowNodes,
    scrollMemory,
    pathDrafts,
    scrollToUser,
    scrollToEnd,
    setFlowPinned,
    isFlowPinned,
    setPagingAnchorKey,
    getPagingAnchorKey,
    getPagingAnchor,
    markPagingAnchorApplied,
    subscribePagingAnchor,
    focusInput,
    dispose,
  }
}
