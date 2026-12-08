/**
 * Client-side RPC coordinator for M9.8 Prism:
 * - Syncs Prism folder state, visible Prism watchers, preflight trees & settings
 * - Dispatches `prismState` / `prismPreflight` / `prismGenerate` / `prismConfig` / `prismGitDiff`
 * - Coordinates Preview Panel `DiffBlock` loading on `[ +N -M ]` pill clicks
 *
 * Zero module-level mutable state.
 */
import {
  PRISM_BUCKET_ORDER,
  findNearestPrismAncestorPath,
  formatLensTitle,
  isDriveRootClientPath,
  normalizePrismClientKey,
  resolveEffectivePrismBool,
} from './state.js'

export function createPrismClient(deps = {}) {
  const getState = deps.getState
  const patch = deps.patch
  const patchWindow = deps.patchWindow
  const windowById = deps.windowById
  const rpc = deps.rpc
  const setTip = typeof deps.setTip === 'function' ? deps.setTip : () => {}
  const onGazetteNotify = typeof deps.onGazetteNotify === 'function' ? deps.onGazetteNotify : null
  const describeError = typeof deps.describeError === 'function' ? deps.describeError : (e) => String((e && e.message) || e)
  const panelActions = deps.panelActions || null
  const panelRuntime = deps.panelRuntime || null
  const navigateWindow = typeof deps.navigateWindow === 'function' ? deps.navigateWindow : null
  const openWindow = typeof deps.openWindow === 'function' ? deps.openWindow : null
  const bringToFront = typeof deps.bringToFront === 'function' ? deps.bringToFront : null
  const samePath =
    typeof deps.samePath === 'function'
      ? deps.samePath
      : (a, b) => normalizePrismClientKey(a) !== '' && normalizePrismClientKey(a) === normalizePrismClientKey(b)
  const baseName =
    typeof deps.baseName === 'function'
      ? deps.baseName
      : (p) => {
          const parts = String(p || '')
            .split(/[\\/]+/)
            .filter(Boolean)
          return parts[parts.length - 1] || String(p || '')
        }
  const progressDoneHoldMs = Number.isFinite(Number(deps.progressDoneHoldMs))
    ? Math.max(0, Number(deps.progressDoneHoldMs))
    : 5000
  const gazettePollMs =
    Number.isFinite(Number(deps.gazettePollMs)) && Number(deps.gazettePollMs) >= 10
      ? Math.floor(Number(deps.gazettePollMs))
      : 750
  const maxGazettePollErrors =
    Number.isFinite(Number(deps.maxGazettePollErrors)) && Number(deps.maxGazettePollErrors) >= 1
      ? Math.floor(Number(deps.maxGazettePollErrors))
      : 8

  const activeProgressTimers = new Set()
  const activeTimeoutTimers = new Set()
  const activeGazetteRuns = new Map() // runId -> { runId, runToken, targetPath, mode, stop }
  const gazetteFigureCache = new Map()
  const GAZETTE_FIGURE_CACHE_MAX = 32
  const inFlightDiffFiles = new Set()
  let doneHoldTimer = null
  let progressRunSeq = 0
  let diffRequestSeq = 0
  let disposed = false

  function nextRunToken() {
    progressRunSeq += 1
    return `pr-${progressRunSeq}`
  }

  function findLiveWindowsForPath(targetPath, fallbackWinId = '') {
    const wins = Array.isArray(getState().windows) ? getState().windows : []
    const matched = wins.filter((w) => w && w.kind !== 'trash' && w.path && samePath(w.path, targetPath))
    if (matched.length > 0) return matched
    if (fallbackWinId && windowById) {
      const w = windowById(fallbackWinId)
      if (w && w.kind !== 'trash' && (!w.path || samePath(w.path, targetPath))) return [w]
    }
    return []
  }

  function findLiveWindowForPath(targetPath, preferredWinId = '') {
    const wins = findLiveWindowsForPath(targetPath, preferredWinId)
    if (preferredWinId) {
      const exact = wins.find((w) => w.id === preferredWinId)
      if (exact) return exact
    }
    return wins[0] || null
  }

  const EMPTY_PITCH_STATE = Object.freeze({
    open: false,
    loading: false,
    submitting: false,
    noFreshMaterial: false,
    winId: '',
    path: '',
    data: null,
    error: '',
  })

  function isEnabled() {
    const info = getState().info
    return Boolean(info && info.prism === true)
  }

  function currentPrismSlice() {
    return (
      getState().prism || {
        configuredPathKeys: [],
        appliedLensesByPathKey: {},
        autoEnterPathKeys: [],
        autoEnterDisabledPathKeys: [],
        byWindow: {},
        presets: [],
        globalSettings: { modelSpec: '', refreshOnOpen: false, autoEnterPrism: false },
        history: [],
        usageLogs: [],
        diagnostics: null,
      }
    )
  }

  function patchPrismSlice(next) {
    patch({ prism: Object.assign({}, currentPrismSlice(), next) })
  }

  function visiblePrismPaths() {
    const wins = Array.isArray(getState().windows) ? getState().windows : []
    const out = []
    for (const w of wins) {
      if (w && w.kind !== 'trash' && w.prismOpen === true && w.path) {
        out.push(w.path)
      }
    }
    return out
  }

  function setWindowPrismData(winId, data) {
    const cur = currentPrismSlice()
    const nextByWin = Object.assign({}, cur.byWindow, {
      [winId]: Object.assign({}, (cur.byWindow && cur.byWindow[winId]) || {}, data),
    })
    patchPrismSlice({
      byWindow: nextByWin,
      ...(Array.isArray(data.presets) ? { presets: data.presets } : {}),
      ...(Array.isArray(data.configuredPathKeys) ? { configuredPathKeys: data.configuredPathKeys } : {}),
      ...(data.appliedLensesByPathKey && typeof data.appliedLensesByPathKey === 'object'
        ? { appliedLensesByPathKey: data.appliedLensesByPathKey }
        : {}),
      ...(Array.isArray(data.autoEnterPathKeys) ? { autoEnterPathKeys: data.autoEnterPathKeys } : {}),
      ...(Array.isArray(data.autoEnterDisabledPathKeys)
        ? { autoEnterDisabledPathKeys: data.autoEnterDisabledPathKeys }
        : {}),
      ...(data.globalSettings && typeof data.globalSettings === 'object' ? { globalSettings: data.globalSettings } : {}),
      ...(Array.isArray(data.history) ? { history: data.history } : {}),
    })
  }

  function syncGlobalCatalogsFromResponse(data) {
    if (!data || typeof data !== 'object') return
    const next = {}
    if (Array.isArray(data.presets)) next.presets = data.presets
    if (Array.isArray(data.configuredPathKeys)) next.configuredPathKeys = data.configuredPathKeys
    if (data.appliedLensesByPathKey && typeof data.appliedLensesByPathKey === 'object') {
      next.appliedLensesByPathKey = data.appliedLensesByPathKey
    }
    if (Array.isArray(data.autoEnterPathKeys)) next.autoEnterPathKeys = data.autoEnterPathKeys
    if (Array.isArray(data.autoEnterDisabledPathKeys)) {
      next.autoEnterDisabledPathKeys = data.autoEnterDisabledPathKeys
    }
    if (data.globalSettings && typeof data.globalSettings === 'object') next.globalSettings = data.globalSettings
    if (Array.isArray(data.history)) next.history = data.history
    if (Object.keys(next).length > 0) patchPrismSlice(next)
  }

  function setWindowPrismDataIfMatching(winId, targetPath, data) {
    if (!winId) {
      syncGlobalCatalogsFromResponse(data)
      return
    }
    if (windowById) {
      const liveWin = windowById(winId)
      if (!liveWin || (liveWin.path && targetPath && !samePath(liveWin.path, targetPath))) {
        syncGlobalCatalogsFromResponse(data)
        return
      }
    }
    setWindowPrismData(winId, data)
  }

  function clearWindowState(winId) {
    if (!winId) return
    const cur = currentPrismSlice()
    if (cur.byWindow && Object.prototype.hasOwnProperty.call(cur.byWindow, winId)) {
      const nextByWin = Object.assign({}, cur.byWindow)
      delete nextByWin[winId]
      patchPrismSlice({ byWindow: nextByWin })
    }
    const curProg = getState().prismProgress
    if (curProg && curProg.open && curProg.winId === winId && curProg.minimized && curProg.lensId !== 'gazette') {
      patch({ prismProgress: Object.assign({}, curProg, { minimized: false }) })
    }
  }

  async function loadState(winId, targetPath, options = {}) {
    if (disposed || !isEnabled()) return null
    const win = windowById ? windowById(winId) : null
    const dirPath = String(targetPath || (win && win.path) || '').trim()
    if (!dirPath) return null
    const dirKey = normalizePrismClientKey(dirPath)
    const prevWinState = (currentPrismSlice().byWindow && currentPrismSlice().byWindow[winId]) || null
    const prevDataKey =
      prevWinState && prevWinState.data
        ? normalizePrismClientKey(prevWinState.data.pathKey || prevWinState.data.rootPath || '')
        : ''
    const pathChanged = Boolean(prevDataKey && dirKey && prevDataKey !== dirKey)
    setWindowPrismData(
      winId,
      pathChanged ? { loading: true, blockedReason: '', error: '', data: null } : { loading: true, error: '' },
    )
    try {
      const recordHistoryArg =
        options && options.recordHistory === 'if-configured'
          ? 'if-configured'
          : Boolean(options && options.recordHistory)
      const res = await rpc('prismState', {
        path: dirPath,
        visiblePaths: visiblePrismPaths(),
        recordHistory: recordHistoryArg,
      })
      if (!res || res.disabled) return null
      const latestWin = windowById ? windowById(winId) : null
      const latestKey = latestWin && latestWin.path ? normalizePrismClientKey(latestWin.path) : ''
      if (latestKey && dirKey && latestKey !== dirKey) {
        // Window already navigated elsewhere while RPC was in flight; sync global catalogs only.
        patchPrismSlice({
          ...(Array.isArray(res.presets) ? { presets: res.presets } : {}),
          ...(Array.isArray(res.configuredPathKeys) ? { configuredPathKeys: res.configuredPathKeys } : {}),
          ...(res.appliedLensesByPathKey && typeof res.appliedLensesByPathKey === 'object'
            ? { appliedLensesByPathKey: res.appliedLensesByPathKey }
            : {}),
          ...(Array.isArray(res.autoEnterPathKeys) ? { autoEnterPathKeys: res.autoEnterPathKeys } : {}),
          ...(Array.isArray(res.autoEnterDisabledPathKeys)
            ? { autoEnterDisabledPathKeys: res.autoEnterDisabledPathKeys }
            : {}),
          ...(res.globalSettings && typeof res.globalSettings === 'object'
            ? { globalSettings: res.globalSettings }
            : {}),
          ...(Array.isArray(res.history) ? { history: res.history } : {}),
        })
        return res
      }
      if (!res.ok) {
        setWindowPrismData(winId, {
          loading: false,
          blockedReason: res.blockedReason || '',
          error: res.error || '目录分析失败',
          data: res,
          presets: res.presets,
          configuredPathKeys: res.configuredPathKeys,
          appliedLensesByPathKey: res.appliedLensesByPathKey,
          autoEnterPathKeys: res.autoEnterPathKeys,
          autoEnterDisabledPathKeys: res.autoEnterDisabledPathKeys,
          globalSettings: res.globalSettings,
          history: res.history,
        })
        return res
      }
      setWindowPrismData(winId, {
        loading: false,
        blockedReason: '',
        error: '',
        data: res,
        presets: res.presets,
        configuredPathKeys: res.configuredPathKeys,
        appliedLensesByPathKey: res.appliedLensesByPathKey,
        autoEnterPathKeys: res.autoEnterPathKeys,
        autoEnterDisabledPathKeys: res.autoEnterDisabledPathKeys,
        globalSettings: res.globalSettings,
        history: res.history,
      })
      const activeGazetteRun = res && res.gazette && res.gazette.activeRun
      if (
        activeGazetteRun &&
        activeGazetteRun.runId &&
        !(options && options.skipReattach === true) &&
        !disposed
      ) {
        reattachActiveGazetteRun(winId, res.rootPath || dirPath, activeGazetteRun)
      }
      if (options && options.triggerOpen === true && !disposed) {
        const curWin = windowById ? windowById(winId) : null
        const activeLens = (curWin && curWin.prismLens) || 'briefing'
        const effectiveRefreshOnOpen = resolveEffectivePrismBool(
          res.config && res.config.refreshOnOpen,
          res.globalSettings && res.globalSettings.refreshOnOpen,
        )
        const payload = res.cachedBriefing && res.cachedBriefing.payload
        const hasGeneratedBriefing = Boolean(
          payload && (payload.headline || (Array.isArray(payload.sections) && payload.sections.length > 0)),
        )
        const curWinState = (currentPrismSlice().byWindow && currentPrismSlice().byWindow[winId]) || {}
        if (
          activeLens === 'briefing' &&
          effectiveRefreshOnOpen &&
          hasGeneratedBriefing &&
          res.hasChanges === true &&
          !curWinState.generating
        ) {
          generateBriefing(winId, { path: res.rootPath || dirPath }).catch(() => {})
        }
      }
      return res
    } catch (error) {
      const msg = describeError(error)
      setWindowPrismData(winId, { loading: false, error: msg })
      return null
    }
  }

  async function syncVisibleWindows() {
    if (disposed || !isEnabled()) return null
    try {
      const res = await rpc('prismState', { visiblePaths: visiblePrismPaths() })
      if (res && res.ok) {
        patchPrismSlice({
          ...(Array.isArray(res.presets) ? { presets: res.presets } : {}),
          ...(Array.isArray(res.configuredPathKeys) ? { configuredPathKeys: res.configuredPathKeys } : {}),
          ...(res.appliedLensesByPathKey && typeof res.appliedLensesByPathKey === 'object'
            ? { appliedLensesByPathKey: res.appliedLensesByPathKey }
            : {}),
          ...(Array.isArray(res.autoEnterPathKeys) ? { autoEnterPathKeys: res.autoEnterPathKeys } : {}),
          ...(Array.isArray(res.autoEnterDisabledPathKeys)
            ? { autoEnterDisabledPathKeys: res.autoEnterDisabledPathKeys }
            : {}),
          ...(res.globalSettings && typeof res.globalSettings === 'object'
            ? { globalSettings: res.globalSettings }
            : {}),
          ...(Array.isArray(res.history) ? { history: res.history } : {}),
        })
      }
      return res
    } catch {
      return null
    }
  }

  async function openPreflight(winId, options = {}) {
    if (disposed || !isEnabled()) return null
    const win = windowById ? windowById(winId) : null
    const targetPath = String((options && options.path) || (win && win.path) || '').trim()
    if (!targetPath) return null
    const initialOnboarding = Boolean(options && options.initialOnboarding === true)
    patch({
      prismPreflight: {
        open: true,
        loading: true,
        winId,
        path: targetPath,
        initialOnboarding,
        reason: options.reason || '',
        data: null,
        error: '',
      },
    })
    try {
      const res = await rpc('prismPreflight', { path: targetPath })
      if (!res || !res.ok) {
        patch({
          prismPreflight: {
            open: true,
            loading: false,
            winId,
            path: targetPath,
            initialOnboarding,
            reason: options.reason || '',
            data: null,
            error: (res && res.error) || '预检扫描失败',
          },
        })
        return res
      }
      if (Array.isArray(res.presets)) {
        patchPrismSlice({ presets: res.presets })
      }
      const overflowReason = res.overflow
        ? res.stats && res.stats.totalFiles >= 200000
          ? '目录条目已达 200,000 安全扫描上限，请在树中取消勾选无需分析的大目录。'
          : '目录规模超出默认 1,200 项阈值（已完成全量目录统计），请在树中勾选需要排除的子目录。'
        : options.reason || ''
      patch({
        prismPreflight: {
          open: true,
          loading: false,
          winId,
          path: targetPath,
          initialOnboarding,
          reason: overflowReason,
          data: res,
          error: '',
        },
      })
      return res
    } catch (error) {
      patch({
        prismPreflight: {
          open: true,
          loading: false,
          winId,
          path: targetPath,
          initialOnboarding,
          reason: options.reason || '',
          data: null,
          error: describeError(error),
        },
      })
      return null
    }
  }

  function closePreflight(options = {}) {
    const cur = getState().prismPreflight
    const committed = Boolean(options && options.committed === true)
    patch({ prismPreflight: null })
    if (
      !committed &&
      cur &&
      cur.initialOnboarding === true &&
      cur.winId &&
      (!cur.path || !isConfiguredPath(cur.path))
    ) {
      const win = windowById ? windowById(cur.winId) : null
      if (win && win.prismOpen === true) {
        patchWindow(cur.winId, { prismOpen: false })
      }
      const slice = currentPrismSlice()
      if (slice.byWindow && slice.byWindow[cur.winId]) {
        const nextByWin = Object.assign({}, slice.byWindow)
        delete nextByWin[cur.winId]
        patchPrismSlice({ byWindow: nextByWin })
      }
      syncVisibleWindows().catch(() => {})
    }
  }

  async function togglePrism(winId, options = {}) {
    if (disposed || !isEnabled()) return
    const win = windowById ? windowById(winId) : null
    if (!win || win.kind === 'trash') return
    if (win.prismOpen === true) {
      patchWindow(winId, { prismOpen: false })
      syncVisibleWindows().catch(() => {})
      return
    }
    const forceCurrentPath = Boolean(options && options.forceCurrentPath === true)
    if (!forceCurrentPath && win.path && !isConfiguredPath(win.path)) {
      const ancestorPath = findNearestPrismAncestorPath(win.path, currentPrismSlice())
      if (ancestorPath) {
        await openFolderInPrism(ancestorPath, { win, surfaceId: winId })
        return
      }
    }
    const targetLens = win.prismLens || 'briefing'
    patchWindow(winId, { prismOpen: true, prismLens: targetLens })
    const res = await loadState(winId, win.path, { recordHistory: 'if-configured', triggerOpen: true })
    if (!res || !res.ok) return
    const hasConfigOrBrief = Boolean(
      res.config || res.cachedBriefing || (res.gazette && res.gazette.hasInitializedGazette),
    )
    if (targetLens === 'briefing' && !hasConfigOrBrief && !res.blockedReason) {
      await openPreflight(winId, {
        path: win.path,
        initialOnboarding: true,
        reason: '首次为该目录开启棱镜，请确认参与 AI 简报的输入文件。',
      })
    }
  }

  function minimizeProgress() {
    const cur = getState().prismProgress
    if (!cur || !cur.open) return
    patch({ prismProgress: Object.assign({}, cur, { minimized: true }) })
  }

  function restoreProgress() {
    const cur = getState().prismProgress
    if (!cur || !cur.open) return
    patch({ prismProgress: Object.assign({}, cur, { minimized: false }) })
  }

  function dismissProgress() {
    const cur = getState().prismProgress
    if (cur && cur.lensId === 'gazette' && cur.status !== 'done') {
      minimizeProgress()
      return
    }
    if (doneHoldTimer) {
      clearTimeout(doneHoldTimer)
      activeProgressTimers.delete(doneHoldTimer)
      doneHoldTimer = null
    }
    if (cur) patch({ prismProgress: null })
  }

  async function generateBriefing(winId, options = {}) {
    if (disposed || !isEnabled()) return null
    const win = windowById ? windowById(winId) : null
    const targetPath = String((options && options.path) || (win && win.path) || '').trim()
    if (!targetPath) return null
    if (doneHoldTimer) {
      clearTimeout(doneHoldTimer)
      activeProgressTimers.delete(doneHoldTimer)
      doneHoldTimer = null
    }
    const startedAt = Date.now()
    const winState = (currentPrismSlice().byWindow || {})[winId] || {}
    const expectFastCache = Boolean(
      !options.force &&
      !options.forceFull &&
      winState.data &&
      winState.data.cachedBriefing &&
      !winState.data.hasChanges &&
      !winState.data.presetMismatch,
    )
    setWindowPrismData(winId, { generating: true, generateError: '' })
    const initialProgress = {
      open: true,
      minimized: false,
      status: 'running',
      winId,
      path: targetPath,
      startedAt,
      percent: 8,
      stage: 'scan',
      stageLabel: '正在扫描目录结构与 Git 提交…',
      channel: '',
      model: '',
      baseCacheHit: false,
      gitCommitsCount: 0,
      totalFiles: 0,
      completedFiles: 0,
      activeFile: null,
      activeAction: '正在扫描目录结构与 Git 提交…',
      activeTool: 'scan',
      outputChars: 0,
      chunks: 0,
      files: [],
      toolCalls: [],
    }
    let modalDelayTimer = null
    if (expectFastCache) {
      modalDelayTimer = setTimeout(() => {
        if (!disposed) patch({ prismProgress: initialProgress })
      }, 140)
      activeProgressTimers.add(modalDelayTimer)
    } else {
      patch({ prismProgress: initialProgress })
    }
    let pollBusy = false
    const timer = setInterval(() => {
      if (disposed || pollBusy) return
      pollBusy = true
      rpc('prismConfig', { op: 'generateStatus', path: targetPath, lensId: 'briefing' })
        .then((statusRes) => {
          if (disposed || !statusRes || !statusRes.ok || !statusRes.active || !statusRes.progress) return
          if (modalDelayTimer) {
            clearTimeout(modalDelayTimer)
            activeProgressTimers.delete(modalDelayTimer)
            modalDelayTimer = null
          }
          const cur = getState().prismProgress || initialProgress
          if (!cur || !cur.open || cur.winId !== winId || cur.status === 'done') return
          patch({
            prismProgress: Object.assign({}, cur, statusRes.progress, {
              open: true,
              status: statusRes.progress.status || 'running',
              minimized: Boolean(cur.minimized),
              winId,
              path: targetPath,
              startedAt: cur.startedAt || statusRes.progress.startedAt || startedAt,
            }),
          })
        })
        .catch(() => {})
        .finally(() => {
          pollBusy = false
        })
    }, 450)
    if (timer && typeof timer.unref === 'function') timer.unref()
    activeProgressTimers.add(timer)
    let holdDoneToast = false
    try {
      const res = await rpc('prismGenerate', {
        path: targetPath,
        excludedPaths: options.excludedPaths,
        anchorPaths: options.anchorPaths,
        explicitAnchors: options.explicitAnchors,
        extraIncludePaths: options.extraIncludePaths,
        includeGit: options.includeGit,
        recentSampleCount: options.recentSampleCount,
        presetId: options.presetId,
        modelSpec: options.modelSpec,
        customColumns: options.customColumns,
        clearCustomColumns: options.clearCustomColumns === true,
        force: options.force === true,
        forceFull: options.forceFull === true,
      })
      if (!res || !res.ok) {
        const errText = (res && res.error) || '简报生成失败'
        setWindowPrismData(winId, {
          generating: false,
          generateError: errText,
          lastDiagnostic: res && res.diagnosticSummary ? res.diagnosticSummary : null,
        })
        if (res && res.fallbackBriefing) {
          const cur = (currentPrismSlice().byWindow || {})[winId] || {}
          if (cur.data) {
            setWindowPrismData(winId, {
              data: Object.assign({}, cur.data, { cachedBriefing: res.fallbackBriefing }),
            })
          }
        }
        setTip(errText)
        return res
      }
      setWindowPrismData(winId, {
        generating: false,
        generateError: '',
        lastDiagnostic: res && res.diagnosticSummary ? res.diagnosticSummary : null,
        configuredPathKeys: res.configuredPathKeys,
        appliedLensesByPathKey: res.appliedLensesByPathKey,
        autoEnterPathKeys: res.autoEnterPathKeys,
        autoEnterDisabledPathKeys: res.autoEnterDisabledPathKeys,
      })
      await loadState(winId, targetPath)
      if (res.cacheHit) {
        setTip('目录文件未变化，已直接读取缓存简报')
      } else if (progressDoneHoldMs === 0) {
        setTip('棱镜简报已更新')
      }
      if (!res.cacheHit && progressDoneHoldMs > 0) {
        holdDoneToast = true
        const latest = getState().prismProgress
        const curFiles = latest && latest.winId === winId && Array.isArray(latest.files) ? latest.files : []
        const doneFiles = curFiles.map((f) => (f && f.status !== 'error' ? Object.assign({}, f, { status: 'done' }) : f))
        const total = (latest && Number(latest.totalFiles)) || doneFiles.length
        const finishSnapshot = Object.assign({}, latest || initialProgress, {
          open: true,
          minimized: Boolean(latest && latest.minimized),
          status: 'done',
          winId,
          path: targetPath,
          percent: 100,
          stage: 'done',
          stageLabel: '目录简报已更新',
          totalFiles: total,
          completedFiles: total,
          activeFile: null,
          activeAction: total > 0 ? `已完成分析 ${total} 个文档` : '目录简报已更新',
          activeTool: '完成',
          files: doneFiles,
          finishedAt: Date.now(),
        })
        patch({ prismProgress: finishSnapshot })
        doneHoldTimer = setTimeout(() => {
          if (doneHoldTimer) activeProgressTimers.delete(doneHoldTimer)
          doneHoldTimer = null
          if (disposed) return
          const cur = getState().prismProgress
          if (cur && cur.winId === winId && cur.status === 'done') {
            patch({ prismProgress: null })
          }
        }, progressDoneHoldMs)
        activeProgressTimers.add(doneHoldTimer)
      }
      return res
    } catch (error) {
      const msg = describeError(error)
      setWindowPrismData(winId, { generating: false, generateError: msg })
      setTip(msg)
      return null
    } finally {
      if (modalDelayTimer) {
        clearTimeout(modalDelayTimer)
        activeProgressTimers.delete(modalDelayTimer)
      }
      clearInterval(timer)
      activeProgressTimers.delete(timer)
      if (!holdDoneToast) {
        const cur = getState().prismProgress
        if (cur && cur.winId === winId) {
          patch({ prismProgress: null })
        }
      }
    }
  }

  async function saveLocalOnlyFromPreflight(winId, payload = {}) {
    if (disposed || !isEnabled()) return null
    try {
      const res = await rpc('prismConfig', {
        op: 'saveFolder',
        path: payload.path,
        config: {
          excludedPaths: payload.excludedPaths || [],
          anchorPaths: payload.anchorPaths || [],
          includeGit: payload.includeGit !== false,
          recentSampleCount: payload.recentSampleCount,
          presetId: payload.presetId || 'auto',
          ...(payload.presetId && payload.presetId !== 'custom-inline' ? { customColumns: [] } : {}),
        },
      })
      closePreflight({ committed: true })
      if (res && res.ok) {
        patchPrismSlice({
          ...(Array.isArray(res.configuredPathKeys) ? { configuredPathKeys: res.configuredPathKeys } : {}),
          ...(res.appliedLensesByPathKey && typeof res.appliedLensesByPathKey === 'object'
            ? { appliedLensesByPathKey: res.appliedLensesByPathKey }
            : {}),
          ...(Array.isArray(res.autoEnterPathKeys) ? { autoEnterPathKeys: res.autoEnterPathKeys } : {}),
          ...(Array.isArray(res.autoEnterDisabledPathKeys)
            ? { autoEnterDisabledPathKeys: res.autoEnterDisabledPathKeys }
            : {}),
        })
        await loadState(winId, payload.path, { recordHistory: true })
      }
      return res
    } catch (error) {
      setTip(describeError(error))
      return null
    }
  }

  async function openSettingsModal({
    scope = 'folder',
    winId = '',
    targetPath = '',
    initialTab = 'runtime',
    activeLensId = '',
  } = {}) {
    if (disposed || !isEnabled()) return null
    const win = winId && windowById ? windowById(winId) : null
    const resolvedLensId = activeLensId || (win && win.prismLens) || 'briefing'
    patch({
      prismSettings: {
        open: true,
        scope,
        tab: initialTab,
        activeLensId: resolvedLensId,
        winId: winId || '',
        path: targetPath || '',
        loading: true,
      },
    })
    try {
      const [presetsRes, globalRes, logsRes, diagRes, folderRes, gazetteEdRes] = await Promise.all([
        rpc('prismConfig', { op: 'listPresets' }),
        rpc('prismConfig', { op: 'getGlobalSettings' }).catch(() => null),
        rpc('prismConfig', { op: 'listUsageLogs', limit: 200 }),
        rpc('prismConfig', { op: 'diagnostics', limit: 20 }).catch(() => null),
        scope === 'folder' && targetPath
          ? rpc('prismConfig', { op: 'getFolder', path: targetPath }).catch(() => null)
          : Promise.resolve(null),
        scope === 'folder' && targetPath
          ? rpc('prismConfig', { op: 'getGazetteEditorial', path: targetPath }).catch(() => null)
          : Promise.resolve(null),
      ])
      const prevDiag = currentPrismSlice().diagnostics || {}
      patchPrismSlice({
        presets: (presetsRes && presetsRes.presets) || currentPrismSlice().presets,
        globalSettings:
          (globalRes && globalRes.globalSettings) || currentPrismSlice().globalSettings || { modelSpec: '' },
        usageLogs: (logsRes && logsRes.rows) || [],
        diagnostics:
          diagRes && diagRes.ok
            ? {
                env: diagRes.env || prevDiag.env || null,
                runs: Array.isArray(diagRes.runs) ? diagRes.runs : [],
                probe: prevDiag.probe || null,
              }
            : prevDiag || null,
      })
      const liveModal = getState().prismSettings
      const modalStillMatches = Boolean(
        liveModal &&
          liveModal.open &&
          liveModal.scope === scope &&
          ((!liveModal.path && !targetPath) || (liveModal.path && targetPath && samePath(liveModal.path, targetPath))),
      )
      if (modalStillMatches) {
        patch({
          prismSettings: Object.assign(
            {},
            liveModal,
            { loading: false },
            folderRes && Object.prototype.hasOwnProperty.call(folderRes, 'config')
              ? { folderConfig: folderRes.config }
              : {},
            gazetteEdRes && gazetteEdRes.ok
              ? {
                  gazetteEditorial: gazetteEdRes.editorialConfig || null,
                  gazetteIssuesList: Array.isArray(gazetteEdRes.issuesList) ? gazetteEdRes.issuesList : [],
                }
              : {},
          ),
        })
      }
      return {
        presets: presetsRes,
        globalSettings: globalRes,
        logs: logsRes,
        diagnostics: diagRes,
        folder: folderRes,
        gazetteEditorial: gazetteEdRes,
      }
    } catch (error) {
      patch({
        prismSettings: Object.assign({}, getState().prismSettings, { loading: false }),
      })
      setTip(describeError(error))
      return null
    }
  }

  async function openSettings(winId, initialTab = 'runtime', activeLensId = '') {
    const win = windowById ? windowById(winId) : null
    const targetPath = win ? win.path : ''
    return openSettingsModal({
      scope: 'folder',
      winId,
      targetPath,
      initialTab,
      activeLensId: activeLensId || (win && win.prismLens) || 'briefing',
    })
  }

  async function openGlobalSettings(winId = '', initialTab = 'runtime', activeLensId = '') {
    const win = winId && windowById ? windowById(winId) : null
    return openSettingsModal({
      scope: 'global',
      winId: winId || '',
      targetPath: '',
      initialTab,
      activeLensId: activeLensId || (win && win.prismLens) || 'briefing',
    })
  }

  function closeSettings() {
    patch({ prismSettings: null })
  }

  async function saveGlobalSettings(settingsPatch = {}) {
    if (disposed || !isEnabled()) return null
    try {
      const res = await rpc('prismConfig', { op: 'saveGlobalSettings', settings: settingsPatch })
      if (res && res.ok && res.globalSettings) {
        patchPrismSlice({
          globalSettings: res.globalSettings,
          ...(Array.isArray(res.autoEnterPathKeys) ? { autoEnterPathKeys: res.autoEnterPathKeys } : {}),
          ...(Array.isArray(res.autoEnterDisabledPathKeys)
            ? { autoEnterDisabledPathKeys: res.autoEnterDisabledPathKeys }
            : {}),
        })
        setTip('棱镜全局默认设置已保存')
      }
      return res
    } catch (error) {
      setTip(describeError(error))
      return null
    }
  }

  async function saveFolderConfig(winId, targetPath, configPatch) {
    const res = await rpc('prismConfig', { op: 'saveFolder', path: targetPath, config: configPatch })
    if (res && res.ok) {
      patchPrismSlice({
        ...(Array.isArray(res.configuredPathKeys) ? { configuredPathKeys: res.configuredPathKeys } : {}),
        ...(res.appliedLensesByPathKey && typeof res.appliedLensesByPathKey === 'object'
          ? { appliedLensesByPathKey: res.appliedLensesByPathKey }
          : {}),
        ...(Array.isArray(res.autoEnterPathKeys) ? { autoEnterPathKeys: res.autoEnterPathKeys } : {}),
        ...(Array.isArray(res.autoEnterDisabledPathKeys)
          ? { autoEnterDisabledPathKeys: res.autoEnterDisabledPathKeys }
          : {}),
      })
      const curSettingsModal = getState().prismSettings
      if (curSettingsModal && curSettingsModal.open && samePath(curSettingsModal.path, targetPath) && res.config) {
        patch({ prismSettings: Object.assign({}, curSettingsModal, { folderConfig: res.config }) })
      }
      await loadState(winId, targetPath)
      setTip('目录棱镜配置已保存')
    }
    return res
  }

  async function resetFolderState(winId, targetPath) {
    if (disposed || !isEnabled() || !targetPath) return null
    try {
      const res = await rpc('prismConfig', { op: 'resetFolder', path: targetPath })
      if (!res || !res.ok) {
        setTip((res && res.error) || '移除目录棱镜状态失败')
        return res
      }
      const curSlice = currentPrismSlice()
      const nextByWin = Object.assign({}, curSlice.byWindow || {})
      const wins = Array.isArray(getState().windows) ? getState().windows : []
      for (const w of wins) {
        if (!w || w.kind === 'trash') continue
        if (w.path && samePath(w.path, targetPath)) {
          delete nextByWin[w.id]
          if (w.prismOpen === true) {
            patchWindow(w.id, { prismOpen: false })
          }
        }
      }
      if (winId && nextByWin[winId]) {
        const w = windowById ? windowById(winId) : null
        if (!w || !w.path || samePath(w.path, targetPath)) {
          delete nextByWin[winId]
        }
      }
      patchPrismSlice({
        byWindow: nextByWin,
        ...(Array.isArray(res.configuredPathKeys) ? { configuredPathKeys: res.configuredPathKeys } : {}),
        ...(res.appliedLensesByPathKey && typeof res.appliedLensesByPathKey === 'object'
          ? { appliedLensesByPathKey: res.appliedLensesByPathKey }
          : {}),
        ...(Array.isArray(res.autoEnterPathKeys) ? { autoEnterPathKeys: res.autoEnterPathKeys } : {}),
        ...(Array.isArray(res.autoEnterDisabledPathKeys)
          ? { autoEnterDisabledPathKeys: res.autoEnterDisabledPathKeys }
          : {}),
        ...(Array.isArray(res.history) ? { history: res.history } : {}),
      })
      closeSettings()
      syncVisibleWindows().catch(() => {})
      setTip('已移除此目录棱镜状态')
      return res
    } catch (error) {
      setTip(describeError(error))
      return null
    }
  }

  async function applyFolderSemantics(winId, targetPath, options = {}) {
    if (disposed || !isEnabled() || !targetPath) return null
    const rawCols = Array.isArray(options.customColumns) ? options.customColumns : []
    const isInlineCustom = rawCols.length >= 2
    const nextPresetId = isInlineCustom ? 'custom-inline' : String(options.presetId || 'auto').trim() || 'auto'
    const configPatch = {
      presetId: nextPresetId,
      customColumns: isInlineCustom ? rawCols : [],
    }
    const saveRes = await rpc('prismConfig', { op: 'saveFolder', path: targetPath, config: configPatch })
    if (!saveRes || !saveRes.ok) {
      setTip((saveRes && saveRes.error) || '应用语义标签失败')
      return saveRes
    }
    patchPrismSlice({
      ...(Array.isArray(saveRes.configuredPathKeys) ? { configuredPathKeys: saveRes.configuredPathKeys } : {}),
      ...(saveRes.appliedLensesByPathKey && typeof saveRes.appliedLensesByPathKey === 'object'
        ? { appliedLensesByPathKey: saveRes.appliedLensesByPathKey }
        : {}),
      ...(Array.isArray(saveRes.autoEnterPathKeys) ? { autoEnterPathKeys: saveRes.autoEnterPathKeys } : {}),
      ...(Array.isArray(saveRes.autoEnterDisabledPathKeys)
        ? { autoEnterDisabledPathKeys: saveRes.autoEnterDisabledPathKeys }
        : {}),
    })
    const winState = (currentPrismSlice().byWindow || {})[winId] || {}
    const hasCache = Boolean(winState.data && (winState.data.cachedBriefing || winState.data.baseCached))
    if (hasCache) {
      closeSettings()
      return generateBriefing(winId, {
        path: targetPath,
        presetId: nextPresetId,
        customColumns: isInlineCustom ? rawCols : [],
        clearCustomColumns: !isInlineCustom,
      })
    }
    await loadState(winId, targetPath)
    setTip('语义标签配置已应用')
    return saveRes
  }

  async function savePreset(preset, options = {}) {
    const bindPath = options && options.bindPath ? String(options.bindPath).trim() : ''
    const res = await rpc('prismConfig', {
      op: 'savePreset',
      preset,
      ...(bindPath ? { bindPath } : {}),
    })
    if (res && res.ok && Array.isArray(res.presets)) {
      patchPrismSlice({
        presets: res.presets,
        ...(Array.isArray(res.configuredPathKeys) ? { configuredPathKeys: res.configuredPathKeys } : {}),
        ...(res.appliedLensesByPathKey && typeof res.appliedLensesByPathKey === 'object'
          ? { appliedLensesByPathKey: res.appliedLensesByPathKey }
          : {}),
        ...(Array.isArray(res.autoEnterPathKeys) ? { autoEnterPathKeys: res.autoEnterPathKeys } : {}),
        ...(Array.isArray(res.autoEnterDisabledPathKeys)
          ? { autoEnterDisabledPathKeys: res.autoEnterDisabledPathKeys }
          : {}),
      })
      if (bindPath && options && options.winId) {
        await loadState(options.winId, bindPath)
      }
      setTip(bindPath ? '自定义模板已保存并关联到当前目录' : '语义预设已保存')
    }
    return res
  }

  async function deletePreset(id) {
    const res = await rpc('prismConfig', { op: 'deletePreset', id })
    if (res && res.ok && Array.isArray(res.presets)) {
      patchPrismSlice({ presets: res.presets })
      setTip('预设已删除')
    }
    return res
  }

  async function queryUsageLogs(filter = {}) {
    const res = await rpc('prismConfig', {
      op: 'listUsageLogs',
      path: filter.path || '',
      lensId: filter.lensId || '',
      limit: filter.limit || 200,
    })
    if (res && res.ok) {
      patchPrismSlice({ usageLogs: res.rows || [] })
    }
    return res
  }

  async function loadDiagnostics(options = {}) {
    if (disposed || !isEnabled()) return null
    const res = await rpc('prismConfig', {
      op: 'diagnostics',
      path: options.path || '',
      limit: options.limit || 20,
    })
    if (res && res.ok) {
      const prev = currentPrismSlice().diagnostics || {}
      patchPrismSlice({
        diagnostics: {
          env: res.env || prev.env || null,
          runs: Array.isArray(res.runs) ? res.runs : [],
          probe: prev.probe || null,
        },
      })
    }
    return res
  }

  async function runDiagnosticsProbe(targetPath = '') {
    if (disposed || !isEnabled()) return null
    const res = await rpc('prismConfig', { op: 'probeDiagnostics', path: targetPath || '' })
    if (res && res.ok) {
      const prev = currentPrismSlice().diagnostics || {}
      patchPrismSlice({
        diagnostics: {
          env: res.env || prev.env || null,
          runs: Array.isArray(prev.runs) ? prev.runs : [],
          probe: {
            checkedAt: res.checkedAt,
            checks: Array.isArray(res.checks) ? res.checks : [],
          },
        },
      })
      setTip('棱镜诊断自检已完成')
    }
    return res
  }

  async function clearDiagnostics() {
    if (disposed || !isEnabled()) return null
    const res = await rpc('prismConfig', { op: 'clearDiagnostics' })
    if (res && res.ok) {
      const prev = currentPrismSlice().diagnostics || {}
      patchPrismSlice({
        diagnostics: {
          env: prev.env || null,
          runs: [],
          probe: prev.probe || null,
        },
      })
      setTip('已清空棱镜诊断追踪记录')
    }
    return res
  }

  function isWindowDiffScopeActive(winId, expectedScope) {
    if (!expectedScope || !windowById) return true
    const liveWin = windowById(winId)
    return Boolean(liveWin && liveWin.previewDiffData && liveWin.previewDiffData.diffScope === expectedScope)
  }

  function patchDiffFileState(winId, expectedScope, fileRelPath, entryPatch) {
    const liveWin = windowById ? windowById(winId) : null
    const curDiff = liveWin && liveWin.previewDiffData
    if (!curDiff || (expectedScope && curDiff.diffScope !== expectedScope)) return false
    const prevPatches = curDiff.filePatches && typeof curDiff.filePatches === 'object' ? curDiff.filePatches : {}
    const prevEntry = prevPatches[fileRelPath] && typeof prevPatches[fileRelPath] === 'object' ? prevPatches[fileRelPath] : {}
    patchWindow(winId, {
      previewDiffData: Object.assign({}, curDiff, {
        filePatches: Object.assign({}, prevPatches, {
          [fileRelPath]: Object.assign({}, prevEntry, entryPatch),
        }),
      }),
    })
    return true
  }

  async function loadGitDiffFile(winId, fileRelPath, options = {}) {
    if (disposed || !isEnabled()) return null
    const cleanFile = String(fileRelPath || '').trim()
    if (!cleanFile) return null
    const liveWin = windowById ? windowById(winId) : null
    const curDiff = liveWin && liveWin.previewDiffData
    if (!curDiff) return null
    const scope = String(options.expectedScope || curDiff.diffScope || '')
    if (scope && curDiff.diffScope && curDiff.diffScope !== scope) return null

    const existing = curDiff.filePatches && curDiff.filePatches[cleanFile]
    if (existing && (existing.status === 'loading' || (existing.status === 'loaded' && options.force !== true))) {
      return existing
    }
    const flightKey = `${scope}::${cleanFile}`
    if (inFlightDiffFiles.has(flightKey)) return existing || null
    inFlightDiffFiles.add(flightKey)

    patchDiffFileState(winId, scope, cleanFile, { status: 'loading', error: '' })

    const useRange = Boolean(curDiff.fromCommit && curDiff.toCommit && curDiff.fromCommit !== curDiff.toCommit)
    const reqPayload = {
      rootPath: curDiff.gitRoot || curDiff.rootPath,
      relPath: cleanFile,
      commit: useRange ? '' : curDiff.commit || '',
      fromCommit: useRange ? curDiff.fromCommit : '',
      toCommit: useRange ? curDiff.toCommit : '',
      mode: 'patch',
      pathScope: curDiff.pathScope || 'repo',
    }
    try {
      const res = await rpc('prismGitDiff', reqPayload)
      if (disposed) return null
      if (!res || !res.ok) {
        const errMsg = (res && res.error) || '读取单文件 Diff 失败'
        patchDiffFileState(winId, scope, cleanFile, { status: 'error', error: errMsg })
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
      patchDiffFileState(winId, scope, cleanFile, entry)
      return entry
    } catch (error) {
      const errMsg = describeError(error)
      patchDiffFileState(winId, scope, cleanFile, { status: 'error', error: errMsg })
      return null
    } finally {
      inFlightDiffFiles.delete(flightKey)
    }
  }

  async function loadGitDiffFiles(winId, filePaths = [], options = {}) {
    if (disposed || !isEnabled()) return []
    const queue = Array.from(
      new Set((Array.isArray(filePaths) ? filePaths : []).map((p) => String(p || '').trim()).filter(Boolean)),
    )
    if (queue.length === 0) return []
    const concurrency = Math.max(1, Math.min(4, Math.floor(Number(options.concurrency) || 3)))
    const results = []
    let cursor = 0
    const worker = async () => {
      while (!disposed && cursor < queue.length) {
        const idx = cursor
        cursor += 1
        if (options.expectedScope && !isWindowDiffScopeActive(winId, options.expectedScope)) break
        const res = await loadGitDiffFile(winId, queue[idx], options)
        results[idx] = res
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, () => worker()))
    return results
  }

  async function openGitDiff(winId, rootPath, { relPath, commit, fromCommit, toCommit, startLine, endLine, label } = {}) {
    if (disposed || !isEnabled()) return null
    const info = getState().info
    if (!(info && info.preview)) {
      setTip('预览组件未启用，无法打开 Diff 面板')
      return null
    }
    if (panelRuntime && panelActions && typeof panelRuntime.stateWindow === 'function') {
      const mw = panelRuntime.stateWindow(winId)
      if (mw && mw.panels && mw.panels.preview && mw.panels.preview.hidden) {
        panelActions.togglePanel(winId, 'preview')
      }
    }
    const targetStartLine = Number(startLine) > 0 ? Math.floor(Number(startLine)) : 0
    const targetEndLine =
      Number(endLine) >= targetStartLine && targetStartLine > 0 ? Math.floor(Number(endLine)) : targetStartLine
    const cleanRelPath = String(relPath || '').trim()
    const cleanCommit = String(commit || '').trim()
    const cleanFrom = String(fromCommit || '').trim()
    const cleanTo = String(toCommit || '').trim()
    const useRange = Boolean(cleanFrom && cleanTo && cleanFrom.toLowerCase() !== cleanTo.toLowerCase())
    const useManifest = Boolean(!cleanRelPath && (cleanCommit || useRange))
    const displayPath =
      cleanRelPath || (useRange ? `${cleanFrom.slice(0, 7)}..${cleanTo.slice(0, 7)}` : cleanCommit) || 'Git Diff'
    diffRequestSeq += 1
    const diffScope = `diff:${diffRequestSeq}`
    patchWindow(winId, {
      previewOn: true,
      previewDiffData: {
        diffScope,
        path: displayPath,
        rootPath,
        gitRoot: rootPath,
        pathScope: '',
        relPath: cleanRelPath,
        commit: cleanCommit || cleanTo,
        fromCommit: cleanFrom,
        toCommit: cleanTo,
        targetStartLine,
        targetEndLine,
        targetLabel: label ? String(label) : '',
        manifestMode: useManifest,
        manifestFiles: [],
        totalFileCount: 0,
        filePatches: {},
        diffs: [],
        isPureAddOrDelete: false,
        unifiedDiff: '',
        mode: 'diff',
        loading: true,
        error: '',
      },
    })
    try {
      const res = await rpc('prismGitDiff', {
        rootPath,
        relPath: cleanRelPath,
        commit: cleanCommit,
        fromCommit: cleanFrom,
        toCommit: cleanTo,
        mode: useManifest ? 'manifest' : 'patch',
      })
      if (disposed || !isWindowDiffScopeActive(winId, diffScope)) return res || null
      if (!res || !res.ok) {
        patchWindow(winId, {
          previewDiffData: {
            diffScope,
            path: displayPath,
            rootPath,
            gitRoot: rootPath,
            pathScope: '',
            relPath: cleanRelPath,
            commit: cleanCommit || cleanTo,
            fromCommit: cleanFrom,
            toCommit: cleanTo,
            targetStartLine,
            targetEndLine,
            targetLabel: label ? String(label) : '',
            manifestMode: false,
            manifestFiles: [],
            totalFileCount: 0,
            filePatches: {},
            diffs: [],
            isPureAddOrDelete: false,
            unifiedDiff: '',
            mode: 'diff',
            loading: false,
            error: (res && res.error) || '读取 Git Diff 失败',
          },
        })
        return res
      }
      if (res.mode === 'manifest' && Array.isArray(res.files)) {
        const manifestFiles = res.files
        patchWindow(winId, {
          previewDiffData: {
            diffScope,
            path: res.path || displayPath,
            rootPath,
            gitRoot: res.gitRoot || rootPath,
            pathScope: res.pathScope || 'repo',
            relPath: '',
            commit: res.commit || cleanCommit || cleanTo,
            fromCommit: res.fromCommit || cleanFrom,
            toCommit: res.toCommit || cleanTo,
            targetStartLine,
            targetEndLine,
            targetLabel: label ? String(label) : '',
            manifestMode: true,
            manifestFiles,
            totalFileCount: Number(res.totalFileCount) || manifestFiles.length,
            filePatches: {},
            diffs: [],
            isPureAddOrDelete: false,
            unifiedDiff: '',
            truncated: Boolean(res.truncated),
            mode: 'diff',
            loading: false,
            error: '',
          },
        })
        const autoLoadPaths = manifestFiles
          .filter((f) => f && f.file && !f.generated && !f.binary)
          .slice(0, 3)
          .map((f) => f.file)
        if (autoLoadPaths.length > 0) {
          loadGitDiffFiles(winId, autoLoadPaths, { expectedScope: diffScope, concurrency: 3 }).catch(() => {})
        }
        return res
      }
      const diffs =
        res.oldText !== null || res.newText !== null
          ? [{ path: res.path || displayPath, oldText: res.oldText, newText: res.newText }]
          : []
      patchWindow(winId, {
        previewDiffData: {
          diffScope,
          path: res.path || displayPath,
          rootPath,
          gitRoot: res.gitRoot || rootPath,
          pathScope: res.pathScope || '',
          relPath: cleanRelPath || res.path || '',
          commit: res.commit || cleanCommit || cleanTo,
          fromCommit: res.fromCommit || cleanFrom,
          toCommit: res.toCommit || cleanTo,
          targetStartLine,
          targetEndLine,
          targetLabel: label ? String(label) : '',
          manifestMode: false,
          manifestFiles: [],
          totalFileCount: 0,
          filePatches: {},
          diffs,
          isPureAddOrDelete: Boolean(res.isPureAddOrDelete),
          binary: Boolean(res.binary),
          unifiedDiff: res.unifiedDiff || '',
          truncated: Boolean(res.truncated),
          mode: 'diff',
          loading: false,
          error: '',
        },
      })
      return res
    } catch (error) {
      if (disposed || !isWindowDiffScopeActive(winId, diffScope)) return null
      patchWindow(winId, {
        previewDiffData: {
          diffScope,
          path: displayPath,
          rootPath,
          gitRoot: rootPath,
          pathScope: '',
          relPath: cleanRelPath,
          commit: cleanCommit || cleanTo,
          fromCommit: cleanFrom,
          toCommit: cleanTo,
          targetStartLine,
          targetEndLine,
          targetLabel: label ? String(label) : '',
          manifestMode: false,
          manifestFiles: [],
          totalFileCount: 0,
          filePatches: {},
          diffs: [],
          isPureAddOrDelete: false,
          unifiedDiff: '',
          mode: 'diff',
          loading: false,
          error: describeError(error),
        },
      })
      return null
    }
  }

  function isConfiguredPath(targetPath) {
    const key = normalizePrismClientKey(targetPath)
    if (!key) return false
    const keys = currentPrismSlice().configuredPathKeys || []
    return keys.some((k) => normalizePrismClientKey(k) === key)
  }

  async function openHistoryFolder(winId, targetPath) {
    if (disposed || !isEnabled() || !targetPath) return false
    try {
      const check = await rpc('prismConfig', { op: 'openHistory', path: targetPath })
      if (Array.isArray(check && check.history)) {
        patchPrismSlice({ history: check.history })
      }
      if (!check || check.missing || !check.ok) {
        setTip('该目录已不存在，已从棱镜浏览历史中移除')
        return false
      }
      const dest = check.path || targetPath
      const win = windowById ? windowById(winId) : null
      if (!win) return false
      if (samePath(win.path, dest)) {
        patchWindow(winId, { prismOpen: true, prismLens: win.prismLens || 'briefing' })
      } else if (navigateWindow) {
        const navigated = await navigateWindow(winId, dest, { forcePrismOpen: true, skipPrismLoad: true })
        if (navigated === false) return false
      } else {
        patchWindow(winId, { path: dest, prismOpen: true, prismLens: win.prismLens || 'briefing' })
      }
      const res = await loadState(winId, dest, { recordHistory: 'if-configured', triggerOpen: true })
      if (res && res.ok && !res.config && !res.cachedBriefing && !res.blockedReason) {
        await openPreflight(winId, {
          path: dest,
          initialOnboarding: true,
          reason: '首次为该目录开启棱镜，请确认参与 AI 简报的输入文件。',
        })
      }
      return true
    } catch (error) {
      setTip(describeError(error))
      return false
    }
  }

  async function resetLensState(winId, targetPath, lensId = 'briefing') {
    if (disposed || !isEnabled() || !targetPath) return null
    const cleanLens = String(lensId || 'briefing').trim().toLowerCase() === 'gazette' ? 'gazette' : 'briefing'
    try {
      const res = await rpc('prismConfig', { op: 'resetLens', path: targetPath, lensId: cleanLens })
      if (!res || !res.ok) {
        setTip((res && res.error) || `重置「${formatLensTitle(cleanLens)}」数据失败`)
        return res
      }
      patchPrismSlice({
        ...(Array.isArray(res.configuredPathKeys) ? { configuredPathKeys: res.configuredPathKeys } : {}),
        ...(res.appliedLensesByPathKey && typeof res.appliedLensesByPathKey === 'object'
          ? { appliedLensesByPathKey: res.appliedLensesByPathKey }
          : {}),
        ...(Array.isArray(res.autoEnterPathKeys) ? { autoEnterPathKeys: res.autoEnterPathKeys } : {}),
        ...(Array.isArray(res.autoEnterDisabledPathKeys)
          ? { autoEnterDisabledPathKeys: res.autoEnterDisabledPathKeys }
          : {}),
        ...(Array.isArray(res.history) ? { history: res.history } : {}),
      })
      if (cleanLens === 'gazette') {
        const curSettings = getState().prismSettings
        if (curSettings && curSettings.open && curSettings.path && samePath(curSettings.path, targetPath)) {
          patch({
            prismSettings: Object.assign({}, curSettings, { gazetteEditorial: null }),
          })
        }
      }
      if (winId) {
        const w = windowById ? windowById(winId) : null
        if (w && w.path && samePath(w.path, targetPath)) {
          await loadState(winId, targetPath)
        }
      }
      setTip(`已重置「${formatLensTitle(cleanLens)}」当前目录数据`)
      return res
    } catch (error) {
      setTip(describeError(error))
      return null
    }
  }

  function closeGazettePitch() {
    patch({ prismPitch: Object.assign({}, EMPTY_PITCH_STATE) })
  }

  function openPitchForNotice(targetPath, winId, pitchState) {
    const liveNow = findLiveWindowForPath(targetPath, winId)
    patch({
      prismPitch: Object.assign({}, pitchState, {
        winId: (liveNow && liveNow.id) || winId,
      }),
    })
    Promise.resolve(openFolderInLens(targetPath, 'gazette'))
      .then(() => {
        const liveAfter = findLiveWindowForPath(targetPath, winId)
        const curPitch = getState().prismPitch
        if (
          liveAfter &&
          curPitch &&
          curPitch.open &&
          samePath(curPitch.path, targetPath) &&
          curPitch.winId !== liveAfter.id
        ) {
          patch({ prismPitch: Object.assign({}, curPitch, { winId: liveAfter.id }) })
        }
      })
      .catch(() => {})
  }

  function hasUserNavigatedAwayFromGazette(winId, targetPath) {
    if (!windowById) return false
    const curWin = windowById(winId)
    if (!curWin) return true
    if (curWin.path && !samePath(curWin.path, targetPath)) return true
    if (curWin.prismOpen === false) return true
    if (curWin.prismOpen === true && curWin.prismLens && curWin.prismLens !== 'gazette') return true
    return false
  }

  async function cancelGazetteGenerate(winId, targetPathInput = '') {
    if (disposed || !isEnabled()) return null
    const curProg = getState().prismProgress
    const win = windowById ? windowById(winId) : null
    const targetPath = String(targetPathInput || (curProg && curProg.path) || (win && win.path) || '').trim()
    if (!targetPath) return null
    const prevRunToken = curProg ? curProg.runToken : undefined
    const prevStageLabel = curProg ? curProg.stageLabel : ''
    const prevActiveAction = curProg ? curProg.activeAction : ''
    const revertCancelling = () => {
      const latestProg = getState().prismProgress
      if (
        latestProg &&
        latestProg.open &&
        samePath(latestProg.path, targetPath) &&
        latestProg.runToken === prevRunToken
      ) {
        patch({
          prismProgress: Object.assign({}, latestProg, {
            cancelling: false,
            stageLabel: prevStageLabel || latestProg.stageLabel,
            activeAction: prevActiveAction || latestProg.activeAction,
          }),
        })
      }
    }
    if (curProg && curProg.open && samePath(curProg.path, targetPath)) {
      patch({
        prismProgress: Object.assign({}, curProg, {
          cancelling: true,
          stageLabel: '正在停止当前采编任务…',
          activeAction: '正在中止新闻编辑部会话…',
        }),
      })
    }
    try {
      const res = await rpc('prismConfig', { op: 'cancelGenerate', path: targetPath, lensId: 'gazette' })
      if (!res || !res.ok || res.cancelled === false) {
        revertCancelling()
        setTip((res && res.error) || '当前没有可中止的采编任务')
      } else {
        setTip('已请求停止当前采编任务')
      }
      return res
    } catch (error) {
      revertCancelling()
      setTip(describeError(error))
      return null
    }
  }

  function openGazetteScopePicker(winId, options = {}) {
    if (disposed || !isEnabled()) return null
    const win = windowById ? windowById(winId) : null
    const targetPath = String((options && options.path) || (win && win.path) || '').trim()
    if (!targetPath) return null
    const winState = (currentPrismSlice().byWindow || {})[winId] || {}
    const gz = (winState.data && winState.data.gazette) || {}
    const freshCommits = Array.isArray(options.freshCommits)
      ? options.freshCommits
      : Array.isArray(gz.freshCommits)
        ? gz.freshCommits
        : []
    const gitObj = (winState.data && winState.data.git) || {}
    const gitBranch = String(options.gitBranch || gz.gitBranch || gitObj.branch || '')
    const hasMoreCommits = Boolean(
      options.hasMoreCommits !== undefined
        ? options.hasMoreCommits
        : gz.hasMoreCommits !== undefined
          ? gz.hasMoreCommits
          : gitObj.hasMoreCommits,
    )
    const loadedCommitCount = Math.max(
      freshCommits.length,
      Number(
        options.loadedCommitCount !== undefined
          ? options.loadedCommitCount
          : gz.loadedCommitCount !== undefined
            ? gz.loadedCommitCount
            : gitObj.loadedCommitCount || (Array.isArray(gitObj.commits) ? gitObj.commits.length : 0),
      ) || 0,
    )
    if (freshCommits.length === 0 || options.reprintCurrent === true) {
      return startGazettePitch(winId, options)
    }
    patch({
      prismPitch: {
        open: true,
        phase: 'select-scope',
        loading: false,
        submitting: false,
        loadingMoreCommits: false,
        noFreshMaterial: false,
        reprintCurrent: false,
        winId,
        path: targetPath,
        freshCommits,
        gitBranch,
        hasMoreCommits,
        loadedCommitCount,
        defaultOptions: Object.assign({}, options, { path: targetPath }),
        data: null,
        error: '',
      },
    })
    return { ok: true, phase: 'select-scope' }
  }

  function mergeCommitsByHash(baseList = [], addList = [], hardCap = 200) {
    const out = []
    const seen = new Set()
    for (const item of [].concat(Array.isArray(baseList) ? baseList : [], Array.isArray(addList) ? addList : [])) {
      if (!item || !item.hash) continue
      const key = String(item.hash).trim().toLowerCase()
      if (!key || seen.has(key)) continue
      seen.add(key)
      out.push(item)
      if (out.length >= hardCap) break
    }
    return out
  }

  function mergeTimelineBucketsById(baseBuckets, addBuckets) {
    const keys = PRISM_BUCKET_ORDER
    const base = baseBuckets && typeof baseBuckets === 'object' ? baseBuckets : {}
    const added = addBuckets && typeof addBuckets === 'object' ? addBuckets : {}
    const out = {}
    for (const k of keys) {
      const merged = []
      const seen = new Set()
      for (const item of [].concat(Array.isArray(base[k]) ? base[k] : [], Array.isArray(added[k]) ? added[k] : [])) {
        if (!item) continue
        const id = String(item.id || item.commitHash || '').trim()
        if (id && seen.has(id)) continue
        if (id) seen.add(id)
        merged.push(item)
      }
      merged.sort((a, b) => (Number(b && b.mtimeMs) || 0) - (Number(a && a.mtimeMs) || 0))
      out[k] = merged
    }
    return out
  }

  async function loadMoreGitCommits(winId, targetPath, options = {}) {
    if (disposed || !isEnabled()) return null
    const win = windowById ? windowById(winId) : null
    const dirPath = String(targetPath || (win && win.path) || '').trim()
    if (!dirPath) return null

    const winState = (currentPrismSlice().byWindow || {})[winId] || {}
    if (winState.loadingMoreGit) return null
    const curData = winState.data || null
    const curPitch = getState().prismPitch
    const pitchMatchesInitial = Boolean(
      curPitch && curPitch.open && curPitch.phase === 'select-scope' && samePath(curPitch.path, dirPath),
    )
    if (pitchMatchesInitial && curPitch.loadingMoreCommits) return null

    const curCommits = (curData && curData.git && Array.isArray(curData.git.commits) && curData.git.commits) || []
    const curLoadedCount = Math.max(
      curCommits.length,
      Number(curData && curData.git && curData.git.loadedCommitCount) || 0,
      Number(curData && curData.gazette && curData.gazette.loadedCommitCount) || 0,
      pitchMatchesInitial ? Number(curPitch.loadedCommitCount) || 0 : 0,
    )
    const skip =
      options && Number.isFinite(Number(options.skip)) && Number(options.skip) >= 0
        ? Math.floor(Number(options.skip))
        : curLoadedCount
    const limit =
      options && Number.isFinite(Number(options.limit)) && Number(options.limit) > 0
        ? Math.floor(Number(options.limit))
        : 20

    if (winId) setWindowPrismDataIfMatching(winId, dirPath, { loadingMoreGit: true })
    if (pitchMatchesInitial) {
      patch({ prismPitch: Object.assign({}, curPitch, { loadingMoreCommits: true }) })
    }

    const clearLoadingFlags = () => {
      if (winId) setWindowPrismDataIfMatching(winId, dirPath, { loadingMoreGit: false })
      const latestPitch = getState().prismPitch
      if (latestPitch && latestPitch.open && latestPitch.phase === 'select-scope' && samePath(latestPitch.path, dirPath)) {
        patch({ prismPitch: Object.assign({}, latestPitch, { loadingMoreCommits: false }) })
      }
    }

    try {
      const res = await rpc('prismConfig', {
        op: 'loadMoreGitCommits',
        path: dirPath,
        skip,
        limit,
      })
      if (disposed) return null
      if (!res || !res.ok) {
        clearLoadingFlags()
        setTip((res && res.error) || '加载更早 Git 提交失败')
        return res || null
      }

      const incomingCommits = Array.isArray(res.commits) ? res.commits : []
      const incomingFresh = Array.isArray(res.freshCommits) ? res.freshCommits : []
      const latestWinState = (currentPrismSlice().byWindow || {})[winId] || {}
      const latestData = latestWinState.data || null
      const latestDataPath = latestData ? latestData.rootPath || latestData.pathKey || '' : ''

      if (winId && latestData && (!latestDataPath || samePath(latestDataPath, dirPath))) {
        const nextCommits = mergeCommitsByHash(latestData.git && latestData.git.commits, incomingCommits, 200)
        const nextLoadedCount = Math.max(nextCommits.length, Number(res.loadedCommitCount) || 0)
        const nextHasMore = Boolean(res.hasMoreCommits) && nextLoadedCount < 200
        const nextGit = Object.assign({}, latestData.git || { present: true }, {
          commits: nextCommits,
          loadedCommitCount: nextLoadedCount,
          hasMoreCommits: nextHasMore,
        })
        const nextBuckets = mergeTimelineBucketsById(latestData.timelineBuckets, res.timelineBuckets)
        const nextGazette =
          latestData.gazette && typeof latestData.gazette === 'object'
            ? Object.assign({}, latestData.gazette, {
                freshCommits: mergeCommitsByHash(latestData.gazette.freshCommits, incomingFresh, 200),
                loadedCommitCount: nextLoadedCount,
                hasMoreCommits: nextHasMore,
              })
            : latestData.gazette
        const nextData = Object.assign({}, latestData, {
          git: nextGit,
          timelineBuckets: nextBuckets,
          ...(nextGazette ? { gazette: nextGazette } : {}),
        })
        setWindowPrismDataIfMatching(winId, dirPath, { loadingMoreGit: false, data: nextData })
      } else if (winId) {
        setWindowPrismDataIfMatching(winId, dirPath, { loadingMoreGit: false })
      }

      const latestPitch = getState().prismPitch
      if (latestPitch && latestPitch.open && latestPitch.phase === 'select-scope' && samePath(latestPitch.path, dirPath)) {
        const nextFresh = mergeCommitsByHash(latestPitch.freshCommits, incomingFresh, 200)
        const nextLoaded = Math.max(nextFresh.length, Number(res.loadedCommitCount) || 0)
        const nextMore = Boolean(res.hasMoreCommits) && nextLoaded < 200
        patch({
          prismPitch: Object.assign({}, latestPitch, {
            freshCommits: nextFresh,
            loadedCommitCount: nextLoaded,
            hasMoreCommits: nextMore,
            loadingMoreCommits: false,
          }),
        })
        if (incomingCommits.length > 0 && incomingFresh.length === 0) {
          setTip(`已扫描 ${incomingCommits.length} 条更早提交，均已由往期报道覆盖`)
        }
      }

      return res
    } catch (error) {
      clearLoadingFlags()
      setTip(describeError(error))
      return null
    }
  }

  function handleGazettePitchOutcome(winId, targetPath, res, options = {}, { samePathAlreadyActive = false } = {}) {
    if (res && res.errorCode === 'already-running') {
      if (!samePathAlreadyActive) {
        setWindowPrismDataIfMatching(winId, targetPath, { generating: false })
      }
      setTip(res.error || '当前目录已有正在进行的专属报道采编任务')
      return res
    }
    setWindowPrismDataIfMatching(winId, targetPath, { generating: false })
    if (res && res.errorCode === 'cancelled') {
      setTip('已停止选题侦察')
      return res
    }
    const navigatedAway = hasUserNavigatedAwayFromGazette(winId, targetPath)
    if (!res || !res.ok) {
      const isZeroFresh = Boolean(res && res.errorCode === 'no-fresh-material')
      const errMsg = (res && res.error) || (isZeroFresh ? '自上期出刊以来暂无新改动素材' : '专属报道选题侦察失败')
      const errorPitchState = {
        open: true,
        loading: false,
        submitting: false,
        noFreshMaterial: isZeroFresh,
        reprintCurrent: options.reprintCurrent === true,
        winId,
        path: targetPath,
        data: res || null,
        error: errMsg,
      }
      if (isZeroFresh) {
        if (navigatedAway && onGazetteNotify) {
          onGazetteNotify({
            kind: 'gazette-pitch-empty',
            icon: '🗞️',
            label: `《${baseName(targetPath)}》暂无新素材`,
            detailText: errMsg,
            actionHint: '点击查看或重排当前期',
            status: 'info',
            autoDismissMs: 8000,
            path: targetPath,
            winId,
            onClick: () => openPitchForNotice(targetPath, winId, errorPitchState),
          })
        } else {
          patch({ prismPitch: errorPitchState })
          setTip(errMsg)
        }
      } else {
        setWindowPrismDataIfMatching(winId, targetPath, { generateError: errMsg })
        setTip(errMsg)
      }
      return res
    }
    const readyPitchState = {
      open: true,
      loading: false,
      submitting: false,
      noFreshMaterial: false,
      reprintCurrent: Boolean(res.reprintCurrent || options.reprintCurrent === true),
      winId,
      path: targetPath,
      data: res,
      error: '',
    }
    if (navigatedAway && onGazetteNotify) {
      const topicCount = Array.isArray(res.topics) ? res.topics.length : 0
      onGazetteNotify({
        kind: 'gazette-pitch-ready',
        icon: '🗞️',
        label: `《${baseName(targetPath)}》选题侦察已就绪`,
        detailText: `主编共拟定 ${topicCount} 篇选题，点击进入定稿台审定`,
        actionHint: '点击审定选题',
        status: 'done',
        autoDismissMs: 12000,
        path: targetPath,
        winId,
        onClick: () => openPitchForNotice(targetPath, winId, readyPitchState),
      })
    } else {
      patch({ prismPitch: readyPitchState })
    }
    return res
  }

  async function reloadLiveGazetteWindows(targetPath, winId, { clearGenerating = false } = {}) {
    const matchingWins = findLiveWindowsForPath(targetPath, winId)
    if (matchingWins.length > 0) {
      if (clearGenerating) {
        for (const mw of matchingWins) {
          setWindowPrismData(mw.id, { generating: false, generateError: '' })
        }
      }
      for (const mw of matchingWins) {
        await loadState(mw.id, targetPath, { skipReattach: true }).catch(() => {})
      }
    } else if (!windowById && winId) {
      if (clearGenerating) {
        setWindowPrismData(winId, { generating: false, generateError: '' })
      }
      await loadState(winId, targetPath, { skipReattach: true }).catch(() => {})
    }
  }

  async function handleGazettePublishOutcome(
    winId,
    targetPath,
    res,
    { closePitchOnSuccess = false, samePathAlreadyActive = false } = {},
  ) {
    if (res && res.errorCode === 'already-running') {
      if (!samePathAlreadyActive) {
        setWindowPrismDataIfMatching(winId, targetPath, { generating: false })
      }
      setTip(res.error || '当前目录已有正在进行的专属报道采编任务')
      return res
    }
    if (res && res.errorCode === 'cancelled') {
      setWindowPrismDataIfMatching(winId, targetPath, { generating: false, generateError: '' })
      await reloadLiveGazetteWindows(targetPath, winId, { clearGenerating: true })
      setTip('已停止当前专属报道采编')
      return res
    }
    if (!res || !res.ok) {
      const errMsg = (res && res.error) || '专属报道生成失败'
      setWindowPrismDataIfMatching(winId, targetPath, { generating: false, generateError: errMsg })
      if (res && res.errorCode === 'no-fresh-material') {
        const navigatedAway = hasUserNavigatedAwayFromGazette(winId, targetPath)
        const emptyPitchState = {
          open: true,
          loading: false,
          submitting: false,
          noFreshMaterial: true,
          winId,
          path: targetPath,
          data: res,
          error: errMsg,
        }
        if (navigatedAway && onGazetteNotify) {
          onGazetteNotify({
            kind: 'gazette-pitch-empty',
            icon: '🗞️',
            label: `《${baseName(targetPath)}》暂无新素材`,
            detailText: errMsg,
            actionHint: '点击查看或重排当前期',
            status: 'info',
            autoDismissMs: 8000,
            path: targetPath,
            winId,
            onClick: () => openPitchForNotice(targetPath, winId, emptyPitchState),
          })
        } else {
          patch({ prismPitch: emptyPitchState })
          setTip(errMsg)
        }
      } else {
        setTip(errMsg)
      }
      return res
    }
    if (closePitchOnSuccess) {
      closeGazettePitch()
    }
    syncGlobalCatalogsFromResponse(res)
    await reloadLiveGazetteWindows(targetPath, winId, { clearGenerating: true })
    const firstIssue = (Array.isArray(res.issues) && res.issues[0]) || res.currentIssue || null
    const issueLabel = (firstIssue && firstIssue.issueLabel) || '最新一期'
    const masthead =
      (firstIssue && firstIssue.payload && firstIssue.payload.mastheadTitle) || `《${baseName(targetPath)} 专刊》`
    const leadHeadline =
      (firstIssue && firstIssue.payload && firstIssue.payload.leadStory && firstIssue.payload.leadStory.headline) || ''
    const partialLabel = res.cancelledPartial
      ? '正刊已发行（增刊因用户中止未印制）'
      : res.partialFailure
        ? '正刊已发行（部分增刊未印制完成）'
        : ''
    if (onGazetteNotify) {
      onGazetteNotify({
        kind: 'gazette-published',
        icon: '🗞️',
        label: `${issueLabel} ${masthead} 已发行`,
        detailText: partialLabel || leadHeadline || '专属报道已定稿出刊',
        actionHint: '点击阅读本期',
        status: 'done',
        autoDismissMs: 12000,
        persistInCenter: true,
        issueId: (firstIssue && firstIssue.id) || '',
        issueLabel,
        masthead,
        leadHeadline,
        path: targetPath,
        winId,
        onClick: () => {
          openFolderInLens(targetPath, 'gazette').catch(() => {})
        },
      })
    } else {
      setTip(partialLabel || '专属报道已发行')
    }
    return res
  }

  function attachAsyncGazettePoller({
    winId,
    targetPath,
    runId,
    runToken,
    mode = 'publish',
    startedAt = Date.now(),
    options = {},
    closePitchOnSuccess = false,
    initialProgress = null,
  }) {
    if (disposed || !runId) return null
    if (activeGazetteRuns.has(runId)) return activeGazetteRuns.get(runId)

    let stopped = false
    let pollTimer = null
    let consecutiveErrors = 0
    let lastSeenStorySeq = Array.isArray(initialProgress && initialProgress.completedStoryEvents)
      ? initialProgress.completedStoryEvents.reduce((maxSeq, ev) => Math.max(maxSeq, Number(ev && ev.seq) || 0), 0)
      : 0

    const cleanup = () => {
      stopped = true
      if (pollTimer) {
        clearTimeout(pollTimer)
        activeTimeoutTimers.delete(pollTimer)
        pollTimer = null
      }
      activeGazetteRuns.delete(runId)
    }

    const clearProgressIfOwned = () => {
      const cur = getState().prismProgress
      if (cur && (cur.runToken === runToken || (runId && cur.runId === runId))) {
        patch({ prismProgress: null })
      }
    }

    const scheduleNext = (delayMs = gazettePollMs) => {
      if (disposed || stopped) return
      pollTimer = setTimeout(() => {
        activeTimeoutTimers.delete(pollTimer)
        pollTimer = null
        pollOnce()
      }, delayMs)
      if (pollTimer && typeof pollTimer.unref === 'function') pollTimer.unref()
      activeTimeoutTimers.add(pollTimer)
    }

    const handleCompletedStoryEvents = (events) => {
      if (!Array.isArray(events) || events.length === 0) return
      const fresh = events
        .filter((ev) => ev && Number(ev.seq) > lastSeenStorySeq)
        .sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0))
      if (fresh.length === 0) return
      lastSeenStorySeq = Number(fresh[fresh.length - 1].seq) || lastSeenStorySeq
      const latestEv = fresh[fresh.length - 1]
      reloadLiveGazetteWindows(targetPath, winId).catch(() => {})
      if (onGazetteNotify && mode !== 'pitch') {
        const titleText = latestEv.headline || latestEv.title || '新报道'
        const countText =
          Number(latestEv.totalCount) > 1
            ? `（已完成 ${latestEv.completedCount}/${latestEv.totalCount} 篇，其余并行采编中）`
            : ''
        onGazetteNotify({
          kind: 'gazette-story-done',
          icon: '🗞️',
          label: `${latestEv.slotLabel || '报道'} 已出稿`,
          detailText: `《${titleText}》${countText}`,
          actionHint: '点击先读',
          status: 'done',
          autoDismissMs: 5000,
          persistInCenter: false,
          replaceKey: `gazette-story:${normalizePrismClientKey(targetPath)}`,
          path: targetPath,
          winId,
          onClick: () => {
            openFolderInLens(targetPath, 'gazette').catch(() => {})
          },
        })
      }
    }

    const pollOnce = async () => {
      if (disposed || stopped) return
      let statusRes = null
      try {
        statusRes = await rpc('prismConfig', {
          op: 'generateStatus',
          path: targetPath,
          lensId: 'gazette',
          runId,
        })
      } catch (err) {
        if (disposed || stopped) return
        consecutiveErrors += 1
        if (consecutiveErrors >= maxGazettePollErrors) {
          cleanup()
          clearProgressIfOwned()
          const errMsg = `专属报道进度同步中断：${describeError(err)}`
          setWindowPrismDataIfMatching(winId, targetPath, { generating: false, generateError: errMsg })
          setTip(errMsg)
          return
        }
        scheduleNext(Math.min(gazettePollMs * 2, 3000))
        return
      }
      if (disposed || stopped) return
      if (!statusRes || !statusRes.ok) {
        consecutiveErrors += 1
        if (consecutiveErrors >= maxGazettePollErrors) {
          cleanup()
          clearProgressIfOwned()
          const errMsg = (statusRes && statusRes.error) || '专属报道状态查询失败'
          setWindowPrismDataIfMatching(winId, targetPath, { generating: false, generateError: errMsg })
          setTip(errMsg)
          return
        }
        scheduleNext(Math.min(gazettePollMs * 2, 3000))
        return
      }
      consecutiveErrors = 0

      if (statusRes.active && statusRes.progress) {
        const cur = getState().prismProgress
        const owned = cur && (cur.runToken === runToken || (runId && cur.runId === runId))
        if (owned && cur.open && cur.status !== 'done') {
          patch({
            prismProgress: Object.assign({}, cur, statusRes.progress, {
              runToken,
              runId,
              open: true,
              lensId: 'gazette',
              mode: statusRes.progress.mode || mode,
              cancellable: true,
              cancelling: Boolean(cur.cancelling || statusRes.progress.cancelling),
              status: statusRes.progress.status || 'running',
              minimized: Boolean(cur.minimized),
              winId: cur.winId || winId,
              path: targetPath,
              startedAt: cur.startedAt || statusRes.progress.startedAt || startedAt,
            }),
          })
        }
        handleCompletedStoryEvents(statusRes.progress.completedStoryEvents)
        scheduleNext(gazettePollMs)
        return
      }

      // Terminal state reached: settle outcome then release prismProgress cleanly.
      cleanup()
      if (statusRes.result) {
        if (mode === 'pitch') {
          handleGazettePitchOutcome(winId, targetPath, statusRes.result, options)
        } else {
          await handleGazettePublishOutcome(winId, targetPath, statusRes.result, { closePitchOnSuccess })
        }
      } else {
        setWindowPrismDataIfMatching(winId, targetPath, { generating: false })
        await reloadLiveGazetteWindows(targetPath, winId, { clearGenerating: true })
      }
      clearProgressIfOwned()
    }

    const handle = { runId, runToken, targetPath, mode, stop: cleanup }
    activeGazetteRuns.set(runId, handle)
    scheduleNext(gazettePollMs)
    return handle
  }

  function reattachActiveGazetteRun(winId, targetPath, activeRun) {
    if (disposed || !activeRun || !activeRun.runId) return null
    const runId = String(activeRun.runId)
    if (activeGazetteRuns.has(runId)) {
      setWindowPrismDataIfMatching(winId, targetPath, { generating: true, generateError: '' })
      return activeGazetteRuns.get(runId)
    }
    const existingProg = getState().prismProgress
    const prevMinimized = Boolean(
      existingProg &&
        existingProg.open &&
        existingProg.lensId === 'gazette' &&
        samePath(existingProg.path, targetPath) &&
        existingProg.minimized,
    )
    const runToken = nextRunToken()
    const startedAt = Number(activeRun.startedAt) || Date.now()
    const mode = String(activeRun.mode || 'publish')
    setWindowPrismDataIfMatching(winId, targetPath, { generating: true, generateError: '' })
    patch({
      prismProgress: Object.assign({}, activeRun, {
        runToken,
        runId,
        open: true,
        minimized: prevMinimized,
        status: activeRun.status || 'running',
        lensId: 'gazette',
        mode,
        cancellable: true,
        cancelling: Boolean(activeRun.cancelling),
        winId,
        path: targetPath,
        startedAt,
      }),
    })
    return attachAsyncGazettePoller({
      winId,
      targetPath,
      runId,
      runToken,
      mode,
      startedAt,
      options: {},
      closePitchOnSuccess: mode === 'publish',
      initialProgress: activeRun,
    })
  }

  async function startGazettePitch(winId, options = {}) {
    if (disposed || !isEnabled()) return null
    const win = windowById ? windowById(winId) : null
    const targetPath = String((options && options.path) || (win && win.path) || '').trim()
    if (!targetPath) return null
    const curPitch = getState().prismPitch
    if (curPitch && curPitch.open && curPitch.phase === 'select-scope') {
      closeGazettePitch()
    }
    const existingProg = getState().prismProgress
    const samePathAlreadyActive = Boolean(
      existingProg &&
        existingProg.open &&
        existingProg.lensId === 'gazette' &&
        existingProg.status !== 'done' &&
        samePath(existingProg.path, targetPath),
    )
    let runToken = ''
    let timer = null
    let startedAt = Date.now()
    let handedOffToPoller = false
    if (!samePathAlreadyActive) {
      if (doneHoldTimer) {
        clearTimeout(doneHoldTimer)
        activeProgressTimers.delete(doneHoldTimer)
        doneHoldTimer = null
      }
      runToken = nextRunToken()
      startedAt = Date.now()
      setWindowPrismDataIfMatching(winId, targetPath, { generating: true, generateError: '' })
      const initialProgress = {
        runToken,
        runId: '',
        open: true,
        minimized: false,
        status: 'running',
        lensId: 'gazette',
        mode: 'pitch',
        cancellable: true,
        cancelling: false,
        winId,
        path: targetPath,
        startedAt,
        percent: 16,
        stage: 'scout',
        stageLabel: '🕵️ 主编正在侦察目录线索…',
        channel: '',
        model: '',
        baseCacheHit: false,
        gitCommitsCount: 0,
        totalFiles: 0,
        completedFiles: 0,
        activeFile: null,
        activeAction: '正在只读分析新鲜文件与 Git 历史，筛选高价值选题…',
        activeTool: 'gazette-scout',
        outputChars: 0,
        chunks: 0,
        storyStatuses: [],
        files: [],
        toolCalls: [],
      }
      patch({ prismProgress: initialProgress })
      let pollBusy = false
      timer = setInterval(() => {
        if (disposed || pollBusy || handedOffToPoller) return
        pollBusy = true
        rpc('prismConfig', { op: 'generateStatus', path: targetPath, lensId: 'gazette' })
          .then((statusRes) => {
            if (disposed || handedOffToPoller || !statusRes || !statusRes.ok || !statusRes.active || !statusRes.progress)
              return
            const cur = getState().prismProgress
            if (!cur || !cur.open || cur.runToken !== runToken || cur.status === 'done') return
            patch({
              prismProgress: Object.assign({}, cur, statusRes.progress, {
                runToken,
                open: true,
                lensId: 'gazette',
                cancellable: true,
                cancelling: Boolean(cur.cancelling || statusRes.progress.cancelling),
                status: statusRes.progress.status || 'running',
                minimized: Boolean(cur.minimized),
                winId,
                path: targetPath,
                startedAt: cur.startedAt || statusRes.progress.startedAt || startedAt,
              }),
            })
          })
          .catch(() => {})
          .finally(() => {
            pollBusy = false
          })
      }, 450)
      if (timer && typeof timer.unref === 'function') timer.unref()
      activeProgressTimers.add(timer)
    }

    try {
      const res = await rpc('prismGenerate', {
        lensId: 'gazette',
        mode: 'pitch',
        async: true,
        path: targetPath,
        excludedPaths: options.excludedPaths,
        includeGit: options.includeGit,
        selectionMode: options.selectionMode,
        selectedCommits: Array.isArray(options.selectedCommits) ? options.selectedCommits : undefined,
        narrativeStance: options.narrativeStance,
        toneStyle: options.toneStyle,
        ...(typeof options.allowInteractiveWidgets === 'boolean'
          ? { allowInteractiveWidgets: options.allowInteractiveWidgets }
          : {}),
        extraTopicTip: options.extraTopicTip,
        reprintCurrent: options.reprintCurrent === true,
        modelSpec: options.modelSpec,
      })
      if (res && res.ok && res.accepted === true && res.runId) {
        handedOffToPoller = true
        const cur = getState().prismProgress
        if (cur && cur.runToken === runToken) {
          patch({
            prismProgress: Object.assign({}, cur, res.progress || {}, {
              runToken,
              runId: res.runId,
              open: true,
              lensId: 'gazette',
              mode: 'pitch',
              cancellable: true,
              minimized: Boolean(cur.minimized),
              winId,
              path: targetPath,
              startedAt: cur.startedAt || startedAt,
            }),
          })
        }
        attachAsyncGazettePoller({
          winId,
          targetPath,
          runId: String(res.runId),
          runToken,
          mode: 'pitch',
          startedAt,
          options,
          initialProgress: res.progress || null,
        })
        return res
      }
      return handleGazettePitchOutcome(winId, targetPath, res, options, { samePathAlreadyActive })
    } catch (error) {
      const errMsg = describeError(error)
      if (!samePathAlreadyActive) {
        setWindowPrismDataIfMatching(winId, targetPath, { generating: false, generateError: errMsg })
      }
      setTip(errMsg)
      return null
    } finally {
      if (timer) {
        clearInterval(timer)
        activeProgressTimers.delete(timer)
      }
      if (!handedOffToPoller && runToken) {
        const cur = getState().prismProgress
        if (cur && cur.runToken === runToken) {
          patch({ prismProgress: null })
        }
      }
    }
  }

  async function runGazettePublishFlow(winId, targetPath, generatePayload, { closePitchOnSuccess = false } = {}) {
    const existingProg = getState().prismProgress
    const samePathAlreadyActive = Boolean(
      existingProg &&
        existingProg.open &&
        existingProg.lensId === 'gazette' &&
        existingProg.status !== 'done' &&
        samePath(existingProg.path, targetPath),
    )
    const mode = String((generatePayload && generatePayload.mode) || 'publish')
    let runToken = ''
    let timer = null
    let startedAt = Date.now()
    let handedOffToPoller = false
    if (!samePathAlreadyActive) {
      if (doneHoldTimer) {
        clearTimeout(doneHoldTimer)
        activeProgressTimers.delete(doneHoldTimer)
        doneHoldTimer = null
      }
      runToken = nextRunToken()
      startedAt = Date.now()
      setWindowPrismDataIfMatching(winId, targetPath, { generating: true, generateError: '' })
      const initialProgress = {
        runToken,
        runId: '',
        open: true,
        minimized: false,
        status: 'running',
        lensId: 'gazette',
        mode,
        cancellable: true,
        cancelling: false,
        winId,
        path: targetPath,
        startedAt,
        percent: 12,
        stage: 'reporting',
        stageLabel: '🕵️ 新闻编辑部正在采风与并行撰稿…',
        channel: '',
        model: '',
        baseCacheHit: false,
        gitCommitsCount: 0,
        totalFiles: 0,
        completedFiles: 0,
        activeFile: null,
        activeAction: '记者正在深度查证素材，随后将并行撰稿并送主编终审…',
        activeTool: 'gazette-newsroom',
        outputChars: 0,
        chunks: 0,
        storyStatuses: [],
        files: [],
        toolCalls: [],
      }
      patch({ prismProgress: initialProgress })
      let pollBusy = false
      timer = setInterval(() => {
        if (disposed || pollBusy || handedOffToPoller) return
        pollBusy = true
        rpc('prismConfig', { op: 'generateStatus', path: targetPath, lensId: 'gazette' })
          .then((statusRes) => {
            if (disposed || handedOffToPoller || !statusRes || !statusRes.ok || !statusRes.active || !statusRes.progress)
              return
            const cur = getState().prismProgress
            if (!cur || !cur.open || cur.runToken !== runToken || cur.status === 'done') return
            patch({
              prismProgress: Object.assign({}, cur, statusRes.progress, {
                runToken,
                open: true,
                lensId: 'gazette',
                cancellable: true,
                cancelling: Boolean(cur.cancelling || statusRes.progress.cancelling),
                status: statusRes.progress.status || 'running',
                minimized: Boolean(cur.minimized),
                winId,
                path: targetPath,
                startedAt: cur.startedAt || statusRes.progress.startedAt || startedAt,
              }),
            })
          })
          .catch(() => {})
          .finally(() => {
            pollBusy = false
          })
      }, 450)
      if (timer && typeof timer.unref === 'function') timer.unref()
      activeProgressTimers.add(timer)
    }
    try {
      const res = await rpc('prismGenerate', Object.assign({}, generatePayload, { async: true }))
      if (res && res.ok && res.accepted === true && res.runId) {
        handedOffToPoller = true
        const cur = getState().prismProgress
        if (cur && cur.runToken === runToken) {
          patch({
            prismProgress: Object.assign({}, cur, res.progress || {}, {
              runToken,
              runId: res.runId,
              open: true,
              lensId: 'gazette',
              mode,
              cancellable: true,
              minimized: Boolean(cur.minimized),
              winId,
              path: targetPath,
              startedAt: cur.startedAt || startedAt,
            }),
          })
        }
        attachAsyncGazettePoller({
          winId,
          targetPath,
          runId: String(res.runId),
          runToken,
          mode,
          startedAt,
          closePitchOnSuccess,
          initialProgress: res.progress || null,
        })
        return res
      }
      return await handleGazettePublishOutcome(winId, targetPath, res, {
        closePitchOnSuccess,
        samePathAlreadyActive,
      })
    } catch (error) {
      const errMsg = describeError(error)
      if (!samePathAlreadyActive) {
        setWindowPrismDataIfMatching(winId, targetPath, { generating: false, generateError: errMsg })
      }
      setTip(errMsg)
      return null
    } finally {
      if (timer) {
        clearInterval(timer)
        activeProgressTimers.delete(timer)
      }
      if (!handedOffToPoller && runToken) {
        const cur = getState().prismProgress
        if (cur && cur.runToken === runToken) {
          patch({ prismProgress: null })
        }
      }
    }
  }

  async function confirmGazettePublish(winId, payload = {}) {
    if (disposed || !isEnabled()) return null
    const win = windowById ? windowById(winId) : null
    const targetPath = String((payload && payload.path) || (win && win.path) || '').trim()
    if (!targetPath) return null
    // Immediately close Pitch Sign-Off modal so user can keep working freely while newsroom runs in background
    closeGazettePitch()
    try {
      if (Array.isArray(payload.trackedPaths)) {
        await rpc('prismConfig', {
          op: 'saveGazetteEditorial',
          path: targetPath,
          editorial: { trackedPaths: payload.trackedPaths },
        }).catch(() => null)
      }
      return await runGazettePublishFlow(
        winId,
        targetPath,
        {
          lensId: 'gazette',
          mode: 'publish',
          path: targetPath,
          mastheadTitle: payload.mastheadTitle,
          narrativeStance: payload.narrativeStance,
          toneStyle: payload.toneStyle,
          ...(typeof payload.allowInteractiveWidgets === 'boolean'
            ? { allowInteractiveWidgets: payload.allowInteractiveWidgets }
            : {}),
          approvedTopics: Array.isArray(payload.approvedTopics) ? payload.approvedTopics : [],
          selectionMode: payload.selectionMode,
          selectedCommits: Array.isArray(payload.selectedCommits) ? payload.selectedCommits : undefined,
          briefCandidates: Array.isArray(payload.briefCandidates) ? payload.briefCandidates : undefined,
          splitSupplements: Boolean(payload.splitSupplements),
          reprintCurrent: Boolean(payload.reprintCurrent),
          modelSpec: payload.modelSpec,
        },
        { closePitchOnSuccess: true },
      )
    } catch (error) {
      setTip(describeError(error))
      return null
    }
  }

  async function fastPublishGazette(winId, options = {}) {
    if (disposed || !isEnabled()) return null
    const win = windowById ? windowById(winId) : null
    const targetPath = String((options && options.path) || (win && win.path) || '').trim()
    if (!targetPath) return null
    return runGazettePublishFlow(winId, targetPath, {
      lensId: 'gazette',
      mode: 'fast-publish',
      path: targetPath,
      selectionMode: options.selectionMode,
      selectedCommits: Array.isArray(options.selectedCommits) ? options.selectedCommits : undefined,
      mastheadTitle: options.mastheadTitle,
      narrativeStance: options.narrativeStance,
      toneStyle: options.toneStyle,
      ...(typeof options.allowInteractiveWidgets === 'boolean'
        ? { allowInteractiveWidgets: options.allowInteractiveWidgets }
        : {}),
      extraTopicTip: options.extraTopicTip,
      reprintCurrent: options.reprintCurrent === true,
      modelSpec: options.modelSpec,
    })
  }

  async function selectGazetteIssue(winId, targetPath, issueId) {
    if (disposed || !isEnabled() || !targetPath || !issueId) return null
    try {
      const res = await rpc('prismConfig', { op: 'selectGazetteIssue', path: targetPath, issueId })
      if (res && res.ok && res.issue) {
        const curWinState = (currentPrismSlice().byWindow || {})[winId] || {}
        const curData = curWinState.data || null
        if (curData) {
          const prevGazette = (curData && curData.gazette) || {}
          setWindowPrismData(winId, {
            data: Object.assign({}, curData, {
              gazette: Object.assign({}, prevGazette, {
                currentIssue: res.issue,
                ...(Array.isArray(res.issuesList) ? { issuesList: res.issuesList } : {}),
              }),
            }),
          })
        }
      }
      return res
    } catch (error) {
      setTip(describeError(error))
      return null
    }
  }

  async function saveGazetteEditorial(winId, targetPath, editorialPatch = {}) {
    if (disposed || !isEnabled() || !targetPath) return null
    try {
      const res = await rpc('prismConfig', {
        op: 'saveGazetteEditorial',
        path: targetPath,
        editorial: editorialPatch,
      })
      if (res && res.ok) {
        patchPrismSlice({
          ...(Array.isArray(res.configuredPathKeys) ? { configuredPathKeys: res.configuredPathKeys } : {}),
          ...(res.appliedLensesByPathKey && typeof res.appliedLensesByPathKey === 'object'
            ? { appliedLensesByPathKey: res.appliedLensesByPathKey }
            : {}),
        })
        if (winId) {
          const curWinState = (currentPrismSlice().byWindow || {})[winId] || {}
          const curData = curWinState.data || null
          if (curData && res.editorialConfig) {
            const prevGazette = (curData && curData.gazette) || {}
            setWindowPrismData(winId, {
              data: Object.assign({}, curData, {
                gazette: Object.assign({}, prevGazette, { editorialConfig: res.editorialConfig }),
              }),
            })
          }
        }
        const curSettingsModal = getState().prismSettings
        if (curSettingsModal && curSettingsModal.open && samePath(curSettingsModal.path, targetPath) && res.editorialConfig) {
          patch({
            prismSettings: Object.assign({}, curSettingsModal, { gazetteEditorial: res.editorialConfig }),
          })
        }
        setTip('专属报道编辑部配置已保存')
      }
      return res
    } catch (error) {
      setTip(describeError(error))
      return null
    }
  }

  async function loadGazetteFigure({ path: targetPath, relPath, page = 1, region = 'full' } = {}) {
    if (disposed || !isEnabled() || !targetPath || !relPath) return null
    const pageNum = Math.max(1, Math.round(Number(page) || 1))
    const rawRegion = String(region || 'full')
      .trim()
      .toLowerCase()
    const cleanRegion =
      rawRegion === 'top' || rawRegion === 'middle' || rawRegion === 'bottom' ? rawRegion : 'full'
    const key = `${normalizePrismClientKey(targetPath)}|${String(relPath).trim().toLowerCase()}|${pageNum}|${cleanRegion}`
    if (gazetteFigureCache.has(key)) {
      const hit = gazetteFigureCache.get(key)
      gazetteFigureCache.delete(key)
      gazetteFigureCache.set(key, hit)
      return hit
    }
    try {
      const res = await rpc('prismConfig', {
        op: 'renderFigure',
        path: targetPath,
        relPath,
        page: pageNum,
        region: cleanRegion,
      })
      if (res && res.ok && res.dataUrl) {
        gazetteFigureCache.set(key, res)
        while (gazetteFigureCache.size > GAZETTE_FIGURE_CACHE_MAX) {
          const oldestKey = gazetteFigureCache.keys().next().value
          if (oldestKey === undefined) break
          gazetteFigureCache.delete(oldestKey)
        }
      }
      return res
    } catch (error) {
      return { ok: false, error: describeError(error) }
    }
  }

  async function openFolderInLens(targetPath, lensId = 'briefing', options = {}) {
    const cleanLens = String(lensId || 'briefing').trim().toLowerCase() === 'gazette' ? 'gazette' : 'briefing'
    return openFolderInPrism(targetPath, Object.assign({}, options, { lensId: cleanLens }))
  }

  async function openFolderInPrism(targetPath, options = {}) {
    if (disposed || !isEnabled() || !targetPath) return false
    const surfaceId = (options && options.surfaceId) || ''
    const requestedLens = options && options.lensId ? String(options.lensId).trim().toLowerCase() : ''
    const resolveTargetLens = (win) => requestedLens || (win && win.prismLens) || 'briefing'
    const explicitWin =
      (options && options.win) ||
      (surfaceId && surfaceId !== 'desktop' && windowById ? windowById(surfaceId) : null)

    if (explicitWin && explicitWin.id && explicitWin.kind !== 'trash') {
      const targetLens = resolveTargetLens(explicitWin)
      if (samePath(explicitWin.path, targetPath)) {
        patchWindow(explicitWin.id, { prismOpen: true, prismLens: targetLens })
        const res = await loadState(explicitWin.id, targetPath, { recordHistory: 'if-configured', triggerOpen: true })
        const hasAnyPrismState = Boolean(
          res && (res.config || res.cachedBriefing || (res.gazette && res.gazette.hasInitializedGazette)),
        )
        if (targetLens === 'briefing' && res && res.ok && !hasAnyPrismState && !res.blockedReason) {
          await openPreflight(explicitWin.id, {
            path: targetPath,
            initialOnboarding: true,
            reason: '首次为该目录开启棱镜，请确认参与棱镜分析的目录范围。',
          })
        }
        return true
      }
      if (navigateWindow) {
        await navigateWindow(
          explicitWin.id,
          targetPath,
          Object.assign({ forcePrismOpen: true }, requestedLens ? { prismLens: requestedLens } : {}),
        )
        return true
      }
      patchWindow(explicitWin.id, { path: targetPath, prismOpen: true, prismLens: targetLens })
      await loadState(explicitWin.id, targetPath, { recordHistory: 'if-configured', triggerOpen: true })
      return true
    }

    const wins = Array.isArray(getState().windows) ? getState().windows : []
    const existing = wins.find((w) => w && w.kind !== 'trash' && w.path && samePath(w.path, targetPath))
    if (existing) {
      const targetLens = resolveTargetLens(existing)
      if (bringToFront) bringToFront(existing.id)
      patchWindow(existing.id, { prismOpen: true, prismLens: targetLens })
      const res = await loadState(existing.id, targetPath, { recordHistory: 'if-configured', triggerOpen: true })
      const hasAnyPrismState = Boolean(
        res && (res.config || res.cachedBriefing || (res.gazette && res.gazette.hasInitializedGazette)),
      )
      if (targetLens === 'briefing' && res && res.ok && !hasAnyPrismState && !res.blockedReason) {
        await openPreflight(existing.id, {
          path: targetPath,
          initialOnboarding: true,
          reason: '首次为该目录开启棱镜，请确认参与棱镜分析的目录范围。',
        })
      }
      return true
    }
    if (openWindow) {
      openWindow(targetPath, { forcePrismOpen: true, ...(requestedLens ? { prismLens: requestedLens } : {}) })
      return true
    }
    return false
  }

  function openBadgeContextMenu(event, folderEntry, options = {}) {
    if (disposed || !isEnabled() || !folderEntry || !folderEntry.path) return null
    const rect =
      event && event.currentTarget && typeof event.currentTarget.getBoundingClientRect === 'function'
        ? event.currentTarget.getBoundingClientRect()
        : null
    const x =
      event && typeof event.clientX === 'number' && event.clientX > 0
        ? event.clientX
        : rect
          ? Math.round(rect.left)
          : 120
    const y =
      event && typeof event.clientY === 'number' && event.clientY > 0
        ? event.clientY
        : rect
          ? Math.round(rect.bottom + 4)
          : 120
    const surfaceId = (options && options.surfaceId) || ''
    const win =
      (options && options.win) ||
      (surfaceId && surfaceId !== 'desktop' && windowById ? windowById(surfaceId) : null)
    const items = [
      {
        id: 'prism.badge.open',
        label: '在棱镜视图中打开',
        onClick: () => openFolderInPrism(folderEntry.path, { surfaceId, win }),
      },
      {
        id: 'prism.badge.settings',
        label: '当前目录棱镜设置…',
        disabled: Boolean(isDriveRootClientPath(folderEntry.path)),
        onClick: () =>
          openSettingsModal({
            scope: 'folder',
            winId: (win && win.id) || '',
            targetPath: folderEntry.path,
            initialTab: 'runtime',
          }),
      },
    ]
    patch({
      menu: {
        x,
        y,
        targetKind: 'prism-badge',
        surfaceKind: 'folder-badge',
        items,
      },
    })
    return true
  }

  async function clearHistory() {
    if (disposed || !isEnabled()) return []
    try {
      const res = await rpc('prismConfig', { op: 'clearHistory' })
      if (res && res.ok) {
        patchPrismSlice({ history: Array.isArray(res.history) ? res.history : [] })
        setTip('已清空棱镜浏览历史')
        return res.history || []
      }
      return []
    } catch (error) {
      setTip(describeError(error))
      return []
    }
  }

  function buildToggleContextMenuItems(winId, historyList) {
    const win = windowById ? windowById(winId) : null
    const items = (Array.isArray(historyList) ? historyList : []).slice(0, 10)
    const activeKey = win && win.prismOpen ? normalizePrismClientKey(win.path) : ''
    const historyChildren =
      items.length > 0
        ? items
            .map((item, idx) => ({
              id: `prism.history.${idx}`,
              label: `${baseName(item.rawPath)} — ${item.rawPath}`,
              checked: Boolean(activeKey && item.pathKey === activeKey),
              onClick: () => openHistoryFolder(winId, item.rawPath),
            }))
            .concat([
              { separator: true },
              {
                id: 'prism.history.clear',
                label: '清空浏览历史',
                onClick: () => clearHistory(),
              },
            ])
        : [{ id: 'prism.history.empty', label: '暂无棱镜浏览记录', disabled: true }]

    const inheritedParent =
      win && win.kind !== 'trash' && win.path && !win.prismOpen && !isConfiguredPath(win.path)
        ? findNearestPrismAncestorPath(win.path, currentPrismSlice())
        : ''
    const parentItems = inheritedParent
      ? [
          {
            id: 'prism.open-parent',
            label: `打开上级棱镜「${baseName(inheritedParent)}」`,
            onClick: () => openFolderInPrism(inheritedParent, { win, surfaceId: winId }),
          },
          {
            id: 'prism.parent-settings',
            label: `上级目录「${baseName(inheritedParent)}」棱镜设置…`,
            onClick: () =>
              openSettingsModal({
                scope: 'folder',
                winId,
                targetPath: inheritedParent,
                initialTab: 'runtime',
              }),
          },
          {
            id: 'prism.open-current-sub',
            label: '为当前子目录单独开启棱镜',
            disabled: Boolean(isDriveRootClientPath(win.path)),
            onClick: () => togglePrism(winId, { forceCurrentPath: true }),
          },
          { separator: true },
        ]
      : []

    return parentItems.concat([
      {
        id: 'prism.history',
        label: '浏览历史',
        children: historyChildren,
      },
      { separator: true },
      {
        id: 'prism.global-settings',
        label: '打开棱镜全局设置…',
        onClick: () => openGlobalSettings(winId, 'runtime'),
      },
      {
        id: 'prism.folder-settings',
        label: '当前目录棱镜设置…',
        disabled: Boolean(!win || win.kind === 'trash' || !win.path || isDriveRootClientPath(win.path)),
        onClick: () => openSettings(winId, 'runtime'),
      },
    ])
  }

  function openToggleContextMenu(event, winId) {
    if (disposed || !isEnabled()) return null
    const rect =
      event && event.currentTarget && typeof event.currentTarget.getBoundingClientRect === 'function'
        ? event.currentTarget.getBoundingClientRect()
        : null
    const x =
      event && typeof event.clientX === 'number' && event.clientX > 0
        ? event.clientX
        : rect
          ? Math.round(rect.left)
          : 120
    const y =
      event && typeof event.clientY === 'number' && event.clientY > 0
        ? event.clientY
        : rect
          ? Math.round(rect.bottom + 4)
          : 120
    const initialHistory = currentPrismSlice().history || []
    patch({
      menu: {
        x,
        y,
        targetKind: 'prism-toggle',
        surfaceKind: 'window-toolbar',
        items: buildToggleContextMenuItems(winId, initialHistory),
      },
    })
    rpc('prismConfig', { op: 'listHistory', limit: 10 })
      .then((res) => {
        if (disposed || !res || !res.ok || !Array.isArray(res.history)) return
        patchPrismSlice({ history: res.history })
        const curMenu = getState().menu
        if (curMenu && curMenu.targetKind === 'prism-toggle') {
          patch({
            menu: Object.assign({}, curMenu, {
              items: buildToggleContextMenuItems(winId, res.history),
            }),
          })
        }
      })
      .catch(() => {})
    return true
  }

  function dispose() {
    disposed = true
    if (doneHoldTimer) {
      clearTimeout(doneHoldTimer)
      doneHoldTimer = null
    }
    for (const run of Array.from(activeGazetteRuns.values())) {
      if (run && typeof run.stop === 'function') run.stop()
    }
    activeGazetteRuns.clear()
    for (const timer of activeProgressTimers) clearInterval(timer)
    activeProgressTimers.clear()
    for (const timer of activeTimeoutTimers) clearTimeout(timer)
    activeTimeoutTimers.clear()
    gazetteFigureCache.clear()
    inFlightDiffFiles.clear()
  }

  return {
    isEnabled,
    isConfiguredPath,
    clearWindowState,
    loadState,
    syncVisibleWindows,
    togglePrism,
    openPreflight,
    closePreflight,
    minimizeProgress,
    restoreProgress,
    dismissProgress,
    saveLocalOnlyFromPreflight,
    generateBriefing,
    loadMoreGitCommits,
    openGazetteScopePicker,
    startGazettePitch,
    closeGazettePitch,
    confirmGazettePublish,
    cancelGazetteGenerate,
    fastPublishGazette,
    selectGazetteIssue,
    saveGazetteEditorial,
    loadGazetteFigure,
    openSettings,
    openGlobalSettings,
    closeSettings,
    saveGlobalSettings,
    saveFolderConfig,
    resetFolderState,
    resetLensState,
    applyFolderSemantics,
    openFolderInPrism,
    openFolderInLens,
    openBadgeContextMenu,
    openHistoryFolder,
    clearHistory,
    openToggleContextMenu,
    savePreset,
    deletePreset,
    queryUsageLogs,
    loadDiagnostics,
    runDiagnosticsProbe,
    clearDiagnostics,
    openGitDiff,
    loadGitDiffFile,
    loadGitDiffFiles,
    dispose,
  }
}
