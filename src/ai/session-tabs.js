// Window-level session tab bar.
//
// There is one tab bar per window:
//   * each window highlights its OWN active session (`runtime.activeSessionOf(win.id)`),
//     allowing multiple windows in the same workspace to edit/run independently;
//   * when workspace concurrency is active (>=2 AI units in this window OR >=2
//     open windows in this workspace), only this window's active/concurrent
//     tabs stay on the bar, while other workspace sessions fold into an upward
//     popover button `其他会话(N)`;
//   * archived sessions live behind their own upward popover button `已归档(M)`
//     (hidden when empty), allowing viewing without unarchiving and one-click
//     unarchive;
//   * non-displayed tabs (and multi-unit tabs / `其他会话` entries) can be
//     dragged outside the window to pop out into an independent AI window, while
//     a sole currently-displayed tab has dragging disabled.
import { useFlipList } from '../ui/flip-motion.js'
import { usePresence } from '../ui/presence.js'
import { renderPinButton } from '../ui/pin-icon.js'

export const SESSION_TAB_LABEL_MAX = 30

/**
 * Filter sessions visible in a window's session tab bar (`everything` pool),
 * strictly excluding subagents and Sidechat sessions.
 */
export function filterVisibleTabSessions(sessions, tabFolder, deps = {}) {
  const list = Array.isArray(sessions) ? sessions : []
  const samePath = typeof deps.samePath === 'function' ? deps.samePath : (a, b) => a === b
  const isSubagentSession = typeof deps.isSubagentSession === 'function' ? deps.isSubagentSession : () => false
  const sidechatIds = Array.isArray(deps.sidechatSessionIds) ? deps.sidechatSessionIds : []
  const upstreamIds = Array.isArray(deps.upstreamSessionIds) ? deps.upstreamSessionIds : []
  const hiddenSet = sidechatIds.length > 0 || upstreamIds.length > 0 ? new Set(sidechatIds.concat(upstreamIds)) : null
  return list.filter(
    (item) =>
      item &&
      !isSubagentSession(item) &&
      (!hiddenSet || !hiddenSet.has(item.sessionId)) &&
      samePath(item.cwd, tabFolder),
  )
}

/** Truncate a session tab bar title to `maxChars` Unicode characters plus `...`. */
export function truncateTabLabel(text, maxChars = SESSION_TAB_LABEL_MAX) {
  const raw = String(text == null ? '' : text)
  if (!raw) return ''
  const limit =
    Number.isFinite(Number(maxChars)) && Number(maxChars) > 0 ? Math.floor(Number(maxChars)) : SESSION_TAB_LABEL_MAX
  const chars = Array.from(raw)
  if (chars.length <= limit) return raw
  return chars.slice(0, limit).join('') + '...'
}

export function createSessionTabs(deps) {
  const h = deps.h
  const React = deps.React || null
  const getState = deps.getState
  const patch = deps.patch
  const samePath = deps.samePath
  const sessionMeta = deps.sessionMeta
  const convCache = deps.convCache
  const switchWindowSession = deps.switchWindowSession
  const startNewSession = typeof deps.startNewSession === 'function' ? deps.startNewSession : null
  const openConcurrentSession = typeof deps.openConcurrentSession === 'function' ? deps.openConcurrentSession : null
  const openConcurrentNewSession =
    typeof deps.openConcurrentNewSession === 'function' ? deps.openConcurrentNewSession : null
  const onActivateUnit = typeof deps.onActivateUnit === 'function' ? deps.onActivateUnit : null
  const focusWindow = typeof deps.focusWindow === 'function' ? deps.focusWindow : null
  const detachTab = typeof deps.detachTab === 'function' ? deps.detachTab : null
  const sessionDrag = deps.sessionDrag || null
  const onUnpinSession = typeof deps.onUnpinSession === 'function' ? deps.onUnpinSession : null
  const onUnarchiveSession = typeof deps.onUnarchiveSession === 'function' ? deps.onUnarchiveSession : null
  const onCloseTab = typeof deps.onCloseTab === 'function' ? deps.onCloseTab : null
  const sessionMenuItems = deps.sessionMenuItems
  const contextMenu = deps.contextMenu || null
  const isDeletedWorkspacePath = deps.isDeletedWorkspacePath
  const isSubagentSession = deps.isSubagentSession
  const runtime = deps.runtime
  const findToasterSessionInfo = typeof deps.findToasterSessionInfo === 'function' ? deps.findToasterSessionInfo : null
  const onPromoteToasterSession =
    typeof deps.onPromoteToasterSession === 'function' ? deps.onPromoteToasterSession : null
  const onCloseToasterSession = typeof deps.onCloseToasterSession === 'function' ? deps.onCloseToasterSession : null

  function sessionTabLabel(item) {
    if (!item) return '会话'
    if (item.title) return item.title
    if (!item.updatedAt) return String(item.sessionId || '').slice(-4) || '会话'
    const stamp = new Date(item.updatedAt)
    const pad = (value) => String(value).padStart(2, '0')
    return stamp.getMonth() + 1 + '-' + stamp.getDate() + ' ' + pad(stamp.getHours()) + ':' + pad(stamp.getMinutes())
  }

  /** Bottom tab bar display text: cap the session name itself at 30 chars + `...`. */
  function sessionTabBarText(item) {
    if (!item) return '会话'
    if (item.title) return truncateTabLabel(item.title, SESSION_TAB_LABEL_MAX)
    return sessionTabLabel(item)
  }

  /** One tab per session of this folder, sitting above the command line. */
  function SessionTabs(props) {
    const win = props.win
    const state = getState()
    const wrapRef = React && typeof React.useRef === 'function' ? React.useRef(null) : null
    const tabsRef = React && typeof React.useRef === 'function' ? React.useRef(null) : null
    const otherBtnRef = React && typeof React.useRef === 'function' ? React.useRef(null) : null
    const dropupRef = React && typeof React.useRef === 'function' ? React.useRef(null) : null
    const [openMenu, setOpenMenu] =
      React && typeof React.useState === 'function' ? React.useState(null) : [null, () => undefined]
    const [draggingMenu, setDraggingMenu] =
      React && typeof React.useState === 'function' ? React.useState(null) : [null, () => undefined]
    const [otherLeft, setOtherLeft] =
      React && typeof React.useState === 'function' ? React.useState(10) : [10, () => undefined]

    const mw = runtime && typeof runtime.stateWindow === 'function' ? runtime.stateWindow(win.id) : null
    const tabFolder = mw && mw.workspacePath ? String(mw.workspacePath) : win.path
    const deleted = isDeletedWorkspacePath(tabFolder)
    const everything = deleted
      ? []
      : filterVisibleTabSessions(state.sessions, tabFolder, {
          sidechatSessionIds: state.sidechatSessionIds,
          upstreamSessionIds: state.upstreamSessionIds,
          isSubagentSession,
          samePath,
        })
    const liveSessions = deleted ? [] : sessionMeta.folderSessions(tabFolder, null)
    const archivedList = deleted
      ? []
      : typeof sessionMeta.archivedSessions === 'function'
        ? sessionMeta.archivedSessions(tabFolder)
        : []
    const aiPanelVisible = mw && mw.panels && mw.panels.ai ? !mw.panels.ai.hidden : true
    const newSessionMode = Boolean(
      (mw && mw.newSessionMode === true) ||
      (runtime && typeof runtime.isNewSessionMode === 'function' && runtime.isNewSessionMode(win.id)),
    )
    const units = runtime ? runtime.unitsOfWindow(win.id) : []
    const displayedUnitBySession = new Map()
    if (aiPanelVisible) {
      for (const unit of units) {
        const sid = String((unit && unit.sessionId) || '')
        if (sid && !displayedUnitBySession.has(sid)) displayedUnitBySession.set(sid, unit)
      }
    }
    const activeSessionId = newSessionMode ? '' : runtime ? String(runtime.activeSessionOf(win.id) || '') : ''
    const activeUnit = activeSessionId ? (runtime ? runtime.unitForSession(win.id, activeSessionId) : null) : null
    const fallbackUnit = units[0] || null
    const viewUnit = activeUnit || fallbackUnit
    const currentSession = newSessionMode
      ? ''
      : aiPanelVisible
        ? activeSessionId || (viewUnit ? String(viewUnit.sessionId || '') : '')
        : ''
    const activeBusy = Boolean(viewUnit && viewUnit.ai && viewUnit.ai.busy)
    const liveBusyBySession = new Map()
    if (currentSession && viewUnit && viewUnit.ai) {
      liveBusyBySession.set(currentSession, activeBusy)
    }
    for (const [sid, unit] of displayedUnitBySession.entries()) {
      if (!unit || !unit.ai) continue
      const busy = Boolean(unit.ai.busy)
      liveBusyBySession.set(sid, liveBusyBySession.has(sid) ? liveBusyBySession.get(sid) || busy : busy)
    }
    if (runtime && typeof runtime.allAiUnits === 'function') {
      for (const unit of runtime.allAiUnits() || []) {
        const sid = String((unit && unit.sessionId) || '')
        if (!sid || !unit.ai || unit.ai.following !== true) continue
        const busy = Boolean(unit.ai.busy)
        liveBusyBySession.set(sid, liveBusyBySession.has(sid) ? liveBusyBySession.get(sid) || busy : busy)
      }
    }
    const isSessionRunning = (item) => {
      if (!item) return false
      const sid = String(item.sessionId || '')
      if (sid && liveBusyBySession.has(sid)) return liveBusyBySession.get(sid)
      return Boolean(item.running)
    }

    const wsWindows = deleted
      ? []
      : (state.windows || []).filter((item) => {
          if (!item || item.kind === 'trash') return false
          const itemMw = runtime && typeof runtime.stateWindow === 'function' ? runtime.stateWindow(item.id) : null
          const itemFolder = itemMw && itemMw.workspacePath ? String(itemMw.workspacePath) : item.path
          return samePath(itemFolder, tabFolder)
        })
    const isConcurrent = units.length >= 2 || wsWindows.length >= 2
    const blankUnit =
      aiPanelVisible && isConcurrent ? units.find((unit) => unit && !String(unit.sessionId || '')) || null : null

    const bySessionId = new Map()
    for (const item of everything) {
      if (item && item.sessionId) bySessionId.set(item.sessionId, item)
    }
    for (const item of liveSessions) {
      if (item && item.sessionId) bySessionId.set(item.sessionId, item)
    }
    for (const item of archivedList) {
      if (item && item.sessionId) bySessionId.set(item.sessionId, item)
    }

    const ownIds = new Set()
    for (const unit of units) {
      if (unit && unit.sessionId) ownIds.add(String(unit.sessionId))
    }
    if (currentSession) ownIds.add(currentSession)

    const otherWindowIds = new Set()
    for (const otherWin of wsWindows) {
      if (!otherWin || otherWin.id === win.id) continue
      const mw = runtime && typeof runtime.stateWindow === 'function' ? runtime.stateWindow(otherWin.id) : null
      if (mw && mw.panels && mw.panels.ai && !mw.panels.ai.hidden) {
        for (const u of mw.panels.ai.units || []) {
          if (u && u.sessionId) otherWindowIds.add(String(u.sessionId))
        }
      }
    }

    let barSessions = []
    if (isConcurrent) {
      const seen = new Set()
      for (const unit of units) {
        const sid = String((unit && unit.sessionId) || '')
        if (!sid || seen.has(sid)) continue
        const found = bySessionId.get(sid)
        if (found) {
          barSessions.push(found)
          seen.add(sid)
        }
      }
      if (currentSession && !seen.has(currentSession)) {
        const activeItem = bySessionId.get(currentSession)
        if (activeItem) {
          barSessions.push(activeItem)
          seen.add(currentSession)
        }
      }
    } else {
      barSessions = liveSessions.slice()
      if (currentSession && !barSessions.some((item) => item && item.sessionId === currentSession)) {
        const activeItem = bySessionId.get(currentSession)
        if (activeItem) barSessions.push(activeItem)
      }
    }

    const otherSessions = isConcurrent
      ? liveSessions.filter((item) => item && !ownIds.has(item.sessionId) && !otherWindowIds.has(item.sessionId))
      : []

    const archivedCount = archivedList.length
    const effectiveMenu =
      openMenu === 'other' && (!isConcurrent || otherSessions.length === 0)
        ? null
        : openMenu === 'archived' && archivedCount === 0
          ? null
          : openMenu

    const hidden =
      deleted ||
      (everything.length === 0 &&
        barSessions.length === 0 &&
        !blankUnit &&
        otherSessions.length === 0 &&
        archivedCount === 0 &&
        !currentSession &&
        !newSessionMode)
    const orderSignature = barSessions.map((item) => String(item.sessionId || '')).join('|')
    const contextKey = String(win.id || '') + '|' + String(tabFolder || '') + '|' + (isConcurrent ? 'c1' : 'c0')

    useFlipList({
      React,
      containerRef: tabsRef,
      orderSignature,
      contextKey,
      axis: 'x',
      disabled: !React || hidden || barSessions.length === 0,
    })

    if (React && typeof React.useEffect === 'function') {
      React.useEffect(() => {
        if (!effectiveMenu || typeof document === 'undefined') return undefined
        const onPointerDown = (event) => {
          const target = event && event.target
          if (wrapRef && wrapRef.current && wrapRef.current.contains(target)) return
          if (target && target.closest && target.closest('.fm-menu, [role="dialog"], [aria-modal="true"]')) return
          setOpenMenu(null)
          setDraggingMenu(null)
        }
        const onKeyDown = (event) => {
          if (event && event.key === 'Escape') {
            event.stopPropagation()
            setOpenMenu(null)
            setDraggingMenu(null)
          }
        }
        document.addEventListener('pointerdown', onPointerDown, true)
        document.addEventListener('keydown', onKeyDown, true)
        return () => {
          document.removeEventListener('pointerdown', onPointerDown, true)
          document.removeEventListener('keydown', onKeyDown, true)
        }
      }, [effectiveMenu])

      React.useEffect(() => {
        if (effectiveMenu !== 'other' || typeof requestAnimationFrame !== 'function') return undefined
        const frame = requestAnimationFrame(() => {
          const wrap = wrapRef && wrapRef.current
          const tabs = tabsRef && tabsRef.current
          const btn = otherBtnRef && otherBtnRef.current
          if (!wrap || !btn) return
          const wrapWidth = wrap.clientWidth || 0
          const menuWidth = dropupRef && dropupRef.current ? dropupRef.current.offsetWidth || 240 : 240
          const rawLeft = btn.offsetLeft - (tabs ? tabs.scrollLeft : 0)
          const maxLeft = Math.max(8, wrapWidth - menuWidth - 10)
          setOtherLeft(Math.max(8, Math.min(rawLeft, maxLeft)))
        })
        return () => {
          if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
        }
      }, [effectiveMenu, barSessions.length, otherSessions.length])
    }

    const dropupItems = effectiveMenu === 'other' ? otherSessions : effectiveMenu === 'archived' ? archivedList : []
    const dropupPres = usePresence(
      React,
      Boolean(!hidden && effectiveMenu && dropupItems.length > 0),
      130,
      effectiveMenu && dropupItems.length > 0 ? { menu: effectiveMenu, items: dropupItems } : null,
    )

    if (hidden) return null

    const displayedUnitsCount = displayedUnitBySession.size

    const openItemMenu = (event, item) => {
      event.preventDefault()
      event.stopPropagation()
      if (contextMenu && typeof contextMenu.openAt === 'function') {
        contextMenu.openAt(event, {
          target: { kind: 'session', session: item },
          surface: { kind: 'ai-panel', windowId: win.id, window: win },
          selection: { mode: 'single', count: 1, items: [item] },
        })
        return
      }
      patch({ menu: { x: event.clientX, y: event.clientY, items: sessionMenuItems(item, win.id) } })
    }

    const startItemDrag = (event, item, extra = {}) => {
      if (!item || !item.sessionId) return
      const transferringList = Array.isArray(state && state.transferringSessionIds) ? state.transferringSessionIds : []
      if (transferringList.includes(item.sessionId)) {
        event.preventDefault()
        return
      }
      try {
        event.dataTransfer.effectAllowed = 'copyMove'
        event.dataTransfer.setData('application/x-fm-session', item.sessionId)
        event.dataTransfer.setData('text/plain', sessionTabLabel(item))
      } catch (error) {
        /* drag data is best effort */
      }
      if (sessionDrag && typeof sessionDrag.start === 'function') {
        sessionDrag.start({
          winId: win.id,
          sessionId: item.sessionId,
          label: extra.label || sessionTabLabel(item),
          title: extra.title || item.title || '',
          sourcePath: tabFolder || win.path || '',
          isSole: Boolean(extra.isSole),
          isToasterTemp: Boolean(extra.isToasterTemp),
          toasterInfo: extra.toasterInfo || null,
          clientX: event.clientX,
          clientY: event.clientY,
        })
      }
    }

    const finishItemDrag = (event, item) => {
      if (sessionDrag && typeof sessionDrag.finish === 'function') {
        sessionDrag.finish(event)
        return
      }
      if (!event.clientX && !event.clientY) return
      const target =
        typeof document !== 'undefined' && typeof document.elementFromPoint === 'function'
          ? document.elementFromPoint(event.clientX, event.clientY)
          : null
      if (!target || !target.closest || !target.closest('.fm-win')) {
        if (detachTab) detachTab(win.id, item.sessionId, { x: event.clientX, y: event.clientY })
      }
    }

    const toggleDropup = (kind, event) => {
      event.stopPropagation()
      if (focusWindow) focusWindow(win.id)
      setDraggingMenu(null)
      setOpenMenu((prev) => (prev === kind ? null : kind))
    }

    const tempToasterInfo =
      currentSession && !bySessionId.has(currentSession) && findToasterSessionInfo
        ? findToasterSessionInfo(currentSession)
        : null

    return h(
      'div',
      {
        className: 'fm-tabs-wrap',
        ref: wrapRef,
      },
      h(
        'div',
        {
          className: 'fm-tabs',
          ref: tabsRef,
          onWheel: (event) => {
            if (!event.currentTarget || event.deltaY === 0) return
            event.currentTarget.scrollLeft += event.deltaY
            event.preventDefault()
          },
        },
        h(
          'button',
          {
            type: 'button',
            className:
              'fm-tab fm-tab-new' +
              (!blankUnit && (newSessionMode || (aiPanelVisible && !currentSession)) ? ' active' : ''),
            title: isConcurrent ? '并发新建会话' : '在此文件夹开始新会话',
            onClick: (event) => {
              event.stopPropagation()
              setOpenMenu(null)
              if (focusWindow) focusWindow(win.id)
              if (isConcurrent && openConcurrentNewSession) {
                Promise.resolve(openConcurrentNewSession(win.id)).catch(() => {})
              } else if (startNewSession) {
                startNewSession(win.id).catch(() => {})
              } else {
                switchWindowSession(win.id, '').catch(() => {})
              }
            },
          },
          '＋',
        ),
        barSessions.map((item) => {
          const running = isSessionRunning(item)
          const pinned = sessionMeta.isPinned(item.sessionId)
          const archived = sessionMeta.isArchived(item.sessionId)
          const displayedUnit = displayedUnitBySession.get(item.sessionId) || null
          const canClose = Boolean(displayedUnit && onCloseTab)
          // Every ordinary tab can be dragged to another window (move/copy) or
          // Recycle Bin (delete). Only blank-desktop pop-out is disabled when
          // `isSoleDisplayed` is true (enforced by `sessionDrag`).
          const isSoleDisplayed =
            aiPanelVisible &&
            displayedUnitsCount <= 1 &&
            ownIds.has(item.sessionId) &&
            (displayedUnitsCount === 1 || currentSession === item.sessionId)
          const transferringList = Array.isArray(state && state.transferringSessionIds)
            ? state.transferringSessionIds
            : []
          const isTransferring = transferringList.includes(item.sessionId)
          const canDrag = !isTransferring
          const activateTab = (event) => {
            event.stopPropagation()
            setOpenMenu(null)
            if (focusWindow) focusWindow(win.id)
            // Tab click: activate the session for this window and show AI panel.
            switchWindowSession(win.id, item.sessionId).catch(() => {})
          }
          return h(
            'div',
            {
              key: item.sessionId,
              role: 'button',
              tabIndex: 0,
              className:
                'fm-tab' +
                (currentSession === item.sessionId ? ' active' : '') +
                (pinned ? ' pinned' : '') +
                (archived ? ' archived' : ''),
              'data-fm-flip-key': item.sessionId,
              'data-fm-tab-session': item.sessionId,
              'data-fm-tab-pinned': pinned ? '1' : '0',
              'data-fm-tab-draggable': canDrag ? '1' : '0',
              'data-fm-tab-sole': isSoleDisplayed ? '1' : '0',
              title:
                sessionMeta.sessionLabel(item) +
                (isSoleDisplayed
                  ? ' · 可拖到其他窗口移动（按 Ctrl 复制）或拖到回收站删除'
                  : ' · 可拖出窗口并发打开，或拖到其他窗口移动（按 Ctrl 复制）'),
              onMouseEnter: () => {
                convCache.prefetch(item.sessionId).catch(() => {})
              },
              draggable: canDrag,
              onDragStart: canDrag ? (event) => startItemDrag(event, item, { isSole: isSoleDisplayed }) : undefined,
              onDragEnd: canDrag ? (event) => finishItemDrag(event, item) : undefined,
              onClick: activateTab,
              onKeyDown: (event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault()
                  activateTab(event)
                }
              },
              onContextMenu: (event) => openItemMenu(event, item),
            },
            [
              pinned
                ? renderPinButton(h, {
                    key: 'pin',
                    className: 'fm-tab-pin',
                    size: 11,
                    attrs: { 'data-fm-tab-pin': item.sessionId },
                    onUnpin: () => {
                      if (onUnpinSession) onUnpinSession(item.sessionId)
                    },
                  })
                : null,
              running ? h('span', { key: 'spin', className: 'fm-tab-spin', title: '正在回复' }) : null,
              h('span', { key: 'label', className: 'fm-tab-label' }, sessionTabBarText(item)),
              canClose
                ? h(
                    'button',
                    {
                      key: 'close',
                      type: 'button',
                      className: 'fm-tab-close',
                      'data-fm-tab-close': item.sessionId,
                      title: '关闭会话',
                      'aria-label': '关闭会话 ' + sessionTabLabel(item),
                      draggable: false,
                      onPointerDown: (event) => event.stopPropagation(),
                      onMouseDown: (event) => event.stopPropagation(),
                      onClick: (event) => {
                        event.stopPropagation()
                        setOpenMenu(null)
                        if (focusWindow) focusWindow(win.id)
                        onCloseTab(win.id, displayedUnit.id, item.sessionId)
                      },
                    },
                    '×',
                  )
                : null,
            ],
          )
        }),
        blankUnit
          ? h(
              'div',
              {
                key: 'blank-' + blankUnit.id,
                role: 'button',
                tabIndex: 0,
                className: 'fm-tab' + (newSessionMode || !currentSession ? ' active' : ''),
                'data-fm-tab-blank': blankUnit.id,
                title: '新建并发会话',
                onClick: (event) => {
                  event.stopPropagation()
                  setOpenMenu(null)
                  if (focusWindow) focusWindow(win.id)
                  if (onActivateUnit) onActivateUnit(win.id, blankUnit.id)
                  else if (openConcurrentNewSession) Promise.resolve(openConcurrentNewSession(win.id)).catch(() => {})
                },
                onKeyDown: (event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault()
                    event.stopPropagation()
                    setOpenMenu(null)
                    if (focusWindow) focusWindow(win.id)
                    if (onActivateUnit) onActivateUnit(win.id, blankUnit.id)
                    else if (openConcurrentNewSession) Promise.resolve(openConcurrentNewSession(win.id)).catch(() => {})
                  }
                },
              },
              [
                h('span', { key: 'label', className: 'fm-tab-label' }, '新会话'),
                onCloseTab
                  ? h(
                      'button',
                      {
                        key: 'close',
                        type: 'button',
                        className: 'fm-tab-close',
                        'data-fm-tab-close': blankUnit.id,
                        title: '关闭新会话',
                        'aria-label': '关闭新会话',
                        draggable: false,
                        onPointerDown: (event) => event.stopPropagation(),
                        onMouseDown: (event) => event.stopPropagation(),
                        onClick: (event) => {
                          event.stopPropagation()
                          setOpenMenu(null)
                          if (focusWindow) focusWindow(win.id)
                          onCloseTab(win.id, blankUnit.id, '')
                        },
                      },
                      '×',
                    )
                  : null,
              ],
            )
          : null,
        isConcurrent && otherSessions.length > 0
          ? h(
              'button',
              {
                key: 'other-btn',
                ref: otherBtnRef,
                type: 'button',
                className: 'fm-tab fm-tab-dropup-btn' + (effectiveMenu === 'other' ? ' active' : ''),
                'data-fm-tab-dropup': 'other',
                'aria-expanded': effectiveMenu === 'other' ? 'true' : 'false',
                title: '展开本工作区其他未显示会话',
                onClick: (event) => toggleDropup('other', event),
              },
              '其他会话(' + otherSessions.length + ')',
            )
          : null,
        archivedCount > 0
          ? h(
              'button',
              {
                key: 'archived-btn',
                type: 'button',
                className: 'fm-tab fm-tab-right fm-tab-dropup-btn' + (effectiveMenu === 'archived' ? ' active' : ''),
                'data-fm-tab-dropup': 'archived',
                'aria-expanded': effectiveMenu === 'archived' ? 'true' : 'false',
                title: '查看已归档会话',
                onClick: (event) => toggleDropup('archived', event),
              },
              '已归档(' + archivedCount + ')',
            )
          : null,
      ),
      dropupPres.mounted && dropupPres.value && dropupPres.value.menu && dropupPres.value.items.length > 0
        ? h(
            'div',
            {
              key: 'dropup-' + dropupPres.value.menu,
              ref: dropupRef,
              role: 'listbox',
              'aria-label': dropupPres.value.menu === 'other' ? '其他会话' : '已归档会话',
              className:
                'fm-tabs-dropup fm-tabs-dropup-' + dropupPres.value.menu + (dropupPres.closing ? ' is-closing' : ''),
              'data-fm-tabs-dropup': dropupPres.value.menu,
              style:
                dropupPres.value.menu === 'other' || draggingMenu === dropupPres.value.menu
                  ? {
                      ...(dropupPres.value.menu === 'other' ? { left: otherLeft + 'px' } : {}),
                      ...(draggingMenu === dropupPres.value.menu ? { opacity: 0, pointerEvents: 'none' } : {}),
                    }
                  : undefined,
            },
            dropupPres.value.items.map((item) => {
              const pinned = sessionMeta.isPinned(item.sessionId)
              const running = isSessionRunning(item)
              const isOther = dropupPres.value.menu === 'other'
              const isActiveArchived = !isOther && currentSession === item.sessionId
              return h(
                'div',
                {
                  key: item.sessionId,
                  role: 'option',
                  tabIndex: 0,
                  'aria-selected': isActiveArchived ? 'true' : 'false',
                  className: 'fm-tabs-dropup-item' + (isActiveArchived ? ' active' : ''),
                  'data-fm-dropup-session': item.sessionId,
                  title:
                    sessionMeta.sessionLabel(item) +
                    (isOther
                      ? isConcurrent && openConcurrentSession
                        ? ' · 点击新建并发打开，或拖出窗口并发打开'
                        : ' · 可拖出窗口并发打开，或拖到其他窗口移动/拖到回收站删除'
                      : isConcurrent && openConcurrentSession
                        ? ' · 点击新建并发打开，或拖到其他窗口移动（恢复为活跃会话）'
                        : ' · 可拖到其他窗口移动（恢复为活跃会话）或拖到回收站删除'),
                  draggable: true,
                  onMouseEnter: () => {
                    convCache.prefetch(item.sessionId).catch(() => {})
                  },
                  onDragStart: (event) => {
                    // Keep the dropup node mounted (visually hidden) until dragend so the browser delivers dragend.
                    setDraggingMenu(dropupPres.value.menu)
                    startItemDrag(event, item, { isSole: !isOther })
                  },
                  onDragEnd: (event) => {
                    setDraggingMenu(null)
                    setOpenMenu(null)
                    finishItemDrag(event, item)
                  },
                  onClick: (event) => {
                    event.stopPropagation()
                    setOpenMenu(null)
                    if (focusWindow) focusWindow(win.id)
                    if (isConcurrent && openConcurrentSession) {
                      Promise.resolve(openConcurrentSession(win.id, item.sessionId)).catch(() => {})
                    } else {
                      switchWindowSession(win.id, item.sessionId).catch(() => {})
                    }
                  },
                  onKeyDown: (event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault()
                      event.stopPropagation()
                      setOpenMenu(null)
                      if (focusWindow) focusWindow(win.id)
                      if (isConcurrent && openConcurrentSession) {
                        Promise.resolve(openConcurrentSession(win.id, item.sessionId)).catch(() => {})
                      } else {
                        switchWindowSession(win.id, item.sessionId).catch(() => {})
                      }
                    }
                  },
                  onContextMenu: (event) => openItemMenu(event, item),
                },
                [
                  pinned
                    ? renderPinButton(h, {
                        key: 'pin',
                        className: 'fm-tab-pin',
                        size: 11,
                        attrs: { 'data-fm-tab-pin': item.sessionId },
                        onUnpin: () => {
                          if (onUnpinSession) onUnpinSession(item.sessionId)
                        },
                      })
                    : null,
                  running ? h('span', { key: 'spin', className: 'fm-tab-spin', title: '正在回复' }) : null,
                  h('span', { key: 'label', className: 'fm-tabs-dropup-label' }, sessionTabLabel(item)),
                  !isOther && onUnarchiveSession
                    ? h(
                        'button',
                        {
                          key: 'unarchive',
                          type: 'button',
                          className: 'fm-tabs-dropup-action',
                          'data-fm-unarchive-session': item.sessionId,
                          title: '取消归档此会话',
                          onPointerDown: (event) => event.stopPropagation(),
                          onClick: (event) => {
                            event.stopPropagation()
                            onUnarchiveSession(item)
                          },
                        },
                        '取消归档',
                      )
                    : null,
                ],
              )
            }),
          )
        : null,
    )
  }

  return { SessionTabs, sessionTabLabel, sessionTabBarText }
}
