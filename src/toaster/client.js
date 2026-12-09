// Client-side Toaster & Dock coordinator (Unified v3 Model):
// RPC sync, active polling, drop dedup confirmation flow, chime & Markdown Toast playback,
// embedded watch-route operations, 4-step wizard + ephemeral test-run lifecycle, and Dock actions.
// Zero module-level mutable state.
import { guard, guardAsync } from '../core/errors.js'
import { folderWatchersForPath, normalizeToasterKey, playToasterChime } from './state.js'

const ACTIVE_POLL_MS = 1000
const BACKGROUND_POLL_MS = 5000

export function createToasterClient(deps) {
  const getState = deps.getState
  const patch = deps.patch
  const rpc = deps.rpc
  const setTip = deps.setTip
  const pushToast = typeof deps.pushToast === 'function' ? deps.pushToast : setTip
  const describeError = deps.describeError
  const refreshPath = deps.refreshPath
  const previewFileInWindow = deps.previewFileInWindow
  const openFileDirectly = deps.openFileDirectly
  const navigateWindow = deps.navigateWindow
  const openWindow = deps.openWindow
  const closeWorkspaceManager = deps.closeWorkspaceManager
  const openHostSession = deps.openHostSession
  const switchWindowSession = deps.switchWindowSession
  const loadSessions = deps.loadSessions
  const loadWorkspaces = deps.loadWorkspaces
  const ensureWorkspaceFor = deps.ensureWorkspaceFor
  const getWindowAiSnapshot = deps.getWindowAiSnapshot
  const hideAiPanel = deps.hideAiPanel
  const folderSessions = deps.folderSessions
  const bringToFront = deps.bringToFront
  const addAiReferences = deps.addAiReferences
  const showAiPanel = deps.showAiPanel
  const focusWindowInput = deps.focusWindowInput
  const drag = deps.drag
  const sessionTransfer = deps.sessionTransfer || null
  const notificationCenter = deps.notificationCenter || null
  const onLocateOutputs = typeof deps.onLocateOutputs === 'function' ? deps.onLocateOutputs : null
  const baseName = deps.baseName
  const dirName = deps.dirName

  let pollTimer = 0
  let pollIntervalMs = 0
  let pollFailureCount = 0
  let pollVisibilityBound = false
  let lastCompletedSeq = -1
  let lastNotificationSeq = -1
  let lastCompletedBatchId = ''
  let lastWorkspaceKey = ''
  let lastWorkspacePath = ''
  let pendingRefresh = null
  let refreshSeq = 0
  let testRunToken = 0
  let testRunStarting = false
  let disposed = false
  const audioCtxRef = { current: null }

  function toasterDisplayMeta(toasterId, fallbackName = '面包机', fallbackIcon = '🍞') {
    const tState = currentToasterState()
    const list = Array.isArray(tState.toasters) ? tState.toasters : Array.isArray(tState.instances) ? tState.instances : []
    const found = list.find((item) => item && String(item.id) === String(toasterId || '')) || null
    return {
      icon: String((found && found.icon) || fallbackIcon || '🍞'),
      name: String((found && found.name) || fallbackName || '面包机'),
    }
  }

  function isEnabled() {
    const info = getState().info
    return Boolean(info && info.toaster === true)
  }

  function currentToasterState() {
    return (
      getState().toaster || {
        loaded: false,
        revision: 0,
        completedSeq: 0,
        notificationSeq: 0,
        templates: [],
        instances: [],
        toasters: [],
        watchers: [],
        placements: { byWorkspace: {}, railPrefs: { columns: 1, collapsed: false, splitRatio: 0.62, soundMuted: false } },
        dock: { global: [], history: [], workspace: [], byWorkspace: {}, workspaceKey: '' },
        batches: [],
        notifications: [],
        promotedSessions: {},
        activeSummary: { totalActive: 0, byToaster: {} },
        testRun: null,
        toastersRoot: '',
      }
    )
  }

  function resolveDockKey(win) {
    if (!win || !win.path) return normalizeToasterKey(lastWorkspaceKey)
    return normalizeToasterKey(win.path)
  }

  function resolveWorkspaceKey(win) {
    if (!win || !win.path) return normalizeToasterKey(lastWorkspaceKey)
    const workspaces = getState().workspaces || []
    const normWin = normalizeToasterKey(win.path)
    let best = ''
    for (const ws of workspaces) {
      if (!ws || !ws.path) continue
      const wsNorm = normalizeToasterKey(ws.path)
      if (!wsNorm) continue
      if (normWin === wsNorm || normWin.startsWith(wsNorm.endsWith('/') ? wsNorm : wsNorm + '/')) {
        if (wsNorm.length > best.length) best = wsNorm
      }
    }
    return best || normWin
  }

  function resolveWorkspacePath(win) {
    if (!win || !win.path) return ''
    const workspaces = getState().workspaces || []
    const normWin = normalizeToasterKey(win.path)
    let best = null
    for (const ws of workspaces) {
      if (!ws || !ws.path) continue
      const wsNorm = normalizeToasterKey(ws.path)
      if (!wsNorm) continue
      if (normWin === wsNorm || normWin.startsWith(wsNorm.endsWith('/') ? wsNorm : wsNorm + '/')) {
        if (!best || wsNorm.length > best.norm.length) best = { path: ws.path, norm: wsNorm }
      }
    }
    return best ? best.path : win.path
  }

  function stopPolling() {
    if (pollTimer) {
      clearTimeout(pollTimer)
      pollTimer = 0
      pollIntervalMs = 0
    }
  }

  function isPollPaused() {
    if (disposed || !isEnabled()) return true
    if (typeof document !== 'undefined' && document.hidden === true) return true
    const s = typeof getState === 'function' ? getState() : null
    if (s && s.active === false) return true
    return false
  }

  function onPollVisibilityChange() {
    if (disposed) return
    if (isPollPaused()) {
      stopPolling()
      return
    }
    const tState = currentToasterState()
    const totalActive = Number(tState.activeSummary && tState.activeSummary.totalActive) || 0
    if (totalActive > 0 || isTestRunActive(tState) || hasBackgroundAutomation(tState)) {
      stopPolling()
      refresh({ workspaceKey: lastWorkspaceKey, incremental: true }).catch(() => {})
    }
  }

  function bindPollVisibility() {
    if (pollVisibilityBound) return
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onPollVisibilityChange)
      pollVisibilityBound = true
    }
  }

  function hasBackgroundAutomation(tState) {
    const list = Array.isArray(tState && (tState.toasters || tState.instances))
      ? tState.toasters || tState.instances
      : []
    return list.some(
      (t) =>
        t &&
        !t.archived &&
        ((Array.isArray(t.watchRoutes) && t.watchRoutes.some((r) => r && !r.hidden && r.enabled && !r.tripped)) ||
          (t.inputMode === 'event' &&
            t.trigger &&
            !t.trigger.paused &&
            (t.trigger.kind === 'interval' || t.trigger.kind === 'daily-open'))),
    )
  }

  function isTestRunActive(tState) {
    const tr = tState && tState.testRun
    return Boolean(tr && (tr.status === 'running' || tr.status === 'pending'))
  }

  function syncPolling(totalActive, tState) {
    bindPollVisibility()
    if (isPollPaused()) {
      stopPolling()
      return
    }
    const desiredMs =
      totalActive > 0 || isTestRunActive(tState)
        ? ACTIVE_POLL_MS
        : hasBackgroundAutomation(tState)
          ? BACKGROUND_POLL_MS
          : 0
    if (desiredMs <= 0) {
      stopPolling()
      return
    }
    const backoffFactor = pollFailureCount > 0 ? Math.min(8, Math.pow(2, pollFailureCount - 1)) : 1
    const effectiveMs = pollFailureCount > 0 ? Math.min(30000, desiredMs * backoffFactor) : desiredMs
    stopPolling()
    pollIntervalMs = effectiveMs
    pollTimer = setTimeout(() => {
      pollTimer = 0
      if (isPollPaused()) return
      refresh({ workspaceKey: lastWorkspaceKey, incremental: true }).catch(() => {})
    }, effectiveMs)
    if (pollTimer && typeof pollTimer.unref === 'function') pollTimer.unref()
  }

  function schedulePollRetry() {
    if (disposed || isPollPaused()) return
    const live = currentToasterState()
    const totalActive = Number(live.activeSummary && live.activeSummary.totalActive) || 0
    pollFailureCount = Math.min(6, pollFailureCount + 1)
    syncPolling(totalActive, live)
  }

  async function refresh(options = {}) {
    if (disposed || !isEnabled()) return null
    const wsKey = options.workspaceKey !== undefined ? normalizeToasterKey(options.workspaceKey) : lastWorkspaceKey
    const wsChanged = wsKey !== lastWorkspaceKey
    if (wsKey) lastWorkspaceKey = wsKey
    if (options.workspacePath) lastWorkspacePath = String(options.workspacePath)
    if (pendingRefresh && !options.force && !wsChanged) return pendingRefresh
    const prev = currentToasterState()
    const sinceRevision = options.incremental && !wsChanged && prev.loaded ? prev.revision : 0

    const mySeq = (refreshSeq += 1)
    const task = rpc('toasterState', { workspaceKey: wsKey, sinceRevision })
      .then((res) => {
        if (disposed || !res || res.disabled) return res
        if (!res.ok) {
          schedulePollRetry()
          return res
        }
        pollFailureCount = 0
        if (mySeq < refreshSeq) return res
        if (res.unchanged) {
          const live = currentToasterState()
          const nextNotif = Number(res.notificationSeq) || 0
          if (lastNotificationSeq >= 0 && nextNotif > lastNotificationSeq) {
            refresh({ workspaceKey: wsKey, force: true }).catch(() => {})
            return res
          }
          syncPolling(Number(live.activeSummary && live.activeSummary.totalActive) || 0, live)
          return res
        }
        const nextSeq = Number(res.completedSeq) || 0
        const nextNotifSeq = Number(res.notificationSeq) || 0
        const muted = Boolean(res.placements && res.placements.railPrefs && res.placements.railPrefs.soundMuted)
        const batchDone = res.lastCompletedBatch && typeof res.lastCompletedBatch === 'object' ? res.lastCompletedBatch : null
        if (lastCompletedSeq < 0 && batchDone && batchDone.batchId) {
          lastCompletedBatchId = String(batchDone.batchId)
        }
        if (lastCompletedSeq >= 0 && nextSeq > lastCompletedSeq) {
          if (!muted) playToasterChime(audioCtxRef)
          if (
            batchDone &&
            batchDone.batchId &&
            String(batchDone.batchId) !== lastCompletedBatchId &&
            batchDone.deliveryMode === 'file' &&
            batchDone.toastEnabled !== false &&
            !batchDone.muted
          ) {
            lastCompletedBatchId = String(batchDone.batchId)
            const outPaths = Array.isArray(batchDone.outputPaths) ? batchDone.outputPaths.filter(Boolean) : []
            const outNames = Array.isArray(batchDone.outputNames) ? batchDone.outputNames.filter(Boolean) : []
            const outDir = String(batchDone.outputDir || (outPaths[0] ? dirName(outPaths[0]) : '') || '')
            const tIcon = String(batchDone.toasterIcon || '🍞')
            const tName = String(batchDone.toasterName || '面包机')
            const detailText =
              outPaths.length > 1
                ? `已产出 ${outPaths.length} 个文件`
                : outPaths.length === 1
                  ? '已产出 1 个文件'
                  : '批次任务已完成'
            const clickHandler =
              onLocateOutputs && outDir
                ? () => {
                    onLocateOutputs(outDir, outPaths)
                  }
                : null
            if (notificationCenter && typeof notificationCenter.showNotice === 'function') {
              notificationCenter.showNotice({
                idPrefix: 'tst',
                kind: 'toasterDone',
                icon: tIcon,
                label: `${tName} · 处理完成`,
                detailText,
                currentName: outNames[0] || '',
                status: 'done',
                autoDismissMs: 6500,
                actionHint: clickHandler ? '点击打开输出文件夹并选中文件 →' : '',
                onClick: clickHandler,
              })
            } else {
              pushToast(detailText + (outNames[0] ? '：' + outNames[0] : ''), {
                title: `${tIcon} ${tName} · 处理完成`,
                level: 'info',
                durationMs: 6500,
                actionHint: clickHandler ? '点击打开输出文件夹并选中文件 →' : '',
                onClick: clickHandler,
              })
            }
          }
        }
        const nextNotifications = Array.isArray(res.notifications) ? res.notifications : []
        const latestLive =
          res.lastLiveNotification && typeof res.lastLiveNotification === 'object'
            ? res.lastLiveNotification
            : nextNotifications[0] || null
        if (
          lastNotificationSeq >= 0 &&
          nextNotifSeq > lastNotificationSeq &&
          latestLive &&
          !(getState() && getState().notifCenterOpen)
        ) {
          const latest = latestLive
          if (latest && latest.toastEnabled !== false && (latest.title || latest.body)) {
            const rawBody = String(latest.body || '').trim()
            const mdBody = rawBody.length > 320 ? rawBody.slice(0, 320).trimEnd() + '…' : rawBody
            const outPaths = (Array.isArray(latest.outputs) ? latest.outputs : [])
              .map((o) => String((o && (o.storedPath || o.path)) || '').trim())
              .filter(Boolean)
            const outDir = outPaths[0] ? dirName(outPaths[0]) : ''
            const locateHandler =
              onLocateOutputs && outDir && outPaths.length > 0
                ? () => {
                    onLocateOutputs(outDir, outPaths)
                  }
                : null
            pushToast(mdBody || latest.title || '', {
              title: `${latest.toasterIcon || '🍞'} ${latest.title || latest.toasterName || '通知'}`,
              markdown: true,
              level: latest.level || 'info',
              durationMs: 6500,
              actionHint: locateHandler ? '点击打开输出文件夹并选中文件 →' : '',
              onClick: locateHandler,
            })
          }
        }
        lastCompletedSeq = nextSeq
        lastNotificationSeq = nextNotifSeq
        const toastersList = Array.isArray(res.toasters)
          ? res.toasters
          : Array.isArray(res.instances)
            ? res.instances
            : []
        const nextToaster = {
          loaded: true,
          revision: Number(res.revision) || 0,
          completedSeq: nextSeq,
          notificationSeq: nextNotifSeq,
          toasters: toastersList,
          templates: toastersList,
          instances: toastersList,
          watchers: Array.isArray(res.watchers) ? res.watchers : [],
          placements: res.placements || prev.placements,
          dock: res.dock || prev.dock,
          batches: Array.isArray(res.batches) ? res.batches : [],
          notifications: nextNotifications,
          promotedSessions:
            res.promotedSessions && typeof res.promotedSessions === 'object' ? res.promotedSessions : {},
          activeSummary: res.activeSummary || { totalActive: 0, byToaster: {} },
          testRun: res.testRun || null,
          toastersRoot: String(res.toastersRoot || prev.toastersRoot || ''),
        }
        patch({ toaster: nextToaster })
        syncPolling(Number(nextToaster.activeSummary && nextToaster.activeSummary.totalActive) || 0, nextToaster)
        return res
      })
      .catch(() => {
        schedulePollRetry()
        return null
      })
      .finally(() => {
        if (pendingRefresh === task) pendingRefresh = null
      })

    pendingRefresh = task
    return task
  }

  async function enqueueInspected(toasterId, inspected, win, dedupAction) {
    const workspacePath = resolveWorkspacePath(win)
    const workspaceKey = resolveWorkspaceKey(win)
    const res = await rpc('toasterEnqueue', {
      toasterId,
      items: inspected.items,
      folderGroups: inspected.folderGroups,
      workspaceKey,
      workspacePath,
      dedupAction,
    })
    if (!res || !res.ok) {
      setTip((res && res.error) || '加入面包机队列失败')
      return res
    }
    const meta = toasterDisplayMeta(toasterId)
    if (res.skippedAll) {
      setTip(`${meta.icon} ${meta.name} · 所有文件均已处理，已全部跳过`)
    } else {
      setTip(`${meta.icon} ${meta.name} · 已开始处理 ${res.enqueuedJobs} 项任务`)
    }
    await refresh({ workspaceKey, force: true })
    return res
  }

  async function handleDropOnToaster(toasterId, rawPaths, win) {
    const paths = Array.isArray(rawPaths) ? rawPaths.filter(Boolean) : []
    if (!toasterId || paths.length === 0) return
    const workspacePath = resolveWorkspacePath(win)
    const workspaceKey = resolveWorkspaceKey(win)
    try {
      const inspected = await rpc('toasterInspectDrop', {
        toasterId,
        paths,
        workspaceKey,
        workspacePath,
      })
      if (!inspected || !inspected.ok) {
        setTip((inspected && inspected.error) || '无法识别拖入的文件')
        return
      }
      if (inspected.totalFiles === 0) {
        setTip('没有符合该面包机文件过滤规则的文件')
        return
      }

      const proceedAfterSize = () => {
        if (inspected.duplicateCount > 0) {
          patch({
            dialog: {
              kind: 'toaster-dedup',
              title: '检测到已处理文件',
              toasterId,
              duplicateCount: inspected.duplicateCount,
              freshCount: inspected.freshCount,
              totalFiles: inspected.totalFiles,
              duplicates: inspected.duplicates,
              onSkip: () => {
                enqueueInspected(toasterId, inspected, win, 'skip').catch((err) => setTip(describeError(err)))
              },
              onReprocess: () => {
                enqueueInspected(toasterId, inspected, win, 'reprocess').catch((err) => setTip(describeError(err)))
              },
            },
          })
          return
        }
        enqueueInspected(toasterId, inspected, win, 'skip').catch((err) => setTip(describeError(err)))
      }

      if (inspected.needsLargeConfirm) {
        patch({
          dialog: {
            kind: 'confirm',
            title: '批量处理确认',
            text: `即将向面包机投入 ${inspected.totalFiles} 个文件，确认开始处理吗？`,
            confirmLabel: '开始处理',
            onConfirm: proceedAfterSize,
          },
        })
        return
      }
      proceedAfterSize()
    } catch (error) {
      setTip(describeError(error))
    }
  }

  async function saveToaster(payload, win) {
    try {
      const wsKey = win ? resolveWorkspaceKey(win) : lastWorkspaceKey
      const res = await rpc('toasterSave', Object.assign({ workspaceKey: wsKey }, payload))
      if (!res || !res.ok) {
        setTip((res && res.error) || '保存面包机失败')
        return res
      }
      await refresh({ workspaceKey: wsKey, force: true })
      return res
    } catch (error) {
      setTip(describeError(error))
      return null
    }
  }

  async function updatePlacement(payload, win) {
    const wsKey = win ? resolveWorkspaceKey(win) : lastWorkspaceKey
    try {
      if (payload && payload.op === 'reorder' && Array.isArray(payload.orderedIds) && payload.orderedIds.length > 0) {
        const orderMap = new Map(payload.orderedIds.map((id, i) => [String(id), i]))
        const prev = currentToasterState()
        const nextToasters = (Array.isArray(prev.toasters) ? prev.toasters : [])
          .map((t, idx) =>
            t
              ? Object.assign({}, t, {
                  order: orderMap.has(t.id) ? orderMap.get(t.id) : payload.orderedIds.length + idx,
                })
              : t,
          )
          .sort((a, b) => (Number(a && a.order) || 0) - (Number(b && b.order) || 0))
        patch({
          toaster: Object.assign({}, prev, {
            toasters: nextToasters,
            templates: nextToasters,
            instances: nextToasters,
          }),
        })
      }
      const res = await rpc('toasterPlace', Object.assign({ workspaceKey: wsKey }, payload))
      if (!res || !res.ok) {
        setTip((res && res.error) || '更新侧栏设置失败')
        if (payload && payload.op === 'reorder') {
          await refresh({ workspaceKey: wsKey, force: true })
        }
        return res
      }
      await refresh({ workspaceKey: wsKey, force: true })
      return res
    } catch (error) {
      setTip(describeError(error))
      if (payload && payload.op === 'reorder') {
        refresh({ workspaceKey: wsKey, force: true }).catch(() => {})
      }
      return null
    }
  }

  async function control(payload, win) {
    try {
      const wsKey = win ? resolveWorkspaceKey(win) : lastWorkspaceKey
      const wsPath = win ? resolveWorkspacePath(win) : ''
      const res = await rpc('toasterControl', Object.assign({ workspaceKey: wsKey, workspacePath: wsPath }, payload))
      if (!res || !res.ok) {
        if (!payload || !payload.silentError) {
          setTip((res && res.error) || '操作失败')
        }
        return res
      }
      if (payload.op === 'stopToaster') setTip('已停止当前队列（已完成产物已保留）')
      else if (payload.op === 'resumeInterrupted') setTip('已恢复 ' + (res.resumed || 0) + ' 个中断任务')
      else if (payload.op === 'runEvent') {
        const meta = toasterDisplayMeta(payload.toasterId)
        setTip(`${meta.icon} ${meta.name} · 已启动后台任务`)
        syncPolling(1, currentToasterState())
      } else if (payload.op === 'pauseSchedule') setTip('已暂停定时自动运行')
      else if (payload.op === 'resumeSchedule') setTip('已恢复定时自动运行')
      else if (payload.op === 'reloadConfigs') {
        const warnCount = Array.isArray(res.warnings) ? res.warnings.length : 0
        setTip(
          `已重扫 ${Number(res.count) || 0} 张面包机配置` +
            (warnCount > 0 ? `（跳过 ${warnCount} 个异常文件）` : ''),
        )
      }
      await refresh({ workspaceKey: wsKey, force: true })
      return res
    } catch (error) {
      if (!payload || !payload.silentError) setTip(describeError(error))
      return null
    }
  }

  async function reloadConfigs(win) {
    return control({ op: 'reloadConfigs' }, win)
  }

  async function startTestRun(draftToaster, paths, win) {
    const myToken = (testRunToken += 1)
    testRunStarting = true
    try {
      const wsKey = win ? resolveWorkspaceKey(win) : lastWorkspaceKey
      const wsPath = win ? resolveWorkspacePath(win) : ''
      if (wsPath) lastWorkspacePath = wsPath
      const res = await rpc('toasterControl', {
        op: 'testRunStart',
        draftToaster,
        paths: Array.isArray(paths) ? paths : [],
        workspaceKey: wsKey,
        workspacePath: wsPath,
      })
      if (disposed || myToken !== testRunToken) {
        if (res && res.ok) {
          Promise.resolve(rpc('toasterControl', { op: 'testRunCleanup' })).catch(() => {})
        }
        return { ok: false, cancelled: true }
      }
      if (!res || !res.ok) {
        setTip((res && res.error) || '试运行启动失败')
        return res
      }
      const prev = currentToasterState()
      const nextToaster = Object.assign({}, prev, { testRun: res.testRun || null })
      patch({ toaster: nextToaster })
      syncPolling(1, nextToaster)
      refresh({ workspaceKey: wsKey, force: true }).catch(() => {})
      return res
    } catch (error) {
      setTip(describeError(error))
      return null
    } finally {
      if (myToken === testRunToken) testRunStarting = false
    }
  }

  async function cleanupTestRun(options = {}) {
    testRunToken += 1
    const wasStarting = testRunStarting
    testRunStarting = false
    const prev = currentToasterState()
    if (!prev.testRun && !wasStarting && !options.force) return { ok: true, skipped: true }
    patch({ toaster: Object.assign({}, prev, { testRun: null }) })
    try {
      const res = await rpc('toasterControl', { op: 'testRunCleanup' })
      refresh({ workspaceKey: lastWorkspaceKey, force: true }).catch(() => {})
      return res
    } catch {
      return null
    }
  }

  async function watchOp(payload, win) {
    try {
      const wsKey = win ? resolveWorkspaceKey(win) : lastWorkspaceKey
      const wsPath = win ? resolveWorkspacePath(win) : ''
      const res = await rpc('toasterWatch', Object.assign({ workspaceKey: wsKey, workspacePath: wsPath }, payload))
      if (!res || !res.ok) {
        if (!payload || !payload.silentError) {
          setTip((res && res.error) || '文件夹监听操作失败')
        }
        return res
      }
      if (payload.op === 'bind') {
        const added = Number(res.backfill && res.backfill.enqueuedJobs) || 0
        setTip(
          payload.watchMode === 'backfill'
            ? `已绑定文件夹监听路由${added > 0 ? '并入队 ' + added + ' 个存量文件' : '（暂无待补跑存量文件）'}`
            : '已绑定文件夹增量监听路由',
        )
      } else if (payload.op === 'updateRoute') {
        setTip('已更新文件夹路径路由')
      } else if (payload.op === 'backfill') {
        const n = Number(res.enqueuedJobs) || 0
        setTip(n > 0 ? `已扫描并补跑 ${n} 个未处理文件` : '目录下没有新的未处理文件')
      } else if (payload.op === 'pause') {
        setTip('已暂停该文件夹监听')
      } else if (payload.op === 'resume') {
        setTip('已恢复该文件夹监听')
      } else if (payload.op === 'unbind' || payload.op === 'removeRoute') {
        setTip('已移除该文件夹监听路由')
      }
      await refresh({ workspaceKey: wsKey, force: true })
      return res
    } catch (error) {
      setTip(describeError(error))
      return null
    }
  }

  async function pickDirectory(options = {}, win) {
    try {
      const opts = options && typeof options === 'object' ? options : {}
      const initialPath = String(opts.initialPath || (win ? resolveWorkspacePath(win) : '') || '').trim()
      const res = await rpc('pickDirectory', {
        title: String(opts.title || '选择文件夹'),
        initialPath,
      })
      if (!res || !res.ok) {
        if (res && res.error) setTip(res.error)
        return res || { ok: false, path: '', error: '无法打开文件夹选择窗口' }
      }
      return res
    } catch (error) {
      const msg = describeError(error)
      setTip(msg)
      return { ok: false, path: '', error: msg }
    }
  }

  function openWatchBindDialog(toasterId, folderPath, win) {
    if (!toasterId || !folderPath) return
    const tState = currentToasterState()
    const list = Array.isArray(tState.toasters) ? tState.toasters : []
    const toaster = list.find((t) => t && t.id === toasterId) || null
    if (!toaster) {
      setTip('未找到指定面包机')
      return
    }
    const folderName = typeof baseName === 'function' ? baseName(folderPath) : folderPath
    const workspacePath =
      (win && resolveWorkspacePath(win)) || (typeof dirName === 'function' ? dirName(folderPath) : '')
    const workspaceKey = win ? resolveWorkspaceKey(win) : normalizeToasterKey(workspacePath)
    const defaultStoreDir = `{{parent_dir}}/${folderName}_${toaster.name || '输出'}`

    patch({
      dialog: {
        kind: 'toaster-watch-bind',
        title: '绑定文件夹路径路由',
        sourceId: toaster.id,
        sourceName: toaster.name || '面包机',
        sourceIcon: toaster.icon || '🍞',
        sourceColor: toaster.color || '#f59e0b',
        folderPath,
        folderName,
        initialOutputMode: 'default',
        initialStoreDir: defaultStoreDir,
        initialTopbarPinned: Boolean(toaster.topbarPinned),
        onPickDirectory: (opts) => pickDirectory(opts, win),
        onSubmit: async ({ outputMode, storeDir, topbarPinned, watchMode }) => {
          const customDir = outputMode === 'custom' || outputMode === 'store' ? String(storeDir || '').trim() : ''
          const res = await watchOp(
            {
              op: 'bind',
              toasterId: toaster.id,
              folderPath,
              workspacePath,
              workspaceKey,
              watchMode: watchMode === 'backfill' ? 'backfill' : 'incremental',
              outputMode: 'store',
              outputDir: customDir,
              storeDir: customDir,
              overrides: {
                outputMode: 'store',
                outputDir: customDir,
                storeDir: customDir,
                topbarPinned: Boolean(topbarPinned),
              },
              silentError: true,
            },
            win,
          )
          return res || { ok: false, error: '绑定文件夹监听路由失败' }
        },
      },
    })
  }

  function runEventToaster(toasterId, win) {
    if (!toasterId) return Promise.resolve(null)
    return control({ op: 'runEvent', toasterId }, win)
  }

  async function deployFromTemplate(toasterId, options = {}, win) {
    if (!toasterId) return null
    const scope = String(options.scope || 'workspace')
    const wsKey = options.workspaceKey || (win ? resolveWorkspaceKey(win) : lastWorkspaceKey)
    if (scope === 'global') return updatePlacement({ op: 'pinGlobal', toasterId }, win)
    if (scope === 'topbar') return updatePlacement({ op: 'pinTopbar', toasterId }, win)
    return updatePlacement({ op: 'place', toasterId, workspaceKey: wsKey }, win)
  }

  async function stashInstance(toaster, win, options = {}) {
    if (!toaster || !toaster.id) return null
    const targetId = toaster.toasterId || toaster.id
    const surface =
      options && (options.surface === 'rail' || options.surface === 'topbar' || options.surface === 'folder')
        ? options.surface
        : 'all'
    if (getState().toasterPopover && getState().toasterPopover.toasterId === targetId) {
      closePopover()
    }
    const res = await updatePlacement(
      {
        op: 'stashInstance',
        toasterId: targetId,
        surface,
        routeId: options.routeId || '',
        folderPath: options.folderPath || '',
      },
      win,
    )
    if (res && res.ok) {
      const surfaceText =
        surface === 'rail'
          ? '侧栏显示'
          : surface === 'topbar'
            ? '顶栏显示'
            : surface === 'folder'
              ? '文件夹监听'
              : '全部显示'
      setTip(
        res.stashedAll
          ? `已收起「${toaster.name}」的${surfaceText}（已暂停自动运行，可在管理面板恢复或移除）`
          : `已收起「${toaster.name}」的${surfaceText}（其他位置的显示不受影响）`,
      )
    }
    return res
  }

  async function unstashInstance(toaster, win, options = {}) {
    if (!toaster || !toaster.id) return null
    const targetId = toaster.toasterId || toaster.id
    const surface =
      options && (options.surface === 'rail' || options.surface === 'topbar' || options.surface === 'folder')
        ? options.surface
        : 'all'
    const res = await updatePlacement(
      { op: 'unstashInstance', toasterId: targetId, surface, routeId: options.routeId || '' },
      win,
    )
    if (res && res.ok) {
      setTip(`已恢复「${toaster.name}」显示`)
    }
    return res
  }

  function removeToasterWithConfirm(toaster, win) {
    if (!toaster || !toaster.id) return
    const tState = currentToasterState()
    const sum = (tState.activeSummary && tState.activeSummary.byToaster && tState.activeSummary.byToaster[toaster.id]) || {}
    const hasBusy = (Number(sum.remaining) || 0) > 0
    const hasTray = (Number(sum.totalTrayOutputs) || 0) > 0
    const routeCount = Array.isArray(toaster.watchRoutes) ? toaster.watchRoutes.length : 0
    const performRemove = () => {
      if (getState().toasterPopover && getState().toasterPopover.toasterId === toaster.id) {
        closePopover()
      }
      saveToaster({ op: 'removeToaster', id: toaster.id, trashManagedDir: false }, win).then((res) => {
        if (res && res.ok) setTip(`已移除面包机「${toaster.name}」（磁盘文件已完整保留）`)
      })
    }
    const reasons = []
    if (hasBusy) reasons.push(`仍有 ${sum.remaining} 个任务正在运行或排队`)
    if (routeCount > 0) reasons.push(`绑定了 ${routeCount} 条文件夹监听路由将被解除`)
    patch({
      dialog: {
        kind: 'confirm',
        title: `移除面包机「${toaster.name}」`,
        text:
          reasons.length > 0
            ? `该面包机${reasons.join('，且')}。默认不会删除磁盘上的任何产出文件，确认移除吗？`
            : `确认移除面包机「${toaster.name}」吗？（默认不会删除磁盘上的任何产出文件）`,
        confirmLabel: '确认移除',
        onConfirm: performRemove,
      },
    })
  }

  function openFolderWatchersMenu(event, folderEntry, watchers, win) {
    if (!event || !folderEntry) return
    event.preventDefault()
    event.stopPropagation()
    const tState = currentToasterState()
    const list = Array.isArray(watchers) ? watchers : folderWatchersForPath(tState.toasters, folderEntry.path)
    const summaryMap = (tState.activeSummary && tState.activeSummary.byToaster) || {}
    const rect =
      event.currentTarget && typeof event.currentTarget.getBoundingClientRect === 'function'
        ? event.currentTarget.getBoundingClientRect()
        : {
            left: event.clientX || 0,
            right: (event.clientX || 0) + 24,
            top: event.clientY || 0,
            bottom: (event.clientY || 0) + 24,
          }
    const anchorRect = { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom }

    const items = []
    for (const w of list) {
      const tid = w.toasterId || w.id
      const rid = w.routeId || w.id
      const sum = summaryMap[tid] || {}
      const watch = w.watch || w.route || {}
      const stateTag = watch.tripped
        ? ' [已熔断]'
        : watch.enabled === false
          ? ' [已暂停]'
          : sum.remaining > 0
            ? ` [处理中 ${sum.remaining}]`
            : sum.unreadTotal > 0
              ? ` [未读 ${sum.unreadTotal}]`
              : ' [监听中]'
      const subItems = [
        {
          label: '打开此目录产物与通知',
          onClick: () => {
            handleOutputs({ op: 'markSeen', toasterId: tid }, win)
            openPopover({
              toasterId: tid,
              winId: win && win.id ? win.id : '',
              anchorRect,
              side: 'right',
              preferDownward: true,
              initialScopeKey: watch.folderKey || folderEntry.path,
            })
          },
        },
        {
          label: '立即扫描补跑未处理文件',
          onClick: () => watchOp({ op: 'backfill', toasterId: tid, routeId: rid }, win),
        },
        {
          label: watch.enabled === false || watch.tripped ? '▶ 恢复此目录监听' : '⏸ 暂停此目录监听',
          onClick: () =>
            watchOp(
              { op: watch.enabled === false || watch.tripped ? 'resume' : 'pause', toasterId: tid, routeId: rid },
              win,
            ),
        },
        { separator: true },
        {
          label: '管理路径路由与设置…',
          onClick: () =>
            openManager({
              tab: 'config',
              selectedId: tid,
              workspaceKey: win ? resolveWorkspaceKey(win) : lastWorkspaceKey,
            }),
        },
        {
          label: '✕ 移除此文件夹监听',
          onClick: () => watchOp({ op: 'removeRoute', toasterId: tid, routeId: rid }, win),
        },
      ]
      if (list.length === 1) {
        items.push({ label: `${w.icon || '🍞'} ${w.name}${stateTag}`, disabled: true }, { separator: true }, ...subItems)
      } else {
        items.push({ label: `${w.icon || '🍞'} ${w.name}${stateTag}`, children: subItems })
      }
    }
    const availableToasters = (Array.isArray(tState.toasters) ? tState.toasters : []).filter(
      (t) => t && !t.archived && t.inputMode !== 'event',
    )
    if (availableToasters.length > 0) {
      items.push(
        { separator: true },
        {
          label: '＋ 绑定面包机监听此目录',
          children: availableToasters.map((t) => ({
            label: `${t.icon || '🍞'} ${t.name}`,
            onClick: () => openWatchBindDialog(t.id, folderEntry.path, win),
          })),
        },
      )
    }
    patch({
      menu: {
        x: event.clientX || Math.round(rect.left),
        y: event.clientY || Math.round(rect.bottom + 4),
        items,
      },
    })
  }

  async function handleOutputs(payload, win) {
    try {
      const wsKey = win ? resolveWorkspaceKey(win) : lastWorkspaceKey
      const res = await rpc('toasterOutputs', payload)
      if (!res || !res.ok) {
        setTip((res && res.error) || '产物操作失败')
        return res
      }
      if (payload.op === 'store' && res.stored > 0) {
        setTip('已写入 ' + res.stored + ' 个文件')
        const dirs = new Set((res.paths || []).map((p) => dirName(p)).filter(Boolean))
        for (const d of dirs) refreshPath(d)
      } else if (payload.op === 'trash' && res.trashed > 0) {
        setTip('已移入回收站（' + res.trashed + ' 项）')
      }
      await refresh({ workspaceKey: wsKey, force: true })
      return res
    } catch (error) {
      setTip(describeError(error))
      return null
    }
  }

  async function dockOp(payload, win) {
    const wsKey = win ? resolveWorkspaceKey(win) : lastWorkspaceKey
    const dockKey = win ? resolveDockKey(win) : lastWorkspaceKey
    try {
      if (payload && payload.op === 'reorder' && Array.isArray(payload.orderIds) && payload.orderIds.length > 0) {
        const orderMap = new Map(payload.orderIds.map((id, i) => [String(id), i]))
        const sortByOrder = (arr) => {
          const sorted = (Array.isArray(arr) ? arr.slice() : []).sort(
            (a, b) =>
              (orderMap.has(a && a.id) ? orderMap.get(a.id) : 999) -
              (orderMap.has(b && b.id) ? orderMap.get(b.id) : 999),
          )
          const pinned = sorted.filter((it) => it && it.pinned)
          const unpinned = sorted.filter((it) => it && !it.pinned)
          return pinned.concat(unpinned)
        }
        const prev = currentToasterState()
        const prevDock = prev.dock || { global: [], history: [], workspace: [], byWorkspace: {}, workspaceKey: '' }
        patch({
          toaster: Object.assign({}, prev, {
            dock: Object.assign({}, prevDock, {
              global: sortByOrder(prevDock.global),
            }),
          }),
        })
      }
      const res = await rpc('toasterDock', Object.assign({ workspaceKey: dockKey, dockKey }, payload))
      if (!res || !res.ok) {
        setTip((res && res.error) || '停放区操作失败')
        if (payload && payload.op === 'reorder') {
          await refresh({ workspaceKey: wsKey, force: true })
        }
        return res
      }
      if (payload.op === 'pin') {
        setTip(res.added > 0 ? '已固定 ' + res.added + ' 项到停放区' : '该文件已在停放区中')
      } else if (payload.op === 'unpin') {
        setTip('已取消停放')
      } else if (payload.op === 'togglePin') {
        setTip(res.pinned ? '已置顶固定在停放区' : '已取消置顶')
      } else if (payload.op === 'clearHistory') {
        setTip('已清空停放区历史记录')
      } else if (payload.op === 'toggleGlobal') {
        setTip('停放区已统一为全局停放')
      }
      await refresh({ workspaceKey: wsKey, force: true })
      return res
    } catch (error) {
      setTip(describeError(error))
      if (payload && payload.op === 'reorder') {
        refresh({ workspaceKey: wsKey, force: true }).catch(() => {})
      }
      return null
    }
  }

  function openDockedItem(item, win, options = {}) {
    if (!item || !item.path) return
    if (!item.exists) {
      setTip('原文件不存在或已被移动：' + item.name)
      return
    }
    if (item.dir) {
      if (win && win.id) navigateWindow(win.id, item.path)
      return
    }
    if (options.external) {
      openFileDirectly(item.path)
      return
    }
    if (win && win.id && typeof previewFileInWindow === 'function') {
      previewFileInWindow(win.id, item.path).catch(() => openFileDirectly(item.path))
    } else {
      openFileDirectly(item.path)
    }
  }

  function previewOutput(out, win) {
    if (!out || !out.path) return
    if (win && win.id && typeof previewFileInWindow === 'function') {
      previewFileInWindow(win.id, out.path).catch(() => openFileDirectly(out.path))
    } else {
      openFileDirectly(out.path)
    }
  }

  function findSessionInfo(sessionId) {
    if (!sessionId) return null
    const st = currentToasterState()
    const promotedMap = st.promotedSessions && typeof st.promotedSessions === 'object' ? st.promotedSessions : {}
    const promotedRecord = promotedMap[sessionId] || null
    const targetSessionId =
      promotedRecord && (promotedRecord.targetSessionId || promotedRecord.sessionId)
        ? promotedRecord.targetSessionId || promotedRecord.sessionId
        : ''
    const toasters = Array.isArray(st.toasters) ? st.toasters : []
    const batches = Array.isArray(st.batches) ? st.batches : []
    for (const batch of batches) {
      if (!batch) continue
      for (const job of Array.isArray(batch.jobs) ? batch.jobs : []) {
        if (!job || job.sessionId !== sessionId) continue
        const toaster = toasters.find((t) => t && t.id === batch.toasterId) || null
        return {
          sessionId,
          toasterId: batch.toasterId || '',
          toasterName: (toaster && toaster.name) || batch.toasterName || '面包机',
          toasterIcon: (toaster && toaster.icon) || '🍞',
          label: job.label || '',
          status: job.status || '',
          promoted: Boolean(promotedRecord),
          targetSessionId,
        }
      }
    }
    if (promotedRecord) {
      return {
        sessionId,
        toasterId: promotedRecord.toasterId || '',
        toasterName: promotedRecord.title || '面包机',
        toasterIcon: '🍞',
        label: promotedRecord.title || '',
        status: '',
        promoted: true,
        targetSessionId,
      }
    }
    return null
  }

  async function listFolder(toasterId, subPath = '', limit = 80, win = null) {
    if (!isEnabled() || !toasterId) return { ok: false, entries: [] }
    try {
      const workspacePath = win ? resolveWorkspacePath(win) : ''
      const res = await rpc('toasterOutputs', { op: 'listFolder', toasterId, subPath, limit, workspacePath })
      return res && typeof res === 'object' ? res : { ok: false, entries: [] }
    } catch (error) {
      return { ok: false, error: describeError(error), entries: [] }
    }
  }

  async function dismissJob(toasterId, jobId, win) {
    return control({ op: 'dismissJob', toasterId, jobId }, win)
  }

  async function clearErrors(toasterId, win) {
    return control({ op: 'clearErrors', toasterId }, win)
  }

  async function reorderRail(orderedIds, win) {
    return updatePlacement({ op: 'reorder', orderedIds }, win)
  }

  async function setRailPinned(toasterId, pinned, win) {
    return updatePlacement({ op: pinned ? 'pinRail' : 'unpinRail', toasterId }, win)
  }

  async function dismissEphemeralTopbar(toasterId, win) {
    return updatePlacement({ op: 'dismissEphemeralTopbar', toasterId }, win)
  }

  function openFolder(dirPath, win) {
    let resolved = String(dirPath || '').trim()
    if (!resolved) {
      setTip('未配置产出目录')
      return
    }
    const wsPath = (win && resolveWorkspacePath(win)) || lastWorkspacePath || ''
    if (/^\{\{(?:source_dir|parent_dir)\}\}/i.test(resolved)) {
      setTip('该模板依赖输入文件位置，尚无可打开的固定目录')
      return
    }
    if (/^\{\{workspace_dir\}\}/i.test(resolved)) {
      if (!wsPath) {
        setTip('当前没有打开工作区，无法解析工作区产出目录')
        return
      }
      const rest = resolved.replace(/^\{\{workspace_dir\}\}[\\/]*/i, '').replace(/\\/g, '/')
      const cleanBase = wsPath.replace(/[\\/]+$/, '')
      const sep = cleanBase.includes('\\') && !cleanBase.includes('/') ? '\\' : '/'
      resolved = rest ? cleanBase + sep + rest.replace(/\//g, sep) : cleanBase
    } else if (!/^[A-Za-z]:[\\/]/.test(resolved) && !resolved.startsWith('/') && !resolved.startsWith('\\\\')) {
      if (!wsPath) {
        setTip('当前没有打开工作区，无法解析相对产出目录')
        return
      }
      const cleanBase = wsPath.replace(/[\\/]+$/, '')
      const sep = cleanBase.includes('\\') && !cleanBase.includes('/') ? '\\' : '/'
      resolved = cleanBase + sep + resolved.replace(/^[\\/]+/, '').replace(/[\\/]+/g, sep)
    }
    closePopover()
    if (typeof closeWorkspaceManager === 'function') closeWorkspaceManager()
    if (typeof openWindow === 'function') {
      openWindow(resolved)
      return
    }
    if (typeof openFileDirectly === 'function') {
      openFileDirectly(resolved)
    }
  }

  /** Rare headless pending-approval fallback: jump straight to Host native session (no temp tab). */
  function openHostSessionFallback(sessionId) {
    if (!sessionId) return
    if (typeof openHostSession === 'function') {
      closePopover()
      openHostSession(sessionId)
    }
  }

  function startOutputsDrag(event, outputs, toasterId, win) {
    if (!drag || typeof drag.startPaths !== 'function' || !Array.isArray(outputs)) return
    const list = outputs.filter((o) => o && o.path)
    if (list.length === 0) return
    const paths = []
    const ids = []
    const seenPaths = new Set()
    const seenIds = new Set()
    for (const out of list) {
      if (!seenPaths.has(out.path)) {
        seenPaths.add(out.path)
        paths.push(out.path)
      }
      if (out.id && !seenIds.has(out.id)) {
        seenIds.add(out.id)
        ids.push(out.id)
      }
    }
    const resolvedToasterId = toasterId || (list[0] && list[0].toasterId) || ''
    drag.startPaths(event, paths, {
      defaultMode: 'move',
      onDropComplete: (_dest, mode) => {
        if (mode !== 'move') return
        handleOutputs({ op: 'markMoved', toasterId: resolvedToasterId, outputIds: ids, paths }, win).catch(() => {})
      },
    })
  }

  function startOutputDrag(event, out, win) {
    if (!out || !out.path) return
    startOutputsDrag(event, [out], out.toasterId, win)
  }

  function startFolderGroupDrag(event, group, toasterId, win) {
    if (!group || !Array.isArray(group.outputs)) return
    startOutputsDrag(event, group.outputs, toasterId, win)
  }

  function startDockItemDrag(event, item) {
    if (!drag || typeof drag.startPaths !== 'function' || !item || !item.path) return
    drag.startPaths(event, [item.path], { defaultMode: 'copy', fromDock: true })
  }

  function addDockItemToAi(item, win) {
    if (!item || !item.path || !win || !win.id) return
    if (typeof addAiReferences === 'function') addAiReferences(win.id, [item.path])
    if (typeof showAiPanel === 'function') showAiPanel(win.id)
    if (typeof focusWindowInput === 'function') focusWindowInput(win.id)
    setTip('已将 ' + (item.name || baseName(item.path)) + ' 加入 AI 引用')
  }

  function openPopover(options = {}) {
    if (!options || !options.toasterId) {
      patch({ toasterPopover: null })
      return
    }
    const prev = getState().toasterPopover
    if (
      prev &&
      prev.toasterId === options.toasterId &&
      prev.winId === (options.winId || '') &&
      Boolean(prev.fromTopbar) === Boolean(options.fromTopbar)
    ) {
      patch({ toasterPopover: null })
      return
    }
    patch({
      toasterPopover: {
        toasterId: String(options.toasterId),
        winId: String(options.winId || ''),
        anchorRect: options.anchorRect || null,
        side: options.side === 'left' ? 'left' : 'right',
        focusPending: Boolean(options.focusPending),
        preferDownward: Boolean(options.preferDownward),
        initialTab: options.initialTab || '',
        fromTopbar: Boolean(options.fromTopbar),
        workspaceKey: String(options.workspaceKey || ''),
        initialScopeKey: String(options.initialScopeKey || ''),
      },
    })
  }

  function closePopover() {
    if (getState().toasterPopover) patch({ toasterPopover: null })
  }

  function openManager(options = {}) {
    if (getState().toasterWizard) cleanupTestRun().catch(() => {})
    patch({
      toasterPopover: null,
      toasterWizard: null,
      toasterManager: {
        open: true,
        tab: options.tab || 'config',
        selectedId: options.selectedId || '',
        workspaceKey: options.workspaceKey || lastWorkspaceKey,
      },
    })
  }

  function closeManager() {
    cleanupTestRun().catch(() => {})
    patch({ toasterManager: null })
  }

  function openWizard(options = {}) {
    patch({
      toasterPopover: null,
      toasterWizard: {
        open: true,
        inputMode: options.inputMode || 'file',
        workspaceKey: options.workspaceKey || lastWorkspaceKey,
        workspacePath: options.workspacePath || '',
        returnToManager: Boolean(options.returnToManager),
      },
    })
  }

  function closeWizard() {
    cleanupTestRun().catch(() => {})
    patch({ toasterWizard: null })
  }

  function dispose() {
    disposed = true
    stopPolling()
    if (audioCtxRef.current && typeof audioCtxRef.current.close === 'function') {
      try {
        Promise.resolve(audioCtxRef.current.close()).catch(() => {})
      } catch {
        /* best effort */
      }
      audioCtxRef.current = null
    }
    if (pollVisibilityBound && typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', onPollVisibilityChange)
      pollVisibilityBound = false
    }
  }

  return {
    isEnabled: () => guard('toaster.isEnabled', isEnabled, false),
    resolveDockKey: (...args) => guard('toaster.dockKey', () => resolveDockKey(...args), ''),
    resolveWorkspaceKey: (...args) => guard('toaster.wsKey', () => resolveWorkspaceKey(...args), ''),
    resolveWorkspacePath: (...args) => guard('toaster.wsPath', () => resolveWorkspacePath(...args), ''),
    refresh: (...args) => guardAsync('toaster.refresh', () => refresh(...args), null),
    handleDropOnToaster: (...args) => guardAsync('toaster.drop', () => handleDropOnToaster(...args), null),
    saveToaster: (...args) => guardAsync('toaster.save', () => saveToaster(...args), null),
    updatePlacement: (...args) => guardAsync('toaster.place', () => updatePlacement(...args), null),
    watchOp: (...args) => guardAsync('toaster.watch', () => watchOp(...args), null),
    openWatchBindDialog: (...args) => guard('toaster.openWatchBind', () => openWatchBindDialog(...args), undefined),
    openFolderWatchersMenu: (...args) =>
      guard('toaster.folderWatchersMenu', () => openFolderWatchersMenu(...args), undefined),
    runEventToaster: (...args) => guardAsync('toaster.runEvent', () => runEventToaster(...args), null),
    deployFromTemplate: (...args) => guardAsync('toaster.deploy', () => deployFromTemplate(...args), null),
    stashInstance: (...args) => guardAsync('toaster.stashInstance', () => stashInstance(...args), null),
    unstashInstance: (...args) => guardAsync('toaster.unstashInstance', () => unstashInstance(...args), null),
    removeToasterWithConfirm: (...args) =>
      guard('toaster.removeToaster', () => removeToasterWithConfirm(...args), undefined),
    removeInstanceWithConfirm: (...args) =>
      guard('toaster.removeInstance', () => removeToasterWithConfirm(...args), undefined),
    control: (...args) => guardAsync('toaster.control', () => control(...args), null),
    reloadConfigs: (...args) => guardAsync('toaster.reloadConfigs', () => reloadConfigs(...args), null),
    startTestRun: (...args) => guardAsync('toaster.testRunStart', () => startTestRun(...args), null),
    cleanupTestRun: (...args) => guardAsync('toaster.testRunCleanup', () => cleanupTestRun(...args), null),
    handleOutputs: (...args) => guardAsync('toaster.outputs', () => handleOutputs(...args), null),
    listFolder: (...args) => guardAsync('toaster.listFolder', () => listFolder(...args), { ok: false, entries: [] }),
    dismissJob: (...args) => guardAsync('toaster.dismissJob', () => dismissJob(...args), null),
    clearErrors: (...args) => guardAsync('toaster.clearErrors', () => clearErrors(...args), null),
    reorderRail: (...args) => guardAsync('toaster.reorderRail', () => reorderRail(...args), null),
    setRailPinned: (...args) => guardAsync('toaster.setRailPinned', () => setRailPinned(...args), null),
    dismissEphemeralTopbar: (...args) =>
      guardAsync('toaster.dismissEphemeralTopbar', () => dismissEphemeralTopbar(...args), null),
    openFolder: (...args) => guard('toaster.openFolder', () => openFolder(...args), undefined),
    openHostSessionFallback: (...args) =>
      guard('toaster.openHostSessionFallback', () => openHostSessionFallback(...args), undefined),
    dockOp: (...args) => guardAsync('toaster.dock', () => dockOp(...args), null),
    openDockedItem: (...args) => guard('toaster.openDock', () => openDockedItem(...args), undefined),
    previewOutput: (...args) => guard('toaster.previewOut', () => previewOutput(...args), undefined),
    openExternal: (p) => guard('toaster.openExternal', () => openFileDirectly(p), undefined),
    findSessionInfo: (...args) => guard('toaster.findSessionInfo', () => findSessionInfo(...args), null),
    startOutputsDrag: (...args) => guard('toaster.dragOuts', () => startOutputsDrag(...args), undefined),
    startOutputDrag: (...args) => guard('toaster.dragOut', () => startOutputDrag(...args), undefined),
    startFolderGroupDrag: (...args) => guard('toaster.dragGroup', () => startFolderGroupDrag(...args), undefined),
    startDockItemDrag: (...args) => guard('toaster.dragDock', () => startDockItemDrag(...args), undefined),
    addDockItemToAi: (...args) => guard('toaster.dockAi', () => addDockItemToAi(...args), undefined),
    openPopover: (...args) => guard('toaster.openPopover', () => openPopover(...args), undefined),
    closePopover: () => guard('toaster.closePopover', closePopover, undefined),
    openManager: (...args) => guard('toaster.openManager', () => openManager(...args), undefined),
    closeManager: () => guard('toaster.closeManager', closeManager, undefined),
    openWizard: (...args) => guard('toaster.openWizard', () => openWizard(...args), undefined),
    closeWizard: () => guard('toaster.closeWizard', closeWizard, undefined),
    pickDirectory: (...args) => guardAsync('toaster.pickDirectory', () => pickDirectory(...args), { ok: false, path: '' }),
    dispose,
  }
}
