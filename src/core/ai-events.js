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
