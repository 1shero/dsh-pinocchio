/**
 * Conversation reducer: folds Host `session/follow` frames into the view model
 * the AI panel renders.
 *
 * Input: one frame (`snapshot` / `event` / `assistant-stream`) plus the model
 * created by `createConversation`. Output: the same model, mutated in place.
 * The only side effect is the injected `trace` sink: the first user and
 * assistant frame shapes are sampled once per reducer instance, so a Host schema
 * change shows up in the debug recorder.
 *
 * Extracted verbatim from `app.js` (2026-11-20 code-standard refactor). It is a
 * factory rather than a module singleton: the two sampling flags belong to one
 * plugin instance and disappear on reload, and
 * `scripts/check-module-state.mjs` forbids the module-level alternative.
 */
import { snapshotAssistantText } from './assistant-text.js'

/** Durable non-human `user/message` source kinds that may wake a new Turn as a TurnTrigger card. */
const WAKING_TRIGGER_SOURCE_KINDS = Object.freeze({
  'subagent-settled': 1,
  'agent-message': 1,
  'team-message': 1,
  schedule: 1,
  cron: 1,
  'tool-jobs': 1,
  'cordis-host-runner': 1,
  goal: 1,
  webhook: 1,
})

/** Bootstrap/internal `user/message` injections kept hidden in the transcript view. */
const HIDDEN_CONTEXT_MESSAGE_KINDS = Object.freeze({
  'compact-checkpoint': 1,
  'runtime-context': 1,
  'skill-catalog': 1,
  'time-context': 1,
  'user-approval': 1,
  'skill-invocation': 1,
})

function emptyInbox() {
  return {
    pendingNextTurn: [],
    claimedNextTurn: {},
    nextTurnClaimSeq: -1,
    pendingNextStep: [],
    claimedNextStep: {},
    nextStepClaimSeq: -1,
    firstClaimedHumanNextStep: '',
  }
}

/** Smallest positive turn number present in a conversation model (0 if none). */
export function earliestTurnOf(state) {
  if (!state || typeof state !== 'object') return 0
  let min = Infinity
  if (state.turns && typeof state.turns === 'object') {
    for (const key of Object.keys(state.turns)) {
      const n = Number(key) || 0
      if (n > 0 && n < min) min = n
    }
  }
  if (Array.isArray(state.rows)) {
    for (const row of state.rows) {
      const n = Number(row && row.turn) || 0
      if (n > 0 && n < min) min = n
    }
  }
  return Number.isFinite(min) ? min : 0
}

/** Rebuild `callId -> rowIndex` map after prepending rows. */
export function reindexTools(rows) {
  const out = {}
  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i]
    if (r && r.kind === 'tool' && r.callId) out[r.callId] = i
  }
  return out
}

/** Smallest positive seq across an array of raw event records (Infinity if none). */
export function minRecordSeq(records) {
  let min = Infinity
  for (const rec of records) {
    const ev = rec && rec.event ? rec.event : rec
    const s = Number((rec && rec.seq) || (ev && ev.seq)) || 0
    if (s > 0 && s < min) min = s
  }
  return min
}

function resolveTurnForTrailingMeta(state, event, data) {
  const direct = Number(data && data.turn) || Number(event && event.turn) || Number(state && state.activeTurn) || 0
  if (direct > 0) return direct
  const rows = state && Array.isArray(state.rows) ? state.rows : []
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i]
    if (!row || typeof row !== 'object') continue
    if (row.kind === 'user' || row.kind === 'turn-trigger') break
    const t = Number(row.turn) || 0
    if (t > 0) return t
  }
  const turns = state && state.turns && typeof state.turns === 'object' ? Object.keys(state.turns) : []
  let maxTurn = 0
  for (const key of turns) {
    const n = Number(key) || 0
    if (n > maxTurn) maxTurn = n
  }
  return maxTurn
}

function applyInboxSplice(inbox, data, seq) {
  if (!inbox || !data || typeof data !== 'object') return
  const target = data.target === 'next-turn' ? 'next-turn' : data.target === 'next-step' ? 'next-step' : ''
  if (!target) return
  const pendingKey = target === 'next-turn' ? 'pendingNextTurn' : 'pendingNextStep'
  const claimedKey = target === 'next-turn' ? 'claimedNextTurn' : 'claimedNextStep'
  const claimSeqKey = target === 'next-turn' ? 'nextTurnClaimSeq' : 'nextStepClaimSeq'
  const list = Array.isArray(inbox[pendingKey]) ? inbox[pendingKey].slice() : []
  const start = Math.max(0, Number(data.start) || 0)
  const removedCount = Math.max(0, Number(data.removedCount) || 0)
  const inserted = Array.isArray(data.inserted)
    ? data.inserted
        .filter((item) => item && typeof item === 'object' && item.id != null)
        .map((item) => ({
          id: String(item.id),
          sourceKind:
            item.source && typeof item.source === 'object' ? String(item.source.kind || item.source.type || '') : '',
        }))
    : []
  const removed = list.splice(start, removedCount, ...inserted)
  inbox[pendingKey] = list
  if (removedCount > 0 && data.outcome !== 'canceled') {
    const claimed = {}
    let firstHuman = ''
    for (const item of removed) {
      claimed[item.id] = true
      if (!firstHuman && item.sourceKind === 'user') firstHuman = item.id
    }
    inbox[claimedKey] = claimed
    inbox[claimSeqKey] = Number(seq) > 0 ? Number(seq) : 0
    if (target === 'next-step') inbox.firstClaimedHumanNextStep = firstHuman
  } else if (inserted.length > 0 && inbox[claimedKey]) {
    for (const item of inserted) delete inbox[claimedKey][item.id]
  }
}

/** `trace` receives shape/diagnostic events; `build` labels them. */
export function createConversationReducer(deps) {
  const options = deps || {}
  const trace = options.trace
  if (typeof trace !== 'function') {
    throw new TypeError('createConversationReducer: trace must be a function')
  }
  const build = String(options.build || '')

  // One-shot shape samples per reducer instance.
  let assistantShapeLogged = false
  let userShapesLogged = 0

  function textOfBlocks(blocks) {
    if (!Array.isArray(blocks)) return ''
    const parts = []
    for (const block of blocks) {
      if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
        parts.push(block.text)
      }
    }
    return parts.join('\n')
  }

  function viewBlocks(blocks) {
    if (!Array.isArray(blocks)) return []
    const out = []
    for (const block of blocks) {
      if (!block || typeof block !== 'object') continue
      if (block.type === 'text') out.push({ type: 'text', text: String(block.text || '') })
      else if (block.type === 'reasoning') out.push({ type: 'reasoning', text: String(block.text || '') })
      else if (block.type === 'tool-call')
        out.push({
          type: 'tool-call',
          callId: block.id,
          name: String(block.name || ''),
          arguments: String(block.arguments || ''),
        })
      else if (block.type === 'image') out.push({ type: 'image', attachment: block.attachment || null })
      else if (block.type === 'file') out.push({ type: 'file', attachment: block.attachment || null })
    }
    return out
  }

  function viewAttachments(blocks) {
    if (!Array.isArray(blocks)) return []
    const out = []
    for (const block of blocks) {
      if (!block || typeof block !== 'object') continue
      if (block.type === 'image' && block.attachment) out.push({ type: 'image', attachment: block.attachment })
      else if (block.type === 'file' && block.attachment) out.push({ type: 'file', attachment: block.attachment })
    }
    return out
  }

  function createConversation(sessionId) {
    return {
      sessionId: sessionId || null,
      header: null,
      cursor: 0,
      seq: 0,
      earliestSeq: 0,
      rows: [],
      tools: {},
      live: null,
      // Turn timing/status parsed from existing `turn/start` / `turn/end`
      // frames (both carry `data.turn`; the event envelope carries `time`).
      // The plugin uses this for the running clock and whole-turn control
      // durations; missing entries stay missing instead of being invented.
      turns: {},
      presented: {},
      presentedVersion: 0,
      activeTurn: 0,
      openTurn: 0,
      turnStartSeq: 0,
      currentStep: 0,
      turnHasProcessEvidence: false,
      inbox: emptyInbox(),
      requestConfig: null,
      projections: null,
      hasMore: false,
      historyExhausted: false,
      pendingPruneReemits: 0,
    }
  }

  function upsertToolRow(state, callId, patchRow) {
    if (!callId) return
    const index = state.tools[callId]
    if (index !== undefined) {
      Object.assign(state.rows[index], patchRow)
      return
    }
    const row = Object.assign(
      {
        kind: 'tool',
        key: 'call:' + callId,
        callId,
        name: '',
        arguments: '',
        result: '',
        status: 'running',
      },
      patchRow,
    )
    state.tools[callId] = state.rows.length
    state.rows.push(row)
  }

  function applyEvent(state, event) {
    if (!event || typeof event !== 'object') return
    const seq = Number(event.seq) || 0
    if (seq > 0 && (!state.earliestSeq || seq < state.earliestSeq)) state.earliestSeq = seq
    // Seeding history replays events that may already be in the conversation (a
    // live stream delivered them first). One seq is one message: skip replays,
    // otherwise switching tabs doubled the bubbles.
    if (seq > 0 && Array.isArray(state.rows) && state.rows.some((row) => row && row.key === 'seq:' + seq)) return
    if (seq > state.seq) state.seq = seq
    const data = event.data || {}
    const message = data.message

    if (event.type === 'compaction/prune') {
      const count = Array.isArray(data.shadowedSeqs) && data.shadowedSeqs.length > 0 ? data.shadowedSeqs.length : 1
      state.pendingPruneReemits = (Number(state.pendingPruneReemits) || 0) + count
      return
    }
    if (event.type === 'compaction/start' || event.type === 'compaction/summary' || event.type === 'compaction/end') {
      return
    }

    // `turn/start` and `turn/end` carry the Turn number and the event envelope
    // carries its time. Keep both so the running clock and the whole-turn
    // control can use the real bounds instead of guessing.
    if (event.type === 'turn/start') {
      const turn = Number(data.turn) || 0
      if (turn > 0) {
        if (!state.turns || typeof state.turns !== 'object') state.turns = {}
        const previous = state.turns[turn] || {}
        state.turns[turn] = Object.assign({}, previous, {
          start: Number(event.time) || Number(previous.start) || 0,
          end: 0,
          reason: '',
        })
        state.activeTurn = turn
        state.openTurn = turn
        state.turnStartSeq = seq
        state.currentStep = 0
        state.turnHasProcessEvidence = false
      }
      return
    }

    if (event.type === 'step/start') {
      const stepNum = Number(data.step) || 0
      state.currentStep = stepNum > 0 ? stepNum : (Number(state.currentStep) || 0) + 1
      const stepTurn = Number(data.turn) || 0
      if (stepTurn > 0) state.openTurn = stepTurn
      return
    }

    if (event.type === 'agent/inbox/spliced') {
      if (!state.inbox || typeof state.inbox !== 'object') state.inbox = emptyInbox()
      applyInboxSplice(state.inbox, data, seq)
      return
    }

    // `user/message` carries the message object itself as the payload —
    // there is no `message` wrapper, unlike assistant/message and tool/result.
    if (event.type === 'user/message') {
      const source = data.source || null
      const sourceKind =
        source && typeof source === 'object' ? String(source.kind || source.type || '') : String(source || '')
      const text = textOfBlocks(data.content)
      if (userShapesLogged < 3) {
        userShapesLogged += 1
        trace('user-shape', {
          build,
          index: userShapesLogged,
          keys: Object.keys(data),
          sourceKind,
          sourceKeys: source && typeof source === 'object' ? Object.keys(source) : null,
          textHead: text.trim().slice(0, 60),
        })
      }
      if (!sourceKind || HIDDEN_CONTEXT_MESSAGE_KINDS[sourceKind]) return
      const msgId = data.id != null ? String(data.id) : ''
      const inbox = state.inbox && typeof state.inbox === 'object' ? state.inbox : null
      if (sourceKind === 'user') {
        const claimedByStep = Boolean(msgId && inbox && inbox.claimedNextStep && inbox.claimedNextStep[msgId])
        if (!claimedByStep) state.turnHasProcessEvidence = false
        const attachments = viewAttachments(data.content)
        const userRow = {
          kind: 'user',
          key: 'seq:' + seq,
          seq,
          text,
          time: Number(event.time) || 0,
        }
        if (attachments.length > 0) userRow.attachments = attachments
        state.rows.push(userRow)
        return
      }
      // Native `message.ts` classification:
      // - Messages that actually wake a new Turn (`next-turn` claim, Step-1 idle steer
      //   without a human message, empty `retry`, or waking source outside an active Turn)
      //   render as standalone `TurnTrigger` cards.
      // - Mid-turn injections (`subagent-settled`, `agent-message`, `team-message`,
      //   `tool-jobs`, `repeat-tool-reminder`, etc.) become compact `context` process rows
      //   that merge into the active Turn's ProcessGroup and fold with the Turn.
      const claimedByNextTurn = Boolean(msgId && inbox && inbox.claimedNextTurn && inbox.claimedNextTurn[msgId])
      const claimedByNextStep = Boolean(msgId && inbox && inbox.claimedNextStep && inbox.claimedNextStep[msgId])
      const hasInboxClaims = Boolean(
        inbox && (Number(inbox.nextTurnClaimSeq) >= 0 || Number(inbox.nextStepClaimSeq) >= 0),
      )
      const turnStartSeq = Number(state.turnStartSeq) || 0
      const currentStep = Number(state.currentStep) || 0
      const idleSteer = Boolean(
        claimedByNextStep &&
        !inbox.firstClaimedHumanNextStep &&
        currentStep <= 1 &&
        !state.turnHasProcessEvidence &&
        turnStartSeq > 0 &&
        Number(inbox.nextStepClaimSeq) > turnStartSeq &&
        Number(inbox.nextTurnClaimSeq) < turnStartSeq,
      )
      const emptyRetry = sourceKind === 'retry' && (!Array.isArray(data.content) || data.content.length === 0)
      const isMidTurn = Boolean(
        Number(state.openTurn) > 0 && (state.turnHasProcessEvidence === true || currentStep > 1),
      )
      const waking =
        emptyRetry ||
        claimedByNextTurn ||
        idleSteer ||
        (!hasInboxClaims && !isMidTurn && Boolean(WAKING_TRIGGER_SOURCE_KINDS[sourceKind]))
      if (waking) {
        state.turnHasProcessEvidence = false
        state.rows.push({
          kind: 'turn-trigger',
          key: 'seq:' + seq,
          seq,
          time: Number(event.time) || 0,
          source: source && typeof source === 'object' ? source : { kind: sourceKind },
          text,
          content: viewBlocks(data.content),
        })
        return
      }
      state.rows.push({
        kind: 'context',
        key: 'seq:' + seq,
        seq,
        turn: Number(data.turn) || Number(state.openTurn) || Number(state.activeTurn) || 0,
        time: Number(event.time) || 0,
        source: source && typeof source === 'object' ? source : { kind: sourceKind },
        text,
        content: viewBlocks(data.content),
      })
      return
    }

    // Only `user/message` yields a user row. A `data.message` wrapper is sent by
    // `assistant/message` and `tool/result` alone, so their roles are the only
    // ones to classify here.
    if (message && typeof message === 'object') {
      if (message.role === 'assistant') {
        // The committed message replaces the live attempt; drop the streamed
        // text so the same answer is not shown twice (once unformatted).
        state.live = null
        if (!assistantShapeLogged) {
          assistantShapeLogged = true
          const shape = viewBlocks(message.content)
          const firstText = shape.find((block) => block.type === 'text')
          trace('assistant-shape', {
            build,
            blocks: shape.map((block) => block.type),
            rawTypes: (message.content || []).map((block) => (block && block.type) || typeof block),
            textHead: firstText ? String(firstText.text || '').slice(0, 80) : null,
          })
        }
        const row = {
          kind: 'assistant',
          key: 'seq:' + seq,
          seq,
          turn: Number(data.turn) || 0,
          blocks: viewBlocks(message.content),
          usage: data.usage || null,
          time: Number(event.time) || 0,
        }
        if (Number(state.openTurn) > 0) state.turnHasProcessEvidence = true
        const provider = String(data.provider || (state.requestConfig && state.requestConfig.provider) || '')
        const model = String(data.model || (state.requestConfig && state.requestConfig.model) || '')
        if (provider || model) row.route = { provider, model }
        state.rows.push(row)
        return
      }
      if (message.role === 'tool') {
        if (Number(state.pendingPruneReemits) > 0) {
          state.pendingPruneReemits -= 1
          return
        }
        const callId = message.toolCallId || (message.source && message.source.callId)
        const evTurn = Number(data.turn) || 0
        if (
          callId &&
          state.tools[callId] === undefined &&
          Number(state.activeTurn) > 0 &&
          evTurn > 0 &&
          evTurn < Number(state.activeTurn)
        ) {
          return
        }
        if (Number(state.openTurn) > 0) state.turnHasProcessEvidence = true
        const patch = {
          result: textOfBlocks(message.content),
          status: message.isError ? 'error' : 'ok',
        }
        const toolImages = viewAttachments(message.content).filter((item) => item.type === 'image')
        if (toolImages.length > 0) patch.images = toolImages.map((item) => item.attachment)
        if (data.meta && typeof data.meta === 'object') patch.meta = data.meta
        const errObj =
          (data.error && typeof data.error === 'object' ? data.error : null) ||
          (message.error && typeof message.error === 'object' ? message.error : null)
        if (errObj) {
          patch.error = errObj
          if (errObj.code === 'interrupted') patch.status = 'stopped'
        }
        // `tool/result` carries the same turn as its call; keep the tool row
        // attributable when the call frame was not part of this window.
        if (evTurn > 0) patch.turn = evTurn
        upsertToolRow(state, callId, patch)
        return
      }
      return
    }

    if (event.type === 'request/header') {
      const config = (data.header && data.header.config) || null
      if (config && config.provider && config.model) {
        state.requestConfig = {
          provider: config.provider,
          model: config.model,
          reasoningEffort: config.reasoningEffort || '',
        }
      }
      return
    }

    // Host plugins append this after a turn that touched the workspace; the
    // summary itself is fetched on demand. Replace object reference so React
    // memos keyed on `conv.changes` invalidate immediately.
    if (event.type === 'workspace/changes') {
      const turn = resolveTurnForTrailingMeta(state, event, data)
      if (turn) {
        state.changes = Object.assign({}, state.changes, { [turn]: { seq } })
      }
      return
    }

    // Host `present` tool emits `deliverables/presented` with the turn's declared files.
    // Replace `state.presented` immutably and bump `presentedVersion` so React memos
    // pick up multi-call deliveries arriving after `tool/result`.
    if (event.type === 'deliverables/presented') {
      const turn = resolveTurnForTrailingMeta(state, event, data)
      const files = Array.isArray(data.files) ? data.files : []
      if (turn > 0 && files.length > 0) {
        const prev = state.presented && Array.isArray(state.presented[turn]) ? state.presented[turn] : []
        const list = prev.slice()
        let added = false
        for (let index = 0; index < files.length; index += 1) {
          const file = files[index]
          if (!file || typeof file !== 'object' || typeof file.path !== 'string' || !file.path.trim()) continue
          if (seq > 0 && list.some((existing) => existing.seq === seq && existing.index === index)) continue
          list.push({
            path: file.path,
            description: typeof file.description === 'string' ? file.description : '',
            seq,
            index,
          })
          added = true
        }
        if (added) {
          state.presented = Object.assign({}, state.presented, { [turn]: list })
          state.presentedVersion = (Number(state.presentedVersion) || 0) + 1
        }
      }
      return
    }

    if (event.type === 'tool/call') {
      const patch = {
        name: String(data.name || ''),
        arguments: String(data.arguments || ''),
      }
      // Both fields exist in the Host frame; no inference is needed.
      if (Number(data.turn) > 0) patch.turn = Number(data.turn)
      if (Number(state.openTurn) > 0) state.turnHasProcessEvidence = true
      if (Number(event.time) > 0) patch.time = Number(event.time)
      upsertToolRow(state, data.callId, patch)
      return
    }

    if (event.type === 'turn/end') {
      state.live = null
      const reason = data.reason || {}
      // One snapshot per turn: proves what the client actually holds.
      trace('turn-model', {
        build,
        rows: state.rows.length,
        tools: Array.from(new Set(state.rows.filter((row) => row.kind === 'tool').map((row) => row.name || ''))),
        tail: state.rows.slice(-3).map((row) => ({
          kind: row.kind,
          blocks: row.blocks ? row.blocks.map((block) => block.type) : null,
          blockTextLens: row.blocks
            ? row.blocks.map((block) => (typeof block.text === 'string' ? block.text.length : 0))
            : null,
          head:
            row.kind === 'assistant' && row.blocks
              ? String((row.blocks.find((block) => block.type === 'text') || {}).text || '').slice(0, 120)
              : null,
        })),
      })
      const turn = Number(data.turn) || 0
      if (turn > 0) {
        if (!state.turns || typeof state.turns !== 'object') state.turns = {}
        const previous = state.turns[turn] || {}
        state.turns[turn] = Object.assign({}, previous, {
          start: Number(previous.start) || 0,
          end: Number(event.time) || 0,
          reason: String(reason.kind || ''),
        })
      }
      state.activeTurn = 0
      state.openTurn = 0
      state.turnStartSeq = 0
      state.currentStep = 0
      state.turnHasProcessEvidence = false
      if (reason.kind === 'error') {
        const noticeRow = {
          kind: 'notice',
          key: 'seq:' + seq,
          seq,
          turn,
          tone: 'error',
          reasonKind: 'error',
          text: String((reason.error && reason.error.message) || '回合出错'),
        }
        const code = reason.error && reason.error.code ? String(reason.error.code) : ''
        if (code) noticeRow.code = code
        state.rows.push(noticeRow)
      } else if (reason.kind === 'aborted' || reason.kind === 'interrupted') {
        state.rows.push({
          kind: 'notice',
          key: 'seq:' + seq,
          seq,
          turn,
          tone: 'warn',
          reasonKind: String(reason.kind),
          text: '已中断',
        })
      } else if (reason.kind === 'max-tokens') {
        state.rows.push({
          kind: 'notice',
          key: 'seq:' + seq,
          seq,
          turn,
          tone: 'warn',
          reasonKind: 'max-tokens',
          text: '回答被截断，已有输出保留在对话中。发送“继续”可让模型接着输出。',
        })
      }
    }
  }

  function applyStream(state, frame) {
    if (!frame || typeof frame !== 'object') return
    if (frame.type === 'start') {
      const turn = Number(frame.turn) || 0
      state.live = {
        text: '',
        reasoning: '',
        turn,
        step: Number(frame.step) || 0,
      }
      // The stream may be the first frame that identifies the running Turn
      // after a reconnect; keep the clock/whole-turn layer on the same Turn.
      if (turn > 0) state.activeTurn = turn
      return
    }
    if (frame.type === 'chunk') {
      const chunk = frame.chunk || {}
      if (!state.live) {
        state.live = {
          text: '',
          reasoning: '',
          turn: Number(frame.turn) || 0,
          step: Number(frame.step) || 0,
        }
      }
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') state.live.text += chunk.text
      else if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') state.live.reasoning += chunk.text
      return
    }
    if (frame.type === 'end') state.live = null
  }

  function applyFrame(state, frame) {
    if (!frame || typeof frame !== 'object') return state
    if (frame.type === 'snapshot') {
      state.pendingPruneReemits = 0
      state.hasMore = Boolean(frame.hasMore)
      state.historyExhausted = false
      state.header = frame.header || null
      state.projections = frame.projections || null
      state.cursor = Number(frame.cursor) || 0
      state.rows = []
      state.tools = {}
      state.live = null
      state.turns = {}
      delete state.changes
      state.presented = {}
      state.presentedVersion = 0
      state.activeTurn = 0
      state.openTurn = 0
      state.turnStartSeq = 0
      state.currentStep = 0
      state.turnHasProcessEvidence = false
      state.inbox = emptyInbox()
      state.requestConfig = null
      state.seq = 0
      state.earliestSeq = 0
      const records = Array.isArray(frame.records) ? frame.records : []
      for (const record of records) {
        const event = record && record.event ? record.event : record
        const recSeq = Number((record && record.seq) || (event && event.seq)) || 0
        if (recSeq > 0 && (!state.earliestSeq || recSeq < state.earliestSeq)) state.earliestSeq = recSeq
        if (event && event.type) applyEvent(state, event)
      }
      if (!state.hasMore && records.length > 0) {
        const minTurn = earliestTurnOf(state)
        if (minTurn > 1 || (frame.hasMore === undefined && records.length >= 200 && state.earliestSeq > 1)) {
          state.hasMore = true
        }
      }
      // `assistantStream.activeAttempt` is the attempt already running when
      // this follow connection opened. Seed the live text so a reconnect /
      // late panel shows the answer prefix before the next delta arrives.
      const activeAttempt = frame.assistantStream && frame.assistantStream.activeAttempt
      if (activeAttempt && Array.isArray(activeAttempt.stream)) {
        const liveText = snapshotAssistantText(frame)
        if (liveText) {
          state.live = {
            text: liveText,
            reasoning: '',
            turn: Number(activeAttempt.turn) || 0,
            step: Number(activeAttempt.step) || 0,
          }
          if (state.live.turn > 0) state.activeTurn = state.live.turn
        }
      }
      return state
    }
    if (frame.type === 'event') {
      applyEvent(state, frame.event)
      return state
    }
    if (frame.type === 'assistant-stream') {
      applyStream(state, frame.frame)
      return state
    }
    return state
  }

  /** Fold a batch of frames into a view model (pure; used by tests too). */
  function buildConversation(sessionId, frames) {
    const state = createConversation(sessionId)
    for (const frame of frames || []) applyFrame(state, frame)
    return state
  }
  return {
    textOfBlocks,
    viewBlocks,
    createConversation,
    upsertToolRow,
    applyEvent,
    applyStream,
    applyFrame,
    buildConversation,
  }
}
