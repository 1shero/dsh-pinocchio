/**
 * Shared canonical AI session event classifiers and compaction/prune replay filter
 * (`src/core/ai-events.js`).
 * Layer 0 (`core`): zero plugin dependencies, zero module-level mutable state.
 *
 * Shared by Host (`lib/ai-phase-service.js`, `lib/ai-turn-diff.js`) and Client
 * (`src/ai/conversation.js`) so silent harness injections and compaction/prune
 * tool-result re-emits are classified identically on both sides.
 */

/** Silent internal `user/message` kinds injected by DSH harness — never render as TurnTrigger or open a turn. */
export const SILENT_USER_MESSAGE_KINDS = Object.freeze({
  'compact-checkpoint': 1,
  'runtime-context': 1,
  'skill-catalog': 1,
  'time-context': 1,
  'user-approval': 1,
  'repeat-tool-reminder': 1,
  'skill-invocation': 1,
})

export function isSilentUserMessageKind(kind) {
  return Boolean(kind && SILENT_USER_MESSAGE_KINDS[String(kind)])
}

/**
 * Stage 0 system-wakeup kinds silently folded into the preceding human user
 * message inside a schedule time block (extending endTs/endSeq/files and recording
 * `foldedCount` / `foldedKinds` without creating spurious schedule rows).
 */
export const SILENT_WAKEUP_FOLD_KINDS = Object.freeze({
  'subagent-settled': true,
  'tool-jobs': true,
  goal: true,
  'agent-message': true,
})

/**
 * Scheduled / external trigger kinds kept as labeled independent rows
 * (e.g. `[定时]` / `[Webhook]`).
 */
export const LABELED_SCHEDULE_TRIGGER_KINDS = Object.freeze({
  cron: true,
  schedule: true,
  webhook: true,
})

export function isSilentWakeupKind(triggerKind) {
  const k = String(triggerKind || '')
    .trim()
    .toLowerCase()
  return Boolean(k && Object.prototype.hasOwnProperty.call(SILENT_WAKEUP_FOLD_KINDS, k))
}

export function isLabeledScheduleKind(triggerKind) {
  const k = String(triggerKind || '')
    .trim()
    .toLowerCase()
  return Boolean(k && Object.prototype.hasOwnProperty.call(LABELED_SCHEDULE_TRIGGER_KINDS, k))
}

export function isCompactionMetaEventType(evType) {
  return evType === 'compaction/start' || evType === 'compaction/summary' || evType === 'compaction/end'
}

export function isToolResultEvent(evType, data) {
  return (
    evType === 'tool/result' ||
    evType === 'tool_result' ||
    Boolean(data && data.message && typeof data.message === 'object' && data.message.role === 'tool')
  )
}

/**
 * Per-scan stateful filter that skips compaction metadata events and the
 * `shadowedSeqs.length` re-emitted `tool/result` records following each
 * `compaction/prune` event so old turns never inherit future seqs or stale errors.
 */
export function createCompactionPruneTracker() {
  let pendingPruneReemits = 0
  return {
    shouldSkip(evType, data) {
      if (evType === 'compaction/prune') {
        const count =
          data && Array.isArray(data.shadowedSeqs) && data.shadowedSeqs.length > 0 ? data.shadowedSeqs.length : 1
        pendingPruneReemits += count
        return true
      }
      if (isCompactionMetaEventType(evType)) return true
      if (pendingPruneReemits > 0 && isToolResultEvent(evType, data)) {
        pendingPruneReemits -= 1
        return true
      }
      return false
    },
    pending() {
      return pendingPruneReemits
    },
  }
}
