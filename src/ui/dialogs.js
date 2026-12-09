// Menu and dialog overlays.
//
// Components are built by a factory so they receive `h`, React and the services
// they act on; no module-level state.
import { usePresence, usePresenceQueue } from './presence.js'

export function resolveMenuBounds(menuEl, rawY) {
  const vw = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 1280
  const vh = typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 720
  let left = 0
  let top = 0
  let right = vw
  let bottom = vh
  if (typeof document !== 'undefined') {
    const rootEl =
      (menuEl && typeof menuEl.closest === 'function' && menuEl.closest('.fm-root')) ||
      (typeof document.querySelector === 'function' ? document.querySelector('.fm-root') : null)
    const canvasEl =
      (rootEl && typeof rootEl.querySelector === 'function' && rootEl.querySelector('.fm-canvas')) ||
      (typeof document.querySelector === 'function' ? document.querySelector('.fm-canvas') : null)
    const rootRect =
      rootEl && typeof rootEl.getBoundingClientRect === 'function' ? rootEl.getBoundingClientRect() : null
    const canvasRect =
      canvasEl && typeof canvasEl.getBoundingClientRect === 'function' ? canvasEl.getBoundingClientRect() : null
    if (rootRect && rootRect.width > 0 && rootRect.height > 0) {
      left = Math.max(left, rootRect.left)
      right = Math.min(right, rootRect.right)
      top = Math.max(top, rootRect.top)
      bottom = Math.min(bottom, rootRect.bottom)
    }
    if (canvasRect && canvasRect.width > 0 && canvasRect.height > 0) {
      left = Math.max(left, canvasRect.left)
      right = Math.min(right, canvasRect.right)
      bottom = Math.min(bottom, canvasRect.bottom)
      // Keep canvas menus below the 32px topbar when triggered inside the canvas;
      // allow topbar-originated menus to use the full root height.
      if (!Number.isFinite(rawY) || rawY >= canvasRect.top - 1) {
        top = Math.max(top, canvasRect.top)
      }
    }
  }
  if (right <= left + 40) {
    left = 0
    right = vw
  }
  if (bottom <= top + 40) {
    top = 0
    bottom = vh
  }
  return { left, top, right, bottom }
}

export function computeMenuPlacement({ rawX, rawY, width, height, bounds, margin = 8 }) {
  const b = bounds || { left: 0, top: 0, right: 1280, bottom: 720 }
  const availW = Math.max(120, b.right - b.left - margin * 2)
  const availH = Math.max(80, b.bottom - b.top - margin * 2)
  const menuW = Math.max(Number(width) || 0, 176)
  const naturalH = Math.max(Number(height) || 0, 40)
  const fittedH = Math.min(naturalH, availH)
  const minLeft = b.left + margin
  const maxLeft = Math.max(minLeft, b.right - margin - Math.min(menuW, availW))
  const left = Math.max(minLeft, Math.min(Number(rawX) || 0, maxLeft))
  const minTop = b.top + margin
  const maxBottom = b.bottom - margin
  const y = Number(rawY) || 0
  const top = y + naturalH <= maxBottom ? Math.max(minTop, y) : Math.max(minTop, maxBottom - fittedH)
  const maxHeight = Math.max(80, Math.floor(maxBottom - top))
  return {
    left: Math.round(left),
    top: Math.round(top),
    maxHeight,
    scrollable: naturalH > maxHeight + 1,
  }
}

export function computeSubmenuPlacement({ anchor, width, height, bounds, margin = 8 }) {
  const b = bounds || { left: 0, top: 0, right: 1280, bottom: 720 }
  const a = anchor || { left: b.left + margin, right: b.left + margin + 180, top: b.top + margin }
  const availW = Math.max(120, b.right - b.left - margin * 2)
  const availH = Math.max(80, b.bottom - b.top - margin * 2)
  const subW = Math.max(Number(width) || 0, 176)
  const naturalH = Math.max(Number(height) || 0, 40)
  const fittedH = Math.min(naturalH, availH)
  const minLeft = b.left + margin
  const maxLeft = Math.max(minLeft, b.right - margin - Math.min(subW, availW))
  const preferRight = a.right + 4
  const left =
    preferRight + subW <= b.right - margin
      ? Math.max(minLeft, preferRight)
      : Math.max(minLeft, Math.min(a.left - subW - 4, maxLeft))
  const minTop = b.top + margin
  const maxBottom = b.bottom - margin
  const desiredTop = a.top - 4
  const top = desiredTop + naturalH <= maxBottom ? Math.max(minTop, desiredTop) : Math.max(minTop, maxBottom - fittedH)
  const maxHeight = Math.max(80, Math.floor(maxBottom - top))
  return {
    left: Math.round(left),
    top: Math.round(top),
    maxHeight,
    scrollable: naturalH > maxHeight + 1,
  }
}

function measureUntransformedMenu(el, fallbackW, fallbackH, scrollEl = null) {
  if (!el) return { width: fallbackW, height: fallbackH }
  const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null
  const width = Number(el.offsetWidth) > 0 ? Number(el.offsetWidth) : (rect && rect.width) || fallbackW
  const scroller = scrollEl || el
  // scrollHeight excludes outer top/bottom border (2px) and stays true to full content height even when capped by maxHeight.
  const height =
    Number(scroller.scrollHeight) > 0
      ? Number(scroller.scrollHeight) + 2
      : Number(el.scrollHeight) > 0
        ? Number(el.scrollHeight) + 2
        : Number(el.offsetHeight) > 0
          ? Number(el.offsetHeight)
          : (rect && rect.height) || fallbackH
  return { width, height }
}

export function computeScrollEdgeFlags(scroller) {
  if (!scroller) return { canUp: false, canDown: false }
  const scrollH = Number(scroller.scrollHeight) || 0
  const clientH = Number(scroller.clientHeight) || 0
  const scrollTop = Number(scroller.scrollTop) || 0
  if (scrollH <= clientH + 2 || clientH <= 0) return { canUp: false, canDown: false }
  return {
    canUp: scrollTop > 1,
    canDown: scrollTop + clientH < scrollH - 1,
  }
}

export function createDialogComponents(deps) {
  const h = deps.h
  const React = deps.React
  const patch = deps.patch
  const t = deps.t
  const clipboard = deps.clipboard
  const BatchRenameDialog = deps.BatchRenameDialog || null
  const PropertiesProDialog = deps.PropertiesDialog || null

  function ContextMenu(props) {
    const ref = React.useRef(null)
    const rootScrollRef = React.useRef(null)
    const subRef = React.useRef(null)
    const subScrollRef = React.useRef(null)
    const hoverTimerRef = React.useRef(0)
    const subCoordsMapRef = React.useRef(new Map())
    const edgeScrollRef = React.useRef({ root: { raf: 0, speed: 0, dir: 0 }, sub: { raf: 0, speed: 0, dir: 0 } })
    const menu = props.menu
    const actions = Array.isArray(props.actions) ? props.actions : []
    const [openSubIndex, setOpenSubIndex] = React.useState(-1)
    const [subAnchor, setSubAnchor] = React.useState(null)
    const [activeIndex, setActiveIndex] = React.useState(-1)
    const [subActiveIndex, setSubActiveIndex] = React.useState(-1)
    const [rootEdge, setRootEdge] = React.useState({ canUp: false, canDown: false })
    const [subEdge, setSubEdge] = React.useState({ canUp: false, canDown: false })
    const closing = Boolean(props && props.closing)
    const [coords, setCoords] = React.useState(() => {
      const rawX = Number(menu && menu.x) || 0
      const rawY = Number(menu && menu.y) || 0
      const bounds = resolveMenuBounds(null, rawY)
      return computeMenuPlacement({ rawX, rawY, width: 220, height: 260, bounds })
    })
    const [subCoords, setSubCoords] = React.useState(null)

    const activeSubAction =
      openSubIndex >= 0 && actions[openSubIndex] && Array.isArray(actions[openSubIndex].children)
        ? actions[openSubIndex]
        : null
    const activeSubKey = !closing && activeSubAction && activeSubAction.children.length > 0 ? 'sub:' + openSubIndex : ''
    const subMenuItems = usePresenceQueue(
      React,
      activeSubKey,
      activeSubKey ? { index: openSubIndex, action: activeSubAction, anchor: subAnchor } : null,
      135,
    )
    const activeSubEntry = subMenuItems.find((entry) => entry && !entry.closing) || null

    function clearHoverTimer() {
      if (hoverTimerRef.current) {
        clearTimeout(hoverTimerRef.current)
        hoverTimerRef.current = 0
      }
    }

    function stopEdgeScroll(slot) {
      const bucket = edgeScrollRef.current && edgeScrollRef.current[slot]
      if (!bucket) return
      if (bucket.raf && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(bucket.raf)
      }
      bucket.raf = 0
      bucket.dir = 0
      bucket.speed = 0
    }

    function syncEdgeFlags(slot, scroller) {
      const next = computeScrollEdgeFlags(scroller)
      const setter = slot === 'sub' ? setSubEdge : setRootEdge
      setter((prev) => (prev.canUp === next.canUp && prev.canDown === next.canDown ? prev : next))
      return next
    }

    function startEdgeScroll(slot, dir, event) {
      const scroller = slot === 'sub' ? subScrollRef.current : rootScrollRef.current
      if (!scroller) return
      const bucket = edgeScrollRef.current[slot]
      let ratio = 0.5
      if (event && event.currentTarget && typeof event.currentTarget.getBoundingClientRect === 'function') {
        const rect = event.currentTarget.getBoundingClientRect()
        if (rect.height > 0 && Number.isFinite(Number(event.clientY))) {
          const offset = (Number(event.clientY) - rect.top) / rect.height
          ratio = Math.max(0, Math.min(1, dir < 0 ? 1 - offset : offset))
        }
      }
      bucket.dir = dir
      bucket.speed = 2.4 + ratio * 3.2
      if (bucket.raf || typeof requestAnimationFrame !== 'function') return
      const tick = () => {
        bucket.raf = 0
        const target = slot === 'sub' ? subScrollRef.current : rootScrollRef.current
        if (!target || !bucket.dir) return
        target.scrollTop += bucket.dir * bucket.speed
        const flags = syncEdgeFlags(slot, target)
        if ((bucket.dir < 0 && !flags.canUp) || (bucket.dir > 0 && !flags.canDown)) {
          bucket.dir = 0
          return
        }
        bucket.raf = requestAnimationFrame(tick)
      }
      bucket.raf = requestAnimationFrame(tick)
    }

    function stepActionable(list, current, delta) {
      const indices = []
      for (let i = 0; i < list.length; i += 1) {
        const item = list[i]
        if (!item || item.separator || item.disabled) continue
        indices.push(i)
      }
      if (indices.length === 0) return -1
      const pos = indices.indexOf(current)
      if (pos < 0) return delta < 0 ? indices[indices.length - 1] : indices[0]
      return indices[(pos + delta + indices.length) % indices.length]
    }

    React.useEffect(
      () => () => {
        clearHoverTimer()
        stopEdgeScroll('root')
        stopEdgeScroll('sub')
      },
      [],
    )

    React.useEffect(() => {
      if (closing) {
        stopEdgeScroll('root')
        stopEdgeScroll('sub')
        return undefined
      }
      clearHoverTimer()
      stopEdgeScroll('root')
      stopEdgeScroll('sub')
      setOpenSubIndex(-1)
      setSubAnchor(null)
      setSubCoords(null)
      setActiveIndex(-1)
      setSubActiveIndex(-1)
      setRootEdge({ canUp: false, canDown: false })
      setSubEdge({ canUp: false, canDown: false })
      const rawX = Number(menu && menu.x) || 0
      const rawY = Number(menu && menu.y) || 0
      const bounds = resolveMenuBounds(ref.current, rawY)
      setCoords(computeMenuPlacement({ rawX, rawY, width: 220, height: 260, bounds }))
      return () => clearHoverTimer()
    }, [menu && menu.x, menu && menu.y, actions, closing])

    // Measure untransformed menu dimensions (avoiding bloom scale skew) and clamp strictly inside canvas bounds.
    const useLayout = React && typeof React.useLayoutEffect === 'function' ? React.useLayoutEffect : React.useEffect
    useLayout(() => {
      if (closing || !ref.current) return
      const rawX = Number(menu && menu.x) || 0
      const rawY = Number(menu && menu.y) || 0
      const bounds = resolveMenuBounds(ref.current, rawY)
      const { width, height } = measureUntransformedMenu(ref.current, 184, 160, rootScrollRef.current)
      const next = computeMenuPlacement({ rawX, rawY, width, height, bounds })
      setCoords((prev) =>
        prev.left === next.left && prev.top === next.top && prev.maxHeight === next.maxHeight ? prev : next,
      )
      syncEdgeFlags('root', rootScrollRef.current)
    }, [menu && menu.x, menu && menu.y, actions.length, closing])

    useLayout(() => {
      if (closing) return
      if (openSubIndex < 0 || !subAnchor || !activeSubEntry) {
        stopEdgeScroll('sub')
        setSubCoords(null)
        setSubEdge({ canUp: false, canDown: false })
        return
      }
      const rawY = Number(menu && menu.y) || subAnchor.top
      const bounds = resolveMenuBounds(subRef.current || ref.current, rawY)
      const { width, height } = measureUntransformedMenu(subRef.current, 184, 160, subScrollRef.current)
      const next = computeSubmenuPlacement({ anchor: subAnchor, width, height, bounds })
      subCoordsMapRef.current.set(activeSubEntry.instanceKey, next)
      setSubCoords((prev) =>
        prev && prev.left === next.left && prev.top === next.top && prev.maxHeight === next.maxHeight ? prev : next,
      )
      syncEdgeFlags('sub', subScrollRef.current)
    }, [openSubIndex, subAnchor, activeSubEntry && activeSubEntry.instanceKey, closing])

    // Keep cached coordinates bounded to currently mounted submenus.
    React.useEffect(() => {
      const live = new Set(subMenuItems.map((entry) => entry.instanceKey))
      for (const key of Array.from(subCoordsMapRef.current.keys())) {
        if (!live.has(key)) subCoordsMapRef.current.delete(key)
      }
    }, [subMenuItems.length])

    React.useEffect(() => {
      if (closing || activeIndex < 0 || !ref.current || typeof ref.current.querySelector !== 'function') return
      const btn = ref.current.querySelector('[data-fm-menu-idx="' + activeIndex + '"]')
      if (btn && typeof btn.scrollIntoView === 'function') {
        try {
          btn.scrollIntoView({ block: 'nearest' })
          syncEdgeFlags('root', rootScrollRef.current)
        } catch {
          /* ignore scrollIntoView failures in headless stubs */
        }
      }
    }, [activeIndex, closing])

    React.useEffect(() => {
      if (
        closing ||
        openSubIndex < 0 ||
        subActiveIndex < 0 ||
        !subRef.current ||
        typeof subRef.current.querySelector !== 'function'
      ) {
        return
      }
      const btn = subRef.current.querySelector('[data-fm-submenu-idx="' + subActiveIndex + '"]')
      if (btn && typeof btn.scrollIntoView === 'function') {
        try {
          btn.scrollIntoView({ block: 'nearest' })
          syncEdgeFlags('sub', subScrollRef.current)
        } catch {
          /* ignore scrollIntoView failures in headless stubs */
        }
      }
    }, [openSubIndex, subActiveIndex, closing])

    function openSubFor(index, element) {
      const rect =
        element && typeof element.getBoundingClientRect === 'function'
          ? element.getBoundingClientRect()
          : { left: coords.left, right: coords.left + 180, top: coords.top }
      setOpenSubIndex(index)
      setSubAnchor({ left: rect.left, right: rect.right, top: rect.top })
      const kids = actions[index] && Array.isArray(actions[index].children) ? actions[index].children : []
      setSubActiveIndex(stepActionable(kids, -1, 1))
    }

    React.useEffect(() => {
      if (closing || typeof document === 'undefined') return undefined
      const onDown = (event) => {
        if (ref.current && ref.current.contains && ref.current.contains(event.target)) return
        if (subRef.current && subRef.current.contains && subRef.current.contains(event.target)) return
        if (
          event.target &&
          typeof event.target.closest === 'function' &&
          event.target.closest('.fm-submenu:not(.is-closing)')
        ) {
          return
        }
        patch({ menu: null })
      }
      const onKey = (event) => {
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          patch({ menu: null })
          return
        }
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault()
          event.stopPropagation()
          const delta = event.key === 'ArrowDown' ? 1 : -1
          if (openSubIndex >= 0 && activeSubAction) {
            setSubActiveIndex((prev) => stepActionable(activeSubAction.children, prev, delta))
          } else {
            setActiveIndex((prev) => stepActionable(actions, prev, delta))
          }
          return
        }
        if (event.key === 'ArrowRight' && openSubIndex < 0 && activeIndex >= 0) {
          const item = actions[activeIndex]
          if (item && Array.isArray(item.children) && item.children.length > 0 && !item.disabled) {
            event.preventDefault()
            event.stopPropagation()
            const btn =
              ref.current && typeof ref.current.querySelector === 'function'
                ? ref.current.querySelector('[data-fm-menu-idx="' + activeIndex + '"]')
                : null
            openSubFor(activeIndex, btn)
          }
          return
        }
        if (event.key === 'ArrowLeft' && openSubIndex >= 0) {
          event.preventDefault()
          event.stopPropagation()
          setOpenSubIndex(-1)
          setSubAnchor(null)
          setSubActiveIndex(-1)
          return
        }
        if (event.key === 'Enter') {
          const target =
            openSubIndex >= 0 && activeSubAction && subActiveIndex >= 0
              ? activeSubAction.children[subActiveIndex]
              : activeIndex >= 0
                ? actions[activeIndex]
                : null
          if (!target || target.separator || target.disabled) return
          event.preventDefault()
          event.stopPropagation()
          if (openSubIndex < 0 && Array.isArray(target.children) && target.children.length > 0 && !target.onClick) {
            const btn =
              ref.current && typeof ref.current.querySelector === 'function'
                ? ref.current.querySelector('[data-fm-menu-idx="' + activeIndex + '"]')
                : null
            openSubFor(activeIndex, btn)
            return
          }
          patch({ menu: null })
          if (target.onClick) target.onClick()
        }
      }
      document.addEventListener('pointerdown', onDown, true)
      document.addEventListener('keydown', onKey, true)
      return () => {
        document.removeEventListener('pointerdown', onDown, true)
        document.removeEventListener('keydown', onKey, true)
      }
    }, [openSubIndex, activeIndex, subActiveIndex, actions, activeSubAction, closing])

    const menuMeta = menu && menu.meta && typeof menu.meta === 'object' ? menu.meta : null
    const rootAttrs = Object.assign(
      {
        ref,
        className: 'fm-menu' + (closing ? ' is-closing' : ''),
        role: 'menu',
        'data-fm-menu-target': (menu && menu.targetKind) || undefined,
        'data-fm-menu-surface': (menu && menu.surfaceKind) || undefined,
        style: {
          left: coords.left + 'px',
          top: coords.top + 'px',
          maxHeight: coords.maxHeight ? coords.maxHeight + 'px' : undefined,
        },
        onPointerDown: (event) => event.stopPropagation(),
        onClick: (event) => event.stopPropagation(),
        onWheel: (event) => event.stopPropagation(),
        onContextMenu: (event) => {
          event.preventDefault()
          event.stopPropagation()
        },
      },
      menuMeta && menuMeta.attrs && typeof menuMeta.attrs === 'object' ? menuMeta.attrs : {},
    )

    function renderScrollEdge(slot, dir, visible) {
      if (!visible) return null
      const isTop = dir < 0
      return h(
        'div',
        {
          key: slot + '-edge-' + (isTop ? 'top' : 'bottom'),
          className: 'fm-menu-scroll-edge ' + (isTop ? 'is-top' : 'is-bottom'),
          'data-fm-menu-scroll-edge': isTop ? 'top' : 'bottom',
          'aria-hidden': 'true',
          onPointerEnter: (event) => startEdgeScroll(slot, dir, event),
          onPointerMove: (event) => startEdgeScroll(slot, dir, event),
          onPointerLeave: () => stopEdgeScroll(slot),
        },
        h('span', { className: 'fm-menu-scroll-edge-chev' }, isTop ? '▴' : '▾'),
      )
    }

    function renderButton(action, index, isChild) {
      if (action && action.separator) {
        return h('div', { key: (isChild ? 'sub-sep-' : 'sep-') + index, className: 'fm-menu-sep' })
      }
      const hasChildren = !isChild && Boolean(action && Array.isArray(action.children) && action.children.length > 0)
      const isChecked = action && typeof action.checked === 'boolean'
      const isKbActive = isChild ? subActiveIndex === index : activeIndex === index
      const extraAttrs = action && action.attrs && typeof action.attrs === 'object' ? action.attrs : {}
      const btnProps = Object.assign(
        {
          key: (action && action.id) || (isChild ? 'sub-' : 'item-') + index,
          type: 'button',
          role: isChecked ? 'menuitemcheckbox' : 'menuitem',
          'aria-checked': isChecked ? (action.checked ? 'true' : 'false') : undefined,
          'aria-haspopup': hasChildren ? 'menu' : undefined,
          'aria-expanded': hasChildren ? (openSubIndex === index ? 'true' : 'false') : undefined,
          'data-fm-menu-id': (action && action.id) || undefined,
          'data-fm-menu-idx': isChild ? undefined : String(index),
          'data-fm-submenu-idx': isChild ? String(index) : undefined,
          className:
            (hasChildren ? 'fm-menu-sub-trigger' : '') +
            (hasChildren && openSubIndex === index ? ' active' : '') +
            (isKbActive ? ' is-kb-active' : '') +
            (isChecked && action.checked ? ' checked' : ''),
          disabled: Boolean(action && action.disabled),
          onPointerEnter: (event) => {
            if (isChild) {
              clearHoverTimer()
              setSubActiveIndex(index)
              return
            }
            setActiveIndex(index)
            clearHoverTimer()
            if (hasChildren) {
              openSubFor(index, event.currentTarget)
            } else if (openSubIndex >= 0) {
              // Hover-intent grace delay prevents diagonal mouse motion from prematurely collapsing the submenu.
              hoverTimerRef.current = setTimeout(() => {
                hoverTimerRef.current = 0
                setOpenSubIndex(-1)
                setSubAnchor(null)
                setSubActiveIndex(-1)
              }, 160)
            }
          },
          onKeyDown: !isChild
            ? (event) => {
                if (hasChildren && event.key === 'ArrowRight') {
                  event.preventDefault()
                  openSubFor(index, event.currentTarget)
                }
              }
            : undefined,
          onClick: (event) => {
            event.stopPropagation()
            clearHoverTimer()
            if (hasChildren && !(action && action.onClick)) {
              openSubFor(index, event.currentTarget)
              return
            }
            patch({ menu: null })
            if (action && action.onClick) action.onClick()
          },
        },
        extraAttrs,
      )
      return h(
        'button',
        btnProps,
        h('span', { className: 'fm-menu-label' }, action ? action.label : ''),
        !hasChildren && action && action.kbd
          ? h('span', { className: 'fm-menu-kbd', 'aria-hidden': 'true' }, action.kbd)
          : null,
        hasChildren ? h('span', { className: 'fm-menu-arrow', 'aria-hidden': 'true' }, '▸') : null,
      )
    }

    const rootMenu = h(
      'div',
      rootAttrs,
      renderScrollEdge('root', -1, !closing && rootEdge.canUp),
      h(
        'div',
        {
          ref: rootScrollRef,
          className: 'fm-menu-scroll',
          'data-fm-menu-scroll': '1',
          onScroll: () => {
            syncEdgeFlags('root', rootScrollRef.current)
            if (openSubIndex < 0 || !ref.current || typeof ref.current.querySelector !== 'function') return
            const btn = ref.current.querySelector('[data-fm-menu-idx="' + openSubIndex + '"]')
            if (!btn || typeof btn.getBoundingClientRect !== 'function') return
            const r = btn.getBoundingClientRect()
            setSubAnchor((prev) =>
              prev &&
              Math.abs(prev.top - r.top) < 1 &&
              Math.abs(prev.left - r.left) < 1 &&
              Math.abs(prev.right - r.right) < 1
                ? prev
                : { left: r.left, right: r.right, top: r.top },
            )
          },
        },
        actions.map((action, index) => renderButton(action, index, false)),
      ),
      renderScrollEdge('root', 1, !closing && rootEdge.canDown),
    )

    const subMenus = subMenuItems
      .filter((entry) => entry && entry.value && entry.value.action && entry.value.action.children.length > 0)
      .map((entry) => {
        const isClosingSub = Boolean(closing || entry.closing)
        const cached = subCoordsMapRef.current.get(entry.instanceKey)
        const activeStyle = !isClosingSub && subCoords ? subCoords : cached
        const fallbackLeft = (entry.value.anchor && Number(entry.value.anchor.right) + 4) || coords.left + 180
        const fallbackTop = (entry.value.anchor && Number(entry.value.anchor.top) - 4) || coords.top
        return h(
          'div',
          {
            key: entry.instanceKey,
            ref: isClosingSub ? undefined : subRef,
            className: 'fm-menu fm-submenu' + (isClosingSub ? ' is-closing' : ''),
            role: 'menu',
            'data-fm-submenu': '1',
            style: {
              left: ((activeStyle && activeStyle.left) || fallbackLeft) + 'px',
              top: ((activeStyle && activeStyle.top) || fallbackTop) + 'px',
              maxHeight: activeStyle && activeStyle.maxHeight ? activeStyle.maxHeight + 'px' : undefined,
            },
            onPointerEnter: isClosingSub ? undefined : () => clearHoverTimer(),
            onPointerDown: (event) => event.stopPropagation(),
            onClick: (event) => event.stopPropagation(),
            onWheel: (event) => event.stopPropagation(),
            onContextMenu: (event) => {
              event.preventDefault()
              event.stopPropagation()
            },
          },
          renderScrollEdge('sub', -1, !isClosingSub && subEdge.canUp),
          h(
            'div',
            {
              ref: isClosingSub ? undefined : subScrollRef,
              className: 'fm-menu-scroll',
              'data-fm-submenu-scroll': '1',
              onScroll: isClosingSub ? undefined : () => syncEdgeFlags('sub', subScrollRef.current),
            },
            entry.value.action.children.map((child, childIndex) => renderButton(child, childIndex, true)),
          ),
          renderScrollEdge('sub', 1, !isClosingSub && subEdge.canDown),
        )
      })

    return subMenus.length > 0 ? h(React.Fragment || 'div', null, rootMenu, ...subMenus) : rootMenu
  }

  function PromptDialog(props) {
    const [value, setValue] = React.useState(props.initial || '')
    function commit() {
      const text = String(value || '').trim()
      if (!text) return
      patch({ dialog: null })
      if (props.onConfirm) props.onConfirm(text)
    }
    return h(
      'div',
      {
        className: 'fm-dialog' + (props.closing ? ' is-closing' : ''),
        role: 'dialog',
        'aria-modal': 'true',
        onClick: (event) => {
          event.stopPropagation()
          if (event.target === event.currentTarget) patch({ dialog: null })
        },
      },
      h(
        'div',
        { className: 'fm-dialog-card', onClick: (event) => event.stopPropagation() },
        h('div', { className: 'fm-dialog-title' }, props.title || '重命名'),
        h('input', {
          className: 'fm-dialog-input',
          autoFocus: true,
          value,
          onChange: (event) => setValue(event.target.value),
          onKeyDown: (event) => {
            event.stopPropagation()
            if (event.key === 'Enter') {
              event.preventDefault()
              commit()
            } else if (event.key === 'Escape') {
              event.preventDefault()
              patch({ dialog: null })
            }
          },
        }),
        h(
          'div',
          { className: 'fm-dialog-actions' },
          h(
            'button',
            { type: 'button', className: 'fm-dialog-btn', onClick: () => patch({ dialog: null }) },
            t('cancel'),
          ),
          h('button', { type: 'button', className: 'fm-dialog-btn primary', onClick: commit }, t('ok')),
        ),
      ),
    )
  }

  function ToasterWatchBindDialog(props) {
    const dialog = props.dialog
    const [outputMode, setOutputMode] = React.useState(dialog.initialOutputMode || 'default')
    const [storeDir, setStoreDir] = React.useState(dialog.initialStoreDir || '')
    const [topbarPinned, setTopbarPinned] = React.useState(Boolean(dialog.initialTopbarPinned))
    const [busy, setBusy] = React.useState(false)
    const [errorText, setErrorText] = React.useState('')

    function dismiss() {
      if (busy) return
      patch({ dialog: null })
    }

    async function submit(watchMode) {
      if (busy) return
      setErrorText('')
      if (typeof dialog.onSubmit !== 'function') {
        patch({ dialog: null })
        return
      }
      setBusy(true)
      try {
        const res = await dialog.onSubmit({
          outputMode,
          storeDir: String(storeDir || '').trim(),
          topbarPinned,
          watchMode,
        })
        if (res && res.ok) {
          patch({ dialog: null })
        } else {
          setErrorText((res && res.error) || '绑定文件夹监听路由失败')
        }
      } catch (err) {
        setErrorText(String((err && err.message) || err || '绑定文件夹监听路由失败'))
      } finally {
        setBusy(false)
      }
    }

    return h(
      'div',
      {
        className: 'fm-dialog' + (props.closing ? ' is-closing' : ''),
        role: 'dialog',
        'aria-modal': 'true',
        onClick: (event) => {
          event.stopPropagation()
          if (event.target === event.currentTarget) dismiss()
        },
        onKeyDown: (event) => {
          if (event.key === 'Escape') {
            event.stopPropagation()
            dismiss()
          }
        },
      },
      h(
        'div',
        { className: 'fm-dialog-card fm-toaster-watch-dialog-card', onClick: (event) => event.stopPropagation() },
        h(
          'div',
          { className: 'fm-toaster-dedup-head' },
          h('div', { className: 'fm-dialog-title' }, dialog.title || '绑定文件夹路径路由'),
          h(
            'button',
            {
              type: 'button',
              className: 'fm-toaster-mini-btn',
              title: '关闭',
              onClick: dismiss,
            },
            '×',
          ),
        ),
        h(
          'div',
          { className: 'fm-toaster-watch-meta-box' },
          h('div', null, `面包机：${dialog.sourceIcon || '🍞'} ${dialog.sourceName || '面包机'}`),
          h('div', { title: dialog.folderPath || '' }, `监听目录：📁 ${dialog.folderPath || ''}`),
        ),
        h(
          'div',
          { className: 'fm-toaster-ed-row' },
          h(
            'label',
            { className: 'fm-toaster-field', style: { flex: '1 1 0' } },
            h('span', { className: 'fm-balance-field-label' }, '此目录产出写入位置'),
            h(
              'select',
              {
                className: 'fm-dialog-input',
                value: outputMode,
                onChange: (event) => {
                  setOutputMode(event.target.value)
                  setErrorText('')
                },
              },
              h('option', { value: 'default' }, '写入卡片默认产出目录（推荐）'),
              h('option', { value: 'custom' }, '自定义此监听路由的输出目录（支持串联监听）'),
            ),
          ),
        ),
        outputMode === 'custom' || outputMode === 'store'
          ? h(
              'div',
              { className: 'fm-toaster-field' },
              h('span', { className: 'fm-balance-field-label' }, '此目录专属输出路径（支持占位符或自定义目录）'),
              h(
                'div',
                { className: 'fm-toaster-wiz-chips' },
                [
                  { token: '{{parent_dir}}/输出', label: '⬆️ 上级文件夹' },
                  { token: '{{workspace_dir}}/Toaster', label: '🏠 当前工作区' },
                ].map((ph) =>
                  h(
                    'button',
                    {
                      key: ph.token,
                      type: 'button',
                      className: 'fm-toaster-wiz-chip',
                      onClick: () => {
                        setStoreDir(ph.token)
                        setErrorText('')
                      },
                    },
                    ph.label,
                  ),
                ),
              ),
              h(
                'div',
                { className: 'fm-toaster-path-pick-row' },
                h('input', {
                  className: 'fm-dialog-input',
                  value: storeDir,
                  placeholder: '{{parent_dir}}/输出 或点击右侧选择文件夹…',
                  onChange: (event) => {
                    setStoreDir(event.target.value)
                    setErrorText('')
                  },
                }),
                typeof dialog.onPickDirectory === 'function'
                  ? h(
                      'button',
                      {
                        type: 'button',
                        className: 'fm-toaster-browse-btn',
                        disabled: busy,
                        'data-fm-watch-browse': '1',
                        onClick: async () => {
                          const res = await dialog.onPickDirectory({
                            title: '选择监听输出目录',
                            initialPath: storeDir || dialog.folderPath || '',
                          })
                          if (res && res.ok && !res.cancelled && res.path) {
                            setStoreDir(res.path)
                            setErrorText('')
                          }
                        },
                      },
                      '📁 浏览…',
                    )
                  : null,
              ),
            )
          : null,
        h(
          'label',
          { className: 'fm-balance-check-row', style: { marginTop: '4px' } },
          h('input', {
            type: 'checkbox',
            checked: topbarPinned,
            onChange: (event) => setTopbarPinned(event.target.checked),
          }),
          '📌 同步固定该面包机到桌面顶栏（跨目录随时查看状态与产物）',
        ),
        errorText
          ? h('div', { className: 'fm-toaster-watch-error', 'data-fm-toaster-watch-error': '1' }, '⚠️ ' + errorText)
          : null,
        h(
          'div',
          { className: 'fm-dialog-actions', style: { marginTop: '10px' } },
          h(
            'button',
            {
              type: 'button',
              className: 'fm-dialog-btn primary',
              disabled: busy,
              'data-fm-watch-mode': 'incremental',
              onClick: () => submit('incremental'),
            },
            busy ? '校验并绑定中…' : '仅增量监听后续新文件',
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'fm-dialog-btn',
              disabled: busy,
              'data-fm-watch-mode': 'backfill',
              onClick: () => submit('backfill'),
            },
            '立即补跑存量文件并监听',
          ),
        ),
      ),
    )
  }

  function DialogHost(props) {
    const rawDialog = props.dialog
    const dialogPres = usePresence(React, Boolean(rawDialog), 140, rawDialog)
    const dialog = dialogPres.value
    const closing = dialogPres.closing
    if (React && typeof React.useEffect === 'function') {
      React.useEffect(() => {
        if (!rawDialog || rawDialog.kind === 'toaster-watch-bind' || rawDialog.kind === 'batch-rename') return undefined
        if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
        const onKeyDown = (event) => {
          if (!event || event.key !== 'Escape') return
          if (typeof event.preventDefault === 'function') event.preventDefault()
          if (typeof event.stopPropagation === 'function') event.stopPropagation()
          if (rawDialog.kind === 'conflict') {
            clipboard.resolveConflict('cancel')
          } else {
            patch({ dialog: null })
            if (typeof rawDialog.onCancel === 'function') rawDialog.onCancel()
          }
        }
        window.addEventListener('keydown', onKeyDown, true)
        return () => window.removeEventListener('keydown', onKeyDown, true)
      }, [rawDialog])
    }
    if (!dialogPres.mounted || !dialog) return null
    const closingCls = closing ? ' is-closing' : ''
    if (dialog.kind === 'toaster-watch-bind') {
      return h(ToasterWatchBindDialog, { dialog, closing })
    }
    if (dialog.kind === 'input') {
      return h(PromptDialog, { title: dialog.title, initial: dialog.value, onConfirm: dialog.onConfirm, closing })
    }
    if (dialog.kind === 'image') {
      const stop = (event) => {
        if (event && typeof event.stopPropagation === 'function') event.stopPropagation()
      }
      return h(
        'div',
        {
          className: 'fm-ai-lightbox-backdrop' + closingCls,
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': dialog.title || '查看原图',
          onPointerDown: stop,
          onMouseDown: (event) => {
            stop(event)
            if (event && event.target === event.currentTarget) patch({ dialog: null })
          },
          onClick: stop,
          onContextMenu: stop,
        },
        h('img', {
          className: 'fm-ai-lightbox-img',
          src: dialog.src || '',
          alt: dialog.alt || dialog.title || '',
          onPointerDown: stop,
          onMouseDown: stop,
          onClick: stop,
        }),
        h(
          'button',
          {
            type: 'button',
            className: 'fm-ai-lightbox-close',
            'aria-label': '关闭预览',
            onPointerDown: stop,
            onMouseDown: stop,
            onClick: (event) => {
              stop(event)
              patch({ dialog: null })
            },
          },
          '×',
        ),
      )
    }
    if (dialog.kind === 'toaster-dedup') {
      const dupList = Array.isArray(dialog.duplicates) ? dialog.duplicates : []
      const dupCount = Number(dialog.duplicateCount) || dupList.length
      const freshCount = Number(dialog.freshCount) || 0
      const dismiss = () => patch({ dialog: null })
      return h(
        'div',
        {
          className: 'fm-dialog' + closingCls,
          role: 'dialog',
          'aria-modal': 'true',
          onClick: (event) => {
            event.stopPropagation()
            if (event.target === event.currentTarget) dismiss()
          },
          onKeyDown: (event) => {
            if (event.key === 'Escape') {
              event.stopPropagation()
              dismiss()
            }
          },
        },
        h(
          'div',
          { className: 'fm-dialog-card fm-toaster-dedup-card', onClick: (event) => event.stopPropagation() },
          h(
            'div',
            { className: 'fm-toaster-dedup-head' },
            h('div', { className: 'fm-dialog-title' }, dialog.title || '检测到已处理文件'),
            h(
              'button',
              {
                type: 'button',
                className: 'fm-toaster-mini-btn',
                title: '关闭（不执行）',
                'aria-label': '关闭',
                onClick: dismiss,
              },
              '×',
            ),
          ),
          h(
            'div',
            { className: 'fm-dialog-text' },
            freshCount > 0
              ? `以下 ${dupCount} 项已经由当前面包机处理过（另有 ${freshCount} 项未处理）：`
              : `拖入的 ${dupCount} 项均已由当前面包机处理过：`,
          ),
          h(
            'div',
            { className: 'fm-toaster-dedup-list' },
            dupList
              .slice(0, 12)
              .map((item, idx) =>
                h(
                  'div',
                  { key: idx, className: 'fm-toaster-dedup-row', title: item.path || item.name },
                  h('span', { className: 'fm-toaster-dedup-name' }, item.name || item.path),
                  item.processedAt
                    ? h('span', { className: 'fm-toaster-dedup-time' }, new Date(item.processedAt).toLocaleString())
                    : null,
                ),
              ),
            dupList.length > 12
              ? h('div', { className: 'fm-toaster-dedup-more' }, '… 另有 ' + (dupList.length - 12) + ' 项')
              : null,
          ),
          h(
            'div',
            { className: 'fm-dialog-actions' },
            h(
              'button',
              {
                type: 'button',
                className: 'fm-dialog-btn primary',
                onClick: () => {
                  patch({ dialog: null })
                  if (typeof dialog.onSkip === 'function') dialog.onSkip()
                },
              },
              `跳过已处理的 ${dupCount} 项`,
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'fm-dialog-btn',
                onClick: () => {
                  patch({ dialog: null })
                  if (typeof dialog.onReprocess === 'function') dialog.onReprocess()
                },
              },
              '重新处理',
            ),
          ),
        ),
      )
    }
    if (dialog.kind === 'batch-rename' && BatchRenameDialog) {
      return h(BatchRenameDialog, { dialog, closing })
    }
    if (dialog.kind === 'properties') {
      if (PropertiesProDialog) {
        return h(PropertiesProDialog, { dialog, closing })
      }
      return h(
        'div',
        {
          className: 'fm-dialog' + closingCls,
          role: 'dialog',
          'aria-modal': 'true',
          onClick: (event) => {
            event.stopPropagation()
            if (event.target === event.currentTarget) patch({ dialog: null })
          },
        },
        h(
          'div',
          { className: 'fm-dialog-card fm-props-card', onClick: (event) => event.stopPropagation() },
          h('div', { className: 'fm-dialog-title' }, dialog.title),
          h(
            'div',
            { className: 'fm-props' },
            (dialog.fields || []).map((field, index) =>
              h(
                'div',
                {
                  key: index,
                  className: 'fm-props-row',
                },
                h('span', { className: 'fm-props-label' }, field.label || t(field.labelKey)),
                h('span', { className: 'fm-props-value', title: field.value }, field.value || '—'),
              ),
            ),
          ),
          h(
            'div',
            { className: 'fm-dialog-actions' },
            h(
              'button',
              { type: 'button', className: 'fm-dialog-btn primary', onClick: () => patch({ dialog: null }) },
              t('ok'),
            ),
          ),
        ),
      )
    }

    const dismissDialog = () => {
      if (dialog.kind === 'conflict') {
        clipboard.resolveConflict('cancel')
      } else {
        patch({ dialog: null })
        if (typeof dialog.onCancel === 'function') dialog.onCancel()
      }
    }

    const actions =
      dialog.kind === 'conflict'
        ? [
            { label: t('cancel'), onClick: () => clipboard.resolveConflict('cancel') },
            { label: t('skip'), onClick: () => clipboard.resolveConflict('skip') },
            { label: t('overwrite'), onClick: () => clipboard.resolveConflict('overwrite') },
            { label: t('keepBoth'), primary: true, onClick: () => clipboard.resolveConflict('rename') },
          ]
        : [
            {
              label: dialog.cancelLabel || t('cancel'),
              onClick: () => {
                patch({ dialog: null })
                if (typeof dialog.onCancel === 'function') dialog.onCancel()
              },
            },
            {
              label: dialog.confirmLabel || t('ok'),
              primary: true,
              onClick: () => {
                patch({ dialog: null })
                if (dialog.onConfirm) dialog.onConfirm()
              },
            },
          ]

    return h(
      'div',
      {
        className: 'fm-dialog' + closingCls,
        role: 'dialog',
        'aria-modal': 'true',
        onClick: (event) => {
          event.stopPropagation()
          if (event.target === event.currentTarget) dismissDialog()
        },
      },
      h(
        'div',
        { className: 'fm-dialog-card', onClick: (event) => event.stopPropagation() },
        h('div', { className: 'fm-dialog-title' }, dialog.kind === 'conflict' ? t('conflictTitle') : dialog.title),
        h(
          'div',
          { className: 'fm-dialog-text' },
          dialog.kind === 'conflict' ? t('conflictText') + '（' + dialog.count + ' ' + t('items') + '）' : dialog.text,
        ),
        h(
          'div',
          { className: 'fm-dialog-actions' },
          actions.map((action, index) =>
            h(
              'button',
              {
                key: index,
                type: 'button',
                className: 'fm-dialog-btn' + (action.primary ? ' primary' : ''),
                onClick: action.onClick,
              },
              action.label,
            ),
          ),
        ),
      ),
    )
  }

  return { ContextMenu, PromptDialog, DialogHost }
}
