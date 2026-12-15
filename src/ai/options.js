// Model / reasoning effort / permission pickers and the RPCs behind them.
import { guard, guardAsync } from '../core/errors.js'
import { projectionValues } from './projection-badges.js'
import { aiOfWindow } from '../windows/window-ai.js'

export function createAiOptions(deps) {
  const getState = deps.getState
  const patch = deps.patch
  const patchWindowAi = deps.patchWindowAi
  const rpc = deps.rpc
  const windowById = deps.windowById
  const localizedText = deps.localizedText
  const debugLog = typeof deps.debugLog === 'function' ? deps.debugLog : () => {}
  const setTip = deps.setTip
  const describeError = deps.describeError
  const getConvCache = typeof deps.getConvCache === 'function' ? deps.getConvCache : () => deps.convCache || null
  const SANDBOX_ORDER = deps.sandboxOrder || []
  const SANDBOX_LABELS = deps.sandboxLabels || {}

  // Bounded LRU cache of known per-session model / effort / permission choices
  // so switching out and back never flashes global defaults or stale historical
  // `request/header` values before the next snapshot arrives.
  const MAX_SESSION_OPTIONS_CACHE = 200
  const sessionOptionsCache = new Map()
  const optionReqSeq = new Map()

  function rememberSessionOptions(sessionId, partial) {
    const sid = String(sessionId || '').trim()
    if (!sid || !partial || typeof partial !== 'object') return null
    const prev = sessionOptionsCache.get(sid) || {
      model: '',
      effort: '',
      permission: '',
      modelSynced: false,
      permissionSynced: false,
    }
    const next = Object.assign({}, prev)
    if (typeof partial.model === 'string' && partial.model) next.model = partial.model
    if (typeof partial.effort === 'string') {
      if (partial.effort || partial.clearEffort === true) next.effort = partial.effort
    }
    if (typeof partial.permission === 'string' && partial.permission) next.permission = partial.permission
    if (partial.modelSynced === true) next.modelSynced = true
    if (partial.permissionSynced === true) next.permissionSynced = true
    sessionOptionsCache.delete(sid)
    sessionOptionsCache.set(sid, next)
    while (sessionOptionsCache.size > MAX_SESSION_OPTIONS_CACHE) {
      const oldest = sessionOptionsCache.keys().next().value
      if (oldest === undefined) break
      sessionOptionsCache.delete(oldest)
    }
    return next
  }

  function extractOptionsFromConv(conv) {
    const values = projectionValues(conv)
    const config = conv && conv.requestConfig
    const ms =
      values && values.modelSelection && typeof values.modelSelection === 'object' ? values.modelSelection : null
    const nextSel = ms && ms.next && ms.next.provider && ms.next.model ? ms.next : null
    const lastUsedSel = ms && ms.lastUsed && ms.lastUsed.provider && ms.lastUsed.model ? ms.lastUsed : null
    const reqSel = config && config.provider && config.model ? config : null
    // Authoritative priority: Host `modelSelection.next` (updated immediately by
    // `sessionSelectModel`) MUST beat historical `request/header` (`requestConfig`).
    const chosen = nextSel || reqSel || lastUsedSel
    const model = chosen ? chosen.provider + '::' + chosen.model : ''
    const effort = chosen && typeof chosen.reasoningEffort === 'string' ? chosen.reasoningEffort : ''
    const projectedPermission =
      values && values.permissions && typeof values.permissions.currentValue === 'string'
        ? values.permissions.currentValue
        : ''
    return {
      model,
      effort,
      permission: projectedPermission,
      hasProjections: Boolean(values),
      hasNextSelection: Boolean(nextSel),
    }
  }

  function updateConvProjectionModel(conv, selection) {
    if (!conv || typeof conv !== 'object' || !selection || !selection.provider || !selection.model) return
    const prevProj = conv.projections && typeof conv.projections === 'object' ? conv.projections : {}
    const prevValues = prevProj.values && typeof prevProj.values === 'object' ? prevProj.values : {}
    const prevMs =
      prevValues.modelSelection && typeof prevValues.modelSelection === 'object' ? prevValues.modelSelection : {}
    conv.projections = Object.assign({}, prevProj, {
      values: Object.assign({}, prevValues, {
        modelSelection: Object.assign({}, prevMs, { next: Object.assign({}, selection) }),
      }),
    })
  }

  function updateConvProjectionPermission(conv, currentValue) {
    if (!conv || typeof conv !== 'object' || !currentValue) return
    const prevProj = conv.projections && typeof conv.projections === 'object' ? conv.projections : {}
    const prevValues = prevProj.values && typeof prevProj.values === 'object' ? prevProj.values : {}
    const prevPerm = prevValues.permissions && typeof prevValues.permissions === 'object' ? prevValues.permissions : {}
    conv.projections = Object.assign({}, prevProj, {
      values: Object.assign({}, prevValues, {
        permissions: Object.assign({}, prevPerm, { currentValue }),
      }),
    })
  }

  function resolveInitialOptions(sessionId, conv, peerAi) {
    const sid = String(sessionId || '').trim()
    if (!sid) {
      return { model: '', effort: '', permission: '', optionsSynced: true, permissionSynced: true }
    }
    const peer = peerAi && typeof peerAi === 'object' ? peerAi : null
    const cached = sessionOptionsCache.get(sid) || null
    const fromConv = extractOptionsFromConv(conv)
    const model =
      (peer && peer.model) ||
      (fromConv.hasNextSelection ? fromConv.model : '') ||
      (cached && cached.model) ||
      fromConv.model ||
      ''
    const effort =
      peer && peer.model
        ? peer.effort || ''
        : fromConv.hasNextSelection
          ? fromConv.effort || ''
          : cached && cached.model
            ? cached.effort || ''
            : fromConv.effort || ''
    const permission = (peer && peer.permission) || (cached && cached.permission) || fromConv.permission || ''
    const optionsSynced = Boolean(
      (peer && peer.optionsSynced === true) ||
      (cached && cached.modelSynced === true) ||
      fromConv.hasProjections ||
      fromConv.hasNextSelection,
    )
    const permissionSynced = Boolean(
      (peer && peer.permissionSynced === true) || (cached && cached.permissionSynced === true) || Boolean(permission),
    )
    return { model, effort, permission, optionsSynced, permissionSynced }
  }

  async function loadAiOptions() {
    try {
      const catalog = await rpc('modelCatalog')
      const models = []
      for (const group of (catalog && catalog.groups) || []) {
        for (const model of group.models || []) {
          const reasoning = model.reasoning || null
          models.push({
            value: group.id + '::' + model.id,
            provider: group.id,
            model: model.id,
            label: localizedText(model.name) || model.id,
            providerName: localizedText(group.name) || group.id,
            efforts:
              reasoning && Array.isArray(reasoning.efforts)
                ? reasoning.efforts.map((effort) => ({ id: effort.id, name: localizedText(effort.name) || effort.id }))
                : [],
            defaultEffort: (reasoning && reasoning.defaultEffort) || '',
          })
        }
      }
      // `default` may be a bare model id or a provider/model pair; resolve it
      // against the groups so the header can name the model outright.
      const fallback = (catalog && catalog.default) || null
      let defaultValue = ''
      if (fallback) {
        const provider = fallback.provider || ''
        const model = fallback.model || fallback.id || ''
        if (model) {
          const match = models.find((item) => item.model === model && (!provider || item.provider === provider))
          defaultValue = match ? match.value : provider ? provider + '::' + model : ''
        }
      }
      patch({ models, defaultModelValue: defaultValue })
      debugLog('model-catalog', { models: models.length, default: defaultValue, fallback })
    } catch (error) {
      debugLog('model-catalog-error', { message: String((error && error.message) || error) })
    }
    try {
      const catalog = await rpc('permissionCatalog')
      const options = catalog && Array.isArray(catalog.options) ? catalog.options : []
      const bySandbox = new Map()
      for (const option of options) {
        if (!option.sandbox) continue
        if (!bySandbox.has(option.sandbox)) bySandbox.set(option.sandbox, option)
      }
      // One entry per sandbox mode, in the harness's own order.
      const permissions = SANDBOX_ORDER.filter((mode) => bySandbox.has(mode)).map((mode) =>
        Object.assign({ mode, label: SANDBOX_LABELS[mode] }, bySandbox.get(mode)),
      )
      patch({
        permissions,
        defaultPermission: (catalog && catalog.defaultPreset) || (permissions[0] ? permissions[0].value : ''),
      })
      debugLog('permission-catalog', {
        count: permissions.length,
        modes: permissions.map((item) => item.mode),
      })
    } catch (error) {
      debugLog('permission-catalog-error', { message: String((error && error.message) || error) })
    }
  }

  function modelByValue(value) {
    if (!value) return null
    return (getState().models || []).find((item) => item.value === value) || null
  }

  function isHydratingModel(ai) {
    return Boolean(ai && !ai.model && (ai.attachingSession === true || (ai.sessionId && ai.optionsSynced === false)))
  }

  function isHydratingEffort(ai) {
    return Boolean(ai && !ai.effort && (ai.attachingSession === true || (ai.sessionId && ai.optionsSynced === false)))
  }

  function isHydratingPermission(ai) {
    return Boolean(
      ai && !ai.permission && (ai.attachingSession === true || (ai.sessionId && ai.permissionSynced === false)),
    )
  }

  /** What the header should show: the session's own choice, else the default once hydrated. */
  function effectiveModelValue(ai) {
    if (ai && ai.model) return ai.model
    if (isHydratingModel(ai)) return ''
    return getState().defaultModelValue || ''
  }

  function effectivePermissionValue(ai) {
    if (ai && ai.permission) return ai.permission
    if (isHydratingPermission(ai)) return ''
    return getState().defaultPermission || ''
  }

  /** Accepts either a model value or the window's ai state. */
  function modelLabelOf(input) {
    const value = input && typeof input === 'object' ? effectiveModelValue(input) : String(input || '')
    if (!value && input && typeof input === 'object' && isHydratingModel(input)) return ''
    const found = modelByValue(value)
    if (found) return found.label
    // Unknown provider pairing: still show the model part rather than a
    // generic label.
    const parts = String(value || '').split('::')
    return parts[1] || parts[0] || '模型'
  }

  function effortLabelOf(ai) {
    if (isHydratingEffort(ai)) return ''
    const found = modelByValue(effectiveModelValue(ai))
    const effortId = (ai && ai.effort) || (found && found.defaultEffort) || ''
    if (!found || !effortId) return ''
    const effort = (found.efforts || []).find((item) => item.id === effortId)
    return effort ? effort.name : ''
  }

  function permissionLabelOf(ai) {
    if (isHydratingPermission(ai)) return ''
    const value = effectivePermissionValue(ai)
    const found = (getState().permissions || []).find((item) => item.value === value)
    return found ? found.label : '权限'
  }

  /** Reflect the session's own model and preset once it is known. */
  async function syncSessionOptions(id, options = null) {
    const win = windowById(id)
    const ai = win && aiOfWindow(win)
    const sessionId = ai && ai.sessionId ? String(ai.sessionId) : ''
    if (!win || !ai || !sessionId) return
    const source = (options && options.source) || 'snapshot'
    const conv = ai.conv
    const fromConv = extractOptionsFromConv(conv)
    const cached = sessionOptionsCache.get(sessionId) || null
    const aiPatch = {}

    if (fromConv.hasNextSelection) {
      // Authoritative live next-turn selection from Host snapshot projections.
      aiPatch.model = fromConv.model
      aiPatch.effort = fromConv.effort
      aiPatch.optionsSynced = true
      rememberSessionOptions(sessionId, {
        model: fromConv.model,
        effort: fromConv.effort,
        clearEffort: true,
        modelSynced: true,
      })
    } else if (fromConv.hasProjections) {
      if (fromConv.model) {
        aiPatch.model = fromConv.model
        aiPatch.effort = fromConv.effort
      }
      aiPatch.optionsSynced = true
      rememberSessionOptions(sessionId, {
        ...(fromConv.model ? { model: fromConv.model, effort: fromConv.effort, clearEffort: true } : {}),
        modelSynced: true,
      })
    } else if (source !== 'events') {
      // Non-events sync (e.g. Host without projections): never clobber an explicit
      // cached/user choice with older historical `request/header`.
      if (!cached || !cached.model) {
        if (fromConv.model) {
          aiPatch.model = fromConv.model
          aiPatch.effort = fromConv.effort
          rememberSessionOptions(sessionId, {
            model: fromConv.model,
            effort: fromConv.effort,
            clearEffort: true,
            modelSynced: true,
          })
        } else {
          rememberSessionOptions(sessionId, { modelSynced: true })
        }
      }
      aiPatch.optionsSynced = true
    }

    if (fromConv.permission) {
      // Always accept fresh authoritative permission projection (prevents sticky stale cache).
      aiPatch.permission = fromConv.permission
      aiPatch.permissionSynced = true
      rememberSessionOptions(sessionId, { permission: fromConv.permission, permissionSynced: true })
    }

    if (Object.keys(aiPatch).length > 0) {
      patchWindowAi(id, aiPatch)
    }

    if (fromConv.permission) return
    const currentAfter = windowById(id)
    const aiAfter = currentAfter && aiOfWindow(currentAfter)
    if (!aiAfter || aiAfter.sessionId !== sessionId) return
    if (aiAfter.permission) {
      if (fromConv.hasProjections && aiAfter.permissionSynced === false) {
        patchWindowAi(id, { permissionSynced: true })
      }
      return
    }
    if (source === 'events' && !fromConv.hasProjections) return

    try {
      const snapshot = await rpc('permissionState', { sessionId })
      const liveWin = windowById(id)
      const liveAi = liveWin && aiOfWindow(liveWin)
      if (!liveWin || !liveAi || liveAi.sessionId !== sessionId) return
      if (snapshot && snapshot.current) {
        patchWindowAi(id, { permission: snapshot.current, permissionSynced: true })
        rememberSessionOptions(sessionId, { permission: snapshot.current, permissionSynced: true })
      } else if (fromConv.hasProjections) {
        patchWindowAi(id, { permissionSynced: true })
        rememberSessionOptions(sessionId, { permissionSynced: true })
      }
    } catch (error) {
      debugLog('permission-state-error', { message: String((error && error.message) || error) })
      if (fromConv.hasProjections) {
        const liveWin = windowById(id)
        const liveAi = liveWin && aiOfWindow(liveWin)
        if (liveWin && liveAi && liveAi.sessionId === sessionId && liveAi.permissionSynced === false) {
          patchWindowAi(id, { permissionSynced: true })
        }
      }
    }
  }

  function modelMenuItems(id) {
    const win = windowById(id)
    const selected = effectiveModelValue(win && aiOfWindow(win))
    const models = getState().models || []
    if (models.length === 0) return [{ label: '没有可用模型', disabled: true }]
    // Model name only; the provider is added back only when two providers
    // ship a model under the same name.
    const counts = new Map()
    for (const item of models) counts.set(item.label, (counts.get(item.label) || 0) + 1)
    return models.map((item) => ({
      label:
        (item.value === selected ? '✓ ' : '　') +
        item.label +
        (counts.get(item.label) > 1 ? '（' + item.providerName + '）' : ''),
      onClick: () => {
        applyAiOption(id, 'model', item.value).catch(() => {})
      },
    }))
  }

  function effortMenuItems(id) {
    const win = windowById(id)
    const found = modelByValue(effectiveModelValue(win && aiOfWindow(win)))
    if (!found) return [{ label: '先选模型', disabled: true }]
    const selected = (win && aiOfWindow(win) && aiOfWindow(win).effort) || found.defaultEffort || ''
    if (!found.efforts || found.efforts.length === 0) return [{ label: '该模型没有推理等级', disabled: true }]
    return found.efforts.map((effort) => ({
      label: (effort.id === selected ? '✓ ' : '　') + effort.name,
      onClick: () => {
        applyAiOption(id, 'effort', effort.id).catch(() => {})
      },
    }))
  }

  function permissionMenuItems(id) {
    const win = windowById(id)
    const selected = effectivePermissionValue(win && aiOfWindow(win))
    const permissions = getState().permissions || []
    if (permissions.length === 0) return [{ label: '没有可用权限预设', disabled: true }]
    return permissions.map((item) => ({
      label: (item.value === selected ? '✓ ' : '　') + item.label,
      onClick: () => {
        applyAiOption(id, 'permission', item.value).catch(() => {})
      },
    }))
  }

  async function sendModelSelection(sessionId, ai) {
    const modelValue = (ai && ai.model) || getState().defaultModelValue || ''
    if (!sessionId || !modelValue) return null
    const parts = String(modelValue).split('::')
    if (!parts[0] || !parts[1]) return null
    const request = { sessionId, provider: parts[0], model: parts[1] }
    if (ai && ai.effort) request.reasoningEffort = ai.effort
    return rpc('sessionSelectModel', request)
  }

  function captureProjectionField(conv, field) {
    if (!conv || typeof conv !== 'object') return null
    const hasProj = Object.hasOwn(conv, 'projections')
    const prevProj = conv.projections && typeof conv.projections === 'object' ? conv.projections : null
    const hasValues = Boolean(prevProj && Object.hasOwn(prevProj, 'values'))
    const prevValues = prevProj && prevProj.values && typeof prevProj.values === 'object' ? prevProj.values : null
    const hasField = Boolean(prevValues && Object.hasOwn(prevValues, field))
    return { hasProj, hasValues, hasField, prevField: hasField ? prevValues[field] : undefined }
  }

  function restoreProjectionField(conv, field, snap) {
    if (!conv || typeof conv !== 'object' || !snap) return
    const prevProj = conv.projections && typeof conv.projections === 'object' ? conv.projections : null
    if (!prevProj) return
    const nextValues = Object.assign({}, prevProj.values && typeof prevProj.values === 'object' ? prevProj.values : {})
    if (snap.hasField) nextValues[field] = snap.prevField
    else delete nextValues[field]
    const nextProj = Object.assign({}, prevProj)
    if (Object.keys(nextValues).length > 0 || snap.hasValues) nextProj.values = nextValues
    else delete nextProj.values
    if (!snap.hasProj && Object.keys(nextProj).length === 0) delete conv.projections
    else conv.projections = nextProj
  }

  function rollbackSessionOptionsCache(sessionId, channel, prevCached) {
    if (!sessionId) return
    const cur = sessionOptionsCache.get(sessionId) || null
    if (!prevCached) {
      if (!cur) return
      const next = Object.assign({}, cur)
      if (channel === 'model') {
        next.model = ''
        next.effort = ''
        next.modelSynced = false
      } else {
        next.permission = ''
        next.permissionSynced = false
      }
      if (!next.model && !next.effort && !next.permission && !next.modelSynced && !next.permissionSynced) {
        sessionOptionsCache.delete(sessionId)
      } else {
        sessionOptionsCache.set(sessionId, next)
      }
      return
    }
    const base = Object.assign({}, cur || prevCached)
    if (channel === 'model') {
      base.model = prevCached.model || ''
      base.effort = prevCached.effort || ''
      base.modelSynced = Boolean(prevCached.modelSynced)
    } else {
      base.permission = prevCached.permission || ''
      base.permissionSynced = Boolean(prevCached.permissionSynced)
    }
    sessionOptionsCache.set(sessionId, base)
  }

  async function applyAiOption(id, key, value) {
    const win = windowById(id)
    const prevAi = win && aiOfWindow(win)
    if (!win || !prevAi) return
    const prevModel = prevAi.model || ''
    const prevEffort = prevAi.effort || ''
    const prevOptionsSynced = prevAi.optionsSynced
    const prevPermission = prevAi.permission || ''
    const prevPermissionSynced = prevAi.permissionSynced
    let nextModel = prevModel
    let nextEffort = prevEffort
    let nextPerm = prevPermission
    if (key === 'model') {
      const found = modelByValue(value)
      nextModel = value
      nextEffort = found ? found.defaultEffort || '' : ''
      patchWindowAi(id, { model: nextModel, effort: nextEffort, optionsSynced: true })
    } else if (key === 'effort') {
      nextModel = prevModel || getState().defaultModelValue || ''
      nextEffort = value
      patchWindowAi(id, { ...(nextModel ? { model: nextModel } : {}), effort: nextEffort, optionsSynced: true })
    } else {
      nextPerm = value
      patchWindowAi(id, { permission: nextPerm, permissionSynced: true })
    }
    const current = windowById(id)
    const currentAi = current && aiOfWindow(current)
    const sessionId = currentAi && currentAi.sessionId ? String(currentAi.sessionId) : ''
    if (!current || !currentAi || !sessionId) return

    const channel = key === 'permission' ? 'permission' : 'model'
    const projField = channel === 'permission' ? 'permissions' : 'modelSelection'
    const seqKey = sessionId + '|' + channel
    const seq = (optionReqSeq.get(seqKey) || 0) + 1
    optionReqSeq.set(seqKey, seq)

    const prevCachedRaw = sessionOptionsCache.get(sessionId) || null
    const prevCached = prevCachedRaw ? Object.assign({}, prevCachedRaw) : null
    const cache = getConvCache()
    const cachedConv = cache && typeof cache.get === 'function' ? cache.get(sessionId) : null
    const liveConvRef = currentAi.conv || null
    const prevLiveProj = captureProjectionField(liveConvRef, projField)
    const prevCachedProj =
      cachedConv && cachedConv !== liveConvRef ? captureProjectionField(cachedConv, projField) : null

    if (key === 'model' || key === 'effort') {
      rememberSessionOptions(sessionId, {
        ...(nextModel ? { model: nextModel } : {}),
        effort: nextEffort,
        clearEffort: true,
        modelSynced: true,
      })
      const parts = String(nextModel || '').split('::')
      if (parts[0] && parts[1]) {
        const sel = { provider: parts[0], model: parts[1], ...(nextEffort ? { reasoningEffort: nextEffort } : {}) }
        updateConvProjectionModel(liveConvRef, sel)
        if (cachedConv && cachedConv !== liveConvRef) updateConvProjectionModel(cachedConv, sel)
      }
    } else if (key === 'permission' && nextPerm) {
      rememberSessionOptions(sessionId, { permission: nextPerm, permissionSynced: true })
      updateConvProjectionPermission(liveConvRef, nextPerm)
      if (cachedConv && cachedConv !== liveConvRef) updateConvProjectionPermission(cachedConv, nextPerm)
    }

    try {
      if (key === 'model' || key === 'effort') {
        const res = await sendModelSelection(sessionId, currentAi)
        if (optionReqSeq.get(seqKey) !== seq) return
        const selected = res && res.selected && typeof res.selected === 'object' ? res.selected : null
        if (selected && selected.provider && selected.model) {
          const confirmedModel = selected.provider + '::' + selected.model
          const confirmedEffort = typeof selected.reasoningEffort === 'string' ? selected.reasoningEffort : nextEffort
          rememberSessionOptions(sessionId, {
            model: confirmedModel,
            effort: confirmedEffort,
            clearEffort: true,
            modelSynced: true,
          })
          const live = windowById(id)
          const liveAi = live && aiOfWindow(live)
          if (liveAi && liveAi.sessionId === sessionId) {
            patchWindowAi(id, { model: confirmedModel, effort: confirmedEffort, optionsSynced: true })
            updateConvProjectionModel(liveAi.conv, selected)
          }
          const liveCache = getConvCache()
          if (liveCache && typeof liveCache.get === 'function') {
            updateConvProjectionModel(liveCache.get(sessionId), selected)
          }
        }
        setTip('已切换模型')
      } else if (key === 'permission' && value) {
        const result = await rpc('permissionSet', { sessionId, name: value })
        if (optionReqSeq.get(seqKey) !== seq) return
        const sandbox = result && result.current
        if (sandbox) {
          rememberSessionOptions(sessionId, { permission: sandbox, permissionSynced: true })
          const live = windowById(id)
          const liveAi = live && aiOfWindow(live)
          if (liveAi && liveAi.sessionId === sessionId) {
            patchWindowAi(id, { permission: sandbox, permissionSynced: true })
            updateConvProjectionPermission(liveAi.conv, sandbox)
          }
          const liveCache = getConvCache()
          if (liveCache && typeof liveCache.get === 'function') {
            updateConvProjectionPermission(liveCache.get(sessionId), sandbox)
          }
        }
        setTip('权限已更新' + (sandbox ? '：' + sandbox : ''))
      }
    } catch (error) {
      if (optionReqSeq.get(seqKey) !== seq) return
      rollbackSessionOptionsCache(sessionId, channel, prevCached)
      const live = windowById(id)
      const liveAi = live && aiOfWindow(live)
      if (live && liveAi && liveAi.sessionId === sessionId) {
        if (channel === 'model') {
          patchWindowAi(id, { model: prevModel, effort: prevEffort, optionsSynced: prevOptionsSynced })
        } else {
          patchWindowAi(id, { permission: prevPermission, permissionSynced: prevPermissionSynced })
        }
      }
      if (liveConvRef && prevLiveProj) restoreProjectionField(liveConvRef, projField, prevLiveProj)
      if (cachedConv && cachedConv !== liveConvRef && prevCachedProj) {
        restoreProjectionField(cachedConv, projField, prevCachedProj)
      }
      setTip(describeError(error))
    }
  }

  /** Apply the pickers chosen before the session existed. */
  async function applyPendingAiOptions(id, sessionId) {
    const win = windowById(id)
    const ai = win && aiOfWindow(win)
    if (!win || !ai || !sessionId) return
    const modelVal = ai.model || getState().defaultModelValue || ''
    const effortVal = ai.effort || ''
    const permVal = ai.permission || ''
    rememberSessionOptions(sessionId, {
      ...(modelVal ? { model: modelVal } : {}),
      ...(effortVal ? { effort: effortVal } : {}),
      ...(permVal ? { permission: permVal } : {}),
      modelSynced: true,
      permissionSynced: Boolean(permVal),
    })
    patchWindowAi(id, { optionsSynced: true, ...(permVal ? { permissionSynced: true } : {}) })
    try {
      await sendModelSelection(sessionId, ai)
    } catch (error) {
      debugLog('pending-model-error', { message: String((error && error.message) || error) })
    }
    try {
      if (permVal) {
        const res = await rpc('permissionSet', { sessionId, name: permVal })
        const confirmedPerm = (res && res.current) || permVal
        rememberSessionOptions(sessionId, { permission: confirmedPerm, permissionSynced: true })
        const live = windowById(id)
        const liveAi = live && aiOfWindow(live)
        if (liveAi && liveAi.sessionId === sessionId) {
          patchWindowAi(id, { permission: confirmedPerm, permissionSynced: true })
          updateConvProjectionPermission(liveAi.conv, confirmedPerm)
        }
        const liveCache = getConvCache()
        if (liveCache && typeof liveCache.get === 'function') {
          updateConvProjectionPermission(liveCache.get(sessionId), confirmedPerm)
        }
      }
    } catch (error) {
      debugLog('pending-permission-error', { message: String((error && error.message) || error) })
    }
  }

  const safe =
    (name, fn, fallback) =>
    (...args) =>
      guard('ai.options.' + name, () => fn(...args), fallback)
  const safeAsync =
    (name, fn) =>
    (...args) =>
      guardAsync('ai.options.' + name, () => fn(...args), null)
  return {
    load: safeAsync('load', loadAiOptions),
    syncSessionOptions: safeAsync('sync', syncSessionOptions),
    resolveInitialOptions: safe('resolveInitialOptions', resolveInitialOptions, null),
    isHydratingModel: safe('isHydratingModel', isHydratingModel, false),
    isHydratingEffort: safe('isHydratingEffort', isHydratingEffort, false),
    isHydratingPermission: safe('isHydratingPermission', isHydratingPermission, false),
    modelLabelOf: safe('modelLabel', modelLabelOf, '模型'),
    effortLabelOf: safe('effortLabel', effortLabelOf, ''),
    permissionLabelOf: safe('permissionLabel', permissionLabelOf, '权限'),
    modelMenuItems: safe('modelMenu', modelMenuItems, []),
    effortMenuItems: safe('effortMenu', effortMenuItems, []),
    permissionMenuItems: safe('permissionMenu', permissionMenuItems, []),
    applyAiOption: safeAsync('apply', applyAiOption),
    applyPendingAiOptions: safeAsync('applyPending', applyPendingAiOptions),
    sendModelSelection: safeAsync('sendModel', sendModelSelection),
    effectiveModelValue,
    effectivePermissionValue,
  }
}
