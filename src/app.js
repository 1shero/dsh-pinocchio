import { parseMarkdown } from './markdown/pipeline.js'
import { renderTree } from './markdown/render.js'
import { createHighlighter } from './markdown/highlight.js'
import { createMathEngine } from './markdown/math.js'
import { createChunkLoader } from './core/chunk-loader.js'
import {
  pushHistory,
  stepIndex,
  canStep,
  isMissingPathError,
  pruneHistory,
  remapHistory,
  stepHistoryWithSkip,
} from './nav-history.js'
import { centeredHalfWidthBounds, maximizeBounds, restoreBounds } from './window-geometry.js'
import { CORE_SHARED_CSS as SHARED_CSS, DESKTOP_CSS, TOAST_CSS, DROP_CSS } from './ui/styles-core.js'
import { createLazyChunkShell } from './ui/lazy-chunk-shell.js'
import { createDialogComponents, resolveMenuBounds, computeMenuPlacement } from './ui/dialogs.js'
import { READABLE_TEXT_SELECTOR, createContextMenuRegistry, extractReadableSelectionText } from './ui/context-menu.js'
import { createTextCommands } from './ui/text-commands.js'
import { createStore } from './ui/store.js'
import { createFileOpOverlay } from './ui/file-op-toast.js'
import { createNotificationCenter } from './ui/notification-center.js'
import { createNotificationCenterChrome } from './desktop/notification-center-chrome.js'
import { mergePendingInboxItems, readNativePendingSource } from './core/pending-inbox.js'
import { createAiInteractionHistory } from './ai/interaction-history.js'
import { collectViewedSessionIds, createAiReplyNotifier } from './ai/reply-notifier.js'
import { createTurnSummaryClient } from './ai/turn-summary-client.js'
import { createPhaseClient } from './ai/phase-client.js'
import { createSpineCalloutStore } from './ai/bookmark-drawer.js'
import { createWorkspacePanel } from './desktop/workspace-panel.js'
import {
  loadWorkspaceDockState,
  sanitizeWorkspaceDockState,
  saveWorkspaceDockState,
} from './desktop/workspace-dock-state.js'
import {
  WALLPAPER_MAX_BYTES,
  loadWallpaperMirror,
  saveWallpaperMirror,
  wallpaperUrlFor,
} from './desktop/wallpaper-state.js'
import {
  createThemeChunkController,
  presetWallpaperIsBright,
  sampleWallpaperLuminance,
} from './desktop/wallpaper-luminance.js'
import { registerImageContextMenus, registerTrashContextMenus } from './desktop/context-menus.js'
import { registerWorkspaceContextMenus } from './supervisor/context-menus.js'
import { loadWorkspaceManagerTheme, sanitizeWorkspaceManagerTheme, saveWorkspaceManagerTheme } from './core/wm-theme.js'
import {
  loadAppearanceMode,
  loadPersistWindows,
  loadReducedMotionMode,
  resolveEffectiveAppearance,
  resolveReducedMotion,
  saveAppearanceMode,
  savePersistWindows,
  saveReducedMotionMode,
} from './core/appearance-state.js'
import { markWorkspaceSeen } from './supervisor/workspace-manager-seen.js'
import { createDesktop } from './desktop/desktop.js'
import { createWorkspaceActions } from './desktop/workspace-actions.js'
import { createWorkspaceRelocateClient } from './desktop/workspace-relocate-client.js'
import {
  captureDesktopSnapshot,
  clearDesktopSnapshot,
  detachWindowContent,
  readDesktopSnapshot,
  restoreDesktopState,
  saveDesktopSnapshot,
} from './desktop/desktop-cache.js'
import {
  DEFAULT_DESKTOP_LAYOUT,
  desktopGridCapacity,
  desktopItemKey,
  loadDesktopLayout,
  moveDesktopItemsToCell,
  placeIncomingDesktopEntries,
  pruneDesktopPositions,
  rearrangeDesktopLayout,
  reflowOutOfBandDesktopPositions,
  remapDesktopPositions,
  resolveDesktopGrid,
  sanitizeDesktopLayout,
  saveDesktopLayout,
} from './desktop/desktop-layout-state.js'
import { createSessionMenu } from './ai/session-menu.js'
import { createSessionTransferClient } from './ai/session-transfer-client.js'
import { createConversationReducer } from './ai/conversation.js'
import { createDiagnostics } from './plugin/diagnostics.js'
import { collectWorkspaceSnapshot } from './diagnostics/workspace-snapshot.js'
import { DICT, createTranslator, createLocalizedText } from './core/i18n.js'
import { baseName, canNavigateUp, dirName, isPathUnder, isRootPath, normalizePathKey, samePath } from './core/paths.js'
import { previewLanguage, isMarkdownName, formatBytes, formatTokens, rowTime, lineCount } from './core/format.js'
import {
  DEFAULT_SETTINGS,
  WALLPAPER_PRESET_COUNT,
  clampAiMaxConcurrentUnits,
  clampWallpaperDim,
  clampWallpaperPreset,
  sanitizeManagerBackground,
  sanitizeSettings,
  sanitizeWallpaperSetting,
} from './core/settings-schema.js'
import { createBridge } from './core/bridge.js'
import { createCompactDiagProbe } from './core/compact-diag.js'
import { createDebugRecorder, describeTarget } from './core/debug.js'
import { createInputTrace } from './core/input-trace.js'
import { createDiagnosticErrorBoundary } from './ui/error-boundary.js'
import { createDragShield } from './windows/drag-shield.js'
import { createWindowViewState } from './windows/view-state.js'
import { createPanelRuntime } from './windows/panel-runtime.js'
import { createPanelActions } from './windows/panel-actions.js'
import { aiOfWindow } from './windows/window-ai.js'
import { createWorkspaceQueues } from './ai/send-queue.js'
import { createWindowFrame } from './windows/frame.js'
import { createMarkdownView } from './markdown/view.js'
import { createMarkdownProvider } from './markdown/provider.js'
import { createSplitService } from './windows/split.js'
import { createWindowDrag } from './windows/window-drag.js'
import { evaluateNarrowRailTransition } from './windows/window-tiling.js'
import { maxWindowSeq, resolveCloseWindowShortcut, topStackedWindow } from './windows/window-stack.js'
import { initialWindowWidth, PANEL_DEFS } from './windows/panel-defs.js'
import {
  DEFAULT_WINDOW_SIZE,
  PANEL_COMFORT_WIDTH,
  PANEL_IDS,
  UNIT_MIN_WIDTH,
  WINDOW_MIN,
  computePanelRatioWidths,
  emptyAiState,
  normalizeWorkspaceKey,
  panelAvailability,
  visibleAiUnitsOf,
} from './windows/panel-state.js'
import { createIconPipeline } from './files/icons.js'
import { createSelectionService, surfaceAnchor, surfaceSelection } from './files/selection.js'
import { createMarquee } from './files/marquee.js'
import { createMutations } from './files/mutations.js'
import { createClipboard } from './files/clipboard.js'
import { createFileOpRunner } from './files/file-op-runner.js'
import { createDragService } from './files/drag.js'
import { createEntryItem } from './files/entry-item.js'
import { createWorkspaceFolders, sameWorkspaceProjection } from './files/workspace-folders.js'
import {
  computeGridColumns,
  filterWindowEntries,
  findTypeaheadMatch,
  isHiddenDotfile,
  resolveArrowNavigation,
} from './files/keyboard-nav.js'
import { scrollTopForIndex } from './files/virtual-window.js'
import {
  loadSidebarPrefs,
  saveSidebarPrefs,
  setAllSidebarCollapsed,
  toggleSidebarCollapsed,
  toggleSidebarStar,
} from './files/sidebar-prefs.js'
import { createFileList } from './files/list-view.js'
import { nextFileSortDir } from './files/file-info.js'
import { createColumnView } from './files/column-view.js'
import {
  closeFileTab,
  closeOtherFileTabs,
  createFileTab,
  ensureWindowTabs,
  mergeAllTabsBetweenWindows,
  moveFileTabBetweenWindows,
  openFileTab,
  reorderFileTabs,
  switchFileTab,
  syncActiveTabFromWindow,
  tearOffFileTab,
} from './files/tabs-state.js'
import { buildColumnChain, selectInColumnTrail, stepColumnSelection } from './files/column-state.js'
import { flattenListTree, stepListTreeKey, toggleExpandedPath } from './files/list-tree.js'
import { collectDroppedFileItems, uploadExternalFileStream, uploadHeldBlobStream } from './files/external-drop.js'
import {
  GRID_ZOOM_DESKTOP_KEY,
  GRID_ZOOM_WINDOW_KEY,
  gridZoomMetrics,
  loadGridZoomIdx,
  sanitizeGridZoomIdx,
  saveGridZoomIdx,
} from './core/appearance-state.js'
import { createMenus } from './files/menus.js'
import { IMAGE_EXT, glyphFor, createDesktopIcon } from './files/glyphs.js'
import { createPreviewActions } from './preview/actions.js'
import { createPreviewPanel, scrollFileItemIntoView } from './preview/panel.js'
import { createToasterClient } from './toaster/client.js'
import { createToasterLiveStream } from './toaster/live-stream.js'
import { createToasterTopbar } from './toaster/topbar.js'
import { folderWatchersForPath } from './toaster/state.js'
import {
  DEFAULT_BRIEFING_LENS,
  DEFAULT_GAZETTE_LENS,
  createLensRegistry,
  isPrismAutoEnterDisabled,
  shouldAutoEnterPrism,
  shouldStayInPrismOnNavigate,
} from './prism/state.js'
import { createPrismIconCache } from './prism/prism-icon-cache.js'
import { createPrismClient } from './prism/client.js'
import { captureSelectionAnchor, clampSelectionBarPosition } from './upstream/context-capture.js'
import { createUpstreamClient } from './upstream/client.js'
import { createUpstreamSelectionBar } from './upstream/selection-bar.js'
import { createSessionMeta, markSessionRunningInList, reconcileLoadedSessions } from './ai/sessions.js'
import { createConvCache } from './ai/conv-cache.js'
import { collectUserEchoRequestIds, createPolling } from './ai/polling.js'
import { settlePendingEntries } from './ai/pending.js'
import { createAiOptions } from './ai/options.js'
import { createReferences, referenceMention } from './ai/references.js'
import { createRowsView } from './ai/rows-view.js'
import { createSessionTabs } from './ai/session-tabs.js'
import { createAiUnitView } from './ai/unit-view.js'
import { openDirectFollow } from './ai/direct.js'
import { createComposerBar } from './ai/composer-bar.js'
import { createSidechatEntryButton } from './ai/sidechat-entry.js'
import { createHeldEntryButton } from './ai/held-entry.js'
import { countHeldBuckets, hasHeldContent, resolveCapsuleState, shouldTriggerTurnEndPulse } from './ai/held-model.js'
import {
  openOrFocusFloat,
  focusFloat,
  closeFloatById,
  deriveSidechatBusyFromFrames,
  bringVerbatimTextToMain,
} from './ai/sidechat-float-model.js'
import { createSessionActions } from './ai/session-actions.js'
import { pushTestMuxFrames, testMuxWebSocket } from './ai/test-mux.js'
import { createComposer } from './ai/composer.js'
import { createDrafts, draftKey, draftSnapshot, isBlankDraft } from './ai/drafts.js'
import { rowHasText, segmentRows, rowUsage, rowText, toolSummary, toolDiff, groupEditStats } from './ai/rows.js'

// Ported verbatim from the single-file client.js implementation.
// The build wraps this factory with window.__ModuleLoader__.load.
export default function factory(require) {
  const React = require('react')
  const h = React.createElement
  let createPortal = null
  try {
    const reactDom = typeof require === 'function' ? require('react-dom') : null
    if (reactDom && typeof reactDom.createPortal === 'function') createPortal = reactDom.createPortal
  } catch {
    createPortal = null
  }
  // Reuse native DeepSeek Harness UI primitives directly from the Host module
  // loader when available; fall back cleanly to sprite/DOM equivalents in tests.
  let uiPrimitives = null
  try {
    uiPrimitives = typeof require === 'function' ? require('@deepseek-ai/dsh-client-ui-primitives') : null
  } catch {
    uiPrimitives = null
  }
  const ROUTE = '/api/pinocchio/rpc'

  const DEBUG_LOG_KEY = 'dsh-file-manager.debugLog'
  function isDebugBootLogEnabled() {
    try {
      return typeof localStorage !== 'undefined' && localStorage.getItem(DEBUG_LOG_KEY) === '1'
    } catch {
      return false
    }
  }

  /* Report that this module reached the browser only when debug boot logging is enabled. */
  ;(function announce() {
    if (!isDebugBootLogEnabled()) return
    try {
      fetch(ROUTE, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          action: 'report',
          payload: { kind: 'module-evaluated', react: String(React.version || '') },
        }),
      }).catch(function () {})
    } catch (error) {
      /* Reporting is best effort. */
    }
  })()

  /* ----------------------------------------------------------------- */
  /* text                                                              */
  /* ----------------------------------------------------------------- */

  let t = createTranslator({ getBound: () => null, getLocaleId: () => 'zh' })
  /* ----------------------------------------------------------------- */
  /* store                                                             */
  /* ----------------------------------------------------------------- */

  const WALLPAPERS = WALLPAPER_PRESET_COUNT
  const BUILD = 'md-13'
  const DEBUG_KEY = 'dsh-file-manager.debug'

  const chunkLoader = createChunkLoader({ requireFn: require })
  const chunkStyleNodes = new Map()
  function mountChunkStyle(name, css) {
    if (!name || !css || typeof document === 'undefined') return
    const parent = document.head || document.documentElement
    const existing = chunkStyleNodes.get(name)
    if (existing) {
      try {
        if (existing.textContent !== String(css)) existing.textContent = String(css)
        if (name === 'theme-light' && parent && existing.parentNode === parent && existing.nextSibling) {
          parent.appendChild(existing)
        }
      } catch {
        /* Style update is best effort. */
      }
      return
    }
    try {
      const styleEl = document.createElement('style')
      styleEl.setAttribute('data-fm-chunk-style', String(name))
      styleEl.textContent = String(css)
      if (parent && typeof parent.appendChild === 'function') {
        const themeLightEl = name !== 'theme-light' ? chunkStyleNodes.get('theme-light') : null
        if (themeLightEl && themeLightEl.parentNode === parent && typeof parent.insertBefore === 'function') {
          parent.insertBefore(styleEl, themeLightEl)
        } else {
          parent.appendChild(styleEl)
        }
        chunkStyleNodes.set(name, styleEl)
      }
    } catch {
      /* Style mounting is best effort. */
    }
  }
  function unmountChunkStyle(name) {
    const styleEl = chunkStyleNodes.get(name)
    if (!styleEl) return
    try {
      if (typeof styleEl.remove === 'function') styleEl.remove()
      else if (styleEl.parentNode) styleEl.parentNode.removeChild(styleEl)
    } catch {
      /* Best effort. */
    }
    chunkStyleNodes.delete(name)
  }
  function unmountAllChunkStyles() {
    for (const styleEl of chunkStyleNodes.values()) {
      try {
        if (typeof styleEl.remove === 'function') styleEl.remove()
        else if (styleEl.parentNode) styleEl.parentNode.removeChild(styleEl)
      } catch {
        /* Best effort. */
      }
    }
    chunkStyleNodes.clear()
  }
  const themeChunkController = createThemeChunkController({
    loadChunk: (name) => chunkLoader.loadChunk(name),
    mountChunkStyle,
    unmountChunkStyle,
  })
  const lazyChunkShell = createLazyChunkShell({ h, React, chunkLoader, mountChunkStyle })
  const mathEngine = createMathEngine({ chunkLoader })
  try {
    globalThis.__fmMathRuntime__ = mathEngine
  } catch {
    /* Optional global runtime pointer. */
  }
  const highlighter = createHighlighter({ chunkLoader })

  let notificationCenter = null
  let aiReplyNotifier = null
  let wmPreviewSessionId = ''
  let lastActiveState = false
  let mathReadyRev = 0
  const store = createStore({
    React,
    managedToastTimers: true,
    onToastPushed: (entry) => {
      if (notificationCenter) notificationCenter.trackToast(entry)
    },
  })
  let state = store.getState()
  const spineCalloutStore = createSpineCalloutStore()
  const unsubMathEngine = mathEngine.subscribe(() => {
    mathReadyRev += 1
    patch({ _mathReady: mathReadyRev })
  })
  // Keep the local mirror current: services and old code read `state.foo`.
  let syncingViewedRead = false
  let lastNotifOpenState = false
  store.subscribe(() => {
    state = store.getState()
    const nowNotifOpen = Boolean(state.notifCenterOpen)
    if (nowNotifOpen !== lastNotifOpenState) {
      lastNotifOpenState = nowNotifOpen
      if (nowNotifOpen) {
        themeChunkController.ensureOverlaysCss().catch(() => {})
        if (state.controlCenterOpen) patch({ controlCenterOpen: false })
      }
    }
    const nowActive = Boolean(state.active)
    if (nowActive !== lastActiveState) {
      lastActiveState = nowActive
      if (nowActive) {
        chunkLoader.revalidateChunks().catch(() => {})
        chunkLoader.scheduleIdlePrefetch(['shiki', 'katex'])
      } else {
        chunkLoader.cancelIdlePrefetch()
      }
    }
    if (
      aiReplyNotifier &&
      !syncingViewedRead &&
      ((Array.isArray(state.aiReplyNotifications) && state.aiReplyNotifications.length > 0) ||
        (Array.isArray(state.fileOps) && state.fileOps.some((j) => j && j.kind === 'aiReply')))
    ) {
      syncingViewedRead = true
      try {
        aiReplyNotifier.syncViewedReadState()
      } finally {
        syncingViewedRead = false
      }
    }
  })
  const { getState, subscribe, patch, setTip, pushToast, useStore } = store
  patch({
    sidebarPrefs: loadSidebarPrefs(),
    desktopZoomIdx: loadGridZoomIdx(typeof localStorage !== 'undefined' ? localStorage : null, GRID_ZOOM_DESKTOP_KEY),
    windowZoomIdx: loadGridZoomIdx(typeof localStorage !== 'undefined' ? localStorage : null, GRID_ZOOM_WINDOW_KEY),
    desktopZoomHud: '',
    dirEntriesCache: {},
    diskSpaceByWin: {},
    tabMergeTargetWinId: null,
  })

  function toggleSidebarSectionCollapse(sectionId) {
    const next = toggleSidebarCollapsed(state.sidebarPrefs, sectionId)
    saveSidebarPrefs(null, next)
    patch({ sidebarPrefs: next })
  }

  function setAllSidebarSectionsCollapsed(collapsed, sectionIds) {
    const next = setAllSidebarCollapsed(state.sidebarPrefs, sectionIds, collapsed)
    saveSidebarPrefs(null, next)
    patch({ sidebarPrefs: next })
  }

  function toggleSidebarFavoriteStar(targetPath) {
    const next = toggleSidebarStar(state.sidebarPrefs, targetPath)
    saveSidebarPrefs(null, next)
    patch({ sidebarPrefs: next })
  }

  notificationCenter = createNotificationCenter({
    getState: () => state,
    patch,
  })
  const aiInteractionHistory = createAiInteractionHistory({
    getState: () => state,
    patch,
    rpc: (...args) => rpc(...args),
  })
  aiInteractionHistory.load()

  let workspaceActionsRef = null
  let sidechatResumeStreamRef = null
  let bringSidechatTextToMainRef = null

  function resolveMountedWorkspacePath(targetPath) {
    const target = String(targetPath || '').trim()
    if (!target) return ''
    const list = Array.isArray(state.workspaces) ? state.workspaces : []
    let best = ''
    for (const ws of list) {
      if (!ws || !ws.path) continue
      if (isRootPath(ws.path)) continue
      if (workspaceActionsRef && workspaceActionsRef.isDeletedPath(ws.path)) continue
      if (samePath(ws.path, target) || isPathUnder(ws.path, target)) {
        if (!best || String(ws.path).length > best.length) best = String(ws.path)
      }
    }
    return best
  }

  function mountedFolderOfWindow(winId) {
    const mw = panelRuntime.stateWindow(winId)
    if (mw && mw.workspacePath) return String(mw.workspacePath)
    const win = state.windows.find((w) => w && w.id === winId) || null
    return win && win.path ? resolveMountedWorkspacePath(win.path) || String(win.path) : ''
  }

  // Canonical workspace -> window -> panel -> session-unit store
  // (`state.panelState`). It is the ONLY source of truth for panel layout,
  // AI units, workspace active session and the workspace send queue; window
  // records under `state.windows` keep chrome, navigation and file/preview
  // CONTENT only. See src/windows/panel-state.js / panel-runtime.js.
  const panelRuntime = createPanelRuntime({
    getState: () => state,
    patch,
    maxAiUnits: () => aiMaxUnits(),
    previewAvailable: () => Boolean(state.info && state.info.preview),
    // Same capability map the frame renders with: a panel the Host cannot
    // render must not reserve layout width or force the window minimum.
    availablePanels: () => panelAvailability(state.info),
    // Registered workspace root check + nearest ancestor workspace resolution:
    // entering a plain subfolder stays mounted on the ancestor workspace,
    // while entering a child workspace switches the mount to that child.
    isWorkspaceRoot: (target) =>
      !isRootPath(target) &&
      Array.isArray(state.workspaces) &&
      state.workspaces.some(
        (workspace) =>
          workspace &&
          samePath(workspace.path, target) &&
          !(workspaceActionsRef && workspaceActionsRef.isDeletedPath(workspace.path)),
      ),
    resolveWorkspaceRoot: (target) => resolveMountedWorkspacePath(target) || String(target || ''),
    canvasMetricsOf: (win) => {
      if (typeof document === 'undefined' || typeof document.querySelector !== 'function') {
        return { canvasWidth: Infinity, borderX: 2 }
      }
      const canvas = document.querySelector('.fm-canvas')
      const rawCanvasW = canvas ? Math.round(canvas.getBoundingClientRect().width) : 0
      const canvasWidth = rawCanvasW > 0 ? rawCanvasW : Infinity
      let borderX = 2
      if (win && win.id) {
        const escaped = String(win.id).replace(/"/g, '\\"')
        const frame = document.querySelector('.fm-win[data-win-id="' + escaped + '"]')
        if (frame) {
          const measured = Math.round(frame.getBoundingClientRect().width - (Number(win.w) || 0))
          if (Number.isFinite(measured) && measured >= 0 && measured <= 16) borderX = measured
        }
      }
      return { canvasWidth, borderX }
    },
    onNavPanelClose: (tr) => {
      if (!tr || !tr.winId) return
      if (tr.nextWinPatch && Object.keys(tr.nextWinPatch).length > 0) {
        patchWindow(tr.winId, tr.nextWinPatch)
      }
      animateFrameGeometry(tr.winId, tr.fromGeo, tr.toGeo, tr.opts)
    },
  })
  function queueWorkspaceKey(queueKey, snapshot) {
    const key = String(queueKey || '')
    if (!key) return ''
    if (key.startsWith('window:')) {
      const mw = panelRuntime.stateWindow(key.slice(7))
      return mw ? mw.workspaceKey : ''
    }
    const sid =
      (snapshot && snapshot.inFlight && snapshot.inFlight.sessionId) ||
      (snapshot && snapshot.pending && snapshot.pending[0] && snapshot.pending[0].sessionId) ||
      (key.startsWith('session:') ? key.slice(8) : '')
    if (sid) {
      const unit = panelRuntime.allAiUnits().find((item) => item && item.sessionId === sid)
      if (unit && unit.hostWindowId) {
        const mw = panelRuntime.stateWindow(unit.hostWindowId)
        if (mw && mw.workspaceKey) return mw.workspaceKey
      }
      const sess = (state.sessions || []).find((item) => item && item.sessionId === sid)
      if (sess && sess.cwd) return normalizeWorkspaceKey(sess.cwd)
    }
    const registry = panelRuntime.stateSnapshot().registry
    return registry[key] ? key : ''
  }

  function syncWorkspaceQueueMirror() {
    const registry = panelRuntime.stateSnapshot().registry
    const byWs = new Map()
    for (const wsKey of Object.keys(registry)) {
      byWs.set(wsKey, { inFlight: null, pending: [], updatedAt: Date.now() })
    }
    for (const key of sendQueues.keys()) {
      const snap = sendQueues.snapshot(key)
      if (!snap || (!snap.inFlight && (!snap.pending || snap.pending.length === 0))) continue
      const wsKey = queueWorkspaceKey(key, snap)
      if (!wsKey) continue
      let bucket = byWs.get(wsKey)
      if (!bucket) {
        bucket = { inFlight: null, pending: [], updatedAt: Date.now() }
        byWs.set(wsKey, bucket)
      }
      if (snap.inFlight) {
        if (!bucket.inFlight) bucket.inFlight = snap.inFlight
        else bucket.pending.push(snap.inFlight)
      }
      if (Array.isArray(snap.pending) && snap.pending.length > 0) {
        bucket.pending.push(...snap.pending)
      }
      if (snap.updatedAt > bucket.updatedAt) bucket.updatedAt = snap.updatedAt
    }
    for (const [wsKey, summary] of byWs.entries()) {
      panelRuntime.setQueue(wsKey, summary)
    }
  }

  /** Per-session send FIFO (canonical workspace mirror in panelState). */
  const sendQueues = createWorkspaceQueues({
    onChange: () => syncWorkspaceQueueMirror(),
  })
  // Test-only: queue entries whose job never performs an RPC, so S23 can
  // assert FIFO ordering without starting a real model turn.
  const testQueueEntries = new Map()
  let panelReconciling = false
  store.subscribe(() => {
    state = store.getState()
    // `reconcile()` patches `panelState` only when a window record changed its
    // identity/geometry/content; the nested patch is ignored here so it cannot
    // recurse.
    if (panelReconciling) return
    panelReconciling = true
    try {
      panelRuntime.reconcile()
    } finally {
      panelReconciling = false
    }
  })

  let winSeq = 0
  function syncWinSeq(windowsList) {
    const highest = maxWindowSeq(
      Array.isArray(windowsList) ? windowsList : state.windows,
      state.panelState && state.panelState.windows,
    )
    if (highest > winSeq) winSeq = highest
  }
  function nextWindowId() {
    syncWinSeq(state.windows)
    const taken = new Set((state.windows || []).map((w) => w && w.id).filter(Boolean))
    if (state.panelState && state.panelState.windows) {
      for (const key of Object.keys(state.panelState.windows)) taken.add(key)
    }
    let candidate = 'w' + ++winSeq
    while (taken.has(candidate)) {
      candidate = 'w' + ++winSeq
    }
    return candidate
  }
  let zSeq = 0
  const nextZOrder = () => (zSeq += 1)
  const windowLoadSeq = new Map()
  const previewLoadSeq = new Map()
  let panelSlotSeq = 0
  let layoutService = null
  // Client service that can switch the host UI to a given session.
  let uiWorkspaceService = null
  let clientCtx = null
  const viewState = createWindowViewState()
  const { bodyNodes, inputNodes, flowNodes, scrollMemory } = viewState
  // M9.3 supervisor diagnostics for the Playwright seam: the last workspace
  // drag reference object and a bounded log of metrics/cards requests. Both are
  // passive recording only (no behaviour change, no extra RPC).
  let lastWorkspaceDragPayload = null
  const workspaceDataRequests = []
  const listeners = new Set()
  // Markdown block cache instance; created below, used by the session-switch
  // hook and the plugin teardown. `null` until then, so early calls are safe.
  let markdownView = null
  // Window-level AI composer view state. UI state only (menus, chips, draft
  // mode): the session itself lives in the canonical AI unit.
  function emptyComposer() {
    return {
      attachments: [],
      references: [],
      autoFolderRef: '',
      dismissedAutoFolderRef: '',
      mentions: null,
      slash: null,
      slashCaret: -1,
      slashCatalog: null,
      slashSeq: 0,
      slashPending: '',
      slashNotified: false,
    }
  }
  // Composer-only fields travel as one record: derive the key set from the
  // factory so a new composer field cannot be routed to the session view by
  // accident (patchWindowAi splits its input with this set).
  const COMPOSER_KEYS = new Set(Object.keys(emptyComposer()))
  const panelActions = createPanelActions({
    getState: () => state,
    patch,
    patchWindow: (id, next) => patchWindow(id, next),
    runtime: panelRuntime,
    windowById: (id) => rawWindow(id),
    setTip,
    availablePanels: () => panelAvailability(state.info),
    openIndependentWindow: (sourceId, unit, options) => openIndependentWindow(sourceId, unit, options),
    onUnitRemoved: (unit, removed) => {
      polling.stopDirect(unit.id)
      if (removed && removed.remaining > 0 && removed.windowId && removed.switchedToSession !== undefined) {
        sessionActions.applySwitchContext(
          removed.windowId,
          {
            win: windowById(removed.windowId),
            mountedFolder: mountedFolderOfWindow(removed.windowId),
            wasNewSession: !String(unit && unit.sessionId),
            previousSessionId: String((unit && unit.sessionId) || ''),
            outgoingKey: '',
          },
          removed.switchedToSession,
        )
      }
    },
    onPanelShown: (winId, panelId) => {
      if (panelId === 'preview') syncPreviewOnShow(winId)
    },
    onAnimateGeometry: (winId, fromGeo, toGeo, opts) => animateFrameGeometry(winId, fromGeo, toGeo, opts),
    bringToFront: (id) => bringToFront(id),
    onCloseWindow: (id) => closeWindow(id),
  })

  /* ----------------------------------------------------------------- */
  /* host bridge                                                       */
  /* ----------------------------------------------------------------- */

  function describeError(error) {
    const message = String((error && error.message) || error)
    if (/unauthorized|401/i.test(message)) {
      return 'Host 拒绝了请求：浏览器凭证没通过同源校验（日志里有 rpc-rejected 记录）'
    }
    if (/HTTP 405/.test(message)) {
      return 'HTTP 405：路由方法不匹配（Host 半未更新？需要完整重启应用）'
    }
    return message
  }

  /* ----------------------------------------------------------------- */
  /* host bridge / debug / input trace                                 */
  /* ----------------------------------------------------------------- */

  const bridge = createBridge({ endpoint: ROUTE })
  const debug = createDebugRecorder({
    isEnabled: () => Boolean(state.debug),
    send: (events) => bridge.rpcRaw('report', { kind: 'debug', events }),
  })
  bridge.attachDebug(debug)
  const rpc = bridge.rpc
  const trace = bridge.trace
  const debugLog = (event, fields) => debug.log(event, fields)
  const inputTrace = createInputTrace({ rpc })
  const compactDiag = createCompactDiagProbe({
    rpc,
    build: BUILD,
    copyText: (text) => copyToSystemClipboard(text),
  })
  const { DiagnosticErrorBoundary } = createDiagnosticErrorBoundary({
    React,
    h,
    onError: (err, info, scope) =>
      compactDiag.recordError('react-boundary:' + scope, err, {
        componentStack: info && info.componentStack ? info.componentStack : '',
      }),
    getDump: () => compactDiag.dump(),
    copyText: (text) => copyToSystemClipboard(text),
  })

  // Pure conversation fold. The factory owns the one-shot shape-trace flags;
  // the module has no state of its own (scripts/check-module-state.mjs).
  const { textOfBlocks, createConversation, applyEvent, applyFrame, buildConversation } = createConversationReducer({
    trace,
    build: BUILD,
  })

  function toggleDebug() {
    const next = !state.debug
    patch({ debug: next })
    try {
      localStorage.setItem(DEBUG_KEY, next ? '1' : '0')
    } catch (error) {
      /* Storage is optional. */
    }
    if (next) {
      debugLog('debug-on')
      try {
        diagnostics.probe().catch(() => {})
      } catch (error) {
        /* Probing is optional. */
      }
    }
  }

  /* ----------------------------------------------------------------- */
  /* helpers                                                           */
  /* ----------------------------------------------------------------- */

  function isEditableNode(node) {
    if (!node || typeof node !== 'object') return false
    try {
      if (node.isContentEditable) return true
    } catch (error) {
      /* detached node */
    }
    const tag = String(node.tagName || '').toUpperCase()
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
    if (typeof node.getAttribute === 'function') {
      if (node.getAttribute('role') === 'textbox') return true
      if (node.getAttribute('contenteditable') === 'true') return true
    }
    return false
  }

  function isTypingTarget(target, event) {
    const nodes = []
    if (event && typeof event.composedPath === 'function') nodes.push(...event.composedPath())
    let node = target
    while (node && typeof node === 'object') {
      nodes.push(node)
      node = node.parentElement || (node.getRootNode && node.getRootNode().host)
    }
    // A keyboard event can be retargeted (shadow DOM) or arrive on body while
    // the real editable control still owns focus. Check both.
    if (nodes.some(isEditableNode)) return true
    return isEditableNode(typeof document !== 'undefined' ? document.activeElement : null)
  }

  /** Selected readable text (AI, preview, supervisor, dialogs) wins over file copy. */
  function selectedReadableText() {
    try {
      const sel = typeof window !== 'undefined' && window.getSelection ? window.getSelection() : null
      return extractReadableSelectionText(sel, READABLE_TEXT_SELECTOR)
    } catch (error) {
      /* Selection APIs are best effort. */
      return ''
    }
  }

  /* ----------------------------------------------------------------- */
  /* views: which entries the focused panel holds                       */
  /* ----------------------------------------------------------------- */

  /** The real window record (never an AI unit). */
  function rawWindow(id) {
    return state.windows.find((win) => win && win.id === id) || null
  }

  /** Live AI-unit ceiling: persisted setting, clamped to 1..8. */
  function aiMaxUnits() {
    return clampAiMaxConcurrentUnits(state.settings && state.settings.ai && state.settings.ai.maxConcurrentUnits)
  }

  /**
   * Composite window view for services that expect geometry plus the active
   * AI unit. `activeUnit` is a direct reference into panelState; `ai` is no
   * longer copied here. The composer stays on the window record.
   */
  function windowView(win) {
    if (!win) return null
    const mw = panelRuntime.stateWindow(win.id)
    const layout = panelRuntime.layoutOf(win.id)
    const composer = win.composer || emptyComposer()
    return {
      ...win,
      composer,
      activeUnit: activeUnitOf(win.id),
      panelOrder: mw ? mw.panelOrder : PANEL_IDS.slice(),
      previewOn: mw ? !mw.panels.preview.hidden : false,
      aiWidth: layout ? layout.widths.ai : 0,
      previewW: layout ? layout.widths.preview : 0,
    }
  }

  function parseSidechatTargetId(id) {
    const raw = String(id || '')
    return raw.startsWith('sidechat:') ? raw.slice(9).trim() : ''
  }

  function sidechatEntriesForPath(targetPath) {
    const dir = String(targetPath || '').trim()
    if (!dir || !state.dirEntriesCache || typeof state.dirEntriesCache !== 'object') return []
    if (Array.isArray(state.dirEntriesCache[dir])) return state.dirEntriesCache[dir]
    for (const key of Object.keys(state.dirEntriesCache)) {
      if (samePath(key, dir) && Array.isArray(state.dirEntriesCache[key])) {
        return state.dirEntriesCache[key]
      }
    }
    return []
  }

  function sidechatFloatView(sessionId) {
    const sid = String(sessionId || '').trim()
    if (!sid) return null
    const fl = (Array.isArray(state.sidechatFloats) ? state.sidechatFloats : []).find((f) => f && f.sessionId === sid)
    if (!fl) return null
    const ai = Object.assign(
      {
        sessionId: fl.sessionId,
        folderPath: fl.workspacePath || '',
        following: true,
        direct: true,
        busy: Boolean(fl.busy),
        sending: false,
        rows: [],
        conv: null,
        pending: [],
        queue: [],
        queueSessionId: fl.sessionId,
        references: [],
        attachments: [],
        mentions: null,
        slash: null,
        slashCatalog: null,
        slashCaret: -1,
        sendMode: 'queue',
        nativePending: null,
        error: null,
      },
      fl.ai || {},
    )
    return {
      id: 'sidechat:' + fl.sessionId,
      kind: 'sidechat',
      path: fl.workspacePath || '',
      title: fl.title || '顺便问一句',
      input: String(fl.input || ''),
      entries: sidechatEntriesForPath(fl.workspacePath),
      composer: ai,
      ai,
    }
  }

  function windowById(id) {
    const scSid = parseSidechatTargetId(id)
    if (scSid) return sidechatFloatView(scSid)
    const found = panelRuntime.unitOf(id)
    if (found) return found.unit
    const win = rawWindow(id)
    return win ? windowView(win) : null
  }

  /** The AI unit that owns a window's composer right now (or null). */
  function activeUnitOf(winId) {
    return panelRuntime.activeUnitOf(winId)
  }

  function unitForSession(winId, sessionId) {
    return panelRuntime.unitForSession(winId, sessionId)
  }

  function focusedWindow() {
    const win = rawWindow(state.focusId)
    if (!win || win.kind === 'trash') return null
    return windowView(win)
  }

  function focusedEntries() {
    if (state.focusId === 'desktop') return state.desktop ? state.desktop.entries : []
    const win = focusedWindow()
    return win ? win.entries || [] : []
  }

  function focusedDirectory() {
    if (state.focusId === 'desktop') return state.desktop ? state.desktop.path : null
    const win = focusedWindow()
    return win ? win.path : null
  }

  function directoryOf(id) {
    if (!id || id === 'desktop') return state.desktop ? state.desktop.path : null
    const win = windowById(id)
    return win && win.kind !== 'trash' ? win.path : null
  }

  /**
   * Where a paste lands: the panel under the pointer first, then the panel
   * that was clicked last. Copying in one place and pasting in another is
   * the normal flow, so the pointer decides and focus is only a fallback.
   */
  function pasteTarget() {
    const hovered = directoryOf(state.hoverId)
    if (hovered) return hovered
    return directoryOf(state.focusId)
  }

  function entriesIn(directory) {
    if (state.desktop && state.desktop.path === directory) return state.desktop.entries || []
    const win = state.windows.find((item) => item.kind !== 'trash' && item.path === directory)
    return win ? win.entries || [] : []
  }

  /* ----------------------------------------------------------------- */
  /* selection                                                         */
  /* ----------------------------------------------------------------- */

  /** Open any session id in the host conversation page (used by AI column & M9.4 subagent double-click). */
  function openSessionInHost(sessionId) {
    const sid = String(sessionId || '').trim()
    if (!sid) {
      setTip('没有可跳转的会话')
      return
    }
    // Resolve lazily: the service may not exist yet when the plugin applies, and
    // boot order differs between installs.
    let service = uiWorkspaceService
    if (!service && clientCtx) {
      try {
        service = clientCtx.get('uiWorkspace') || null
      } catch (error) {
        service = null
      }
    }
    if (service) uiWorkspaceService = service
    if (!service || typeof service.openSession !== 'function') {
      setTip('当前宿主版本没有提供会话跳转能力')
      return
    }
    try {
      service.openSession(sid)
      setTip('已在宿主对话页打开会话')
    } catch (error) {
      setTip(describeError(error))
    }
  }

  /** Open this window's session in the host conversation page. */
  function openInHost(id) {
    const win = windowById(id)
    const sessionId = win && aiOfWindow(win) ? aiOfWindow(win).sessionId : ''
    if (!sessionId) {
      setTip('这个窗口还没有会话')
      return
    }
    openSessionInHost(sessionId)
  }

  /** Drop the embedded-viewer blob URL, if any. */
  function clearPdfUrl(id) {
    const win = windowById(id)
    if (!win || !win.previewPdfUrl) return {}
    try {
      URL.revokeObjectURL(win.previewPdfUrl)
    } catch (error) {
      /* already revoked */
    }
    return { previewPdfUrl: '' }
  }

  /** Ask the host for a preview of one entry and show it in the panel. */
  const previewActions = createPreviewActions({
    getState: () => state,
    patch,
    patchWindow,
    rpc,
    setTip,
    describeError,
    windowById,
    clearPdfUrl,
  })

  let suppressSyncPreviewWinId = ''

  function togglePreviewSilently(winId) {
    suppressSyncPreviewWinId = winId
    try {
      panelActions.togglePanel(winId, 'preview')
    } finally {
      suppressSyncPreviewWinId = ''
    }
  }

  function ensurePreviewPanelShown(winId) {
    const mw = panelRuntime.stateWindow(winId)
    if (mw && mw.panels && mw.panels.preview && mw.panels.preview.hidden) togglePreviewSilently(winId)
  }

  function applyLoadedPreview(id, targetPath, value, extraPatch) {
    const ok =
      value &&
      (value.kind === 'text' ||
        value.kind === 'image' ||
        value.kind === 'pdf' ||
        value.kind === 'dir' ||
        value.kind === 'archive')
    patchWindow(
      id,
      Object.assign(
        {
          previewPath: targetPath,
          previewLoading: false,
          previewData: ok ? value : null,
          previewError: ok ? '' : (value && value.reason) || '不支持预览',
        },
        extraPatch || {},
      ),
    )
    const current = windowById(id)
    const isPdf = value && (value.pages || value.kind === 'pdf')
    const wantsViewer = Boolean(state.settings && state.settings.preview.rawPdf)
    if (ok && isPdf && current && !current.previewPdfUrl) {
      if (wantsViewer) previewActions.togglePdfViewer(id, { silent: true }).catch(() => {})
    }
  }

  function buildMultiPreviewData(entries, selectedPaths) {
    const list = Array.isArray(entries) ? entries : []
    const paths = Array.isArray(selectedPaths) ? selectedPaths : []
    let fileCount = 0
    let dirCount = 0
    let totalBytes = 0
    for (const p of paths) {
      const match = list.find((item) => item && samePath(item.path, p))
      if (match && match.dir) dirCount += 1
      else {
        fileCount += 1
        totalBytes += Number(match && match.size) || 0
      }
    }
    return { kind: 'multi', count: paths.length, fileCount, dirCount, totalBytes }
  }

  async function loadPreview(id, entry, options) {
    const win = windowById(id)
    if (!win || !win.previewOn) return
    const recordHistory = !(options && options.recordHistory === false)
    const keepDiffData = Boolean(options && options.keepDiffData === true)
    const hasExistingPreview = Boolean(win.previewPath || win.previewData || win.previewDiffData)
    if (!entry) {
      if (hasExistingPreview && !(options && options.forceClear === true)) return
      if (!keepDiffData && win.previewDiffData) patchWindow(id, { previewDiffData: null })
      patchWindow(id, Object.assign({ previewPath: '', previewData: null, previewError: '' }, clearPdfUrl(id)))
      return
    }
    if (!keepDiffData && win.previewDiffData) {
      patchWindow(id, { previewDiffData: null })
    }
    const targetLineStart =
      options && Number.isFinite(Number(options.targetLineStart)) && Number(options.targetLineStart) > 0
        ? Math.round(Number(options.targetLineStart))
        : 0
    const targetLineEnd =
      options && Number.isFinite(Number(options.targetLineEnd)) && Number(options.targetLineEnd) > 0
        ? Math.round(Number(options.targetLineEnd))
        : targetLineStart
    // Same file, already shown or in flight: nothing to fetch — unless jumping to a
    // line outside the currently loaded truncated/windowed slice of a >256KB file.
    const sameFileLoaded = samePath(win.previewPath, entry.path) && (win.previewData || win.previewLoading)
    let needsLineWindowRefetch = false
    if (
      sameFileLoaded &&
      targetLineStart > 0 &&
      win.previewData &&
      win.previewData.kind === 'text' &&
      win.previewData.truncated
    ) {
      const curOffset = Math.max(1, Math.round(Number(win.previewData.lineOffset) || 1))
      const curLines = String(win.previewData.text || '').split('\n').length
      if (targetLineStart < curOffset || targetLineStart >= curOffset + curLines) {
        needsLineWindowRefetch = true
      }
    }
    if (sameFileLoaded && !needsLineWindowRefetch) return
    const seq = (previewLoadSeq.get(id) || 0) + 1
    previewLoadSeq.set(id, seq)
    const prevPath = win.previewPath || ''
    const prevData = win.previewData || null
    const prevError = win.previewError || ''
    // Keep the previous content visible until the next one lands (no flash), and
    // defer recording previewHistory until the Host confirms the path exists.
    patchWindow(id, { previewLoading: true })
    try {
      const previewReq = { path: entry.path }
      if (targetLineStart > 0) {
        previewReq.targetLineStart = targetLineStart
        previewReq.targetLineEnd = targetLineEnd || targetLineStart
      }
      const value = await rpc('preview', previewReq)
      if (previewLoadSeq.get(id) !== seq) return
      const current = windowById(id)
      if (!current || !current.previewOn) return
      if (isMissingPathError(value)) {
        const cleaned = pruneHistory(current.previewHistory, current.previewHistoryIndex, [entry.path])
        const nextPatch = { previewLoading: false }
        if (cleaned.changed) {
          nextPatch.previewHistory = cleaned.history
          nextPatch.previewHistoryIndex = cleaned.index
        }
        if (samePath(current.previewPath, entry.path)) {
          Object.assign(nextPatch, { previewPath: '', previewData: null, previewError: '' }, clearPdfUrl(id))
        }
        patchWindow(id, nextPatch)
        setTip('文件或目录不存在')
        return
      }
      const extraPatch = Object.assign({}, clearPdfUrl(id))
      if (recordHistory) {
        const prevHist = Array.isArray(current.previewHistory) ? current.previewHistory : []
        const prevIdx = typeof current.previewHistoryIndex === 'number' ? current.previewHistoryIndex : -1
        const currentEntry = prevIdx >= 0 && prevIdx < prevHist.length ? prevHist[prevIdx] : ''
        if (!currentEntry || !samePath(currentEntry, entry.path)) {
          const next = pushHistory(prevHist, prevIdx, entry.path)
          extraPatch.previewHistory = next.history
          extraPatch.previewHistoryIndex = next.index
        }
      }
      applyLoadedPreview(id, entry.path, value, extraPatch)
    } catch (error) {
      if (previewLoadSeq.get(id) !== seq) return
      const current = windowById(id)
      if (!current || !current.previewOn) return
      if (isMissingPathError(error)) {
        const cleaned = pruneHistory(current.previewHistory, current.previewHistoryIndex, [entry.path])
        const nextPatch = { previewLoading: false }
        if (cleaned.changed) {
          nextPatch.previewHistory = cleaned.history
          nextPatch.previewHistoryIndex = cleaned.index
        }
        if (samePath(current.previewPath, entry.path)) {
          Object.assign(nextPatch, { previewPath: '', previewData: null, previewError: '' }, clearPdfUrl(id))
        }
        patchWindow(id, nextPatch)
        setTip('文件或目录不存在')
        return
      }
      patchWindow(
        id,
        Object.assign(
          {
            previewPath: prevPath || entry.path,
            previewLoading: false,
            previewData: prevPath && !samePath(prevPath, entry.path) ? prevData : null,
            previewError: prevPath && !samePath(prevPath, entry.path) ? prevError : describeError(error),
          },
          !prevPath || samePath(prevPath, entry.path) ? clearPdfUrl(id) : {},
        ),
      )
    }
  }

  // Drag services: one shield, one splitter handler, one window move/resize handler.
  // Every drag path pairs shield.show() with shield.hide() on release/cancel/blur.
  const dragShield = createDragShield()
  const startSplit = createSplitService({
    windowById,
    patchWindow,
    shield: dragShield,
    runtime: panelRuntime,
    panelActions,
  })
  const windowDrag = createWindowDrag({
    patchWindow,
    bringToFront,
    shield: dragShield,
    runtime: panelRuntime,
    panelActions,
    windowById: (id) => rawWindow(id),
    onSnapPreview: (zone, bounds) => {
      const next = zone && bounds ? { zone, bounds } : null
      const cur = state.snapPreview || null
      if (!cur && !next) return
      if (
        cur &&
        next &&
        cur.zone === next.zone &&
        cur.bounds &&
        next.bounds &&
        cur.bounds.w === next.bounds.w &&
        cur.bounds.h === next.bounds.h
      ) {
        return
      }
      patch({ snapPreview: next })
    },
    onSnapCommit: (id, zone, bounds, opts) => snapWindowToTile(id, zone, bounds, opts),
    onTabMergePreview: (targetWinId) => {
      const next = targetWinId || null
      if ((state.tabMergeTargetWinId || null) !== next) patch({ tabMergeTargetWinId: next })
    },
    onTabMergeCommit: (sourceWinId, targetWinId) => {
      if (tabActionsRef && typeof tabActionsRef.mergeWindowTabs === 'function') {
        return tabActionsRef.mergeWindowTabs(sourceWinId, targetWinId)
      }
      if (tabActionsRef && typeof tabActionsRef.moveTabBetweenWindows === 'function') {
        return tabActionsRef.moveTabBetweenWindows(sourceWinId, '', targetWinId)
      }
      return false
    },
    onLiveResizeFilesWidth: (winId, prevFilesW, nextFilesW) => {
      const transition = evaluateNarrowRailTransition(prevFilesW, nextFilesW)
      if (!transition.shouldAutoCollapse) return
      const win = rawWindow(winId)
      if (!win || win.kind === 'trash') return
      if (win.sidebarExpanded) patchWindow(winId, { sidebarExpanded: false })
      if (toasterClient && typeof toasterClient.updatePlacement === 'function') {
        const tState = state.toaster || {}
        const railPrefs = (tState.placements && tState.placements.railPrefs) || {}
        if (!railPrefs.collapsed) {
          toasterClient.updatePlacement({ op: 'railPrefs', collapsed: true }, win)
        }
      }
    },
  })

  /** Sync a newly opened preview panel with the window's current selection. */
  function syncPreviewOnShow(id) {
    if (suppressSyncPreviewWinId === id) return
    const win = rawWindow(id)
    if (!win || win.kind === 'trash' || !win.entries) return
    const selected = surfaceSelection(state, id)
    if (selected.length === 1) {
      const entry = win.entries.find((item) => item && samePath(item.path, selected[0]))
      if (entry) loadPreview(id, entry, { allowDirSummary: true }).catch(() => {})
      return
    }
    if (selected.length > 1) {
      const hasInWindow = win.entries.some((item) => item && selected.some((p) => samePath(item.path, p)))
      if (hasInWindow) {
        patchWindow(
          id,
          Object.assign(
            {
              previewPath: '',
              previewData: buildMultiPreviewData(win.entries, selected),
              previewLoading: false,
              previewError: '',
            },
            clearPdfUrl(id),
          ),
        )
      }
    }
  }

  /** Resolve a window ID from a unit ID or a `'sidechat:<sid>'` float synthetic ID. */
  function resolvePreviewHostWinId(id) {
    const rawId = String(id || '')
    if (rawId.startsWith('sidechat:')) {
      const sid = rawId.slice(9)
      const fl = (state.sidechatFloats || []).find((f) => f && f.sessionId === sid)
      const parentId = fl && fl.parentWinId ? String(fl.parentWinId) : ''
      if (parentId && rawWindow(parentId)) return parentId
      return ''
    }
    const found = panelRuntime.unitOf(id)
    return found ? found.windowId : id
  }

  /**
   * Open the window's right-hand preview panel (if hidden) and preview a
   * specific file path inside it (used by AI delivered file cards & file links
   * as well as in-preview Markdown file links). Never mutates the file panel.
   */
  async function previewFileInWindow(id, rawPath, options) {
    const trimmed = String(rawPath || '').trim()
    const filePath = trimmed.length > 3 ? trimmed.replace(/[/\\]+$/, '') : trimmed
    if (!filePath) return
    const winId = resolvePreviewHostWinId(id)
    const win = winId ? rawWindow(winId) : null
    if (!win || win.kind === 'trash') {
      if (String(id || '').startsWith('sidechat:')) openFileDirectly(filePath)
      return
    }
    if (win.minimized) restoreMinimizedWindow(winId)
    if (!(state.info && state.info.preview)) {
      openFileDirectly(filePath)
      return
    }
    ensurePreviewPanelShown(winId)
    const entry = {
      path: filePath,
      name: baseName(filePath),
      dir: false,
      size: 0,
      mtime: 0,
    }
    await loadPreview(winId, entry, options)
  }

  const inFlightTurnDiffFiles = new Set()

  function patchTurnDiffFileState(winId, expectedScope, fileRelPath, entryPatch) {
    const liveWin = rawWindow(winId)
    const curDiff = liveWin && liveWin.previewDiffData
    if (!curDiff || (expectedScope && curDiff.diffScope !== expectedScope)) return false
    const prevPatches = curDiff.filePatches && typeof curDiff.filePatches === 'object' ? curDiff.filePatches : {}
    const prevEntry =
      prevPatches[fileRelPath] && typeof prevPatches[fileRelPath] === 'object' ? prevPatches[fileRelPath] : {}
    patchWindow(winId, {
      previewDiffData: Object.assign({}, curDiff, {
        filePatches: Object.assign({}, prevPatches, {
          [fileRelPath]: Object.assign({}, prevEntry, entryPatch),
        }),
      }),
    })
    return true
  }

  async function loadTurnDiffFile(winId, fileRelPath, options = {}) {
    const cleanFile = String(fileRelPath || '').trim()
    if (!cleanFile) return null
    const liveWin = rawWindow(winId)
    const curDiff = liveWin && liveWin.previewDiffData
    if (!curDiff) return null
    const scope = String(options.expectedScope || curDiff.diffScope || '')
    if (scope && curDiff.diffScope && curDiff.diffScope !== scope) return null

    const existing = curDiff.filePatches && curDiff.filePatches[cleanFile]
    if (existing && (existing.status === 'loading' || (existing.status === 'loaded' && options.force !== true))) {
      return existing
    }
    const flightKey = `${scope}::${cleanFile}`
    if (inFlightTurnDiffFiles.has(flightKey)) return existing || null
    inFlightTurnDiffFiles.add(flightKey)

    patchTurnDiffFileState(winId, scope, cleanFile, { status: 'loading', error: '' })
    try {
      const res = await rpc('aiTurnDiff', {
        cwd: curDiff.gitRoot || curDiff.rootPath || '',
        commit: curDiff.commit || '',
        fromCommit: curDiff.fromCommit || '',
        toCommit: curDiff.toCommit || '',
        filePath: cleanFile,
        pathScope: curDiff.pathScope || 'repo',
        mode: 'patch',
      })
      if (!res || !res.ok) {
        const errMsg = (res && res.error) || '读取单文件 Diff 失败'
        patchTurnDiffFileState(winId, scope, cleanFile, { status: 'error', error: errMsg })
        return res || null
      }
      const entry = {
        status: 'loaded',
        unifiedDiff: res.unifiedDiff || '',
        truncated: Boolean(res.truncated),
        binary: Boolean(res.binary),
        isPureAddOrDelete: Boolean(res.isPureAddOrDelete),
        error: '',
      }
      patchTurnDiffFileState(winId, scope, cleanFile, entry)
      return entry
    } catch (error) {
      const errMsg = String((error && error.message) || error || '读取单文件 Diff 失败')
      patchTurnDiffFileState(winId, scope, cleanFile, { status: 'error', error: errMsg })
      return null
    } finally {
      inFlightTurnDiffFiles.delete(flightKey)
    }
  }

  async function loadTurnDiffFiles(winId, filePaths = [], options = {}) {
    const queue = Array.from(
      new Set((Array.isArray(filePaths) ? filePaths : []).map((p) => String(p || '').trim()).filter(Boolean)),
    )
    if (queue.length === 0) return []
    const concurrency = Math.max(1, Math.min(4, Math.floor(Number(options.concurrency) || 3)))
    const results = []
    let cursor = 0
    const worker = async () => {
      while (cursor < queue.length) {
        const idx = cursor
        cursor += 1
        const liveWin = rawWindow(winId)
        if (
          options.expectedScope &&
          (!liveWin || !liveWin.previewDiffData || liveWin.previewDiffData.diffScope !== options.expectedScope)
        ) {
          break
        }
        results[idx] = await loadTurnDiffFile(winId, queue[idx], options)
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, () => worker()))
    return results
  }

  /**
   * Open a Git Commit Manifest Diff from an AI turn's commit chip, matching
   * Prism Gazette's manifest + lazy per-file patch experience without requiring
   * Prism to be enabled.
   */
  async function openTurnCommitDiff(id, payload) {
    if (!payload || (!payload.commit && !(payload.fromCommit && payload.toCommit))) return
    const winId = resolvePreviewHostWinId(id)
    const win = winId ? rawWindow(winId) : null
    if (!win || win.kind === 'trash') {
      if (String(id || '').startsWith('sidechat:')) setTip('原窗口已关闭，无法在预览区打开提交 Diff')
      return
    }
    if (win.minimized) restoreMinimizedWindow(winId)
    const fromCommit = String(payload.fromCommit || '').trim()
    const toCommit = String(payload.toCommit || '').trim()
    const hasRange = Boolean(fromCommit && toCommit && fromCommit.toLowerCase() !== toCommit.toLowerCase())
    const commit = String(payload.commit || toCommit || '').trim()
    const shortSha = String(
      payload.shortSha || (hasRange ? `${fromCommit.slice(0, 7)}..${toCommit.slice(0, 7)}` : commit.slice(0, 7)),
    ).trim()
    const cwd = String(payload.cwd || win.path || '').trim()
    if (!(state.info && state.info.preview)) {
      setTip('预览组件未启用，无法打开提交 Diff')
      return
    }
    ensurePreviewPanelShown(winId)
    const scopeRef = hasRange ? `${fromCommit}..${toCommit}` : commit
    const diffScope = `turn-commit|${payload.sessionId || ''}|${scopeRef}|${Date.now()}`
    const displayPath = payload.subject ? `${shortSha} · ${payload.subject}` : shortSha
    patchWindow(winId, {
      previewOn: true,
      previewPath: '',
      previewDiffData: {
        diffSource: 'ai-turn',
        diffScope,
        mode: 'diff',
        path: displayPath,
        relPath: '',
        rootPath: cwd,
        gitRoot: cwd,
        pathScope: 'repo',
        commit,
        fromCommit: hasRange ? fromCommit : '',
        toCommit: hasRange ? toCommit : '',
        manifestMode: true,
        manifestFiles: [],
        totalFileCount: 0,
        filePatches: {},
        diffs: [],
        unifiedDiff: '',
        loading: true,
        error: '',
      },
    })
    try {
      const res = await rpc('aiTurnDiff', {
        sessionId: payload.sessionId || '',
        seq: Number(payload.seq) || 0,
        turn: Number(payload.turn) || 0,
        cwd,
        commit: hasRange ? '' : commit,
        fromCommit: hasRange ? fromCommit : '',
        toCommit: hasRange ? toCommit : '',
        mode: 'manifest',
      })
      const current = rawWindow(winId)
      if (!current || !current.previewDiffData || current.previewDiffData.diffScope !== diffScope) {
        return
      }
      if (!res || !res.ok || !Array.isArray(res.files)) {
        patchWindow(winId, {
          previewOn: true,
          previewDiffData: Object.assign({}, current.previewDiffData, {
            manifestMode: false,
            loading: false,
            error: (res && res.error) || '读取提交差异失败',
          }),
        })
        return
      }
      const manifestFiles = res.files
      patchWindow(winId, {
        previewOn: true,
        previewDiffData: Object.assign({}, current.previewDiffData, {
          gitRoot: res.gitRoot || cwd,
          pathScope: res.pathScope || 'repo',
          commit: res.commit || commit,
          fromCommit: res.fromCommit || (hasRange ? fromCommit : ''),
          toCommit: res.toCommit || (hasRange ? toCommit : ''),
          manifestFiles,
          totalFileCount: Number(res.totalFileCount) || manifestFiles.length,
          truncated: Boolean(res.truncated),
          loading: false,
          error: '',
        }),
      })
      const autoLoadPaths = manifestFiles
        .filter((f) => f && f.file && !f.generated && !f.binary)
        .slice(0, 3)
        .map((f) => f.file)
      if (autoLoadPaths.length > 0) {
        loadTurnDiffFiles(winId, autoLoadPaths, { expectedScope: diffScope, concurrency: 3 }).catch(() => {})
      }
    } catch (error) {
      const current = rawWindow(winId)
      if (!current || !current.previewDiffData || current.previewDiffData.diffScope !== diffScope) {
        return
      }
      patchWindow(winId, {
        previewOn: true,
        previewDiffData: Object.assign({}, current.previewDiffData, {
          manifestMode: false,
          loading: false,
          error: String((error && error.message) || error || '读取提交差异失败'),
        }),
      })
    }
  }

  /**
   * Open a changed file from an AI turn in the right-hand PreviewPanel,
   * defaulting to Diff mode via `aiTurnDiff` and smoothly falling back to full
   * file preview with a lightweight notice banner when diff is unavailable.
   */
  async function openTurnFileDiff(id, payload) {
    if (!payload || !payload.filePath) return
    const winId = resolvePreviewHostWinId(id)
    const win = winId ? rawWindow(winId) : null
    if (!win || win.kind === 'trash') {
      if (String(id || '').startsWith('sidechat:')) openFileDirectly(String(payload.filePath || '').trim())
      return
    }
    if (win.minimized) restoreMinimizedWindow(winId)
    const fullPath = String(payload.filePath || '').trim()
    const rawPath = String(payload.rawPath || fullPath).trim()
    const cwd = String(payload.cwd || win.path || '').trim()
    const commit = String(payload.commit || '').trim()
    if (!(state.info && state.info.preview)) {
      openFileDirectly(fullPath)
      return
    }
    ensurePreviewPanelShown(winId)
    const diffScope = `turn-diff|${payload.sessionId || ''}|${payload.startSeq || 0}-${payload.endSeq || payload.seq || 0}|${rawPath}|${Date.now()}`
    const displayName = baseName(fullPath) || rawPath
    const reqStartSeq = Number(payload.startSeq) || 0
    const reqEndSeq = Number(payload.endSeq) || 0
    const reqTurns = Array.isArray(payload.turns) ? payload.turns : undefined
    const chapterTitle = typeof payload.chapterTitle === 'string' ? payload.chapterTitle.trim() : ''
    patchWindow(winId, {
      previewOn: true,
      previewPath: fullPath,
      previewDiffData: {
        diffSource: 'ai-turn',
        diffScope,
        mode: 'diff',
        path: displayName,
        relPath: rawPath,
        fullPath,
        rootPath: cwd,
        gitRoot: cwd,
        pathScope: '',
        commit,
        chapterTitle,
        scope: reqStartSeq > 0 && reqEndSeq >= reqStartSeq ? 'chapter-cumulative' : 'turn',
        touchedTurns: Array.isArray(reqTurns) ? reqTurns : [],
        unifiedDiff: '',
        diffs: [],
        loading: true,
        error: '',
      },
    })
    try {
      const rpcReq = {
        sessionId: payload.sessionId || '',
        seq: Number(payload.seq) || 0,
        turn: Number(payload.turn) || 0,
        filePath: rawPath,
        cwd,
        commit,
      }
      if (reqStartSeq > 0 && reqEndSeq >= reqStartSeq) {
        rpcReq.startSeq = reqStartSeq
        rpcReq.endSeq = reqEndSeq
      }
      if (Array.isArray(reqTurns) && reqTurns.length > 0) {
        rpcReq.turns = reqTurns
      }
      const res = await rpc('aiTurnDiff', rpcReq)
      const current = rawWindow(winId)
      if (!current || !current.previewDiffData || current.previewDiffData.diffScope !== diffScope) {
        return
      }
      const hasUnified = Boolean(res && res.available && typeof res.unifiedDiff === 'string' && res.unifiedDiff.trim())
      const hasSynthetic = Boolean(res && res.available && Array.isArray(res.diffs) && res.diffs.length > 0)
      const resolvedGitRoot = (res && res.gitRoot) || (res && res.rootPath) || cwd
      const resolvedRelPath = (res && res.relPath) || rawPath
      let resolvedFullPath = fullPath
      if (
        res &&
        res.pathScope === 'repo' &&
        resolvedGitRoot &&
        resolvedRelPath &&
        !/^(?:[a-z]:[\\/]|[\\/])/i.test(resolvedRelPath)
      ) {
        const sep = resolvedGitRoot.includes('\\') && !resolvedGitRoot.includes('/') ? '\\' : '/'
        resolvedFullPath = resolvedGitRoot.replace(/[\\/]+$/, '') + sep + resolvedRelPath.split(/[\\/]+/).join(sep)
      }
      if (hasUnified || hasSynthetic) {
        patchWindow(winId, {
          previewOn: true,
          previewPath: resolvedFullPath,
          previewDiffData: Object.assign({}, current.previewDiffData, {
            mode: 'diff',
            path: res.path || displayName,
            relPath: resolvedRelPath,
            fullPath: resolvedFullPath,
            rootPath: res.rootPath || cwd,
            gitRoot: resolvedGitRoot,
            pathScope: res.pathScope || '',
            commit: res.commit || commit,
            scope: (res && res.scope) || (reqStartSeq > 0 && reqEndSeq >= reqStartSeq ? 'chapter-cumulative' : 'turn'),
            touchedTurns: Array.isArray(res && res.touchedTurns)
              ? res.touchedTurns
              : Array.isArray(reqTurns)
                ? reqTurns
                : [],
            unifiedDiff: hasUnified ? res.unifiedDiff : '',
            diffs: hasSynthetic ? res.diffs : [],
            isPureAddOrDelete: Boolean(res.isPureAddOrDelete),
            truncated: Boolean(res.truncated),
            binary: Boolean(res.binary),
            loading: false,
            error: '',
          }),
        })
        return
      }
      // Honest fallback to full-file preview with lightweight notice.
      const fallbackNote = (res && res.reason) || '无法提取该轮文本差异，已切换为完整文件预览'
      patchWindow(winId, {
        previewOn: true,
        previewPath: resolvedFullPath,
        previewDiffData: Object.assign({}, current.previewDiffData, {
          mode: 'file',
          path: (res && res.path) || displayName,
          relPath: resolvedRelPath,
          fullPath: resolvedFullPath,
          rootPath: (res && res.rootPath) || cwd,
          gitRoot: resolvedGitRoot,
          pathScope: (res && res.pathScope) || '',
          commit: (res && res.commit) || commit,
          unifiedDiff: '',
          diffs: [],
          fallbackNote,
          loading: false,
          error: '',
        }),
      })
      await previewFileInWindow(winId, resolvedFullPath, { keepDiffData: true })
    } catch (error) {
      const current = rawWindow(winId)
      if (!current || !current.previewDiffData || current.previewDiffData.diffScope !== diffScope) {
        return
      }
      const fallbackNote = String((error && error.message) || error || '差异加载失败，已切换完整文件预览')
      patchWindow(winId, {
        previewOn: true,
        previewPath: fullPath,
        previewDiffData: Object.assign({}, current.previewDiffData, {
          mode: 'file',
          fallbackNote,
          loading: false,
          error: '',
        }),
      })
      await previewFileInWindow(winId, fullPath, { keepDiffData: true })
    }
  }

  /** Step backward (-1) or forward (+1) in a window's preview history, skipping deleted entries. */
  async function stepPreviewHistory(id, delta) {
    const found = panelRuntime.unitOf(id)
    const winId = found ? found.windowId : id
    const win = rawWindow(winId)
    if (!win || win.kind === 'trash') return
    const seq = (previewLoadSeq.get(winId) || 0) + 1
    previewLoadSeq.set(winId, seq)
    const result = await stepHistoryWithSkip({
      history: win.previewHistory,
      index: win.previewHistoryIndex,
      delta,
      probe: async (candidate) => {
        try {
          const value = await rpc('preview', { path: candidate })
          if (previewLoadSeq.get(winId) !== seq) return { cancelled: true }
          if (isMissingPathError(value)) return { ok: false, missing: true }
          return { ok: true, value }
        } catch (error) {
          if (previewLoadSeq.get(winId) !== seq) return { cancelled: true }
          if (isMissingPathError(error)) return { ok: false, missing: true }
          return { ok: false, missing: false, error }
        }
      },
    })
    if (result.status === 'cancelled') return
    const current = rawWindow(winId)
    if (!current || current.kind === 'trash') return
    if (result.status === 'loaded') {
      applyLoadedPreview(
        winId,
        result.target,
        result.value,
        Object.assign({ previewHistory: result.history, previewHistoryIndex: result.index }, clearPdfUrl(winId)),
      )
      return
    }
    if (result.status === 'none') {
      if (result.pruned) {
        patchWindow(winId, { previewHistory: result.history, previewHistoryIndex: result.index })
      }
      return
    }
    patchWindow(
      winId,
      Object.assign(
        {
          previewPath: result.target,
          previewHistory: result.history,
          previewHistoryIndex: result.index,
          previewLoading: false,
          previewData: null,
          previewError: describeError(result.error),
        },
        clearPdfUrl(winId),
      ),
    )
  }

  /**
   * Locate the currently previewed file inside the window's file panel:
   * unhide the file panel if collapsed, navigate to its parent folder (recorded
   * in history), single-select it, and smoothly scroll it into view.
   */
  async function locatePreviewFileInWindow(id, explicitPath) {
    const found = panelRuntime.unitOf(id)
    const winId = found ? found.windowId : id
    const win = rawWindow(winId)
    if (!win || win.kind === 'trash') return false
    const targetPath = String(explicitPath || win.previewPath || '').trim()
    const targetDir = dirName(targetPath)
    if (!targetPath || !targetDir) return false

    bringToFront(winId)
    const mw = panelRuntime.stateWindow(winId)
    if (mw && mw.panels.files && mw.panels.files.hidden) {
      panelActions.togglePanel(winId, 'files')
    }
    if (win.prismOpen === true) {
      patchWindow(winId, { prismOpen: false })
    }

    const curWin = rawWindow(winId)
    if (!curWin) return false
    let loadedTargetDir = false
    if (!samePath(curWin.path, targetDir)) {
      const currentHist = Array.isArray(curWin.history) && curWin.history.length > 0 ? curWin.history : [curWin.path]
      const currentIdx = typeof curWin.historyIndex === 'number' ? curWin.historyIndex : currentHist.length - 1
      const moved = pushHistory(currentHist, currentIdx, targetDir)
      patchWindow(winId, { history: moved.history, historyIndex: moved.index })
      await loadWindow(winId, targetDir, { preservePreview: true, skipScrollRestore: true, suppressAutoPrism: true })
      loadedTargetDir = true
    }

    let afterWin = rawWindow(winId)
    if (!afterWin) return false
    let matchedEntry = Array.isArray(afterWin.entries)
      ? afterWin.entries.find((item) => item && samePath(item.path, targetPath))
      : null
    if (!matchedEntry && !loadedTargetDir) {
      await loadWindow(winId, targetDir, { preservePreview: true, skipScrollRestore: true, suppressAutoPrism: true })
      afterWin = rawWindow(winId)
      if (!afterWin) return false
      matchedEntry = Array.isArray(afterWin.entries)
        ? afterWin.entries.find((item) => item && samePath(item.path, targetPath))
        : null
    }
    if (!matchedEntry) {
      setTip('文件或目录不存在')
      return false
    }

    selection.setSelection([matchedEntry.path], matchedEntry.path, winId, { focusId: winId })
    if (afterWin.path) clearScrollMemoryForWindow(winId)

    const scrollNow = () => {
      scrollFileItemIntoView(bodyNodes.get(winId), matchedEntry.path, samePath)
    }
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        requestAnimationFrame(scrollNow)
      })
    } else {
      scrollNow()
    }
    return true
  }

  /**
   * Toggle the preview panel through the canonical panel state. Opening it
   * restores its remembered width, grows the window when the current layout
   * cannot fit it (§6.3), and loads the currently selected file via
   * `onPanelShown`; closing it restores the pre-growth geometry.
   */
  function togglePreview(id) {
    const win = rawWindow(id)
    if (!win || win.kind === 'trash') return
    return panelActions.togglePanel(id, 'preview')
  }

  /**
   * Show the AI panel. The panel action grows the window when the current
   * layout cannot fit it; an already visible panel is left untouched.
   */
  function showAiPanel(id) {
    const mw = panelRuntime.stateWindow(id)
    if (!mw || !mw.panels.ai || !mw.panels.ai.hidden) return
    panelActions.togglePanel(id, 'ai')
  }

  const selection = createSelectionService({
    patch,
    getState: () => state,
    patchWindow,
    focusedWindow,
    focusedEntries,
    windowById,
    loadPreview,
  })

  const fileOpRunner = createFileOpRunner({
    getState: () => state,
    patch,
    rpc,
    notificationCenter,
  })

  function notifyToasterFilesMutated() {
    if (toasterClient && typeof toasterClient.refresh === 'function') {
      toasterClient.refresh({ force: true }).catch(() => {})
    }
  }

  function refreshTrashPresence() {
    rpc('trashList')
      .then((res) => {
        const fileHas = Array.isArray(res && res.entries) && res.entries.length > 0
        const sessHas = Array.isArray(state.trashedSessions) && state.trashedSessions.length > 0
        patch({ trashHasItems: fileHas || sessHas })
      })
      .catch(() => {})
  }

  function fileScrollKey(win, modeOverride) {
    if (!win || !win.id) return ''
    const mode = modeOverride || (win.viewMode === 'list' ? 'list' : win.viewMode === 'column' ? 'column' : 'grid')
    return String(win.id) + '|' + String(win.activeTabId || '') + '|' + mode + '|' + String(win.path || '')
  }

  function clearScrollMemoryForWindow(winId) {
    if (!winId) return
    const prefix = String(winId) + '|'
    for (const k of Array.from(scrollMemory.keys())) {
      if (k.startsWith(prefix)) scrollMemory.delete(k)
    }
  }

  function handlePathsRemoved(removedPaths) {
    const list = (Array.isArray(removedPaths) ? removedPaths : []).filter(Boolean)
    if (list.length === 0) return
    const affected = (p) => list.some((removed) => samePath(p, removed) || isPathUnder(removed, p))
    for (const win of state.windows.slice()) {
      if (!win || win.kind === 'trash') continue
      const nextPatch = {}
      const prunedNav = pruneHistory(win.history, win.historyIndex, list)
      if (prunedNav.changed) {
        nextPatch.history = prunedNav.history
        nextPatch.historyIndex = prunedNav.index
      }
      const prunedPreview = pruneHistory(win.previewHistory, win.previewHistoryIndex, list)
      if (prunedPreview.changed) {
        nextPatch.previewHistory = prunedPreview.history
        nextPatch.previewHistoryIndex = prunedPreview.index
      }
      const previewGone = Boolean(win.previewPath) && affected(win.previewPath)
      if (previewGone) {
        Object.assign(
          nextPatch,
          { previewPath: '', previewData: null, previewDiffData: null, previewError: '', previewLoading: false },
          clearPdfUrl(win.id),
        )
      }
      if (Array.isArray(win.tabs) && win.tabs.length > 0) {
        let tabsChanged = false
        const nextTabs = win.tabs.map((tab) => {
          if (!tab || tab.id === win.activeTabId) return tab
          let dirty = false
          const tp = Object.assign({}, tab)
          const tNav = pruneHistory(tab.history, tab.historyIndex, list)
          if (tNav.changed) {
            tp.history = tNav.history
            tp.historyIndex = tNav.index
            dirty = true
          }
          if (tp.previewPath && affected(tp.previewPath)) {
            tp.previewPath = ''
            dirty = true
          }
          if (Array.isArray(tp.selection) && tp.selection.some((s) => affected(s))) {
            tp.selection = tp.selection.filter((s) => !affected(s))
            if (tp.anchor && affected(tp.anchor)) tp.anchor = tp.selection[0] || null
            dirty = true
          }
          if (Array.isArray(tp.expandedDirs) && tp.expandedDirs.some((d) => affected(d))) {
            tp.expandedDirs = tp.expandedDirs.filter((d) => !affected(d))
            dirty = true
          }
          if (Array.isArray(tp.columnTrail) && tp.columnTrail.some((c) => affected(c))) {
            tp.columnTrail = tp.columnTrail.filter((c) => !affected(c))
            dirty = true
          }
          if (tp.path && affected(tp.path)) {
            const fallback =
              tNav.index >= 0 && tNav.history[tNav.index] ? tNav.history[tNav.index] : dirName(tp.path) || tp.path
            tp.path = fallback
            tp.title = baseName(fallback) || fallback
            tp.entries = null
            dirty = true
          } else if (tp.path && list.some((r) => samePath(dirName(r), tp.path))) {
            tp.entries = null
            dirty = true
          }
          if (dirty) tabsChanged = true
          return dirty ? tp : tab
        })
        if (tabsChanged) nextPatch.tabs = nextTabs
      }
      if (Object.keys(nextPatch).length > 0) patchWindow(win.id, nextPatch)
      if (win.path && affected(win.path)) {
        const fallback =
          prunedNav.index >= 0 && prunedNav.history[prunedNav.index]
            ? prunedNav.history[prunedNav.index]
            : dirName(win.path)
        if (fallback && !samePath(fallback, win.path)) loadWindow(win.id, fallback).catch(() => {})
      } else if (previewGone && prunedPreview.index >= 0 && prunedPreview.history[prunedPreview.index]) {
        const nextPreviewTarget = prunedPreview.history[prunedPreview.index]
        const winNow = windowById(win.id)
        if (winNow && winNow.previewOn) {
          loadPreview(
            win.id,
            { path: nextPreviewTarget, name: baseName(nextPreviewTarget), dir: false, size: 0, mtime: 0 },
            { recordHistory: false },
          ).catch(() => {})
        }
      }
    }
    const prunedDesktop = pruneDesktopPositions(state.desktopLayout, list)
    if (prunedDesktop.changed) updateDesktopLayout(prunedDesktop.layout)
  }

  let workspaceRelocateClient = null
  let pendingExternalDesktopDrop = null

  function preflightPathsMove(paths) {
    if (workspaceRelocateClient && typeof workspaceRelocateClient.preflightMoveOrRename === 'function') {
      return workspaceRelocateClient.preflightMoveOrRename(paths)
    }
    return Promise.resolve({ allowed: true })
  }

  function handlePathsMoved(moves) {
    const pairs = (Array.isArray(moves) ? moves : [])
      .filter((m) => m && m.from && m.to)
      .slice()
      .sort((a, b) => String(b.from).length - String(a.from).length)
    if (pairs.length === 0) return
    const remapOne = (p) => {
      const cur = String(p || '')
      if (!cur) return cur
      for (const pair of pairs) {
        if (samePath(cur, pair.from)) return pair.to
        if (isPathUnder(pair.from, cur)) {
          const cleanFrom = String(pair.from).replace(/[\\/]+$/, '')
          const cleanTo = String(pair.to).replace(/[\\/]+$/, '')
          const tail = cur.slice(cleanFrom.length).replace(/^[\\/]+/, '')
          if (!tail) return cleanTo
          const sep = cleanTo.indexOf('\\') >= 0 ? '\\' : '/'
          return cleanTo + sep + tail
        }
      }
      return cur
    }
    for (const win of state.windows.slice()) {
      if (!win || win.kind === 'trash') continue
      const nextPatch = {}
      const mappedNav = remapHistory(win.history, win.historyIndex, pairs)
      if (mappedNav.changed) {
        nextPatch.history = mappedNav.history
        nextPatch.historyIndex = mappedNav.index
      }
      const mappedPreview = remapHistory(win.previewHistory, win.previewHistoryIndex, pairs)
      if (mappedPreview.changed) {
        nextPatch.previewHistory = mappedPreview.history
        nextPatch.previewHistoryIndex = mappedPreview.index
      }
      const remappedPreviewPath = win.previewPath ? remapOne(win.previewPath) : ''
      if (win.previewPath && remappedPreviewPath !== win.previewPath) {
        nextPatch.previewPath = remappedPreviewPath
      }
      if (Array.isArray(win.tabs) && win.tabs.length > 0) {
        let tabsChanged = false
        const nextTabs = win.tabs.map((tab) => {
          if (!tab || tab.id === win.activeTabId) return tab
          let dirty = false
          const tp = Object.assign({}, tab)
          const tNav = remapHistory(tab.history, tab.historyIndex, pairs)
          if (tNav.changed) {
            tp.history = tNav.history
            tp.historyIndex = tNav.index
            dirty = true
          }
          if (tp.previewPath) {
            const mp = remapOne(tp.previewPath)
            if (mp !== tp.previewPath) {
              tp.previewPath = mp
              dirty = true
            }
          }
          if (Array.isArray(tp.selection) && tp.selection.length > 0) {
            const nextSel = tp.selection.map(remapOne)
            if (nextSel.some((s, i) => s !== tp.selection[i])) {
              tp.selection = nextSel
              if (tp.anchor) tp.anchor = remapOne(tp.anchor)
              dirty = true
            }
          }
          if (Array.isArray(tp.expandedDirs) && tp.expandedDirs.length > 0) {
            const nextExp = tp.expandedDirs.map(remapOne)
            if (nextExp.some((d, i) => d !== tp.expandedDirs[i])) {
              tp.expandedDirs = nextExp
              dirty = true
            }
          }
          if (Array.isArray(tp.columnTrail) && tp.columnTrail.length > 0) {
            const nextTrail = tp.columnTrail.map(remapOne)
            if (nextTrail.some((c, i) => c !== tp.columnTrail[i])) {
              tp.columnTrail = nextTrail
              dirty = true
            }
          }
          if (tp.path) {
            const nextP = remapOne(tp.path)
            if (nextP !== tp.path) {
              tp.path = nextP
              tp.title = baseName(nextP) || nextP
              tp.entries = null
              dirty = true
            } else if (
              pairs.some((pair) => samePath(dirName(pair.from), tp.path) || samePath(dirName(pair.to), tp.path))
            ) {
              tp.entries = null
              dirty = true
            }
          }
          if (dirty) tabsChanged = true
          return dirty ? tp : tab
        })
        if (tabsChanged) nextPatch.tabs = nextTabs
      }
      if (Object.keys(nextPatch).length > 0) patchWindow(win.id, nextPatch)
      if (win.path) {
        const remappedDir = remapOne(win.path)
        if (remappedDir !== win.path) loadWindow(win.id, remappedDir).catch(() => {})
      }
    }
    if (workspaceRelocateClient && typeof workspaceRelocateClient.handleMovedPaths === 'function') {
      workspaceRelocateClient.handleMovedPaths(pairs).catch(() => {})
    }
    const mappedDesktop = remapDesktopPositions(
      state.desktopLayout,
      pairs,
      state.desktop && state.desktop.path ? state.desktop.path : '',
    )
    if (mappedDesktop.changed) updateDesktopLayout(mappedDesktop.layout)
  }

  const clipboard = createClipboard({
    getState: () => state,
    patch,
    rpc,
    t,
    setTip,
    describeError,
    trace,
    debugLog,
    baseName,
    dirName,
    samePath,
    refreshPath,
    refreshHistoryState,
    onFilesMutated: notifyToasterFilesMutated,
    onPathsMoved: handlePathsMoved,
    beforePathsMove: preflightPathsMove,
    fileOps: fileOpRunner,
    reportFailures,
    entriesIn,
    pasteTarget,
  })

  /* ----------------------------------------------------------------- */
  /* clipboard, paste, rename, trash                                   */
  /* ----------------------------------------------------------------- */

  function bumpManagerRefresh() {
    patch({ wmRefreshTick: (Number(state.wmRefreshTick) || 0) + 1 })
  }

  let tabActionsRef = null

  function putDirEntriesCache(dirPath, entries) {
    if (!dirPath || !Array.isArray(entries)) return
    const prev = state.dirEntriesCache && typeof state.dirEntriesCache === 'object' ? state.dirEntriesCache : {}
    const keys = Object.keys(prev)
    const next = Object.assign({}, prev, { [dirPath]: entries })
    if (keys.length >= 80) {
      const protectedDirs = []
      for (const w of Array.isArray(state.windows) ? state.windows : []) {
        if (!w) continue
        if (w.path) protectedDirs.push(w.path)
        if (Array.isArray(w.expandedDirs)) protectedDirs.push(...w.expandedDirs)
        if (Array.isArray(w.columnTrail)) protectedDirs.push(...w.columnTrail)
        for (const t of Array.isArray(w.tabs) ? w.tabs : []) {
          if (t && t.path) protectedDirs.push(t.path)
          if (t && Array.isArray(t.expandedDirs)) protectedDirs.push(...t.expandedDirs)
        }
      }
      const evictCount = Math.max(0, keys.length - 64)
      let evicted = 0
      for (const oldKey of keys) {
        if (evicted >= evictCount) break
        if (samePath(oldKey, dirPath)) continue
        if (protectedDirs.some((p) => samePath(oldKey, p))) continue
        delete next[oldKey]
        evicted += 1
      }
    }
    patch({ dirEntriesCache: next })
  }

  async function loadSubdirEntries(dirPath, options = {}) {
    const target = String(dirPath || '').trim()
    if (!target) return []
    const cache = state.dirEntriesCache || {}
    if (!options.force && Array.isArray(cache[target])) return cache[target]
    try {
      const value = await rpc('list', { path: target })
      const entries = Array.isArray(value && value.entries) ? value.entries : []
      putDirEntriesCache(value.path || target, entries)
      return entries
    } catch (err) {
      for (const w of Array.isArray(state.windows) ? state.windows : []) {
        if (w && Array.isArray(w.expandedDirs) && w.expandedDirs.some((d) => samePath(d, target))) {
          patchWindow(w.id, { expandedDirs: w.expandedDirs.filter((d) => !samePath(d, target)) })
        }
      }
      setTip(describeError(err))
      return []
    }
  }

  function refreshDiskSpaceForWindow(winId, targetPath) {
    if (!winId || !targetPath) return
    rpc('diskSpace', { path: targetPath })
      .then((info) => {
        if (!info || typeof info !== 'object') return
        if (!rawWindow(winId)) return
        const prev = state.diskSpaceByWin && typeof state.diskSpaceByWin === 'object' ? state.diskSpaceByWin : {}
        patch({ diskSpaceByWin: Object.assign({}, prev, { [winId]: info }) })
      })
      .catch(() => {})
  }

  function refreshPath(directory) {
    if (!directory) return
    if (state.desktop && samePath(state.desktop.path, directory)) refreshDesktop()
    for (const win of state.windows) {
      if (win.kind !== 'trash' && samePath(win.path, directory)) loadWindow(win.id, directory)
      if (win.kind !== 'trash') {
        const expanded = Array.isArray(win.expandedDirs) ? win.expandedDirs : []
        const trail = Array.isArray(win.columnTrail) ? win.columnTrail : []
        if (expanded.some((p) => samePath(p, directory)) || trail.some((p) => samePath(p, directory))) {
          loadSubdirEntries(directory, { force: true }).catch(() => {})
        }
      }
    }
    if (state.managerOpen) bumpManagerRefresh()
  }

  /** Surface per-item failures instead of only counting them. */
  function reportFailures(title, result) {
    const failed = (result && result.failed) || []
    if (failed.length === 0) return false
    const lines = failed.slice(0, 5).map((item) => baseName(item.path) + '：' + item.error)
    if (failed.length > 5) lines.push('… 共 ' + failed.length + ' 项失败')
    patch({
      dialog: {
        kind: 'confirm',
        title,
        text: lines.join('\n'),
        confirmLabel: t('ok'),
      },
    })
    return true
  }

  /** Rubber-band selection inside a window body (blank area only). */
  const drag = createDragService({
    getState: () => state,
    samePath,
    dirName,
    clipboard,
  })
  if (typeof drag.subscribeToasterDrag === 'function') {
    drag.subscribeToasterDrag((payload) => {
      const nextId = payload && payload.toasterId ? String(payload.toasterId) : ''
      if ((state.draggingToasterId || '') !== nextId) {
        patch({ draggingToasterId: nextId })
      }
    })
  }
  const marquee = createMarquee({
    patch,
    setSelection: selection.setSelection,
    refreshPreviewForSelection: selection.refreshPreviewForSelection,
  })

  /** Refresh the folders an undo/redo touched. */
  async function refreshHistoryTargets(result) {
    const paths = Array.isArray(result && result.paths) ? result.paths : []
    const seen = new Set()
    for (const target of paths) {
      const parent = dirName(String(target || ''))
      if (!parent || seen.has(parent)) continue
      seen.add(parent)
      refreshPath(parent)
    }
    if (state.info && state.info.desktop) refreshPath(state.info.desktop)
  }

  async function undoLast() {
    let activeJobId = ''
    try {
      let value = null
      if (fileOpRunner.isSupported()) {
        const job = await fileOpRunner.run({ kind: 'undo' }, { keepOnComplete: true })
        if (!job) throw new Error('撤销任务启动失败')
        activeJobId = String(job.jobId || '')
        if (job.status === 'error') throw new Error(job.error || '撤销失败')
        if (job.status === 'cancelled') {
          const rbFailed = Array.isArray(job.rollback && job.rollback.failed) ? job.rollback.failed : []
          await refreshHistoryTargets(job.result || {})
          fileOpRunner.settle(activeJobId, {
            kind: 'undo',
            status: 'cancelled',
            label: '已取消撤销',
            detailText: '已恢复原状' + (rbFailed.length ? ' · 回滚失败 ' + rbFailed.length : ''),
          })
          if (rbFailed.length > 0) reportFailures('取消回滚失败', { failed: rbFailed })
          refreshHistoryState()
          notifyToasterFilesMutated()
          return
        }
        value = job.result
      } else {
        value = await rpc('undo')
      }
      if (!value || !value.ok) {
        if (activeJobId) {
          fileOpRunner.settle(activeJobId, {
            kind: 'undo',
            status: 'done',
            label: '没有可撤销的操作',
            detailText: '',
          })
        } else {
          setTip('没有可撤销的操作')
        }
        return
      }
      await refreshHistoryTargets(value)
      if (Array.isArray(value.moved) && value.moved.length > 0) handlePathsMoved(value.moved)
      if (activeJobId) {
        fileOpRunner.settle(activeJobId, {
          kind: 'undo',
          status: 'done',
          label: '已撤销：' + (value.label || '操作'),
          detailText: '操作已完成',
        })
      } else {
        setTip('已撤销：' + (value.label || '操作'))
      }
      refreshHistoryState()
      notifyToasterFilesMutated()
      refreshTrashPresence()
    } catch (error) {
      const msg = describeError(error)
      if (activeJobId) {
        fileOpRunner.settle(activeJobId, {
          kind: 'undo',
          status: 'error',
          label: '撤销失败',
          detailText: msg,
        })
      } else {
        setTip(msg)
      }
    }
  }

  async function redoLast() {
    let activeJobId = ''
    try {
      let value = null
      if (fileOpRunner.isSupported()) {
        const job = await fileOpRunner.run({ kind: 'redo' }, { keepOnComplete: true })
        if (!job) throw new Error('重做任务启动失败')
        activeJobId = String(job.jobId || '')
        if (job.status === 'error') throw new Error(job.error || '重做失败')
        if (job.status === 'cancelled') {
          const rbFailed = Array.isArray(job.rollback && job.rollback.failed) ? job.rollback.failed : []
          await refreshHistoryTargets(job.result || {})
          fileOpRunner.settle(activeJobId, {
            kind: 'redo',
            status: 'cancelled',
            label: '已取消重做',
            detailText: '已恢复原状' + (rbFailed.length ? ' · 回滚失败 ' + rbFailed.length : ''),
          })
          if (rbFailed.length > 0) reportFailures('取消回滚失败', { failed: rbFailed })
          refreshHistoryState()
          notifyToasterFilesMutated()
          return
        }
        value = job.result
      } else {
        value = await rpc('redo')
      }
      if (!value || !value.ok) {
        if (activeJobId) {
          fileOpRunner.settle(activeJobId, {
            kind: 'redo',
            status: 'done',
            label: '没有可重做的操作',
            detailText: '',
          })
        } else {
          setTip('没有可重做的操作')
        }
        return
      }
      await refreshHistoryTargets(value)
      if (Array.isArray(value.moved) && value.moved.length > 0) handlePathsMoved(value.moved)
      if (activeJobId) {
        fileOpRunner.settle(activeJobId, {
          kind: 'redo',
          status: 'done',
          label: '已重做：' + (value.label || '操作'),
          detailText: '操作已完成',
        })
      } else {
        setTip('已重做：' + (value.label || '操作'))
      }
      refreshHistoryState()
      notifyToasterFilesMutated()
      refreshTrashPresence()
    } catch (error) {
      const msg = describeError(error)
      if (activeJobId) {
        fileOpRunner.settle(activeJobId, {
          kind: 'redo',
          status: 'error',
          label: '重做失败',
          detailText: msg,
        })
      } else {
        setTip(msg)
      }
    }
  }

  const mutations = createMutations({
    getState: () => state,
    patch,
    rpc,
    t,
    setTip,
    describeError,
    baseName,
    dirName,
    samePath,
    refreshPath,
    refreshHistoryState,
    onFilesMutated: notifyToasterFilesMutated,
    onTrashMutated: refreshTrashPresence,
    onPathsRemoved: handlePathsRemoved,
    onPathsMoved: handlePathsMoved,
    beforePathsMove: preflightPathsMove,
    fileOps: fileOpRunner,
    reportFailures,
    loadTrash,
    debugLog,
  })

  /* ----------------------------------------------------------------- */
  /* desktop, windows                                                  */
  /* ----------------------------------------------------------------- */

  function openDesktop() {
    if (layoutService) layoutService.selectPanel('files')
  }

  function closeDesktop() {
    if (layoutService) layoutService.selectPanel('conversation')
  }

  function toggleDesktop() {
    if (!layoutService) return
    layoutService.selectPanel(state.active ? 'conversation' : 'files')
  }

  /* ----------------------------------------------------------------- */
  /* workspace manager (optional component, full desktop canvas)        */
  /* ----------------------------------------------------------------- */

  function workspaceManagerAvailable() {
    return Boolean(state.info && state.info.workspaceManager === true)
  }

  function closeWorkspaceManager() {
    if (state.managerOpen) patch({ managerOpen: false })
  }

  function toggleWorkspaceManager() {
    if (!workspaceManagerAvailable()) return false
    const nextOpen = !state.managerOpen
    if (nextOpen) {
      spineCalloutStore.clear()
      flushHeldEditBeforeClose()
    }
    patch(
      nextOpen
        ? { managerOpen: true, sidechatBubble: null, sidechatHistoryMenu: null, heldPopover: null, phaseOverlay: null }
        : { managerOpen: false },
    )
    return true
  }

  function toggleWorkspaceManagerTheme(nextTheme) {
    const resolved =
      nextTheme === 'solid' || nextTheme === 'glass'
        ? sanitizeWorkspaceManagerTheme(nextTheme)
        : state.wmTheme === 'glass'
          ? 'solid'
          : 'glass'
    saveWorkspaceManagerTheme(desktopStorage(), resolved)
    patch({ wmTheme: resolved })
    return resolved
  }

  function queryOsPrefersLight() {
    try {
      return Boolean(
        typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-color-scheme: light)').matches,
      )
    } catch {
      return false
    }
  }

  function queryOsPrefersReducedMotion() {
    try {
      return Boolean(
        typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches,
      )
    } catch {
      return false
    }
  }

  function syncAppearanceAndMotion(overrides) {
    const src = overrides && typeof overrides === 'object' ? overrides : {}
    const mode = src.appearance || state.appearance || 'dark'
    const rmMode = src.reducedMotionMode || state.reducedMotionMode || 'auto'
    const effApp = resolveEffectiveAppearance(mode, queryOsPrefersLight())
    const effRm = resolveReducedMotion(rmMode, queryOsPrefersReducedMotion())
    patch({
      appearance: mode,
      effectiveAppearance: effApp,
      reducedMotionMode: rmMode,
      effectiveReducedMotion: effRm,
    })
    themeChunkController.syncAppearance(effApp).catch(() => {})
  }

  function setAppearanceMode(mode) {
    saveAppearanceMode(desktopStorage(), mode)
    syncAppearanceAndMotion({ appearance: mode })
  }

  function toggleReducedMotion() {
    const nextMode = state.effectiveReducedMotion ? 'off' : 'on'
    saveReducedMotionMode(desktopStorage(), nextMode)
    syncAppearanceAndMotion({ reducedMotionMode: nextMode })
  }

  function togglePersistWindows() {
    const next = state.persistWindows === false
    savePersistWindows(desktopStorage(), next)
    patch({ persistWindows: next })
    if (next) persistWindowLayoutNow()
  }

  function toggleControlCenter() {
    const next = !state.controlCenterOpen
    if (next) themeChunkController.ensureOverlaysCss().catch(() => {})
    patch({
      controlCenterOpen: next,
      notifCenterOpen: next ? false : state.notifCenterOpen,
      wallpaperPanelOpen: next ? false : state.wallpaperPanelOpen,
      menu: null,
    })
  }

  async function refreshCacheStats() {
    try {
      const stats = await rpc('cacheStats')
      if (stats && typeof stats === 'object') patch({ cacheStats: stats })
    } catch {
      /* Cache probe is best effort. */
    }
  }

  async function clearLocalCache() {
    if (state.cacheClearing) return
    patch({ cacheClearing: true })
    try {
      await rpc('cacheClear')
      const after = await rpc('cacheStats').catch(() => ({ bytes: 0, files: 0 }))
      patch({ cacheStats: after || { bytes: 0, files: 0 }, cacheClearing: false })
      setTip('已清理本地缓存')
    } catch (error) {
      patch({ cacheClearing: false })
      setTip('清理缓存失败：' + describeError(error))
    }
  }

  let wallLumSeq = 0
  function syncWallpaperBrightness(config) {
    const cfg = config || state.wallpaperConfig || { kind: 'preset', preset: 0, customId: '', dim: 0 }
    wallLumSeq += 1
    const seq = wallLumSeq
    if (cfg.kind !== 'custom' || !cfg.customId) {
      const bright = presetWallpaperIsBright(cfg.preset, cfg.dim)
      if (Boolean(state.brightWallpaper) !== bright) patch({ brightWallpaper: bright })
      return
    }
    const url = wallpaperUrlFor(cfg.customId)
    sampleWallpaperLuminance(url, cfg.dim)
      .then((bright) => {
        if (seq !== wallLumSeq) return
        if (Boolean(state.brightWallpaper) !== bright) patch({ brightWallpaper: bright })
      })
      .catch(() => {})
  }

  /* ----------------------------------------------------------------- */
  /* workspace-manager view switch (render unmount + cached restore)    */
  /* ----------------------------------------------------------------- */

  function desktopStorage() {
    try {
      return typeof localStorage === 'undefined' ? null : localStorage
    } catch (error) {
      return null
    }
  }

  /**
   * Reload the content the manager switch detached. Folder listings and
   * previews are addressable by path, so the snapshot only needs the path;
   * everything else is fetched again through the normal RPC. Trash windows
   * reload their own listing.
   */
  async function reloadDetachedWindow(item) {
    if (!item || !item.id) return
    const win = rawWindow(item.id)
    if (!win) return
    if (win.kind === 'trash') {
      await loadTrash(item.id)
      return
    }
    await loadWindow(item.id, item.path || win.path)
    const current = rawWindow(item.id)
    if (!current || !current.previewPath || current.previewData) return
    const entry = (current.entries || []).find(
      (candidate) => candidate && samePath(candidate.path, current.previewPath),
    )
    if (entry) await loadPreview(item.id, entry)
  }

  function collectPanelSummaries() {
    const out = {}
    for (const win of Array.isArray(state.windows) ? state.windows : []) {
      if (!win || !win.id || win.kind === 'trash') continue
      const mw = panelRuntime.stateWindow(win.id)
      if (!mw || !mw.panels) continue
      out[win.id] = {
        order: Array.isArray(mw.panelOrder) ? mw.panelOrder.slice() : ['ai', 'files', 'preview'],
        hidden: {
          ai: Boolean(mw.panels.ai && mw.panels.ai.hidden),
          files: Boolean(mw.panels.files && mw.panels.files.hidden),
          preview: Boolean(mw.panels.preview && mw.panels.preview.hidden),
        },
        widths: {
          ai: Math.round(Number(mw.panels.ai && (mw.panels.ai.preferredWidth || mw.panels.ai.width)) || 420),
          files: Math.round(
            Number(mw.panels.files && (mw.panels.files.preferredWidth || mw.panels.files.width)) || 420,
          ),
          preview: Math.round(
            Number(mw.panels.preview && (mw.panels.preview.preferredWidth || mw.panels.preview.width)) || 610,
          ),
        },
      }
    }
    return out
  }

  function applyPersistedPanelSummary(win) {
    if (!win || !win.id || win.kind === 'trash' || !win.panelSummary) return
    try {
      if (typeof panelRuntime.applyPersistedPanelSummary === 'function') {
        panelRuntime.applyPersistedPanelSummary(win)
      }
    } catch {
      /* Best-effort panel summary restoration. */
    }
  }

  let persistLayoutTimer = 0
  let coldStartRestored = false
  function persistWindowLayoutNow() {
    if (persistLayoutTimer) {
      clearTimeout(persistLayoutTimer)
      persistLayoutTimer = 0
    }
    if (state.persistWindows === false || state.managerOpen) return
    const snapshot = captureDesktopSnapshot(state, { panelSummaries: collectPanelSummaries() })
    saveDesktopSnapshot(desktopStorage(), snapshot)
  }

  function schedulePersistWindowLayout() {
    if (state.persistWindows === false || state.managerOpen || !state.info) return
    if (persistLayoutTimer) clearTimeout(persistLayoutTimer)
    persistLayoutTimer = setTimeout(() => {
      persistLayoutTimer = 0
      persistWindowLayoutNow()
    }, 400)
  }

  function clearPersistedWindowLayout() {
    if (persistLayoutTimer) {
      clearTimeout(persistLayoutTimer)
      persistLayoutTimer = 0
    }
    clearDesktopSnapshot(desktopStorage())
  }

  /** Leave the desktop/window render tree, snapshot it, keep panelState. */
  function enterManagerView() {
    const snapshot = captureDesktopSnapshot(state, { panelSummaries: collectPanelSummaries() })
    saveDesktopSnapshot(desktopStorage(), snapshot)
    // `entries`/`previewData` are reloadable payloads, not canonical state.
    // Detaching them makes the manager a real view switch; the window chrome,
    // panelState, AI units and composer stay untouched in the live store.
    patch({ windows: detachWindowContent(state.windows) })
  }

  /** Restore the cached chrome and reload detached content. */
  function leaveManagerView() {
    const snapshot = readDesktopSnapshot(desktopStorage())
    const restored = restoreDesktopState(state, snapshot, { skipMinimizedReload: true })
    for (const win of restored.windows) {
      const order = Number(win && win.zOrder) || 0
      if (order > zSeq) zSeq = order
    }
    syncWinSeq(restored.windows)
    patch({
      windows: restored.windows,
      focusId: restored.focusId,
      selection: restored.selection,
      anchor: restored.anchor,
      desktopSelection: restored.desktopSelection,
      desktopAnchor: restored.desktopAnchor,
    })
    for (const item of restored.reload) {
      reloadDetachedWindow(item).catch(() => {})
    }
    loadWorkspaces().catch(() => {})
  }

  // Manager open/close is one view transition regardless of trigger (entry,
  // Esc, close button, component gate, leaving the desktop). Keep the cache
  // and the render unmount in one place instead of duplicating it per caller.
  let managerViewActive = false
  let lastWindowPersistSig = ''
  subscribe(() => {
    const open = Boolean(state.managerOpen)
    if (open !== managerViewActive) {
      managerViewActive = open
      if (open) enterManagerView()
      else leaveManagerView()
      return
    }
    if (!open && state.info && state.persistWindows !== false) {
      const panelSig = JSON.stringify(collectPanelSummaries())
      const sig =
        String(state.focusId || '') +
        '#ps=' +
        panelSig +
        '#' +
        (Array.isArray(state.windows) ? state.windows : [])
          .map(
            (w) =>
              `${w.id}:${w.kind}:${w.path}:${w.x},${w.y},${w.w},${w.h}:${w.minimized ? 1 : 0}:${w.maximized ? 1 : 0}:${w.tile || ''}:${w.sidebarExpanded ? 1 : 0}:${w.viewMode}:${w.sortKey || ''}:${w.sortDir || ''}:${w.dirsFirst ? 1 : 0}:${w.previewPath || ''}:${w.zOrder}:${w.activeTabId || ''}:${Array.isArray(w.tabs) ? w.tabs.map((tab) => `${tab.id}@${tab.path || ''}@${tab.viewMode || ''}`).join(',') : ''}:${w.columnWidths && typeof w.columnWidths === 'object' ? JSON.stringify(w.columnWidths) : ''}`,
          )
          .join('|')
      if (sig !== lastWindowPersistSig) {
        lastWindowPersistSig = sig
        schedulePersistWindowLayout()
      }
    }
  })

  function updateWorkspaceDock(nextPatch) {
    const incoming = nextPatch && typeof nextPatch === 'object' ? nextPatch : {}
    const current = {
      x: state.wsX,
      y: state.wsY,
      height: state.wsHeight,
      open: state.wsOpen,
      paths: state.wsPaths,
      docked: state.wsDocked,
    }
    const clean = sanitizeWorkspaceDockState(Object.assign({}, current, incoming))
    patch({
      wsX: clean.x,
      wsY: clean.y,
      wsHeight: clean.height,
      wsOpen: clean.open,
      wsPaths: clean.paths,
      wsDocked: clean.docked,
    })
    saveWorkspaceDockState(desktopStorage(), clean)
    return clean
  }

  function applyWallpaperConfig(partial, options) {
    const persist = !(options && options.persist === false)
    const current = sanitizeWallpaperSetting(state.wallpaperConfig)
    const clean = sanitizeWallpaperSetting(
      Object.assign({}, current, partial && typeof partial === 'object' ? partial : {}),
    )
    patch({
      wallpaper: clean.preset,
      wallpaperConfig: clean,
      settings: Object.assign({}, state.settings, { wallpaper: clean }),
    })
    saveWallpaperMirror(desktopStorage(), clean)
    syncWallpaperBrightness(clean)
    if (persist) {
      rpc('saveSettings', { settings: { wallpaper: clean } }).catch(() => {})
    }
    return clean
  }

  function updateDesktopLayout(next) {
    const clean = sanitizeDesktopLayout(next)
    patch({ desktopLayout: clean })
    saveDesktopLayout(desktopStorage(), clean)
    return clean
  }

  const desktopLayoutActions = {
    getLayout: () => sanitizeDesktopLayout(state.desktopLayout),
    setFlow: (flow) => updateDesktopLayout(rearrangeDesktopLayout(state.desktopLayout, { flow })),
    setSort: (key) => {
      const current = sanitizeDesktopLayout(state.desktopLayout)
      const nextDir = nextFileSortDir(current.sortKey, current.sortDir, key)
      return updateDesktopLayout(rearrangeDesktopLayout(current, { sortKey: key, sortDir: nextDir }))
    },
    toggleDirsFirst: () => {
      const current = sanitizeDesktopLayout(state.desktopLayout)
      return updateDesktopLayout(rearrangeDesktopLayout(current, { dirsFirst: !current.dirsFirst }))
    },
    toggleStacks: () => {
      const current = sanitizeDesktopLayout(state.desktopLayout)
      return updateDesktopLayout(Object.assign({}, current, { stacksEnabled: !current.stacksEnabled }))
    },
  }

  function moveDesktopItems({ paths, anchorPath, targetCol, targetRow, gridSize }) {
    const desktopEntries = state.desktop && Array.isArray(state.desktop.entries) ? state.desktop.entries : []
    const next = moveDesktopItemsToCell(desktopEntries, state.desktopLayout, {
      paths,
      anchorPath,
      targetCol,
      targetRow,
      gridSize,
    })
    return updateDesktopLayout(next)
  }

  function prepareExternalDesktopDrop({ targetCol, targetRow, gridSize }) {
    const desktopEntries = state.desktop && Array.isArray(state.desktop.entries) ? state.desktop.entries : []
    const prevPaths = new Set()
    for (const entry of desktopEntries) {
      if (entry && entry.path) prevPaths.add(desktopItemKey(entry.path))
    }
    pendingExternalDesktopDrop = {
      prevPaths,
      targetCol,
      targetRow,
      gridSize,
      expiresAt: Date.now() + 15000,
    }
  }

  async function loadCustomWallpapers() {
    try {
      const value = await rpc('wallpaperList')
      const items = value && Array.isArray(value.items) ? value.items : []
      patch({ customWallpapers: items, customWallpapersLoaded: true })
      const current = sanitizeWallpaperSetting(state.wallpaperConfig)
      if (
        current.kind === 'custom' &&
        current.customId &&
        !items.some((item) => item && item.id === current.customId)
      ) {
        applyWallpaperConfig({ kind: 'preset', preset: 0, customId: '' })
      }
      return items
    } catch (error) {
      return state.customWallpapers || []
    }
  }

  function readFileAsBase64(file) {
    return new Promise((resolve, reject) => {
      if (typeof FileReader === 'undefined') {
        reject(new Error('当前环境不支持读取本地图片'))
        return
      }
      const reader = new FileReader()
      reader.onload = () => {
        const result = String(reader.result || '')
        const comma = result.indexOf(',')
        resolve(comma >= 0 ? result.slice(comma + 1) : result)
      }
      reader.onerror = () => reject(new Error('读取图片文件失败'))
      reader.readAsDataURL(file)
    })
  }

  async function importWallpaperFile(file) {
    if (!file) return null
    if (Number(file.size) > WALLPAPER_MAX_BYTES) {
      throw new Error('图片大小不能超过 20 MB')
    }
    const base64 = await readFileAsBase64(file)
    const result = await rpc('wallpaperImport', {
      name: String(file.name || '自定义壁纸'),
      mediaType: String(file.type || ''),
      data: base64,
    })
    if (!result || !result.ok || !result.item) {
      throw new Error((result && result.error) || '导入壁纸失败')
    }
    const items = Array.isArray(result.items) ? result.items : (state.customWallpapers || []).concat([result.item])
    patch({ customWallpapers: items, customWallpapersLoaded: true })
    applyWallpaperConfig({ kind: 'custom', customId: result.item.id })
    setTip('已导入并应用壁纸')
    return result.item
  }

  async function deleteCustomWallpaper(id) {
    const result = await rpc('wallpaperDelete', { id })
    const items =
      result && Array.isArray(result.items)
        ? result.items
        : (state.customWallpapers || []).filter((item) => item.id !== id)
    patch({ customWallpapers: items, customWallpapersLoaded: true })
    const current = sanitizeWallpaperSetting(state.wallpaperConfig)
    if (result && result.wallpaper) {
      applyWallpaperConfig(result.wallpaper, { persist: false })
    } else if (current.kind === 'custom' && current.customId === id) {
      applyWallpaperConfig({ kind: 'preset', preset: 0, customId: '' })
    }
    return result
  }

  function openWallpaperPanel() {
    themeChunkController.ensureOverlaysCss().catch(() => {})
    patch({ menu: null, controlCenterOpen: false, wallpaperPanelOpen: true })
    loadCustomWallpapers().catch(() => {})
  }

  function closeWallpaperPanel() {
    if (state.wallpaperPanelOpen) patch({ wallpaperPanelOpen: false })
  }

  function toggleWallpaperPanel() {
    if (state.wallpaperPanelOpen) closeWallpaperPanel()
    else openWallpaperPanel()
  }

  function cycleWallpaper() {
    const current = sanitizeWallpaperSetting(state.wallpaperConfig)
    const next = (clampWallpaperPreset(current.preset) + 1) % WALLPAPERS
    applyWallpaperConfig({ kind: 'preset', preset: next, customId: '' })
  }

  async function boot() {
    drafts.clearLegacyFolderDrafts()
    patch({ loading: true, error: null })
    try {
      const info = await rpc('info')
      const listing = await rpc('list', { path: info.desktop })
      icons.prefetchExeIcons(listing && listing.entries)
      patch({
        info,
        desktop: listing,
        trashHasItems: Boolean(info && info.trashHasItems),
        sidechatSessionIds: Array.isArray(info && info.sidechatSessionIds)
          ? info.sidechatSessionIds
          : state.sidechatSessionIds || [],
        upstreamSessionIds: Array.isArray(info && info.upstreamSessionIds)
          ? info.upstreamSessionIds
          : state.upstreamSessionIds || [],
        loading: false,
      })

      // Cold-start cross-refresh window layout restore (eagerly loads ONLY non-minimized windows;
      // minimized windows lazy-load on first restore, and vanished directories are pruned silently).
      if (!coldStartRestored && state.persistWindows !== false && state.windows.length === 0) {
        coldStartRestored = true
        const savedSnap = readDesktopSnapshot(desktopStorage())
        if (savedSnap && Array.isArray(savedSnap.windows) && savedSnap.windows.length > 0) {
          const canvas = canvasMetrics()
          const restored = restoreDesktopState(state, savedSnap, {
            skipMinimizedReload: true,
            canvasRect: canvas.w > 0 && canvas.h > 0 ? { width: canvas.w, height: canvas.h } : null,
          })
          for (const win of restored.windows) {
            const order = Number(win && win.zOrder) || 0
            if (order > zSeq) zSeq = order
          }
          syncWinSeq(restored.windows)
          patch({
            windows: restored.windows,
            focusId: restored.focusId,
            selection: restored.selection,
            anchor: restored.anchor,
            desktopSelection: restored.desktopSelection,
            desktopAnchor: restored.desktopAnchor,
          })
          for (const win of restored.windows) applyPersistedPanelSummary(win)
          for (const item of restored.reload) {
            if (item.kind === 'trash') {
              loadTrash(item.id).catch(() => {})
              continue
            }
            rpc('list', { path: item.path })
              .then((res) => {
                if (!rawWindow(item.id)) return
                applyLoadedListing(item.id, res)
                const cur = rawWindow(item.id)
                if (cur && cur.previewPath && !cur.previewData) {
                  const found = (cur.entries || []).find((e) => e && samePath(e.path, cur.previewPath))
                  if (found) loadPreview(item.id, found).catch(() => {})
                }
              })
              .catch((err) => {
                if (isMissingPathError(err)) {
                  closeWindow(item.id)
                }
              })
          }
        }
      }

      loadSessions().catch(() => {})
      polling.startSync()
      loadWorkspaces().catch(() => {})
      loadHeldMessages({ force: true }).catch(() => {})
      loadCustomWallpapers().catch(() => {})
      aiOptions.load().catch(() => {})
      refreshHistoryState().catch(() => {})
      toasterClient.refresh().catch(() => {})
      rpc('notifState')
        .then((res) => {
          if (!res || !res.ok) return
          if (res.settings && typeof res.settings === 'object') {
            patch({ notificationSettings: Object.assign({}, state.notificationSettings, res.settings) })
          }
          if (aiReplyNotifier && Array.isArray(res.aiReplies)) {
            aiReplyNotifier.hydrate(res.aiReplies)
          }
          aiInteractionHistory.hydrateFromSql(res.aiHistory || []).catch(() => {})
        })
        .catch(() => {})
      if (info && info.prism && prismClient) prismClient.syncVisibleWindows().catch(() => {})
    } catch (error) {
      patch({ loading: false, error: describeError(error) })
    }
  }

  async function refreshDesktop() {
    if (!state.info) return boot()
    const gridNode = typeof document !== 'undefined' ? document.querySelector('.fm-grid') : null
    const savedTop = gridNode ? gridNode.scrollTop : null
    const savedLeft = gridNode ? gridNode.scrollLeft : null
    const initial = !state.desktop
    if (initial) patch({ loading: true, error: null })
    else if (state.error) patch({ error: null })
    try {
      const listing = await rpc('list', { path: state.info.desktop })
      icons.prefetchExeIcons(listing && listing.entries)
      const nextEntries = Array.isArray(listing && listing.entries) ? listing.entries : []
      const desktopDir = (listing && listing.path) || state.info.desktop
      const prevSel = surfaceSelection(state, 'desktop')
      const prevAnchor = surfaceAnchor(state, 'desktop')
      const nextSel = prevSel.filter((sel) => {
        if (!samePath(dirName(sel), desktopDir)) return true
        return nextEntries.some((entry) => entry && samePath(entry.path, sel))
      })
      const nextAnchor =
        prevAnchor && nextSel.some((sel) => samePath(sel, prevAnchor)) ? prevAnchor : nextSel[0] || null
      const update = {
        desktop: listing,
        loading: false,
        desktopSelection: nextSel,
        desktopAnchor: nextAnchor,
      }
      if (pendingExternalDesktopDrop && pendingExternalDesktopDrop.expiresAt > Date.now()) {
        const pendingDrop = pendingExternalDesktopDrop
        const newPaths = nextEntries
          .filter((entry) => entry && entry.path && !pendingDrop.prevPaths.has(desktopItemKey(entry.path)))
          .map((entry) => entry.path)
        if (newPaths.length > 0) {
          const nextLayout = placeIncomingDesktopEntries(nextEntries, state.desktopLayout, {
            newPaths,
            targetCol: pendingDrop.targetCol,
            targetRow: pendingDrop.targetRow,
            gridSize: pendingDrop.gridSize,
          })
          update.desktopLayout = nextLayout
          saveDesktopLayout(desktopStorage(), nextLayout)
          pendingExternalDesktopDrop = null
        }
      } else if (pendingExternalDesktopDrop) {
        pendingExternalDesktopDrop = null
      }
      if (state.focusId === 'desktop') {
        update.selection = nextSel
        update.anchor = nextAnchor
      }
      patch(update)
      if (savedTop !== null || savedLeft !== null) {
        requestAnimationFrame(() => {
          const node = typeof document !== 'undefined' ? document.querySelector('.fm-grid') : null
          if (!node) return
          if (typeof savedTop === 'number' && Math.abs(node.scrollTop - savedTop) > 1) node.scrollTop = savedTop
          if (typeof savedLeft === 'number' && Math.abs(node.scrollLeft - savedLeft) > 1) node.scrollLeft = savedLeft
        })
      }
    } catch (error) {
      patch({ loading: false, error: describeError(error) })
    }
  }

  let sessionTransferClient = null

  const workspaceActions = createWorkspaceActions({
    getState: () => state,
    patch,
    rpc,
    notificationCenter,
    baseName,
    samePath,
    loadWorkspaces,
    loadSessions,
    setTip,
    describeError,
    resetWindowAi,
    focusOrOpenPath,
    loadTrash: (winId) => loadTrash(winId),
    trashSessions: (sessions) =>
      sessionTransferClient && typeof sessionTransferClient.trashSessions === 'function'
        ? sessionTransferClient.trashSessions(sessions)
        : Promise.resolve(null),
    onWorkspaceCreated: (createdPath) => {
      if (!createdPath) return
      for (const win of state.windows || []) {
        if (!win || win.kind === 'trash' || !win.path) continue
        if (samePath(win.path, createdPath) || isPathUnder(createdPath, win.path)) {
          syncSubfolderAutoReference(win.id)
          sessionActions.attachFolderSession(win.id).catch(() => {})
        }
      }
    },
    // The workspace supervisor can archive ordinary Sessions from the List
    // selection. In fixture mode (`__FM_TEST__.setWorkspaceDataset`) record
    // the same payload a Host RPC would receive instead of calling a real
    // session controller.
    archiveSession: async (sessionId) => {
      const fixture = state.wmFixture
      if (fixture && typeof fixture === 'object') {
        workspaceDataRequests.push({ action: 'sessionArchive', payload: { sessionId: String(sessionId) } })
        if (workspaceDataRequests.length > 200) workspaceDataRequests.shift()
        const archived = Array.isArray(fixture.archivedSessionIds) ? fixture.archivedSessionIds.slice() : []
        if (!archived.includes(String(sessionId))) archived.push(String(sessionId))
        patch({ wmFixture: Object.assign({}, fixture, { archivedSessionIds: archived }) })
        return { archivedSessionIds: archived }
      }
      return rpc('sessionArchive', { sessionId })
    },
  })
  workspaceActionsRef = workspaceActions

  let syncingComposer = false
  let mirroringAi = false

  function windowOrder(win) {
    if (!win) return 0
    const explicit = Number(win.createdOrder)
    if (Number.isFinite(explicit) && explicit > 0) return explicit
    const digits = parseInt(String(win.id || '').replace(/\D+/g, ''), 10)
    return Number.isFinite(digits) ? digits : 0
  }

  function siblingWindowsOnSession(sessionId, excludeWinId) {
    const sid = String(sessionId || '')
    if (!sid) return []
    return state.windows
      .filter(
        (win) =>
          win &&
          win.kind !== 'trash' &&
          win.id !== excludeWinId &&
          String(panelRuntime.activeSessionOf(win.id) || '') === sid,
      )
      .slice()
      .sort((a, b) => windowOrder(a) - windowOrder(b))
  }

  function siblingUnitAi(sessionId, excludeId) {
    const sid = String(sessionId || '')
    if (!sid) return null
    const matches = panelRuntime
      .allAiUnits()
      .filter((unit) => unit && unit.sessionId === sid && unit.id !== excludeId && unit.hostWindowId !== excludeId)
    if (matches.length === 0) return null
    const live = matches.find(
      (unit) => unit.ai && (unit.ai.following || (unit.ai.conv && unit.ai.conv.rows && unit.ai.conv.rows.length > 0)),
    )
    return (live || matches[0]).ai || null
  }

  function hasOtherFollowingUnit(sessionId, excludeId) {
    const sid = String(sessionId || '')
    if (!sid) return false
    return panelRuntime
      .allAiUnits()
      .some(
        (unit) =>
          unit &&
          unit.sessionId === sid &&
          unit.ai &&
          unit.ai.following === true &&
          unit.id !== excludeId &&
          unit.hostWindowId !== excludeId,
      )
  }

  function syncComposerToSiblings(sourceWinId, changes) {
    if (syncingComposer || !changes || typeof changes !== 'object') return
    const sessionId = String(panelRuntime.activeSessionOf(sourceWinId) || '')
    if (!sessionId) return
    const siblings = siblingWindowsOnSession(sessionId, sourceWinId)
    if (siblings.length === 0) return
    const hasInput = Object.prototype.hasOwnProperty.call(changes, 'input')
    const hasRefs = Object.prototype.hasOwnProperty.call(changes, 'references')
    const hasAttachments = Object.prototype.hasOwnProperty.call(changes, 'attachments')
    const hasSendMode = Object.prototype.hasOwnProperty.call(changes, 'sendMode')
    if (!hasInput && !hasRefs && !hasAttachments && !hasSendMode) return
    const sourceWin = rawWindow(sourceWinId)
    const sourceAuto = String((sourceWin && sourceWin.composer && sourceWin.composer.autoFolderRef) || '')
    const sharedManualRefs = hasRefs
      ? (Array.isArray(changes.references) ? changes.references : []).filter(
          (item) => item && !(sourceAuto && samePath(item.path, sourceAuto)),
        )
      : null
    syncingComposer = true
    try {
      for (const sib of siblings) {
        if (hasInput || hasRefs || hasAttachments) {
          const nextWinPatch = {}
          if (hasInput) nextWinPatch.input = changes.input
          if (hasRefs || hasAttachments) {
            const composerPatch = {}
            if (hasRefs) {
              const sibComp = sib.composer || emptyComposer()
              const sibAuto = String(sibComp.autoFolderRef || '')
              const sibAutoItem = sibAuto
                ? (Array.isArray(sibComp.references)
                    ? sibComp.references.find((item) => item && samePath(item.path, sibAuto))
                    : null) || { path: sibAuto, name: baseName(sibAuto) }
                : null
              composerPatch.references =
                sibAutoItem && !sharedManualRefs.some((item) => item && samePath(item.path, sibAuto))
                  ? sharedManualRefs.concat([sibAutoItem])
                  : sharedManualRefs
            }
            if (hasAttachments) composerPatch.attachments = changes.attachments
            nextWinPatch.composer = Object.assign({}, sib.composer || emptyComposer(), composerPatch)
          }
          patchWindow(sib.id, nextWinPatch)
        }
        if (hasSendMode) {
          const unit = panelRuntime.activeUnitOf(sib.id)
          if (unit) panelRuntime.patchAiUnit(unit.id, { sendMode: changes.sendMode })
        }
      }
    } finally {
      syncingComposer = false
    }
  }

  function applySyncedComposer(targetWinIds, winner) {
    if (!Array.isArray(targetWinIds) || !winner) return
    syncingComposer = true
    try {
      for (const targetId of targetWinIds) {
        const win = rawWindow(targetId)
        if (!win) continue
        const comp = win.composer || emptyComposer()
        const autoRef = String(comp.autoFolderRef || '')
        const baseRefs = Array.isArray(winner.references) ? winner.references : []
        const mergedRefs =
          autoRef && !baseRefs.some((item) => item && samePath(item.path, autoRef))
            ? baseRefs.concat([{ path: autoRef, name: baseName(autoRef) }])
            : baseRefs
        patchWindow(targetId, {
          input: String(winner.text || ''),
          composer: Object.assign({}, comp, {
            references: mergedRefs,
            attachments: Array.isArray(winner.attachments) ? winner.attachments : [],
          }),
        })
        const unit = panelRuntime.activeUnitOf(targetId)
        if (unit) {
          panelRuntime.patchAiUnit(unit.id, {
            sendMode: winner.sendMode === 'steer' ? 'steer' : 'queue',
          })
        }
      }
    } finally {
      syncingComposer = false
    }
  }

  /**
   * Window-record writer. An AI unit id is routed to that unit's AI view so
   * the few services that patch a panel record keep working; real windows are
   * patched immutably in `state.windows`.
   */
  function patchWindow(id, next) {
    const scSid = parseSidechatTargetId(id)
    if (scSid) {
      if (next && typeof next === 'object') patchSidechatFloat(scSid, next)
      return
    }
    const found = panelRuntime.unitOf(id)
    if (found) {
      if (next && typeof next === 'object') panelRuntime.patchAiUnit(id, next)
      return
    }
    patch({ windows: state.windows.map((win) => (win.id === id ? Object.assign({}, win, next) : win)) })
    if (next && typeof next === 'object' && Object.prototype.hasOwnProperty.call(next, 'input')) {
      syncComposerToSiblings(id, { input: next.input })
    }
  }

  /**
   * Raise a window. Focus and CSS z-order only: `state.windows` keeps stable
   * creation order so React never moves `.fm-win` DOM nodes (which would reset
   * scroll positions inside AI/preview/file panels). Clicking a window never
   * steals the workspace composer (§4.2).
   */
  function bringToFront(id) {
    const win = rawWindow(id)
    if (!win) return
    const currentTop = topStackedWindow(state.windows)
    const alreadyTop = Boolean(currentTop && currentTop.id === id && Number(win.zOrder) > 0)
    if (alreadyTop && state.focusId === id && state.menu === null) return
    const update = {
      focusId: id,
      menu: null,
      selection: surfaceSelection(state, id).slice(),
      anchor: surfaceAnchor(state, id),
    }
    if (!alreadyTop) {
      const nextZ = nextZOrder()
      update.windows = state.windows.map((item) => (item.id === id ? Object.assign({}, item, { zOrder: nextZ }) : item))
    }
    patch(update)
  }

  /**
   * Navigate a window and record it in that window's history.
   * `record: false` is for back/forward/refresh, which must not add entries.
   */
  function navigateWindow(id, target, options) {
    const win = windowById(id)
    if (!win || !target) return Promise.resolve(false)
    cancelWindowSearch(id)
    const patchNav = {
      editingPath: false,
      searchQuery: '',
      searchRecursive: false,
      searchResults: null,
      searchLoading: false,
    }
    if (!options || options.record !== false) {
      const current = Array.isArray(win.history) && win.history.length > 0 ? win.history : [win.path]
      const index = typeof win.historyIndex === 'number' ? win.historyIndex : current.length - 1
      const moved = pushHistory(current, index, target)
      patchNav.history = moved.history
      patchNav.historyIndex = moved.index
    }
    patchWindow(id, patchNav)
    return loadWindow(id, target, options)
  }

  /** Re-fit every maximized window to the current canvas size. */
  function fitMaximizedWindows() {
    const canvas = document.querySelector('.fm-canvas')
    if (!canvas) return
    const width = canvas.clientWidth
    const height = canvas.clientHeight
    if (width <= 0 || height <= 0) return
    const bounds = maximizeBounds(width, height)
    for (const win of state.windows) {
      if (!win.maximized) continue
      if (win.x === bounds.x && win.y === bounds.y && win.w === bounds.w && win.h === bounds.h) continue
      patchWindow(win.id, bounds)
    }
  }

  /** Maximize a window without restoring if it is already maximized. */
  function maximizeWindow(id) {
    const win = windowById(id)
    if (!win) return
    if (win.maximized) {
      fitMaximizedWindows()
      return
    }
    const canvas = document.querySelector('.fm-canvas')
    const width = canvas ? canvas.clientWidth : window.innerWidth
    const height = canvas ? canvas.clientHeight : window.innerHeight
    patchWindow(
      id,
      Object.assign(
        {
          maximized: true,
          restore: { x: win.x, y: win.y, w: win.w, h: win.h },
          sizeEpoch: (Number(win.sizeEpoch) || 0) + 1,
        },
        maximizeBounds(width, height),
      ),
    )
  }

  /** Apply proportional panel widths (e.g. `{ ai: 1, files: 1, preview: 2 }`) to a window. */
  function applyWindowPanelRatio(winId, ratios) {
    const win = rawWindow(winId)
    const layout = panelRuntime.layoutOf(winId)
    if (!win || !layout || layout.order.length === 0) return
    const widths = computePanelRatioWidths(win.w, layout.panelMin, ratios, layout.order)
    panelRuntime.setPanelWidths(winId, widths)
    panelRuntime.applyWindowWidth(winId, win.w)
  }

  function ensureMaximizedThreePaneLayout(winId) {
    maximizeWindow(winId)
    const aiAllowed = !state.info || state.info.ai !== false
    const previewAllowed = Boolean(state.info && state.info.preview)
    const wanted = ['files']
    if (aiAllowed) wanted.push('ai')
    if (previewAllowed) wanted.push('preview')
    for (const panelId of wanted) {
      const mw = panelRuntime.stateWindow(winId)
      if (mw && mw.panels[panelId] && mw.panels[panelId].hidden) {
        panelActions.togglePanel(winId, panelId)
      }
    }
    applyWindowPanelRatio(winId, { ai: 1, files: 1, preview: 2 })
  }

  /**
   * "在文件视图显示" from Workspace Preview Recent Files: close workspace manager,
   * open/focus window, maximize it, reveal AI + Files + Preview at 1:1:2 width ratio,
   * navigate to the file's directory, select it, and load its preview.
   */
  async function showFileInFilesView(entry, workspace) {
    const filePath = entry && entry.path ? String(entry.path) : ''
    if (!filePath) return
    const fileDir = dirName(filePath)
    if (!fileDir) return
    const workspacePath = workspace && workspace.path ? String(workspace.path) : ''

    closeWorkspaceManager()
    if (!state.active) openDesktop()

    let win = state.windows.find((item) => item && item.kind !== 'trash' && samePath(item.path, fileDir)) || null
    if (!win && workspacePath) {
      win =
        state.windows.find(
          (item) =>
            item &&
            item.kind !== 'trash' &&
            (samePath(item.path, workspacePath) || isPathUnder(workspacePath, item.path)),
        ) || null
    }
    let needsWorkspaceSessionAttach = false
    let winId = win ? win.id : ''
    if (!winId) {
      if (workspacePath && isPathUnder(workspacePath, fileDir) && !samePath(workspacePath, fileDir)) {
        needsWorkspaceSessionAttach = true
        winId = openWindow(workspacePath, { skipLoad: true, skipAttachSession: true })
      } else {
        winId = openWindow(fileDir, { skipLoad: true, skipAttachSession: false })
      }
    }
    if (!winId) return

    bringToFront(winId)
    ensureMaximizedThreePaneLayout(winId)

    if (needsWorkspaceSessionAttach) {
      await sessionActions.attachFolderSession(winId).catch(() => {})
    }

    const current = rawWindow(winId)
    if (!current) return
    if (!samePath(current.path, fileDir)) {
      const stack = Array.isArray(current.history) && current.history.length > 0 ? current.history : [current.path]
      const index = typeof current.historyIndex === 'number' ? current.historyIndex : stack.length - 1
      const moved = pushHistory(stack, index, fileDir)
      patchWindow(winId, { history: moved.history, historyIndex: moved.index })
    }
    await loadWindow(winId, fileDir, { suppressAutoPrism: true })
    ensureMaximizedThreePaneLayout(winId)

    const winAfterMax = rawWindow(winId)
    const widthAfterMax = winAfterMax ? winAfterMax.w : 0
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        const wNow = rawWindow(winId)
        if (wNow && wNow.w !== widthAfterMax) applyWindowPanelRatio(winId, { ai: 1, files: 1, preview: 2 })
      })
    }

    selection.selectOnly(filePath, winId)
    const afterWin = rawWindow(winId)
    const targetEntry = (afterWin && Array.isArray(afterWin.entries)
      ? afterWin.entries.find((item) => item && samePath(item.path, filePath))
      : null) || {
      path: filePath,
      name: (entry && entry.name) || baseName(filePath),
      dir: false,
      size: Number(entry && entry.size) || 0,
      mtime: Number(entry && entry.mtime) || 0,
    }
    loadPreview(winId, targetEntry).catch(() => {})
  }

  const activeGeometryAnims = new Map()

  function cancelGeometryAnims(winId) {
    const rec = activeGeometryAnims.get(winId)
    if (!rec) return
    activeGeometryAnims.delete(winId)
    if (rec.raf && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rec.raf)
    for (const anim of rec.anims) {
      try {
        if (anim && typeof anim.cancel === 'function') anim.cancel()
      } catch {
        /* ignore */
      }
    }
    for (const ghost of rec.ghosts) {
      try {
        if (ghost && ghost.parentNode) ghost.parentNode.removeChild(ghost)
      } catch {
        /* ignore */
      }
    }
  }

  function animateFrameGeometry(id, fromGeo, toGeo, opts) {
    if (state.effectiveReducedMotion || typeof document === 'undefined') return
    const fx = Math.round(Number(fromGeo && fromGeo.x) || 0)
    const fy = Math.round(Number(fromGeo && fromGeo.y) || 0)
    const fw = Math.round(Number(fromGeo && fromGeo.w) || 0)
    const fh = Math.round(Number(fromGeo && fromGeo.h) || 0)
    const tx = Math.round(Number(toGeo && toGeo.x) || 0)
    const ty = Math.round(Number(toGeo && toGeo.y) || 0)
    const tw = Math.round(Number(toGeo && toGeo.w) || 0)
    const th = Math.round(Number(toGeo && toGeo.h) || 0)
    const frameChanged = Boolean(
      fromGeo &&
      toGeo &&
      (Math.abs(fx - tx) >= 2 || Math.abs(fy - ty) >= 2 || Math.abs(fw - tw) >= 2 || Math.abs(fh - th) >= 2),
    )
    const hasPaneSpring = Boolean(opts && opts.prevPaneWidths && opts.nextPaneWidths)
    if (!frameChanged && !hasPaneSpring) return
    cancelGeometryAnims(id)
    const rec = { raf: 0, anims: [], ghosts: [] }
    activeGeometryAnims.set(id, rec)
    const escaped = String(id).replace(/"/g, '\\"')
    const run = () => {
      rec.raf = 0
      const el = document.querySelector('.fm-win[data-win-id="' + escaped + '"]')
      if (!el) {
        activeGeometryAnims.delete(id)
        return
      }
      if (typeof el.querySelectorAll === 'function') {
        for (const stale of Array.from(el.querySelectorAll('.fm-panel-closing-ghost'))) {
          if (stale && stale.parentNode) stale.parentNode.removeChild(stale)
        }
      }
      const timing =
        opts && opts.snapBounce
          ? { duration: 250, easing: 'cubic-bezier(0.22, 1.06, 0.36, 1)' }
          : { duration: 225, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
      if (frameChanged && typeof el.animate === 'function') {
        try {
          const frameAnim = el.animate(
            [
              { left: fx + 'px', top: fy + 'px', width: fw + 'px', height: fh + 'px' },
              { left: tx + 'px', top: ty + 'px', width: tw + 'px', height: th + 'px' },
            ],
            timing,
          )
          if (frameAnim) rec.anims.push(frameAnim)
        } catch {
          /* Animation is progressive enhancement. */
        }
      }
      if (hasPaneSpring && typeof el.querySelector === 'function') {
        const selectors = { ai: '.fm-ai-panel', files: '.fm-file-panel', preview: '.fm-preview' }
        const order =
          Array.isArray(opts.nextOrder) && opts.nextOrder.length > 0 ? opts.nextOrder : ['ai', 'files', 'preview']
        const prevOrder = Array.isArray(opts.prevOrder) ? opts.prevOrder : []
        const canonicalOrder =
          Array.isArray(opts.panelOrder) && opts.panelOrder.length > 0 ? opts.panelOrder : ['ai', 'files', 'preview']
        const splitterW = Math.max(0, Math.round(Number(opts.splitterWidth) || 4))
        const toggledPanel = opts.toggledPanel || ''
        const isClosingToggle = Boolean(toggledPanel && opts.shown === false)
        const isOpeningToggle = Boolean(toggledPanel && opts.shown === true)
        const prevOffsets = opts.prevPaneOffsets || null
        const nextOffsets = opts.nextPaneOffsets || null

        // When closing a panel, insert a lightweight shutter placeholder at the
        // closed panel's CSS flex `order` that collapses from `prevClosedW + splitter`
        // to `0px` in lockstep with `.fm-win` and surviving panes so inner width
        // matches window width at every frame (zero blank edge gap, compression or jump).
        let ghostInserted = false
        if (isClosingToggle) {
          const closedPaneW = Math.max(0, Math.round(Number(opts.prevPaneWidths[toggledPanel]) || 0))
          const closedSplitW = prevOrder.length > order.length ? splitterW : 0
          const ghostFromW = closedPaneW + closedSplitW
          const mainEl = el.querySelector('.fm-win-main')
          if (ghostFromW >= 2 && mainEl && typeof document.createElement === 'function') {
            const ghost = document.createElement('div')
            ghost.className = 'fm-panel-closing-ghost'
            ghost.setAttribute('aria-hidden', 'true')
            const cssOrderIdx = canonicalOrder.indexOf(toggledPanel)
            ghost.style.order = String(cssOrderIdx >= 0 ? cssOrderIdx * 2 : 0)
            mainEl.appendChild(ghost)
            rec.ghosts.push(ghost)
            ghostInserted = true
            const removeGhost = () => {
              if (ghost.parentNode) ghost.parentNode.removeChild(ghost)
            }
            if (typeof ghost.animate === 'function') {
              try {
                const ghostAnim = ghost.animate(
                  [
                    {
                      flexGrow: 0,
                      flexShrink: 0,
                      flexBasis: ghostFromW + 'px',
                      width: ghostFromW + 'px',
                      minWidth: '0px',
                      maxWidth: ghostFromW + 'px',
                      opacity: 0.32,
                    },
                    {
                      flexGrow: 0,
                      flexShrink: 0,
                      flexBasis: '0px',
                      width: '0px',
                      minWidth: '0px',
                      maxWidth: '0px',
                      opacity: 0,
                    },
                  ],
                  timing,
                )
                if (ghostAnim) {
                  rec.anims.push(ghostAnim)
                  ghostAnim.onfinish = removeGhost
                  ghostAnim.oncancel = removeGhost
                } else {
                  removeGhost()
                }
              } catch {
                removeGhost()
              }
            } else {
              removeGhost()
            }
          }
        }

        // When opening a panel adds a new `.fm-split`, animate 1 adjacent splitter
        // from `0px -> splitterW` so `Σ(panes) + Σ(splitters) === winWidth(p)` holds
        // across every animation frame.
        if (isOpeningToggle && order.length > prevOrder.length && splitterW > 0) {
          const newIdx = order.indexOf(toggledPanel)
          const splitKey =
            newIdx > 0
              ? order[newIdx - 1] + '-' + toggledPanel
              : newIdx === 0 && order.length > 1
                ? toggledPanel + '-' + order[1]
                : ''
          const splitEl = splitKey ? el.querySelector('.fm-split[data-fm-split="' + splitKey + '"]') : null
          if (splitEl && typeof splitEl.animate === 'function') {
            try {
              const splitAnim = splitEl.animate(
                [
                  {
                    flexGrow: 0,
                    flexShrink: 0,
                    flexBasis: '0px',
                    width: '0px',
                    minWidth: '0px',
                    maxWidth: '0px',
                    opacity: 0,
                  },
                  {
                    flexGrow: 0,
                    flexShrink: 0,
                    flexBasis: splitterW + 'px',
                    width: splitterW + 'px',
                    minWidth: splitterW + 'px',
                    maxWidth: splitterW + 'px',
                    opacity: 1,
                  },
                ],
                timing,
              )
              if (splitAnim) rec.anims.push(splitAnim)
            } catch {
              /* Splitter animation is progressive enhancement. */
            }
          }
        }

        // Lock ALL visible panes (including constant-width flex panes like `.fm-file-panel`)
        // to exact interpolated widths during the 225ms spring so `flex: 1 1 auto` never
        // stretches into vacated width or compresses content mid-flight.
        const lockAllPanes = frameChanged || ghostInserted || isOpeningToggle || isClosingToggle
        for (let idx = 0; idx < order.length; idx += 1) {
          const pid = order[idx]
          if (!selectors[pid]) continue
          const prevW = Math.max(0, Math.round(Number(opts.prevPaneWidths[pid]) || 0))
          const nextW = Math.max(0, Math.round(Number(opts.nextPaneWidths[pid]) || 0))
          if (nextW <= 0) continue
          const isNewPane = prevW === 0
          let shiftLeft = 0
          if (!ghostInserted && !frameChanged && !isNewPane && prevOffsets && nextOffsets) {
            const pLeft = Math.round(Number(prevOffsets[pid]) || 0)
            const nLeft = Math.round(Number(nextOffsets[pid]) || 0)
            if (idx === 0) {
              shiftLeft = Math.max(0, pLeft - nLeft)
            } else {
              const prevPid = order[idx - 1]
              const prevSiblingW = Math.max(0, Math.round(Number(opts.prevPaneWidths[prevPid]) || 0))
              if (prevSiblingW > 0) {
                const prevGap = pLeft - (Math.round(Number(prevOffsets[prevPid]) || 0) + prevSiblingW)
                const nextGap =
                  nLeft -
                  (Math.round(Number(nextOffsets[prevPid]) || 0) +
                    Math.max(0, Math.round(Number(opts.nextPaneWidths[prevPid]) || 0)))
                shiftLeft = Math.max(0, prevGap - nextGap)
              }
            }
          }
          if (!lockAllPanes && Math.abs(prevW - nextW) < 2 && shiftLeft < 2) continue
          const paneEl = el.querySelector(selectors[pid])
          if (!paneEl || typeof paneEl.animate !== 'function') continue
          const fromFrame = {
            flexGrow: 0,
            flexShrink: 0,
            flexBasis: prevW + 'px',
            width: prevW + 'px',
            minWidth: '0px',
            maxWidth: prevW + 'px',
            opacity: isNewPane ? 0.28 : 1,
          }
          const toFrame = {
            flexGrow: 0,
            flexShrink: 0,
            flexBasis: nextW + 'px',
            width: nextW + 'px',
            minWidth: '0px',
            maxWidth: nextW + 'px',
            opacity: 1,
          }
          if (shiftLeft >= 2) {
            fromFrame.marginLeft = shiftLeft + 'px'
            toFrame.marginLeft = '0px'
          }
          try {
            const paneAnim = paneEl.animate([fromFrame, toFrame], timing)
            if (paneAnim) rec.anims.push(paneAnim)
          } catch {
            /* Pane animation is progressive enhancement. */
          }
        }
      }
      const leadAnim = rec.anims[0]
      const clearRec = () => {
        if (activeGeometryAnims.get(id) === rec) activeGeometryAnims.delete(id)
      }
      if (leadAnim && leadAnim.finished && typeof leadAnim.finished.then === 'function') {
        leadAnim.finished.then(clearRec, clearRec)
      } else {
        clearRec()
      }
    }
    if (typeof requestAnimationFrame === 'function') rec.raf = requestAnimationFrame(run)
  }

  /** Minimize a window into the top-left topbar capsule tray with macOS Scale-to-Capsule flight. */
  function minimizeWindow(id) {
    const win = windowById(id)
    if (!win || win.minimized === true) return
    const nextWindows = state.windows.map((w) => (w.id === id ? Object.assign({}, w, { minimized: true }) : w))
    const nextTop = topStackedWindow(nextWindows)
    const nextFocus = state.focusId === id ? (nextTop ? nextTop.id : 'desktop') : state.focusId
    const finish = () => {
      patchWindow(id, { minimized: true })
      if (state.focusId === id) {
        if (typeof selection.focusSurface === 'function') selection.focusSurface(nextFocus)
        else patch({ focusId: nextFocus })
      }
    }
    if (state.effectiveReducedMotion || typeof document === 'undefined') {
      finish()
      return
    }
    const escaped = String(id).replace(/"/g, '\\"')
    const frameEl = document.querySelector('.fm-win[data-win-id="' + escaped + '"]')
    const targetEl =
      document.querySelector('[data-fm-min-cap="' + escaped + '"]') ||
      document.querySelector('[data-fm-min-tray="1"]') ||
      document.querySelector('.fm-brand')
    if (!frameEl || !targetEl || typeof frameEl.animate !== 'function') {
      finish()
      return
    }
    const wr = frameEl.getBoundingClientRect()
    const cr = targetEl.getBoundingClientRect()
    const dx = Math.round(cr.left + cr.width / 2 - (wr.left + wr.width / 2))
    const dy = Math.round(cr.top + cr.height / 2 - (wr.top + wr.height / 2))
    try {
      frameEl.classList.add('is-flight-animating')
      const cleanup = () => {
        frameEl.classList.remove('is-flight-animating')
        finish()
      }
      const anim = frameEl.animate(
        [
          { transform: 'translate(0px, 0px) scale(1)', opacity: 1 },
          { transform: `translate(${dx}px, ${dy}px) scale(0.12)`, opacity: 0.2 },
        ],
        { duration: 220, easing: 'cubic-bezier(0.32, 0.72, 0, 1)' },
      )
      anim.onfinish = cleanup
      anim.oncancel = cleanup
    } catch {
      frameEl.classList.remove('is-flight-animating')
      finish()
    }
  }

  /** Restore a minimized window from its top-left capsule, lazily loading cold-start content once. */
  function restoreMinimizedWindow(id, originRect) {
    const win = windowById(id)
    if (!win) return
    const needsLazyLoad = !Array.isArray(win.entries)
    zSeq += 1
    patchWindow(id, { minimized: false, zOrder: zSeq })
    if (typeof selection.focusSurface === 'function') selection.focusSurface(id)
    else patch({ focusId: id })
    if (needsLazyLoad) {
      if (win.kind === 'trash') {
        loadTrash(id).catch(() => {})
      } else if (win.path) {
        rpc('list', { path: win.path })
          .then((res) => {
            const cur = rawWindow(id)
            if (!cur) return
            applyLoadedListing(id, res)
            if (cur.previewPath && !cur.previewData) {
              loadPreview(id, cur.previewPath).catch(() => {})
            }
          })
          .catch((err) => {
            if (isMissingPathError(err)) {
              setTip('目录已不存在，已关闭该窗口')
              closeWindow(id)
            }
          })
      }
    }
    if (state.effectiveReducedMotion || !originRect || typeof document === 'undefined') return
    const escaped = String(id).replace(/"/g, '\\"')
    const run = () => {
      const frameEl = document.querySelector('.fm-win[data-win-id="' + escaped + '"]')
      if (!frameEl || typeof frameEl.animate !== 'function') return
      const wr = frameEl.getBoundingClientRect()
      const dx = Math.round(originRect.left + originRect.width / 2 - (wr.left + wr.width / 2))
      const dy = Math.round(originRect.top + originRect.height / 2 - (wr.top + wr.height / 2))
      try {
        frameEl.classList.add('is-flight-animating')
        const clearFlight = () => frameEl.classList.remove('is-flight-animating')
        const anim = frameEl.animate(
          [
            { transform: `translate(${dx}px, ${dy}px) scale(0.18)`, opacity: 0.45 },
            { transform: 'translate(0px, 0px) scale(1)', opacity: 1 },
          ],
          { duration: 240, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' },
        )
        anim.onfinish = clearFlight
        anim.oncancel = clearFlight
      } catch {
        frameEl.classList.remove('is-flight-animating')
      }
    }
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run)
  }

  /** Snap a window into a half-screen, quarter-screen or maximized tile boundary. */
  function snapWindowToTile(id, zone, bounds, opts) {
    const win = windowById(id)
    if (!win || !zone || !bounds) return
    const prevGeo = (opts && opts.fromVisualGeo) || { x: win.x, y: win.y, w: win.w, h: win.h }
    const restore = (opts && opts.preTileRestore) ||
      win.restore || {
        x: Math.round(win.x),
        y: Math.round(win.y),
        w: Math.round(win.w),
        h: Math.round(win.h),
      }
    const sizeEpoch = (Number(win.sizeEpoch) || 0) + 1
    const nextGeo = {
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      w: Math.round(bounds.w),
      h: Math.round(bounds.h),
    }
    patchWindow(
      id,
      Object.assign(
        {
          maximized: zone === 'top',
          tile: zone,
          restore,
          sizeEpoch,
          panelShift: null,
        },
        nextGeo,
      ),
    )
    panelRuntime.applyWindowWidth(id, nextGeo.w)
    animateFrameGeometry(id, prevGeo, nextGeo, { snapBounce: true })
  }

  /** Maximize a window inside the desktop canvas, or restore its geometry. */
  function toggleMaximize(id) {
    const win = windowById(id)
    if (!win) return
    const prevGeo = { x: win.x, y: win.y, w: win.w, h: win.h }
    const sizeEpoch = (Number(win.sizeEpoch) || 0) + 1
    if (win.maximized || win.tile) {
      const bounds = restoreBounds(win.restore, win)
      const nextGeo = {
        x: Math.round(bounds.x),
        y: Math.round(bounds.y),
        w: Math.round(bounds.w),
        h: Math.round(bounds.h),
      }
      patchWindow(id, Object.assign({ maximized: false, tile: null, restore: null, sizeEpoch }, nextGeo))
      panelRuntime.applyWindowWidth(id, nextGeo.w)
      animateFrameGeometry(id, prevGeo, nextGeo)
      return
    }
    const canvas = document.querySelector('.fm-canvas')
    const width = canvas ? canvas.clientWidth : window.innerWidth
    const height = canvas ? canvas.clientHeight : window.innerHeight
    const maxB = maximizeBounds(width, height)
    const nextGeo = { x: Math.round(maxB.x), y: Math.round(maxB.y), w: Math.round(maxB.w), h: Math.round(maxB.h) }
    patchWindow(
      id,
      Object.assign(
        {
          maximized: true,
          tile: 'top',
          restore: { x: Math.round(win.x), y: Math.round(win.y), w: Math.round(win.w), h: Math.round(win.h) },
          sizeEpoch,
        },
        nextGeo,
      ),
    )
    panelRuntime.applyWindowWidth(id, nextGeo.w)
    animateFrameGeometry(id, prevGeo, nextGeo, { snapBounce: true })
  }

  function applyLoadedListing(id, value, options) {
    const opts = options || {}
    const current = windowById(id)
    const reloadingSame = Boolean(current && current.path && samePath(current.path, value.path))
    icons.prefetchExeIcons(value.entries)
    const nextPatch = Object.assign(
      {
        path: value.path,
        parent: value.parent,
        title: baseName(value.path),
        entries: value.entries,
        error: null,
      },
      opts.extraPatch || {},
    )
    const prismSlice = state.prism || {}
    const configuredKeys = prismSlice.configuredPathKeys || []
    const autoEnterKeys = prismSlice.autoEnterPathKeys || []
    const autoEnterDisabledKeys = prismSlice.autoEnterDisabledPathKeys || []
    const globalAutoEnter = Boolean(prismSlice.globalSettings && prismSlice.globalSettings.autoEnterPrism === true)
    const prismAllowed = Boolean(state.info && state.info.prism === true && (!current || current.kind !== 'trash'))
    const autoEnterDisabled = isPrismAutoEnterDisabled(value.path, autoEnterDisabledKeys)
    const autoEnter = Boolean(
      prismAllowed &&
      !opts.suppressAutoPrism &&
      shouldAutoEnterPrism(value.path, {
        globalAutoEnter,
        autoEnterPathKeys: autoEnterKeys,
        autoEnterDisabledPathKeys: autoEnterDisabledKeys,
        configuredPathKeys: configuredKeys,
      }),
    )
    if (!reloadingSame && current && current.path) {
      const stayInPrism = Boolean(
        opts.forcePrismOpen ||
        autoEnter ||
        (current.prismOpen === true && !autoEnterDisabled && shouldStayInPrismOnNavigate(value.path, configuredKeys)),
      )
      Object.assign(nextPatch, {
        dirsFirstPinned: false,
        selection: [],
        anchor: null,
        expandedDirs: [],
        columnTrail: [],
        prismOpen: stayInPrism,
      })
      if (opts.clearPreview === true) {
        Object.assign(
          nextPatch,
          {
            previewPath: '',
            previewData: null,
            previewDiffData: null,
            previewError: '',
            previewLoading: false,
          },
          clearPdfUrl(id),
        )
      }
    } else if (opts.forcePrismOpen || (opts.initialLoad && autoEnter)) {
      nextPatch.prismOpen = true
    }
    if (opts.prismLens) {
      nextPatch.prismLens = opts.prismLens
    }
    const composerTransition =
      !reloadingSame && current && current.path ? prepareComposerForPathChange(id, value.path) : null
    if (composerTransition && composerTransition.windowPatch) {
      Object.assign(nextPatch, composerTransition.windowPatch)
    }
    if (composerTransition && composerTransition.clearComposer) {
      const prevSyncing = syncingComposer
      syncingComposer = true
      try {
        patchWindow(id, nextPatch)
      } finally {
        syncingComposer = prevSyncing
      }
    } else {
      patchWindow(id, nextPatch)
    }
    const afterWin = rawWindow(id)
    if (afterWin && afterWin.kind !== 'trash') {
      const synced = syncActiveTabFromWindow(afterWin)
      patchWindow(id, { tabs: synced.tabs, activeTabId: synced.activeTabId })
    }
    if (value && value.path && Array.isArray(value.entries)) {
      putDirEntriesCache(value.path, value.entries)
      refreshDiskSpaceForWindow(id, value.path)
    }
    if (!reloadingSame && !nextPatch.prismOpen && prismClient && typeof prismClient.clearWindowState === 'function') {
      prismClient.clearWindowState(id)
    }
    const prismNavigationActive = Boolean(
      (!reloadingSame && ((current && current.prismOpen === true) || nextPatch.prismOpen)) ||
      (reloadingSame && (opts.forcePrismOpen || (opts.initialLoad && autoEnter))),
    )
    if (prismNavigationActive && !opts.skipPrismLoad) {
      if (nextPatch.prismOpen && prismClient) {
        prismClient.loadState(id, value.path, { recordHistory: 'if-configured', triggerOpen: true }).catch(() => {})
      } else if (prismClient) {
        prismClient.syncVisibleWindows().catch(() => {})
      }
    } else if (opts.skipPrismLoad && prismClient) {
      prismClient.syncVisibleWindows().catch(() => {})
    }
    if (!reloadingSame && state.focusId === id) patch({ selection: [], anchor: null })
    if (reloadingSame) {
      const nextEntries = Array.isArray(value.entries) ? value.entries : []
      const prevSel = surfaceSelection(state, id)
      const prevAnchor = surfaceAnchor(state, id)
      const nextSel = prevSel.filter((sel) => {
        if (!samePath(dirName(sel), value.path)) return true
        return nextEntries.some((entry) => entry && samePath(entry.path, sel))
      })
      if (nextSel.length !== prevSel.length) {
        const nextAnchor =
          prevAnchor && nextSel.some((sel) => samePath(sel, prevAnchor)) ? prevAnchor : nextSel[0] || null
        selection.setSelection(nextSel, nextAnchor, id)
      }
    }
    if (!reloadingSame && current && current.path) syncSubfolderAutoReference(id)
    // Navigating is not creating a window: re-resolve the folder's session
    // here too, otherwise a folder reached by drilling down never resumes.
    setTimeout(() => {
      sessionActions
        .attachFolderSession(id)
        .then(() => {
          if (!reloadingSame) syncSubfolderAutoReference(id)
        })
        .catch(() => {})
    }, 0)
    if (
      opts.reloadPreview &&
      afterWin &&
      afterWin.previewOn &&
      afterWin.previewPath &&
      Array.isArray(afterWin.entries)
    ) {
      const matched = afterWin.entries.find((e) => e && samePath(e.path, afterWin.previewPath))
      const targetEntry = matched || {
        path: afterWin.previewPath,
        name: baseName(afterWin.previewPath) || afterWin.previewPath,
        dir: false,
        size: 0,
        mtime: 0,
      }
      loadPreview(id, targetEntry, { allowDirSummary: true, recordHistory: false }).catch(() => {})
    }
    // Restore the scroll offset for this folder (reloads used to jump to the
    // top). Two frames: one for the entries patch, one for layout.
    if (!opts.skipScrollRestore) {
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          const node = bodyNodes.get(id)
          const liveWin = rawWindow(id)
          const key = fileScrollKey(
            liveWin || {
              id,
              path: value.path,
              viewMode: current && current.viewMode,
              activeTabId: current && current.activeTabId,
            },
          )
          // Only restore when we actually remembered an offset: writing 0 on a
          // miss made an untouched folder jump back to the top.
          const saved = scrollMemory.get(key) || scrollMemory.get(id + '|' + value.path)
          if (!node || saved === undefined || saved === null) return
          const top = typeof saved === 'number' ? saved : Number(saved.top)
          const left = typeof saved === 'number' ? null : Number(saved.left)
          if (Number.isFinite(top) && Math.abs(node.scrollTop - top) > 1) node.scrollTop = top
          if (left !== null && Number.isFinite(left) && Math.abs(node.scrollLeft - left) > 1) node.scrollLeft = left
        })
      })
    }
  }

  async function stepHistory(id, delta) {
    const win = windowById(id)
    if (!win) return
    const stack = Array.isArray(win.history) ? win.history : []
    const index = typeof win.historyIndex === 'number' ? win.historyIndex : stack.length - 1
    if (stepIndex(stack, index, delta) < 0) return
    const seq = (windowLoadSeq.get(id) || 0) + 1
    windowLoadSeq.set(id, seq)
    const result = await stepHistoryWithSkip({
      history: stack,
      index,
      delta,
      probe: async (candidate) => {
        try {
          const value = await rpc('list', { path: candidate })
          if (windowLoadSeq.get(id) !== seq) return { cancelled: true }
          return { ok: true, value }
        } catch (error) {
          if (windowLoadSeq.get(id) !== seq) return { cancelled: true }
          if (isMissingPathError(error)) return { ok: false, missing: true }
          return { ok: false, missing: false, error }
        }
      },
    })
    if (result.status === 'cancelled') return
    if (result.status === 'loaded') {
      applyLoadedListing(id, result.value, {
        extraPatch: { history: result.history, historyIndex: result.index },
      })
      return
    }
    if (result.status === 'none') {
      if (result.pruned) {
        patchWindow(id, { history: result.history, historyIndex: result.index })
      }
      return
    }
    patchWindow(id, {
      history: result.history,
      historyIndex: result.index,
      entries: [],
      error: describeError(result.error),
    })
  }

  async function jumpHistoryIndex(id, targetIndex) {
    const win = windowById(id)
    if (!win) return
    const stack = Array.isArray(win.history) ? win.history : []
    const curIdx = typeof win.historyIndex === 'number' ? win.historyIndex : stack.length - 1
    if (!Number.isInteger(targetIndex) || targetIndex < 0 || targetIndex >= stack.length || targetIndex === curIdx) {
      return
    }
    const candidate = stack[targetIndex]
    if (!candidate) return
    const seq = (windowLoadSeq.get(id) || 0) + 1
    windowLoadSeq.set(id, seq)
    try {
      const value = await rpc('list', { path: candidate })
      if (windowLoadSeq.get(id) !== seq) return
      applyLoadedListing(id, value, {
        extraPatch: {
          history: stack,
          historyIndex: targetIndex,
          editingPath: false,
          searchQuery: '',
          searchRecursive: false,
          searchResults: null,
          searchLoading: false,
        },
      })
    } catch (error) {
      if (windowLoadSeq.get(id) !== seq) return
      if (isMissingPathError(error)) {
        const cleaned = pruneHistory(stack, curIdx, [candidate])
        if (cleaned.changed) {
          patchWindow(id, { history: cleaned.history, historyIndex: cleaned.index })
        }
        setTip('目标目录已不存在，已从历史记录移除')
        return
      }
      setTip(describeError(error))
    }
  }

  async function loadWindow(id, target, options) {
    const opts = options || {}
    const seq = (windowLoadSeq.get(id) || 0) + 1
    windowLoadSeq.set(id, seq)
    const current = windowById(id)
    const reloadingSame = Boolean(current && current.path && samePath(current.path, target))
    if (!reloadingSame) cancelWindowSearch(id)
    if (reloadingSame && !opts.skipScrollRestore) {
      const liveNode = bodyNodes.get(id)
      if (liveNode) {
        const key = fileScrollKey(current)
        if (key) {
          scrollMemory.set(key, {
            top: Number(liveNode.scrollTop) || 0,
            left: Number(liveNode.scrollLeft) || 0,
          })
        }
      }
    }
    if (current && current.error) patchWindow(id, { error: null })
    try {
      const value = await rpc('list', { path: target })
      if (windowLoadSeq.get(id) !== seq) return false
      applyLoadedListing(id, value, opts)
      return true
    } catch (error) {
      if (windowLoadSeq.get(id) !== seq) return false
      if (isMissingPathError(error)) {
        const winNow = windowById(id)
        if (!winNow) return false
        const cleaned = pruneHistory(winNow.history, winNow.historyIndex, [target])
        const cleanedPreview = pruneHistory(winNow.previewHistory, winNow.previewHistoryIndex, [target])
        const historyPatch = {}
        if (cleaned.changed) {
          historyPatch.history = cleaned.history
          historyPatch.historyIndex = cleaned.index
        }
        if (cleanedPreview.changed) {
          historyPatch.previewHistory = cleanedPreview.history
          historyPatch.previewHistoryIndex = cleanedPreview.index
        }
        // Build fallback candidates: surviving history cursor first, then existing ancestors.
        const candidates = []
        if (cleaned.index >= 0 && cleaned.history[cleaned.index] && !samePath(cleaned.history[cleaned.index], target)) {
          candidates.push(cleaned.history[cleaned.index])
        }
        let cursorPath = target
        for (let guard = 0; guard < 16; guard += 1) {
          if (!cursorPath || isRootPath(cursorPath)) break
          const parent = dirName(cursorPath)
          if (!parent || samePath(parent, cursorPath)) break
          if (!candidates.some((p) => samePath(p, parent))) candidates.push(parent)
          cursorPath = parent
        }
        for (const fallback of candidates) {
          try {
            const value = await rpc('list', { path: fallback })
            if (windowLoadSeq.get(id) !== seq) return false
            const nextHist =
              cleaned.history.length > 0 && cleaned.index >= 0 && samePath(cleaned.history[cleaned.index], value.path)
                ? { history: cleaned.history, index: cleaned.index }
                : pushHistory(cleaned.history, cleaned.index, value.path)
            applyLoadedListing(id, value, {
              extraPatch: Object.assign({}, historyPatch, {
                history: nextHist.history,
                historyIndex: nextHist.index,
              }),
            })
            setTip('文件夹已不存在，已跳过')
            return false
          } catch (fallbackError) {
            if (windowLoadSeq.get(id) !== seq) return false
            if (!isMissingPathError(fallbackError)) break
          }
        }
        if (Object.keys(historyPatch).length > 0) patchWindow(id, historyPatch)
        setTip('文件夹已不存在')
        return false
      }
      patchWindow(id, { entries: [], error: describeError(error) })
      return false
    }
  }

  async function loadTrash(id) {
    const liveNode = bodyNodes.get(id)
    const savedTop = liveNode ? Number(liveNode.scrollTop) || 0 : null
    if (sessionTransferClient && typeof sessionTransferClient.loadTrashedSessions === 'function') {
      sessionTransferClient.loadTrashedSessions().catch(() => {})
    }
    try {
      const value = await rpc('trashList')
      const list = Array.isArray(value && value.entries) ? value.entries : []
      patchWindow(id, { entries: list, error: null })
      const hasSess = Array.isArray(state.trashedSessions) && state.trashedSessions.length > 0
      if (state.trashHasItems !== (list.length > 0 || hasSess)) {
        patch({ trashHasItems: list.length > 0 || hasSess })
      }
      if (savedTop !== null) {
        requestAnimationFrame(() => {
          const node = bodyNodes.get(id)
          if (node && Math.abs(node.scrollTop - savedTop) > 1) node.scrollTop = savedTop
        })
      }
    } catch (error) {
      patchWindow(id, { entries: [], error: describeError(error) })
    }
  }

  function canvasMetrics() {
    const node = document.querySelector('.fm-canvas')
    if (!node) return { w: Math.max(0, window.innerWidth), h: Math.max(0, window.innerHeight) }
    const rect = node.getBoundingClientRect()
    return { w: Math.max(0, rect.width), h: Math.max(0, rect.height) }
  }

  /** Keep a new window frame wholly inside the desktop canvas. */
  function clampWindowPosition(x, y, width, height) {
    const canvas = canvasMetrics()
    const border = 2
    return {
      x: Math.max(0, Math.min(Math.max(0, canvas.w - width - border), Math.round(Number(x) || 0))),
      y: Math.max(0, Math.min(Math.max(0, canvas.h - height - border), Math.round(Number(y) || 0))),
    }
  }

  function openWindow(target, options) {
    const settings = options && typeof options === 'object' ? options : {}
    const independent = settings.independent === true
    const id = nextWindowId()
    const depth = state.windows.length % 6
    const width = Number(settings.width) > 0 ? Math.round(Number(settings.width)) : initialWindowWidth('files')
    const height = Number(settings.height) > 0 ? Math.round(Number(settings.height)) : DEFAULT_WINDOW_SIZE.h
    const requestedX = Number.isFinite(Number(settings.x)) ? Math.round(Number(settings.x)) : 88 + depth * 34
    const requestedY = Number.isFinite(Number(settings.y)) ? Math.round(Number(settings.y)) : 64 + depth * 26
    const position = clampWindowPosition(requestedX, requestedY, width, height)
    const win = {
      id,
      kind: 'folder',
      path: target,
      title: baseName(target) || target,
      x: position.x,
      y: position.y,
      w: width,
      h: height,
      entries: null,
      viewMode: 'grid',
      sidebarExpanded: false,
      editingPath: false,
      searchQuery: '',
      searchRecursive: false,
      searchType: 'all',
      searchResults: null,
      searchLoading: false,
      watchPing: false,
      prismOpen: false,
      prismLens: settings.prismLens || 'briefing',
      independent,
      createdOrder: winSeq,
      openedAt: Date.now(),
      zOrder: nextZOrder(),
      selection: [],
      anchor: null,
      parent: null,
      error: null,
      input: '',
      composer: emptyComposer(),
      previewPath: '',
      previewData: null,
      previewDiffData: null,
      previewError: '',
      previewLoading: false,
      previewPdfUrl: '',
      previewWrap: false,
      previewHistory: [],
      previewHistoryIndex: -1,
      history: [target],
      historyIndex: 0,
      expandedDirs: [],
      columnTrail: [],
      columnWidths: {},
      tabs: [
        createFileTab({
          id: 'ftab-' + id + '-0',
          kind: 'folder',
          path: target,
          title: baseName(target) || target,
          history: [target],
          historyIndex: 0,
          viewMode: 'grid',
        }),
      ],
      activeTabId: 'ftab-' + id + '-0',
      maximized: false,
      attachingSession: !independent && settings.skipAttachSession !== true,
      // Incremented by manual window resize/maximize; a unit's automatic
      // growth may only be undone while this epoch is unchanged.
      sizeEpoch: 0,
    }
    patch({ windows: state.windows.concat([win]), focusId: id, menu: null, selection: [], anchor: null })
    panelRuntime.registerWindow(win)
    if (settings.skipLoad !== true) {
      loadWindow(id, target, {
        initialLoad: !independent,
        forcePrismOpen: Boolean(settings.forcePrismOpen),
        ...(settings.prismLens ? { prismLens: settings.prismLens } : {}),
      })
    }
    if (!independent && settings.skipAttachSession !== true) {
      setTimeout(() => {
        sessionActions
          .attachFolderSession(id)
          .then(() => syncSubfolderAutoReference(id))
          .catch(() => {})
          .finally(() => {
            const cur = rawWindow(id)
            if (cur && cur.attachingSession) patchWindow(id, { attachingSession: false })
          })
      }, 0)
    }
    return id
  }

  /**
   * Independent AI window target for panelActions.popOutUnit() or tab detach.
   */
  function resolveAiPanelWidth(winId) {
    const layout = panelActions.layoutOf(winId)
    if (layout && layout.widths && Number(layout.widths.ai) > 0) {
      const unitsCount = Array.isArray(layout.aiUnits) ? layout.aiUnits.length : 0
      if (unitsCount <= 1) return Math.max(UNIT_MIN_WIDTH.ai, Math.round(Number(layout.widths.ai)))
      const unitWidth = Number(layout.aiUnits[0] && layout.aiUnits[0].width) || 0
      if (unitWidth > 0) return Math.max(UNIT_MIN_WIDTH.ai, Math.round(unitWidth))
    }
    const mw = panelRuntime.stateWindow(winId)
    const aiPanel = mw && mw.panels ? mw.panels.ai : null
    const stored = Number((aiPanel && (aiPanel.preferredWidth || aiPanel.lastWidth)) || 0)
    return Math.max(UNIT_MIN_WIDTH.ai, Math.round(stored || PANEL_COMFORT_WIDTH.ai))
  }

  function openIndependentWindow(sourceWinId, unit, options) {
    const source = rawWindow(sourceWinId)
    if (!source) return ''
    const opts = options && typeof options === 'object' ? options : {}
    const width = Math.max(
      UNIT_MIN_WIDTH.ai,
      Math.round(Number(opts.width) || (unit && Number(unit.width)) || resolveAiPanelWidth(sourceWinId)),
    )
    const height = Math.max(WINDOW_MIN.h, Math.round(Number(opts.height) || Number(source.h) || DEFAULT_WINDOW_SIZE.h))
    let reqX = source.x + source.w + 16
    let reqY = source.y + 24
    const dropPoint = opts.dropPoint
    if (dropPoint && Number.isFinite(Number(dropPoint.x)) && Number.isFinite(Number(dropPoint.y))) {
      const canvasNode = typeof document !== 'undefined' ? document.querySelector('.fm-canvas') : null
      const rect = canvasNode ? canvasNode.getBoundingClientRect() : null
      const relX = Number(dropPoint.x) - (rect ? rect.left : 0)
      const relY = Number(dropPoint.y) - (rect ? rect.top : 0)
      reqX = Math.round(relX - width / 2)
      reqY = Math.round(relY - 18)
    }
    return openWindow(source.path, {
      independent: true,
      skipAttachSession: true,
      x: Math.max(8, reqX),
      y: Math.max(8, reqY),
      width,
      height,
    })
  }

  /**
   * Workspace-level "concurrent" action: append one AI unit (§5.1) and start
   * its stream, since a new unit is a real target even while it is not the
   * active one (otherwise it renders only after a tab switch).
   *
   * Returns the panel action result; `__FM_TEST__.addAiUnit` exposes that
   * shape, so both callers share this one implementation.
   */
  function addConcurrentUnit(sourceWinId, sessionId, options) {
    const prevCtx = sessionActions.captureSwitchContext(sourceWinId)
    const added = panelActions.addConcurrentUnit(sourceWinId, sessionId, options)
    if (added && added.ok !== false) {
      const nextSid = added.unit && added.unit.sessionId ? String(added.unit.sessionId) : ''
      sessionActions.applySwitchContext(sourceWinId, prevCtx, nextSid)
      if (nextSid) sessionActions.followUnit(added.unit.id).catch(() => {})
      viewState.focusInput(sourceWinId)
    }
    return added
  }

  function openConcurrentSession(sourceWinId, sessionId) {
    const source = rawWindow(sourceWinId)
    if (!source) return ''
    const added = addConcurrentUnit(sourceWinId, sessionId)
    if (!added || added.ok === false) {
      if (added && added.reason === 'already-visible' && added.windowId === sourceWinId && added.unit) {
        sessionActions.activateWindowUnit(sourceWinId, added.unit.id)
        viewState.focusInput(sourceWinId)
        return added.unit.id
      }
      return ''
    }
    return added.unit.id
  }

  function openConcurrentNewSession(sourceWinId) {
    const source = rawWindow(sourceWinId)
    if (!source || source.kind === 'trash') return ''
    const existingBlank = panelRuntime.unitsOfWindow(sourceWinId).find((u) => u && !String(u.sessionId || '')) || null
    if (existingBlank) {
      sessionActions.activateWindowUnit(sourceWinId, existingBlank.id)
      viewState.focusInput(sourceWinId)
      return existingBlank.id
    }
    const added = addConcurrentUnit(sourceWinId, '', { allowBlank: true })
    if (!added || added.ok === false) {
      if (added && added.reason === 'already-blank' && added.unit) {
        sessionActions.activateWindowUnit(sourceWinId, added.unit.id)
        viewState.focusInput(sourceWinId)
        return added.unit.id
      }
      return ''
    }
    return added.unit.id
  }

  /** Drag a session tab out of its window: move a multi-unit tab or detach a hidden session to an independent AI window. */
  function detachSessionTab(sourceWinId, sessionId, dropPoint) {
    const sid = String(sessionId || '')
    if (!sid) return ''
    const source = rawWindow(sourceWinId)
    if (!source || source.kind === 'trash') return ''
    const layout = panelActions.layoutOf(sourceWinId)
    const unit = unitForSession(sourceWinId, sid)
    const units = layout ? layout.aiUnits.length : 0
    if (unit && units >= 2) {
      panelActions.popOutUnit(unit.id, { dropPoint })
      return unit.id
    }
    if (unit && units <= 1) {
      return ''
    }
    const sourceMw = panelRuntime.stateWindow(sourceWinId)
    const wsKey = sourceMw ? sourceMw.workspaceKey : normalizeWorkspaceKey(source.path)
    const everywhere = visibleAiUnitsOf(panelRuntime.panelState(), wsKey)
    const alreadyVisible = everywhere.find((entry) => entry && entry.sessionId === sid) || null
    if (alreadyVisible) {
      setTip('这个会话已经在工作区中显示')
      if (alreadyVisible.hostWindowId) bringToFront(alreadyVisible.hostWindowId)
      return ''
    }
    const maxUnits = aiMaxUnits()
    if (everywhere.length >= maxUnits) {
      setTip('已达到本工作区 ' + maxUnits + ' 个可见 AI 单元上限')
      return ''
    }
    const targetWidth = resolveAiPanelWidth(sourceWinId)
    const targetHeight = Math.max(WINDOW_MIN.h, Math.round(Number(source.h) || DEFAULT_WINDOW_SIZE.h))
    const targetId = openIndependentWindow(sourceWinId, null, {
      width: targetWidth,
      height: targetHeight,
      dropPoint,
    })
    if (!targetId) return ''
    panelRuntime.ensureUnitForSession(targetId, sid)
    panelRuntime.showPanel(targetId, 'ai', { sessionId: sid })
    const targetLayout = panelRuntime.layoutOf(targetId)
    if (targetLayout && targetLayout.order.indexOf('files') >= 0) {
      panelRuntime.hidePanel(targetId, 'files')
    }
    if (targetLayout && targetLayout.order.indexOf('preview') >= 0) {
      panelRuntime.hidePanel(targetId, 'preview')
    }
    patchWindow(targetId, { w: targetWidth, h: targetHeight, baseW: 0 })
    panelRuntime.setWindowBaseWidth(targetId, targetWidth)
    panelRuntime.setPanelWidth(targetId, 'ai', targetWidth)
    panelRuntime.applyWindowWidth(targetId, targetWidth)
    panelActions.ensureWindowMin(targetId)
    sessionActions.switchWindowSession(targetId, sid).catch(() => {})
    setTip('已在独立窗口并发打开会话')
    return targetId
  }

  function createSessionDragController() {
    let active = null
    let tipNode = null
    let highlightedEl = null
    let highlightedClass = ''
    let listenersBound = false

    function ensureTipNode() {
      if (typeof document === 'undefined' || !document.body) return null
      if (!tipNode) {
        tipNode = document.createElement('div')
        tipNode.className = 'fm-drop-tip'
        document.body.appendChild(tipNode)
      }
      return tipNode
    }

    function hideSessionTip() {
      if (tipNode) tipNode.style.display = 'none'
    }

    function clearHighlight() {
      if (highlightedEl && highlightedClass && highlightedEl.classList) {
        highlightedEl.classList.remove(highlightedClass)
      }
      highlightedEl = null
      highlightedClass = ''
    }

    function setHighlight(el, className) {
      if (highlightedEl === el && highlightedClass === className) return
      clearHighlight()
      if (el && className && el.classList) {
        el.classList.add(className)
        highlightedEl = el
        highlightedClass = className
      }
    }

    function showSessionTip(x, y, text) {
      const node = ensureTipNode()
      if (!node) return
      node.textContent = text || '松手以独立窗口并发打开'
      node.style.display = 'block'
      const vw = typeof window !== 'undefined' ? window.innerWidth : 1280
      const vh = typeof window !== 'undefined' ? window.innerHeight : 800
      const left = Math.max(8, Math.min(Number(x || 0) + 14, vw - 240))
      const top = Math.max(8, Math.min(Number(y || 0) + 16, vh - 36))
      node.style.left = left + 'px'
      node.style.top = top + 'px'
    }

    function resolveTarget(current, x, y, targetEl, ctrlKey) {
      if (typeof document === 'undefined' || !current) return { kind: 'none' }
      const hitEl =
        (Number.isFinite(x) &&
        Number.isFinite(y) &&
        (x !== 0 || y !== 0) &&
        typeof document.elementFromPoint === 'function'
          ? document.elementFromPoint(x, y)
          : null) || targetEl
      if (hitEl && typeof hitEl.closest === 'function') {
        if (hitEl.closest('.fm-wm')) return { kind: 'none' }
        const trashBtn = hitEl.closest('[data-fm-trash-btn="1"]')
        if (trashBtn) return { kind: 'trash', el: trashBtn, highlightClass: 'fm-session-drop-target' }
        const frame = hitEl.closest('.fm-win')
        if (frame) {
          const targetWinId = frame.getAttribute('data-win-id') || ''
          if (targetWinId === current.winId) return { kind: 'self' }
          const targetWin = rawWindow(targetWinId)
          if (!targetWin) return { kind: 'none' }
          if (targetWin.kind === 'trash' || frame.getAttribute('data-win-kind') === 'trash') {
            return { kind: 'trash', el: frame, highlightClass: 'fm-session-drop-trash' }
          }
          if (current.isToasterTemp) {
            return { kind: 'promote', win: targetWin, el: frame, highlightClass: 'fm-session-drop-target' }
          }
          if (samePath(mountedFolderOfWindow(targetWin.id) || targetWin.path, current.sourcePath)) {
            return { kind: 'same-window', win: targetWin, el: frame, highlightClass: 'fm-session-drop-target' }
          }
          return {
            kind: ctrlKey ? 'copy' : 'move',
            win: targetWin,
            el: frame,
            highlightClass: 'fm-session-drop-target',
          }
        }
      }
      // Blank desktop outside source window: only detach non-sole ordinary tabs.
      const escaped = String(current.winId || '').replace(/"/g, '\\"')
      const sourceFrame = document.querySelector('.fm-win[data-win-id="' + escaped + '"]')
      if (sourceFrame && Number.isFinite(x) && Number.isFinite(y) && (x !== 0 || y !== 0)) {
        const rect = sourceFrame.getBoundingClientRect()
        if (x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom) {
          return { kind: 'self' }
        }
      }
      if (!current.isSole && !current.isToasterTemp) {
        return { kind: 'detach' }
      }
      return { kind: 'none' }
    }

    function executeDrop(current, target, x, y) {
      if (!current || !target) return
      if (target.kind === 'trash') {
        if (current.isToasterTemp) {
          if (sessionTransferClient) {
            sessionTransferClient.showNotice({
              title: '暂不支持将面包机临时会话移入回收站',
              detail: '请点击临时标签右侧 × 关闭查看，或在面包机弹窗管理',
              status: 'blocked',
            })
          }
          return
        }
        if (sessionTransferClient) {
          sessionTransferClient.trashSessions([
            {
              sessionId: current.sessionId,
              title: current.title || current.label,
              workspacePath: current.sourcePath || '',
            },
          ])
        }
        return
      }
      if (target.kind === 'promote' && target.win) {
        if (toasterClient && typeof toasterClient.promoteSession === 'function') {
          toasterClient.promoteSession(
            current.toasterInfo || { sessionId: current.sessionId, title: current.title || current.label },
            target.win,
          )
        }
        return
      }
      if ((target.kind === 'move' || target.kind === 'copy') && target.win && sessionTransferClient) {
        const fn = target.kind === 'copy' ? sessionTransferClient.copySessions : sessionTransferClient.moveSessions
        const targetWsPath = mountedFolderOfWindow(target.win.id) || target.win.path
        fn({
          items: [
            {
              sessionId: current.sessionId,
              title: current.title || current.label,
              sourceWorkspacePath: current.sourcePath || '',
            },
          ],
          targetWin: target.win,
          targetWorkspacePath: targetWsPath,
          targetWorkspaceTitle: target.win.title || baseName(targetWsPath),
          focusTargetWindow: true,
        })
        return
      }
      if (target.kind === 'same-window' && target.win) {
        bringToFront(target.win.id)
        showAiPanel(target.win.id)
        sessionActions.switchWindowSession(target.win.id, current.sessionId).catch(() => {})
        return
      }
      if (target.kind === 'detach') {
        detachSessionTab(current.winId, current.sessionId, { x, y })
      }
    }

    function isSessionDragEvent(event) {
      const types = event && event.dataTransfer && event.dataTransfer.types
      if (!types) return true
      const length = typeof types.length === 'number' ? types.length : 0
      if (length === 0) return true
      if (typeof types.contains === 'function') return types.contains('application/x-fm-session')
      return Array.from(types).includes('application/x-fm-session')
    }

    function onWindowKeyDown(event) {
      if (event && event.key === 'Escape') cleanup()
    }

    function cleanup() {
      if (listenersBound && typeof document !== 'undefined') {
        document.removeEventListener('dragover', onDocDragOver, true)
        document.removeEventListener('drop', onDocDrop, true)
        document.removeEventListener('dragend', onDocDragEnd, true)
        if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
          window.removeEventListener('blur', cleanup)
          window.removeEventListener('keydown', onWindowKeyDown, true)
        }
        listenersBound = false
      }
      clearHighlight()
      hideSessionTip()
      active = null
    }

    function onDocDragOver(event) {
      if (!active || !isSessionDragEvent(event)) return
      active.lastX = Number(event.clientX) || active.lastX
      active.lastY = Number(event.clientY) || active.lastY
      active.lastCtrl = Boolean(event.ctrlKey)
      const target = resolveTarget(active, active.lastX, active.lastY, event.target, active.lastCtrl)
      active.lastTarget = target
      active.outside = target.kind !== 'self' && target.kind !== 'none'
      if (target.kind === 'trash') {
        event.preventDefault()
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
        setHighlight(target.el, target.highlightClass)
        showSessionTip(event.clientX, event.clientY, '松手将会话移入回收站')
      } else if (target.kind === 'promote' && target.win) {
        event.preventDefault()
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
        setHighlight(target.el, target.highlightClass)
        showSessionTip(
          event.clientX,
          event.clientY,
          '松手转正会话到 ' + (target.win.title || baseName(target.win.path)),
        )
      } else if (target.kind === 'move' && target.win) {
        event.preventDefault()
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
        setHighlight(target.el, target.highlightClass)
        showSessionTip(
          event.clientX,
          event.clientY,
          '松手移动会话到 ' + (target.win.title || baseName(target.win.path)),
        )
      } else if (target.kind === 'copy' && target.win) {
        event.preventDefault()
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
        setHighlight(target.el, target.highlightClass)
        showSessionTip(
          event.clientX,
          event.clientY,
          '松手复制会话到 ' + (target.win.title || baseName(target.win.path)),
        )
      } else if (target.kind === 'same-window' && target.win) {
        event.preventDefault()
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
        setHighlight(target.el, target.highlightClass)
        showSessionTip(event.clientX, event.clientY, '松手在该窗口打开会话')
      } else if (target.kind === 'detach') {
        event.preventDefault()
        if (event.dataTransfer) event.dataTransfer.dropEffect = 'move'
        clearHighlight()
        showSessionTip(event.clientX, event.clientY, '松手以独立窗口并发打开')
      } else {
        clearHighlight()
        hideSessionTip()
      }
    }

    function onDocDrop(event) {
      if (!active || active.handled || !isSessionDragEvent(event)) return
      const x = Number(event.clientX) || active.lastX
      const y = Number(event.clientY) || active.lastY
      const ctrlKey = Boolean(event.ctrlKey || active.lastCtrl)
      const target = resolveTarget(active, x, y, event.target, ctrlKey)
      if (target.kind === 'self' || target.kind === 'none') return
      event.preventDefault()
      event.stopPropagation()
      const current = active
      current.handled = true
      cleanup()
      executeDrop(current, target, x, y)
    }

    function onDocDragEnd(event) {
      if (!active) return
      const current = active
      const x = Number(event && event.clientX) || current.lastX
      const y = Number(event && event.clientY) || current.lastY
      const ctrlKey = Boolean((event && event.ctrlKey) || current.lastCtrl)
      const notCancelled = !(
        event &&
        event.dataTransfer &&
        event.dataTransfer.dropEffect === 'none' &&
        !current.outside
      )
      const target =
        current.lastTarget && current.lastTarget.kind !== 'none' && current.lastTarget.kind !== 'self'
          ? current.lastTarget
          : Boolean(x || y)
            ? resolveTarget(current, x, y, null, ctrlKey)
            : { kind: 'none' }
      cleanup()
      if (!current.handled && notCancelled && target.kind !== 'none' && target.kind !== 'self') {
        executeDrop(current, target, x, y)
      }
    }

    function start(info) {
      cleanup()
      if (!info || !info.winId || !info.sessionId) return
      const srcWin = rawWindow(info.winId)
      active = {
        winId: String(info.winId),
        sessionId: String(info.sessionId),
        label: String(info.label || ''),
        title: String(info.title || ''),
        sourcePath: String(info.sourcePath || mountedFolderOfWindow(info.winId) || (srcWin && srcWin.path) || ''),
        isSole: Boolean(info.isSole),
        isToasterTemp: Boolean(info.isToasterTemp),
        toasterInfo: info.toasterInfo || null,
        lastX: Number(info.clientX) || 0,
        lastY: Number(info.clientY) || 0,
        lastCtrl: false,
        lastTarget: { kind: 'self' },
        outside: false,
        handled: false,
      }
      if (typeof document !== 'undefined' && !listenersBound) {
        document.addEventListener('dragover', onDocDragOver, true)
        document.addEventListener('drop', onDocDrop, true)
        document.addEventListener('dragend', onDocDragEnd, true)
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          window.addEventListener('blur', cleanup)
          window.addEventListener('keydown', onWindowKeyDown, true)
        }
        listenersBound = true
      }
    }

    function dispose() {
      cleanup()
      if (tipNode && tipNode.parentNode) tipNode.parentNode.removeChild(tipNode)
      tipNode = null
    }

    return {
      start,
      finish: onDocDragEnd,
      cancel: cleanup,
      isActive: () => Boolean(active),
      dispose,
    }
  }

  const sessionDrag = createSessionDragController()

  function openTrashWindow() {
    const existing = state.windows.find((win) => win.kind === 'trash')
    if (existing) {
      bringToFront(existing.id)
      loadTrash(existing.id)
      return
    }
    const id = nextWindowId()
    const depth = state.windows.length % 6
    const win = {
      id,
      kind: 'trash',
      path: '',
      title: t('trash'),
      x: 120 + depth * 34,
      y: 80 + depth * 26,
      w: 640,
      h: 420,
      openedAt: Date.now(),
      zOrder: nextZOrder(),
      selection: [],
      anchor: null,
      entries: [],
      parent: null,
      error: null,
    }
    patch({ windows: state.windows.concat([win]), focusId: id, menu: null, selection: [], anchor: null })
    panelRuntime.registerWindow(win)
    loadTrash(id)
  }

  /**
   * Close a window. Its AI units disappear with it (tabs/active live per
   * workspace and survive while any window of that workspace remains). The
   * workspace send queue is untouched: queued entries keep their captured
   * session target even when the originating window is gone.
   */
  const closingWindowIds = new Set()
  function finalizeCloseWindow(id) {
    closingWindowIds.delete(id)
    const win = rawWindow(id)
    if (!win) return
    // Closing is not a send: keep whatever is still in the composer.
    if (win.kind !== 'trash') saveWindowDraft(windowView(win))
    const closingUnits = panelRuntime.unitsOfWindow(id)
    for (const unit of closingUnits) {
      polling.stopDirect(unit.id)
      if (unit.ai && unit.ai.following && unit.sessionId && !hasOtherFollowingUnit(unit.sessionId, id)) {
        rpc('sessionStop', { sessionId: unit.sessionId }).catch(() => {})
      }
    }
    polling.stopDirect(id)
    cancelWindowSearch(id)
    const wTimer = watchPingTimers.get(id)
    if (wTimer) {
      clearTimeout(wTimer)
      watchPingTimers.delete(id)
    }
    windowLoadSeq.delete(id)
    bodyNodes.delete(id)
    inputNodes.delete(id)
    clearScrollMemoryForWindow(id)
    panelRuntime.unregisterWindow(id)
    if (prismClient && typeof prismClient.clearWindowState === 'function') {
      prismClient.clearWindowState(id)
    }
    if (state.heldPopover && state.heldPopover.winId === id) {
      flushHeldEditBeforeClose()
    }
    const closingFocused = state.focusId === id
    const closePatch = {
      windows: state.windows.filter((item) => item.id !== id),
      focusId: closingFocused ? 'desktop' : state.focusId,
    }
    if (state.heldPopover && state.heldPopover.winId === id) {
      closePatch.heldPopover = null
    }
    if (state.heldPulseByWindow && Object.prototype.hasOwnProperty.call(state.heldPulseByWindow, id)) {
      const nextPulse = Object.assign({}, state.heldPulseByWindow)
      delete nextPulse[id]
      closePatch.heldPulseByWindow = nextPulse
    }
    if (state.diskSpaceByWin && Object.prototype.hasOwnProperty.call(state.diskSpaceByWin, id)) {
      const nextSpace = Object.assign({}, state.diskSpaceByWin)
      delete nextSpace[id]
      closePatch.diskSpaceByWin = nextSpace
    }
    if (closingFocused) {
      closePatch.selection = surfaceSelection(state, 'desktop').slice()
      closePatch.anchor = surfaceAnchor(state, 'desktop')
    }
    patch(closePatch)
    polling.stopIfIdle()
  }

  function closeWindow(id, opts) {
    const win = rawWindow(id)
    if (!win) return
    const immediate = Boolean(opts && opts.immediate)
    if (
      !immediate &&
      !win.minimized &&
      !state.effectiveReducedMotion &&
      typeof document !== 'undefined' &&
      typeof window !== 'undefined' &&
      typeof requestAnimationFrame === 'function'
    ) {
      const escaped = String(id).replace(/"/g, '\\"')
      const frameEl = document.querySelector('.fm-win[data-win-id="' + escaped + '"]')
      if (frameEl && frameEl.isConnected && typeof frameEl.animate === 'function') {
        if (closingWindowIds.has(id)) return
        closingWindowIds.add(id)
        try {
          frameEl.classList.add('is-flight-animating', 'anim-close')
        } catch {
          /* Best effort. */
        }
        setTimeout(() => finalizeCloseWindow(id), 140)
        return
      }
    }
    finalizeCloseWindow(id)
  }

  function closeTopWindow() {
    const top = topStackedWindow(state.windows)
    if (top) closeWindow(top.id)
  }

  /* ----------------------------------------------------------------- */
  /* per-window AI column                                              */
  /* ----------------------------------------------------------------- */

  function newRequestId() {
    try {
      if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') return globalThis.crypto.randomUUID()
    } catch (error) {
      /* Fall through to a manual id. */
    }
    return 'fm-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10)
  }

  const MAX_TRACKED_SESSION_MAPS = 200
  const SETTLED_SESSION_TTL_MS = 60000
  const settledSessions = new Map()
  let lastSessionRevision = 0

  function capClientMap(map, limit = MAX_TRACKED_SESSION_MAPS) {
    while (map.size > limit) {
      const oldest = map.keys().next().value
      if (oldest === undefined) break
      map.delete(oldest)
    }
  }

  function markSessionSettled(sessionId) {
    const sid = String(sessionId || '')
    if (!sid) return
    const nowMs = Date.now()
    for (const [k, ts] of Array.from(settledSessions.entries())) {
      if (nowMs - ts > SETTLED_SESSION_TTL_MS) settledSessions.delete(k)
    }
    settledSessions.delete(sid)
    settledSessions.set(sid, nowMs)
    capClientMap(settledSessions)
    const next = markSessionRunningInList(state.sessions, sid, false)
    if (next !== state.sessions) patch({ sessions: next })
  }

  function clearSessionSettled(sessionId) {
    const sid = String(sessionId || '')
    if (sid) settledSessions.delete(sid)
  }

  async function loadSessions(options = {}) {
    try {
      const force = Boolean(options && options.force)
      const payload = !force && lastSessionRevision > 0 ? { sinceRevision: lastSessionRevision } : {}
      const value = await rpc('sessionList', payload)
      if (value && value.unchanged === true) {
        if (Number.isFinite(Number(value.revision)) && Number(value.revision) > 0) {
          lastSessionRevision = Number(value.revision)
        }
        if (!state.sessionsReady) patch({ sessionsReady: true })
        return state.sessions || []
      }
      if (value && Number.isFinite(Number(value.revision)) && Number(value.revision) > 0) {
        lastSessionRevision = Number(value.revision)
      }
      const rawItems = value && Array.isArray(value.items) ? value.items : []
      const items = reconcileLoadedSessions(rawItems, settledSessions, Date.now())
      const nextPatch = { sessions: items, sessionsReady: true }
      if (value && Array.isArray(value.sidechatSessionIds)) {
        nextPatch.sidechatSessionIds = value.sidechatSessionIds
      }
      if (value && Array.isArray(value.upstreamSessionIds)) {
        nextPatch.upstreamSessionIds = value.upstreamSessionIds
      }
      patch(nextPatch)
      if (aiReplyNotifier) aiReplyNotifier.observeSessions(items)
      debugLog('session-list', {
        count: items.length,
        sample: items
          .slice(0, 3)
          .map((item) => ({ title: item.title || null, cwd: item.cwd, keys: item.projectionKeys })),
      })
      return items
    } catch (error) {
      debugLog('session-list-error', { message: String((error && error.message) || error) })
      return state.sessions || []
    }
  }

  async function loadWorkspaces() {
    try {
      const value = await rpc('workspaceState')
      const items = value && Array.isArray(value.items) ? value.items : []
      const nextArchived = value && Array.isArray(value.archivedSessionIds) ? value.archivedSessionIds : []
      const nextPinned = value && Array.isArray(value.pinnedSessionIds) ? value.pinnedSessionIds : []
      if (sameWorkspaceProjection(state, items, nextArchived, nextPinned)) {
        if (!state.workspacesReady) patch({ workspacesReady: true })
        return state.workspaces || items
      }
      patch({
        workspaces: items,
        workspacesReady: true,
        archivedIds: nextArchived,
        pinnedIds: nextPinned,
      })
      debugLog('workspace-state', {
        workspaces: items.length,
        archived: (state.archivedIds || []).length,
        pinned: (state.pinnedIds || []).length,
      })
      return items
    } catch (error) {
      debugLog('workspace-list-error', { message: String((error && error.message) || error) })
      return state.workspaces || []
    }
  }

  /** Jump to a workspace's folder: focus its window, or open one. */
  /** Sandbox knobs shown the way the harness composer names them. */
  const SANDBOX_LABELS = {
    'read-only': '只读',
    'workspace-write': '工作区修改',
    'danger-full-access': '完全权限',
  }
  const SANDBOX_ORDER = ['read-only', 'workspace-write', 'danger-full-access']

  /** Display text may be a plain string or a localized map. */
  const localizedText = createLocalizedText(() => {
    try {
      const localeService = clientCtx ? clientCtx.get('locale') : null
      const snapshot = localeService ? localeService.getLocale() : null
      return String((snapshot && (snapshot.id || snapshot.locale)) || '')
    } catch (error) {
      return ''
    }
  })

  /** Map an AI unit id to its host window view (references are window-level). */
  function referenceWindow(id) {
    const scSid = parseSidechatTargetId(id)
    if (scSid) return sidechatFloatView(scSid)
    const found = panelRuntime.unitOf(id)
    const win = rawWindow(found ? found.windowId : id)
    return win ? windowView(win) : null
  }

  const references = createReferences({
    windowById: referenceWindow,
    patchWindowAi,
    resetWindowAi,
    baseName,
    samePath,
    onReferencesChanged: (id) => syncWindowDraft(id),
    isAiPanelVisible: (id) => {
      if (parseSidechatTargetId(id)) return true
      const found = panelRuntime.unitOf(id)
      const winId = found ? found.windowId : id
      const mw = panelRuntime.stateWindow(winId)
      return Boolean(mw && mw.panels && mw.panels.ai && !mw.panels.ai.hidden)
    },
    isNewSessionMode: (id) => {
      if (parseSidechatTargetId(id)) return false
      const found = panelRuntime.unitOf(id)
      return panelRuntime.isNewSessionMode(found ? found.windowId : id)
    },
  })

  function syncSubfolderAutoReference(winId, options) {
    const win = rawWindow(winId)
    if (!win || win.kind === 'trash' || !win.path) return
    const mounted = resolveMountedWorkspacePath(win.path)
    const inPlainSubfolder = Boolean(mounted && !samePath(win.path, mounted))
    const comp = win.composer || emptyComposer()
    const prevAuto = String(comp.autoFolderRef || '')
    const prevDismissed = String(comp.dismissedAutoFolderRef || '')
    const existingRefs = Array.isArray(comp.references) ? comp.references : []
    const resetDismissed = Boolean(options && (options.forceNew === true || options.resetDismissed === true))
    const strippedRefs = prevAuto
      ? existingRefs.filter((item) => item && !samePath(item.path, prevAuto))
      : existingRefs.slice()

    if (!inPlainSubfolder) {
      if (prevAuto || prevDismissed) {
        patchWindowAi(winId, { references: strippedRefs, autoFolderRef: '', dismissedAutoFolderRef: '' })
      }
      return
    }

    if (!resetDismissed && prevDismissed && samePath(prevDismissed, win.path)) {
      if (prevAuto) {
        patchWindowAi(winId, { references: strippedRefs, autoFolderRef: '' })
      }
      return
    }

    const nextRefs = strippedRefs.some((item) => item && samePath(item.path, win.path))
      ? strippedRefs
      : strippedRefs.concat([{ path: win.path, name: baseName(win.path) }])
    if (
      !samePath(prevAuto, win.path) ||
      Boolean(prevDismissed) ||
      nextRefs.length !== existingRefs.length ||
      !existingRefs.some((item) => item && samePath(item.path, win.path))
    ) {
      patchWindowAi(winId, { references: nextRefs, autoFolderRef: win.path, dismissedAutoFolderRef: '' })
    }
  }

  const aiOptions = createAiOptions({
    getState: () => state,
    patch,
    patchWindowAi,
    rpc,
    windowById,
    localizedText,
    debugLog,
    setTip,
    describeError,
    getConvCache: () => convCache,
    sandboxOrder: SANDBOX_ORDER,
    sandboxLabels: SANDBOX_LABELS,
  })

  function focusOrOpenPath(path) {
    if (!path) return ''
    const existing = state.windows.find((win) => win.kind !== 'trash' && samePath(win.path, path))
    if (existing) {
      bringToFront(existing.id)
      return existing.id
    }
    return openWindow(path)
  }

  /**
   * Show only the AI panel (when enabled), centered horizontally at full
   * available height and half of the maximized width.
   */
  function ensureCenteredAiOnlyLayout(winId, sessionId) {
    const win = rawWindow(winId)
    if (!win) return
    const aiAllowed = !state.info || state.info.ai !== false
    if (aiAllowed) {
      const mw = panelRuntime.stateWindow(winId)
      if (mw && mw.panels.ai && mw.panels.ai.hidden) {
        panelRuntime.showPanel(winId, 'ai', {
          sessionId: sessionId || panelRuntime.activeSessionOf(winId),
        })
      }
      const afterShow = panelRuntime.stateWindow(winId)
      if (afterShow && afterShow.panels.ai && !afterShow.panels.ai.hidden) {
        if (afterShow.panels.files && !afterShow.panels.files.hidden) {
          panelRuntime.hidePanel(winId, 'files')
        }
        if (afterShow.panels.preview && !afterShow.panels.preview.hidden) {
          panelRuntime.hidePanel(winId, 'preview')
        }
      }
    }
    const canvas = document.querySelector('.fm-canvas')
    const width = canvas && canvas.clientWidth > 0 ? canvas.clientWidth : window.innerWidth
    const height = canvas && canvas.clientHeight > 0 ? canvas.clientHeight : window.innerHeight
    const minW = panelRuntime.minWindowWidth(winId)
    const bounds = centeredHalfWidthBounds(width, height, minW)
    patchWindow(
      winId,
      Object.assign(
        {
          maximized: false,
          restore: null,
          panelGrow: null,
          panelShift: null,
          sizeEpoch: (Number(win.sizeEpoch) || 0) + 1,
        },
        bounds,
      ),
    )
    panelRuntime.setWindowBaseWidth(winId, bounds.w)
    panelRuntime.applyWindowWidth(winId, bounds.w)
  }

  function focusOrOpenWorkspaceSession(path, sessionId, opts = null) {
    if (!path) return
    if (!state.active) openDesktop()
    const ex = state.windows.find((w) => w.kind !== 'trash' && samePath(w.path, path))
    const winId = ex ? (bringToFront(ex.id), ex.id) : openWindow(path, { skipAttachSession: !!sessionId })
    if (!winId) return
    ensureCenteredAiOnlyLayout(winId, sessionId)
    if (!sessionId) return
    const k = String(winId),
      sid = String(sessionId),
      t = +opts?.targetTurn | 0,
      s = +opts?.targetSeq | 0,
      has = t > 0 || s > 0
    if (has) {
      clearTurnJump(k)
      pendingTurnJumps.set(k, { sid, t, s, exp: !!opts?.expandToFull, timer: setTimeout(() => clearTurnJump(k), 5000) })
    }
    sessionActions.switchWindowSession(winId, sessionId).then(
      () => has && flushTurnJump(k, sid),
      () => has && clearTurnJump(k),
    )
  }

  function focusOrOpenReplySession(path, sessionId) {
    if (!path) return
    if (state.managerOpen) closeWorkspaceManager()
    if (!state.active) openDesktop()
    const existing = state.windows.find(
      (win) => win && win.kind !== 'trash' && (samePath(win.path, path) || isPathUnder(path, win.path)),
    )
    if (existing) {
      bringToFront(existing.id)
      showAiPanel(existing.id)
      if (sessionId) sessionActions.switchWindowSession(existing.id, sessionId).catch(() => {})
      return
    }
    const winId = openWindow(path, { skipAttachSession: Boolean(sessionId) })
    if (!winId) return
    ensureCenteredAiOnlyLayout(winId, sessionId)
    if (sessionId) sessionActions.switchWindowSession(winId, sessionId).catch(() => {})
  }

  async function locateOutputsInFilesView(outputDir, outputPaths) {
    const targetDir = String(outputDir || '').trim()
    if (!targetDir) return
    if (state.managerOpen) closeWorkspaceManager()
    if (!state.active) openDesktop()
    const paths = (Array.isArray(outputPaths) ? outputPaths : []).map((p) => String(p || '').trim()).filter(Boolean)
    const existing = state.windows.find((win) => win && win.kind !== 'trash' && samePath(win.path, targetDir)) || null
    let winId = existing ? existing.id : ''
    if (existing) {
      bringToFront(winId)
      const mw = panelRuntime.stateWindow(winId)
      if (mw && mw.panels && mw.panels.files && mw.panels.files.hidden) {
        panelRuntime.showPanel(winId, 'files')
      }
    } else {
      winId = openWindow(targetDir, { skipLoad: true, skipAttachSession: true })
      if (!winId) return
      bringToFront(winId)
    }
    await loadWindow(winId, targetDir, { suppressAutoPrism: true })
    const loaded = rawWindow(winId)
    const entries = loaded && Array.isArray(loaded.entries) ? loaded.entries : []
    const matched = []
    for (const p of paths) {
      const hit = entries.find((e) => e && samePath(e.path, p))
      if (hit) matched.push(hit.path)
    }
    if (matched.length > 0) {
      selection.setSelection(matched, matched[0], winId)
      if (typeof document !== 'undefined' && typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => {
          const winEl = document.querySelector(`[data-win-id="${winId}"]`)
          const selEl = winEl ? winEl.querySelector('.fm-sel') : null
          if (selEl && typeof selEl.scrollIntoView === 'function') {
            selEl.scrollIntoView({ block: 'nearest', inline: 'nearest' })
          }
        })
      }
    }
  }

  aiReplyNotifier = createAiReplyNotifier({
    getState: () => state,
    patch,
    rpc: (...args) => rpc(...args),
    notificationCenter,
    getViewedSessionIds: () =>
      collectViewedSessionIds({
        state,
        panelRuntime,
        previewSessionId: wmPreviewSessionId,
      }),
    onOpenSession: (ws, sid) => {
      if (ws && ws.path) focusOrOpenReplySession(ws.path, sid)
      else if (sid) openSessionInHost(sid)
    },
  })

  function openFileDirectly(filePath) {
    if (!filePath) return
    rpc('openFile', { path: filePath }).catch((error) => {
      setTip(describeError(error))
    })
  }

  const convCache = createConvCache({
    rpc,
    createConversation,
    applyFrame,
  })

  function isWorkspaceMemberSession(sessionId) {
    if (!sessionId) return false
    for (const ws of state.workspaces || []) {
      if (ws && Array.isArray(ws.sessionIds) && ws.sessionIds.includes(sessionId)) return true
    }
    return false
  }

  /**
   * Subagent sessions are not ordinary conversations: native subagents carry
   * `origin === 'subagent'` or bare UUID ids without workspace membership,
   * while ordinary sessions are `session-<uuid>` (or explicitly listed in a
   * workspace's `sessionIds`, e.g. forked/imported sessions).
   */
  function isSubagentSession(item) {
    const id = String((item && item.sessionId) || '')
    if (!id) return true
    if (item.origin === 'subagent') return true
    // Native DSH 0.3.0+ side conversations (`origin: 'side'`) are not sidebar/tab
    // rows; rewind forks (`origin: 'rewind'`) ARE ordinary sidebar sessions.
    if (item.origin === 'side') return true
    if (item.origin === 'rewind') {
      return item.blank === true && !item.title
    }
    if (item.workspaceMember === true || isWorkspaceMemberSession(id)) {
      if (item.blank === true && !item.title) return true
      return false
    }
    if (item.parentSessionId) return true
    if (!/^session-/.test(id)) return true
    // Runs left behind by subagents carry no title, so their tab label falls back
    // to "MM-DD HH:MM"; a blank, untitled session is never one of ours.
    if (item.blank === true && !item.title) return true
    return false
  }

  /**
   * Notify Native DSH's client-side session store (`ctx.get('sessions').refresh()`)
   * after persistence-level session mutations (Move / Copy / Promote / Trash /
   * Restore / Purge), matching `@deepseek-ai/dsh-deepseek-chat-import` so the
   * native sidebar updates immediately without a page reload.
   */
  function refreshNativeHostSessions() {
    if (!clientCtx || typeof clientCtx.get !== 'function') return
    const tryRefresh = (service, name) => {
      if (!service || typeof service !== 'object') return false
      for (const method of ['refresh', 'refreshList', 'reload']) {
        if (typeof service[method] === 'function') {
          try {
            Promise.resolve(service[method]()).catch(() => {})
            debugLog('native-sessions-refresh', { service: name, method })
            return true
          } catch {
            /* best effort */
          }
        }
      }
      return false
    }
    try {
      const nativeSessions = clientCtx.get('sessions')
      if (tryRefresh(nativeSessions, 'sessions')) return
    } catch {
      /* optional host service */
    }
    try {
      const uiSession = clientCtx.get('uiSession')
      if (uiSession) {
        if (tryRefresh(uiSession, 'uiSession')) return
        if (uiSession.sessions) tryRefresh(uiSession.sessions, 'uiSession.sessions')
      }
    } catch {
      /* optional host service */
    }
  }

  const sessionMeta = createSessionMeta({
    getState: () => state,
    samePath,
    isSubagentSession,
  })

  // Per-session composer drafts. One shared instance for the composer (saves
  // on input) and the session actions (restores on switch/navigation);
  // localStorage failures are silent by contract.
  const drafts = createDrafts()

  /**
   * Resolve the persistent draft storage key for `winId`:
   * - bound session -> `session:<sessionId>`
   * - explicit `+` new-session mode inside a registered workspace -> `new-session:<workspacePath>`
   * - cold-start / session-less plain folder -> `''` (never persisted)
   */
  function draftKeyOfWindow(winId, winOverride) {
    const scSid = parseSidechatTargetId(winId)
    if (scSid) return draftKey({ sessionId: scSid })
    const foundUnit = panelRuntime.unitOf(winId)
    const hostId = foundUnit ? foundUnit.windowId : winId
    const rawWin = rawWindow(hostId) || winOverride
    if (!rawWin || rawWin.kind === 'trash') return ''
    const isNew = panelRuntime.isNewSessionMode(hostId)
    const mw = panelRuntime.stateWindow(hostId)
    const activeSid = isNew
      ? ''
      : String(
          panelRuntime.activeSessionOf(hostId) ||
            (activeUnitOf(hostId) && activeUnitOf(hostId).sessionId) ||
            (winOverride && aiOfWindow(winOverride) && aiOfWindow(winOverride).sessionId) ||
            '',
        )
    if (activeSid) return draftKey({ sessionId: activeSid })
    if (isNew) {
      const mountedWs = resolveMountedWorkspacePath((mw && mw.workspacePath) || rawWin.path || '')
      return mountedWs ? draftKey({ newSession: true, workspacePath: mountedWs }) : ''
    }
    return ''
  }

  /** File the window's composer under the key it currently belongs to (no-op for cold-start folders). */
  function saveWindowDraft(win) {
    if (!win || !aiOfWindow(win)) return
    const key = draftKeyOfWindow(win.id, win)
    if (!key) return
    const snapshot = draftSnapshot(win)
    if (isBlankDraft(snapshot)) return
    drafts.save(key, snapshot)
  }

  /** Sync live composer state (including clearing when now blank) for reference edits. */
  function syncWindowDraft(id) {
    const win = referenceWindow(id)
    if (!win || !aiOfWindow(win)) return false
    const key = draftKeyOfWindow(win.id, win)
    if (!key) return false
    return drafts.save(key, draftSnapshot(win))
  }

  /**
   * Decide and apply draft/composer transitions BEFORE a window's path changes
   * (before `panelRuntime.reconcile()` drops the previous workspace's AI units).
   *
   * - Cold-start / session-less window: never persists to storage; keeps text,
   *   manual reference chips and attachments across directory/tab switches so
   *   files can be gathered from multiple folders until sent or window closed.
   * - Bound session or registered workspace `+` mode staying inside the same
   *   workspace (subfolder navigation): preserves text, manual chips and attachments.
   * - Leaving a workspace (or switching workspaces): saves the outgoing session
   *   or `+` draft first, then clears the composer so nothing leaks into the new
   *   directory or wipes sibling windows.
   */
  function prepareComposerForPathChange(winId, nextPath) {
    const rawWin = rawWindow(winId)
    if (!rawWin || rawWin.kind === 'trash' || !nextPath || samePath(rawWin.path, nextPath)) {
      return { clearComposer: false, windowPatch: null }
    }
    const mw = panelRuntime.stateWindow(winId)
    const oldWsPath = (mw && mw.workspacePath) || resolveMountedWorkspacePath(rawWin.path) || ''
    const oldRegisteredWs = oldWsPath ? resolveMountedWorkspacePath(oldWsPath) : ''
    const newRegisteredWs = resolveMountedWorkspacePath(nextPath) || ''
    const wasNewSession = panelRuntime.isNewSessionMode(winId)
    const currentSession = wasNewSession
      ? ''
      : String(panelRuntime.activeSessionOf(winId) || (activeUnitOf(winId) && activeUnitOf(winId).sessionId) || '')
    const hasWorkspaceOwner = Boolean(currentSession) || Boolean(wasNewSession && oldRegisteredWs)
    const stayingInSameWorkspace = Boolean(
      oldRegisteredWs && newRegisteredWs && samePath(oldRegisteredWs, newRegisteredWs),
    )
    if (!hasWorkspaceOwner || stayingInSameWorkspace) {
      const comp = rawWin.composer || null
      if (comp && (comp.mentions || comp.slash)) {
        return {
          clearComposer: false,
          windowPatch: {
            composer: Object.assign({}, comp, { mentions: null, slash: null, slashCaret: -1 }),
          },
        }
      }
      return { clearComposer: false, windowPatch: null }
    }
    const outgoingKey = currentSession
      ? draftKey({ sessionId: currentSession })
      : draftKey({ newSession: true, workspacePath: oldRegisteredWs })
    if (outgoingKey) {
      const view = windowView(rawWin)
      const snapshot = draftSnapshot(view)
      if (!isBlankDraft(snapshot)) drafts.save(outgoingKey, snapshot)
    }
    return {
      clearComposer: true,
      windowPatch: {
        input: '',
        composer: emptyComposer(),
      },
    }
  }

  function resetWindowAi(id) {
    const win = windowById(id)
    if (!win || !aiOfWindow(win)) return
    const wasNewSession = panelRuntime.isNewSessionMode(id)
    const hadSession = Boolean(!wasNewSession && aiOfWindow(win).sessionId)
    // Dropping the binding re-keys the composer: file the text under the
    // session (or workspace `+`) it belonged to before clearing newSessionMode.
    if (hadSession || wasNewSession) saveWindowDraft(win)
    panelRuntime.setNewSessionMode(id, false)
    if (
      aiOfWindow(win).following &&
      aiOfWindow(win).sessionId &&
      !hasOtherFollowingUnit(aiOfWindow(win).sessionId, id)
    ) {
      rpc('sessionStop', { sessionId: aiOfWindow(win).sessionId }).catch(() => {})
    }
    // Session view: reuse the canonical defaults for the fields this reset
    // owns (panelState's AI model is frozen) instead of restating their
    // values here. `folderPath` re-binds the view to the window's folder and
    // `resumed` stays in the model even though a reset means "not resumed".
    const defaults = emptyAiState()
    const sessionPatch = {
      active: false,
      sessionId: null,
      workspaceId: defaults.workspaceId,
      following: defaults.following,
      cursor: defaults.cursor,
      conv: defaults.conv,
      busy: defaults.busy,
      error: defaults.error,
      idleRounds: defaults.idleRounds,
      pendingInput: defaults.pendingInput,
      folderPath: mountedFolderOfWindow(id) || win.path,
      resumed: false,
    }
    patchWindowAi(
      id,
      Object.assign(
        sessionPatch,
        {
          // Image chips hold live upload state for one Session only; a reset
          // drops them with the draft they belonged to.
          attachments: [],
          // The `@` and `/` menus belong to the composer that was just unbound.
          mentions: null,
          slash: null,
          slashCatalog: null,
          slashCaret: -1,
          slashSeq: 0,
          slashPending: '',
          slashNotified: false,
        },
        hadSession || wasNewSession ? { references: [], autoFolderRef: '', dismissedAutoFolderRef: '' } : {},
      ),
    )
    // The composer belongs to the session: the saved draft is restorable
    // when it is picked again, but the new-session state starts empty.
    if (hadSession || wasNewSession) patchWindow(id, { input: '' })
  }

  // Last known conversations, most-recently-used first, so re-opening a tab
  // paints instantly without keeping every session alive forever.

  const polling = createPolling({
    getState: () => state,
    getClientCtx: () => clientCtx,
    rpc,
    windowById,
    patchWindow,
    patchWindowAi,
    applyEvent,
    applyFrame,
    createConversation,
    convCache,
    syncSessionOptions: aiOptions.syncSessionOptions,
    scrollFlowToEnd: viewState.scrollToEnd,
    hasSavedUnpinnedScroll: (targetId, sessionId) => {
      if (!targetId || !sessionId || !viewState || !viewState.scrollMemory) return false
      const saved = viewState.scrollMemory.get('ai|' + targetId + '|' + String(sessionId))
      return Boolean(saved && typeof saved === 'object' && !saved.pinned && Number.isFinite(Number(saved.top)))
    },
    loadSessions,
    loadWorkspaces,
    describeError,
    onTurnEnd: (sessionId) => {
      completeQueueTurn(sessionId)
      markSessionSettled(sessionId)
      handleHeldTurnEnd(sessionId)
    },
  })

  const sessionActions = createSessionActions({
    getState: () => state,
    rpc,
    getTurnSummaryClient: () => turnSummaryClient,
    windowById,
    patchWindow,
    patchWindowAi,
    createConversation,
    applyEvent,
    convCache,
    polling,
    viewState,
    sessionMeta,
    samePath,
    loadSessions,
    loadWorkspaces,
    isDeletedWorkspacePath: workspaceActions.isDeletedPath,
    debugLog,
    describeError,
    setTip,
    resetWindowAi,
    flowNodes,
    drafts,
    isRegisteredWorkspace: (targetPath) => Boolean(resolveMountedWorkspacePath(targetPath)),
    runtime: panelRuntime,
    showAiPanel,
    activeSessionOf: (winId) => panelRuntime.activeSessionOf(winId),
    unitForSession: (winId, sessionId) => panelRuntime.unitForSession(winId, sessionId),
    hasOtherFollowingUnit,
    siblingWindowsOnSession,
    siblingUnitAi,
    windowOrder,
    applySyncedComposer,
    resolveInitialOptions: aiOptions.resolveInitialOptions,
    onSessionSettled: (sessionId) => markSessionSettled(sessionId),
    onNewSession: (winId) => syncSubfolderAutoReference(winId, { forceNew: true }),
    onSessionSwitched: (winId) => syncSubfolderAutoReference(winId, { resetDismissed: true }),
  })

  /**
   * The only AI write path.
   *
   *  * a unit id is a direct canonical unit view write (AiUnitView, polling);
   *  * a window id is the window-level composer/session API used by
   *    composer.js / session-actions.js / options.js. Composer-only fields go
   *    to `win.composer`; session fields go to the canonical unit that the
   *    window now shows (rebinding the primary unit when the workspace active
   *    session changed — the tab-click rule);
   *  * `active` maps to showing/hiding the canonical AI panel;
   *  * a `sessionId` write also makes that session the workspace active one.
   */
  const SESSION_SYNC_KEYS = new Set([
    'conv',
    'cursor',
    'busy',
    'sending',
    'loading',
    'error',
    'pending',
    'queue',
    'queueSessionId',
    'pendingInput',
    'nativePending',
    'model',
    'effort',
    'permission',
    'optionsSynced',
    'permissionSynced',
    'direct',
    'directState',
    'directError',
  ])

  function mirrorSessionPatchToPeers(sourceUnitId, sessionId, patchObj) {
    if (mirroringAi || !sessionId || !patchObj || typeof patchObj !== 'object') return
    const syncPatch = {}
    for (const k of Object.keys(patchObj)) {
      if (SESSION_SYNC_KEYS.has(k)) syncPatch[k] = patchObj[k]
    }
    if (Object.keys(syncPatch).length === 0) return
    mirroringAi = true
    try {
      for (const other of panelRuntime.allAiUnits()) {
        if (!other || other.id === sourceUnitId || String(other.sessionId || '') !== sessionId) continue
        panelRuntime.patchAiUnit(other.id, syncPatch)
      }
    } finally {
      mirroringAi = false
    }
  }

  function patchWindowAi(id, patchAi) {
    if (!patchAi || typeof patchAi !== 'object') return
    const scSid = parseSidechatTargetId(id)
    if (scSid) {
      patchSidechatFloat(scSid, (f) => {
        const nextAi = Object.assign({}, f.ai || {}, patchAi)
        const nextBusy = typeof patchAi.busy === 'boolean' ? patchAi.busy : f.busy
        return Object.assign({}, f, { busy: nextBusy, ai: nextAi })
      })
      return
    }
    const foundUnit = panelRuntime.unitOf(id)
    if (foundUnit) {
      const unitSid = Object.prototype.hasOwnProperty.call(patchAi, 'sessionId')
        ? String(patchAi.sessionId || '')
        : String(foundUnit.unit.sessionId || '')
      if (patchAi.busy === true && unitSid) clearSessionSettled(unitSid)
      panelRuntime.patchAiUnit(foundUnit.unit.id, patchAi)
      mirrorSessionPatchToPeers(foundUnit.unit.id, unitSid, patchAi)
      return
    }
    const win = rawWindow(id)
    if (!win) return
    // Services (and the test seam) may write AI view state before any session
    // exists: make sure the window owns a session-less draft unit.
    if (!activeUnitOf(id)) {
      const ensured = panelRuntime.ensureUnitForSession(id, '')
      void ensured
    }
    const patch = Object.assign({}, patchAi)
    const active = patch.active
    delete patch.active
    const composerPatch = {}
    const sessionPatch = {}
    for (const key of Object.keys(patch)) {
      if (COMPOSER_KEYS.has(key)) composerPatch[key] = patch[key]
      else sessionPatch[key] = patch[key]
    }
    if (Object.keys(composerPatch).length > 0) {
      patchWindow(id, { composer: Object.assign({}, win.composer || emptyComposer(), composerPatch) })
    }
    const hasSession = Object.prototype.hasOwnProperty.call(sessionPatch, 'sessionId')
    const sessionId = hasSession ? (sessionPatch.sessionId ? String(sessionPatch.sessionId) : '') : ''
    if (hasSession && markdownView) {
      const previous = panelRuntime.activeSessionOf(id) || ''
      if (previous && previous !== sessionId && !hasOtherFollowingUnit(previous, id)) {
        try {
          markdownView.resetMarkdownCache(previous)
        } catch (error) {
          /* Markdown cache reset is best effort. */
        }
      }
    }
    let unit = null
    if (hasSession) {
      if (sessionId) {
        const ensured = panelRuntime.ensureUnitForSession(id, sessionId)
        unit = ensured && ensured.unit
        panelRuntime.setWindowActiveSession(id, sessionId)
      } else {
        // Unbind: keep the primary unit (canvas/panel state) but drop its
        // session view. Tabs and other windows on that session stay untouched.
        unit = activeUnitOf(id)
        if (unit) {
          const cleared = Object.assign(emptyAiState(), sessionPatch, {
            sessionId: '',
            folderPath: mountedFolderOfWindow(id) || win.path,
          })
          delete cleared.active
          panelRuntime.setUnitSessionView(unit.id, '', cleared)
          unit = panelRuntime.unitOf(unit.id) ? panelRuntime.unitOf(unit.id).unit : unit
        }
        if (panelRuntime.activeSessionOf(id)) panelRuntime.setWindowActiveSession(id, '')
      }
    } else {
      unit = activeUnitOf(id)
    }
    if (unit) {
      const rest = Object.assign({}, sessionPatch)
      if (hasSession) delete rest.sessionId
      if (rest.busy === true && unit.sessionId) clearSessionSettled(unit.sessionId)
      if (Object.keys(rest).length > 0) {
        panelRuntime.patchAiUnit(unit.id, rest)
        mirrorSessionPatchToPeers(unit.id, String(unit.sessionId || ''), rest)
      }
    }
    if (
      Object.prototype.hasOwnProperty.call(composerPatch, 'references') ||
      Object.prototype.hasOwnProperty.call(composerPatch, 'attachments') ||
      Object.prototype.hasOwnProperty.call(sessionPatch, 'sendMode')
    ) {
      const syncChanges = {}
      if (Object.prototype.hasOwnProperty.call(composerPatch, 'references'))
        syncChanges.references = composerPatch.references
      if (Object.prototype.hasOwnProperty.call(composerPatch, 'attachments'))
        syncChanges.attachments = composerPatch.attachments
      if (Object.prototype.hasOwnProperty.call(sessionPatch, 'sendMode')) syncChanges.sendMode = sessionPatch.sendMode
      syncComposerToSiblings(id, syncChanges)
    }
    if (active === true) showAiPanel(id)
    if (active === false && hasSession && !sessionId) {
      const layout = panelRuntime.layoutOf(id)
      if (layout && layout.order.indexOf('ai') >= 0 && layout.order.length > 1) {
        panelRuntime.hidePanel(id, 'ai')
        const winNow = rawWindow(id)
        if (winNow) panelRuntime.applyWindowWidth(id, winNow.w)
      }
    }
  }

  /*
   * Native pending-interaction mirror.
   *
   * Approvals/questions are owned by the native UI in this Host composition:
   * same-page `ui-user-questions` / `ui-approval` hold the Cordis waterfall.
   * The AI panel therefore reads the native
   * `uiSession.sessionStatus.pendingInteraction` carrier and renders the same
   * PendingApproval / PendingQuestion object; submitting calls the carrier's
   * public `answer()`, never a second waterfall seat.
   */
  let nativePendingTimer = 0
  const pendingFirstSeen = new Map()

  function nativeUiSession() {
    try {
      return clientCtx ? clientCtx.get('uiSession') : null
    } catch (error) {
      return null
    }
  }

  function nativePendingKind(pending) {
    if (!pending || typeof pending !== 'object') return ''
    if (pending.kind === 'approval' || pending.kind === 'question' || pending.kind === 'plan-review') {
      return pending.kind
    }
    return ''
  }

  const pendingResumeInflight = new Set()

  function syncNativePending() {
    const pendingSource = readNativePendingSource(clientCtx)
    if (!pendingSource) return
    const { map: statuses, extractPending } = pendingSource
    const nowMs = Date.now()
    const nextGlobal = []
    const activeGlobalKeys = new Set()
    const hiddenSessionSet = new Set(
      (Array.isArray(state.sidechatSessionIds) ? state.sidechatSessionIds : []).concat(
        (Array.isArray(state.sidechatFloats) ? state.sidechatFloats : []).map((f) => f && f.sessionId).filter(Boolean),
        Array.isArray(state.upstreamSessionIds) ? state.upstreamSessionIds : [],
        (Array.isArray(state.upstreamFloats) ? state.upstreamFloats : [])
          .map((f) => f && f.board && f.board.agentSessionId)
          .filter(Boolean),
      ),
    )
    const iterable =
      typeof statuses.entries === 'function'
        ? statuses.entries()
        : typeof statuses[Symbol.iterator] === 'function'
          ? statuses
          : []
    for (const pair of iterable) {
      if (!Array.isArray(pair) || pair.length < 2) continue
      const sid = String(pair[0] || '')
      if (hiddenSessionSet.has(sid)) continue
      const pending = extractPending(pair[1])
      const kind = nativePendingKind(pending)
      const snapshot = pending && typeof pending.getSnapshot === 'function' ? pending.getSnapshot() : null
      const usable = Boolean(kind) && pending.answerable !== false && !(snapshot && snapshot.closed === true)
      if (!usable) continue
      const key = String(pending.key || kind || '')
      const itemKey = sid + '|' + key
      let firstSeenAt = pendingFirstSeen.get(itemKey)
      if (!firstSeenAt) {
        firstSeenAt = nowMs
        pendingFirstSeen.set(itemKey, firstSeenAt)
        capClientMap(pendingFirstSeen)
      }
      activeGlobalKeys.add(itemKey)
      nextGlobal.push({
        sessionId: sid,
        key,
        kind,
        carrier: pending,
        firstSeenAt,
      })
    }
    for (const existingKey of Array.from(pendingFirstSeen.keys())) {
      if (!activeGlobalKeys.has(existingKey)) pendingFirstSeen.delete(existingKey)
    }
    const prevGlobal = Array.isArray(state.globalNativePending) ? state.globalNativePending : []
    const globalChanged =
      prevGlobal.length !== nextGlobal.length ||
      nextGlobal.some(
        (item, idx) =>
          prevGlobal[idx].sessionId !== item.sessionId ||
          prevGlobal[idx].key !== item.key ||
          prevGlobal[idx].kind !== item.kind ||
          prevGlobal[idx].carrier !== item.carrier,
      )
    if (globalChanged) {
      patch({ globalNativePending: nextGlobal })
      aiInteractionHistory.observePending(
        mergePendingInboxItems({
          nativeEntries: nextGlobal,
          hostItems: [],
          workspaces: state.workspaces || [],
          sessions: state.sessions || [],
        }),
      )
    }
    for (const unit of panelRuntime.allAiUnits()) {
      const sessionId = String(unit.sessionId || '')
      const status = sessionId ? statuses.get(sessionId) : null
      const pending = extractPending(status)
      const kind = nativePendingKind(pending)
      const snapshot = pending && typeof pending.getSnapshot === 'function' ? pending.getSnapshot() : null
      const usable = Boolean(kind) && pending.answerable !== false && !(snapshot && snapshot.closed === true)
      const next = usable ? pending : null
      if (next === (unit.ai && unit.ai.nativePending)) continue
      const wasNativePending = Boolean(unit.ai && unit.ai.nativePending)
      panelRuntime.patchAiUnit(unit.id, { nativePending: next })
      // Answering a native approval/question starts the next Host turn while
      // the panel's poll timer may already have stopped on pendingInput.
      // Re-arm the unit's direct follow so the reply streams in immediately.
      if (wasNativePending && !next && sessionId) {
        const resumeKey = unit.id + ':' + sessionId
        if (pendingResumeInflight.has(resumeKey)) continue
        pendingResumeInflight.add(resumeKey)
        const unitId = unit.id
        const expectedSessionId = sessionId
        Promise.resolve(rpc('sessionState', { sessionId: expectedSessionId }))
          .then(async (snap) => {
            const found = typeof panelRuntime.unitOf === 'function' ? panelRuntime.unitOf(unitId) : null
            const liveUnit = found && found.unit ? found.unit : found
            if (!liveUnit || String(liveUnit.sessionId || '') !== expectedSessionId) return
            if (liveUnit.ai && liveUnit.ai.nativePending) return
            if (snap && snap.running === true) {
              if (liveUnit.ai && liveUnit.ai.direct === true) {
                panelRuntime.patchAiUnit(unitId, { busy: true, pendingInput: [], idleRounds: 0 })
                return
              }
              return sessionActions.followUnit(unitId, { resume: true })
            }
            panelRuntime.patchAiUnit(unitId, { busy: false, pendingInput: [], idleRounds: 0 })
            if (!liveUnit.ai || liveUnit.ai.direct !== true) {
              await polling.drain(unitId)
              const afterFound = typeof panelRuntime.unitOf === 'function' ? panelRuntime.unitOf(unitId) : null
              const afterUnit = afterFound && afterFound.unit ? afterFound.unit : afterFound
              if (
                afterUnit &&
                String(afterUnit.sessionId || '') === expectedSessionId &&
                afterUnit.ai &&
                afterUnit.ai.conv &&
                Number(afterUnit.ai.conv.openTurn) > 0
              ) {
                await rpc('sessionFollow', { sessionId: expectedSessionId, activate: false }).catch(() => {})
                await polling.drain(unitId)
              }
            }
          })
          .catch((error) => {
            trace('native-pending-resume-failed', {
              message: String((error && error.message) || error),
            })
          })
          .finally(() => {
            pendingResumeInflight.delete(resumeKey)
          })
      }
    }
    const openFloats = Array.isArray(state.sidechatFloats) ? state.sidechatFloats : []
    if (openFloats.length > 0) {
      let floatsChanged = false
      const resumedFloatIds = []
      const nextFloats = openFloats.map((f) => {
        if (!f || !f.sessionId) return f
        const status = statuses.get(f.sessionId) || null
        const pending = extractPending(status)
        const kind = nativePendingKind(pending)
        const snapshot = pending && typeof pending.getSnapshot === 'function' ? pending.getSnapshot() : null
        const usable = Boolean(kind) && pending.answerable !== false && !(snapshot && snapshot.closed === true)
        const nextPending = usable ? pending : null
        const prevPending = f.ai && f.ai.nativePending ? f.ai.nativePending : null
        const nextHasPending = Boolean(nextPending)
        if (prevPending === nextPending && Boolean(f.hasPending) === nextHasPending) return f
        floatsChanged = true
        if (prevPending && !nextPending) resumedFloatIds.push(f.sessionId)
        return Object.assign({}, f, {
          hasPending: nextHasPending,
          ai: Object.assign({}, f.ai || {}, { nativePending: nextPending }),
        })
      })
      if (floatsChanged) patch({ sidechatFloats: nextFloats })
      for (const sid of resumedFloatIds) {
        if (sidechatResumeStreamRef) sidechatResumeStreamRef(sid)
      }
    }
  }

  function startNativePendingSync() {
    if (nativePendingTimer) return
    const tick = () => syncNativePending()
    tick()
    nativePendingTimer = setInterval(tick, 300)
  }

  async function ensureWorkspaceFor(win) {
    const rawWin = (win && win.id && rawWindow(win.id)) || win
    const targetPath = (rawWin && rawWin.id && mountedFolderOfWindow(rawWin.id)) || (rawWin && rawWin.path) || ''
    const existing =
      targetPath && Array.isArray(state.workspaces)
        ? state.workspaces.find(
            (ws) =>
              ws &&
              samePath(ws.path, targetPath) &&
              !(workspaceActionsRef && workspaceActionsRef.isDeletedPath(ws.path)),
          )
        : null
    if (existing && existing.id) return existing.id
    if (aiOfWindow(win) && aiOfWindow(win).workspaceId) return aiOfWindow(win).workspaceId
    if (!targetPath || isRootPath(targetPath)) return null
    try {
      const created = await rpc('workspaceCreate', { path: targetPath })
      // The folder is a workspace again: forget any trash entry for it.
      workspaceActions.clearTrashForPath(targetPath)
      if (created && created.id) loadWorkspaces().catch(() => {})
      return created && created.id ? created.id : null
    } catch (error) {
      trace('workspace-create-failed', { path: targetPath, message: String((error && error.message) || error) })
      return null
    }
  }

  const composerRuntime = Object.assign({}, panelRuntime, {
    unitForSession: (winId, sessionId) => {
      const scSid = parseSidechatTargetId(winId)
      if (scSid) return sidechatFloatView(scSid)
      return panelRuntime.unitForSession(winId, sessionId)
    },
    ensureUnitForSession: (winId, sessionId) => {
      const scSid = parseSidechatTargetId(winId)
      if (scSid) {
        const view = sidechatFloatView(scSid)
        return view ? { unit: view, created: false, rebound: false } : null
      }
      return panelRuntime.ensureUnitForSession(winId, sessionId)
    },
    activeUnitOf: (winId) => {
      const scSid = parseSidechatTargetId(winId)
      if (scSid) return sidechatFloatView(scSid)
      return panelRuntime.activeUnitOf(winId)
    },
    activeSessionOf: (winId) => {
      const scSid = parseSidechatTargetId(winId)
      if (scSid) return scSid
      return panelRuntime.activeSessionOf(winId)
    },
    setUnitSessionView: (unitId, sessionId, ai) => {
      if (parseSidechatTargetId(unitId)) {
        patchWindowAi(unitId, Object.assign({}, ai || {}, { sessionId }))
        return
      }
      panelRuntime.setUnitSessionView(unitId, sessionId, ai)
    },
    patchAiUnit: (unitId, patchAi) => {
      if (parseSidechatTargetId(unitId)) {
        patchWindowAi(unitId, patchAi)
        return
      }
      panelRuntime.patchAiUnit(unitId, patchAi)
    },
    unitsOfWindow: (winId) => {
      const scSid = parseSidechatTargetId(winId)
      if (scSid) {
        const view = sidechatFloatView(scSid)
        return view ? [view] : []
      }
      return panelRuntime.unitsOfWindow(winId)
    },
    stateWindow: (winId) => {
      if (parseSidechatTargetId(winId)) return null
      return panelRuntime.stateWindow(winId)
    },
  })

  // Held Messages ("待发消息"): Host-persisted reminder/draft queue isolated from cache.
  const HELD_BROADCAST_CHANNEL = 'dsh-fm-held-messages'
  let heldUndoTimer = 0
  let heldBumpTimer = 0
  let heldChannel = null
  let heldFocusLastAt = 0
  let heldLoadInflight = null
  const heldFlushRef = { current: null }

  function broadcastHeldSync(revision) {
    if (!heldChannel || typeof heldChannel.postMessage !== 'function') return
    try {
      heldChannel.postMessage({ type: 'held-sync', revision: Number(revision) || 0 })
    } catch {
      /* BroadcastChannel may be closed during teardown. */
    }
  }

  function applyHeldListResult(res) {
    if (!res || res.ok === false) return state.heldMessages || []
    const rev = Number(res.revision) || 0
    if (res.unchanged === true) {
      if (!state.heldReady || rev > Number(state.heldRevision || 0)) {
        patch({ heldReady: true, heldRevision: Math.max(rev, Number(state.heldRevision || 0)) })
      }
      return state.heldMessages || []
    }
    const items = Array.isArray(res.items) ? res.items : []
    if (rev < Number(state.heldRevision || 0)) return state.heldMessages || []
    patch({ heldMessages: items, heldRevision: rev, heldReady: true })
    return items
  }

  async function loadHeldMessages(options = {}) {
    const force = Boolean(options && options.force)
    if (!force && heldLoadInflight) return heldLoadInflight
    const payload = !force && Number(state.heldRevision) > 0 ? { sinceRevision: Number(state.heldRevision) } : {}
    const task = rpc('aiHeldList', payload)
      .then((res) => applyHeldListResult(res))
      .catch((error) => {
        debugLog('held-list-error', { message: String((error && error.message) || error) })
        return state.heldMessages || []
      })
      .finally(() => {
        if (heldLoadInflight === task) heldLoadInflight = null
      })
    if (!force) heldLoadInflight = task
    return task
  }

  function triggerHeldBump(winId) {
    const id = String(winId || '')
    if (!id) return
    if (heldBumpTimer) {
      clearTimeout(heldBumpTimer)
      heldBumpTimer = 0
    }
    patch({ heldBumpWinId: id })
    heldBumpTimer = setTimeout(() => {
      heldBumpTimer = 0
      if (state.heldBumpWinId === id) patch({ heldBumpWinId: '' })
    }, 460)
  }

  function clearHeldUndo() {
    if (heldUndoTimer) {
      clearTimeout(heldUndoTimer)
      heldUndoTimer = 0
    }
    if (state.heldUndo) patch({ heldUndo: null })
  }

  function showHeldUndo({ id, undoToken, label }) {
    if (!id || !undoToken) return
    if (heldUndoTimer) {
      clearTimeout(heldUndoTimer)
      heldUndoTimer = 0
    }
    const entry = {
      id: String(id),
      undoToken: String(undoToken),
      label: String(label || '已删除待发'),
      expiresAt: Date.now() + 5000,
    }
    patch({ heldUndo: entry })
    heldUndoTimer = setTimeout(() => {
      heldUndoTimer = 0
      if (state.heldUndo && state.heldUndo.undoToken === entry.undoToken) {
        patch({ heldUndo: null })
      }
    }, 5000)
  }

  function clearHeldPulse(winId) {
    const id = String(winId || '')
    if (!id || !state.heldPulseByWindow || !Object.prototype.hasOwnProperty.call(state.heldPulseByWindow, id)) return
    const next = Object.assign({}, state.heldPulseByWindow)
    delete next[id]
    patch({ heldPulseByWindow: next })
  }

  function flushHeldEditBeforeClose() {
    if (heldFlushRef.current && typeof heldFlushRef.current === 'function') {
      try {
        Promise.resolve(heldFlushRef.current()).catch(() => {})
      } catch {
        /* Best effort edit flush on close/navigation. */
      }
    }
  }

  function buildHeldClassificationContext(win, explicitSessionId) {
    const isNewMode = Boolean(win && (win.newSessionMode === true || panelRuntime.isNewSessionMode(win.id)))
    const activeSessionId =
      !win || isNewMode
        ? ''
        : String(explicitSessionId !== undefined ? explicitSessionId : panelRuntime.activeSessionOf(win.id) || '')
    const sessions = Array.isArray(state.sessions) ? state.sessions : []
    const workspaces = Array.isArray(state.workspaces) ? state.workspaces : []
    const archivedIds = Array.isArray(state.archivedIds) ? state.archivedIds : []

    const knownSessionIds = new Set()
    const sessionTitlesById = new Map()
    for (const s of sessions) {
      if (!s) continue
      const sid = String(s.sessionId || s.id || '').trim()
      if (!sid) continue
      knownSessionIds.add(sid)
      if (s.title) sessionTitlesById.set(sid, String(s.title))
    }
    for (const u of panelRuntime.allAiUnits()) {
      const sid = String((u && u.sessionId) || '').trim()
      if (sid) knownSessionIds.add(sid)
    }
    for (const aid of archivedIds) {
      const sid = String(aid || '').trim()
      if (sid) knownSessionIds.add(sid)
    }
    if (activeSessionId) knownSessionIds.add(activeSessionId)

    const knownWorkspacePaths = new Set()
    const workspaceTitlesByPath = new Map()
    for (const ws of workspaces) {
      if (!ws || !ws.path) continue
      const key = normalizePathKey(ws.path)
      if (!key) continue
      knownWorkspacePaths.add(key)
      workspaceTitlesByPath.set(key, String(ws.title || baseName(ws.path)))
    }
    for (const w of state.windows || []) {
      if (!w || w.kind === 'trash') continue
      const mw = panelRuntime.stateWindow(w.id)
      const hasBoundWs = Boolean(w.workspaceId || panelRuntime.activeSessionOf(w.id))
      if (!hasBoundWs) continue
      const candidate = (mw && mw.workspacePath) || w.workspacePath || (w.workspaceId ? w.path : '')
      if (candidate && !workspaceActions.isDeletedPath(candidate)) {
        const key = normalizePathKey(candidate)
        if (key) knownWorkspacePaths.add(key)
      }
    }

    let currentWorkspacePath = ''
    let currentWorkspaceTitle = ''
    if (win) {
      const mw = panelRuntime.stateWindow(win.id)
      const sessRec = activeSessionId
        ? sessions.find((s) => s && String(s.sessionId || s.id || '') === activeSessionId)
        : null
      const candidates = [
        sessRec && (sessRec.workspacePath || sessRec.cwd),
        mw && mw.workspacePath,
        win.workspacePath,
        win.path,
      ].filter(Boolean)
      let matchedWs = null
      for (const cand of candidates) {
        matchedWs = workspaces.find((ws) => ws && ws.path && samePath(ws.path, cand)) || null
        if (matchedWs) break
      }
      if (!matchedWs && win.workspaceId) {
        matchedWs = workspaces.find((ws) => ws && String(ws.id || '') === String(win.workspaceId)) || null
      }
      if (matchedWs) {
        currentWorkspacePath = String(matchedWs.path)
        currentWorkspaceTitle = String(matchedWs.title || baseName(matchedWs.path))
      } else if (activeSessionId) {
        const fallbackPath = String(
          (sessRec && (sessRec.workspacePath || sessRec.cwd)) || (mw && mw.workspacePath) || '',
        ).trim()
        if (fallbackPath && !workspaceActions.isDeletedPath(fallbackPath)) {
          currentWorkspacePath = fallbackPath
          currentWorkspaceTitle = baseName(fallbackPath)
        }
      }
    }

    return {
      activeSessionId,
      activeSessionTitle: activeSessionId ? sessionTitlesById.get(activeSessionId) || '' : '',
      currentWorkspacePath,
      currentWorkspaceTitle,
      knownSessionIds,
      knownWorkspacePaths,
      workspaceTitlesByPath,
      sessionTitlesById,
      sessionsReady: Boolean(state.sessionsReady),
      workspacesReady: Boolean(state.workspacesReady),
    }
  }

  function handleHeldTurnEnd(finishedSessionId) {
    const fin = String(finishedSessionId || '').trim()
    if (!fin) return
    const items = Array.isArray(state.heldMessages) ? state.heldMessages : []
    if (items.length === 0) return
    let nextPulse = null
    for (const win of state.windows || []) {
      if (!win || win.kind === 'trash') continue
      const isNewMode = win.newSessionMode === true || panelRuntime.isNewSessionMode(win.id)
      const activeSid = isNewMode ? '' : String(panelRuntime.activeSessionOf(win.id) || '')
      if (activeSid !== fin) continue
      const ctx = buildHeldClassificationContext(win, activeSid)
      const counts = countHeldBuckets(items, ctx)
      const popoverOpen = Boolean(state.heldPopover && state.heldPopover.winId === win.id)
      if (
        shouldTriggerTurnEndPulse({
          finishedSessionId: fin,
          activeSessionId: activeSid,
          sessionHeldCount: counts.session,
          popoverOpen,
        })
      ) {
        if (!nextPulse) nextPulse = Object.assign({}, state.heldPulseByWindow || {})
        nextPulse[win.id] = fin
      }
    }
    if (nextPulse) patch({ heldPulseByWindow: nextPulse })
  }

  function uploadHeldBlob(opts) {
    return uploadHeldBlobStream(opts)
  }

  function upsertLocalHeldItem(item, revision) {
    if (!item || !item.id) return
    const cur = Array.isArray(state.heldMessages) ? state.heldMessages : []
    const idx = cur.findIndex((entry) => entry && entry.id === item.id)
    const next = idx >= 0 ? cur.map((entry, i) => (i === idx ? item : entry)) : cur.concat([item])
    const rev = Math.max(Number(revision) || 0, Number(state.heldRevision || 0))
    patch({ heldMessages: next, heldRevision: rev, heldReady: true })
    broadcastHeldSync(rev)
  }

  function removeLocalHeldItem(id, revision) {
    const cur = Array.isArray(state.heldMessages) ? state.heldMessages : []
    const next = cur.filter((entry) => entry && entry.id !== id)
    const rev = Math.max(Number(revision) || 0, Number(state.heldRevision || 0))
    patch({ heldMessages: next, heldRevision: rev, heldReady: true })
    broadcastHeldSync(rev)
  }

  function onHeldChanged(evt) {
    if (!evt || typeof evt !== 'object') return
    if (evt.kind === 'create' && evt.item) {
      upsertLocalHeldItem(evt.item, evt.revision)
      if (evt.winId) triggerHeldBump(evt.winId)
      setTip('已存入待发')
      return
    }
    if (evt.kind === 'delete' && evt.id) {
      removeLocalHeldItem(evt.id, evt.revision)
      if (evt.undoToken) {
        showHeldUndo({ id: evt.id, undoToken: evt.undoToken, label: evt.undoLabel || '已删除待发' })
      }
      return
    }
    if (evt.kind === 'consume' && evt.id) {
      removeLocalHeldItem(evt.id, evt.revision)
    }
  }

  async function createHeldItem(payload) {
    try {
      const res = await rpc('aiHeldCreate', payload || {})
      if (!res || res.ok === false || !res.item) {
        const msg = String((res && res.error) || '创建待发失败')
        setTip(msg)
        return { ok: false, error: msg }
      }
      upsertLocalHeldItem(res.item, res.revision)
      return res
    } catch (error) {
      const msg = describeError(error)
      setTip(msg)
      return { ok: false, error: msg }
    }
  }

  async function updateHeldItem(payload) {
    try {
      const res = await rpc('aiHeldUpdate', payload || {})
      if (!res || res.ok === false || !res.item) {
        const msg = String((res && res.error) || '更新待发失败')
        setTip(msg)
        return { ok: false, error: msg }
      }
      upsertLocalHeldItem(res.item, res.revision)
      return res
    } catch (error) {
      const msg = describeError(error)
      setTip(msg)
      return { ok: false, error: msg }
    }
  }

  async function deleteHeldItem(idOrItem, opts = {}) {
    const id = typeof idOrItem === 'object' && idOrItem ? String(idOrItem.id || '') : String(idOrItem || '')
    if (!id) return { ok: false, error: '无效的待发 id' }
    const soft = opts.soft !== false
    try {
      const res = await rpc('aiHeldDelete', { id, soft })
      if (!res || res.ok === false) {
        const msg = String((res && res.error) || '删除待发失败')
        setTip(msg)
        return { ok: false, error: msg }
      }
      removeLocalHeldItem(id, res.revision)
      if (soft && res.undoToken) {
        showHeldUndo({ id, undoToken: res.undoToken, label: opts.label || '已删除待发' })
      }
      return res
    } catch (error) {
      const msg = describeError(error)
      setTip(msg)
      return { ok: false, error: msg }
    }
  }

  async function restoreHeldItem() {
    const undo = state.heldUndo
    if (!undo || !undo.id || !undo.undoToken) return { ok: false }
    clearHeldUndo()
    try {
      const res = await rpc('aiHeldRestore', { id: undo.id, undoToken: undo.undoToken })
      if (!res || res.ok === false || !res.item) {
        const msg = String((res && res.error) || '撤销已过期')
        setTip(msg)
        return { ok: false, error: msg }
      }
      upsertLocalHeldItem(res.item, res.revision)
      setTip('已恢复待发消息')
      return res
    } catch (error) {
      const msg = describeError(error)
      setTip(msg)
      return { ok: false, error: msg }
    }
  }

  async function reassignHeldItem(idOrItem, winId) {
    const id = typeof idOrItem === 'object' && idOrItem ? String(idOrItem.id || '') : String(idOrItem || '')
    if (!id) return { ok: false, error: '无效的待发 id' }
    const win = windowById(winId)
    if (!win) return { ok: false, error: '窗口已关闭' }
    const ctx = buildHeldClassificationContext(win)
    if (!ctx.activeSessionId && !ctx.currentWorkspacePath) {
      setTip('当前窗口未关联会话或工作区')
      return { ok: false, error: '无目标会话或工作区' }
    }
    const res = await updateHeldItem({
      id,
      sessionId: ctx.activeSessionId,
      sessionTitle: ctx.activeSessionTitle,
      workspacePath: ctx.currentWorkspacePath,
      workspaceTitle: ctx.currentWorkspaceTitle,
    })
    if (res && res.ok !== false) {
      setTip(ctx.activeSessionId ? '已归属当前会话' : '已归属当前工作区')
    }
    return res
  }

  function jumpHeldOriginSession(winId, sessionId) {
    if (!winId || !sessionId) return
    flushHeldEditBeforeClose()
    patch({ heldPopover: null })
    clearHeldPulse(winId)
    bringToFront(winId)
    sessionActions.switchWindowSession(winId, sessionId).catch(() => {})
  }

  async function checkHeldRefs(paths) {
    const list = Array.isArray(paths) ? paths.filter(Boolean) : []
    if (list.length === 0) return { ok: true, exists: {} }
    return rpc('aiHeldCheckRefs', { paths: list }).catch(() => ({ ok: false, exists: {} }))
  }

  const composer = createComposer({
    getState: () => state,
    rpc,
    windowById,
    patchWindow,
    patchWindowAi,
    createConversation,
    polling,
    loadSessions,
    loadWorkspaces,
    aiOptions,
    ensureWorkspaceFor,
    setTip,
    describeError,
    debugLog,
    newRequestId,
    drafts,
    draftKeyForWindow: (id, win) => draftKeyOfWindow(id, win),
    // Canonical session/queue wiring: the composer is window-level and all
    // sends go through the workspace single-in-flight FIFO.
    runtime: composerRuntime,
    panelActions,
    queues: sendQueues,
    workspaceKeyOf: (winId) => {
      if (parseSidechatTargetId(winId)) return String(winId)
      const mw = panelRuntime.stateWindow(winId)
      return mw ? mw.workspaceKey : ''
    },
    targetSession: (winId) => {
      const scSid = parseSidechatTargetId(winId)
      if (scSid) return scSid
      if (panelRuntime.isNewSessionMode(winId)) return ''
      const active = panelRuntime.activeSessionOf(winId)
      if (active) return active
      const unit = panelRuntime.activeUnitOf(winId)
      return unit ? String(unit.sessionId || '') : ''
    },
    ensurePanel: (winId) => {
      if (parseSidechatTargetId(winId)) return undefined
      return showAiPanel(winId)
    },
    onSidechatPromptSent: (sid) => {
      if (sid && sidechatResumeStreamRef) attachSidechatStream(sid)
    },
    // The `@` menu offers all entries of the window's current folder (folders
    // before files, visible before dotfiles) plus cached subfolder matches when
    // filtering with a non-empty query — zero extra RPC on typing.
    entriesFor: (id, query) => {
      const win = windowById(id)
      const direct = win && Array.isArray(win.entries) ? win.entries : []
      const rankEntry = (item) => {
        const name = String((item && item.name) || '')
        const hidden = name.startsWith('.') ? 2 : 0
        const isFile = item && item.dir ? 0 : 1
        return hidden + isFile
      }
      const sorted = direct.slice().sort((a, b) => {
        const ra = rankEntry(a)
        const rb = rankEntry(b)
        if (ra !== rb) return ra - rb
        return String((a && a.name) || '').localeCompare(String((b && b.name) || ''), undefined, {
          sensitivity: 'base',
        })
      })
      const q = String(query || '').trim()
      if (!q || !win || !win.path) return sorted
      const cache = state.dirEntriesCache
      if (!cache || typeof cache !== 'object') return sorted
      const extra = []
      for (const dirPath of Object.keys(cache)) {
        if (!dirPath || samePath(dirPath, win.path) || !isPathUnder(win.path, dirPath)) continue
        const list = cache[dirPath]
        if (Array.isArray(list) && list.length > 0) extra.push(...list)
      }
      return extra.length > 0 ? sorted.concat(extra) : sorted
    },
    cachedDirEntriesFor: (dirPath) => {
      if (!dirPath || !state.dirEntriesCache || typeof state.dirEntriesCache !== 'object') return null
      if (Array.isArray(state.dirEntriesCache[dirPath])) return state.dirEntriesCache[dirPath]
      for (const key of Object.keys(state.dirEntriesCache)) {
        if (samePath(key, dirPath) && Array.isArray(state.dirEntriesCache[key])) {
          return state.dirEntriesCache[key]
        }
      }
      return null
    },
    // The composer is assembled before `boot()`'s `info` probe returns, so the
    // capability is a live check: queue actions stay blocked until the Host
    // half reports that it really composes `sessionController.updateQueue`.
    // An older Host therefore never gets a made-up RPC call.
    queueAction: () => Boolean(state.info && state.info.queueAction === true),
    // Live capability probe for the real upload service. `info` carries the
    // Host's attachment limits; the composer intersects them with its own
    // memory caps before it accepts a file.
    attachmentInfo: () => (state.info && state.info.attachments ? state.info.attachments : null),
    streamUpload: true,
    uploadHeldBlob,
    onHeldChanged,
    // `/` skills and slash commands are separate Host capabilities: the
    // session skill catalog and the command registry. Like queueAction, a
    // missing capability keeps the palette blocked instead of faking rows.
    slashSkills: () => Boolean(state.info && state.info.skillsCatalog === true),
    slashCommands: () => Boolean(state.info && state.info.slashCommands === true),
  })

  // Every queued send runs through the composer's single job function, in
  // workspace FIFO order.
  sendQueues.setRunner((key, entry) => composer.runQueuedSend(key, entry))

  const textCommands = createTextCommands({ rpc, setTip })
  const contextMenu = createContextMenuRegistry({
    getState: () => state,
    patch,
    textFieldOf: textCommands.textFieldOf,
  })
  textCommands.registerMenuItems(contextMenu, {
    copyText: (text) => copyToSystemClipboard(text),
    t,
    onUpstreamTrace: (ctx) => {
      if (!(state.info && state.info.upstream)) return
      const anchor = captureSelectionAnchor({
        selection:
          typeof window !== 'undefined' && typeof window.getSelection === 'function' ? window.getSelection() : null,
        targetNode: ctx && ctx.target && ctx.target.node ? ctx.target.node : null,
        explicitText: ctx && ctx.target && ctx.target.text ? String(ctx.target.text) : '',
        state,
      })
      if (anchor && upstreamClient) upstreamClient.startBoard(anchor).catch(() => {})
    },
    onUpstreamTracePrompt: (ctx) => {
      if (!(state.info && state.info.upstream)) return
      const anchor = captureSelectionAnchor({
        selection:
          typeof window !== 'undefined' && typeof window.getSelection === 'function' ? window.getSelection() : null,
        targetNode: ctx && ctx.target && ctx.target.node ? ctx.target.node : null,
        explicitText: ctx && ctx.target && ctx.target.text ? String(ctx.target.text) : '',
        state,
      })
      if (!anchor) return
      const vw = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 1280
      const vh = typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 720
      const mx = ctx && ctx.point ? ctx.point.x : Math.round(vw / 2)
      const my = ctx && ctx.point ? ctx.point.y : Math.round(vh / 2)
      const pos = clampSelectionBarPosition(
        { left: mx, right: mx, top: my, bottom: my },
        { width: vw, height: vh },
        { width: 310, height: 38 },
      )
      patch({
        upstreamSelectionBar: {
          left: pos.left,
          top: pos.top,
          anchor,
          promptOpen: true,
          nonce: Date.now(),
        },
      })
    },
  })
  contextMenu.registerMany([
    {
      id: 'ai.compact.copy-summary',
      group: 'clipboard',
      order: 10,
      targets: ['ai-compact-message'],
      surfaces: '*',
      when: (ctx) => Boolean(ctx && ctx.target && ctx.target.summaryText),
      label: (ctx) => (ctx && ctx.target && ctx.target.mode === 'folded' ? '复制预览内容' : '复制精简内容'),
      execute: (ctx) => {
        if (ctx && ctx.target && ctx.target.summaryText) copyToSystemClipboard(String(ctx.target.summaryText))
      },
    },
    {
      id: 'ai.compact.copy-full',
      group: 'clipboard',
      order: 20,
      targets: ['ai-compact-message'],
      surfaces: '*',
      when: (ctx) => Boolean(ctx && ctx.target && ctx.target.fullText),
      label: '复制完整原文',
      execute: (ctx) => {
        if (ctx && ctx.target && ctx.target.fullText) copyToSystemClipboard(String(ctx.target.fullText))
      },
    },
    {
      id: 'ai.compact.expand',
      group: 'view',
      order: 10,
      targets: ['ai-compact-message'],
      surfaces: '*',
      when: (ctx) => Boolean(ctx && ctx.target && typeof ctx.target.onExpand === 'function'),
      label: '展开完整原文',
      execute: (ctx) => {
        if (ctx && ctx.target && typeof ctx.target.onExpand === 'function') ctx.target.onExpand()
      },
    },
    {
      id: 'ai.compact.collapse',
      group: 'view',
      order: 10,
      targets: ['ai-compact-message'],
      surfaces: '*',
      when: (ctx) => Boolean(ctx && ctx.target && typeof ctx.target.onCollapse === 'function'),
      label: (ctx) => (ctx && ctx.target && ctx.target.collapseLabel) || '精简为摘要',
      execute: (ctx) => {
        if (ctx && ctx.target && typeof ctx.target.onCollapse === 'function') {
          ctx.target.onCollapse(ctx.target.clientY)
        }
      },
    },
    {
      id: 'ai.compact.expand-all',
      group: 'view',
      order: 15,
      targets: ['ai-compact-message'],
      surfaces: '*',
      when: (ctx) => Boolean(ctx && ctx.target && typeof ctx.target.onExpandAllCompact === 'function'),
      label: '全部展开精简回复',
      execute: (ctx) => {
        if (ctx && ctx.target && typeof ctx.target.onExpandAllCompact === 'function') {
          ctx.target.onExpandAllCompact()
        }
      },
    },
    {
      id: 'ai.compact.collapse-all',
      group: 'view',
      order: 16,
      targets: ['ai-compact-message'],
      surfaces: '*',
      when: (ctx) => Boolean(ctx && ctx.target && typeof ctx.target.onCollapseAllCompact === 'function'),
      label: '全部收起精简回复',
      execute: (ctx) => {
        if (ctx && ctx.target && typeof ctx.target.onCollapseAllCompact === 'function') {
          ctx.target.onCollapseAllCompact()
        }
      },
    },
    {
      id: 'ai.compact.toggle-dblclick',
      group: 'view',
      order: 20,
      targets: ['ai-compact-message'],
      surfaces: '*',
      when: (ctx) => Boolean(ctx && ctx.target && typeof ctx.target.onToggleDoubleClickPref === 'function'),
      label: (ctx) =>
        ctx && ctx.target && ctx.target.doubleClickEnabled === false ? '开启双击压缩/展开' : '关闭双击压缩/展开',
      execute: (ctx) => {
        if (ctx && ctx.target && typeof ctx.target.onToggleDoubleClickPref === 'function') {
          ctx.target.onToggleDoubleClickPref()
        }
      },
    },
    {
      id: 'sidechat.bring-to-main',
      group: 'ai',
      order: 5,
      targets: ['text-selection'],
      surfaces: ['sidechat-float'],
      when: (ctx) => Boolean(ctx && ctx.target && ctx.target.text),
      label: '带入主对话',
      execute: (ctx) => {
        const text =
          ctx && ctx.target && typeof ctx.target.rawText === 'string' && ctx.target.rawText
            ? ctx.target.rawText
            : ctx && ctx.target && ctx.target.text
              ? String(ctx.target.text)
              : ''
        if (!text) return
        const parentWinId = (ctx && ctx.surface && ctx.surface.parentWinId) || ''
        if (bringSidechatTextToMainRef) bringSidechatTextToMainRef(parentWinId, text)
      },
    },
  ])

  /** Refresh the cached undo/redo availability shown in menus. */
  async function refreshHistoryState() {
    try {
      const value = await rpc('historyState')
      patch({ history: { undo: Number(value && value.undo) || 0, redo: Number(value && value.redo) || 0 } })
    } catch (error) {
      /* Menu state is cosmetic: keep the last known value. */
    }
  }

  // One normalized workspace-root index for every file surface and for the
  // file-menu "delete workspace" condition. Derived from the existing
  // `state.workspaces` projection (workspaceState): no extra RPC and no second
  // workspace store.
  const workspaceFolders = createWorkspaceFolders({ getState: () => state })

  // ---------------------------------------------------------------------------
  // P2-B Finder Pro controllers: Grid Zoom, Multi-Tabs, Column View, List Tree,
  // Batch Rename, Duplicate, Group-Into-Folder, ZIP/Extract, Properties Pro & OS Drop.
  // ---------------------------------------------------------------------------
  let desktopZoomHudTimer = 0
  const gridZoomActions = {
    getZoomIdx(scope) {
      return sanitizeGridZoomIdx(scope === 'desktop' ? state.desktopZoomIdx : state.windowZoomIdx)
    },
    setZoomIdx(scope, idx) {
      const next = sanitizeGridZoomIdx(idx)
      const storage = typeof localStorage !== 'undefined' ? localStorage : null
      if (scope === 'desktop') {
        saveGridZoomIdx(storage, GRID_ZOOM_DESKTOP_KEY, next)
        const lvl = gridZoomMetrics(next)
        const gridEl = typeof document !== 'undefined' ? document.querySelector('.fm-grid') : null
        const nextCap = desktopGridCapacity(gridEl ? gridEl.clientWidth : 960, gridEl ? gridEl.clientHeight : 600, lvl)
        const rawDesktop = state.desktop && Array.isArray(state.desktop.entries) ? state.desktop.entries : []
        const visibleDesktop = state.showHidden ? rawDesktop : rawDesktop.filter((e) => e && !isHiddenDotfile(e.name))
        const reflowed = reflowOutOfBandDesktopPositions(visibleDesktop, state.desktopLayout, nextCap)
        const nextPatch = { desktopZoomIdx: next, desktopZoomHud: `${lvl.label} (${lvl.ico}px)` }
        if (reflowed.changed) {
          saveDesktopLayout(desktopStorage(), reflowed.layout)
          nextPatch.desktopLayout = reflowed.layout
        }
        patch(nextPatch)
        if (desktopZoomHudTimer) clearTimeout(desktopZoomHudTimer)
        desktopZoomHudTimer = setTimeout(() => {
          desktopZoomHudTimer = 0
          if (state.desktopZoomHud) patch({ desktopZoomHud: '' })
        }, 1200)
        return lvl
      }
      saveGridZoomIdx(storage, GRID_ZOOM_WINDOW_KEY, next)
      patch({ windowZoomIdx: next })
      return gridZoomMetrics(next)
    },
    stepZoom(scope, delta) {
      const cur = gridZoomActions.getZoomIdx(scope)
      const next = sanitizeGridZoomIdx(cur + (delta > 0 ? 1 : delta < 0 ? -1 : 0))
      return gridZoomActions.setZoomIdx(scope, next)
    },
  }

  function applyTabComposerTransition(winId, updatedWin) {
    if (!winId || !updatedWin || updatedWin.kind === 'trash' || !updatedWin.path) return updatedWin
    const transition = prepareComposerForPathChange(winId, updatedWin.path)
    if (!transition || !transition.windowPatch) return updatedWin
    return Object.assign({}, updatedWin, transition.windowPatch)
  }

  function replaceWindowRecord(winId, updatedWin) {
    if (!winId || !updatedWin) return
    patch({
      windows: state.windows.map((item) => (item && item.id === winId ? updatedWin : item)),
    })
  }

  function afterTabActivated(winId, nextWin) {
    if (!nextWin) return
    cancelWindowSearch(winId)
    patchWindow(winId, clearPdfUrl(winId))
    if (state.focusId === winId) {
      patch({
        selection: Array.isArray(nextWin.selection) ? nextWin.selection.slice() : [],
        anchor: nextWin.anchor || null,
      })
    }
    if (!Array.isArray(nextWin.entries) && nextWin.path) {
      loadWindow(winId, nextWin.path, { record: false, reloadPreview: true })
    } else if (nextWin.path) {
      refreshDiskSpaceForWindow(winId, nextWin.path)
      syncSubfolderAutoReference(winId)
      if (nextWin.previewOn && nextWin.previewPath) {
        const matched = (nextWin.entries || []).find((e) => e && samePath(e.path, nextWin.previewPath))
        const targetEntry = matched || {
          path: nextWin.previewPath,
          name: baseName(nextWin.previewPath) || nextWin.previewPath,
          dir: false,
          size: 0,
          mtime: 0,
        }
        loadPreview(winId, targetEntry, { allowDirSummary: true, recordHistory: false }).catch(() => {})
      }
      setTimeout(() => {
        sessionActions
          .attachFolderSession(winId)
          .then(() => syncSubfolderAutoReference(winId))
          .catch(() => {})
      }, 0)
    }
  }

  const tabActions = {
    openTab(winId, targetPath, opts = {}) {
      const win = rawWindow(winId)
      if (!win || win.kind === 'trash') return null
      const dest = targetPath || win.path
      const res = openFileTab(win, { path: dest, activate: opts.activate !== false })
      const nextWin = opts.activate !== false ? applyTabComposerTransition(winId, res.win) : res.win
      replaceWindowRecord(winId, nextWin)
      if (opts.activate !== false && dest) {
        loadWindow(winId, dest, { record: false })
      }
      return res.tab
    },
    closeTab(winId, tabId) {
      const win = rawWindow(winId)
      if (!win || win.kind === 'trash') return
      const res = closeFileTab(win, tabId || win.activeTabId)
      if (res.closedWindow) {
        closeWindow(winId)
        return
      }
      if (!res.changed) return
      const nextWin = applyTabComposerTransition(winId, res.win)
      replaceWindowRecord(winId, nextWin)
      afterTabActivated(winId, nextWin)
    },
    closeOtherTabs(winId, keepTabId) {
      const win = rawWindow(winId)
      if (!win || win.kind === 'trash') return
      const prevActiveId = win.activeTabId
      const res = closeOtherFileTabs(win, keepTabId || win.activeTabId)
      if (!res.changed) return
      const nextWin = applyTabComposerTransition(winId, res.win)
      replaceWindowRecord(winId, nextWin)
      if (prevActiveId !== nextWin.activeTabId) afterTabActivated(winId, nextWin)
    },
    switchTab(winId, tabId) {
      const win = rawWindow(winId)
      if (!win || win.kind === 'trash') return
      const res = switchFileTab(win, tabId)
      if (!res.changed) return
      const nextWin = applyTabComposerTransition(winId, res.win)
      replaceWindowRecord(winId, nextWin)
      afterTabActivated(winId, nextWin)
    },
    cycleTab(winId, delta) {
      const win = rawWindow(winId)
      if (!win || win.kind === 'trash') return
      const ensured = ensureWindowTabs(win)
      if (ensured.tabs.length < 2) return
      const idx = ensured.tabs.findIndex((t) => t.id === ensured.activeTabId)
      const nextIdx = (idx + (delta >= 0 ? 1 : -1) + ensured.tabs.length) % ensured.tabs.length
      tabActions.switchTab(winId, ensured.tabs[nextIdx].id)
    },
    reorderTabs(winId, tabId, toIndex) {
      const win = rawWindow(winId)
      if (!win || win.kind === 'trash') return
      const updated = reorderFileTabs(win, tabId, toIndex)
      replaceWindowRecord(winId, updated)
    },
    moveTabBetweenWindows(fromWinId, tabId, toWinId, toIndex) {
      const prevSrc = rawWindow(fromWinId)
      const prevSrcActiveId = prevSrc && prevSrc.activeTabId
      const res = moveFileTabBetweenWindows(state.windows, { fromWinId, tabId, toWinId, toIndex, activate: true })
      if (!res.moved) return false
      if (res.closedSourceWinId) {
        const closingWin = rawWindow(res.closedSourceWinId)
        if (closingWin && closingWin.kind !== 'trash') saveWindowDraft(windowView(closingWin))
      }
      const nextWindows = res.windows.map((item) => {
        if (!item) return item
        if (item.id === toWinId) return applyTabComposerTransition(toWinId, item)
        if (!res.closedSourceWinId && item.id === fromWinId) return applyTabComposerTransition(fromWinId, item)
        return item
      })
      patch({ windows: nextWindows, focusId: toWinId, tabMergeTargetWinId: null })
      if (res.closedSourceWinId) {
        cancelWindowSearch(res.closedSourceWinId)
        clearScrollMemoryForWindow(res.closedSourceWinId)
        panelRuntime.unregisterWindow(res.closedSourceWinId)
        bodyNodes.delete(res.closedSourceWinId)
        inputNodes.delete(res.closedSourceWinId)
      } else {
        const nextSrcWin = rawWindow(fromWinId)
        if (nextSrcWin && nextSrcWin.activeTabId !== prevSrcActiveId) {
          afterTabActivated(fromWinId, nextSrcWin)
        }
      }
      bringToFront(toWinId)
      const targetWin = rawWindow(toWinId)
      afterTabActivated(toWinId, targetWin)
      setTip('已合并标签页')
      return true
    },
    mergeWindowTabs(fromWinId, toWinId, toIndex) {
      const res = mergeAllTabsBetweenWindows(state.windows, { fromWinId, toWinId, toIndex, activate: true })
      if (!res.merged) return false
      if (res.closedSourceWinId) {
        const closingWin = rawWindow(res.closedSourceWinId)
        if (closingWin && closingWin.kind !== 'trash') saveWindowDraft(windowView(closingWin))
      }
      const nextWindows = res.windows.map((item) =>
        item && item.id === toWinId ? applyTabComposerTransition(toWinId, item) : item,
      )
      patch({ windows: nextWindows, focusId: toWinId, tabMergeTargetWinId: null })
      if (res.closedSourceWinId) {
        cancelWindowSearch(res.closedSourceWinId)
        clearScrollMemoryForWindow(res.closedSourceWinId)
        panelRuntime.unregisterWindow(res.closedSourceWinId)
        bodyNodes.delete(res.closedSourceWinId)
        inputNodes.delete(res.closedSourceWinId)
      }
      bringToFront(toWinId)
      const targetWin = rawWindow(toWinId)
      afterTabActivated(toWinId, targetWin)
      setTip(res.movedCount > 1 ? `已合并 ${res.movedCount} 个标签页` : '已合并标签页')
      return true
    },
    tearOffTab(fromWinId, tabId, clientX, clientY) {
      const newWinId = nextWindowId()
      const srcWin = rawWindow(fromWinId)
      const prevSrcActiveId = srcWin && srcWin.activeTabId
      const w = (srcWin && srcWin.w) || initialWindowWidth('files')
      const h = (srcWin && srcWin.h) || DEFAULT_WINDOW_SIZE.h
      const hasCoords =
        clientX != null && clientY != null && Number.isFinite(Number(clientX)) && Number.isFinite(Number(clientY))
      const rawX = hasCoords ? Number(clientX) - 180 : (Number(srcWin && srcWin.x) || 40) + 28
      const rawY = hasCoords ? Number(clientY) - 18 : (Number(srcWin && srcWin.y) || 40) + 28
      const pos = clampWindowPosition(rawX, rawY, w, h)
      const res = tearOffFileTab(state.windows, {
        fromWinId,
        tabId,
        newWinId,
        x: pos.x,
        y: pos.y,
        w,
        h,
        zOrder: nextZOrder(),
      })
      if (!res.tornOff || !res.newWindow) return
      const nextWindows = res.windows.map((item) => {
        if (!item) return item
        if (item.id === fromWinId) return applyTabComposerTransition(fromWinId, item)
        return item
      })
      patch({ windows: nextWindows, focusId: newWinId, tabMergeTargetWinId: null })
      panelRuntime.registerWindow(res.newWindow)
      const afterSrc = rawWindow(fromWinId)
      if (afterSrc && afterSrc.activeTabId !== prevSrcActiveId) {
        afterTabActivated(fromWinId, afterSrc)
      }
      afterTabActivated(newWinId, rawWindow(newWinId) || res.newWindow)
      setTip('已拆出到新窗口')
    },
    setMergeTarget(winId) {
      const next = winId || null
      if ((state.tabMergeTargetWinId || null) !== next) patch({ tabMergeTargetWinId: next })
    },
  }
  tabActionsRef = tabActions

  const columnActions = {
    selectEntry(winId, entry, colIdx, opts = {}) {
      const win = rawWindow(winId)
      if (!win || !entry) return
      const isMultiToggle = Boolean(opts && (opts.ctrlKey || opts.metaKey))
      const isRange = Boolean(opts && opts.shiftKey)
      if (!opts.spring && (isMultiToggle || isRange)) {
        const anchor = typeof selection.getAnchor === 'function' ? selection.getAnchor(winId) : state.anchor
        if (isRange && anchor && Array.isArray(opts.colEntries) && opts.colEntries.length > 0) {
          selection.selectRangeTo(entry.path, opts.colEntries, winId)
        } else {
          selection.toggleSelected(entry.path, winId)
        }
        return
      }
      const nextTrail = selectInColumnTrail(win.columnTrail || [], colIdx, entry.path)
      patchWindow(winId, { columnTrail: nextTrail })
      if (!opts.spring) {
        selection.selectOnly(entry.path, winId)
        if (win.previewOn) loadPreview(winId, entry, { allowDirSummary: true }).catch(() => {})
      }
      if (entry.dir) loadSubdirEntries(entry.path).catch(() => {})
    },
    openEntry(winId, entry) {
      const win = rawWindow(winId)
      if (!win || !entry) return
      if (entry.dir) navigateWindow(winId, entry.path)
      else menus.openEntry(entry, win)
    },
  }

  const listTreeActions = {
    toggleExpand(winId, dirPath, forceState) {
      const win = rawWindow(winId)
      if (!win || !dirPath) return
      const next = toggleExpandedPath(win.expandedDirs || [], dirPath, forceState)
      patchWindow(winId, { expandedDirs: next })
      if (next.some((p) => samePath(p, dirPath))) {
        loadSubdirEntries(dirPath).catch(() => {})
      }
    },
  }

  function handleSpringOpenFolder(winId, targetEntry, opts = {}) {
    const win = rawWindow(winId)
    const targetPath = typeof targetEntry === 'string' ? targetEntry : targetEntry && targetEntry.path
    if (!win || !targetPath) return
    if (opts && opts.list === true && win.viewMode === 'list') {
      listTreeActions.toggleExpand(winId, targetPath, true)
      return
    }
    navigateWindow(winId, targetPath)
  }

  function resolveEntriesForSurface(surfaceId, paths) {
    const list = []
    const targetPaths = Array.isArray(paths) ? paths.filter(Boolean) : []
    let pool = []
    if (surfaceId === 'desktop') {
      pool = (state.desktop && state.desktop.entries) || []
    } else {
      const win = rawWindow(surfaceId)
      if (win && Array.isArray(win.entries)) pool = pool.concat(win.entries)
      const cache = state.dirEntriesCache || {}
      for (const arr of Object.values(cache)) {
        if (Array.isArray(arr)) pool = pool.concat(arr)
      }
    }
    for (const p of targetPaths) {
      const hit = pool.find((e) => e && samePath(e.path, p))
      list.push(hit || { path: p, name: baseName(p) || p, dir: false, size: 0, mtime: 0 })
    }
    const siblingPool =
      surfaceId === 'desktop'
        ? (state.desktop && state.desktop.entries) || []
        : (rawWindow(surfaceId) && rawWindow(surfaceId).entries) || []
    const siblingNames = siblingPool.map((e) => (e && e.name) || '').filter(Boolean)
    return { entries: list, siblingNames }
  }

  async function runTrackedFileOp(body, onDone) {
    let job = null
    try {
      job = await fileOpRunner.run(body, { keepOnComplete: true })
    } catch (err) {
      throw err
    }
    if (!job) throw new Error('文件任务启动失败')
    if (job.status === 'error') {
      if (typeof fileOpRunner.dismiss === 'function') fileOpRunner.dismiss(job.id)
      throw new Error(job.error || '操作失败')
    }
    if (job.status === 'cancelled') {
      if (typeof fileOpRunner.dismiss === 'function') fileOpRunner.dismiss(job.id)
      setTip('已取消操作')
      return job
    }
    refreshHistoryState()
    if (typeof onDone === 'function') await onDone(job)
    return job
  }

  function duplicatePaths(paths) {
    const list = (Array.isArray(paths) ? paths : []).filter(Boolean)
    if (list.length === 0) return
    const parents = Array.from(new Set(list.map((p) => dirName(p)).filter(Boolean)))
    runTrackedFileOp({ kind: 'duplicate', paths: list }, (job) => {
      for (const dir of parents) refreshPath(dir)
      if (Array.isArray(job.result && job.result.createdPaths)) {
        notifyToasterFilesMutated(job.result.createdPaths)
      } else {
        notifyToasterFilesMutated(parents)
      }
      const count = Array.isArray(job.result && job.result.createdPaths) ? job.result.createdPaths.length : list.length
      setTip(`已创建 ${count} 个副本`)
    }).catch((err) => setTip(describeError(err)))
  }

  async function groupPathsIntoFolder(dir, paths, surfaceId) {
    const list = (Array.isArray(paths) ? paths : []).filter(Boolean)
    if (!dir || list.length === 0) return
    try {
      const check = await preflightPathsMove(list)
      if (check && check.allowed === false) return
      await runTrackedFileOp({ kind: 'groupIntoFolder', dir, paths: list }, (job) => {
        refreshPath(dir)
        const folderPath = job.result && job.result.folderPath
        const folderName = (job.result && job.result.folderName) || baseName(folderPath || '')
        if (folderPath) {
          const movedPairs = Array.isArray(job.result && job.result.moved)
            ? job.result.moved
            : list.map((from) => ({
                from,
                to: folderPath.replace(/[\\/]+$/, '') + (folderPath.includes('\\') ? '\\' : '/') + baseName(from),
              }))
          handlePathsMoved(movedPairs)
          notifyToasterFilesMutated([dir, folderPath])
          if (surfaceId) selection.selectOnly(folderPath, surfaceId)
          setTimeout(() => {
            patch({ renaming: { path: folderPath, value: folderName } })
          }, 80)
        } else {
          notifyToasterFilesMutated([dir])
        }
        setTip(`已移入新建文件夹「${folderName}」`)
      })
    } catch (err) {
      setTip(describeError(err))
    }
  }

  function openBatchRename(surfaceId, selectedPaths) {
    const sid = surfaceId || state.focusId || 'desktop'
    const paths =
      Array.isArray(selectedPaths) && selectedPaths.length > 0 ? selectedPaths : selection.getSelection(sid) || []
    if (paths.length < 2) return
    const { entries, siblingNames } = resolveEntriesForSurface(sid, paths)
    patch({
      dialog: {
        kind: 'batch-rename',
        entries,
        siblingNames,
        onConfirm: async (pairs) => {
          const check = await preflightPathsMove(pairs.map((p) => p.from))
          if (check && check.allowed === false) return
          const res = await rpc('batchRename', { items: pairs })
          const dirs = Array.from(new Set(pairs.map((p) => dirName(p.from)).filter(Boolean)))
          for (const d of dirs) refreshPath(d)
          handlePathsMoved(Array.isArray(res && res.renamed) ? res.renamed : pairs)
          notifyToasterFilesMutated(dirs)
          refreshHistoryState()
          const count = Array.isArray(res && res.renamed) ? res.renamed.length : pairs.length
          setTip(`已批量重命名 ${count} 个项目`)
        },
      },
    })
  }

  function compressPaths(paths) {
    const list = (Array.isArray(paths) ? paths : []).filter(Boolean)
    if (list.length === 0) return
    const destDir = dirName(list[0])
    runTrackedFileOp({ kind: 'compress', sources: list, destDir }, (job) => {
      refreshPath(destDir)
      notifyToasterFilesMutated([destDir])
      const name = (job.result && job.result.name) || '归档.zip'
      setTip(`已压缩为 ${name}`)
    }).catch((err) => setTip(describeError(err)))
  }

  async function extractArchiveAction(archivePath, mode) {
    if (!archivePath) return
    const destDir = dirName(archivePath)
    if (mode === 'here') {
      try {
        const inspect = await rpc('archiveInspect', { path: archivePath, destDir })
        const conflicts = Array.isArray(inspect && inspect.conflicts) ? inspect.conflicts : []
        if (conflicts.length > 0) {
          patch({
            dialog: {
              kind: 'confirm',
              title: '解压目标存在同名冲突',
              text: `当前目录中已有 ${conflicts.length} 个同名项目（例如：${conflicts.slice(0, 3).join('、')}）。\n确认后将保留两者（自动重命名冲突项）。`,
              confirmLabel: '保留两者并解压',
              onConfirm: () => {
                runTrackedFileOp(
                  { kind: 'extract', path: archivePath, mode: 'here', destDir, conflict: 'rename' },
                  () => {
                    refreshPath(destDir)
                    notifyToasterFilesMutated([destDir])
                    setTip('解压完成')
                  },
                ).catch((err) => setTip(describeError(err)))
              },
            },
          })
          return
        }
      } catch (err) {
        setTip(describeError(err))
        return
      }
    }
    runTrackedFileOp(
      { kind: 'extract', path: archivePath, mode: mode === 'here' ? 'here' : 'folder', destDir },
      (job) => {
        refreshPath(destDir)
        notifyToasterFilesMutated([destDir])
        const dst = job.result && job.result.destination ? baseName(job.result.destination) : ''
        setTip(dst ? `已解压到「${dst}」` : '解压完成')
      },
    ).catch((err) => setTip(describeError(err)))
  }

  function openPropertiesPro(paths, fallbackEntry, surfaceId) {
    const sid = surfaceId || state.focusId || 'desktop'
    const list = (Array.isArray(paths) ? paths : paths ? [paths] : []).filter(Boolean)
    if (list.length === 0 && fallbackEntry && fallbackEntry.path) list.push(fallbackEntry.path)
    if (list.length === 0) return
    const { entries } = resolveEntriesForSurface(sid, list)
    patch({
      dialog: {
        kind: 'properties',
        paths: list,
        entries,
        title:
          list.length > 1 ? `已选择 ${list.length} 个项目` : (fallbackEntry && fallbackEntry.name) || baseName(list[0]),
      },
    })
  }

  async function handleExternalFileDrop(targetDir, event) {
    if (!targetDir || !event || !event.dataTransfer) return
    try {
      const collected = await collectDroppedFileItems(event.dataTransfer)
      if (collected.localPaths.length > 0) {
        // Always COPY external OS drops (never delete user's original files!).
        await runTrackedFileOp(
          {
            kind: 'paste',
            mode: 'copy',
            sources: collected.localPaths,
            destination: targetDir,
            conflict: 'rename',
          },
          () => {
            refreshPath(targetDir)
            notifyToasterFilesMutated([targetDir])
            setTip(`已复制 ${collected.localPaths.length} 个外部项目到 ${baseName(targetDir) || targetDir}`)
          },
        )
      }
      if (collected.streamFiles.length > 0) {
        setTip(`正在导入 ${collected.streamFiles.length} 个文件…`)
        let uploaded = 0
        for (const item of collected.streamFiles) {
          await uploadExternalFileStream({
            destDir: targetDir,
            relPath: item.relPath,
            file: item.file,
            conflict: 'rename',
          })
          uploaded += 1
        }
        refreshPath(targetDir)
        refreshHistoryState()
        notifyToasterFilesMutated([targetDir])
        setTip(`已导入 ${uploaded} 个文件到 ${baseName(targetDir) || targetDir}`)
      }
    } catch (err) {
      setTip(describeError(err))
    }
  }

  const menus = createMenus({
    getState: () => state,
    patch,
    rpc,
    t,
    setTip,
    describeError,
    baseName,
    dirName,
    samePath,
    refreshPath,
    refreshHistoryState,
    selection,
    clipboard,
    mutations,
    addAiReferences: references.add,
    focusWindowInput: viewState.focusInput,
    showAiPanel,
    panelDefs: PANEL_DEFS,
    windowById,
    openWindow,
    navigateWindow,
    togglePreview,
    undoLast,
    redoLast,
    openWallpaperPanel,
    cycleWallpaper,
    workspaceFolders,
    workspaceActions,
    contextMenu,
    copyText: (text) => copyToSystemClipboard(text),
    desktopLayoutActions,
    openTabForFolder: (winId, folderPath) => tabActions.openTab(winId, folderPath),
    duplicatePaths,
    groupPathsIntoFolder,
    openBatchRename,
    compressPaths,
    extractArchive: extractArchiveAction,
    openPropertiesPro,
    gridZoomActions,
    showInFiles: (entry, workspace) => showFileInFilesView(entry, workspace),
    revealInFileView: (winId, targetPath) => locatePreviewFileInWindow(winId, targetPath),
    openFolderInLens: (folderPath, lensId, opts) =>
      prismClient && typeof prismClient.openFolderInLens === 'function'
        ? prismClient.openFolderInLens(folderPath, lensId, opts)
        : false,
    getPrismLenses: () => (prismLensRegistry ? prismLensRegistry.list() : []),
    onPreviewMutate: () => patch({ wmRefreshTick: (Number(state.wmRefreshTick) || 0) + 1 }),
    onFilesMutated: notifyToasterFilesMutated,
    onPinToDock: (paths, win) => toasterClient.dockOp({ op: 'pin', paths }, win),
    onDropToToaster: (toasterId, paths, win) => toasterClient.handleDropOnToaster(toasterId, paths, win),
    buildFolderWatchMenuItems: (entry, win) => {
      if (!entry || !entry.dir || !toasterClient) return []
      const tState = state.toaster || {}
      const watchers = folderWatchersForPath(tState.toasters || tState.instances, entry.path)
      const fileToasters = (Array.isArray(tState.toasters) ? tState.toasters : []).filter(
        (t) => t && !t.archived && t.inputMode !== 'event',
      )
      const out = []
      for (const w of watchers) {
        const tid = w.toasterId || w.id
        const rid = w.routeId || w.id
        const paused = Boolean(w.watch && !w.watch.enabled)
        const tripped = Boolean(w.watch && w.watch.tripped)
        out.push({
          label: `${w.icon || '🍞'} ${w.name}（${tripped ? '已熔断' : paused ? '已暂停' : '监听中'}）`,
          disabled: true,
        })
        out.push({
          label: `   打开「${w.name}」此目录产物`,
          onClick: () => {
            toasterClient.handleOutputs({ op: 'markSeen', toasterId: tid }, win)
            toasterClient.openPopover({
              toasterId: tid,
              winId: win && win.id ? win.id : '',
              preferDownward: true,
              initialScopeKey: entry.path,
            })
          },
        })
        out.push({
          label: `   立即补跑未处理文件（${w.name}）`,
          onClick: () => toasterClient.watchOp({ op: 'backfill', toasterId: tid, routeId: rid }, win),
        })
        out.push({
          label: tripped || paused ? `   ▶ 恢复监听（${w.name}）` : `   ⏸ 暂停监听（${w.name}）`,
          onClick: () =>
            toasterClient.watchOp({ op: tripped || paused ? 'resume' : 'pause', toasterId: tid, routeId: rid }, win),
        })
        out.push({
          label: `   管理路径路由（${w.name}）…`,
          onClick: () =>
            toasterClient.openManager({
              tab: 'routes',
              selectedId: tid,
              workspaceKey: win ? toasterClient.resolveWorkspaceKey(win) : '',
            }),
        })
        out.push({
          label: `   📦 收起此文件夹监听（${w.name}）`,
          onClick: () =>
            toasterClient.stashInstance({ id: tid, name: w.name }, win, { surface: 'folder', routeId: rid }),
        })
        out.push({ separator: true })
      }
      for (const t of fileToasters) {
        out.push({
          label: `＋ 绑定监听路由：${t.icon || '🍞'} ${t.name}`,
          onClick: () => toasterClient.openWatchBindDialog(t.id, entry.path, win),
        })
      }
      return out
    },
  })

  /* ----------------------------------------------------------------- */
  /* pieces                                                            */
  /* ----------------------------------------------------------------- */

  const icons = createIconPipeline({
    rpc,
    trace,
    getState: () => state,
    patch,
    imageExt: IMAGE_EXT,
  })

  let toasterClient = null
  let prismClient = null

  sessionTransferClient = createSessionTransferClient({
    getState: () => state,
    patch,
    rpc,
    notificationCenter,
    describeError,
    samePath,
    convCache,
    runtime: panelRuntime,
    folderSessions: (folderPath) => sessionMeta.folderSessions(folderPath),
    switchWindowSession: (winId, sid) => sessionActions.switchWindowSession(winId, sid),
    showAiPanel,
    bringToFront,
    loadSessions,
    loadWorkspaces,
    bumpManagerRefresh,
    onNativeSync: refreshNativeHostSessions,
    onTrashMutated: (detail) => {
      for (const win of state.windows || []) {
        if (win && win.kind === 'trash') loadTrash(win.id)
      }
      refreshTrashPresence()
      if (detail && (detail.kind === 'trash' || detail.kind === 'purge' || detail.kind === 'empty')) {
        const affected = new Set(Array.isArray(detail.sessionIds) ? detail.sessionIds.filter(Boolean) : [])
        const curFloats = Array.isArray(state.sidechatFloats) ? state.sidechatFloats : []
        const toClose = curFloats.filter((f) => f && (affected.has(f.sessionId) || affected.has(f.parentSessionId)))
        if (toClose.length > 0) {
          for (const fl of toClose) detachSidechatStream(fl.sessionId, true)
          const closeSet = new Set(toClose.map((f) => f.sessionId))
          patch({ sidechatFloats: curFloats.filter((f) => f && !closeSet.has(f.sessionId)) })
        }
        if (detail.kind === 'purge' || detail.kind === 'empty') {
          if (affected.size > 0) removeSidechatHiddenIds(Array.from(affected))
        }
        const curBubble = state.sidechatBubble
        if (curBubble && (detail.kind === 'empty' || affected.has(curBubble.parentSessionId))) {
          patch({ sidechatBubble: null })
        }
        const curMenu = state.sidechatHistoryMenu
        if (curMenu && (detail.kind === 'empty' || affected.has(curMenu.parentSessionId))) {
          patch({ sidechatHistoryMenu: null })
        }
      }
    },
    onToasterPromoted: (payload) => {
      if (toasterClient && typeof toasterClient.onPromotedComplete === 'function') {
        toasterClient.onPromotedComplete(payload)
      }
    },
    onSessionsMoved: (detail) => {
      applySidechatMoveRemaps(detail)
    },
    getLiveConvForSession: (sid) => {
      for (const win of state.windows || []) {
        const units = panelRuntime.unitsOfWindow(win.id)
        for (const u of units) {
          if (
            u &&
            u.sessionId === sid &&
            u.ai &&
            u.ai.conv &&
            Array.isArray(u.ai.conv.rows) &&
            u.ai.conv.rows.length > 0
          ) {
            return u.ai.conv
          }
        }
      }
      return null
    },
  })

  workspaceRelocateClient = createWorkspaceRelocateClient({
    getState: () => state,
    patch,
    rpc,
    notificationCenter,
    setTip,
    describeError,
    loadWorkspaces,
    loadSessions,
    bumpManagerRefresh,
    refreshPath,
    runtime: panelRuntime,
    convCache,
    switchWindowSession: (winId, sid) => sessionActions.switchWindowSession(winId, sid),
    onSidechatRemaps: (detail) => applySidechatMoveRemaps(detail),
    getStorage: desktopStorage,
  })

  toasterClient = createToasterClient({
    getState: () => state,
    patch,
    rpc,
    setTip,
    pushToast,
    describeError,
    refreshPath,
    previewFileInWindow,
    openFileDirectly,
    navigateWindow,
    openWindow,
    closeWorkspaceManager,
    openHostSession: openSessionInHost,
    switchWindowSession: (winId, sid) => sessionActions.switchWindowSession(winId, sid),
    loadSessions,
    loadWorkspaces,
    ensureWorkspaceFor,
    getWindowAiSnapshot: (winId) => {
      const mw = panelRuntime.stateWindow(winId)
      const hidden = Boolean(mw && mw.panels && mw.panels.ai && mw.panels.ai.hidden)
      const sessionId = String(panelRuntime.activeSessionOf(winId) || '')
      return { sessionId, hidden }
    },
    hideAiPanel: (winId) => {
      const mw = panelRuntime.stateWindow(winId)
      if (mw && mw.panels && mw.panels.ai && !mw.panels.ai.hidden) {
        panelActions.togglePanel(winId, 'ai')
      }
    },
    folderSessions: (folderPath) => sessionMeta.folderSessions(folderPath),
    bringToFront,
    addAiReferences: references.add,
    showAiPanel,
    focusWindowInput: viewState.focusInput,
    drag,
    sessionTransfer: sessionTransferClient,
    notificationCenter,
    onLocateOutputs: (dir, paths) => locateOutputsInFilesView(dir, paths).catch(() => {}),
    normalizeWorkspaceKey,
    baseName,
    dirName,
  })

  const toasterLiveStream = createToasterLiveStream({ rpc })
  let lastSyncedToasterBatches = null
  let lastSyncedToasterTestRun = null
  store.subscribe(() => {
    const nextBatches = state && state.toaster ? state.toaster.batches : null
    const nextTestRun = state && state.toaster ? state.toaster.testRun : null
    if (nextBatches === lastSyncedToasterBatches && nextTestRun === lastSyncedToasterTestRun) return
    lastSyncedToasterBatches = nextBatches
    lastSyncedToasterTestRun = nextTestRun
    toasterLiveStream.syncActiveJobs(Array.isArray(nextBatches) ? nextBatches : [], nextTestRun || null)
  })

  const openToasterFileLink = (filePath, _line, win) => {
    if (!filePath) return
    const targetWin = win || focusedWindow()
    if (targetWin && targetWin.id) {
      previewFileInWindow(targetWin.id, filePath)
    } else {
      openFileDirectly(filePath)
    }
  }

  const prismIconCache = createPrismIconCache()
  const prismLensRegistry = createLensRegistry()
  prismLensRegistry.register(DEFAULT_BRIEFING_LENS)
  prismLensRegistry.register(DEFAULT_GAZETTE_LENS)
  let prismLensesRev = 0
  const unsubPrismLenses = prismLensRegistry.subscribe(() => {
    prismLensesRev += 1
    patch({ _prismLensesRev: prismLensesRev })
  })

  prismClient = createPrismClient({
    getState: () => state,
    patch,
    patchWindow,
    windowById: (id) => windowById(id),
    navigateWindow: (id, target, opts) => navigateWindow(id, target, opts),
    openWindow: (target, opts) => openWindow(target, opts),
    bringToFront,
    samePath,
    baseName,
    rpc,
    setTip,
    onGazetteNotify: (notice) => {
      if (!notificationCenter || !notice) return
      let persistedKey = ''
      if (notice.persistInCenter === true) {
        persistedKey = String(
          notice.issueId || `${notice.kind || 'gazette'}:${notice.path || ''}:${notice.label || ''}`,
        )
        const prev = Array.isArray(state.gazetteNotices) ? state.gazetteNotices : []
        const entry = {
          id: `gzn-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
          key: persistedKey,
          kind: String(notice.kind || 'gazette-published'),
          icon: String(notice.icon || '🗞️'),
          label: String(notice.label || '专属报道已发行'),
          detailText: String(notice.detailText || ''),
          actionHint: String(notice.actionHint || '点击阅读本期'),
          path: String(notice.path || ''),
          issueId: String(notice.issueId || ''),
          issueLabel: String(notice.issueLabel || ''),
          createdAt: Date.now(),
        }
        patch({
          gazetteNotices: [entry].concat(prev.filter((item) => item && item.key !== persistedKey)).slice(0, 20),
        })
      }
      const rawOnClick = typeof notice.onClick === 'function' ? notice.onClick : null
      notificationCenter.showNotice({
        kind: notice.kind || 'gazetteNotice',
        icon: notice.icon || '🗞️',
        label: notice.label || '专属报道通知',
        detailText: notice.detailText || '',
        actionHint: notice.actionHint || '',
        status: notice.status || 'done',
        replaceKey: typeof notice.replaceKey === 'string' ? notice.replaceKey : '',
        autoDismissMs: Number.isFinite(Number(notice.autoDismissMs)) ? Number(notice.autoDismissMs) : 10000,
        onClick: rawOnClick
          ? () => {
              if (persistedKey) {
                patch({
                  gazetteNotices: (state.gazetteNotices || []).filter((item) => item && item.key !== persistedKey),
                })
              }
              rawOnClick()
            }
          : undefined,
      })
    },
    describeError,
    panelActions,
    panelRuntime,
  })

  // Lazy Toaster UI bundle (`client-toaster.js` + TOASTER_CSS): rebuilt whenever chunk mod identity changes.
  let realToasterMod = null
  let realToasterUi = null
  function ensureRealToasterUi(mod) {
    if (realToasterUi && realToasterMod === mod) return realToasterUi
    realToasterMod = mod
    if (mod && typeof mod.TOASTER_CSS === 'string') mountChunkStyle('toaster', mod.TOASTER_CSS)
    realToasterUi = {
      popover: mod.createToasterPopover({
        h,
        React,
        getState: () => state,
        patch,
        setTip,
        rpc,
        toasterClient,
        liveStream: toasterLiveStream,
        icons,
        glyphFor,
        getMarkdownProvider: () => markdownProvider,
        onOpenFileLink: openToasterFileLink,
      }),
      rail: mod.createToasterRail({
        h,
        React,
        createPortal,
        getState: () => state,
        patch,
        drag,
        icons,
        toasterClient,
        liveStream: toasterLiveStream,
        workspaceFolders,
        prismIconCache,
        prismLensRegistry,
        prismClient,
      }),
      manager: mod.createToasterManager({
        h,
        React,
        getState: () => state,
        toasterClient,
        liveStream: toasterLiveStream,
        drag,
        focusedWindow,
        getMarkdownProvider: () => markdownProvider,
        onOpenFileLink: openToasterFileLink,
      }),
      wizard: mod.createToasterWizard({
        h,
        React,
        getState: () => state,
        toasterClient,
        liveStream: toasterLiveStream,
        drag,
        focusedWindow,
        getMarkdownProvider: () => markdownProvider,
        onOpenFileLink: openToasterFileLink,
      }),
      wheel: mod.createToasterWheel({
        h,
        React,
        getState: () => state,
        drag,
        toasterClient,
        focusedWindow,
      }),
    }
    return realToasterUi
  }

  const renderToasterFloatingFallback = (child, key) =>
    h(
      'div',
      {
        key,
        style: {
          position: 'fixed',
          top: '18%',
          left: '50%',
          transform: 'translateX(-50%)',
          zIndex: 9715,
          minWidth: '280px',
          maxWidth: '420px',
          borderRadius: '12px',
          background: 'rgba(26,28,36,.96)',
          border: '1px solid rgba(255,255,255,.18)',
          boxShadow: '0 20px 54px rgba(0,0,0,.62)',
          padding: '12px',
        },
        onPointerDown: (event) => event.stopPropagation(),
        onClick: (event) => event.stopPropagation(),
      },
      child,
    )

  const toasterPopover = {
    ToasterPopover(props) {
      const chunk = lazyChunkShell.useChunk('toaster', { enabled: true, cssKey: 'TOASTER_CSS' })
      if (chunk.status === 'error') {
        return renderToasterFloatingFallback(
          h(lazyChunkShell.ErrorCard, {
            label: '面包机浮窗加载失败',
            error: chunk.error,
            onRetry: chunk.retry,
            onClose: props && props.onClose,
          }),
          'toaster-pop-err',
        )
      }
      if (chunk.status !== 'ready' || !chunk.mod) {
        return renderToasterFloatingFallback(
          h(lazyChunkShell.LoadingCard, { label: '正在加载面包机…' }),
          'toaster-pop-load',
        )
      }
      const ui = ensureRealToasterUi(chunk.mod)
      return h(ui.popover.ToasterPopover, props)
    },
  }

  const toasterRail = {
    ToasterRail(props) {
      const chunk = lazyChunkShell.useChunk('toaster', { enabled: true, cssKey: 'TOASTER_CSS' })
      if (chunk.status === 'error') {
        return h(
          'div',
          {
            className: 'fm-toaster-rail-fallback',
            style: { flex: '0 0 56px', width: '56px', minWidth: '56px', overflow: 'hidden' },
          },
          h(lazyChunkShell.ErrorCard, {
            label: '加载失败',
            error: chunk.error,
            onRetry: chunk.retry,
          }),
        )
      }
      if (chunk.status !== 'ready' || !chunk.mod) {
        return h(
          'div',
          {
            className: 'fm-toaster-rail-fallback',
            style: { flex: '0 0 56px', width: '56px', minWidth: '56px', overflow: 'hidden' },
          },
          h(lazyChunkShell.LoadingCard, { label: '加载中…' }),
        )
      }
      const ui = ensureRealToasterUi(chunk.mod)
      return h(ui.rail.ToasterRail, props)
    },
  }

  const toasterManager = {
    ToasterManagerModal(props) {
      const chunk = lazyChunkShell.useChunk('toaster', { enabled: true, cssKey: 'TOASTER_CSS' })
      if (chunk.status === 'error') {
        return renderToasterFloatingFallback(
          h(lazyChunkShell.ErrorCard, {
            label: '面包机管理面板加载失败',
            error: chunk.error,
            onRetry: chunk.retry,
            onClose: () => patch({ toasterManager: null }),
          }),
          'toaster-mgr-err',
        )
      }
      if (chunk.status !== 'ready' || !chunk.mod) {
        return renderToasterFloatingFallback(
          h(lazyChunkShell.LoadingCard, { label: '正在加载面包机管理…' }),
          'toaster-mgr-load',
        )
      }
      const ui = ensureRealToasterUi(chunk.mod)
      return h(ui.manager.ToasterManagerModal, props)
    },
  }

  const toasterWizard = {
    ToasterWizardModal(props) {
      const chunk = lazyChunkShell.useChunk('toaster', { enabled: true, cssKey: 'TOASTER_CSS' })
      if (chunk.status === 'error') {
        return renderToasterFloatingFallback(
          h(lazyChunkShell.ErrorCard, {
            label: '面包机向导加载失败',
            error: chunk.error,
            onRetry: chunk.retry,
            onClose: () => patch({ toasterWizard: null }),
          }),
          'toaster-wiz-err',
        )
      }
      if (chunk.status !== 'ready' || !chunk.mod) {
        return renderToasterFloatingFallback(
          h(lazyChunkShell.LoadingCard, { label: '正在加载面包机向导…' }),
          'toaster-wiz-load',
        )
      }
      const ui = ensureRealToasterUi(chunk.mod)
      return h(ui.wizard.ToasterWizardModal, props)
    },
  }

  const toasterTopbar = createToasterTopbar({
    h,
    React,
    getState: () => state,
    patch,
    drag,
    toasterClient,
    liveStream: toasterLiveStream,
    focusedWindow,
  })

  const toasterWheel = {
    ToasterWheel(props) {
      const enabled = Boolean(props && props.enabled)
      const [dragSeen, setDragSeen] = React.useState(() => Boolean(chunkLoader.getLoaded('toaster')))
      const retryRef = React.useRef(null)
      const chunkStatusRef = React.useRef('idle')
      React.useEffect(() => {
        if (!enabled || !drag || typeof drag.subscribe !== 'function') return undefined
        return drag.subscribe((active) => {
          if (!active) return
          if (!dragSeen) setDragSeen(true)
          else if (chunkStatusRef.current === 'error' && typeof retryRef.current === 'function') retryRef.current()
        })
      }, [enabled, dragSeen])
      const shouldLoad = enabled && (dragSeen || Boolean(chunkLoader.getLoaded('toaster')))
      const chunk = lazyChunkShell.useChunk('toaster', { enabled: shouldLoad, cssKey: 'TOASTER_CSS' })
      chunkStatusRef.current = chunk.status
      retryRef.current = chunk.retry
      if (!shouldLoad || chunk.status !== 'ready' || !chunk.mod) return null
      const ui = ensureRealToasterUi(chunk.mod)
      return h(ui.wheel.ToasterWheel, props)
    },
  }

  const DesktopIcon = createDesktopIcon(h)

  const entryItem = createEntryItem({
    h,
    getState: () => state,
    patch,
    icons,
    glyphFor,
    selection,
    drag,
    mutations,
    workspaceFolders,
    prismIconCache,
    prismLensRegistry,
    onDropToasterOnFolder: (toasterId, folderPath, surfaceId) => {
      const win = surfaceId && surfaceId !== 'desktop' ? windowById(surfaceId) : focusedWindow()
      toasterClient.openWatchBindDialog(toasterId, folderPath, win)
    },
    onDropToasterOnFile: (toasterId, filePath, surfaceId) => {
      const win = surfaceId && surfaceId !== 'desktop' ? windowById(surfaceId) : focusedWindow()
      toasterClient.handleDropOnToaster(toasterId, [filePath], win)
    },
    onFolderWatchBadgeClick: (event, folderEntry, watchers, surfaceId) => {
      const win = surfaceId && surfaceId !== 'desktop' ? windowById(surfaceId) : focusedWindow()
      toasterClient.openFolderWatchersMenu(event, folderEntry, watchers, win)
    },
    onFolderPrismBadgeClick: (_event, folderEntry, surfaceId) => {
      const win = surfaceId && surfaceId !== 'desktop' ? windowById(surfaceId) : null
      prismClient.openFolderInPrism(folderEntry.path, { surfaceId, win })
    },
    onFolderPrismBadgeContextMenu: (event, folderEntry, surfaceId) => {
      const win = surfaceId && surfaceId !== 'desktop' ? windowById(surfaceId) : null
      prismClient.openBadgeContextMenu(event, folderEntry, { surfaceId, win })
    },
  })
  const fileList = createFileList({ h, entryItem })
  const columnView = createColumnView({
    h,
    React,
    getState: () => state,
    icons,
    glyphFor,
    workspaceFolders,
    drag,
    marquee,
    selection,
    prismIconCache,
    prismLensRegistry,
    onDropToasterOnFolder: (toasterId, folderPath, surfaceId) => {
      const win = surfaceId && surfaceId !== 'desktop' ? windowById(surfaceId) : focusedWindow()
      toasterClient.openWatchBindDialog(toasterId, folderPath, win)
    },
    onDropToasterOnFile: (toasterId, filePath, surfaceId) => {
      const win = surfaceId && surfaceId !== 'desktop' ? windowById(surfaceId) : focusedWindow()
      toasterClient.handleDropOnToaster(toasterId, [filePath], win)
    },
    onFolderWatchBadgeClick: (event, folderEntry, watchers, surfaceId) => {
      const win = surfaceId && surfaceId !== 'desktop' ? windowById(surfaceId) : focusedWindow()
      toasterClient.openFolderWatchersMenu(event, folderEntry, watchers, win)
    },
    onFolderPrismBadgeClick: (_event, folderEntry, surfaceId) => {
      const win = surfaceId && surfaceId !== 'desktop' ? windowById(surfaceId) : null
      prismClient.openFolderInPrism(folderEntry.path, { surfaceId, win })
    },
    onFolderPrismBadgeContextMenu: (event, folderEntry, surfaceId) => {
      const win = surfaceId && surfaceId !== 'desktop' ? windowById(surfaceId) : null
      prismClient.openBadgeContextMenu(event, folderEntry, { surfaceId, win })
    },
  })
  function useOverlayChunkWithFeedback(enabled, label) {
    const chunk = lazyChunkShell.useChunk('ui-overlays', { enabled, cssKey: 'OVERLAYS_CSS' })
    const reportedErrRef = React.useRef(null)
    React.useEffect(() => {
      if (enabled && chunk.status === 'error' && chunk.error !== reportedErrRef.current) {
        reportedErrRef.current = chunk.error
        setTip(`${label}加载失败：${String((chunk.error && chunk.error.message) || chunk.error || '请重试')}`)
      } else if (chunk.status !== 'error') {
        reportedErrRef.current = null
      }
    }, [enabled, chunk.status, chunk.error])
    return chunk
  }
  let realBatchRenameMod = null
  let realBatchRenameUi = null
  function ensureRealBatchRenameUi(mod) {
    if (realBatchRenameUi && realBatchRenameMod === mod) return realBatchRenameUi
    realBatchRenameMod = mod
    realBatchRenameUi = mod.createBatchRenameDialog({ h, React, patch })
    return realBatchRenameUi
  }
  const batchRenameUi = {
    BatchRenameDialog(props) {
      const chunk = lazyChunkShell.useChunk('ui-overlays', { enabled: true, cssKey: 'OVERLAYS_CSS' })
      if (chunk.status === 'error') {
        return h(lazyChunkShell.ErrorCard, {
          label: '批量重命名加载失败',
          error: chunk.error,
          onRetry: chunk.retry,
          onClose: props && typeof props.onClose === 'function' ? props.onClose : () => patch({ batchRename: null }),
        })
      }
      if (chunk.status !== 'ready' || !chunk.mod || typeof chunk.mod.createBatchRenameDialog !== 'function') {
        return h(lazyChunkShell.LoadingCard, { label: '正在加载批量重命名…' })
      }
      return h(ensureRealBatchRenameUi(chunk.mod).BatchRenameDialog, props)
    },
  }
  let realPropertiesMod = null
  let realPropertiesUi = null
  function ensureRealPropertiesUi(mod) {
    if (realPropertiesUi && realPropertiesMod === mod) return realPropertiesUi
    realPropertiesMod = mod
    realPropertiesUi = mod.createPropertiesDialog({ h, React, patch, t, rpc, copyText: copyToSystemClipboard })
    return realPropertiesUi
  }
  const propertiesProUi = {
    PropertiesDialog(props) {
      const chunk = lazyChunkShell.useChunk('ui-overlays', { enabled: true, cssKey: 'OVERLAYS_CSS' })
      if (chunk.status === 'error') {
        return h(lazyChunkShell.ErrorCard, {
          label: '属性面板加载失败',
          error: chunk.error,
          onRetry: chunk.retry,
          onClose: props && typeof props.onClose === 'function' ? props.onClose : () => patch({ properties: null }),
        })
      }
      if (chunk.status !== 'ready' || !chunk.mod || typeof chunk.mod.createPropertiesDialog !== 'function') {
        return h(lazyChunkShell.LoadingCard, { label: '正在加载属性…' })
      }
      return h(ensureRealPropertiesUi(chunk.mod).PropertiesDialog, props)
    },
  }
  const uiDialogs = createDialogComponents({
    h,
    React,
    patch,
    t,
    clipboard,
    BatchRenameDialog: batchRenameUi.BatchRenameDialog,
    PropertiesDialog: propertiesProUi.PropertiesDialog,
  })

  const sessionMenu = createSessionMenu({
    getState: () => state,
    patch,
    rpc,
    samePath,
    sessionMeta,
    sessionActions,
    loadSessions,
    loadWorkspaces,
    onMutated: bumpManagerRefresh,
    resetWindowAi,
    setTip,
    describeError,
    openConcurrentSession,
    trashSessions: (items) => sessionTransferClient.trashSessions(items),
    runtime: panelRuntime,
  })

  let realTrashBodyMod = null
  let realTrashBody = null
  function ensureRealTrashBody(mod) {
    if (realTrashBody && realTrashBodyMod === mod) return realTrashBody
    realTrashBodyMod = mod
    realTrashBody = mod.createTrashBody({
      h,
      React,
      getState: () => state,
      patch,
      t,
      mutations,
      loadTrash,
      getDeletedWorkspaces: workspaceActions.getDeleted,
      baseName,
      restoreWorkspace: workspaceActions.restoreWorkspace,
      restoreWorkspaces: workspaceActions.restoreWorkspaces,
      confirmRestoreWorkspaces: workspaceActions.confirmRestoreWorkspaces,
      forgetWorkspace: workspaceActions.forgetWorkspace,
      forgetWorkspaces: workspaceActions.forgetWorkspaces,
      confirmForgetWorkspaces: workspaceActions.confirmForgetWorkspaces,
      emptyDeletedWorkspaces: workspaceActions.emptyDeletedWorkspaces,
      restoreTrashedSessions: (items) => sessionTransferClient.restoreTrashedSessions(items),
      confirmRestoreTrashedSessions: (items) => sessionTransferClient.confirmRestoreTrashedSessions(items),
      purgeTrashedSessions: (items) => sessionTransferClient.confirmPurgeTrashedSessions(items),
      emptyTrashedSessions: () => sessionTransferClient.confirmEmptyTrashedSessions(),
      loadTrashedSessions: () => sessionTransferClient.loadTrashedSessions(),
      contextMenu,
      drag,
    })
    return realTrashBody
  }
  const trashBody = {
    TrashBody(props) {
      const chunk = lazyChunkShell.useChunk('ui-overlays', { enabled: true, cssKey: 'OVERLAYS_CSS' })
      if (chunk.status === 'error') {
        return h(lazyChunkShell.ErrorCard, {
          label: '回收站视图加载失败',
          error: chunk.error,
          onRetry: chunk.retry,
        })
      }
      if (chunk.status !== 'ready' || !chunk.mod || typeof chunk.mod.createTrashBody !== 'function') {
        return h(lazyChunkShell.LoadingCard, { label: '正在加载回收站…' })
      }
      const ui = ensureRealTrashBody(chunk.mod)
      return h(ui.TrashBody, props)
    },
    selectAll: () =>
      realTrashBody && typeof realTrashBody.selectAll === 'function' ? realTrashBody.selectAll() : false,
    deleteSelected: () =>
      realTrashBody && typeof realTrashBody.deleteSelected === 'function' ? realTrashBody.deleteSelected() : false,
  }

  /**
   * Write text to the system clipboard. Browser writes can fail in the
   * embedded page (focus/permission policy), so fall back to a DOM copy and
   * finally to the Host process. This is the single copy path used by message
   * rows, turn tails, code blocks and the selected-text context menu.
   */
  async function copyToSystemClipboard(text) {
    const value = String(text || '')
    if (!value) return false
    // The embedded page can resolve `navigator.clipboard.writeText` without
    // actually reaching the OS clipboard. On Windows the Host owns the real
    // system clipboard, so write there first; keep the browser paths as a
    // portable fallback for non-Windows hosts or a missing plugin bridge.
    try {
      const valueFromHost = await rpc('clipboardWrite', { text: value })
      if (valueFromHost && valueFromHost.ok) return true
    } catch (error) {
      /* Fall through to the browser paths. */
    }
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(value)
        return true
      }
    } catch (error) {
      /* Fall back to the DOM path. */
    }
    try {
      const area = document.createElement('textarea')
      area.value = value
      area.setAttribute('readonly', '')
      area.style.position = 'fixed'
      area.style.left = '-9999px'
      area.style.top = '0'
      document.body.appendChild(area)
      area.select()
      const ok = document.execCommand('copy')
      document.body.removeChild(area)
      return Boolean(ok)
    } catch (error) {
      return false
    }
  }

  try {
    markdownView = createMarkdownView({
      h,
      React,
      uiPrimitives,
      rpc,
      highlighter,
      trace,
      copyText: copyToSystemClipboard,
      markdownCacheLimit: 96,
    })
  } catch (error) {
    markdownView = null
    trace('markdown-provider-unavailable', { message: String((error && error.message) || error) })
  }
  // Consumers only see this port. With no engine it still returns plain-text
  // fallbacks, so Markdown/highlighting is optional rather than load-bearing.
  const markdownProvider = createMarkdownProvider({ h, view: markdownView, trace })

  /**
   * A turn finished: release the workspace FIFO slot when it belongs to this
   * session. The composer's send job also completes on failure/timeout.
   */
  function completeQueueTurn(sessionId) {
    sendQueues.completeBySession(sessionId)
  }

  // Timer handles owned by this factory instance; plugin teardown clears them.
  let queueTimer = 0
  let queueIdleRounds = new Map()
  /**
   * Safety net for completions the stream cannot observe (the origin window
   * closed, direct follow fell back): once an accepted entry's session reports
   * `running !== true` for two consecutive reads, the slot is released.
   */
  function startQueueTicker() {
    if (queueTimer) return
    queueTimer = setInterval(() => {
      for (const key of sendQueues.keys()) {
        const entry = sendQueues.inFlight(key)
        if (!entry) {
          queueIdleRounds.delete(key)
          continue
        }
        if (!entry.accepted) {
          if (Date.now() - entry.at > 120000) sendQueues.complete(key, entry.id)
          continue
        }
        rpc('sessionState', { sessionId: entry.sessionId })
          .then((snapshot) => {
            const current = sendQueues.inFlight(key)
            if (!current || current.id !== entry.id) return
            if (snapshot && snapshot.running === true) {
              queueIdleRounds.set(key, 0)
              return
            }
            const rounds = (queueIdleRounds.get(key) || 0) + 1
            queueIdleRounds.set(key, rounds)
            capClientMap(queueIdleRounds)
            if (rounds >= 2) {
              queueIdleRounds.delete(key)
              sendQueues.complete(key, entry.id)
            }
          })
          .catch(() => {})
      }
    }, 900)
    if (queueTimer && typeof queueTimer.unref === 'function') queueTimer.unref()
  }

  const rowsView = createRowsView({
    h,
    React,
    createPortal,
    rpc,
    uiPrimitives,
    markdownProvider,
    copyText: copyToSystemClipboard,
    contextMenu,
    compactDiag,
  })

  const aiTurnJumpers = new Map()
  const pendingTurnJumps = new Map()
  const clearTurnJump = (k) => {
    clearTimeout(pendingTurnJumps.get(k)?.timer)
    pendingTurnJumps.delete(k)
  }
  const unitSid = (u) => u?.sessionId || u?.ai?.sessionId || ''
  const findJumper = (k, sid) => {
    const u = (sid && panelRuntime.unitsOfWindow(k).find((x) => unitSid(x) === sid)) || activeUnitOf(k)
    return { fn: (u && aiTurnJumpers.get(u.id)) || aiTurnJumpers.get(k), cur: unitSid(u) }
  }
  const flushTurnJump = (k, sid) => {
    const p = pendingTurnJumps.get(k)
    if (!p) return
    const { fn, cur } = findJumper(k, sid || p.sid)
    if (!fn || (p.sid && cur && cur !== p.sid)) return
    clearTurnJump(k)
    Promise.resolve(fn(p.t, { targetSeq: p.s, expandToFull: p.exp })).catch(() => {})
  }
  const registerTurnJumper = (id, fn) => {
    const k = String(id || '')
    if (!k || typeof fn !== 'function') return () => {}
    aiTurnJumpers.set(k, fn)
    pendingTurnJumps.forEach((_, wk) => flushTurnJump(wk))
    return () => aiTurnJumpers.get(k) === fn && aiTurnJumpers.delete(k)
  }

  /** Right-hand preview column: text or image for the selected entry. */
  const previewPanel = createPreviewPanel({
    h,
    React,
    getState: () => state,
    previewActions,
    markdownProvider,
    primitives: rowsView.primitives,
    scrollMemory,
    patchWindow,
    onPreviewFile: previewFileInWindow,
    onStepHistory: stepPreviewHistory,
    onLocateInFiles: locatePreviewFileInWindow,
    onUpstreamStart: (anchor) => {
      if (upstreamClient) upstreamClient.startBoard(anchor).catch(() => {})
    },
    onUpstreamOpenBoard: (boardId, winId) => {
      if (upstreamClient) upstreamClient.openBoard(boardId, { originWindowId: winId }).catch(() => {})
    },
    onUpstreamListBoards: (filePath) => (upstreamClient ? upstreamClient.listBoards(filePath) : Promise.resolve([])),
    onUpstreamOpenDiag: (opts) => {
      if (upstreamClient) upstreamClient.openDiagnostics(opts).catch(() => {})
    },
    onJumpToAiTurn: (winId, turnNum) => findJumper(winId).fn?.(turnNum),
    onLoadDiffFile: (winId, fileRelPath, opts) => {
      const w = rawWindow(winId)
      if (w && w.previewDiffData && w.previewDiffData.diffSource === 'ai-turn') {
        return loadTurnDiffFile(winId, fileRelPath, opts)
      }
      return prismClient && typeof prismClient.loadGitDiffFile === 'function'
        ? prismClient.loadGitDiffFile(winId, fileRelPath, opts)
        : null
    },
    onLoadDiffFiles: (winId, filePaths, opts) => {
      const w = rawWindow(winId)
      if (w && w.previewDiffData && w.previewDiffData.diffSource === 'ai-turn') {
        return loadTurnDiffFiles(winId, filePaths, opts)
      }
      return prismClient && typeof prismClient.loadGitDiffFiles === 'function'
        ? prismClient.loadGitDiffFiles(winId, filePaths, opts)
        : []
    },
    onOpenFolderInWindow: (winId, dirPath) => {
      const mw = panelRuntime.stateWindow(winId)
      if (mw && mw.panels && mw.panels.files && mw.panels.files.hidden) {
        panelActions.togglePanel(winId, 'files')
      }
      previewLoadSeq.set(winId, (previewLoadSeq.get(winId) || 0) + 1)
      patchWindow(
        winId,
        Object.assign(
          {
            previewPath: '',
            previewData: null,
            previewLoading: false,
            previewError: '',
            previewDiffData: null,
          },
          clearPdfUrl(winId),
        ),
      )
      navigateWindow(winId, dirPath)
    },
    onAskAiFolder: (winId, dirPath) => {
      if (!dirPath) return
      references.add(winId, [dirPath])
      showAiPanel(winId)
      viewState.focusInput(winId)
    },
    onExtractArchive: (archivePath, mode) => extractArchiveAction(archivePath, mode),
    setTip,
  })

  // Lazy Prism UI bundle (`client-prism.js` + PRISM_CSS): rebuilt whenever chunk mod identity changes.
  let realPrismMod = null
  let realPrismUi = null
  function ensureRealPrismUi(mod) {
    if (realPrismUi && realPrismMod === mod) return realPrismUi
    realPrismMod = mod
    if (mod && typeof mod.PRISM_CSS === 'string') mountChunkStyle('prism', mod.PRISM_CSS)
    const canvas = mod.createPrismCanvas({
      h,
      React,
      getState: () => state,
      prismClient,
      lensRegistry: prismLensRegistry,
      highlighter,
      uiPrimitives,
      onOpenImageLightbox: ({ src, alt, title } = {}) => {
        if (src) patch({ dialog: { kind: 'image', src, alt: alt || '', title: title || alt || '查看原图' } })
      },
      copyText: copyToSystemClipboard,
      onPreviewFile: (winId, filePath) => previewFileInWindow(winId, filePath),
      onOpenEntry: (entry, win) => menus.openEntry(entry, win),
      onContextMenu: (event, entry, win) => {
        if (contextMenu && typeof contextMenu.openAt === 'function') {
          contextMenu.openAt(event, {
            target: { kind: entry.dir ? 'folder' : 'file', entry },
            surface: { kind: 'prism-canvas', windowId: win.id, window: win, viewMode: win.viewMode || 'grid' },
            selection: { mode: 'single', count: 1, items: [entry.path] },
          })
          return
        }
        patch({
          menu: {
            x: event.clientX,
            y: event.clientY,
            items: menus.entryMenuItems(entry, { kind: 'prism-canvas', id: win.id, windowId: win.id, window: win }),
          },
        })
      },
      drag,
    })
    realPrismUi = {
      canvas,
      preflight: mod.createPrismPreflightModal({
        h,
        React,
        getState: () => state,
        prismClient,
        icons,
        glyphFor,
        workspaceFolders,
      }),
      pitch: mod.createGazettePitchModal({
        h,
        React,
        getState: () => state,
        prismClient,
        icons,
        glyphFor,
      }),
      progress: mod.createPrismProgressModal({
        h,
        React,
        getState: () => state,
        prismClient,
        icons,
        glyphFor,
      }),
      settings: mod.createPrismSettingsModal({
        h,
        React,
        getState: () => state,
        prismClient,
        copyText: copyToSystemClipboard,
        renderGazetteSettingsPane: canvas && canvas.gazetteLens ? canvas.gazetteLens.renderSettingsPane : null,
      }),
    }
    return realPrismUi
  }

  const prismCanvas = {
    lensRegistry: prismLensRegistry,
    PrismCanvas(props) {
      const chunk = lazyChunkShell.useChunk('prism', { enabled: true, cssKey: 'PRISM_CSS' })
      if (chunk.status === 'error') {
        return h(lazyChunkShell.ErrorCard, {
          label: '棱镜视图加载失败',
          error: chunk.error,
          onRetry: chunk.retry,
        })
      }
      if (chunk.status !== 'ready' || !chunk.mod) {
        return h(lazyChunkShell.LoadingCard, { label: '正在加载棱镜视图…' })
      }
      const ui = ensureRealPrismUi(chunk.mod)
      return h(ui.canvas.PrismCanvas, props)
    },
  }

  const prismPreflightModal = {
    PrismPreflightModal(props) {
      const chunk = lazyChunkShell.useChunk('prism', { enabled: true, cssKey: 'PRISM_CSS' })
      if (chunk.status === 'error') {
        return h(lazyChunkShell.ErrorCard, {
          label: '棱镜预检弹窗加载失败',
          error: chunk.error,
          onRetry: chunk.retry,
          onClose: () => prismClient && prismClient.closePreflight(),
        })
      }
      if (chunk.status !== 'ready' || !chunk.mod) {
        return h(lazyChunkShell.LoadingCard, { label: '正在加载棱镜预检…' })
      }
      const ui = ensureRealPrismUi(chunk.mod)
      return h(ui.preflight.PrismPreflightModal, props)
    },
  }

  const prismPitchModal = {
    GazettePitchModal(props) {
      const chunk = lazyChunkShell.useChunk('prism', { enabled: true, cssKey: 'PRISM_CSS' })
      if (chunk.status === 'error') {
        return h(lazyChunkShell.ErrorCard, {
          label: '专属报道选题弹窗加载失败',
          error: chunk.error,
          onRetry: chunk.retry,
          onClose: () => prismClient && prismClient.closeGazettePitch(),
        })
      }
      if (chunk.status !== 'ready' || !chunk.mod) {
        return h(lazyChunkShell.LoadingCard, { label: '正在加载专属报道…' })
      }
      const ui = ensureRealPrismUi(chunk.mod)
      return h(ui.pitch.GazettePitchModal, props)
    },
  }

  const prismProgressModal = {
    PrismProgressModal(props) {
      const chunk = lazyChunkShell.useChunk('prism', { enabled: true, cssKey: 'PRISM_CSS' })
      if (chunk.status === 'error') {
        return h(lazyChunkShell.ErrorCard, {
          label: '棱镜进度弹窗加载失败',
          error: chunk.error,
          onRetry: chunk.retry,
        })
      }
      if (chunk.status !== 'ready' || !chunk.mod) {
        return h(lazyChunkShell.LoadingCard, { label: '正在加载棱镜进度…' })
      }
      const ui = ensureRealPrismUi(chunk.mod)
      return h(ui.progress.PrismProgressModal, props)
    },
  }

  const prismSettingsModal = {
    PrismSettingsModal(props) {
      const chunk = lazyChunkShell.useChunk('prism', { enabled: true, cssKey: 'PRISM_CSS' })
      if (chunk.status === 'error') {
        return h(lazyChunkShell.ErrorCard, {
          label: '棱镜设置加载失败',
          error: chunk.error,
          onRetry: chunk.retry,
          onClose: () => prismClient && prismClient.closeSettings(),
        })
      }
      if (chunk.status !== 'ready' || !chunk.mod) {
        return h(lazyChunkShell.LoadingCard, { label: '正在加载棱镜设置…' })
      }
      const ui = ensureRealPrismUi(chunk.mod)
      return h(ui.settings.PrismSettingsModal, props)
    },
  }

  const turnSummaryClient = createTurnSummaryClient({ rpc })
  const phaseClient = createPhaseClient({ rpc, notificationCenter })

  const openAiUsageLedger = (options = null) => {
    const initialKind = options && typeof options.initialKind === 'string' ? options.initialKind : 'all'
    patch({ aiUsageLedger: { open: true, initialKind } })
  }
  const closeAiUsageLedger = () => {
    patch({ aiUsageLedger: { open: false, initialKind: 'all' } })
  }
  let realUsageLedgerMod = null
  let realUsageLedgerModal = null
  function ensureRealUsageLedgerModal(mod) {
    if (realUsageLedgerModal && realUsageLedgerMod === mod) return realUsageLedgerModal
    realUsageLedgerMod = mod
    realUsageLedgerModal = mod.createAiUsageLedgerModal({
      h,
      React,
      rpc,
      copyText: copyToSystemClipboard,
      setTip,
      onClose: closeAiUsageLedger,
    })
    return realUsageLedgerModal
  }
  const aiUsageLedgerModal = {
    AiUsageLedgerModal(props) {
      const open = !props || props.open !== false
      const chunk = lazyChunkShell.useChunk('ui-overlays', { enabled: open, cssKey: 'OVERLAYS_CSS' })
      if (!open) return null
      if (chunk.status === 'error') {
        return h(lazyChunkShell.ErrorCard, {
          label: 'AI 记账视图加载失败',
          error: chunk.error,
          onRetry: chunk.retry,
          onClose: closeAiUsageLedger,
        })
      }
      if (chunk.status !== 'ready' || !chunk.mod || typeof chunk.mod.createAiUsageLedgerModal !== 'function') {
        return h(lazyChunkShell.LoadingCard, { label: '正在加载 AI 记账…' })
      }
      const ui = ensureRealUsageLedgerModal(chunk.mod)
      return h(ui.AiUsageLedgerModal, props)
    },
  }

  // Sidechat ("顺便问一句") float streaming, bubble & all-history management (Wave 2).
  const sidechatStreams = new Map()
  const sidechatEntryUi = createSidechatEntryButton({ h, React })
  let realSidechatBubbleMod = null
  let realSidechatBubbleUi = null
  function ensureRealSidechatBubble(mod) {
    if (realSidechatBubbleUi && realSidechatBubbleMod === mod) return realSidechatBubbleUi
    realSidechatBubbleMod = mod
    realSidechatBubbleUi = mod.createSidechatBubble({ h, React })
    return realSidechatBubbleUi
  }
  const sidechatBubbleUi = {
    SidechatEntryButton: sidechatEntryUi.SidechatEntryButton,
    PhaseIncrementalButton: sidechatEntryUi.PhaseIncrementalButton,
    SidechatBubble(props) {
      const enabled = Boolean(props && props.bubble)
      const chunk = useOverlayChunkWithFeedback(enabled, '顺便提问气泡')
      if (!enabled || chunk.status !== 'ready' || !chunk.mod || typeof chunk.mod.createSidechatBubble !== 'function') {
        return null
      }
      return h(ensureRealSidechatBubble(chunk.mod).SidechatBubble, props)
    },
    SidechatHistoryPopover(props) {
      const enabled = Boolean(props && props.menu)
      const chunk = useOverlayChunkWithFeedback(enabled, '顺便提问历史面板')
      if (!enabled || chunk.status !== 'ready' || !chunk.mod || typeof chunk.mod.createSidechatBubble !== 'function') {
        return null
      }
      return h(ensureRealSidechatBubble(chunk.mod).SidechatHistoryPopover, props)
    },
  }

  // Held Messages ("待发消息") inline capsule + lazy-loaded 4-tab popover & undo toast.
  const heldEntryUi = createHeldEntryButton({ h, React })
  let realHeldPopoverMod = null
  let realHeldPopoverUi = null
  function ensureRealHeldPopover(mod) {
    if (realHeldPopoverUi && realHeldPopoverMod === mod) return realHeldPopoverUi
    realHeldPopoverMod = mod
    realHeldPopoverUi = mod.createHeldPopover({ h, React })
    return realHeldPopoverUi
  }

  function openHeldPopover({ winId, tab, anchorRect }) {
    if (!winId) return
    prewarmOverlayChunk()
    clearHeldPulse(winId)
    const cur = state.heldPopover
    const nextTab = String(tab || 'session')
    if (cur && cur.winId === winId && cur.tab === nextTab) {
      flushHeldEditBeforeClose()
      patch({ heldPopover: null })
      return
    }
    if (cur) flushHeldEditBeforeClose()
    patch({
      heldPopover: {
        winId,
        tab: nextTab,
        anchorRect: anchorRect || null,
      },
      menu: null,
    })
    loadHeldMessages().catch(() => {})
  }

  function getHeldCapsuleProps({ win, activeSessionId, isArchived, inputText, composerState }) {
    if (!win || win.kind === 'trash') return null
    const isNewMode = Boolean(win.newSessionMode === true || panelRuntime.isNewSessionMode(win.id))
    const effectiveSid = isNewMode ? '' : String(activeSessionId || '')
    const ctx = buildHeldClassificationContext(win, effectiveSid)
    const counts = countHeldBuckets(state.heldMessages, ctx)
    const refs = Array.isArray(composerState && composerState.references) ? composerState.references : []
    const autoRef = String((composerState && composerState.autoFolderRef) || '')
    const manualRefs = autoRef ? refs.filter((r) => r && !samePath(r.path, autoRef)) : refs
    const atts = Array.isArray(composerState && composerState.attachments) ? composerState.attachments : []
    const composerNonEmpty = hasHeldContent({ text: inputText, references: manualRefs, attachments: atts })
    const turnEndPulse = Boolean(
      effectiveSid && state.heldPulseByWindow && state.heldPulseByWindow[win.id] === effectiveSid,
    )
    const face = resolveCapsuleState({
      isArchived,
      composerNonEmpty,
      sessionCount: counts.session,
      workspaceCount: counts.workspace,
      detachedCount: counts.detached,
      allCount: counts.all,
      activeSessionId: effectiveSid,
      currentWorkspacePath: ctx.currentWorkspacePath,
      turnEndPulse,
    })
    return {
      mode: face.mode,
      label: face.label,
      badgeCount: face.badgeCount,
      alwaysPinned: face.alwaysPinned,
      turnEndPulse: face.turnEndPulse,
      bumping: state.heldBumpWinId === win.id,
      onHover: () => {
        prewarmOverlayChunk()
        if (turnEndPulse) clearHeldPulse(win.id)
      },
      onLeftClick: (anchorRect) => {
        if (face.mode === 'save') {
          composer.stashComposerToHeld(win.id).catch(() => {})
        } else {
          openHeldPopover({ winId: win.id, tab: face.defaultLeftTab, anchorRect })
        }
      },
      onRightClick: (anchorRect) => {
        openHeldPopover({ winId: win.id, tab: face.defaultRightTab, anchorRect })
      },
    }
  }

  const heldPopoverUi = {
    HeldPopoverHost(props) {
      const pop = props && props.popover
      const items = props && props.items
      const undo = props && props.undo
      const enabled = Boolean(pop && pop.winId)
      const chunk = useOverlayChunkWithFeedback(enabled, '待发消息')
      const win = enabled ? windowById(pop.winId) : null
      const isNewMode = Boolean(win && (win.newSessionMode === true || panelRuntime.isNewSessionMode(win.id)))
      const activeSid = win && !isNewMode ? String(panelRuntime.activeSessionOf(win.id) || '') : ''
      const classificationCtx = React.useMemo(
        () => buildHeldClassificationContext(win, activeSid),
        [
          win ? win.id : '',
          win ? win.path : '',
          win ? win.workspaceId : '',
          isNewMode,
          activeSid,
          state.sessions,
          state.workspaces,
          state.archivedIds,
          state.sessionsReady,
          state.workspacesReady,
          state.windows,
        ],
      )
      React.useEffect(() => {
        if (enabled && !win) patch({ heldPopover: null })
      }, [enabled, Boolean(win)])
      if (
        !enabled ||
        !win ||
        chunk.status !== 'ready' ||
        !chunk.mod ||
        typeof chunk.mod.createHeldPopover !== 'function'
      ) {
        return null
      }
      const archivedIds = Array.isArray(state.archivedIds) ? state.archivedIds : []
      const isArchived = Boolean(activeSid && archivedIds.includes(activeSid))
      const activeUnit = panelRuntime.activeUnitOf(win.id)
      const activeSessionBusy = Boolean(
        !isNewMode &&
        ((activeUnit && activeUnit.ai && activeUnit.ai.busy) || (aiOfWindow(win) && aiOfWindow(win).busy)),
      )
      const imageLimits = (state.info && state.info.attachments && state.info.attachments.limits) || null
      return h(ensureRealHeldPopover(chunk.mod).HeldPopover, {
        open: true,
        items: Array.isArray(items) ? items : [],
        activeTab: pop.tab || 'session',
        anchorRect: pop.anchorRect || null,
        classificationCtx,
        isArchived,
        activeSessionBusy,
        imageLimits,
        undo: undo || null,
        drag,
        flushRef: heldFlushRef,
        onChangeTab: (nextTab) => {
          if (!state.heldPopover) return
          patch({ heldPopover: Object.assign({}, state.heldPopover, { tab: String(nextTab || 'session') }) })
        },
        onClose: () => {
          if (state.heldPopover) patch({ heldPopover: null })
        },
        onCreate: createHeldItem,
        onUpdate: updateHeldItem,
        onDelete: (id) => deleteHeldItem(id, { soft: true }),
        onRestore: restoreHeldItem,
        onSend: (item) => composer.submitHeldMessage(win.id, item),
        onLoadToComposer: async (item) => {
          const res = await composer.loadHeldIntoComposer(win.id, item)
          if (res && res.ok) {
            patch({ heldPopover: null })
            viewState.focusInput(win.id)
          }
          return res
        },
        onReassign: (id) => reassignHeldItem(id, win.id),
        onJumpSession: (sid) => jumpHeldOriginSession(win.id, sid),
        onUploadBlob: uploadHeldBlob,
        onCheckRefs: checkHeldRefs,
        onTip: setTip,
      })
    },
    HeldUndoToastHost(props) {
      const undo = props && props.undo
      const enabled = Boolean(undo && undo.id)
      const chunk = useOverlayChunkWithFeedback(enabled, '待发撤销提示')
      if (!enabled || chunk.status !== 'ready' || !chunk.mod || typeof chunk.mod.createHeldPopover !== 'function') {
        return null
      }
      return h(ensureRealHeldPopover(chunk.mod).HeldUndoToast, {
        undo,
        onRestore: restoreHeldItem,
        onDismiss: clearHeldUndo,
      })
    },
  }

  function resolveSessionTitleById(sessionId, fallbackWinId) {
    const sid = String(sessionId || '')
    const sess = (state.sessions || []).find((item) => item && item.sessionId === sid)
    if (sess && sess.title) return String(sess.title)
    const win = fallbackWinId ? windowById(fallbackWinId) : null
    return win && win.path ? baseName(win.path) : sid ? sid.slice(-6) : '主会话'
  }

  function patchSidechatFloat(sessionId, updater) {
    const sid = String(sessionId || '')
    const current = Array.isArray(state.sidechatFloats) ? state.sidechatFloats : []
    if (!sid || current.length === 0) return
    let changed = false
    const next = current.map((f) => {
      if (!f || f.sessionId !== sid) return f
      const updated = typeof updater === 'function' ? updater(f) : Object.assign({}, f, updater)
      if (updated && updated !== f) changed = true
      return updated || f
    })
    if (changed) patch({ sidechatFloats: next })
  }

  function addSidechatHiddenId(sessionId) {
    const sid = String(sessionId || '').trim()
    if (!sid) return
    const cur = Array.isArray(state.sidechatSessionIds) ? state.sidechatSessionIds : []
    if (cur.includes(sid)) return
    patch({ sidechatSessionIds: cur.concat([sid]) })
  }

  function removeSidechatHiddenIds(ids) {
    const rm = new Set((Array.isArray(ids) ? ids : []).map((id) => String(id || '').trim()).filter(Boolean))
    if (rm.size === 0) return
    const cur = Array.isArray(state.sidechatSessionIds) ? state.sidechatSessionIds : []
    const next = cur.filter((id) => !rm.has(id))
    if (next.length !== cur.length) patch({ sidechatSessionIds: next })
  }

  function detachSidechatStream(sessionId, stopHostPump = true) {
    const sid = String(sessionId || '')
    const entry = sid ? sidechatStreams.get(sid) : null
    if (entry) {
      entry.stopOnDispose = Boolean(stopHostPump)
      entry.disposed = true
      if (entry.flushTimer) {
        clearTimeout(entry.flushTimer)
        entry.flushTimer = 0
      }
      if (Array.isArray(entry.bufferedFrames)) entry.bufferedFrames.length = 0
      if (entry.pollTimer) {
        clearInterval(entry.pollTimer)
        entry.pollTimer = 0
      }
      if (entry.direct && typeof entry.direct.close === 'function') {
        try {
          entry.direct.close()
        } catch {
          /* ignore */
        }
      }
      sidechatStreams.delete(sid)
    }
    if (stopHostPump && sid) {
      rpc('sessionStop', { sessionId: sid }).catch(() => {})
    }
  }

  function disposeAllSidechatStreams() {
    for (const sid of Array.from(sidechatStreams.keys())) {
      detachSidechatStream(sid, false)
    }
  }

  function applySidechatFrames(sessionId, frames, opts = {}) {
    if (!Array.isArray(frames) || frames.length === 0) return
    const current = (state.sidechatFloats || []).find((f) => f && f.sessionId === sessionId)
    if (!current) return
    const prevAi = current.ai || {}
    const conv =
      opts.reset || !prevAi.conv || prevAi.conv.sessionId !== sessionId ? createConversation(sessionId) : prevAi.conv
    const beforeCount = Array.isArray(conv.rows) ? conv.rows.length : 0
    for (const frame of frames) {
      if (!frame || typeof frame !== 'object') continue
      applyFrame(conv, frame)
    }
    const nextBusy = deriveSidechatBusyFromFrames(current.busy, conv, frames)
    const echoIds = collectUserEchoRequestIds(frames)
    const prevPending = Array.isArray(prevAi.pending) ? prevAi.pending : []
    const nextPending =
      echoIds.size > 0 && prevPending.length > 0 ? settlePendingEntries(prevPending, echoIds) : prevPending
    const hasTurnEnd = frames.some(
      (fr) =>
        fr &&
        fr.type === 'event' &&
        fr.event &&
        (fr.event.type === 'turn/end' || fr.event.type === 'turn/error' || fr.event.type === 'turn/cancelled'),
    )
    if (hasTurnEnd) completeQueueTurn(sessionId)
    const wantUserScroll = Boolean(prevAi.pendingUserScroll)
    patchSidechatFloat(sessionId, (f) =>
      Object.assign({}, f, {
        busy: nextBusy,
        ai: Object.assign({}, f.ai || {}, {
          sessionId,
          conv,
          rows: conv.rows,
          busy: nextBusy,
          loading: false,
          error: null,
          pending: nextPending,
          ...(wantUserScroll ? { pendingUserScroll: false } : {}),
        }),
      }),
    )
    if (
      typeof polling.refreshQueue === 'function' &&
      (echoIds.size > 0 ||
        hasTurnEnd ||
        nextBusy !== Boolean(current.busy) ||
        frames.some((fr) => fr && fr.type === 'snapshot'))
    ) {
      polling.refreshQueue('sidechat:' + sessionId, sessionId).catch(() => {})
    }
    if (wantUserScroll) {
      viewState.scrollToEnd('sidechat:' + sessionId, true)
    } else if (nextBusy || conv.live || (Array.isArray(conv.rows) && conv.rows.length > beforeCount)) {
      viewState.scrollToEnd('sidechat:' + sessionId, false)
    }
  }

  function attachSidechatStream(sessionId) {
    const sid = String(sessionId || '')
    if (!sid) return
    const existing = sidechatStreams.get(sid)
    if (existing && !existing.disposed) return
    const entry = {
      sessionId: sid,
      cursor: 0,
      direct: null,
      directLive: false,
      snapshotApplied: false,
      retriedFollow: false,
      pollTimer: 0,
      flushTimer: 0,
      bufferedFrames: [],
      draining: false,
      disposed: false,
      stopOnDispose: true,
    }
    sidechatStreams.set(sid, entry)

    const flushBuffered = () => {
      entry.flushTimer = 0
      if (entry.disposed || entry.bufferedFrames.length === 0) return
      const batch = entry.bufferedFrames.splice(0)
      if (batch.some((fr) => fr && fr.type === 'snapshot')) entry.snapshotApplied = true
      applySidechatFrames(sid, batch)
    }

    const enqueueDirectFrames = (frames) => {
      if (entry.disposed || !Array.isArray(frames) || frames.length === 0) return
      entry.bufferedFrames.push(...frames)
      if (!entry.flushTimer) {
        entry.flushTimer = setTimeout(flushBuffered, 16)
      }
    }

    const settleFloatLoading = (errText = '') => {
      if (entry.disposed) return
      patchSidechatFloat(sid, (f) => {
        const prevAi = (f && f.ai) || {}
        const hasRows = Array.isArray(prevAi.rows) && prevAi.rows.length > 0
        return Object.assign({}, f, {
          busy: false,
          ai: Object.assign({}, prevAi, {
            loading: false,
            busy: false,
            ...(!hasRows && errText ? { error: errText } : {}),
          }),
        })
      })
    }

    // Seed transcript history via `sessionEvents` in parallel with `sessionFollow`
    // so migrated / cold Sidechats display immediately even if WS or follow lags.
    rpc('sessionEvents', { sessionId: sid, maxMessages: 200 })
      .then((res) => {
        if (entry.disposed || entry.snapshotApplied) return
        const records = Array.isArray(res && res.records)
          ? res.records
          : Array.isArray(res && res.events)
            ? res.events
            : []
        if (records.length > 0) {
          applySidechatFrames(
            sid,
            [
              {
                type: 'snapshot',
                cursor: Number((res && (res.cursor ?? res.asOfSeq)) || 0),
                records,
                hasMore: Boolean(res && res.hasMore),
              },
            ],
            { reset: true },
          )
        }
      })
      .catch(() => {})

    const drainOnce = async () => {
      if (entry.disposed || entry.draining || entry.directLive) return
      entry.draining = true
      try {
        const batch = await rpc('sessionDrain', { sessionId: sid, cursor: entry.cursor })
        if (entry.disposed) return
        if (batch && Number.isFinite(Number(batch.cursor))) entry.cursor = Number(batch.cursor)
        const frames = batch && Array.isArray(batch.frames) ? batch.frames : []
        if (frames.length > 0) {
          if (frames.some((fr) => fr && fr.type === 'snapshot')) entry.snapshotApplied = true
          applySidechatFrames(sid, frames, { reset: Boolean(batch && batch.reset) })
        } else if (batch && batch.missing && !entry.retriedFollow) {
          entry.retriedFollow = true
          rpc('sessionFollow', { sessionId: sid, activate: true }).catch((err) => {
            settleFloatLoading(describeError(err))
          })
        } else if (batch && (batch.error || batch.finished)) {
          settleFloatLoading(batch.error ? String(batch.error) : '')
        }
      } catch (error) {
        if (!entry.snapshotApplied) settleFloatLoading(describeError(error))
      } finally {
        entry.draining = false
      }
    }

    rpc('sessionFollow', { sessionId: sid, activate: true })
      .then(() => {
        if (entry.disposed) {
          // Stop the newly created Host pump only when disposal requested it
          // (never during promote handoff or unload where stopOnDispose === false).
          if (entry.stopOnDispose !== false && !sidechatStreams.has(sid)) {
            rpc('sessionStop', { sessionId: sid }).catch(() => {})
          }
          return
        }
        try {
          entry.direct = openDirectFollow({
            sessionId: sid,
            getClientCtx: () => clientCtx,
            onFrames: (frames) => {
              if (entry.disposed) return
              entry.directLive = true
              enqueueDirectFrames(frames)
            },
            onStatus: (st) => {
              if (entry.disposed) return
              if (
                st &&
                (st.state === 'reconnecting' ||
                  st.state === 'fallback' ||
                  st.state === 'closed' ||
                  st.state === 'error')
              ) {
                entry.directLive = false
              }
            },
          })
        } catch {
          entry.directLive = false
        }
        drainOnce()
        entry.pollTimer = setInterval(() => {
          if (entry.disposed) return
          const f = (state.sidechatFloats || []).find((item) => item && item.sessionId === sid)
          if (!f) {
            detachSidechatStream(sid, true)
            return
          }
          if (!entry.directLive) drainOnce()
        }, 260)
      })
      .catch((error) => {
        if (entry.disposed) return
        settleFloatLoading(describeError(error))
      })
  }

  sidechatResumeStreamRef = (sessionId) => {
    detachSidechatStream(sessionId, false)
    attachSidechatStream(sessionId)
  }

  function focusSidechatFloat(sessionId) {
    const next = focusFloat(state.sidechatFloats || [], sessionId)
    if (next !== state.sidechatFloats) patch({ sidechatFloats: next })
  }

  function updateSidechatFloatBounds(sessionId, bounds) {
    if (!bounds || typeof bounds !== 'object') return
    patchSidechatFloat(sessionId, { bounds })
  }

  async function closeSidechatFloatImmediate(float) {
    if (!float || !float.sessionId) return
    const sid = float.sessionId
    detachSidechatStream(sid, true)
    patch({ sidechatFloats: closeFloatById(state.sidechatFloats || [], sid) })
    try {
      await rpc('aiSidechatClose', { sessionId: sid, cancelIfBusy: true })
    } catch (error) {
      debugLog('sidechat-close-error', { sessionId: sid, message: describeError(error) })
    }
  }

  function requestCloseSidechatFloat(float) {
    if (!float || !float.sessionId) return
    const hasPending = Boolean(float.hasPending || (float.ai && float.ai.nativePending))
    if (hasPending) {
      patch({
        dialog: {
          kind: 'confirm',
          title: '关闭提问浮窗？',
          text: '该提问会话仍有未处理的审批或提问，关闭将中止当前回合并归档，是否继续？',
          confirmLabel: '中止并关闭',
          danger: true,
          onConfirm: () => {
            patch({ dialog: null })
            closeSidechatFloatImmediate(float).catch(() => {})
          },
        },
      })
      return
    }
    closeSidechatFloatImmediate(float).catch(() => {})
  }

  function resolveParentWinIdForSidechat(record, fallbackWinId) {
    const pid = String((record && record.parentSessionId) || '').trim()
    const targetPath = String((record && record.workspacePath) || '').trim()
    if (pid) {
      for (const w of state.windows || []) {
        if (!w || w.kind === 'trash') continue
        const units = panelRuntime.unitsOfWindow(w.id)
        if (units.some((u) => u && String(u.sessionId || '') === pid)) return w.id
      }
    }
    if (fallbackWinId) {
      const fb = rawWindow(fallbackWinId)
      if (fb && fb.kind !== 'trash' && (!targetPath || !fb.path || samePath(fb.path, targetPath))) {
        return fb.id
      }
    }
    if (targetPath) {
      const sameWsWin = (state.windows || []).find(
        (w) => w && w.kind !== 'trash' && w.path && samePath(w.path, targetPath),
      )
      if (sameWsWin) return sameWsWin.id
    }
    return ''
  }

  async function openSidechatFloatRecord(record, parentWinId, options = {}) {
    if (!record || !record.sessionId) return { ok: false }
    let activeRecord = record
    const sid = activeRecord.sessionId
    const buildFloatSpec = () => {
      const resolvedWinId = resolveParentWinIdForSidechat(activeRecord, parentWinId)
      const parentTitle =
        activeRecord.parentTitle || resolveSessionTitleById(activeRecord.parentSessionId, resolvedWinId)
      return {
        sessionId: sid,
        parentSessionId: activeRecord.parentSessionId || '',
        parentWinId: resolvedWinId,
        parentTitle,
        workspacePath: activeRecord.workspacePath || '',
        forkAtSeq: activeRecord.forkAtSeq || null,
        title: activeRecord.title || '顺便问一句',
        input: '',
        busy: options.initialBusy === true,
        hasPending: false,
        promoting: false,
        ai: {
          sessionId: sid,
          folderPath: activeRecord.workspacePath || '',
          following: true,
          direct: true,
          loading: true,
          busy: options.initialBusy === true,
          sending: false,
          conv: createConversation(sid),
          rows: [],
          pending: [],
          queue: [],
          queueSessionId: sid,
          references: [],
          attachments: [],
          mentions: null,
          slash: null,
          slashCatalog: null,
          slashCaret: -1,
          sendMode: 'queue',
          nativePending: null,
          error: null,
        },
      }
    }

    // Read-only preflight check before hitting Host RPC (never evict or detach pre-await!).
    const preflight = openOrFocusFloat(state.sidechatFloats || [], buildFloatSpec())
    if (!preflight.ok) {
      if (preflight.reason === 'all-busy') {
        setTip('已有 3 个正在运行或待确认的提问浮窗，请先处理或手动关闭其中一个')
      }
      return preflight
    }

    if (!preflight.focusedExisting && options.resumeOnHost) {
      try {
        const resumed = await rpc('aiSidechatResume', { sessionId: sid })
        if (resumed && resumed.ok === false) {
          setTip(resumed.error || '恢复提问会话失败')
          return { ok: false }
        }
        if (resumed && resumed.sidechat && typeof resumed.sidechat === 'object') {
          activeRecord = Object.assign({}, activeRecord, resumed.sidechat)
        }
      } catch (error) {
        setTip('恢复提问会话失败：' + describeError(error))
        return { ok: false }
      }
    }

    // Recompute against the FRESH `state.sidechatFloats` after any async RPC so
    // live streaming updates, bounds drags, or manual closes are never clobbered.
    const opening = openOrFocusFloat(state.sidechatFloats || [], buildFloatSpec())
    if (!opening.ok) {
      if (opening.reason === 'all-busy') {
        if (options.resumeOnHost) {
          rpc('aiSidechatClose', { sessionId: sid, cancelIfBusy: false }).catch(() => {})
        }
        setTip('已有 3 个正在运行或待确认的提问浮窗，请先处理或手动关闭其中一个')
      }
      return opening
    }
    if (opening.evicted && opening.evicted.sessionId) {
      detachSidechatStream(opening.evicted.sessionId, true)
      rpc('aiSidechatClose', { sessionId: opening.evicted.sessionId, cancelIfBusy: false }).catch(() => {})
    }
    addSidechatHiddenId(sid)
    patch({ sidechatFloats: opening.floats })
    attachSidechatStream(sid)
    if (record.workspacePath && sidechatEntriesForPath(record.workspacePath).length === 0) {
      loadSubdirEntries(record.workspacePath).catch(() => {})
    }
    return opening
  }

  async function openPromotedSessionInWindow(record, fallbackParentWinId) {
    const sid = String((record && (record.promotedSessionId || record.sessionId)) || '').trim()
    if (!sid) return
    const sess = (state.sessions || []).find((s) => s && s.sessionId === sid)
    const targetPath =
      String((record && record.workspacePath) || '').trim() ||
      String((sess && (sess.workspacePath || sess.cwd)) || '').trim()
    let targetWinId = ''
    const parentCandidate = fallbackParentWinId ? rawWindow(fallbackParentWinId) : null
    if (
      parentCandidate &&
      parentCandidate.kind !== 'trash' &&
      (!targetPath ||
        !parentCandidate.path ||
        samePath(parentCandidate.path, targetPath) ||
        isPathUnder(targetPath, parentCandidate.path))
    ) {
      targetWinId = parentCandidate.id
    }
    if (!targetWinId && targetPath) {
      const sameFolderWin = (state.windows || []).find(
        (w) => w && w.kind !== 'trash' && w.path && (samePath(w.path, targetPath) || isPathUnder(targetPath, w.path)),
      )
      if (sameFolderWin) targetWinId = sameFolderWin.id
    }
    if (!targetWinId && targetPath) {
      targetWinId = openWindow(targetPath, { skipAttachSession: true })
    }
    if (!targetWinId && parentCandidate && parentCandidate.kind !== 'trash') {
      targetWinId = parentCandidate.id
    }
    if (!targetWinId) {
      const anyFolderWin = (state.windows || []).find((w) => w && w.kind !== 'trash')
      if (anyFolderWin) targetWinId = anyFolderWin.id
    }
    if (!targetWinId) {
      setTip('已转正为正常会话，可在对应工作区中打开')
      return
    }
    const winNow = rawWindow(targetWinId)
    if (winNow && winNow.minimized) restoreMinimizedWindow(targetWinId)
    showAiPanel(targetWinId)
    bringToFront(targetWinId)
    await sessionActions.switchWindowSession(targetWinId, sid)
  }

  /**
   * Focus or open the parent main session of a Sidechat float ("源自..." button):
   *  1. If parent session is trashed/deleted, show tip without opening an empty window.
   *  2. If any open window already displays `parentSessionId`, focus that window/unit.
   *  3. Else reuse `float.parentWinId` or any open window matching the parent's workspace.
   *  4. Else open a new window for that workspace, show AI panel, and switch to `parentSessionId`.
   * Always keeps the Sidechat float open for side-by-side reference.
   */
  async function focusOrOpenSidechatParent(floatOrWinId) {
    if (typeof floatOrWinId === 'string') {
      const w = rawWindow(floatOrWinId)
      if (w && w.minimized) restoreMinimizedWindow(floatOrWinId)
      else if (w) bringToFront(floatOrWinId)
      return
    }
    const float = floatOrWinId && typeof floatOrWinId === 'object' ? floatOrWinId : null
    if (!float) return
    const parentSid = String(float.parentSessionId || '').trim()
    const fallbackWinId = String(float.parentWinId || '').trim()

    if (!parentSid) {
      const w = fallbackWinId ? rawWindow(fallbackWinId) : null
      if (w && w.minimized) restoreMinimizedWindow(fallbackWinId)
      else if (w) bringToFront(fallbackWinId)
      return
    }

    const trashedList = Array.isArray(state.trashedSessions) ? state.trashedSessions : []
    if (trashedList.some((item) => item && item.sessionId === parentSid)) {
      setTip('原主会话已移入回收站，无法跳转')
      return
    }
    // Nested Sidechat case: parent may itself be an open Sidechat float.
    const openParentFloat = (state.sidechatFloats || []).find((f) => f && f.sessionId === parentSid)
    if (openParentFloat) {
      focusSidechatFloat(openParentFloat.sessionId)
      return
    }
    const parentSess = (state.sessions || []).find((s) => s && s.sessionId === parentSid) || null
    if (!parentSess) {
      setTip('原主会话已删除或在回收站中，无法跳转')
      return
    }

    const targetPath =
      String((parentSess && (parentSess.workspacePath || parentSess.cwd)) || '').trim() ||
      String(float.workspacePath || '').trim()

    // Priority 1: any open non-trash window already displaying `parentSid` (active or concurrent unit).
    for (const w of state.windows || []) {
      if (!w || w.kind === 'trash') continue
      const units = panelRuntime.unitsOfWindow(w.id)
      const hitUnit = units.find((u) => u && u.sessionId === parentSid)
      if (hitUnit) {
        if (w.minimized) restoreMinimizedWindow(w.id)
        showAiPanel(w.id)
        if (typeof sessionActions.activateWindowUnit === 'function') {
          sessionActions.activateWindowUnit(w.id, hitUnit.id)
        } else if (typeof panelRuntime.activateUnit === 'function') {
          panelRuntime.activateUnit(hitUnit.id)
        }
        bringToFront(w.id)
        if (float.sessionId && float.parentWinId !== w.id) {
          patchSidechatFloat(float.sessionId, { parentWinId: w.id })
        }
        return
      }
    }

    // Priority 2: existing `parentWinId` still open as a folder window on matching workspace.
    let targetWinId = ''
    const parentCandidate = fallbackWinId ? rawWindow(fallbackWinId) : null
    if (
      parentCandidate &&
      parentCandidate.kind === 'folder' &&
      (!targetPath ||
        (parentCandidate.path &&
          (samePath(parentCandidate.path, targetPath) || isPathUnder(targetPath, parentCandidate.path))))
    ) {
      targetWinId = parentCandidate.id
    }

    // Priority 3: any open folder window in matching workspace.
    if (!targetWinId && targetPath) {
      const sameFolderWin = (state.windows || []).find(
        (w) => w && w.kind === 'folder' && w.path && (samePath(w.path, targetPath) || isPathUnder(targetPath, w.path)),
      )
      if (sameFolderWin) targetWinId = sameFolderWin.id
    }

    // Priority 4: workspace window closed -> open a brand-new window for that workspace!
    if (!targetWinId && targetPath) {
      targetWinId = openWindow(targetPath, { skipAttachSession: true })
    }

    if (!targetWinId) {
      setTip('无法定位原主会话所属工作区')
      return
    }

    const winNow = rawWindow(targetWinId)
    if (winNow && winNow.minimized) restoreMinimizedWindow(targetWinId)
    showAiPanel(targetWinId)
    bringToFront(targetWinId)
    await sessionActions.switchWindowSession(targetWinId, parentSid)
    if (float.sessionId && float.parentWinId !== targetWinId) {
      patchSidechatFloat(float.sessionId, { parentWinId: targetWinId })
    }
  }

  /**
   * Synchronize open Sidechat floats, hidden IDs, bubble & history menu immediately
   * after a parent session moves to another workspace and its Sidechats migrate.
   */
  function applySidechatMoveRemaps(detail) {
    if (!detail || typeof detail !== 'object') return
    const moved = Array.isArray(detail.moved) ? detail.moved : []
    const sidechatRemaps = Array.isArray(detail.sidechatRemaps) ? detail.sidechatRemaps : []
    const targetPath = String(detail.targetWorkspacePath || '').trim()
    const targetWinId = String(detail.targetWinId || '').trim()

    const parentMap = new Map()
    for (const m of moved) {
      if (m && m.originalSessionId && m.targetSessionId) {
        parentMap.set(String(m.originalSessionId), String(m.targetSessionId))
      }
      const srcKids = Array.isArray(m && m.sourceChildSessionIds) ? m.sourceChildSessionIds : []
      const dstKids = Array.isArray(m && m.childSessionIds) ? m.childSessionIds : []
      const pairCount = Math.min(srcKids.length, dstKids.length)
      for (let i = 0; i < pairCount; i += 1) {
        if (srcKids[i] && dstKids[i]) parentMap.set(String(srcKids[i]), String(dstKids[i]))
      }
    }
    const scByOldId = new Map()
    const addedHidden = []
    const removedHidden = []
    for (const r of sidechatRemaps) {
      if (!r || !r.oldSessionId || !r.newSessionId) continue
      scByOldId.set(String(r.oldSessionId), r)
      if (r.oldSessionId !== r.newSessionId) {
        parentMap.set(String(r.oldSessionId), String(r.newSessionId))
        removedHidden.push(String(r.oldSessionId))
        addedHidden.push(String(r.newSessionId))
      }
      const srcKids = Array.isArray(r.sourceChildSessionIds) ? r.sourceChildSessionIds : []
      const dstKids = Array.isArray(r.childSessionIds) ? r.childSessionIds : []
      const pairCount = Math.min(srcKids.length, dstKids.length)
      for (let i = 0; i < pairCount; i += 1) {
        if (srcKids[i] && dstKids[i]) parentMap.set(String(srcKids[i]), String(dstKids[i]))
      }
    }
    if (removedHidden.length > 0) removeSidechatHiddenIds(removedHidden)
    for (const sid of addedHidden) addSidechatHiddenId(sid)

    const curFloats = Array.isArray(state.sidechatFloats) ? state.sidechatFloats : []
    let floatsChanged = false
    const reattachIds = []
    const nextFloats = curFloats.map((f) => {
      if (!f || !f.sessionId) return f
      const scRemap = scByOldId.get(f.sessionId)
      const mappedParent = f.parentSessionId ? parentMap.get(f.parentSessionId) : ''
      if (!scRemap && !mappedParent) return f
      floatsChanged = true
      const nextSid = scRemap ? String(scRemap.newSessionId) : f.sessionId
      const nextParent = scRemap
        ? String(scRemap.newParentSessionId || mappedParent || f.parentSessionId)
        : mappedParent
      const nextPath = (scRemap && scRemap.workspacePath) || targetPath || f.workspacePath || ''
      const pathChanged = Boolean(nextPath && f.workspacePath && !samePath(nextPath, f.workspacePath))
      const nextWinId = targetWinId || (pathChanged ? '' : f.parentWinId || '')
      let nextAi = f.ai || {}
      if (nextSid !== f.sessionId) {
        if (nextAi.conv && convCache && typeof convCache.set === 'function') {
          convCache.set(f.sessionId, nextAi.conv)
          if (typeof convCache.cloneTo === 'function') convCache.cloneTo(f.sessionId, nextSid)
        }
        detachSidechatStream(f.sessionId, true)
        reattachIds.push(nextSid)
        const clonedConv = convCache && typeof convCache.get === 'function' ? convCache.get(nextSid) : null
        nextAi = Object.assign({}, nextAi, {
          sessionId: nextSid,
          folderPath: nextPath,
          queueSessionId: nextSid,
          ...(clonedConv ? { conv: clonedConv, rows: clonedConv.rows } : {}),
        })
      } else if (nextPath && nextAi.folderPath !== nextPath) {
        nextAi = Object.assign({}, nextAi, { folderPath: nextPath })
      }
      return Object.assign({}, f, {
        sessionId: nextSid,
        parentSessionId: nextParent,
        parentWinId: nextWinId,
        workspacePath: nextPath,
        ai: nextAi,
      })
    })
    const nextPatch = {}
    if (floatsChanged) nextPatch.sidechatFloats = nextFloats
    if (state.sidechatBubble && parentMap.has(state.sidechatBubble.parentSessionId)) {
      nextPatch.sidechatBubble = null
    }
    if (state.sidechatHistoryMenu && parentMap.has(state.sidechatHistoryMenu.parentSessionId)) {
      nextPatch.sidechatHistoryMenu = null
    }
    if (Object.keys(nextPatch).length > 0) patch(nextPatch)
    for (const sid of reattachIds) attachSidechatStream(sid)
  }

  async function promoteSidechatFloat(float) {
    if (!float || !float.sessionId || float.promoting) return
    const sid = float.sessionId
    patchSidechatFloat(sid, { promoting: true })
    try {
      const res = await rpc('aiSidechatPromote', { sessionId: sid })
      if (!res || res.ok === false) {
        patchSidechatFloat(sid, { promoting: false })
        setTip((res && res.error) || '转正失败')
        return
      }
      const promotedSid = (res && res.sessionId) || sid
      // Detach float stream WITHOUT cancelling or archiving the promoted session on Host!
      // Read the latest float snapshot from `state.sidechatFloats` so any frames arriving
      // while `aiSidechatPromote` was in flight are preserved in `convCache` for in-place promotes.
      const latestFloat = (state.sidechatFloats || []).find((f) => f && f.sessionId === sid) || float
      if (
        promotedSid === sid &&
        latestFloat &&
        latestFloat.ai &&
        latestFloat.ai.conv &&
        latestFloat.ai.conv.sessionId === sid
      ) {
        convCache.set(sid, latestFloat.ai.conv)
      }
      detachSidechatStream(sid, false)
      patch({
        sidechatFloats: closeFloatById(state.sidechatFloats || [], sid),
        sidechatBubble: null,
        sidechatHistoryMenu: null,
      })
      removeSidechatHiddenIds(promotedSid !== sid ? [promotedSid] : [sid])
      await Promise.all([loadWorkspaces().catch(() => {}), loadSessions().catch(() => {})])
      await openPromotedSessionInWindow(
        {
          sessionId: promotedSid,
          workspacePath: (res && res.workspacePath) || float.workspacePath || '',
        },
        float.parentWinId,
      )
      setTip('已转正为正常会话')
    } catch (error) {
      patchSidechatFloat(sid, { promoting: false })
      setTip('转正失败：' + describeError(error))
    }
  }

  function openSidechatBubble({ winId, sessionId, seq, turn, anchorRect }) {
    const sid = String(sessionId || '').trim()
    if (!sid) {
      setTip('尚无主会话，直接发消息即可')
      return
    }
    const targetSeq = Number(seq) > 0 ? Math.floor(Number(seq)) : 0
    const existing = state.sidechatBubble
    if (
      existing &&
      existing.winId === (winId || '') &&
      existing.parentSessionId === sid &&
      Number(existing.atSeq || 0) === targetSeq
    ) {
      patch({ sidechatBubble: null })
      return
    }
    const win = winId ? windowById(winId) : null
    const parentTitle = resolveSessionTitleById(sid, winId)
    const openedAt = Date.now()
    patch({
      sidechatHistoryMenu: null,
      sidechatBubble: {
        winId: winId || '',
        parentSessionId: sid,
        parentTitle,
        workspacePath: (win && win.path) || '',
        atSeq: targetSeq,
        turn: Number(turn) > 0 ? Math.floor(Number(turn)) : 0,
        anchorRect: anchorRect || null,
        history: [],
        loading: true,
        submitting: false,
        error: '',
        openedAt,
      },
    })
    rpc('aiSidechatList', { parentSessionId: sid })
      .then((res) => {
        const cur = state.sidechatBubble
        if (!cur || cur.openedAt !== openedAt) return
        patch({
          sidechatBubble: Object.assign({}, cur, {
            loading: false,
            history: Array.isArray(res && res.sessions) ? res.sessions : [],
          }),
        })
      })
      .catch(() => {
        const cur = state.sidechatBubble
        if (!cur || cur.openedAt !== openedAt) return
        patch({ sidechatBubble: Object.assign({}, cur, { loading: false }) })
      })
  }

  async function submitSidechatBubble(promptText) {
    const bubble = state.sidechatBubble
    const trimmed = String(promptText || '').trim()
    if (!bubble || !trimmed || bubble.submitting) return
    // Pre-check 3-float busy capacity before forking a new Host session!
    const floats = Array.isArray(state.sidechatFloats) ? state.sidechatFloats : []
    if (floats.length >= 3 && floats.every((f) => f && (f.busy || f.hasPending))) {
      setTip('已有 3 个正在运行或待确认的提问浮窗，请先处理或手动关闭其中一个')
      return
    }
    patch({ sidechatBubble: Object.assign({}, bubble, { submitting: true, error: '' }) })
    try {
      const res = await rpc('aiSidechatForkAndSend', {
        parentSessionId: bubble.parentSessionId,
        parentTitle: bubble.parentTitle,
        atSeq: bubble.atSeq || undefined,
        prompt: trimmed,
        workspacePath: bubble.workspacePath || '',
      })
      if (!res || !res.ok || !res.sidechat) {
        const errText = (res && res.error) || '发起顺便提问失败'
        const cur = state.sidechatBubble
        if (cur && cur.openedAt === bubble.openedAt) {
          patch({ sidechatBubble: Object.assign({}, cur, { submitting: false, error: errText }) })
        }
        return
      }
      addSidechatHiddenId(res.sidechat.sessionId)
      const curAfterFork = state.sidechatBubble
      if (curAfterFork && curAfterFork.openedAt === bubble.openedAt) {
        patch({ sidechatBubble: null })
      }
      const opened = await openSidechatFloatRecord(res.sidechat, bubble.winId, { initialBusy: true })
      if (!opened || !opened.ok) {
        // Capacity filled mid-RPC: cleanly cancel & archive the forked session so it never orphans on Host.
        rpc('aiSidechatClose', { sessionId: res.sidechat.sessionId, cancelIfBusy: true }).catch(() => {})
      }
    } catch (error) {
      const cur = state.sidechatBubble
      if (cur && cur.openedAt === bubble.openedAt) {
        patch({ sidechatBubble: Object.assign({}, cur, { submitting: false, error: describeError(error) }) })
      }
    }
  }

  async function selectSidechatBubbleHistory(record) {
    const bubble = state.sidechatBubble
    const parentWinId = bubble ? bubble.winId : ''
    patch({ sidechatBubble: null })
    if (record && record.promoted === true) {
      await openPromotedSessionInWindow(record, parentWinId)
      return
    }
    await openSidechatFloatRecord(record, parentWinId, { resumeOnHost: true })
  }

  async function sendSidechatFloatMessage(sessionId, text) {
    const trimmed = String(text || '').trim()
    if (!sessionId || !trimmed) return
    patchSidechatFloat(sessionId, (f) =>
      Object.assign({}, f, {
        busy: true,
        ai: Object.assign({}, f.ai || {}, { busy: true, error: null }),
      }),
    )
    try {
      await rpc('sessionPrompt', {
        sessionId,
        requestId: 'sidechat-msg-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7),
        mode: 'queue',
        content: [{ type: 'text', text: trimmed }],
      })
      attachSidechatStream(sessionId)
    } catch (error) {
      patchSidechatFloat(sessionId, (f) =>
        Object.assign({}, f, {
          busy: false,
          ai: Object.assign({}, f.ai || {}, { busy: false, error: describeError(error) }),
        }),
      )
      setTip('发送失败：' + describeError(error))
    }
  }

  async function stopSidechatFloatSession(sessionId) {
    if (!sessionId) return
    try {
      await rpc('sessionCancel', { sessionId })
      patchSidechatFloat(sessionId, (f) =>
        Object.assign({}, f, {
          busy: false,
          ai: Object.assign({}, f.ai || {}, { busy: false }),
        }),
      )
    } catch (error) {
      setTip(describeError(error))
    }
  }

  function loadSidechatHistoryMenuList(openedAt, { showAll, parentSessionId }) {
    rpc('aiSidechatList', showAll || !parentSessionId ? { all: true } : { parentSessionId })
      .then((res) => {
        const cur = state.sidechatHistoryMenu
        if (!cur || cur.openedAt !== openedAt) return
        patch({
          sidechatHistoryMenu: Object.assign({}, cur, {
            loading: false,
            sessions: Array.isArray(res && res.sessions) ? res.sessions : [],
          }),
        })
      })
      .catch(() => {
        const cur = state.sidechatHistoryMenu
        if (!cur || cur.openedAt !== openedAt) return
        patch({ sidechatHistoryMenu: Object.assign({}, cur, { loading: false }) })
      })
  }

  function openSidechatHistoryMenu({ winId, parentSessionId, anchorRect, x, y }) {
    const pid = String(parentSessionId || '').trim()
    const openedAt = Date.now()
    const showAll = !pid
    patch({
      sidechatBubble: null,
      sidechatHistoryMenu: {
        winId: winId || '',
        parentSessionId: pid,
        parentTitle: pid ? resolveSessionTitleById(pid, winId) : '',
        anchorRect: anchorRect || null,
        x,
        y,
        showAll,
        sessions: [],
        loading: true,
        deleting: false,
        openedAt,
      },
    })
    loadSidechatHistoryMenuList(openedAt, { showAll, parentSessionId: pid })
  }

  function toggleSidechatHistoryScope(showAll) {
    const cur = state.sidechatHistoryMenu
    if (!cur) return
    const nextShowAll = Boolean(showAll) || !cur.parentSessionId
    patch({ sidechatHistoryMenu: Object.assign({}, cur, { showAll: nextShowAll, loading: true }) })
    loadSidechatHistoryMenuList(cur.openedAt, { showAll: nextShowAll, parentSessionId: cur.parentSessionId })
  }

  async function selectSidechatHistoryRow(record) {
    const cur = state.sidechatHistoryMenu
    const parentWinId = cur ? cur.winId : ''
    patch({ sidechatHistoryMenu: null })
    if (record && record.promoted === true) {
      await openPromotedSessionInWindow(record, parentWinId)
      return
    }
    await openSidechatFloatRecord(record, parentWinId, { resumeOnHost: true })
  }

  async function deleteSingleSidechat(record) {
    if (!record || !record.sessionId || record.promoted === true) return
    const sid = record.sessionId
    detachSidechatStream(sid, true)
    patch({ sidechatFloats: closeFloatById(state.sidechatFloats || [], sid) })
    const cur = state.sidechatHistoryMenu
    if (cur) patch({ sidechatHistoryMenu: Object.assign({}, cur, { deleting: true }) })
    try {
      await rpc('aiSidechatDelete', { sessionIds: [sid] })
      removeSidechatHiddenIds([sid])
      const latest = state.sidechatHistoryMenu
      if (latest) {
        patch({
          sidechatHistoryMenu: Object.assign({}, latest, {
            deleting: false,
            sessions: (latest.sessions || []).filter((s) => s && s.sessionId !== sid),
          }),
        })
      }
      setTip('已彻底清理该提问会话')
    } catch (error) {
      const latest = state.sidechatHistoryMenu
      if (latest) patch({ sidechatHistoryMenu: Object.assign({}, latest, { deleting: false }) })
      setTip('清理失败：' + describeError(error))
    }
  }

  function confirmDeleteAllSidechats({ showAll, parentSessionId }) {
    const scopeText = showAll || !parentSessionId ? '全部顺便提问会话' : '当前主会话下的全部顺便提问会话'
    patch({
      dialog: {
        kind: 'confirm',
        title: '清理提问会话？',
        text: `将彻底删除${scopeText}（不进入回收站且无法恢复；已转正的正常会话不受影响），是否继续？`,
        confirmLabel: '彻底清理',
        danger: true,
        onConfirm: async () => {
          patch({ dialog: null })
          const req = showAll || !parentSessionId ? { all: true } : { parentSessionId }
          try {
            const res = await rpc('aiSidechatDelete', req)
            const deletedIds = Array.isArray(res && res.deletedIds) ? res.deletedIds : []
            const skippedPromoted = Number(res && res.skippedPromotedCount) || 0
            const delSet = new Set(deletedIds)
            for (const sid of deletedIds) detachSidechatStream(sid, false)
            if (delSet.size > 0) {
              patch({
                sidechatFloats: (state.sidechatFloats || []).filter((f) => f && !delSet.has(f.sessionId)),
              })
              removeSidechatHiddenIds(deletedIds)
            }
            patch({ sidechatHistoryMenu: null })
            setTip(
              skippedPromoted > 0
                ? `已彻底清理 ${deletedIds.length} 条提问会话（保留 ${skippedPromoted} 条已转正会话）`
                : `已彻底清理 ${deletedIds.length} 条提问会话`,
            )
          } catch (error) {
            setTip('清理失败：' + describeError(error))
          }
        },
      },
    })
  }

  function bringSidechatTextToMain(parentWinId, rawText) {
    return bringVerbatimTextToMain({
      parentWinId,
      rawText,
      windowById,
      setWindowInput: composer.setWindowInput,
      showAiPanel,
      bringToFront: (winId) => {
        const w = winId ? rawWindow(winId) : null
        if (w && w.minimized) restoreMinimizedWindow(winId)
        else bringToFront(winId)
      },
      focusInput: viewState.focusInput,
      copyText: copyToSystemClipboard,
      setTip,
    })
  }

  bringSidechatTextToMainRef = bringSidechatTextToMain

  const sidechatActions = {
    submitBubble: submitSidechatBubble,
    selectBubbleHistory: selectSidechatBubbleHistory,
    closeBubble: () => patch({ sidechatBubble: null }),
    toggleHistoryScope: toggleSidechatHistoryScope,
    selectHistoryRow: selectSidechatHistoryRow,
    deleteSingle: deleteSingleSidechat,
    confirmDeleteAll: confirmDeleteAllSidechats,
    closeHistoryMenu: () => patch({ sidechatHistoryMenu: null }),
  }

  let realTimelineMod = null
  let realTimelineUi = null
  function ensureRealTimelineView(mod) {
    if (realTimelineUi && realTimelineMod === mod) return realTimelineUi
    realTimelineMod = mod
    const ui = mod.createTimelineView({ h, React, primitives: rowsView.primitives, shield: dragShield })
    const MemoTimelineView = ui.TimelineView
    realTimelineUi = Object.assign({}, ui, { MemoTimelineView })
    return realTimelineUi
  }
  function prewarmOverlayChunk() {
    if (themeChunkController && typeof themeChunkController.ensureOverlaysCss === 'function') {
      themeChunkController.ensureOverlaysCss().catch(() => {})
    }
    if (!chunkLoader || typeof chunkLoader.loadChunk !== 'function') return
    const already = typeof chunkLoader.getLoaded === 'function' ? chunkLoader.getLoaded('ui-overlays') : null
    if (already) {
      if (typeof already.createTimelineView === 'function') ensureRealTimelineView(already)
      return
    }
    chunkLoader
      .loadChunk('ui-overlays')
      .then((mod) => {
        if (mod && typeof mod.OVERLAYS_CSS === 'string') mountChunkStyle('ui-overlays', mod.OVERLAYS_CSS)
        if (mod && typeof mod.createTimelineView === 'function') ensureRealTimelineView(mod)
      })
      .catch(() => {})
  }
  function LazyTimelineView(props) {
    const chunk = useOverlayChunkWithFeedback(true, '时间线视图')
    if (chunk.status !== 'ready' || !chunk.mod || typeof chunk.mod.createTimelineView !== 'function') {
      return h('div', { className: 'fm-ai-timeline fm-ai-timeline-loading' }, '正在加载时间线…')
    }
    const ui = ensureRealTimelineView(chunk.mod)
    return h(ui.MemoTimelineView || ui.TimelineView, props)
  }

  let realTurnSearchMod = null
  let realTurnSearchUi = null
  function ensureRealTurnSearchBar(mod) {
    if (realTurnSearchUi && realTurnSearchMod === mod) return realTurnSearchUi
    realTurnSearchMod = mod
    realTurnSearchUi = mod.createTurnSearchBar({ h, React, primitives: rowsView.primitives, rpc })
    return realTurnSearchUi
  }
  function LazyTurnSearchBar(props) {
    const chunk = useOverlayChunkWithFeedback(true, '对话搜索')
    if (chunk.status !== 'ready' || !chunk.mod || typeof chunk.mod.createTurnSearchBar !== 'function') {
      return null
    }
    return h(ensureRealTurnSearchBar(chunk.mod).TurnSearchBar, props)
  }

  let realPhaseOverlayMod = null
  let realPhaseOverlayUi = null
  function ensureRealPhaseOverlay(mod) {
    if (realPhaseOverlayUi && realPhaseOverlayMod === mod) return realPhaseOverlayUi
    realPhaseOverlayMod = mod
    realPhaseOverlayUi = mod.createPhaseOverlayHost({ h, React, resolveMenuBounds, computeMenuPlacement })
    return realPhaseOverlayUi
  }
  const phaseOverlayHost = {
    PhaseOverlayHost(props) {
      const chunk = lazyChunkShell.useChunk('ui-overlays', { enabled: true, cssKey: 'OVERLAYS_CSS' })
      if (chunk.status !== 'ready' || !chunk.mod || typeof chunk.mod.createPhaseOverlayHost !== 'function') return null
      return h(ensureRealPhaseOverlay(chunk.mod).PhaseOverlayHost, props)
    },
  }

  let realPhaseOrganizeMod = null
  let realPhaseOrganizeUi = null
  function ensureRealPhaseOrganizeModal(mod) {
    if (realPhaseOrganizeUi && realPhaseOrganizeMod === mod) return realPhaseOrganizeUi
    realPhaseOrganizeMod = mod
    realPhaseOrganizeUi = mod.createPhaseOrganizeModal({ h })
    return realPhaseOrganizeUi
  }
  function LazyPhaseOrganizeModal(props) {
    const chunk = useOverlayChunkWithFeedback(true, '章节整理弹窗')
    if (chunk.status !== 'ready' || !chunk.mod || typeof chunk.mod.createPhaseOrganizeModal !== 'function') {
      return null
    }
    return h(ensureRealPhaseOrganizeModal(chunk.mod).PhaseOrganizeModal, props)
  }

  const aiUnitView = createAiUnitView({
    h,
    React,
    rowsView,
    TimelineView: LazyTimelineView,
    prewarmOverlayChunk,
    TurnSearchBar: LazyTurnSearchBar,
    PhaseOrganizeModal: LazyPhaseOrganizeModal,
    shield: dragShield,
    flowNodes,
    scrollMemory,
    setFlowPinned: viewState.setFlowPinned,
    isFlowPinned: viewState.isFlowPinned,
    setPagingAnchorKey: viewState.setPagingAnchorKey,
    getPagingAnchorKey: viewState.getPagingAnchorKey,
    getPagingAnchor: viewState.getPagingAnchor,
    markPagingAnchorApplied: viewState.markPagingAnchorApplied,
    subscribePagingAnchor: viewState.subscribePagingAnchor,
    rpc,
    patchWindowAi,
    turnSummaryClient,
    phaseClient,
    setSpineCallout: spineCalloutStore.set,
    setPhaseOverlay: (next) => {
      const cur = state.phaseOverlay || null
      const resolved = typeof next === 'function' ? next(cur) : next
      if (resolved === cur) return
      patch(resolved ? { phaseOverlay: resolved, menu: null } : { phaseOverlay: null })
    },
    registerTurnJumper,
    getSettings: () => state.settings,
    saveAiSettings: (aiPatch) => saveAiSettings(aiPatch),
    onOpenUsageLedger: openAiUsageLedger,
    compactDiag,
    ErrorBoundary: DiagnosticErrorBoundary,
    onSidechat: openSidechatBubble,
    getDragSelection: drag.getSelection,
    setDropTarget: drag.setTarget,
    clearDropTarget: drag.clearTarget,
    hideDropTip: drag.hideTip,
    references,
    focusWindowInput: viewState.focusInput,
    setTip,
    baseName,
    loadEarlier: sessionActions.loadEarlier,
    forkAtMessage: sessionMenu.forkAtMessage,
    openInHost,
    previewFile: previewFileInWindow,
    previewTurnDiff: openTurnFileDiff,
    previewTurnCommitDiff: openTurnCommitDiff,
    showInFiles: showFileInFilesView,
    stopWindow: composer.stopWindow,
    scrollToEnd: viewState.scrollToEnd,
    withdrawQueued: composer.withdrawQueued,
    sendQueuedNow: composer.sendQueuedNow,
    onNativePendingAnswered: (pending, outcome) => {
      if (pending && outcome) {
        const merged = mergePendingInboxItems({
          nativeEntries: state.globalNativePending || [],
          hostItems: [],
          workspaces: state.workspaces || [],
          sessions: state.sessions || [],
        })
        const matched = merged.find(
          (item) => item && (item.carrier === pending || (pending.key && item.key === pending.key)),
        )
        aiInteractionHistory.recordDecision(matched || pending, outcome)
      }
      syncNativePending()
    },
  })

  const sidechatComposerBar = createComposerBar({
    h,
    React,
    uiPrimitives,
    getState: () => state,
    inputNodes,
    drag,
    icons,
    references,
    viewState,
    setTip,
    setWindowInput: composer.setWindowInput,
    submitWindowInput: composer.submitWindowInput,
    stopWindow: composer.stopWindow,
    addAttachments: composer.addAttachmentFiles,
    removeAttachment: composer.removeAttachment,
    withdrawQueued: composer.withdrawQueued,
    sendQueuedNow: composer.sendQueuedNow,
    editQueued: composer.editQueued,
    mentionView: composer.mentionView,
    mentionCaret: composer.mentionCaret,
    mentionKeyDown: composer.mentionKeyDown,
    mentionAccept: composer.mentionAccept,
    mentionDrill: composer.mentionDrill,
    mentionClose: composer.mentionClose,
    slashView: composer.slashView,
    slashCaret: composer.slashCaret,
    slashKeyDown: composer.slashKeyDown,
    slashAccept: composer.slashAccept,
    slashClose: composer.slashClose,
    slashCatalog: composer.slashCatalog,
    slashTriggerItem: composer.slashTriggerItem,
  })

  let realSidechatFloatMod = null
  let realSidechatFloatLayer = null
  function ensureRealSidechatFloatLayer(mod) {
    if (realSidechatFloatLayer && realSidechatFloatMod === mod) return realSidechatFloatLayer
    realSidechatFloatMod = mod
    realSidechatFloatLayer = mod.createSidechatFloatLayer({
      h,
      React,
      AiUnitView: aiUnitView.AiUnitView,
      ComposerBar: sidechatComposerBar.ComposerBar,
      onCloseFloat: requestCloseSidechatFloat,
      onPromoteFloat: promoteSidechatFloat,
      onBringToMain: bringSidechatTextToMain,
      onFocusFloat: focusSidechatFloat,
      onFocusParentWindow: (floatOrWinId) => {
        focusOrOpenSidechatParent(floatOrWinId).catch(() => {})
      },
      onSendMessage: sendSidechatFloatMessage,
      onStopSession: stopSidechatFloatSession,
      onUpdateBounds: updateSidechatFloatBounds,
      shield: dragShield,
    })
    return realSidechatFloatLayer
  }
  const sidechatFloatLayer = {
    SidechatFloatLayer(props) {
      const enabled = Boolean(props && Array.isArray(props.floats) && props.floats.length > 0)
      const chunk = useOverlayChunkWithFeedback(enabled, '顺便提问浮窗')
      if (
        !enabled ||
        chunk.status !== 'ready' ||
        !chunk.mod ||
        typeof chunk.mod.createSidechatFloatLayer !== 'function'
      ) {
        return null
      }
      return h(ensureRealSidechatFloatLayer(chunk.mod).SidechatFloatLayer, props)
    },
  }

  // Mainline B1: Upstream Evidence Board client, selection bar & lazy ui-overlays float/diag modals.
  const upstreamClient = createUpstreamClient({
    rpc,
    getState: () => state,
    patch,
    setTip,
    loadLayout: () => chunkLoader.loadChunk('ui-overlays'),
    onJumpInWindow: async (winId, target) => {
      await previewFileInWindow(winId, target.path, {
        targetLineStart: target.lineStart,
        targetLineEnd: target.lineEnd,
      })
      patchWindow(winId, { previewTargetLine: target })
      bringToFront(winId)
      return true
    },
    onOpenWindowForSource: async (target) => {
      const parentDir = dirName(target.path) || (state.info && state.info.desktop) || ''
      if (!parentDir) return ''
      const newWinId = openWindow(parentDir, { skipAttachSession: true })
      if (!newWinId) return ''
      await previewFileInWindow(newWinId, target.path, {
        targetLineStart: target.lineStart,
        targetLineEnd: target.lineEnd,
      })
      patchWindow(newWinId, { previewTargetLine: target })
      return newWinId
    },
  })
  const upstreamSelectionBar = createUpstreamSelectionBar({ h, React })

  let realUpstreamFloatMod = null
  let realUpstreamFloatLayer = null
  function ensureRealUpstreamFloatLayer(mod) {
    if (realUpstreamFloatLayer && realUpstreamFloatMod === mod) return realUpstreamFloatLayer
    realUpstreamFloatMod = mod
    realUpstreamFloatLayer = mod.createUpstreamBoardFloatLayer({
      h,
      React,
      upstreamClient,
      shield: dragShield,
      getModels: () => state.models || [],
    })
    return realUpstreamFloatLayer
  }
  const upstreamBoardFloatLayer = {
    UpstreamBoardFloatLayer(props) {
      const enabled = Boolean(props && Array.isArray(props.floats) && props.floats.length > 0)
      const chunk = useOverlayChunkWithFeedback(enabled, '溯流证据墙浮窗')
      if (
        !enabled ||
        chunk.status !== 'ready' ||
        !chunk.mod ||
        typeof chunk.mod.createUpstreamBoardFloatLayer !== 'function'
      ) {
        return null
      }
      return h(ensureRealUpstreamFloatLayer(chunk.mod).UpstreamBoardFloatLayer, props)
    },
  }

  let realUpstreamDiagMod = null
  let realUpstreamDiagModal = null
  function ensureRealUpstreamDiagModal(mod) {
    if (realUpstreamDiagModal && realUpstreamDiagMod === mod) return realUpstreamDiagModal
    realUpstreamDiagMod = mod
    realUpstreamDiagModal = mod.createUpstreamDiagModal({
      h,
      React,
      copyText: (text) => copyToSystemClipboard(text),
      setTip,
      onOpenLogDir: (logDir) => {
        if (logDir) openWindow(logDir)
      },
      onRefresh: (opts) => upstreamClient.refreshDiagnostics(opts),
      onRunProbe: (cwd) => upstreamClient.runDiagProbe(cwd),
      onResetAll: () => upstreamClient.resetAll(),
      onClose: () => upstreamClient.closeDiagnostics(),
    })
    return realUpstreamDiagModal
  }
  const upstreamDiagModal = {
    UpstreamDiagModal(props) {
      const enabled = Boolean(props && props.diag && props.diag.open)
      const chunk = useOverlayChunkWithFeedback(enabled, '溯流原型诊断台')
      if (
        !enabled ||
        chunk.status !== 'ready' ||
        !chunk.mod ||
        typeof chunk.mod.createUpstreamDiagModal !== 'function'
      ) {
        return null
      }
      return h(ensureRealUpstreamDiagModal(chunk.mod).UpstreamDiagModal, props)
    },
  }

  /** One tab per session of this folder, sitting above the command line. */

  const sessionTabs = createSessionTabs({
    h,
    React,
    getState: () => state,
    patch,
    samePath,
    sessionMeta,
    convCache,
    switchWindowSession: (winId, sid) => {
      clearHeldPulse(winId)
      return sessionActions.switchWindowSession(winId, sid)
    },
    startNewSession: (winId) => {
      clearHeldPulse(winId)
      return sessionActions.startNewSession(winId)
    },
    openConcurrentSession,
    openConcurrentNewSession,
    onActivateUnit: (winId, unitId) => {
      clearHeldPulse(winId)
      return sessionActions.activateWindowUnit(winId, unitId)
    },
    focusWindow: bringToFront,
    detachTab: detachSessionTab,
    sessionDrag,
    onUnpinSession: (sid) => sessionMenu.togglePin(sid),
    onUnarchiveSession: (item) => sessionMenu.unarchiveSessionItem(item),
    onCloseTab: (winId, unitId) => panelActions.cancelUnit(unitId),
    sessionMenuItems: sessionMenu.sessionMenuItems,
    contextMenu,
    isDeletedWorkspacePath: workspaceActions.isDeletedPath,
    isSubagentSession,
    runtime: panelRuntime,
  })

  const searchTimers = new Map()
  const searchSeqs = new Map()
  const watchPingTimers = new Map()

  function pulseWatchPing(winId) {
    if (!winId || !rawWindow(winId)) return
    const prev = watchPingTimers.get(winId)
    if (prev) clearTimeout(prev)
    patchWindow(winId, { watchPing: true })
    const timer = setTimeout(() => {
      watchPingTimers.delete(winId)
      if (rawWindow(winId)) patchWindow(winId, { watchPing: false })
    }, 560)
    watchPingTimers.set(winId, timer)
  }

  function cancelWindowSearch(winId) {
    if (!winId) return
    const prevTimer = searchTimers.get(winId)
    if (prevTimer) {
      clearTimeout(prevTimer)
      searchTimers.delete(winId)
    }
    searchSeqs.set(winId, (searchSeqs.get(winId) || 0) + 1)
    const cur = rawWindow(winId)
    if (cur && cur.searchLoading) patchWindow(winId, { searchLoading: false })
  }

  function runWindowRecursiveSearch(winId, rawQuery) {
    const prevTimer = searchTimers.get(winId)
    if (prevTimer) {
      clearTimeout(prevTimer)
      searchTimers.delete(winId)
    }
    const query = String(rawQuery || '').trim()
    if (!query) {
      searchSeqs.set(winId, (searchSeqs.get(winId) || 0) + 1)
      if (rawWindow(winId)) patchWindow(winId, { searchResults: null, searchLoading: false })
      return
    }
    const seq = (searchSeqs.get(winId) || 0) + 1
    searchSeqs.set(winId, seq)
    patchWindow(winId, { searchLoading: true })
    const timer = setTimeout(() => {
      searchTimers.delete(winId)
      const win = rawWindow(winId)
      if (!win || win.kind === 'trash' || !win.path) return
      const searchPath = win.path
      rpc('search', { path: searchPath, query, maxDepth: 6, maxEntries: 500 })
        .then((res) => {
          if (searchSeqs.get(winId) !== seq) return
          const cur = rawWindow(winId)
          if (!cur || !samePath(cur.path, searchPath) || !cur.searchRecursive) return
          patchWindow(winId, {
            searchResults: Array.isArray(res && res.entries) ? res.entries : [],
            searchLoading: false,
          })
        })
        .catch(() => {
          if (searchSeqs.get(winId) !== seq) return
          if (rawWindow(winId)) patchWindow(winId, { searchResults: [], searchLoading: false })
        })
    }, 180)
    searchTimers.set(winId, timer)
  }

  function isSoloPreviewWindow(winId) {
    const mw = panelRuntime.stateWindow(winId)
    if (!mw || !mw.panels) return false
    return Boolean(!mw.panels.preview.hidden && mw.panels.files.hidden && mw.panels.ai.hidden)
  }

  function applySelectionToPreview(winId, entries, selectedPaths) {
    if (!Array.isArray(selectedPaths) || selectedPaths.length === 0) return
    if (selectedPaths.length > 1) {
      patchWindow(
        winId,
        Object.assign(
          {
            previewPath: '',
            previewData: buildMultiPreviewData(entries, selectedPaths),
            previewLoading: false,
            previewError: '',
          },
          clearPdfUrl(winId),
        ),
      )
      return
    }
    const entry = (Array.isArray(entries) ? entries : []).find((e) => e && samePath(e.path, selectedPaths[0]))
    if (entry) loadPreview(winId, entry, { allowDirSummary: true, forceClear: true }).catch(() => {})
  }

  /** Silent Space preview toggle: folder windows toggle/switch right-hand preview; Desktop reuses or creates Preview-only window. */
  function handleSpacePreview() {
    if (!state.info || state.info.preview === false) return
    const focusId = state.focusId || 'desktop'
    if (focusId === 'desktop') {
      const desktopPath = state.desktop && state.desktop.path ? state.desktop.path : ''
      const desktopEntries = (state.desktop && Array.isArray(state.desktop.entries) ? state.desktop.entries : []) || []
      const desktopSel = selection.getSelection('desktop')
      if (!desktopPath || desktopSel.length === 0) return
      const existing = state.windows.find((w) => w && w.kind !== 'trash' && samePath(w.path, desktopPath))
      if (existing) {
        bringToFront(existing.id)
        selection.setSelection(desktopSel, desktopSel[0] || null, existing.id, { focusId: existing.id })
        ensurePreviewPanelShown(existing.id)
        applySelectionToPreview(existing.id, existing.entries || desktopEntries, desktopSel)
        return
      }
      const canvas = canvasMetrics()
      const w = Math.min(580, Math.max(360, Math.round(canvas.w * 0.5)))
      const h = Math.min(500, Math.max(340, Math.round(canvas.h * 0.68)))
      const x = Math.round(Math.max(12, (canvas.w - w) / 2))
      const y = Math.round(Math.max(12, (canvas.h - h) / 2))
      const winId = openWindow(desktopPath, { skipAttachSession: true, width: w, height: h, x, y })
      suppressSyncPreviewWinId = winId
      try {
        panelRuntime.showPanel(winId, 'preview')
        panelRuntime.hidePanel(winId, 'files')
        panelRuntime.hidePanel(winId, 'ai')
        panelRuntime.applyWindowWidth(winId, w)
      } finally {
        suppressSyncPreviewWinId = ''
      }
      patchWindow(winId, { entries: desktopEntries.slice() })
      selection.setSelection(desktopSel, desktopSel[0] || null, winId, { focusId: winId })
      applySelectionToPreview(winId, desktopEntries, desktopSel)
      return
    }
    const win = windowById(focusId)
    if (!win || win.kind === 'trash' || win.prismOpen) return
    if (isSoloPreviewWindow(win.id)) {
      closeWindow(win.id)
      selection.focusSurface('desktop')
      return
    }
    const sel = selection.getSelection(win.id)
    const entries = Array.isArray(win.entries) ? win.entries : []
    if (!win.previewOn) {
      togglePreviewSilently(win.id)
      if (sel.length > 0) applySelectionToPreview(win.id, entries, sel)
      return
    }
    if (sel.length === 1) {
      const entry = entries.find((e) => e && samePath(e.path, sel[0]))
      if (entry && !samePath(win.previewPath, entry.path)) {
        loadPreview(win.id, entry, { allowDirSummary: true, forceClear: true }).catch(() => {})
        return
      }
    } else if (sel.length > 1) {
      const alreadyMulti =
        win.previewData && win.previewData.kind === 'multi' && Number(win.previewData.count) === sel.length
      if (!alreadyMulti) {
        applySelectionToPreview(win.id, entries, sel)
        return
      }
    }
    panelActions.togglePanel(win.id, 'preview')
  }

  function visibleEntriesForSurface(surfaceId) {
    const showHidden = Boolean(state.showHidden)
    if (!surfaceId || surfaceId === 'desktop') {
      const raw = state.desktop && Array.isArray(state.desktop.entries) ? state.desktop.entries : []
      const visible = showHidden ? raw : raw.filter((e) => e && !isHiddenDotfile(e.name))
      const gridEl = typeof document !== 'undefined' ? document.querySelector('.fm-grid') : null
      const deskZoom = gridZoomMetrics(state.desktopZoomIdx)
      const cap = desktopGridCapacity(gridEl ? gridEl.clientWidth : 960, gridEl ? gridEl.clientHeight : 600, deskZoom)
      return resolveDesktopGrid(visible, state.desktopLayout || DEFAULT_DESKTOP_LAYOUT, cap).orderedEntries
    }
    const win = rawWindow(surfaceId)
    if (!win || win.kind === 'trash') return []
    const entries = Array.isArray(win.entries) ? win.entries : []
    const searchQuery = String(win.searchQuery || '')
    const searchType = win.searchType || 'all'
    const searchActive = Boolean(searchQuery.trim() || searchType !== 'all' || win.searchRecursive)
    const isRecursive = Boolean(win.searchRecursive && searchQuery.trim())
    const visible =
      isRecursive && Array.isArray(win.searchResults)
        ? filterWindowEntries(win.searchResults, { showHidden, query: '', typeFilter: searchType })
        : filterWindowEntries(entries, { showHidden, query: searchQuery, typeFilter: searchType })
    const sorted = fileList.sortEntries(visible, win.sortKey || 'name', win.sortDir || 'asc', win.dirsFirst !== false)
    if (win.viewMode === 'list' && !searchActive && Array.isArray(win.expandedDirs) && win.expandedDirs.length > 0) {
      const sortFn = (list) =>
        fileList.sortEntries(
          filterWindowEntries(list, { showHidden, query: '', typeFilter: searchType }),
          win.sortKey || 'name',
          win.sortDir || 'asc',
          win.dirsFirst !== false,
        )
      return flattenListTree(sorted, win.expandedDirs, state.dirEntriesCache || {}, sortFn).map((row) => row.entry)
    }
    return sorted
  }

  function scrollSurfaceIndexIntoView(surfaceId, entries, index, cols) {
    if (index < 0 || index >= entries.length) return
    const targetPath = entries[index] && entries[index].path
    if (!targetPath) return
    if (!surfaceId || surfaceId === 'desktop') {
      const gridEl = typeof document !== 'undefined' ? document.querySelector('.fm-grid') : null
      if (gridEl) scrollFileItemIntoView(gridEl, targetPath, samePath)
      return
    }
    const win = rawWindow(surfaceId)
    const body = bodyNodes.get(surfaceId)
    if (!win || !body) return
    if (entries.length > 120) {
      const winZoom = gridZoomMetrics(state.windowZoomIdx)
      const nextTop = scrollTopForIndex({
        index,
        viewMode: win.viewMode === 'list' ? 'list' : 'grid',
        cols,
        rowHeight: win.viewMode === 'list' ? undefined : winZoom.cellH + 6,
        scrollTop: body.scrollTop,
        viewportHeight: body.clientHeight || 360,
      })
      if (nextTop !== null && Math.abs(body.scrollTop - nextTop) > 1) {
        body.scrollTop = nextTop
        const key = fileScrollKey(win)
        if (key) scrollMemory.set(key, { top: nextTop, left: body.scrollLeft })
      }
      return
    }
    scrollFileItemIntoView(body, targetPath, samePath)
  }

  const windowFrame = createWindowFrame({
    h,
    React,
    uiPrimitives,
    primitives: rowsView.primitives,
    getState: () => state,
    patch,
    t,
    bodyNodes,
    inputNodes,
    scrollMemory,
    textCommands,
    contextMenu,
    loadTrash,
    menus,
    bringToFront,
    drag,
    shield: dragShield,
    windowDrag,
    aiOptions,
    canStep,
    stepHistory,
    jumpHistoryIndex,
    navigateWindow,
    openWindow,
    loadWindow,
    togglePreview,
    minimizeWindow,
    toggleMaximize,
    closeWindow,
    onAutoCollapseToaster: (win) => {
      if (win && win.id && !win.toasterRailNarrowCollapsed) {
        patchWindow(win.id, { toasterRailNarrowCollapsed: true })
      }
    },
    trashBody,
    aiUnitView,
    phaseClient,
    fileList,
    columnView,
    tabActions,
    columnActions,
    listTreeActions,
    gridZoomActions,
    onExternalDrop: handleExternalFileDrop,
    isReducedMotion: () => Boolean(state.effectiveReducedMotion),
    patchWindow,
    patchWindowAi,
    startSplit,
    marquee,
    mutations,
    selection,
    entryItem,
    previewPanel,
    toasterRail,
    prismCanvas,
    prismClient,
    prismIconCache,
    sessionTabs,
    icons,
    references,
    viewState,
    setTip,
    runtime: panelRuntime,
    panelActions,
    windowById: (id) => windowById(id),
    setWindowInput: composer.setWindowInput,
    submitWindowInput: composer.submitWindowInput,
    activateWindowUnit: (winId, unitId) => {
      clearHeldPulse(winId)
      return sessionActions.activateWindowUnit(winId, unitId)
    },
    stopWindow: composer.stopWindow,
    withdrawQueued: composer.withdrawQueued,
    sendQueuedNow: composer.sendQueuedNow,
    editQueued: composer.editQueued,
    sidechatUi: sidechatBubbleUi,
    heldUi: heldEntryUi,
    getHeldCapsuleProps,
    onStashHeld: composer.stashComposerToHeld,
    onOpenSidechatBubble: openSidechatBubble,
    onOpenSidechatHistoryMenu: openSidechatHistoryMenu,
    /** `@` path autocomplete: validated render model + keyboard/insert hooks. */
    mentionView: composer.mentionView,
    mentionCaret: composer.mentionCaret,
    mentionKeyDown: composer.mentionKeyDown,
    mentionAccept: composer.mentionAccept,
    mentionDrill: composer.mentionDrill,
    mentionClose: composer.mentionClose,
    // Image attachments: the frame owns the picker and chips only; the
    // composer owns limits, upload and the real prompt content.
    addAttachments: composer.addAttachmentFiles,
    removeAttachment: composer.removeAttachment,
    /** `/` skills and commands: same hooks; a pick may execute on the Host. */
    slashView: composer.slashView,
    slashCaret: composer.slashCaret,
    slashKeyDown: composer.slashKeyDown,
    slashAccept: composer.slashAccept,
    slashClose: composer.slashClose,
    slashCatalog: composer.slashCatalog,
    slashTriggerItem: composer.slashTriggerItem,
    onSearchRecursive: runWindowRecursiveSearch,
    onCancelSearch: cancelWindowSearch,
    onSpringOpenFolder: handleSpringOpenFolder,
    copyText: copyToSystemClipboard,
    workspaceFolders,
    workspaceActions,
    onToggleSidebarCollapse: toggleSidebarSectionCollapse,
    onSetAllSidebarCollapsed: setAllSidebarSectionsCollapsed,
    onToggleSidebarStar: toggleSidebarFavoriteStar,
  })
  /** Workspace shortcuts: draggable floating dock with topbar docking mode. */
  const workspacePanel = createWorkspacePanel({
    h,
    React,
    patch,
    shield: dragShield,
    focusOrOpenPath,
    baseName,
    workspaceMenuItems: workspaceActions.workspaceMenuItems,
    contextMenu,
    onUpdateDock: updateWorkspaceDock,
    closeDesktopMenu: () => patch({ menu: null }),
  })

  let realWallpaperMod = null
  let realWallpaperPanel = null
  function ensureRealWallpaperPanel(mod) {
    if (realWallpaperPanel && realWallpaperMod === mod) return realWallpaperPanel
    realWallpaperMod = mod
    realWallpaperPanel = mod.createWallpaperPanel({
      h,
      React,
      t,
      onToggleOpen: toggleWallpaperPanel,
      onClose: closeWallpaperPanel,
      onSelectPreset: (index) =>
        applyWallpaperConfig({ kind: 'preset', preset: clampWallpaperPreset(index), customId: '' }),
      onSelectCustom: (id) => applyWallpaperConfig({ kind: 'custom', customId: id }),
      onImportFile: importWallpaperFile,
      onDeleteCustom: deleteCustomWallpaper,
      onChangeDim: (dim) => applyWallpaperConfig({ dim: clampWallpaperDim(dim) }, { persist: false }),
      onCommitDim: (dim) => applyWallpaperConfig({ dim: clampWallpaperDim(dim) }, { persist: true }),
    })
    return realWallpaperPanel
  }
  const wallpaperPanel = {
    WallpaperControl(props) {
      const enabled = Boolean((props && props.open) || !(props && props.hideTrigger))
      const chunk = useOverlayChunkWithFeedback(enabled, '壁纸设置面板')
      if (!enabled || chunk.status !== 'ready' || !chunk.mod || typeof chunk.mod.createWallpaperPanel !== 'function') {
        return null
      }
      return h(ensureRealWallpaperPanel(chunk.mod).WallpaperControl, props)
    },
  }

  function refreshWorkspacesView() {
    patch({ wmRefreshTick: (Number(state.wmRefreshTick) || 0) + 1 })
    loadWorkspaces().catch(() => {})
  }

  registerWorkspaceContextMenus(contextMenu, {
    patch,
    setTip,
    workspaceActions,
    sessionMenu,
    sessionMeta,
    trashSessions: (items) => sessionTransferClient.trashSessions(items),
    focusOrOpenPath,
    focusOrOpenSession: focusOrOpenWorkspaceSession,
    openConcurrentSession,
    onRefreshWorkspaces: refreshWorkspacesView,
  })
  registerTrashContextMenus(contextMenu, {
    t,
    getState: () => state,
    mutations,
    loadTrash,
    getDeletedWorkspaces: workspaceActions.getDeleted,
    restoreWorkspace: workspaceActions.restoreWorkspace,
    restoreWorkspaces: workspaceActions.restoreWorkspaces,
    confirmRestoreWorkspaces: workspaceActions.confirmRestoreWorkspaces,
    forgetWorkspace: workspaceActions.forgetWorkspace,
    forgetWorkspaces: workspaceActions.forgetWorkspaces,
    confirmForgetWorkspaces: workspaceActions.confirmForgetWorkspaces,
    emptyDeletedWorkspaces: workspaceActions.emptyDeletedWorkspaces,
    restoreTrashedSessions: (items) => sessionTransferClient.restoreTrashedSessions(items),
    confirmRestoreTrashedSessions: (items) => sessionTransferClient.confirmRestoreTrashedSessions(items),
    purgeTrashedSessions: (items) => sessionTransferClient.confirmPurgeTrashedSessions(items),
    emptyTrashedSessions: () => sessionTransferClient.confirmEmptyTrashedSessions(),
    loadTrashedSessions: () => sessionTransferClient.loadTrashedSessions(),
  })
  registerImageContextMenus(contextMenu, {
    patch,
    setTip,
    copyText: copyToSystemClipboard,
    addAiReferences: references.add,
    showAiPanel,
    focusWindowInput: viewState.focusInput,
    showInFiles: (entry, workspace) => showFileInFilesView(entry, workspace),
    rpc,
  })

  function saveAiSettings(aiPatch) {
    const incoming = aiPatch && typeof aiPatch === 'object' ? aiPatch : {}
    const currentAi = Object.assign({}, DEFAULT_SETTINGS.ai, state.settings && state.settings.ai)
    const nextAi = sanitizeSettings({ ai: Object.assign({}, currentAi, incoming) }).ai
    const toggledInternal = Object.prototype.hasOwnProperty.call(incoming, 'showInternalWorkspaces')
    patch({ settings: Object.assign({}, state.settings, { ai: nextAi }) })
    return rpc('saveSettings', { settings: { ai: nextAi } })
      .then((saved) => {
        if (saved && typeof saved === 'object') {
          const clean = sanitizeSettings(saved)
          patch({ settings: Object.assign({}, state.settings, { preview: clean.preview, ai: clean.ai }) })
          if (toggledInternal) {
            refreshWorkspacesView().catch(() => {})
          }
          return clean.ai
        }
        return nextAi
      })
      .catch(() => nextAi)
  }

  function scanOrphanSessions() {
    return rpc('orphanSessionPatrolScan').catch((error) => ({
      ok: false,
      error: describeError(error),
      items: [],
      counts: { total: 0, orphanSubagent: 0, orphanSidechat: 0, strayToaster: 0, strayPrism: 0 },
    }))
  }

  async function trashOrphanSessions(items) {
    try {
      const res = await rpc('orphanSessionPatrolTrash', { items: Array.isArray(items) ? items : [] })
      if (res && res.ok) {
        const count = Number(res.trashedCount) || 0
        const done = Array.isArray(res.done) ? res.done : []
        const failed = Array.isArray(res.failed) ? res.failed : []
        const affected = new Set()
        for (const e of done) {
          if (!e) continue
          if (e.sessionId) affected.add(e.sessionId)
          for (const cid of e.childSessionIds || []) affected.add(cid)
          for (const scid of e.sidechatSessionIds || []) affected.add(scid)
        }
        const curFloats = Array.isArray(state.sidechatFloats) ? state.sidechatFloats : []
        const toClose = curFloats.filter((f) => f && affected.has(f.sessionId))
        if (toClose.length > 0) {
          for (const fl of toClose) detachSidechatStream(fl.sessionId, true)
          const closeSet = new Set(toClose.map((f) => f.sessionId))
          patch({ sidechatFloats: curFloats.filter((f) => f && !closeSet.has(f.sessionId)) })
        }
        if (Array.isArray(res.entries)) patch({ trashedSessions: res.entries })
        for (const win of state.windows || []) {
          if (win && win.kind === 'trash') loadTrash(win.id)
        }
        refreshTrashPresence()
        loadSessions({ force: true }).catch(() => {})
        loadWorkspaces().catch(() => {})
        refreshWorkspacesView().catch(() => {})
        toasterClient.refresh({ force: true }).catch(() => {})
        refreshNativeHostSessions()
        if (failed.length > 0) {
          const firstErr = (failed[0] && failed[0].error) || res.error || '部分条目移入失败'
          setTip(
            count > 0
              ? `已将 ${count} 条孤儿/残留会话移入回收站，${failed.length} 条失败：${firstErr}`
              : `${failed.length} 条会话移入回收站失败：${firstErr}`,
          )
        } else {
          setTip(count > 0 ? `已将 ${count} 条孤儿/残留会话移入回收站` : '没有会话被移入回收站')
        }
        return res
      }
      const errMsg =
        (res && res.error) ||
        (res && Array.isArray(res.failed) && res.failed[0] && res.failed[0].error) ||
        '移入回收站失败'
      setTip(errMsg)
      return Object.assign({ ok: false, trashedCount: 0, error: errMsg }, res || {})
    } catch (error) {
      setTip(describeError(error))
      return { ok: false, trashedCount: 0, error: describeError(error) }
    }
  }

  function cleanupDisposableSessions() {
    return rpc('toasterControl', { op: 'cleanupDisposableSessions', includeLegacy: true })
      .then((res) => {
        if (res && res.ok) {
          const count = Number(res.cleanedCount) || 0
          setTip(count > 0 ? `已清理 ${count} 条无引用的一次性会话` : '当前没有需要清理的一次性会话')
          refreshWorkspacesView().catch(() => {})
          toasterClient.refresh({ force: true }).catch(() => {})
          return res
        }
        setTip((res && res.error) || '清理一次性会话失败')
        return res
      })
      .catch((error) => {
        setTip(describeError(error))
        return { ok: false, cleanedCount: 0 }
      })
  }

  /**
   * Lazy workspace-manager shell (`client-workspace-manager.js` + SUPERVISOR_CSS).
   * Loaded strictly on-demand when the user opens the Workspace Manager overlay.
   */
  let realWorkspaceManagerMod = null
  let realWorkspaceManager = null
  function ensureRealWorkspaceManager(mod) {
    if (realWorkspaceManager && realWorkspaceManagerMod === mod) return realWorkspaceManager
    realWorkspaceManagerMod = mod
    if (mod && typeof mod.SUPERVISOR_CSS === 'string') mountChunkStyle('workspace-manager', mod.SUPERVISOR_CSS)
    realWorkspaceManager = mod.createWorkspaceManager({
      h,
      React,
      uiPrimitives,
      rowsView,
      closeWorkspaceManager,
      onPreviewSessionChange: (sid) => {
        wmPreviewSessionId = String(sid || '')
        if (wmPreviewSessionId && aiReplyNotifier) aiReplyNotifier.syncViewedReadState()
      },
      focusOrOpenPath,
      focusOrOpenSession: focusOrOpenWorkspaceSession,
      openFile: openFileDirectly,
      onFileContextMenu: (event, file, workspace, addToSupervisor) => {
        if (!file || !file.path) return
        const entry = {
          path: file.path,
          name: file.name || baseName(file.path),
          dir: false,
          size: Number(file.size) || 0,
          mtime: Number(file.mtime) || 0,
        }
        contextMenu.openAt(event, {
          target: {
            kind: 'file',
            entry,
            workspace: workspace || null,
            onAddToSupervisor: typeof addToSupervisor === 'function' ? addToSupervisor : null,
          },
          surface: { kind: 'wm-preview' },
          selection: { mode: 'single', count: 1, items: [entry.path] },
          capabilities: { supervisor: typeof addToSupervisor === 'function' },
        })
      },
      openSessionInHost,
      rpc,
      setTip,
      notificationCenter,
      icons,
      glyphFor,
      markdownProvider,
      workspaceActions,
      contextMenu,
      onSaveAiSettings: saveAiSettings,
      onCleanupDisposableSessions: cleanupDisposableSessions,
      onScanOrphanSessions: scanOrphanSessions,
      onTrashOrphanSessions: trashOrphanSessions,
      onOpenUsageLedger: openAiUsageLedger,
      onRefreshWorkspaces: refreshWorkspacesView,
      onUnpinSession: (sid) => sessionMenu.togglePin(sid),
      onArchiveSession: (sessionId) => sessionMenu.archiveSessionItem({ sessionId }),
      onUnarchiveSession: (sessionId) => sessionMenu.unarchiveSessionItem({ sessionId }),
      onOpenSidechat: (rec) => openSidechatFloatRecord(rec, null, { resumeOnHost: true }),
      onMoveSessions: ({ sessions, targetWorkspace, mode } = {}) => {
        if (!targetWorkspace || !Array.isArray(sessions) || sessions.length === 0) return
        const fn = mode === 'copy' ? sessionTransferClient.copySessions : sessionTransferClient.moveSessions
        fn({
          items: sessions,
          targetWorkspaceId: targetWorkspace.id || '',
          targetWorkspacePath: targetWorkspace.path || '',
          targetWorkspaceTitle: targetWorkspace.title || baseName(targetWorkspace.path),
          focusTargetWindow: false,
        })
      },
      now: () => Date.now(),
      onDragPayload: (payload) => {
        lastWorkspaceDragPayload = payload
      },
      onDataRequest: (record) => {
        workspaceDataRequests.push(record)
        if (workspaceDataRequests.length > 200) workspaceDataRequests.shift()
      },
    })
    return realWorkspaceManager
  }

  const workspaceManager = {
    WorkspaceManager(props) {
      const chunk = lazyChunkShell.useChunk('workspace-manager', { enabled: true, cssKey: 'SUPERVISOR_CSS' })
      if (chunk.status === 'error') {
        return h(lazyChunkShell.ErrorCard, {
          label: '工作区总管加载失败',
          error: chunk.error,
          onRetry: chunk.retry,
          onClose: closeWorkspaceManager,
        })
      }
      if (chunk.status !== 'ready' || !chunk.mod) {
        return h(lazyChunkShell.LoadingCard, { label: '正在加载工作区总管…' })
      }
      const wm = ensureRealWorkspaceManager(chunk.mod)
      return h(wm.WorkspaceManager, props)
    },
    consumeEscape: () => (realWorkspaceManager ? realWorkspaceManager.consumeEscape() : false),
    deleteSelection: () => (realWorkspaceManager ? realWorkspaceManager.deleteSelection() : undefined),
  }

  let realBalanceWidgetMod = null
  let realBalanceWidget = null
  function ensureRealBalanceWidget(mod) {
    if (realBalanceWidget && realBalanceWidgetMod === mod) return realBalanceWidget
    realBalanceWidgetMod = mod
    realBalanceWidget = mod.createBalanceWidget({
      h,
      React,
      rpc,
      createPortal,
      closeDesktopMenu: () => patch({ menu: null }),
      onNotify: (opts) => notificationCenter.showNotice(opts),
    })
    return realBalanceWidget
  }
  const balanceWidget = {
    BalanceWidget(props) {
      const enabled = Boolean(props && props.enabled)
      const chunk = useOverlayChunkWithFeedback(enabled, '余额与用量胶囊')
      if (!enabled || chunk.status !== 'ready' || !chunk.mod || typeof chunk.mod.createBalanceWidget !== 'function') {
        return null
      }
      return h(ensureRealBalanceWidget(chunk.mod).BalanceWidget, props)
    },
  }

  const openFileLinkFromNotif = (filePath) => {
    if (!filePath) return
    const targetWin = focusedWindow()
    if (targetWin && targetWin.id) {
      previewFileInWindow(targetWin.id, { path: filePath, name: baseName(filePath), dir: false })
    } else {
      rpc('open', { path: filePath }).catch(() => {})
    }
  }

  const fileOpOverlay = createFileOpOverlay({
    h,
    React,
    getMarkdownProvider: () => markdownProvider,
    onOpenFileLink: openFileLinkFromNotif,
  })

  const notificationCenterDeps = {
    h,
    React,
    getState: () => state,
    patch,
    rpc,
    setTip,
    getMarkdownProvider: () => markdownProvider,
    onOpenFileLink: openFileLinkFromNotif,
    toasterClient,
    prismClient,
    aiInteractionHistory,
    aiReplyNotifier,
    onUpdateSettings: (settingsPatch) => {
      const merged = Object.assign({}, state.notificationSettings, settingsPatch || {})
      patch({ notificationSettings: merged })
      rpc('notifSettingsSave', { settings: settingsPatch || {} })
        .then((res) => {
          if (res && res.ok && res.settings) {
            patch({ notificationSettings: res.settings })
          }
        })
        .catch(() => {})
    },
    onOpenSession: (ws, sid) => {
      if (ws && ws.path) focusOrOpenReplySession(ws.path, sid)
    },
    onOpenSubagent: (sid) => {
      if (sid) openSessionInHost(sid)
    },
    onNativePendingAnswered: () => syncNativePending(),
    getStorage: desktopStorage,
  }
  const notificationCenterChrome = createNotificationCenterChrome(notificationCenterDeps)
  let realNotifDrawerMod = null
  let realNotifDrawerUi = null
  function ensureRealNotifDrawer(mod) {
    if (realNotifDrawerUi && realNotifDrawerMod === mod) return realNotifDrawerUi
    realNotifDrawerMod = mod
    realNotifDrawerUi = mod.createNotificationCenterDrawer(notificationCenterDeps, notificationCenterChrome)
    return realNotifDrawerUi
  }
  function LazyNotificationCenterDrawer(props) {
    const open = Boolean(props && props.open)
    const everOpenedRef = React.useRef(false)
    if (open) everOpenedRef.current = true
    const enabled = Boolean(open || everOpenedRef.current)
    const chunk = useOverlayChunkWithFeedback(enabled, '通知中心')
    React.useEffect(() => {
      if (!open || chunk.status !== 'error' || typeof document === 'undefined') return undefined
      const onKey = (event) => {
        if (event && event.key === 'Escape') {
          event.preventDefault()
          patch({ notifCenterOpen: false })
        }
      }
      document.addEventListener('keydown', onKey)
      return () => document.removeEventListener('keydown', onKey)
    }, [open, chunk.status])
    if (chunk.status === 'ready' && chunk.mod && typeof chunk.mod.createNotificationCenterDrawer === 'function') {
      return h(ensureRealNotifDrawer(chunk.mod).NotificationCenterDrawer, props)
    }
    return h(
      'aside',
      {
        className: 'fm-nc-col' + (open ? ' is-open' : ''),
        'data-fm-nc-drawer': '1',
        'aria-hidden': open ? undefined : 'true',
      },
      open && chunk.status === 'error'
        ? h(lazyChunkShell.ErrorCard, {
            label: '通知中心加载失败',
            error: chunk.error,
            onRetry: chunk.retry,
            onClose: () => patch({ notifCenterOpen: false }),
          })
        : open
          ? h(
              'div',
              { className: 'fm-chunk-loading' },
              h('div', { className: 'fm-chunk-spinner' }),
              '正在加载通知中心…',
            )
          : null,
    )
  }
  const notificationCenterUi = Object.assign({}, notificationCenterChrome, {
    NotificationCenterDrawer: LazyNotificationCenterDrawer,
  })

  let realControlCenterMod = null
  let realControlCenterUi = null
  function ensureRealControlCenter(mod) {
    if (realControlCenterUi && realControlCenterMod === mod) return realControlCenterUi
    realControlCenterMod = mod
    realControlCenterUi = mod.createControlCenter({
      h,
      React,
      onClose: () => patch({ controlCenterOpen: false }),
      onSetAppearance: setAppearanceMode,
      onSetTheme: (theme) => toggleWorkspaceManagerTheme(theme),
      onSelectWallpaperPreset: (index) =>
        applyWallpaperConfig({ kind: 'preset', preset: clampWallpaperPreset(index), customId: '' }),
      onOpenWallpaperPanel: openWallpaperPanel,
      onTogglePersistWindows: togglePersistWindows,
      onClearWindowLayout: () => {
        clearPersistedWindowLayout()
        setTip('已清空保存的窗口布局')
      },
      onRefreshCacheStats: () => {
        refreshCacheStats().catch(() => {})
      },
      onClearCache: () => {
        clearLocalCache().catch(() => {})
      },
      onToggleReducedMotion: toggleReducedMotion,
      onToggleDebug: toggleDebug,
      closeDesktop: () => {
        patch({ controlCenterOpen: false })
        closeDesktop()
      },
    })
    return realControlCenterUi
  }
  const controlCenterUi = {
    ControlCenterPopover(props) {
      const enabled = Boolean(props && props.open)
      const chunk = useOverlayChunkWithFeedback(enabled, '控制中心')
      if (!enabled || chunk.status !== 'ready' || !chunk.mod || typeof chunk.mod.createControlCenter !== 'function') {
        return null
      }
      return h(ensureRealControlCenter(chunk.mod).ControlCenterPopover, props)
    },
  }

  const desktop = createDesktop({
    h,
    React,
    ErrorBoundary: DiagnosticErrorBoundary,
    useStore,
    getState: () => state,
    patch,
    trace,
    boot,
    t,
    setTip,
    textCommands,
    menus,
    contextMenu,
    WALLPAPERS,
    SHARED_CSS,
    DESKTOP_CSS,
    TOAST_CSS,
    DROP_CSS,
    BUILD,
    toggleDebug,
    cycleWallpaper,
    wallpaperPanel,
    copyText: copyToSystemClipboard,
    balanceWidget,
    closeDesktop,
    openTrashWindow,
    openWindow,
    restoreMinimizedWindow,
    closeWindow,
    toggleControlCenter,
    controlCenterUi,
    onOpenOverlay: () => {
      themeChunkController.ensureOverlaysCss().catch(() => {})
    },
    marquee,
    drag,
    mutations,
    selection,
    icons,
    glyphFor,
    entryItem,
    windowFrame,
    workspacePanel,
    workspaceManager,
    toggleWorkspaceManager,
    toggleWorkspaceManagerTheme,
    uiDialogs,
    phaseOverlayHost,
    spineCalloutStore,
    toasterTopbar,
    onPinToasterToTopbar: (toasterId) => toasterClient.updatePlacement({ op: 'pinTopbar', toasterId }, focusedWindow()),
    toasterPopover,
    onCloseToasterPopover: toasterClient.closePopover,
    toasterManager,
    toasterWizard,
    toasterWheel,
    prismPreflightModal,
    prismPitchModal,
    prismProgressModal,
    prismSettingsModal,
    aiUsageLedgerModal,
    sidechatFloatLayer,
    sidechatBubbleUi,
    sidechatActions,
    heldPopoverUi,
    upstreamBoardFloatLayer,
    upstreamDiagModal,
    upstreamSelectionBar,
    upstreamClient,
    notificationCenterUi,
    fileOpOverlay,
    onCancelFileOp: (jobId) => {
      const handled = notificationCenter.cancel(jobId)
      if (handled !== null) return handled
      const id = String(jobId || '')
      if (id.startsWith('smv-')) return sessionTransferClient.cancelJob(jobId)
      if (id.startsWith('wmv-')) return workspaceRelocateClient.cancelJob(jobId)
      return fileOpRunner.cancel(jobId)
    },
    onDismissFileOp: (jobId) => {
      notificationCenter.dismiss(jobId, 'manual')
      const id = String(jobId || '')
      if (id.startsWith('wst-')) return workspaceActions.dismissJob(jobId)
      if (id.startsWith('fop-') || id.startsWith('fnt-')) return fileOpRunner.dismiss(jobId)
      if (id.startsWith('wmv-') || id.startsWith('wnt-')) return workspaceRelocateClient.dismissJob(jobId)
      if (id.startsWith('smv-') || id.startsWith('snt-')) return sessionTransferClient.dismissJob(jobId)
      return undefined
    },
    onActivateFileOp: (uid) => {
      notificationCenter.activate(uid)
    },
    onHoverPauseNotif: (uid, paused) => {
      notificationCenter.setCardHoverPaused(uid, paused)
    },
    onCanvasResize: fitMaximizedWindows,
    onMoveDesktopItems: moveDesktopItems,
    onPrepareExternalDesktopDrop: prepareExternalDesktopDrop,
    onExternalDrop: handleExternalFileDrop,
    gridZoomActions,
    onDesktopActivate: () => {
      if (!state.info) return
      polling.kickSync()
      loadWorkspaces().catch(() => {})
      loadHeldMessages().catch(() => {})
      refreshDesktop().catch(() => {})
      toasterClient.refresh({ incremental: true }).catch(() => {})
      if (prismClient) prismClient.syncVisibleWindows().catch(() => {})
    },
    getMarkdownProvider: () => markdownProvider,
    onOpenFileLink: openFileLinkFromNotif,
  })

  /* ----------------------------------------------------------------- */
  /* plugin body                                                       */
  /* ----------------------------------------------------------------- */

  /**
   * The session API is a guarded property of the remote namespace: reading
   * `remote.session` without declaring the dependency throws, so every
   * access goes through here and degrades to "unavailable" instead of
   * taking the whole plugin down.
   */
  const diagnostics = createDiagnostics({ rpc, trace, React })

  function apply(ctx) {
    try {
      applyInner(ctx)
    } catch (error) {
      const message = String((error && error.message) || error)
      const stack = String((error && error.stack) || '')
      try {
        console.error('[dsh-pinocchio] apply failed:', error)
      } catch (ignored) {
        /* Console is best effort. */
      }
      try {
        rpc('report', { kind: 'apply-error', message, stack }).catch(() => {})
      } catch (ignored) {
        /* Reporting is best effort. */
      }
    }
  }

  function applyInner(ctx) {
    inputTrace.bind()
    startQueueTicker()
    // Typography customisation: the panel reads these CSS variables, so a user
    // can retune sizes without editing the bundle. Values persist to
    // <data dir>/settings.json via the host.
    try {
      const THEME_KEYS = {
        textSize: '--fm-text-size',
        lineHeight: '--fm-line-height',
        codeSize: '--fm-code-size',
        codeLineHeight: '--fm-code-line',
        managerBackground: '--fm-manager-bg',
      }
      const themeValues = Object.assign({}, DEFAULT_SETTINGS.theme)
      const applyThemeValues = () => {
        for (const key of Object.keys(THEME_KEYS)) {
          document.documentElement.style.setProperty(THEME_KEYS[key], themeValues[key])
        }
      }
      const applyTheme = (options) => {
        const settings = options || {}
        const applied = {}
        for (const key of Object.keys(THEME_KEYS)) {
          const value = settings[key]
          if (value === undefined || value === null || value === '') continue
          if (key === 'managerBackground') {
            const color = sanitizeManagerBackground(value)
            if (!color) continue
            themeValues[key] = color
            applied[key] = color
            continue
          }
          themeValues[key] = typeof value === 'number' ? value + 'px' : String(value)
          applied[key] = themeValues[key]
        }
        applyThemeValues()
        return applied
      }
      // Load persisted settings once, then keep the file in step with edits.
      // The Host and this UI share one schema, so sanitising on the client
      // also supplies the same defaults/bounds on an older Host response.
      rpc('settings')
        .then((value) => {
          const loaded = sanitizeSettings(value)
          applyTheme(loaded.theme)
          const hasHostWallpaper = Boolean(
            value && typeof value === 'object' && value.wallpaper && typeof value.wallpaper === 'object',
          )
          const resolvedWallpaper = hasHostWallpaper
            ? loaded.wallpaper
            : sanitizeWallpaperSetting(state.wallpaperConfig)
          if (hasHostWallpaper) saveWallpaperMirror(desktopStorage(), resolvedWallpaper)
          patch({
            wallpaper: resolvedWallpaper.preset,
            wallpaperConfig: resolvedWallpaper,
            settings: {
              preview: { rawPdf: loaded.preview.rawPdf },
              ai: Object.assign({}, DEFAULT_SETTINGS.ai, loaded.ai),
              wallpaper: resolvedWallpaper,
            },
          })
        })
        .catch(() => {})
      window.__FM_THEME__ = {
        set: (options) => {
          const applied = applyTheme(options)
          // Partial patch: only the theme section is written, so preview,
          // cache and AI units in the settings file stay untouched.
          rpc('saveSettings', { settings: { theme: applied } }).catch(() => {})
          return applied
        },
        reset: () => {
          const defaults = Object.assign({}, DEFAULT_SETTINGS.theme)
          applyTheme(defaults)
          rpc('saveSettings', { settings: { theme: defaults } }).catch(() => {})
          return 'reset'
        },
        get: () => Object.assign({}, themeValues),
      }
    } catch (error) {
      /* Theming is optional. */
    }

    // Controlled test surface for Playwright E2E and diagnostics. Read-only
    // accessors plus the few actions the suites need; harmless when unused.
    //
    // Phase 0 seam: `workspaceSnapshot()` is the stable read model for the
    // window/panel/session-unit refactor (docs/wiki/window-panel-unit-fix.md).
    // It only reads state + DOM, so it can stay stable while phases 1-7 change
    // the storage shape. Existing keys above stay untouched; new fields are
    // additive only.
    try {
      window.__FM_TEST__ = {
        build: BUILD,
        rpc,
        trace,
        setTip,
        samePath,
        state: () => state,
        workspaceSnapshot: (options) =>
          collectWorkspaceSnapshot({
            getState: () => state,
            getPanelState: () => panelRuntime.stateSnapshot(),
            build: BUILD,
            maxAiUnits: aiMaxUnits(),
            folderSessions: (folder, keepId) => sessionMeta.folderSessions(folder, keepId),
            options: options && typeof options === 'object' ? options : null,
          }),
        // Canonical store (test surface): workspace/window/panel/unit truth.
        panelState: () => panelRuntime.stateSnapshot(),
        panelStateInspect: () => panelRuntime.inspect(),
        // Canonical layout and topology helpers used by S23 and unit tests.
        layoutOf: (winId) => panelRuntime.layoutOf(winId),
        activeSession: (winId) => panelRuntime.activeSessionOf(winId),
        unitOf: (id) => {
          const found = panelRuntime.unitOf(id)
          return found ? found.unit : null
        },
        unitsOfWindow: (winId) => panelRuntime.unitsOfWindow(winId),
        // Same add+follow path as the workspace "concurrent" action; the
        // panel action result (incl. `{ ok: false, reason }`) is the seam
        // section-23 asserts on.
        addAiUnit: (winId, sessionId) => addConcurrentUnit(winId, sessionId),
        removeAiUnit: (unitId) => panelActions.cancelUnit(unitId),
        popOutUnit: (unitId) => panelActions.popOutUnit(unitId),
        togglePanel: (winId, panelId) => panelActions.togglePanel(winId, panelId),
        locatePreviewFile: locatePreviewFileInWindow,
        // Test-only registration into the panel/manager content slots. Real
        // plugins use ctx.slots.inject + ctx.slots.register with the same keys.
        panelSlots: () => [
          'pinocchio.ai',
          'pinocchio.preview',
          'pinocchio.workspace-manager',
          'pinocchio.workspace-manager.ai',
        ],
        registerPanelSlot: (kind, component) => {
          const name =
            kind === 'ai' || kind === 'preview' || kind === 'workspace-manager' || kind === 'workspace-manager.ai'
              ? 'pinocchio.' + kind
              : null
          if (!name || !clientCtx || typeof component !== 'function') return null
          try {
            panelSlotSeq += 1
            return clientCtx.slots.register(
              {
                name,
                id: 'test-panel-' + panelSlotSeq,
              },
              component,
            )
          } catch (error) {
            return null
          }
        },
        h,
        sendQueue: () => {
          const out = {}
          for (const key of sendQueues.keys()) out[key] = sendQueues.snapshot(key)
          return out
        },
        // Test-only FIFO probe: enqueue a no-RPC job and complete it later by
        // id. The canonical queue mirror and ordering are the real ones.
        enqueueTestSend: (winId, sessionId, text) => {
          const mw = panelRuntime.stateWindow(winId)
          if (!mw) return null
          const entry = sendQueues.enqueue(mw.workspaceKey, {
            sessionId,
            text,
            job: () => new Promise(() => {}),
          })
          testQueueEntries.set(entry.id, mw.workspaceKey)
          return { ...entry, key: mw.workspaceKey }
        },
        finishTestSend: (entryId) => {
          const key = testQueueEntries.get(entryId)
          if (!key) return null
          testQueueEntries.delete(entryId)
          sendQueues.complete(key, entryId)
          return sendQueues.snapshot(key)
        },
        setMaxAiUnits: (value) => {
          const next = clampAiMaxConcurrentUnits(Number(value))
          const nextAi = Object.assign({}, DEFAULT_SETTINGS.ai, state.settings && state.settings.ai, {
            maxConcurrentUnits: next,
          })
          patch({ settings: Object.assign({}, state.settings, { ai: nextAi }) })
          // Partial patch: a units change must not rewrite the other sections.
          rpc('saveSettings', { settings: { ai: { maxConcurrentUnits: next } } }).catch(() => {})
          return next
        },
        setSummarySettings: (patchAi) => saveAiSettings(patchAi),
        openWindow,
        closeWindow,
        findWindow: (target) => state.windows.find((item) => samePath(item.path, target)),
        // Test-only synthetic transcript: exercises long-list virtualization
        // without creating a model session or touching session logs.
        injectAiFrame: (id, frame) => {
          const win = windowById(id)
          if (!win || !aiOfWindow(win)) return null
          const conv = aiOfWindow(win).conv || createConversation(aiOfWindow(win).sessionId || 'test:' + id)
          applyFrame(conv, frame)
          patchWindowAi(id, { conv })
          return conv
        },
        setAiProjections: (id, projections) => {
          const win = windowById(id)
          if (!win || !aiOfWindow(win)) return null
          const conv = aiOfWindow(win).conv || createConversation(aiOfWindow(win).sessionId || 'test:' + id)
          conv.projections = projections || null
          patchWindowAi(id, { conv })
          return conv
        },
        setAiBusy: (id, busy) => {
          patchWindowAi(id, { busy: Boolean(busy) })
        },
        // Test-only capability override; production reads the optional AI
        // component's capability from Host info.
        setAiCapability: (value) => {
          patch({ info: Object.assign({}, state.info || {}, { ai: Boolean(value) }) })
        },
        setPreviewCapability: (value) => {
          patch({ info: Object.assign({}, state.info || {}, { preview: Boolean(value) }) })
        },
        // Test-only workspace-manager capability override; production reads
        // the optional component's flag from Host info.
        setWorkspaceManagerCapability: (value) => {
          const enabled = Boolean(value)
          const next = { info: Object.assign({}, state.info || {}, { workspaceManager: enabled }) }
          if (!enabled) next.managerOpen = false
          patch(next)
        },
        setBalanceCapability: (value) => {
          patch({ info: Object.assign({}, state.info || {}, { balance: Boolean(value) }) })
        },
        workspaceManager: () => ({
          available: workspaceManagerAvailable(),
          open: Boolean(state.managerOpen),
          slot: 'pinocchio.workspace-manager',
        }),
        // Test-only workspace-list injection for the M9.2 icon contract.
        // Mirrors workspaceState items ({ id, path, title, sessionIds }) and
        // only patches the read model; the registry and panelState stay
        // untouched, and the icon index re-derives from this array.
        setWorkspaces: (items) => {
          const list = Array.isArray(items) ? items.slice() : []
          patch({ workspaces: list })
          return getState().workspaces.length
        },
        // M9.3 supervisor seam: inject the exact `workspaceMetrics` /
        // `workspaceCards` payloads (and optional live lines / seen cursors)
        // so the Grid/List/Card interactions are testable without a real
        // session. Passing null restores live RPC polling.
        setWorkspaceDataset: (dataset) => {
          const value = dataset && typeof dataset === 'object' ? Object.assign({}, dataset, { testMux: true }) : null
          if (value && typeof globalThis !== 'undefined') globalThis.__FM_TEST_MUX_WS__ = testMuxWebSocket()
          patch({ wmFixture: value })
          if (!value) return null
          const metrics = value.metrics && Array.isArray(value.metrics.workspaces) ? value.metrics.workspaces.length : 0
          const cards = value.cards && Array.isArray(value.cards.cards) ? value.cards.cards.length : 0
          return { workspaces: metrics, cards }
        },
        clearWorkspaceDataset: () => {
          patch({ wmFixture: null })
          return true
        },
        // Live line injection: kept for older tests. The production channel is
        // a real `session/follow` stream; the M9.3 revision tests use
        // `setWorkspaceStream` below so the actual `assistant-stream` frame
        // parser is exercised instead of a pre-rendered line.
        setWorkspaceLiveLine: (id, text) => {
          const injected = getState().wmFixture
          if (!injected || typeof injected !== 'object') return null
          const key = String(id == null ? '' : id)
          const liveLines = Object.assign({}, injected.liveLines || {})
          if (!key) return liveLines
          if (text === null || text === undefined || text === '') delete liveLines[key]
          else liveLines[key] = String(text)
          patch({ wmFixture: Object.assign({}, injected, { liveLines }) })
          return liveLines
        },
        // M9.3 stream seam: dispatch real-shaped follow frames
        // (`{type:'assistant-stream', frame:{type:'start'|'chunk'|'end', ...}}`)
        // into the mounted supervisor. The live manager routes them through
        // the same parser the `session/follow` socket feeds, so tests can
        // verify the target Session and the text deltas without a model.
        setWorkspaceStream: (workspaceId, frames, sessionId) => {
          const id = String(workspaceId == null ? '' : workspaceId)
          const target = sessionId === undefined || sessionId === null ? '' : String(sessionId)
          if (!id || !target || typeof globalThis === 'undefined') return false
          if (!globalThis.__FM_TEST_MUX_WS__) globalThis.__FM_TEST_MUX_WS__ = testMuxWebSocket()
          return pushTestMuxFrames(target, Array.isArray(frames) ? frames : [])
        },
        // M9.4 will call this when the workspace preview opens. The M9.3 green
        // dot no longer depends on it (see workspace-manager-unread.js); the
        // seam remains for the read-cursor contract.
        setWorkspaceSeen: (id, replySeq) => {
          const map = markWorkspaceSeen(desktopStorage(), String(id == null ? '' : id), Number(replySeq) || 0)
          patch({ wmSeenVersion: (Number(getState().wmSeenVersion) || 0) + 1 })
          return map
        },
        workspaceManagerCalls: () => workspaceDataRequests.slice(),
        workspaceManagerLastDrag: () => lastWorkspaceDragPayload,
        setAiSession: (id, sessionId) => {
          const win = windowById(id)
          if (!win || !aiOfWindow(win)) return null
          const conv = aiOfWindow(win).conv || createConversation(sessionId || 'test:' + id)
          conv.sessionId = sessionId || null
          patchWindowAi(id, { sessionId: sessionId || null, active: true, conv })
          return conv
        },
        setAiRows: (id, rows) => {
          const win = windowById(id)
          if (!win || !aiOfWindow(win)) return 0
          const conv = aiOfWindow(win).conv || createConversation(aiOfWindow(win).sessionId || 'test:' + id)
          conv.rows = Array.isArray(rows) ? rows.slice() : []
          conv.live = null
          patchWindowAi(id, { active: true, conv, loading: false })
          return conv.rows.length
        },
        setAiLive: (id, text, turn) => {
          const win = windowById(id)
          if (!win || !aiOfWindow(win)) return null
          const conv = aiOfWindow(win).conv || createConversation(aiOfWindow(win).sessionId || 'test:' + id)
          conv.live = text ? { text: String(text), turn: Number(turn) || 1 } : null
          patchWindowAi(id, { active: true, conv, busy: Boolean(text) })
          return conv.live
        },
        setAiPending: (id, pending) => {
          patchWindowAi(id, { pending: Array.isArray(pending) ? pending.slice() : [] })
        },
        setAiQueue: (id, queue, sessionId) => {
          patchWindowAi(id, {
            queue: Array.isArray(queue) ? queue.slice() : [],
            queueSessionId: sessionId || null,
          })
        },
        setAiDirect: (id, directState, directError) => {
          patchWindowAi(id, {
            direct: directState === 'mux',
            directState: directState || 'poll',
            directError: directError || '',
          })
        },
        nativePendingState: () => {
          const out = {}
          for (const unit of panelRuntime.allAiUnits()) {
            out[unit.id] =
              unit.ai && unit.ai.nativePending
                ? { kind: unit.ai.nativePending.kind, key: unit.ai.nativePending.key }
                : null
          }
          return out
        },
        globalNativePendingCount: () =>
          Array.isArray(state.globalNativePending) ? state.globalNativePending.length : 0,
        injectNativePending: (sessionId, pending) => {
          const ui = nativeUiSession()
          if (!ui || typeof ui.registerPendingInteraction !== 'function') return false
          const publish = ui.registerPendingInteraction(() => 0)
          publish(pending, async () => {})
          syncNativePending()
          return true
        },
        attachSession: (id, sessionId) => sessionActions.switchWindowSession(id, sessionId),
        seedAiRows: (id, count) => {
          const win = windowById(id)
          if (!win || !aiOfWindow(win)) return 0
          const total = Math.max(1, Number(count) || 12)
          const conv = aiOfWindow(win).conv || createConversation(aiOfWindow(win).sessionId || 'test:' + id)
          conv.rows = Array.from({ length: total }, (_, index) => ({
            key: 'seed-' + index,
            kind: 'notice',
            text: 'virtual row ' + (index + 1),
            seq: index + 1,
          }))
          conv.live = null
          conv.cursor = total
          patchWindowAi(id, { active: true, conv, loading: false })
          return total
        },
        // Test-only append for pinned-bottom checks; does not touch session logs.
        appendAiRows: (id, count) => {
          const win = windowById(id)
          if (!win || !aiOfWindow(win)) return 0
          const total = Math.max(1, Number(count) || 4)
          const conv = aiOfWindow(win).conv || createConversation(aiOfWindow(win).sessionId || 'test:' + id)
          const start = Array.isArray(conv.rows) ? conv.rows.length : 0
          conv.rows = conv.rows.concat(
            Array.from({ length: total }, (_, index) => ({
              key: 'seed-' + (start + index),
              kind: 'notice',
              text: 'virtual row ' + (start + index + 1),
              seq: start + index + 1,
            })),
          )
          conv.cursor = start + total
          patchWindowAi(id, { active: true, conv, loading: false })
          viewState.scrollToEnd(id)
          return total
        },
      }
    } catch (error) {
      /* A missing global only disables test hooks. */
    }
    const localeService = (() => {
      try {
        return ctx.get('locale')
      } catch (error) {
        return undefined
      }
    })()
    let bound = null
    if (localeService) {
      try {
        for (const code of Object.keys(DICT)) {
          try {
            ctx.effect(() => localeService.register('pinocchio', code, DICT[code]))
          } catch (error) {
            /* An unknown namespace falls back to the local dictionary. */
          }
        }
        bound = localeService.bind('pinocchio')
      } catch (error) {
        bound = null
      }
    }

    t = createTranslator({
      getBound: () => bound,
      getLocaleId: () => {
        try {
          const snapshot = localeService ? localeService.getLocale() : null
          return String((snapshot && (snapshot.id || snapshot.locale)) || 'en')
        } catch (error) {
          return 'en'
        }
      },
    })

    // The canvas shrinks when the sidebar opens: maximized windows must follow it
    // instead of hanging off the right edge.
    let canvasObserver = null
    try {
      const canvasNode = document.querySelector('.fm-canvas')
      if (canvasNode && typeof ResizeObserver !== 'undefined') {
        canvasObserver = new ResizeObserver(() => {
          fitMaximizedWindows()
        })
        canvasObserver.observe(canvasNode)
      }
      window.addEventListener('resize', fitMaximizedWindows)
    } catch (error) {
      /* Geometry follow is best effort. */
    }
    const onDocVisibilityForChunks = () => {
      if (typeof document !== 'undefined' && document.hidden) {
        chunkLoader.cancelIdlePrefetch()
      } else if (state.active) {
        chunkLoader.scheduleIdlePrefetch(['shiki', 'katex'])
      }
    }
    try {
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', onDocVisibilityForChunks)
      }
    } catch {
      /* Visibility hook is best effort. */
    }

    // Plugin unload / bundle reload: release every global subscription and timer.
    // Without this each reload leaves another set of document listeners and a
    // ResizeObserver behind, retaining the old module instance. polling owns its
    // own poll/session timers (`polling.dispose()`); the handles below belong to
    // this factory and are released in `finally` so one failing surface cannot
    // strand them.
    try {
      compactDiag.exposeGlobal()
      compactDiag.attachWindowListeners()
    } catch {
      /* Diagnostic hook is best effort. */
    }
    try {
      ctx.effect(() => () => {
        try {
          compactDiag.dispose()
          inputTrace.unbind()
          debug.dispose()
          polling.dispose()
          toasterClient.dispose()
          // Release cached Markdown trees with the rest of the plugin state.
          if (markdownView) markdownView.dispose()
          if (typeof viewState.dispose === 'function') viewState.dispose()
          if (canvasObserver) canvasObserver.disconnect()
          window.removeEventListener('resize', fitMaximizedWindows)
          if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
            document.removeEventListener('visibilitychange', onDocVisibilityForChunks)
          }
          unsubMathEngine()
          unsubPrismLenses()
          mathEngine.dispose()
          if (globalThis.__fmMathRuntime__ === mathEngine) delete globalThis.__fmMathRuntime__
          highlighter.dispose()
          chunkLoader.dispose()
          unmountAllChunkStyles()
          realToasterMod = null
          realToasterUi = null
          realPrismMod = null
          realPrismUi = null
          realWorkspaceManagerMod = null
          realWorkspaceManager = null
        } catch (error) {
          /* Teardown must never throw. */
        } finally {
          if (queueTimer) {
            clearInterval(queueTimer)
            queueTimer = 0
          }
        }
      })
    } catch (error) {
      /* Teardown registration is best effort. */
    }

    layoutService = (() => {
      try {
        return ctx.get('layout') || null
      } catch (error) {
        return null
      }
    })()
    uiWorkspaceService = (() => {
      try {
        return ctx.get('uiWorkspace') || null
      } catch (error) {
        return null
      }
    })()
    clientCtx = ctx
    workspaceActions.load()

    try {
      const storage = desktopStorage()
      const savedWallpaper = loadWallpaperMirror(storage)
      const savedDock = loadWorkspaceDockState(storage)
      const savedAppearance = loadAppearanceMode(storage)
      const savedReducedMotion = loadReducedMotionMode(storage)
      const effAppearance = resolveEffectiveAppearance(savedAppearance, queryOsPrefersLight())
      const effReducedMotion = resolveReducedMotion(savedReducedMotion, queryOsPrefersReducedMotion())
      patch({
        wallpaper: savedWallpaper.preset,
        wallpaperConfig: savedWallpaper,
        wsX: savedDock.x,
        wsY: savedDock.y,
        wsHeight: savedDock.height,
        wsOpen: savedDock.open,
        wsPaths: savedDock.paths,
        wsDocked: savedDock.docked,
        wmTheme: loadWorkspaceManagerTheme(storage),
        appearance: savedAppearance,
        effectiveAppearance: effAppearance,
        reducedMotionMode: savedReducedMotion,
        effectiveReducedMotion: effReducedMotion,
        persistWindows: loadPersistWindows(storage),
        desktopLayout: loadDesktopLayout(storage),
      })
      themeChunkController.syncAppearance(effAppearance).catch(() => {})
      syncWallpaperBrightness(savedWallpaper)
      if (localStorage.getItem(DEBUG_KEY) === '1') patch({ debug: true })
    } catch (error) {
      /* Storage is optional. */
    }

    const guarded = (step, run) => {
      try {
        run()
      } catch (error) {
        const message = String((error && error.message) || error)
        try {
          rpc('report', { kind: 'apply-step-error', step, message }).catch(() => {})
        } catch (ignored) {
          /* Reporting is best effort. */
        }
      }
    }

    guarded('desktop-panel', () =>
      ctx.slots.inject('main', () =>
        ctx.slots.register(
          {
            name: 'main',
            key: 'files',
            children: {
              'pinocchio.ai': { kind: 'single', scope: 'root' },
              'pinocchio.preview': { kind: 'single', scope: 'root' },
              // Pluggable workspace-manager content; the shell owns open/close,
              // widths and splitters, the slot occupant owns the center view.
              'pinocchio.workspace-manager': { kind: 'single', scope: 'root' },
              // Pluggable left-column AI supervisor panel (M9.5-S1); falls back to built-in SupervisorPanel.
              'pinocchio.workspace-manager.ai': { kind: 'single', scope: 'root' },
            },
          },
          desktop.Desktop,
        ),
      ),
    )

    guarded('desktop-icon', () =>
      ctx.slots.inject('sidebar.panellist', () =>
        ctx.slots.register(
          {
            name: 'sidebar.panellist',
            id: 'files',
            order: 20,
            label: () => t('open'),
          },
          DesktopIcon,
        ),
      ),
    )

    guarded('native-pending', () =>
      ctx.effect(() => {
        startNativePendingSync()
        return () => {
          if (nativePendingTimer) clearInterval(nativePendingTimer)
          nativePendingTimer = 0
        }
      }),
    )

    guarded('hotkey', () =>
      ctx.effect(() => {
        const onKey = (event) => {
          const keyName = String(event.key || '')
          const withMeta = event.ctrlKey || event.metaKey
          const ours =
            state.active ||
            (event.ctrlKey && event.altKey) ||
            (withMeta && ['c', 'x', 'v', 'a'].indexOf(keyName.toLowerCase()) >= 0) ||
            keyName === 'F2' ||
            keyName === 'Delete' ||
            keyName === 'Escape'
          if (ours) {
            debugLog('key', {
              key: keyName,
              ctrl: event.ctrlKey,
              shift: event.shiftKey,
              alt: event.altKey,
              meta: event.metaKey,
              target: describeTarget(event.target),
              active: state.active,
              focusId: state.focusId,
              hoverId: state.hoverId,
              selection: state.selection.length,
              clipboard: state.clipboard ? state.clipboard.paths.length : 0,
              renaming: Boolean(state.renaming),
              dialog: Boolean(state.dialog),
            })
          }
          if (event.ctrlKey && event.altKey && (event.key === 'e' || event.key === 'E')) {
            event.preventDefault()
            event.stopPropagation()
            toggleDesktop()
            return
          }
          // A readable selection (AI, preview, supervisor, dialogs) wins over a
          // focused composer: mouse selection does not always blur the input.
          if ((event.ctrlKey || event.metaKey) && !event.altKey && String(event.key || '').toLowerCase() === 'c') {
            const readableText = selectedReadableText()
            if (readableText) {
              event.preventDefault()
              event.stopPropagation()
              copyToSystemClipboard(readableText).catch(() => {})
              return
            }
          }
          // Wave 1.5: Alt+X cancels an active Notification Center 5s phase countdown
          // without stealing composer focus; passes through untouched when none is active.
          if (
            event.altKey &&
            !event.ctrlKey &&
            !event.metaKey &&
            (event.code === 'KeyX' || String(event.key || '').toLowerCase() === 'x') &&
            notificationCenter &&
            typeof notificationCenter.triggerShortcut === 'function' &&
            notificationCenter.triggerShortcut('Alt+X')
          ) {
            event.preventDefault()
            event.stopPropagation()
            return
          }
          if (isTypingTarget(event.target, event)) return

          // The manager is a desktop overlay; Esc returns to the desktop before
          // any desktop selection/window shortcut sees the key. An open dialog
          // (bulk delete confirmation), wallpaper panel or context menu wins;
          // Toaster overlays (wheel/popover/wizard/manager) sit above workspace manager.
          if (event.key === 'Escape' && state.managerOpen) {
            if (drag && typeof drag.isWheelLatched === 'function' && drag.isWheelLatched()) {
              return
            }
            if (state.dialog) {
              event.preventDefault()
              event.stopPropagation()
              patch({ dialog: null })
              return
            }
            if (state.controlCenterOpen) {
              event.preventDefault()
              event.stopPropagation()
              patch({ controlCenterOpen: false })
              return
            }
            if (state.wallpaperPanelOpen) {
              event.preventDefault()
              event.stopPropagation()
              patch({ wallpaperPanelOpen: false })
              return
            }
            if (state.menu) {
              event.preventDefault()
              event.stopPropagation()
              patch({ menu: null })
              return
            }
            if (state.toasterPopover) {
              event.preventDefault()
              event.stopPropagation()
              toasterClient.closePopover()
              return
            }
            if (state.toasterWizard && state.toasterWizard.open) {
              if (
                typeof document !== 'undefined' &&
                typeof document.querySelector === 'function' &&
                !document.querySelector('[data-fm-toaster-wizard]')
              ) {
                event.preventDefault()
                event.stopPropagation()
                toasterClient.closeWizard()
              }
              return
            }
            if (state.toasterManager && state.toasterManager.open) {
              if (
                typeof document !== 'undefined' &&
                typeof document.querySelector === 'function' &&
                !document.querySelector('[data-fm-toaster-manager]')
              ) {
                event.preventDefault()
                event.stopPropagation()
                toasterClient.closeManager()
              }
              return
            }
            if (state.upstreamSelectionBar) {
              event.preventDefault()
              event.stopPropagation()
              patch({ upstreamSelectionBar: null })
              return
            }
            if (state.upstreamDiag && state.upstreamDiag.open) {
              event.preventDefault()
              event.stopPropagation()
              upstreamClient.closeDiagnostics()
              return
            }
            if (state.heldPopover) {
              if (
                typeof document !== 'undefined' &&
                typeof document.querySelector === 'function' &&
                document.querySelector('[data-fm-held-popover="1"]')
              ) {
                return
              }
              event.preventDefault()
              event.stopPropagation()
              flushHeldEditBeforeClose()
              patch({ heldPopover: null })
              return
            }
            if (state.sidechatBubble) {
              event.preventDefault()
              event.stopPropagation()
              patch({ sidechatBubble: null })
              return
            }
            if (state.sidechatHistoryMenu) {
              event.preventDefault()
              event.stopPropagation()
              patch({ sidechatHistoryMenu: null })
              return
            }
            if (state.prismPitch && state.prismPitch.open) {
              event.preventDefault()
              event.stopPropagation()
              if (prismClient && !state.prismPitch.submitting) prismClient.closeGazettePitch()
              return
            }
            if (state.prismPreflight && state.prismPreflight.open) {
              event.preventDefault()
              event.stopPropagation()
              if (prismClient) prismClient.closePreflight()
              return
            }
            if (state.aiUsageLedger && state.aiUsageLedger.open) {
              event.preventDefault()
              event.stopPropagation()
              closeAiUsageLedger()
              return
            }
            if (state.prismSettings && state.prismSettings.open) {
              event.preventDefault()
              event.stopPropagation()
              if (prismClient) prismClient.closeSettings()
              return
            }
            if (state.notifCenterOpen) {
              // Let NotificationCenterDrawer close its inner settings or drawer.
              return
            }
            if (
              typeof document !== 'undefined' &&
              typeof document.querySelector === 'function' &&
              document.querySelector(
                '[role="dialog"][aria-modal="true"], [data-gazette-lightbox], .fm-ai-lightbox-backdrop, .fm-balance-popover',
              )
            ) {
              // Let active modal dialogs (orphan patrol, BalanceModals, BalanceWidget, lightboxes) handle Escape.
              return
            }
            event.preventDefault()
            event.stopPropagation()
            const consumed = workspaceManager.consumeEscape()
            if (!consumed) closeWorkspaceManager()
            return
          }

          // Manager mode owns its own selection: file/desktop shortcuts (Delete,
          // F2, Ctrl+A, clipboard) must not act on the detached desktop tree.
          // Delete is the one manager command routed through the shell: selected
          // workspaces use the existing delete-workspace flow, ordinary Sessions
          // use the session archive RPC, and a mixed selection does both.
          if (state.managerOpen && event.key === 'Delete' && !state.dialog && !state.menu) {
            if (
              state.controlCenterOpen ||
              state.wallpaperPanelOpen ||
              state.notifCenterOpen ||
              (state.aiUsageLedger && state.aiUsageLedger.open) ||
              (state.prismPreflight && state.prismPreflight.open) ||
              (state.prismPitch && state.prismPitch.open) ||
              (state.prismSettings && state.prismSettings.open) ||
              state.upstreamSelectionBar ||
              (state.upstreamDiag && state.upstreamDiag.open) ||
              state.sidechatBubble ||
              state.sidechatHistoryMenu ||
              state.heldPopover ||
              state.toasterPopover ||
              (state.toasterManager && state.toasterManager.open) ||
              (state.toasterWizard && state.toasterWizard.open) ||
              (typeof document !== 'undefined' &&
                typeof document.querySelector === 'function' &&
                document.querySelector(
                  '[role="dialog"][aria-modal="true"], [data-gazette-lightbox], .fm-ai-lightbox-backdrop',
                ))
            ) {
              return
            }
            event.preventDefault()
            event.stopPropagation()
            workspaceManager.deleteSelection()
            return
          }
          if (state.managerOpen) return

          if (event.key === 'Escape') {
            if (state.dialog) {
              patch({ dialog: null })
              return
            }
            if (state.controlCenterOpen) {
              patch({ controlCenterOpen: false })
              return
            }
            if (state.wallpaperPanelOpen) {
              patch({ wallpaperPanelOpen: false })
              return
            }
            if (state.menu) {
              patch({ menu: null })
              return
            }
            if (drag && typeof drag.isWheelLatched === 'function' && drag.isWheelLatched()) {
              return
            }
            if (state.toasterPopover) {
              event.preventDefault()
              event.stopPropagation()
              toasterClient.closePopover()
              return
            }
            if (state.toasterWizard && state.toasterWizard.open) {
              if (
                typeof document !== 'undefined' &&
                typeof document.querySelector === 'function' &&
                !document.querySelector('[data-fm-toaster-wizard]')
              ) {
                event.preventDefault()
                event.stopPropagation()
                toasterClient.closeWizard()
              }
              return
            }
            if (state.toasterManager && state.toasterManager.open) {
              if (
                typeof document !== 'undefined' &&
                typeof document.querySelector === 'function' &&
                !document.querySelector('[data-fm-toaster-manager]')
              ) {
                event.preventDefault()
                event.stopPropagation()
                toasterClient.closeManager()
              }
              return
            }
            if (state.upstreamSelectionBar) {
              event.preventDefault()
              patch({ upstreamSelectionBar: null })
              return
            }
            if (state.upstreamDiag && state.upstreamDiag.open) {
              event.preventDefault()
              upstreamClient.closeDiagnostics()
              return
            }
            if (state.heldPopover) {
              if (
                typeof document !== 'undefined' &&
                typeof document.querySelector === 'function' &&
                document.querySelector('[data-fm-held-popover="1"]')
              ) {
                return
              }
              event.preventDefault()
              flushHeldEditBeforeClose()
              patch({ heldPopover: null })
              return
            }
            if (state.sidechatBubble) {
              event.preventDefault()
              patch({ sidechatBubble: null })
              return
            }
            if (state.sidechatHistoryMenu) {
              event.preventDefault()
              patch({ sidechatHistoryMenu: null })
              return
            }
            if (state.prismPitch && state.prismPitch.open) {
              event.preventDefault()
              if (prismClient && !state.prismPitch.submitting) prismClient.closeGazettePitch()
              return
            }
            if (state.prismPreflight && state.prismPreflight.open) {
              event.preventDefault()
              if (prismClient) prismClient.closePreflight()
              return
            }
            if (state.aiUsageLedger && state.aiUsageLedger.open) {
              event.preventDefault()
              closeAiUsageLedger()
              return
            }
            if (state.prismSettings && state.prismSettings.open) {
              event.preventDefault()
              if (prismClient) prismClient.closeSettings()
              return
            }
            if (
              typeof document !== 'undefined' &&
              typeof document.querySelector === 'function' &&
              document.querySelector('[data-gazette-lightbox], [role="dialog"][aria-modal="true"]')
            ) {
              return
            }
            if (state.renaming) {
              mutations.cancelRename()
              return
            }
            if (selection.getSelection(state.focusId).length > 0) {
              selection.clearSelection(state.focusId)
              return
            }
            return
          }

          if (!state.active) return

          const activeEl = typeof document !== 'undefined' ? document.activeElement : null
          const targetInToaster = Boolean(
            (event.target &&
              typeof event.target.closest === 'function' &&
              event.target.closest('.fm-toaster-popover, .fm-toaster-float-win')) ||
            (activeEl &&
              typeof activeEl.closest === 'function' &&
              activeEl.closest('.fm-toaster-popover, .fm-toaster-float-win')),
          )
          if (
            targetInToaster ||
            state.heldPopover ||
            state.toasterPopover ||
            (state.toasterWizard && state.toasterWizard.open) ||
            (state.toasterManager && state.toasterManager.open)
          ) {
            return
          }

          const modalOpen = Boolean(
            (state.prismPreflight && state.prismPreflight.open) ||
            (state.prismPitch && state.prismPitch.open) ||
            (state.prismSettings && state.prismSettings.open) ||
            (state.aiUsageLedger && state.aiUsageLedger.open),
          )
          if (modalOpen) {
            const modalMeta = event.ctrlKey || event.metaKey
            const modalLower = String(event.key || '').toLowerCase()
            if (state.prismPreflight && state.prismPreflight.open) {
              if (
                (modalMeta && (modalLower === 'c' || modalLower === 'x' || modalLower === 'v')) ||
                event.key === 'Delete' ||
                event.key === 'F2'
              ) {
                event.preventDefault()
              }
            }
            return
          }

          const meta = event.ctrlKey || event.metaKey
          const key = String(event.key || '')

          if (meta && event.shiftKey && !event.altKey) {
            const lowerShift = key.toLowerCase()
            if (lowerShift === 'z') {
              event.preventDefault()
              redoLast().catch(() => {})
              return
            }
            if (lowerShift === 'g') {
              const focusedWin = state.focusId && state.focusId !== 'desktop' ? rawWindow(state.focusId) : null
              if (focusedWin && focusedWin.kind !== 'trash' && !focusedWin.prismOpen) {
                event.preventDefault()
                patchWindow(focusedWin.id, { editingPath: true })
              }
              return
            }
            if (event.code === 'Period' || key === '.' || key === '>') {
              event.preventDefault()
              patch({ showHidden: !state.showHidden })
              return
            }
          }

          if (meta && !event.altKey && key === 'Tab') {
            const focusedWin = state.focusId && state.focusId !== 'desktop' ? rawWindow(state.focusId) : null
            if (
              focusedWin &&
              focusedWin.kind !== 'trash' &&
              Array.isArray(focusedWin.tabs) &&
              focusedWin.tabs.length >= 2
            ) {
              event.preventDefault()
              event.stopPropagation()
              tabActions.cycleTab(focusedWin.id, event.shiftKey ? -1 : 1)
              return
            }
          }

          if (meta && !event.shiftKey && !event.altKey) {
            const lower = key.toLowerCase()
            if (lower === 't') {
              const focusedWin = state.focusId && state.focusId !== 'desktop' ? rawWindow(state.focusId) : null
              if (focusedWin && focusedWin.kind !== 'trash' && !focusedWin.prismOpen) {
                event.preventDefault()
                event.stopPropagation()
                tabActions.openTab(focusedWin.id, focusedWin.path)
                return
              }
            }
            if (lower === 'd') {
              const sid = state.focusId || 'desktop'
              const focusedWin = sid !== 'desktop' ? rawWindow(sid) : null
              if (sid === 'desktop' || (focusedWin && focusedWin.kind !== 'trash' && !focusedWin.prismOpen)) {
                const sel = selection.getSelection(sid)
                if (Array.isArray(sel) && sel.length > 0) {
                  event.preventDefault()
                  event.stopPropagation()
                  duplicatePaths(sel, sid)
                  return
                }
              }
            }
            if (key === '=' || key === '+' || key === '-' || key === '_' || key === '0') {
              const sid = state.focusId || 'desktop'
              const focusedWin = sid !== 'desktop' ? rawWindow(sid) : null
              const isGridWin = Boolean(
                focusedWin &&
                focusedWin.kind !== 'trash' &&
                !focusedWin.prismOpen &&
                (focusedWin.viewMode || 'grid') === 'grid',
              )
              if (sid === 'desktop' || isGridWin) {
                event.preventDefault()
                event.stopPropagation()
                const scope = sid === 'desktop' ? 'desktop' : 'window'
                const lvl =
                  key === '0'
                    ? gridZoomActions.setZoomIdx(scope, 1)
                    : gridZoomActions.stepZoom(scope, key === '-' || key === '_' ? -1 : 1)
                if (lvl) setTip(`图标大小：${lvl.label} (${lvl.ico}px)`)
                return
              }
            }
            if (lower === 'f') {
              const focusedWin = state.focusId && state.focusId !== 'desktop' ? rawWindow(state.focusId) : null
              if (
                focusedWin &&
                focusedWin.kind !== 'trash' &&
                !focusedWin.prismOpen &&
                typeof document !== 'undefined'
              ) {
                const input = document.querySelector('[data-win-id="' + focusedWin.id + '"] [data-fm-search-input="1"]')
                if (input && typeof input.focus === 'function') {
                  event.preventDefault()
                  input.focus()
                  if (typeof input.select === 'function') input.select()
                  return
                }
              }
            }
            if (lower === 'c') {
              const readableText = selectedReadableText()
              if (readableText) {
                event.preventDefault()
                event.stopPropagation()
                copyToSystemClipboard(readableText).catch(() => {})
                return
              }
              event.preventDefault()
              clipboard.copySelection('copy')
              return
            }
            if (lower === 'x') {
              event.preventDefault()
              clipboard.copySelection('cut')
              return
            }
            if (lower === 'v') {
              event.preventDefault()
              clipboard.pasteFocused()
              return
            }
            if (lower === 'z') {
              event.preventDefault()
              undoLast().catch(() => {})
              return
            }
            if (lower === 'y') {
              event.preventDefault()
              redoLast().catch(() => {})
              return
            }
            if (lower === 'a') {
              event.preventDefault()
              const focusedWin = state.focusId ? rawWindow(state.focusId) : null
              if (focusedWin && focusedWin.kind === 'trash') {
                trashBody.selectAll()
                return
              }
              selection.selectAllFocused()
              return
            }
            const closeTargetId = resolveCloseWindowShortcut(event, state)
            if (closeTargetId) {
              event.preventDefault()
              event.stopPropagation()
              const targetWin = rawWindow(closeTargetId)
              if (
                targetWin &&
                targetWin.kind !== 'trash' &&
                Array.isArray(targetWin.tabs) &&
                targetWin.tabs.length >= 2
              ) {
                tabActions.closeTab(closeTargetId, targetWin.activeTabId)
              } else {
                closeWindow(closeTargetId)
              }
              return
            }
          }

          if (key === 'F5' && !meta && !event.altKey && !event.shiftKey) {
            event.preventDefault()
            const focusedWin = state.focusId && state.focusId !== 'desktop' ? rawWindow(state.focusId) : null
            if (focusedWin && focusedWin.kind === 'trash') {
              loadTrash(focusedWin.id)
            } else if (focusedWin && focusedWin.path) {
              loadWindow(focusedWin.id, focusedWin.path)
              pulseWatchPing(focusedWin.id)
            } else {
              refreshDesktop()
            }
            return
          }
          if (key === 'F2') {
            event.preventDefault()
            const sid = state.focusId || 'desktop'
            const sel = selection.getSelection(sid)
            if (Array.isArray(sel) && sel.length >= 2) {
              openBatchRename(sid, sel)
              return
            }
            mutations.renameFocused()
            return
          }
          if (key === 'Enter' && event.altKey && !meta && !event.shiftKey) {
            const sid = state.focusId || 'desktop'
            const sel = selection.getSelection(sid)
            if (Array.isArray(sel) && sel.length > 0) {
              event.preventDefault()
              event.stopPropagation()
              openPropertiesPro(sel, null, sid)
              return
            }
          }
          if (key === 'Delete') {
            event.preventDefault()
            const focusedWin = state.focusId ? rawWindow(state.focusId) : null
            if (focusedWin && focusedWin.kind === 'trash') {
              trashBody.deleteSelected()
              return
            }
            mutations.trashSelection()
            return
          }

          if (state.menu || state.dialog || state.renaming) return

          const onButton = Boolean(event.target && event.target.tagName === 'BUTTON')
          const focusSid = state.focusId || 'desktop'
          const focusedFolderWin = focusSid !== 'desktop' ? rawWindow(focusSid) : null
          const isNormalFolderWin = Boolean(
            focusedFolderWin && focusedFolderWin.kind !== 'trash' && !focusedFolderWin.prismOpen,
          )

          if (key === ' ' && !meta && !event.altKey && !onButton) {
            if (focusSid === 'desktop' || isNormalFolderWin) {
              event.preventDefault()
              event.stopPropagation()
              handleSpacePreview()
              return
            }
          }

          if (event.altKey && !meta && !event.shiftKey && isNormalFolderWin) {
            if (key === 'ArrowLeft') {
              event.preventDefault()
              stepHistory(focusedFolderWin.id, -1)
              return
            }
            if (key === 'ArrowRight') {
              event.preventDefault()
              stepHistory(focusedFolderWin.id, 1)
              return
            }
            if (key === 'ArrowUp' && canNavigateUp(focusedFolderWin.path, focusedFolderWin.parent)) {
              event.preventDefault()
              navigateWindow(focusedFolderWin.id, focusedFolderWin.parent || dirName(focusedFolderWin.path))
              return
            }
          }

          if (key === 'Backspace' && !meta && !event.altKey && !event.shiftKey && !onButton && isNormalFolderWin) {
            if (canNavigateUp(focusedFolderWin.path, focusedFolderWin.parent)) {
              event.preventDefault()
              navigateWindow(focusedFolderWin.id, focusedFolderWin.parent || dirName(focusedFolderWin.path))
              return
            }
          }

          if (key === 'Enter' && !meta && !event.altKey && !event.shiftKey && !onButton) {
            if (focusSid === 'desktop' || isNormalFolderWin) {
              const sel = selection.getSelection(focusSid)
              if (sel.length === 1) {
                const entries = visibleEntriesForSurface(focusSid)
                const entry = entries.find((item) => item && samePath(item.path, sel[0]))
                if (entry) {
                  event.preventDefault()
                  menus.openEntry(entry, focusSid === 'desktop' ? { kind: 'desktop' } : focusedFolderWin)
                  return
                }
              }
            }
          }

          if (
            !meta &&
            !event.altKey &&
            (key === 'ArrowUp' || key === 'ArrowDown' || key === 'ArrowLeft' || key === 'ArrowRight') &&
            (focusSid === 'desktop' || isNormalFolderWin)
          ) {
            const winSearchActive = isNormalFolderWin
              ? Boolean(
                  String(focusedFolderWin.searchQuery || '').trim() ||
                  (focusedFolderWin.searchType && focusedFolderWin.searchType !== 'all') ||
                  focusedFolderWin.searchRecursive,
                )
              : false
            const showHiddenKey = state.showHidden === true
            // Column View arrow navigation (`↑↓←→` across Miller columns).
            if (isNormalFolderWin && focusedFolderWin.viewMode === 'column' && !winSearchActive) {
              const sortFn = (list) =>
                fileList.sortEntries(
                  filterWindowEntries(list, { showHidden: showHiddenKey, query: '', typeFilter: 'all' }),
                  focusedFolderWin.sortKey || 'name',
                  focusedFolderWin.sortDir === 'desc' ? 'desc' : 'asc',
                  focusedFolderWin.dirsFirst !== false,
                )
              const colsChain = buildColumnChain(
                focusedFolderWin.path,
                focusedFolderWin.columnTrail || [],
                Object.assign({}, state.dirEntriesCache || {}, {
                  [focusedFolderWin.path]: visibleEntriesForSurface(focusSid),
                }),
                sortFn,
              )
              if (colsChain.length > 0) {
                event.preventDefault()
                const curSel = selection.getSelection(focusSid)
                const curPath = curSel[curSel.length - 1] || ''
                let activeCol = colsChain.length - 1
                for (let i = colsChain.length - 1; i >= 0; i -= 1) {
                  if (colsChain[i].selectedPath && samePath(colsChain[i].selectedPath, curPath)) {
                    activeCol = i
                    break
                  }
                }
                const stepped = stepColumnSelection(colsChain, activeCol, key)
                if (stepped) {
                  patchWindow(focusedFolderWin.id, { columnTrail: stepped.trail })
                  if (stepped.entry) {
                    selection.selectOnly(stepped.entry.path, focusSid)
                    if (focusedFolderWin.previewOn) {
                      loadPreview(focusedFolderWin.id, stepped.entry, { allowDirSummary: true }).catch(() => {})
                    }
                    if (stepped.entry.dir) loadSubdirEntries(stepped.entry.path).catch(() => {})
                  }
                }
                return
              }
            }
            // List View inline tree disclosure (`→` expand/enter child, `←` collapse/jump parent).
            if (
              isNormalFolderWin &&
              focusedFolderWin.viewMode === 'list' &&
              !winSearchActive &&
              (key === 'ArrowRight' || key === 'ArrowLeft')
            ) {
              const sortFn = (list) =>
                fileList.sortEntries(
                  filterWindowEntries(list, { showHidden: showHiddenKey, query: '', typeFilter: 'all' }),
                  focusedFolderWin.sortKey || 'name',
                  focusedFolderWin.sortDir === 'desc' ? 'desc' : 'asc',
                  focusedFolderWin.dirsFirst !== false,
                )
              const rootEntries = sortFn(Array.isArray(focusedFolderWin.entries) ? focusedFolderWin.entries : [])
              const treeRows = flattenListTree(
                rootEntries,
                focusedFolderWin.expandedDirs || [],
                state.dirEntriesCache || {},
                sortFn,
              )
              const curSel = selection.getSelection(focusSid)
              const curPath = curSel[curSel.length - 1] || ''
              const treeAction = stepListTreeKey(treeRows, curPath, key)
              if (treeAction) {
                event.preventDefault()
                if (treeAction.action === 'expand')
                  listTreeActions.toggleExpand(focusedFolderWin.id, treeAction.path, true)
                else if (treeAction.action === 'collapse')
                  listTreeActions.toggleExpand(focusedFolderWin.id, treeAction.path, false)
                else if (treeAction.action === 'focus') {
                  selection.selectOnly(treeAction.path, focusSid)
                  selection.refreshPreviewForSelection(focusedFolderWin.id)
                }
                return
              }
            }
            const entries = visibleEntriesForSurface(focusSid)
            if (entries.length === 0) return
            event.preventDefault()
            let cols = 1
            if (focusSid === 'desktop') {
              const layoutCfg = state.desktopLayout || DEFAULT_DESKTOP_LAYOUT
              const gridEl = typeof document !== 'undefined' ? document.querySelector('.fm-grid') : null
              const deskZoom = gridZoomMetrics(state.desktopZoomIdx)
              const cap = desktopGridCapacity(
                gridEl ? gridEl.clientWidth : 960,
                gridEl ? gridEl.clientHeight : 600,
                deskZoom,
              )
              cols = layoutCfg.flow === 'horizontal' ? Math.max(1, cap.cols) : 1
            } else if (focusedFolderWin.viewMode !== 'list') {
              const body = bodyNodes.get(focusedFolderWin.id)
              const winZoom = gridZoomMetrics(state.windowZoomIdx)
              cols = computeGridColumns(body ? body.clientWidth : 360, winZoom.cellW, 4)
            }
            const next = resolveArrowNavigation({
              key,
              entries,
              selection: selection.getSelection(focusSid),
              anchor: selection.getAnchor(focusSid),
              cols,
              shiftKey: event.shiftKey,
            })
            if (next && next.selection.length > 0) {
              selection.setSelection(next.selection, next.anchor, focusSid)
              if (isNormalFolderWin) selection.refreshPreviewForSelection(focusedFolderWin.id)
              scrollSurfaceIndexIntoView(focusSid, entries, next.index, cols)
            }
            return
          }

          if (
            !meta &&
            !event.altKey &&
            !event.ctrlKey &&
            key.length === 1 &&
            key !== ' ' &&
            !(event.target && typeof event.target.closest === 'function' && event.target.closest('.fm-ai')) &&
            (focusSid === 'desktop' || isNormalFolderWin)
          ) {
            const entries = visibleEntriesForSurface(focusSid)
            if (entries.length === 0) return
            typeaheadBuf = (typeaheadBuf + key).slice(0, 32)
            if (typeaheadTimer) clearTimeout(typeaheadTimer)
            typeaheadTimer = setTimeout(() => {
              typeaheadTimer = 0
              typeaheadBuf = ''
              if (state.typeahead) patch({ typeahead: '' })
            }, 950)
            patch({ typeahead: typeaheadBuf })
            const match = findTypeaheadMatch(entries, typeaheadBuf)
            if (match) {
              const idx = entries.findIndex((item) => item && samePath(item.path, match.path))
              selection.selectOnly(match.path, focusSid)
              const body = isNormalFolderWin ? bodyNodes.get(focusedFolderWin.id) : null
              const winZoom = gridZoomMetrics(state.windowZoomIdx)
              const cols =
                isNormalFolderWin && focusedFolderWin.viewMode !== 'list'
                  ? computeGridColumns(body ? body.clientWidth : 360, winZoom.cellW, 4)
                  : 1
              scrollSurfaceIndexIntoView(focusSid, entries, idx, cols)
            }
          }
        }
        let typeaheadBuf = ''
        let typeaheadTimer = 0
        let dirWatchRevisions = {}
        let dirWatchBusy = false
        let dirWatchTimer = 0

        function collectWatchedDirectories() {
          const seen = new Set()
          const out = []
          const add = (dirPath) => {
            const trimmed = String(dirPath || '').trim()
            if (!trimmed) return
            const key = trimmed.toLowerCase()
            if (seen.has(key)) return
            seen.add(key)
            out.push(trimmed)
          }
          if (state.desktop && state.desktop.path) add(state.desktop.path)
          for (const win of state.windows) {
            if (win && win.kind !== 'trash' && win.path) add(win.path)
            if (win && win.kind !== 'trash' && Array.isArray(win.expandedDirs)) {
              for (const expDir of win.expandedDirs) add(expDir)
            }
            if (win && win.kind !== 'trash' && Array.isArray(win.columnTrail)) {
              for (const colPath of win.columnTrail) add(colPath)
            }
          }
          return out
        }

        function pollDirWatch() {
          if (dirWatchBusy || !state.active || state.managerOpen) return
          if (typeof document !== 'undefined' && document.hidden) return
          const paths = collectWatchedDirectories()
          if (paths.length === 0) return
          dirWatchBusy = true
          rpc('dirWatchPoll', { paths, revisions: dirWatchRevisions })
            .then((res) => {
              if (!res || typeof res !== 'object') return
              if (res.revisions && typeof res.revisions === 'object') {
                dirWatchRevisions = Object.assign({}, res.revisions)
              }
              const changed = Array.isArray(res.changed) ? res.changed : []
              for (const changedDir of changed) {
                if (state.renaming && samePath(dirName(state.renaming.path), changedDir)) continue
                if (state.desktop && samePath(state.desktop.path, changedDir)) {
                  refreshDesktop()
                }
                for (const win of state.windows) {
                  if (win && win.kind !== 'trash' && samePath(win.path, changedDir)) {
                    loadWindow(win.id, win.path)
                    pulseWatchPing(win.id)
                  }
                  if (win && win.kind !== 'trash') {
                    const exp = Array.isArray(win.expandedDirs) ? win.expandedDirs : []
                    const trail = Array.isArray(win.columnTrail) ? win.columnTrail : []
                    if (exp.some((p) => samePath(p, changedDir)) || trail.some((p) => samePath(p, changedDir))) {
                      loadSubdirEntries(changedDir, { force: true }).catch(() => {})
                    }
                  }
                }
              }
            })
            .catch(() => {})
            .finally(() => {
              dirWatchBusy = false
            })
        }

        dirWatchTimer = setInterval(pollDirWatch, 1800)
        const onPointer = (event) => {
          if (!state.active) return
          debugLog(event.type, {
            button: event.button,
            target: describeTarget(event.target),
            x: event.clientX,
            y: event.clientY,
          })
        }
        const onPageUnload = () => {
          flushHeldEditBeforeClose()
          persistWindowLayoutNow()
        }
        const mqlLight =
          typeof window !== 'undefined' && typeof window.matchMedia === 'function'
            ? window.matchMedia('(prefers-color-scheme: light)')
            : null
        const mqlMotion =
          typeof window !== 'undefined' && typeof window.matchMedia === 'function'
            ? window.matchMedia('(prefers-reduced-motion: reduce)')
            : null
        const onMediaChange = () => syncAppearanceAndMotion()
        if (mqlLight && typeof mqlLight.addEventListener === 'function')
          mqlLight.addEventListener('change', onMediaChange)
        if (mqlMotion && typeof mqlMotion.addEventListener === 'function')
          mqlMotion.addEventListener('change', onMediaChange)
        const onUpstreamPointerDown = (event) => {
          if (!state.upstreamSelectionBar) return
          const tgt = event && event.target
          if (tgt && typeof tgt.closest === 'function' && tgt.closest('.fm-upstream-sel-bar')) return
          patch({ upstreamSelectionBar: null })
        }
        const onUpstreamMouseUp = (event) => {
          try {
            const tgt = event && event.target
            if (tgt && typeof tgt.closest === 'function' && tgt.closest('.fm-upstream-sel-bar')) return
            if (!state.active || state.managerOpen || !(state.info && state.info.upstream)) return
            if (typeof window === 'undefined' || typeof window.getSelection !== 'function') return
            const sel = window.getSelection()
            if (!sel || sel.isCollapsed) {
              if (state.upstreamSelectionBar) patch({ upstreamSelectionBar: null })
              return
            }
            const anchor = captureSelectionAnchor({ selection: sel, state })
            if (!anchor) {
              if (state.upstreamSelectionBar) patch({ upstreamSelectionBar: null })
              return
            }
            let rect = null
            try {
              if (sel.rangeCount > 0) rect = sel.getRangeAt(0).getBoundingClientRect()
            } catch {
              rect = null
            }
            if (!rect || (rect.width === 0 && rect.height === 0)) return
            const pos = clampSelectionBarPosition(
              rect,
              { width: window.innerWidth || 1280, height: window.innerHeight || 720 },
              { width: 186, height: 34 },
            )
            patch({
              upstreamSelectionBar: {
                left: pos.left,
                top: pos.top,
                anchor,
                promptOpen: false,
                nonce: Date.now(),
              },
            })
          } catch (err) {
            compactDiag.recordError('upstream-mouseup', err)
          }
        }
        const onHeldWindowFocus = () => {
          const now = Date.now()
          if (now - heldFocusLastAt < 5000) return
          heldFocusLastAt = now
          loadHeldMessages().catch(() => {})
        }
        if (typeof BroadcastChannel === 'function') {
          try {
            heldChannel = new BroadcastChannel(HELD_BROADCAST_CHANNEL)
            heldChannel.onmessage = (event) => {
              const data = event && event.data
              if (data && data.type === 'held-sync' && Number(data.revision) > Number(state.heldRevision || 0)) {
                loadHeldMessages().catch(() => {})
              }
            }
          } catch {
            heldChannel = null
          }
        }
        window.addEventListener('focus', onHeldWindowFocus)
        window.addEventListener('keydown', onKey, true)
        window.addEventListener('pointerdown', onPointer, true)
        window.addEventListener('pointerdown', onUpstreamPointerDown, true)
        window.addEventListener('mouseup', onUpstreamMouseUp, false)
        window.addEventListener('contextmenu', onPointer, true)
        window.addEventListener('pagehide', onPageUnload)
        window.addEventListener('beforeunload', onPageUnload)
        return () => {
          if (mqlLight && typeof mqlLight.removeEventListener === 'function') {
            mqlLight.removeEventListener('change', onMediaChange)
          }
          if (mqlMotion && typeof mqlMotion.removeEventListener === 'function') {
            mqlMotion.removeEventListener('change', onMediaChange)
          }
          if (persistLayoutTimer) {
            clearTimeout(persistLayoutTimer)
            persistLayoutTimer = 0
          }
          if (dirWatchTimer) {
            clearInterval(dirWatchTimer)
            dirWatchTimer = 0
          }
          if (typeaheadTimer) {
            clearTimeout(typeaheadTimer)
            typeaheadTimer = 0
          }
          if (desktopZoomHudTimer) {
            clearTimeout(desktopZoomHudTimer)
            desktopZoomHudTimer = 0
          }
          for (const timer of searchTimers.values()) clearTimeout(timer)
          searchTimers.clear()
          for (const timer of watchPingTimers.values()) clearTimeout(timer)
          watchPingTimers.clear()
          notificationCenter.dispose()
          if (aiReplyNotifier) aiReplyNotifier.dispose()
          if (turnSummaryClient) turnSummaryClient.dispose()
          if (phaseClient) phaseClient.dispose()
          spineCalloutStore.dispose()
          aiTurnJumpers.clear()
          disposeAllSidechatStreams()
          fileOpRunner.dispose()
          if (workspaceRelocateClient) workspaceRelocateClient.dispose()
          sessionTransferClient.dispose()
          sessionDrag.dispose()
          toasterLiveStream.dispose()
          if (prismClient) prismClient.dispose()
          if (upstreamClient) upstreamClient.dispose()
          if (heldUndoTimer) {
            clearTimeout(heldUndoTimer)
            heldUndoTimer = 0
          }
          if (heldBumpTimer) {
            clearTimeout(heldBumpTimer)
            heldBumpTimer = 0
          }
          if (heldChannel && typeof heldChannel.close === 'function') {
            try {
              heldChannel.close()
            } catch {
              /* already closed */
            }
            heldChannel = null
          }
          window.removeEventListener('focus', onHeldWindowFocus)
          window.removeEventListener('keydown', onKey, true)
          window.removeEventListener('pointerdown', onPointer, true)
          window.removeEventListener('pointerdown', onUpstreamPointerDown, true)
          window.removeEventListener('mouseup', onUpstreamMouseUp, false)
          window.removeEventListener('contextmenu', onPointer, true)
          window.removeEventListener('pagehide', onPageUnload)
          window.removeEventListener('beforeunload', onPageUnload)
        }
      }),
    )

    try {
      // Only run the legacy session probe when explicitly opted in via
      // localStorage (`dsh-file-manager.probe = '1'`) so normal DSH startups
      // never pay for an idle `sessionList` + `sessionFollow` + drain sweep.
      if (typeof localStorage !== 'undefined' && localStorage.getItem('dsh-file-manager.probe') === '1') {
        setTimeout(() => {
          diagnostics.probe().catch(() => {})
        }, 1800)
      }
    } catch (error) {
      /* Probing is optional. */
    }
    if (isDebugBootLogEnabled()) {
      try {
        diagnostics.report(ctx)
      } catch (error) {
        trace('diagnostics-failed', { message: String((error && error.message) || error) })
      }
      try {
        rpc('report', { kind: 'apply-ok' }).catch(() => {})
      } catch (error) {
        /* Reporting is best effort. */
      }
    }
  }

  return {
    // Hard dependency on slots only. `remote` is read lazily through
    // sessionApi() and degrades to "unavailable"; declaring it here in any
    // form has already taken the whole web boot down once.
    inject: ['slots'],
    apply,
    // Pure reducer entry points for the Node test harness.
    __test: {
      createConversation,
      applyFrame,
      buildConversation,
      textOfBlocks,
      renderMarkdown: markdownProvider.renderMarkdown,
    },
  }
}
