/**
 * Client-side Wave 1.5 v2 phase / chapter state coordinator (`src/ai/phase-client.js`).
 * Layer 2 (ai): zero module-level mutable state.
 *
 * Responsibilities:
 * - On-demand per-session `aiPhaseGet` hydration (incl. SQLite unloaded earlier headers & rationale);
 * - User-initiated one-click incremental check (`scope: 'incremental'`) & full/range organize;
 * - Unified Notification Center live task progress card (`upsertTask` while running with elapsed
 *   time, model, stage label & Cancel button; in-place `settleTask` on done/error/cancel);
 * - Prism Gazette-style resilient polling (transient error tolerance + auto-reattach on session switch);
 * - Manual edit / inline cut / 0-Token release-last-closed commits & `loadEarlier` paging.
 */

const DEFAULT_POLL_MS = 850
const DEFAULT_MAX_POLL_ERRORS = 5
const DEFAULT_MAX_LOAD_PAGES = 16

function emptySessionBucket() {
  return {
    phases: [],
    rejections: [],
    inherited: false,
    staleLegacyCount: 0,
    hydrated: false,
    organizeJob: null,
    lastNotice: null,
  }
}

function formatElapsed(startedAt, nowMs) {
  const start = Number(startedAt) || 0
  if (start <= 0) return ''
  const sec = Math.max(0, Math.floor((nowMs - start) / 1000))
  if (sec < 60) return `${sec}s`
  const m = Math.floor(sec / 60)
  const s = sec % 60
  return `${m}m ${s}s`
}

function anchorMinSeq(anchors) {
  if (!Array.isArray(anchors) || anchors.length === 0) return Infinity
  let min = Infinity
  for (const item of anchors) {
    if (!item || typeof item !== 'object') continue
    for (const raw of [item.startSeq, item.seq, item.endSeq]) {
      const n = Number(raw)
      if (Number.isFinite(n) && n > 0 && n < min) min = n
    }
  }
  return min
}

export function createPhaseClient(deps = {}) {
  const rpc = typeof deps.rpc === 'function' ? deps.rpc : null
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now()
  const getNotifCenter =
    typeof deps.notificationCenter === 'function' ? deps.notificationCenter : () => deps.notificationCenter || null
  const pollIntervalMs =
    Number.isFinite(Number(deps.pollIntervalMs)) && Number(deps.pollIntervalMs) >= 10
      ? Number(deps.pollIntervalMs)
      : DEFAULT_POLL_MS
  const maxPollErrors =
    Number.isFinite(Number(deps.maxPollErrors)) && Number(deps.maxPollErrors) >= 1
      ? Math.floor(Number(deps.maxPollErrors))
      : DEFAULT_MAX_POLL_ERRORS

  const sessions = new Map()
  const listeners = new Set()
  const pollTimers = new Map()
  const pollGen = new Map()
  const hydrateGen = new Map()
  const lastAnchorsBySession = new Map()
  const pollErrorCounts = new Map()
  const hydrateInflight = new Map()
  let disposed = false

  function bumpHydrateGen(sid) {
    const next = (hydrateGen.get(sid) || 0) + 1
    hydrateGen.set(sid, next)
    return next
  }

  function taskIdFor(sessionId) {
    return `phase-org:${sessionId}`
  }

  function ensureBucket(sessionId) {
    const sid = String(sessionId || '').trim()
    if (!sid) return null
    let bucket = sessions.get(sid)
    if (!bucket) {
      bucket = emptySessionBucket()
      sessions.set(sid, bucket)
    }
    return bucket
  }

  function rememberAnchors(sid, anchors, { preferFresher = false } = {}) {
    if (!sid || !Array.isArray(anchors) || anchors.length === 0) {
      return lastAnchorsBySession.get(sid) || null
    }
    if (preferFresher) {
      const prev = lastAnchorsBySession.get(sid)
      if (Array.isArray(prev) && prev.length > 0) {
        const prevMin = anchorMinSeq(prev)
        const nextMin = anchorMinSeq(anchors)
        if (prevMin < nextMin || (prevMin === nextMin && prev.length > anchors.length)) {
          return prev
        }
      }
    }
    lastAnchorsBySession.set(sid, anchors)
    return anchors
  }

  function emit(sessionId) {
    if (disposed) return
    for (const fn of Array.from(listeners)) {
      try {
        fn(sessionId)
      } catch {
        /* isolate subscriber errors */
      }
    }
  }

  function buildTaskMeta(job) {
    if (!job || typeof job !== 'object') return ''
    const parts = []
    if (job.modelLabel) parts.push(String(job.modelLabel))
    if (Number(job.toTurn) > 0 && Number(job.fromTurn) > 0) {
      parts.push(`#${job.fromTurn}–#${job.toTurn}`)
    }
    const elapsed = formatElapsed(job.startedAt, now())
    if (elapsed) parts.push(elapsed)
    return parts.join(' · ')
  }

  function syncRunningTask(sessionId, job) {
    const nc = getNotifCenter()
    if (!nc || typeof nc.upsertTask !== 'function' || !job) return
    const label = job.scope === 'incremental' ? '章节增量检测' : '高精度整理章节'
    const total = Number(job.total) > 1 ? Number(job.total) : 0
    const done = total > 0 ? Math.min(total, Number(job.done) || 0) : 0
    nc.upsertTask(
      {
        jobId: taskIdFor(sessionId),
        kind: 'phaseOrganize',
        status: 'running',
        phase: 'processing',
        visible: true,
        cancellable: true,
        label,
        detailText: job.stageLabel || 'Agent 深度思考分块中…',
        currentName: buildTaskMeta(job),
        totalItems: total,
        completedItems: done,
      },
      {
        onCancel: () => {
          cancelOrganize(sessionId).catch(() => {})
        },
      },
    )
  }

  function settleTaskNotice(sessionId, status, label, detailText = '', job = null) {
    const bucket = ensureBucket(sessionId)
    if (bucket) {
      bucket.lastNotice = { status, label, detailText, ts: now() }
    }
    const nc = getNotifCenter()
    if (!nc || !label) return
    const autoDismissMs = status === 'error' ? 6000 : status === 'cancelled' ? 2800 : 4500
    if (typeof nc.settleTask === 'function') {
      nc.settleTask(taskIdFor(sessionId), {
        kind: 'phaseOrganize',
        status,
        label,
        detailText,
        currentName: job ? buildTaskMeta(job) : '',
        autoDismissMs,
      })
    } else if (typeof nc.showNotice === 'function') {
      nc.showNotice({
        idPrefix: 'phdone',
        kind: 'phaseResult',
        status,
        replaceKey: `phase-result:${sessionId}`,
        autoDismissMs,
        label,
        detailText,
      })
    }
  }

  function getSessionState(sessionId) {
    const sid = String(sessionId || '').trim()
    const b = sid ? sessions.get(sid) : null
    if (!b) return emptySessionBucket()
    return {
      phases: b.phases,
      rejections: b.rejections,
      inherited: b.inherited,
      staleLegacyCount: b.staleLegacyCount || 0,
      hydrated: b.hydrated,
      organizeJob: b.organizeJob,
      lastNotice: b.lastNotice,
    }
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') return () => {}
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  function stopPoll(sessionId) {
    const sid = String(sessionId || '').trim()
    if (sid) pollGen.set(sid, (pollGen.get(sid) || 0) + 1)
    const tid = pollTimers.get(sid)
    if (tid) {
      clearTimeout(tid)
      pollTimers.delete(sid)
    }
    pollErrorCounts.delete(sid)
  }

  function schedulePoll(sessionId, loadedTurnAnchors = null, delayMs = pollIntervalMs) {
    const sid = String(sessionId || '').trim()
    if (!sid || disposed || !rpc) return
    rememberAnchors(sid, loadedTurnAnchors, { preferFresher: true })
    const existingTid = pollTimers.get(sid)
    if (existingTid) {
      clearTimeout(existingTid)
      pollTimers.delete(sid)
    }
    const gen = (pollGen.get(sid) || 0) + 1
    pollGen.set(sid, gen)
    const tid = setTimeout(async () => {
      pollTimers.delete(sid)
      if (disposed || pollGen.get(sid) !== gen) return
      try {
        const res = await rpc('aiPhaseOrganizeStatus', { sessionId: sid })
        if (disposed || pollGen.get(sid) !== gen) return
        pollErrorCounts.delete(sid)
        const job = res && res.job ? res.job : null
        const bucket = ensureBucket(sid)
        if (!bucket) return
        if (job && job.status === 'running') {
          bucket.organizeJob = job
          syncRunningTask(sid, job)
          emit(sid)
          schedulePoll(sid, null, pollIntervalMs)
          return
        }
        const prevJob = bucket.organizeJob
        bucket.organizeJob = null
        if (job && job.status === 'done') {
          if (job.includePhases !== false) {
            const latestAnchors =
              lastAnchorsBySession.get(sid) ||
              (Array.isArray(loadedTurnAnchors) && loadedTurnAnchors.length > 0 ? loadedTurnAnchors : null)
            await hydrate(sid, latestAnchors, { skipReattach: true, bypassInflight: true })
            if (disposed || pollGen.get(sid) !== gen) return
          }
          const title = job.scope === 'incremental' ? '章节增量检测完成' : '章节整理完成'
          settleTaskNotice(
            sid,
            job.addedCount > 0 ? 'done' : 'info',
            title,
            job.message || '未发现新话题切换，暂未切分',
            job,
          )
        } else if (job && job.status === 'cancelled') {
          settleTaskNotice(sid, 'cancelled', '已停止章节分块', '原有章节保持未改动', job)
        } else if (job && job.status === 'error') {
          settleTaskNotice(sid, 'error', '章节分块失败', job.error || '已保留原有章节未改动', job)
        } else {
          settleTaskNotice(
            sid,
            'error',
            '章节分块已中断',
            '后台服务已重载或任务状态丢失，原有章节未改动',
            job || prevJob,
          )
        }
        emit(sid)
      } catch {
        if (disposed || pollGen.get(sid) !== gen) return
        const errs = (pollErrorCounts.get(sid) || 0) + 1
        pollErrorCounts.set(sid, errs)
        if (errs < maxPollErrors) {
          schedulePoll(sid, null, Math.min(pollIntervalMs * 2, 3000))
          return
        }
        pollErrorCounts.delete(sid)
        const bucket = ensureBucket(sid)
        if (bucket) {
          bucket.organizeJob = null
          settleTaskNotice(sid, 'error', '章节分块状态同步中断', '原有章节未改动')
          emit(sid)
        }
      }
    }, delayMs)
    if (tid && typeof tid.unref === 'function') tid.unref()
    pollTimers.set(sid, tid)
  }

  async function reattachIfRunning(sessionId, loadedTurnAnchors = null) {
    const sid = String(sessionId || '').trim()
    if (!sid || !rpc || disposed || pollTimers.has(sid)) return null
    try {
      const res = await rpc('aiPhaseOrganizeStatus', { sessionId: sid })
      const job = res && res.job ? res.job : null
      if (disposed || !job || job.status !== 'running') return null
      const bucket = ensureBucket(sid)
      if (bucket) {
        rememberAnchors(sid, loadedTurnAnchors, { preferFresher: true })
        bucket.organizeJob = job
        syncRunningTask(sid, job)
        emit(sid)
        schedulePoll(sid, null, pollIntervalMs)
      }
      return job
    } catch {
      return null
    }
  }

  async function hydrate(sessionId, loadedTurnAnchors = null, opts = {}) {
    const sid = String(sessionId || '').trim()
    if (!sid || !rpc || disposed) return
    if (Array.isArray(loadedTurnAnchors) && loadedTurnAnchors.length > 0) {
      rememberAnchors(sid, loadedTurnAnchors)
    }
    const key = sid + '|' + (Array.isArray(loadedTurnAnchors) ? loadedTurnAnchors.length : 0)
    if (opts.bypassInflight !== true && hydrateInflight.has(key)) return hydrateInflight.get(key)

    const hGen = bumpHydrateGen(sid)
    const task = (async () => {
      try {
        const res = await rpc('aiPhaseGet', { sessionId: sid, loadedTurnAnchors })
        if (disposed || !res || !res.ok || hydrateGen.get(sid) !== hGen) return
        const bucket = ensureBucket(sid)
        if (!bucket) return
        bucket.phases = Array.isArray(res.phases) ? res.phases : []
        bucket.rejections = Array.isArray(res.rejections) ? res.rejections : []
        bucket.inherited = Boolean(res.inherited)
        bucket.staleLegacyCount = Number(res.staleLegacyCount) || 0
        bucket.hydrated = true
        emit(sid)
        if (!opts.skipReattach && !bucket.organizeJob && !pollTimers.has(sid)) {
          reattachIfRunning(sid, loadedTurnAnchors).catch(() => {})
        }
      } catch {
        /* keep existing cache on transient failure */
      } finally {
        if (hydrateInflight.get(key) === task) hydrateInflight.delete(key)
      }
    })()
    hydrateInflight.set(key, task)
    return task
  }

  async function startOrganize(sessionId, opts = {}) {
    const sid = String(sessionId || '').trim()
    if (!sid || !rpc || disposed) return { ok: false }
    const res = await rpc('aiPhaseOrganizeHistory', {
      sessionId: sid,
      workspaceId: opts.workspaceId || '',
      scope: opts.scope || 'auto',
      recentCount: opts.recentCount,
      fromTurn: opts.fromTurn,
      preserveManualLocks: opts.preserveManualLocks !== false,
      includePhases: opts.includePhases !== false,
    })
    const bucket = ensureBucket(sid)
    if (bucket && res && res.ok && res.job) {
      const anchors = rememberAnchors(sid, opts.loadedTurnAnchors, { preferFresher: true })
      bucket.organizeJob = res.job.status === 'running' ? res.job : null
      if (res.job.status === 'running') {
        syncRunningTask(sid, res.job)
        emit(sid)
        schedulePoll(sid, null, pollIntervalMs)
      } else if (res.job.status === 'done') {
        if (res.job.includePhases !== false) {
          await hydrate(sid, lastAnchorsBySession.get(sid) || anchors || null, {
            skipReattach: true,
            bypassInflight: true,
          })
          if (disposed) return res
        }
        const title = res.job.scope === 'incremental' ? '章节增量检测完成' : '章节整理完成'
        settleTaskNotice(
          sid,
          res.job.addedCount > 0 ? 'done' : 'info',
          title,
          res.job.message || '未发现新话题切换，暂未切分',
          res.job,
        )
        emit(sid)
      } else if (res.job.status === 'cancelled') {
        settleTaskNotice(sid, 'cancelled', '已停止章节分块', '原有章节保持未改动', res.job)
        emit(sid)
      } else if (res.job.status === 'error') {
        settleTaskNotice(sid, 'error', '章节分块失败', res.job.error || '已保留原有章节未改动', res.job)
        emit(sid)
      }
    }
    return res
  }

  async function startIncrementalCheck(sessionId, opts = {}) {
    return startOrganize(sessionId, Object.assign({}, opts, { scope: 'incremental', includePhases: true }))
  }

  async function cancelOrganize(sessionId) {
    const sid = String(sessionId || '').trim()
    if (!sid || !rpc) return { ok: true, cancelled: false }
    stopPoll(sid)
    const bucket = ensureBucket(sid)
    if (bucket) {
      bucket.organizeJob = null
      settleTaskNotice(sid, 'cancelled', '已停止章节分块', '原有章节保持未改动')
      emit(sid)
    }
    return rpc('aiPhaseOrganizeCancel', { sessionId: sid })
  }

  async function releaseLastClosed({ sessionId, preserveUnloadedBeforeSeq = 0 } = {}) {
    const sid = String(sessionId || '').trim()
    if (!sid || !rpc || disposed) return null
    const bucket = ensureBucket(sid)
    if (!bucket || bucket.phases.length === 0) return null
    const last = bucket.phases[bucket.phases.length - 1]
    if (last.loaded === false || last.inherited === true) return null
    const nextPhases = bucket.phases.slice(0, -1).map((p, i) => Object.assign({}, p, { ordinal: i + 1 }))
    const res = await rpc('aiPhaseSaveManual', {
      sessionId: sid,
      op: 'release-last-closed',
      phases: nextPhases,
      preserveUnloadedBeforeSeq,
    })
    if (res && res.ok) {
      bumpHydrateGen(sid)
      bucket.phases = Array.isArray(res.phases) ? res.phases : nextPhases
      emit(sid)
    }
    return res
  }

  async function commitInlinePhases({
    sessionId,
    workspaceId = '',
    phases = [],
    affectedSpans = [],
    turns = [],
    preserveUnloadedBeforeSeq = 0,
  } = {}) {
    const sid = String(sessionId || '').trim()
    if (!sid || !rpc || disposed) return null
    const bucket = ensureBucket(sid)
    if (Array.isArray(affectedSpans) && affectedSpans.length > 0) {
      await rpc('aiPhaseSaveManual', {
        sessionId: sid,
        op: 'inline-cut',
        phases,
        preserveUnloadedBeforeSeq,
      })
      const sumRes = await rpc('aiPhaseSummarizeSpan', {
        sessionId: sid,
        workspaceId,
        spans: affectedSpans,
        turns,
      })
      if (sumRes && sumRes.ok && Array.isArray(sumRes.phases)) {
        bumpHydrateGen(sid)
        const byId = new Map(sumRes.phases.map((p) => [p.phaseId, p]))
        bucket.phases = phases
          .map((p) => (byId.has(p.phaseId) ? Object.assign({}, p, byId.get(p.phaseId), { loaded: true }) : p))
          .map((p, i) => Object.assign({}, p, { ordinal: i + 1 }))
        emit(sid)
      }
      return sumRes
    }
    const res = await rpc('aiPhaseSaveManual', {
      sessionId: sid,
      op: 'save-manual',
      phases,
      preserveUnloadedBeforeSeq,
    })
    if (res && res.ok) {
      bumpHydrateGen(sid)
      bucket.phases = Array.isArray(res.phases) ? res.phases : phases
      emit(sid)
    }
    return res
  }

  async function commitEditPlan({ sessionId, workspaceId = '', plan, turns = [], preserveUnloadedBeforeSeq = 0 } = {}) {
    if (!plan) return null
    return commitInlinePhases({
      sessionId,
      workspaceId,
      phases: plan.phases || [],
      affectedSpans: plan.needsAi ? plan.affectedSpans || [] : [],
      turns,
      preserveUnloadedBeforeSeq,
    })
  }

  async function ensureChapterLoaded({
    sessionId,
    targetStartSeq,
    loadEarlier,
    getLoadedMinSeq,
    maxPages = DEFAULT_MAX_LOAD_PAGES,
  } = {}) {
    const target = Math.floor(Number(targetStartSeq) || 0)
    if (target <= 0 || typeof loadEarlier !== 'function' || typeof getLoadedMinSeq !== 'function') return false
    let prevMin = Number(getLoadedMinSeq()) || Infinity
    for (let page = 0; page < maxPages; page += 1) {
      if (disposed) return false
      if (prevMin <= target) return true
      const res = await loadEarlier()
      if (res && typeof res === 'object') {
        if (res.ok === false) return (Number(getLoadedMinSeq()) || Infinity) <= target
        const seqFromRes = Number(res.oldestSeq) > 0 ? Number(res.oldestSeq) : Infinity
        const nextMin = Math.min(Number(getLoadedMinSeq()) || Infinity, seqFromRes)
        if (nextMin <= target) return true
        if (res.hasMore === false) return false
        if (nextMin >= prevMin && !(Number(res.added) > 0)) return false
        prevMin = nextMin
      } else {
        const nextMin = Number(getLoadedMinSeq()) || Infinity
        if (nextMin <= target) return true
        if (nextMin >= prevMin) return false
        prevMin = nextMin
      }
    }
    return (Number(getLoadedMinSeq()) || Infinity) <= target
  }

  function dispose() {
    disposed = true
    for (const tid of pollTimers.values()) clearTimeout(tid)
    pollTimers.clear()
    pollGen.clear()
    hydrateGen.clear()
    lastAnchorsBySession.clear()
    pollErrorCounts.clear()
    listeners.clear()
    sessions.clear()
  }

  return {
    getSessionState,
    subscribe,
    hydrate,
    reattachIfRunning,
    startOrganize,
    startIncrementalCheck,
    cancelOrganize,
    releaseLastClosed,
    commitInlinePhases,
    commitEditPlan,
    ensureChapterLoaded,
    dispose,
  }
}
