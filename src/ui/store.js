// Single client store: state, patch/subscribe, tips and toasts.
//
// The app keeps a mirror variable (`state`) updated by a subscription so existing
// code can read `state.foo` after each patch without rebinding.

export function createStore(deps) {
  const React = deps.React

  let state = {
    active: false,
    loading: false,
    error: null,
    info: null,
    desktop: null,
    windows: [],
    focusId: 'desktop',
    hoverId: null,
    selection: [],
    anchor: null,
    desktopSelection: [],
    desktopAnchor: null,
    desktopLayout: { flow: 'vertical', sortKey: 'name', sortDir: 'asc', dirsFirst: true, positions: {} },
    clipboard: null,
    renaming: null,
    showHidden: false,
    typeahead: '',
    sidebarPrefs: { collapsed: {}, starred: [] },
    dialog: null,
    menu: null,
    tip: null,
    wallpaper: 0,
    wallpaperConfig: { kind: 'preset', preset: 0, customId: '', dim: 0 },
    customWallpapers: [],
    customWallpapersLoaded: false,
    wallpaperPanelOpen: false,
    debug: false,
    sessions: [],
    sessionsReady: false,
    sidechatSessionIds: [],
    sidechatFloats: [],
    sidechatBubble: null,
    sidechatHistoryMenu: null,
    heldMessages: [],
    heldRevision: 0,
    heldReady: false,
    heldPopover: null,
    heldUndo: null,
    heldPulseByWindow: {},
    heldBumpWinId: '',
    workspaces: [],
    workspacesReady: false,
    archivedIds: [],
    pinnedIds: [],
    models: [],
    permissions: [],
    defaultModelValue: '',
    defaultPermission: '',
    wsOpen: true,
    wsHeight: 220,
    wsPaths: true,
    wsX: null,
    wsY: null,
    wsDocked: false,
    // Full-canvas workspace-manager overlay (optional component, gated by
    // info.workspaceManager). Open/close is core state; the manager's own
    // selected/view/width state stays inside its component and localStorage.
    managerOpen: false,
    wmTheme: 'solid',
    // Persisted options (settings.json). rawPdf: open every PDF in the browser
    // viewer instead of showing the rendered first page. ai.*: per-workspace AI
    // unit ceiling plus M9.3-sum card AI summary preferences.
    settings: {
      preview: { rawPdf: false },
      ai: {
        maxConcurrentUnits: 4,
        summaryEnabled: true,
        summaryModel: '',
        summaryEffort: '',
        summaryMaxTokens: 400,
        summaryPrompt: '',
        phaseModel: '',
        panelCompactDefault: true,
        panelAutoPrecompress: true,
        panelPhaseChaptersEnabled: true,
        panelAiSearchEnabled: true,
        panelFoldLongUserMessages: true,
        panelCompressLongUserMessages: false,
        panelDoubleClickCompact: true,
      },
      wallpaper: {
        kind: 'preset',
        preset: 0,
        customId: '',
        dim: 0,
      },
    },
    // Undo/redo availability of the host history stack (menu enablement).
    history: { undo: 0, redo: 0 },
    fileOps: [],
    toasts: [],
    notifCenterOpen: false,
    aiInteractionHistory: [],
    aiReplyNotifications: [],
    gazetteNotices: [],
    notificationSettings: {
      replyPopupEnabled: true,
      replySummaryEnabled: true,
      storeAiReplies: true,
      storeAiInteractions: true,
      storeToasterNotifications: true,
    },
    snoozedPendingKeys: [],
    transferringSessionIds: [],
    trashedSessions: [],
    trashTab: 'files',
    globalNativePending: [],
    toaster: null,
    toasterPopover: null,
    toasterManager: null,
    toasterWizard: null,
    prism: {
      configuredPathKeys: [],
      appliedLensesByPathKey: {},
      autoEnterPathKeys: [],
      autoEnterDisabledPathKeys: [],
      globalSettings: {
        modelSpec: '',
        lensModels: {},
        refreshOnOpen: false,
        autoEnterPrism: false,
        gazetteGlobalBlocklist: [],
      },
      history: [],
      byWindow: {},
      presets: [],
      usageLogs: [],
      diagnostics: null,
    },
    prismPreflight: null,
    prismPitch: {
      open: false,
      loading: false,
      submitting: false,
      noFreshMaterial: false,
      winId: '',
      path: '',
      data: null,
      error: '',
    },
    prismProgress: null,
    prismSettings: null,
    aiUsageLedger: null,
    // AI session/focus state lives exclusively in `state.panelState`
    // (src/windows/panel-runtime.js): no per-window active panel pointer here.
    // Canonical workspace -> window -> panel -> session-unit state. `null` until
    // the panel runtime's first reconcile; panel-runtime is the only writer.
    panelState: null,
  }

  const managedToastTimers = deps.managedToastTimers === true
  const onToastPushed = typeof deps.onToastPushed === 'function' ? deps.onToastPushed : null
  const listeners = new Set()
  let tipTimer = 0
  let toastSeq = 0
  let toastOrderSeq = 0

  function getState() {
    return state
  }

  function subscribe(listener) {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }

  function patch(next) {
    state = Object.assign({}, state, next)
    for (const listener of Array.from(listeners)) {
      try {
        listener()
      } catch (error) {
        /* A broken listener must not break the others. */
      }
    }
  }

  function setTip(text) {
    patch({ tip: text })
    if (tipTimer) clearTimeout(tipTimer)
    tipTimer = setTimeout(() => patch({ tip: null }), 3600)
    // Every operation already reports through setTip, so mirroring it into a
    // toast gives copy/cut/paste/delete/rename feedback with one hook.
    if (text) pushToast(String(text))
  }

  function pushToast(text, options = {}) {
    const opts = options && typeof options === 'object' ? options : {}
    const markdown = Boolean(opts.markdown)
    const textStr = String(text == null ? '' : text)
    const title = typeof opts.title === 'string' ? opts.title : ''
    const level = typeof opts.level === 'string' ? opts.level : 'info'
    const defaultMs = markdown ? 6500 : managedToastTimers ? (level === 'error' ? 4500 : 2600) : 3000
    const durationMs =
      Number.isFinite(Number(opts.durationMs)) && Number(opts.durationMs) >= 1000
        ? Math.min(20000, Math.floor(Number(opts.durationMs)))
        : defaultMs
    const ts = Date.now()
    toastOrderSeq += 1

    if (managedToastTimers) {
      const current = Array.isArray(state.toasts) ? state.toasts : []
      if (!markdown) {
        const dupIdx = current.findIndex(
          (item) => item && !item.markdown && item.level === level && item.title === title && item.text === textStr,
        )
        if (dupIdx >= 0) {
          const prev = current[dupIdx]
          const updated = Object.assign({}, prev, {
            at: ts,
            orderSeq: toastOrderSeq,
            durationMs,
            repeatCount: (Number(prev.repeatCount) || 1) + 1,
          })
          const next = current.slice()
          next[dupIdx] = updated
          patch({ toasts: next })
          if (onToastPushed) onToastPushed(updated)
          return updated.id
        }
      }
      const id = 'toast' + (toastSeq += 1)
      const entry = {
        id,
        text: textStr,
        title,
        markdown,
        level,
        durationMs,
        repeatCount: 1,
        clickable: typeof opts.onClick === 'function',
        actionHint: typeof opts.actionHint === 'string' ? opts.actionHint : '',
        onClick: typeof opts.onClick === 'function' ? opts.onClick : null,
        at: ts,
        orderSeq: toastOrderSeq,
      }
      const next = current.slice(-7)
      next.push(entry)
      patch({ toasts: next })
      if (onToastPushed) onToastPushed(entry)
      return id
    }

    const id = 'toast' + (toastSeq += 1)
    const next = (state.toasts || []).slice(-3)
    next.push({
      id,
      text: textStr,
      title,
      markdown,
      level,
      durationMs,
      repeatCount: 1,
      at: ts,
      orderSeq: toastOrderSeq,
    })
    patch({ toasts: next })
    setTimeout(() => {
      patch({ toasts: (state.toasts || []).filter((item) => item.id !== id) })
    }, durationMs)
    return id
  }

  function useStore() {
    return React.useSyncExternalStore(subscribe, getState)
  }

  function dispose() {
    if (tipTimer) {
      clearTimeout(tipTimer)
      tipTimer = 0
    }
    listeners.clear()
  }

  return { getState, subscribe, patch, setTip, pushToast, useStore, dispose }
}
