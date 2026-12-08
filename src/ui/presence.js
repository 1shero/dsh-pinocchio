// Layer-1 presence transition helper for popovers, menus, drawers & overlays.
// Keeps closing elements mounted briefly in real browser DOM so CSS exit animations
// play smoothly with live glass, while remaining 100% synchronous in Node SSR/tests
// and under reduced motion. Zero module-level mutable state.

function isReducedMotionActive() {
  if (typeof document !== 'undefined' && typeof document.querySelector === 'function') {
    if (document.querySelector('.fm-root[data-fm-reduced-motion="1"]')) return true
  }
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    try {
      if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return true
    } catch {
      /* ignore matchMedia failures */
    }
  }
  return false
}

/**
 * Track mount/exit presence for an animated overlay/popover.
 *
 * Returns `{ mounted, closing, value }`:
 * - When `open` is true: `{ mounted: true, closing: false, value }`.
 * - When `open` flips `true -> false` in browser DOM (and not reduced motion):
 *   stays `{ mounted: true, closing: true, value: lastValue }` for `durationMs`,
 *   then unmounts cleanly (`{ mounted: false, closing: false, value }`).
 * - In Node tests (`typeof window === 'undefined'`) or partial React stubs:
 *   returns `{ mounted: Boolean(open), closing: false, value }` synchronously.
 */
export function usePresence(React, open, durationMs = 135, value = undefined) {
  const isOpen = Boolean(open)
  const canAnimate =
    typeof window !== 'undefined' &&
    Boolean(React) &&
    typeof React.useState === 'function' &&
    typeof React.useRef === 'function' &&
    typeof React.useEffect === 'function'

  if (!canAnimate) {
    return { mounted: isOpen, closing: false, value }
  }

  const [exiting, setExiting] = React.useState(false)
  const prevOpenRef = React.useRef(isOpen)
  const lastValueRef = React.useRef(value)
  const timerRef = React.useRef(0)
  const pendingExitRef = React.useRef(false)

  if (isOpen && value !== undefined) {
    lastValueRef.current = value
  }
  if (exiting) {
    pendingExitRef.current = false
  }

  const reduced = isReducedMotionActive()
  const justClosed = !isOpen && prevOpenRef.current && !reduced && durationMs > 0
  const closing = !isOpen && !reduced && durationMs > 0 && (exiting || justClosed || pendingExitRef.current)
  const mounted = isOpen || closing
  const useLayout = typeof React.useLayoutEffect === 'function' ? React.useLayoutEffect : React.useEffect

  useLayout(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current)
      timerRef.current = 0
    }
    const wasPending = pendingExitRef.current
    if (isOpen) {
      prevOpenRef.current = true
      pendingExitRef.current = false
      if (exiting || wasPending) setExiting(false)
      return undefined
    }
    const wasOpen = prevOpenRef.current
    prevOpenRef.current = false
    if (!wasOpen || isReducedMotionActive() || durationMs <= 0) {
      pendingExitRef.current = false
      if (exiting || wasPending) setExiting(false)
      return undefined
    }
    pendingExitRef.current = true
    setExiting(true)
    const tid = setTimeout(() => {
      timerRef.current = 0
      pendingExitRef.current = false
      setExiting(false)
    }, durationMs)
    if (tid && typeof tid.unref === 'function') tid.unref()
    timerRef.current = tid
    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current)
        timerRef.current = 0
      }
    }
  }, [isOpen, durationMs])

  return {
    mounted,
    closing,
    value: isOpen ? value : lastValueRef.current,
  }
}

const MAX_EXITING_QUEUE = 8

/**
 * Track multi-slot mount/exit presence for keyed popovers that can switch rapidly
 * (e.g. Toaster A -> Toaster B, Balance status <-> menu, or rapid close/reopen).
 *
 * Returns an ordered array of `{ instanceKey, key, closing, value }`:
 * - Exiting entries keep their original `instanceKey` and `closing: true` for the
 *   full `durationMs` so their DOM state/coordinates stay frozen during exit CSS.
 * - Newly active keys mount immediately at the end with a fresh unique `instanceKey`
 *   and `closing: false` so enter animations play cleanly in parallel.
 * - In Node tests (`typeof window === 'undefined'`) or partial React stubs:
 *   returns synchronously `[activeEntry]` or `[]`.
 */
export function usePresenceQueue(React, activeKey, value, durationMs = 135) {
  const normalizedKey = activeKey ? String(activeKey) : ''
  const canAnimate =
    typeof window !== 'undefined' &&
    Boolean(React) &&
    typeof React.useState === 'function' &&
    typeof React.useRef === 'function' &&
    typeof React.useEffect === 'function'

  if (!canAnimate) {
    return normalizedKey ? [{ instanceKey: normalizedKey, key: normalizedKey, closing: false, value }] : []
  }

  const [exiting, setExiting] = React.useState([])
  const seqRef = React.useRef(0)
  const activeRef = React.useRef(null)
  const pendingExitRef = React.useRef([])
  const timersRef = React.useRef(new Map())
  const reduced = isReducedMotionActive()

  if (pendingExitRef.current.length > 0 && exiting.length > 0) {
    const exitingKeys = new Set(exiting.map((it) => it.instanceKey))
    pendingExitRef.current = pendingExitRef.current.filter((it) => !exitingKeys.has(it.instanceKey))
  }

  const prevActive = activeRef.current
  let currentActive = null

  if (normalizedKey) {
    if (prevActive && prevActive.key === normalizedKey) {
      prevActive.value = value
      currentActive = prevActive
    } else {
      if (prevActive && !reduced && durationMs > 0) {
        const alreadyQueued =
          exiting.some((it) => it.instanceKey === prevActive.instanceKey) ||
          pendingExitRef.current.some((it) => it.instanceKey === prevActive.instanceKey)
        if (!alreadyQueued) {
          pendingExitRef.current = pendingExitRef.current
            .concat([{ instanceKey: prevActive.instanceKey, key: prevActive.key, value: prevActive.value }])
            .slice(-MAX_EXITING_QUEUE)
        }
      }
      seqRef.current += 1
      currentActive = {
        instanceKey: 'pq-' + seqRef.current + ':' + normalizedKey,
        key: normalizedKey,
        value,
      }
      activeRef.current = currentActive
    }
  } else {
    if (prevActive && !reduced && durationMs > 0) {
      const alreadyQueued =
        exiting.some((it) => it.instanceKey === prevActive.instanceKey) ||
        pendingExitRef.current.some((it) => it.instanceKey === prevActive.instanceKey)
      if (!alreadyQueued) {
        pendingExitRef.current = pendingExitRef.current
          .concat([{ instanceKey: prevActive.instanceKey, key: prevActive.key, value: prevActive.value }])
          .slice(-MAX_EXITING_QUEUE)
      }
    }
    activeRef.current = null
  }

  const useLayout = typeof React.useLayoutEffect === 'function' ? React.useLayoutEffect : React.useEffect

  useLayout(() => {
    if (reduced || durationMs <= 0) {
      pendingExitRef.current = []
      if (timersRef.current.size > 0) {
        for (const tid of timersRef.current.values()) clearTimeout(tid)
        timersRef.current.clear()
      }
      if (exiting.length > 0) setExiting([])
      return undefined
    }
    const toPromote = pendingExitRef.current.filter((it) => !timersRef.current.has(it.instanceKey))
    if (toPromote.length === 0) return undefined
    setExiting((prev) => {
      const seen = new Set(prev.map((it) => it.instanceKey))
      const added = toPromote.filter((it) => !seen.has(it.instanceKey))
      if (added.length === 0) return prev
      return prev.concat(added).slice(-MAX_EXITING_QUEUE)
    })
    for (const entry of toPromote) {
      if (timersRef.current.has(entry.instanceKey)) continue
      const tid = setTimeout(() => {
        timersRef.current.delete(entry.instanceKey)
        pendingExitRef.current = pendingExitRef.current.filter((it) => it.instanceKey !== entry.instanceKey)
        setExiting((prev) => prev.filter((it) => it.instanceKey !== entry.instanceKey))
      }, durationMs)
      if (tid && typeof tid.unref === 'function') tid.unref()
      timersRef.current.set(entry.instanceKey, tid)
    }
    return undefined
  })

  React.useEffect(
    () => () => {
      pendingExitRef.current = []
      for (const tid of timersRef.current.values()) clearTimeout(tid)
      timersRef.current.clear()
    },
    [],
  )

  const list = []
  if (!reduced && durationMs > 0) {
    const seen = new Set()
    for (const it of exiting) {
      seen.add(it.instanceKey)
      list.push({ instanceKey: it.instanceKey, key: it.key, closing: true, value: it.value })
    }
    for (const it of pendingExitRef.current) {
      if (seen.has(it.instanceKey)) continue
      seen.add(it.instanceKey)
      list.push({ instanceKey: it.instanceKey, key: it.key, closing: true, value: it.value })
    }
  }
  if (currentActive) {
    list.push({
      instanceKey: currentActive.instanceKey,
      key: currentActive.key,
      closing: false,
      value: currentActive.value,
    })
  }
  return list
}
