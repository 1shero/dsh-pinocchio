/**
 * Wave 1.5 phase chapter actions, collapse-state transitions, and timeline
 * background history auto-sync controller (`src/ai/phase-unit-controller.js`).
 * Layer 2 (`ai`): zero module-level mutable state.
 */
import { buildEditCommitPlan, hydratePhasesRealSeqs, setDraftTitle } from './phase-editor.js'
import { planWaterfallPhaseAction } from './rows-view.js'
import { captureWaterfallFlipSnapshot, resolvePhaseCollapseAnchor } from './phase-sticky-collapse.js'

const TIMELINE_AUTO_SYNC_MAX_PAGES = 20

export function expandPhaseInCollapseState(prev, sid, pid) {
  if (!prev || prev.sessionId !== sid || !pid) return prev
  const overrides = new Set(prev.overrides || [])
  if (prev.allCollapsed) {
    if (overrides.has(pid)) return prev
    overrides.add(pid)
    return { sessionId: sid, allCollapsed: true, overrides }
  }
  if (!overrides.has(pid)) return prev
  overrides.delete(pid)
  return { sessionId: sid, allCollapsed: false, overrides }
}

export function findCollapsedOwnerPhase(phases, collapsedIds, targetKey, rawTarget, options) {
  if (!Array.isArray(phases) || !collapsedIds || collapsedIds.size === 0) return null
  if (typeof targetKey === 'string' && targetKey.startsWith('phase-header:')) {
    const pid = targetKey.slice(13)
    return phases.find((p) => p && p.phaseId === pid && collapsedIds.has(pid)) || null
  }
  const targetSeq = Number(rawTarget && (rawTarget.seq || rawTarget.forkSeq)) || Number(options && options.seq) || 0
  const targetTurn = Number(options && options.turn) || Number(rawTarget && rawTarget.turn) || 0
  return (
    phases.find((p) => {
      if (!p || !collapsedIds.has(p.phaseId)) return false
      const ps = Number(p.startSeq) || 0
      const pe = Number(p.endSeq) || 0
      if (targetSeq > 0 && ps > 0 && pe >= ps) return targetSeq >= ps && targetSeq <= pe
      return targetTurn > 0 && targetTurn >= p.startTurn && targetTurn <= p.endTurn
    }) || null
  )
}

export function findPhaseAltFlag(decoratedFlowRows, pid) {
  for (const r of decoratedFlowRows || []) {
    if (!r) continue
    if (r.phase && r.phase.phaseId === pid) return Boolean(r.isAlt)
    if (r.phaseFrame && r.phaseFrame.phaseId === pid) return Boolean(r.phaseFrame.isAlt)
  }
  return false
}

export function findVisiblePhaseAnchorId(flow, stickyState, decoratedFlowRows) {
  if (stickyState && stickyState.phaseId) return stickyState.phaseId
  if (!flow || typeof flow.querySelectorAll !== 'function') return ''
  const flowTop = typeof flow.getBoundingClientRect === 'function' ? flow.getBoundingClientRect().top : 0
  const rowsByKey = new Map()
  for (const r of decoratedFlowRows || []) {
    if (r && r.key) rowsByKey.set(r.key, r)
  }
  for (const el of flow.querySelectorAll('.fm-ai-vitem[data-row-key]')) {
    if (el.hidden) continue
    const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null
    if (!rect || rect.height <= 0 || rect.bottom <= flowTop + 8) continue
    const row = rowsByKey.get(el.getAttribute('data-row-key'))
    if (!row) continue
    const pid = (row.phase && row.phase.phaseId) || (row.phaseFrame && row.phaseFrame.phaseId) || ''
    if (pid) return pid
    return ''
  }
  return ''
}

export function buildLoadedTurnAnchors(turns) {
  return (Array.isArray(turns) ? turns : []).map((t) => ({
    seq: t.seq,
    startSeq: t.startSeq || t.seq,
    endSeq: t.endSeq || t.seq,
    answerHash: t.answerHash,
  }))
}

export function reconcilePhasesLoadedWithMinSeq(phases, liveMinSeq) {
  if (!Array.isArray(phases) || phases.length === 0 || !Number.isFinite(liveMinSeq) || liveMinSeq <= 0) {
    return phases
  }
  let changed = false
  const out = phases.map((p) => {
    if (!p || !(Number(p.endSeq) > 0)) return p
    const shouldBeLoaded = Number(p.endSeq) >= liveMinSeq
    if ((p.loaded !== false) !== shouldBeLoaded) {
      changed = true
      return Object.assign({}, p, { loaded: shouldBeLoaded })
    }
    return p
  })
  return changed ? out : phases
}

function togglePhaseCollapseOverride(prev, sid, pid) {
  const same = prev.sessionId === sid
  const allCollapsed = same ? Boolean(prev.allCollapsed) : false
  const nextOverrides = new Set(same && prev.overrides ? prev.overrides : [])
  if (nextOverrides.has(pid)) nextOverrides.delete(pid)
  else nextOverrides.add(pid)
  return { sessionId: sid, allCollapsed, overrides: nextOverrides }
}

/**
 * Bind all Wave 1.5 phase chapter row handlers onto `rowHandlers` and return
 * the top-level UI actions (`toggleAll`, `commitEdit`, `openOrganize`,
 * `checkIncremental`, `jumpChapter`, `submitOrganize`).
 */
export function bindPhaseUnitHandlers(rowHandlers, ctx) {
  const {
    win,
    sessionId,
    phaseClient,
    setTip,
    flowNodes,
    isFlowPinned,
    enabled,
    collapsedIds,
    allCollapsed,
    closedPhases,
    phases,
    turns,
    minTurn,
    maxTurn,
    hasEarlier,
    preserveBeforeSeq,
    inlineConfirm,
    organizeModal,
    timelineMode,
    keepTimelineOnJump = false,
    refs,
    actions,
    setters,
  } = ctx
  const [
    stickyStateRef,
    decoratedRowsRef,
    heightsRef,
    flipRef,
    activeSessionRef,
    minSeqRef,
    earliestSeqRef,
    turnsRef,
    collapsedIdsRef,
  ] = refs
  const [
    applyCushion,
    prepareAnchor,
    scrollToRowKey,
    resolveCanonicalTurn,
    buildTurnInputs,
    loadEarlier,
    requestEarlier,
    prepareExpandAnchor,
  ] = actions
  const [setCollapsed, setMeasureEpoch, setInlineConfirm, setSettingsOpen, setOrganizeModal, setOverlay, setTimeline] =
    setters

  const hydratePlanRealSeqs = (commitPlan) =>
    Object.assign({}, commitPlan, {
      phases: hydratePhasesRealSeqs(Array.isArray(commitPlan && commitPlan.phases) ? commitPlan.phases : [], turns),
    })

  const captureWaterfallPhaseFlip = (mode, phaseId = '') => {
    flipRef.current = captureWaterfallFlipSnapshot(flowNodes.get(win.id), mode, phaseId)
  }

  const toggleOne = (phaseId, opts = null) => {
    const pid = String(phaseId || '')
    if (!pid || !sessionId) return
    const wasCollapsed = collapsedIds.has(pid)
    const ph = phases.find((p) => p && p.phaseId === pid) || null
    const flow = flowNodes.get(win.id)
    const source = opts && opts.source ? opts.source : 'header'

    if (wasCollapsed) {
      applyCushion(0)
      if (typeof prepareExpandAnchor === 'function') {
        prepareExpandAnchor({
          targetRowKey: `phase-header:${pid}`,
          sourceRowKey: `phase-collapsed:${pid}`,
          kind: 'phase',
          mode: 'expand',
          phaseId: pid,
        })
        setCollapsed((prev) => togglePhaseCollapseOverride(prev, sessionId, pid))
        return
      }
      captureWaterfallPhaseFlip('expand', pid)
      const nextCollapsedIds = new Set(collapsedIds)
      nextCollapsedIds.delete(pid)
      setCollapsed((prev) => togglePhaseCollapseOverride(prev, sessionId, pid))
      scrollToRowKey(`phase-header:${pid}`, {
        align: 'start',
        smooth: true,
        turn: Number(ph && ph.startTurn) || 0,
        nextCollapsedIds,
      })
      return
    }

    // Scheme B pre-paint anchor-lock collapse (applies uniformly to long AND short chapters).
    const isStickyTarget = source === 'sticky' || (stickyStateRef.current && stickyStateRef.current.phaseId === pid)
    const { anchorMode, hdrRelTop } = resolvePhaseCollapseAnchor(flow, pid, isStickyTarget)
    heightsRef.current.map.delete(`phase-collapsed:${pid}`)
    prepareAnchor({
      targetRowKey: `phase-collapsed:${pid}`,
      anchorMode,
      ownerPhaseId: pid,
      phaseType: (ph && ph.phaseType) || 'implement',
      isAlt: findPhaseAltFlag(decoratedRowsRef.current, pid),
      hdrRelTop,
    })
    setCollapsed((prev) => togglePhaseCollapseOverride(prev, sessionId, pid))
  }

  const toggleAll = () => {
    if (!sessionId || !enabled || closedPhases.length === 0) return
    const nextAllCollapsed = !allCollapsed
    const pinnedAtBottom = Boolean(isFlowPinned && isFlowPinned(win.id))
    const stickyPid = stickyStateRef.current && stickyStateRef.current.phaseId ? stickyStateRef.current.phaseId : ''
    const flow = flowNodes.get(win.id)
    const anchorPid =
      stickyPid ||
      (pinnedAtBottom ? '' : findVisiblePhaseAnchorId(flow, stickyStateRef.current, decoratedRowsRef.current))
    const anchorPh = anchorPid ? phases.find((p) => p && p.phaseId === anchorPid) || null : null

    if (!nextAllCollapsed) {
      applyCushion(0)
      if (!pinnedAtBottom && anchorPid && typeof prepareExpandAnchor === 'function') {
        prepareExpandAnchor({
          targetRowKey: 'phase-header:' + anchorPid,
          sourceRowKey: 'phase-collapsed:' + anchorPid,
          kind: 'phase',
          mode: 'expand-all',
          phaseId: anchorPid,
        })
        setCollapsed({
          sessionId,
          allCollapsed: false,
          overrides: new Set(),
        })
        return
      }
      captureWaterfallPhaseFlip('expand-all', anchorPid)
      setCollapsed({
        sessionId,
        allCollapsed: false,
        overrides: new Set(),
      })
      if (!pinnedAtBottom && anchorPid) {
        scrollToRowKey('phase-header:' + anchorPid, {
          align: 'start',
          smooth: true,
          turn: Number(anchorPh && anchorPh.startTurn) || 0,
          nextCollapsedIds: new Set(),
        })
      }
      return
    }

    if (anchorPid) {
      const { anchorMode, hdrRelTop } = resolvePhaseCollapseAnchor(flow, anchorPid, Boolean(stickyPid))
      heightsRef.current.map.delete(`phase-collapsed:${anchorPid}`)
      prepareAnchor({
        targetRowKey: `phase-collapsed:${anchorPid}`,
        anchorMode,
        ownerPhaseId: anchorPid,
        phaseType: (anchorPh && anchorPh.phaseType) || 'implement',
        isAlt: findPhaseAltFlag(decoratedRowsRef.current, anchorPid),
        hdrRelTop,
      })
    }
    setCollapsed({
      sessionId,
      allCollapsed: true,
      overrides: new Set(),
    })
  }

  const openInlineConfirm = (plan) => {
    const titles = {}
    for (const ph of plan.affectedPhases || []) {
      titles[ph.phaseId] = ph.titleManual ? ph.title18 || '' : ''
    }
    setInlineConfirm({
      sessionId,
      confirm: {
        mode: plan.mode,
        afterTurn: plan.afterTurn,
        draft: plan.draft,
        affectedPhases: plan.affectedPhases || [],
        titles,
        busy: false,
        error: '',
      },
    })
  }

  const onPhaseCut = (payload) => {
    if (!enabled || !sessionId || !payload) return
    const turn = resolveCanonicalTurn(payload)
    const plan = planWaterfallPhaseAction({ phases, turns, action: 'cut', turn })
    if (plan.kind === 'confirm') openInlineConfirm(plan)
  }

  const onPhaseUncut = (payload) => {
    if (!enabled || !sessionId || !payload) return
    const turn = resolveCanonicalTurn(payload)
    const plan = planWaterfallPhaseAction({ phases, turns, action: 'uncut', turn })
    if (plan.kind === 'release-immediate') {
      captureWaterfallPhaseFlip('structural', '')
      setInlineConfirm({ sessionId, confirm: null })
      if (phaseClient && typeof phaseClient.releaseLastClosed === 'function') {
        phaseClient.releaseLastClosed({ sessionId, preserveUnloadedBeforeSeq: preserveBeforeSeq }).catch((err) => {
          if (typeof setTip === 'function') setTip(String((err && err.message) || err || '释放末尾章节失败'))
        })
      }
      return
    }
    if (plan.kind === 'confirm') openInlineConfirm(plan)
  }

  const onUpdateInlineTitle = (phaseId, value) => {
    const pid = String(phaseId || '')
    setInlineConfirm((prev) => {
      if (!prev || prev.sessionId !== sessionId || !prev.confirm) return prev
      const nextTitles = Object.assign({}, prev.confirm.titles, { [pid]: String(value || '') })
      return {
        sessionId,
        confirm: Object.assign({}, prev.confirm, { titles: nextTitles }),
      }
    })
  }

  const onCancelInlinePhase = () => {
    setInlineConfirm({ sessionId, confirm: null })
  }

  const onConfirmInlinePhase = async () => {
    const cur = inlineConfirm
    if (!cur || !cur.draft || !sessionId || !phaseClient) return
    let nextDraft = cur.draft
    const titles = cur.titles || {}
    for (const ph of cur.affectedPhases || []) {
      const raw = typeof titles[ph.phaseId] === 'string' ? titles[ph.phaseId].trim() : ''
      if (raw) {
        const updated = setDraftTitle(nextDraft, ph.phaseId, raw)
        if (updated) nextDraft = updated
      }
    }
    const commitPlan = hydratePlanRealSeqs(buildEditCommitPlan(nextDraft))
    setInlineConfirm((prev) =>
      prev && prev.sessionId === sessionId && prev.confirm
        ? { sessionId, confirm: Object.assign({}, prev.confirm, { busy: true, error: '' }) }
        : prev,
    )
    try {
      await phaseClient.commitEditPlan({
        sessionId,
        workspaceId: win.workspaceId || '',
        plan: commitPlan,
        turns: buildTurnInputs(),
        preserveUnloadedBeforeSeq: preserveBeforeSeq,
      })
      setInlineConfirm({ sessionId, confirm: null })
    } catch (err) {
      const msg = String((err && err.message) || err || '生成章节概括失败')
      setInlineConfirm((prev) =>
        prev && prev.sessionId === sessionId && prev.confirm
          ? { sessionId, confirm: Object.assign({}, prev.confirm, { busy: false, error: msg }) }
          : prev,
      )
    }
  }

  const commitEdit = async (commitPlan) => {
    if (!sessionId || !phaseClient || !commitPlan) return
    const hydratedPlan = hydratePlanRealSeqs(commitPlan)
    try {
      await phaseClient.commitEditPlan({
        sessionId,
        workspaceId: win.workspaceId || '',
        plan: hydratedPlan,
        turns: buildTurnInputs(),
        preserveUnloadedBeforeSeq: preserveBeforeSeq,
      })
    } catch (err) {
      if (typeof setTip === 'function') setTip(String((err && err.message) || err || '保存章节编辑失败'))
    }
  }

  const openOrganize = (mode = 'organize') => {
    if (!sessionId) return
    const estimatedTotal = Math.max(
      maxTurn,
      phases.reduce((m, p) => Math.max(m, Number(p && p.endTurn) || 0), 0),
    )
    const isPartialResegment = mode === 'resegment' && hasEarlier && minTurn > 1
    const defaultScope =
      phases.length > 0 && mode !== 'resegment'
        ? 'incremental'
        : isPartialResegment
          ? 'range'
          : estimatedTotal > 50
            ? 'recent'
            : 'all'
    setSettingsOpen(false)
    setOrganizeModal({
      mode: mode === 'resegment' ? 'resegment' : 'organize',
      scope: defaultScope,
      recentCount: 20,
      fromTurn: Math.max(1, minTurn),
      preserveManualLocks: true,
      estimatedTotal,
    })
  }

  const checkIncremental = () => {
    if (!sessionId || !phaseClient || !enabled) return
    setSettingsOpen(false)
    phaseClient
      .startIncrementalCheck(sessionId, {
        workspaceId: win.workspaceId || '',
        loadedTurnAnchors: buildLoadedTurnAnchors(turns),
      })
      .catch((err) => {
        if (typeof setTip === 'function') setTip(String((err && err.message) || err || '增量检测启动失败'))
      })
  }

  const jumpToTurn = async (turnNum, opts = null) => {
    const tn = Number(turnNum) || 0
    if (tn <= 0) return
    const reqSessionId = sessionId
    const keepOpen =
      opts && typeof opts.keepTimelineOpen === 'boolean' ? opts.keepTimelineOpen : Boolean(keepTimelineOnJump)
    const findHit = () => {
      const list = turnsRef && Array.isArray(turnsRef.current) ? turnsRef.current : turns
      return list.find((t) => Number(t && t.turn) === tn && t.anchorKey) || null
    }
    setOverlay(null)
    let hit = findHit()
    if (!hit && hasEarlier && loadEarlier) {
      for (let page = 0; page < TIMELINE_AUTO_SYNC_MAX_PAGES; page += 1) {
        if (activeSessionRef.current !== reqSessionId) return
        let res = null
        try {
          res = await loadEarlier(win.id, { background: true, preserveScroll: false })
        } catch {
          break
        }
        if (activeSessionRef.current !== reqSessionId) return
        hit = findHit()
        if (!hit && res && res.ok !== false && Number(res.added) > 0) {
          await new Promise((r) => setTimeout(r, 0))
          if (activeSessionRef.current !== reqSessionId) return
          hit = findHit()
        }
        if (hit || !res || res.ok === false || !res.hasMore) break
      }
    }
    if (activeSessionRef.current !== reqSessionId) return
    if (timelineMode && !keepOpen) setTimeline(false)
    if (hit && hit.anchorKey) {
      scrollToRowKey(hit.anchorKey, { turn: tn, seq: Number(hit.seq) || 0, smooth: true, keepTimelineOpen: keepOpen })
    } else if (typeof setTip === 'function') {
      setTip(`未找到第 #${tn} 轮`)
    }
  }

  const onPhaseContextMenu = (detail) => {
    if (!detail || !detail.phase) return
    const ph = detail.phase
    const isTimelineCtx = detail.source === 'timeline' && typeof detail.onToggleExpand === 'function'
    const isExpanded = isTimelineCtx ? Boolean(detail.isOpen) : !collapsedIds.has(ph.phaseId)
    setOverlay({
      winId: win.id,
      kind: detail.kind === 'rationale' ? 'rationale' : 'ctx',
      phase: ph,
      source: detail.source || 'waterfall',
      isExpanded,
      canToggle: isTimelineCtx || ph.loaded !== false,
      allCollapsed,
      onToggleExpand: () => {
        if (isTimelineCtx) detail.onToggleExpand(ph.phaseId)
        else toggleOne(ph.phaseId, { source: 'header' })
      },
      onToggleAllPhases: !isTimelineCtx && closedPhases.length > 0 ? () => toggleAll() : null,
      onJumpTurn: jumpToTurn,
      anchorRect: detail.anchorRect || null,
      x: Number(detail.x) || 200,
      y: Number(detail.y) || 180,
    })
  }

  const onShowPhaseRationale = (detail) => {
    if (!detail || !detail.phase) return
    const ph = detail.phase
    const pid = ph.phaseId
    setOverlay((prev) => {
      if (prev && prev.kind === 'rationale' && prev.phase && prev.phase.phaseId === pid && prev.winId === win.id) {
        return null
      }
      return {
        winId: win.id,
        kind: 'rationale',
        phase: ph,
        source: detail.source || 'waterfall',
        onJumpTurn: jumpToTurn,
        anchorRect: detail.anchorRect || null,
        x: Number(detail.x) || 200,
        y: Number(detail.y) || 180,
      }
    })
  }

  const onJumpToPhaseHeader = (ph) => {
    if (!ph || !ph.phaseId) return
    scrollToRowKey(`phase-header:${ph.phaseId}`, {
      align: 'start',
      smooth: true,
      turn: Number(ph.startTurn) || 0,
    })
  }

  const jumpChapter = async (phase, opts = null) => {
    if (!phase || !phase.phaseId) return
    const keepOpen =
      opts && typeof opts.keepTimelineOpen === 'boolean' ? opts.keepTimelineOpen : Boolean(keepTimelineOnJump)
    const reqSessionId = sessionId
    const pid = phase.phaseId
    const targetTurn = Number(phase.startTurn) || 0
    const targetStartSeq = Number(phase.startSeq) || 0
    const curMinSeq = Math.min(minSeqRef.current, earliestSeqRef.current)
    const needsEarlier =
      phase.loaded === false || (targetStartSeq > 0 && Number.isFinite(curMinSeq) && curMinSeq > targetStartSeq)
    let loadedAnyPage = false
    const loadPage = async () => {
      loadedAnyPage = true
      if (loadEarlier) return loadEarlier(win.id, { background: true, preserveScroll: false })
      if (typeof requestEarlier === 'function') return requestEarlier()
      return null
    }
    if (needsEarlier && phaseClient && typeof phaseClient.ensureChapterLoaded === 'function') {
      try {
        await phaseClient.ensureChapterLoaded({
          sessionId: reqSessionId,
          targetStartSeq,
          loadEarlier: loadPage,
          getLoadedMinSeq: () => Math.min(minSeqRef.current, earliestSeqRef.current),
        })
      } catch {}
    } else if (needsEarlier) {
      try {
        await loadPage()
      } catch {}
    }
    if (activeSessionRef.current !== reqSessionId) return
    if (loadedAnyPage && decoratedRowsRef && Array.isArray(decoratedRowsRef.current)) {
      const hasHeaderNow = decoratedRowsRef.current.some(
        (r) => r && (r.key === `phase-header:${pid}` || r.key === `phase-collapsed:${pid}`),
      )
      if (!hasHeaderNow) {
        await new Promise((r) => setTimeout(r, 0))
        if (activeSessionRef.current !== reqSessionId) return
      }
    }
    const liveCollapsed =
      collapsedIdsRef && collapsedIdsRef.current instanceof Set ? collapsedIdsRef.current : collapsedIds
    const wasCollapsed = liveCollapsed.has(pid)
    let nextCollapsedIds = null
    if (wasCollapsed) {
      nextCollapsedIds = new Set(liveCollapsed)
      nextCollapsedIds.delete(pid)
      setCollapsed((prev) => expandPhaseInCollapseState(prev, reqSessionId, pid))
    }
    if (timelineMode && !keepOpen) setTimeline(false)
    scrollToRowKey(`phase-header:${pid}`, {
      align: 'start',
      smooth: true,
      turn: targetTurn,
      ...(targetStartSeq > 0 ? { seq: targetStartSeq } : {}),
      ...(nextCollapsedIds ? { nextCollapsedIds } : {}),
      keepTimelineOpen: keepOpen,
      ...(needsEarlier ? { awaitRow: true } : {}),
    })
  }

  const submitOrganize = () => {
    if (!organizeModal || !sessionId || !phaseClient) return
    const modal = organizeModal
    setOrganizeModal(null)
    phaseClient
      .startOrganize(sessionId, {
        workspaceId: win.workspaceId || '',
        scope: modal.scope,
        recentCount: Math.max(1, Math.floor(Number(modal.recentCount) || 20)),
        fromTurn: Math.max(1, Math.floor(Number(modal.fromTurn) || 1)),
        preserveManualLocks: modal.preserveManualLocks !== false,
        includePhases: enabled,
        loadedTurnAnchors: buildLoadedTurnAnchors(turns),
      })
      .catch((err) => {
        if (typeof setTip === 'function') setTip(String((err && err.message) || err || '启动历史整理失败'))
      })
  }

  rowHandlers.onPhaseCut = onPhaseCut
  rowHandlers.onPhaseUncut = onPhaseUncut
  rowHandlers.onTogglePhaseCollapse = toggleOne
  rowHandlers.onConfirmInlinePhase = onConfirmInlinePhase
  rowHandlers.onCancelInlinePhase = onCancelInlinePhase
  rowHandlers.onUpdateInlineTitle = onUpdateInlineTitle
  rowHandlers.onPhaseContextMenu = onPhaseContextMenu
  rowHandlers.onShowPhaseRationale = onShowPhaseRationale
  rowHandlers.onJumpToPhaseHeader = onJumpToPhaseHeader

  return { toggleAll, commitEdit, openOrganize, checkIncremental, jumpChapter, jumpToTurn, submitOrganize }
}

/**
 * Continuously page older history in background while Timeline view is open
 * so every historical chapter can expand and enter Edit Mode cleanly.
 * Returns an effect cleanup function (or undefined).
 */
export function startTimelineHistoryAutoSync(
  winId,
  sessionId,
  active,
  loadEarlier,
  canSync,
  refs,
  setSyncState,
  opts = null,
) {
  const [minSeqRef, earliestSeqRef, hasMoreRef] = refs
  if (!active || !sessionId || !loadEarlier || !canSync) {
    setSyncState((prev) =>
      prev.syncing || prev.sessionId !== sessionId
        ? { sessionId, syncing: false, capped: false, failed: false, retryToken: 0 }
        : prev,
    )
    return undefined
  }
  const deferMs = Math.max(0, Number(opts && opts.deferMs) || 0)
  const pageYieldMs = Math.max(0, Number(opts && opts.pageYieldMs) || 0)
  let cancelled = false
  let timerId = null

  const waitMs = (ms) =>
    new Promise((resolve) => {
      if (ms <= 0 || typeof setTimeout !== 'function') {
        resolve()
        return
      }
      timerId = setTimeout(() => {
        timerId = null
        resolve()
      }, ms)
    })

  const runLoop = async () => {
    if (deferMs > 0) {
      await waitMs(deferMs)
      if (cancelled) return
    }
    setSyncState((prev) => ({
      sessionId,
      syncing: true,
      capped: false,
      failed: false,
      retryToken: prev.sessionId === sessionId ? prev.retryToken : 0,
    }))
    let prevOldest = Math.min(minSeqRef.current, earliestSeqRef.current)
    let pages = 0
    let lastHasMore = Boolean(hasMoreRef.current)
    let failed = false
    while (!cancelled && pages < TIMELINE_AUTO_SYNC_MAX_PAGES) {
      if (!lastHasMore) break
      if (pages > 0 && pageYieldMs > 0) {
        await waitMs(pageYieldMs)
        if (cancelled) return
      }
      pages += 1
      let res = null
      try {
        res = await loadEarlier(winId, { background: true })
      } catch {
        failed = true
        break
      }
      if (cancelled) return
      if (res && typeof res === 'object') {
        lastHasMore = Boolean(res.hasMore)
        if (res.ok === false) {
          failed = true
          break
        }
        if (!lastHasMore) break
        const nextOldest = Number(res.oldestSeq) || 0
        if (nextOldest > 0 && Number.isFinite(prevOldest) && nextOldest >= prevOldest && !res.added) break
        if (nextOldest > 0) prevOldest = nextOldest
      } else {
        lastHasMore = Boolean(hasMoreRef.current)
        const nextOldest = Math.min(minSeqRef.current, earliestSeqRef.current)
        if (!lastHasMore || (Number.isFinite(prevOldest) && nextOldest >= prevOldest)) break
        prevOldest = nextOldest
      }
    }
    if (cancelled) return
    const hitCap = Boolean(lastHasMore && pages >= TIMELINE_AUTO_SYNC_MAX_PAGES)
    setSyncState((prev) =>
      prev.sessionId === sessionId
        ? { sessionId, syncing: false, capped: hitCap, failed, retryToken: prev.retryToken }
        : prev,
    )
  }

  runLoop()
  return () => {
    cancelled = true
    if (timerId && typeof clearTimeout === 'function') {
      clearTimeout(timerId)
      timerId = null
    }
  }
}
