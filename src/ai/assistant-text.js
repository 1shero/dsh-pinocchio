/**
 * Read the assistant text out of the Host's assistant-stream payloads.
 *
 * Two wire shapes matter for the card:
 *
 * 1. `session/follow` opening snapshot (`SessionFollowFrame`):
 *
 *      { type: 'snapshot', assistantStream?: {
 *          revision,
 *          activeAttempt?: {
 *            attemptId, startedAfterSeq, turn, step, nextIndex,
 *            stream: AssistantStreamRecord[]   // compact stream so far
 *          }
 *        },
 *        records, ... }
 *
 *    `activeAttempt` is the text of an attempt that is *already running* when
 *    this connection opens. Without reading it, following a session that began
 *    generating before the panel opened would only show deltas from the next
 *    chunk (often never, e.g. while waiting on a tool call).
 *
 * 2. Durable `event` frames carrying `assistant/message` or
 *    `assistant/attempt`; both embed the same compact stream (`data.stream`) at
 *    settlement time.
 *
 * Compact record shape (`AssistantStreamRecord`):
 *   { type: 'text-chunks', time0, index, dt, texts }
 *   { type: 'reasoning-chunks', ... }
 *   { type: 'tool-call-chunks', ... }
 *   { type: 'chunk', time, chunk: StreamChunk }
 *
 * Only text content is folded here. Reasoning/tool rows are folded by
 * `process-rows.js` for the busy card; this module remains the text-only
 * answer path and the result is only presentation text. It never feeds the
 * workspace statistics (M9.3 §7.6).
 */

/** Cap retained presentation text. The card only renders two lines. */
export const ASSISTANT_TEXT_MAX = 4000

function appendText(blocks, index, text) {
  if (typeof text !== 'string' || !text) return
  const key = Number.isFinite(Number(index)) ? Number(index) : blocks.length
  let block = blocks.find((item) => item.index === key)
  if (!block) {
    block = { index: key, text: '' }
    blocks.push(block)
  }
  block.text += text
}

/**
 * Fold compact assistant-stream records into the visible answer prefix.
 * Text blocks keep the order they first appeared in; a new block index starts a
 * new line so two separate text blocks are not glued together.
 */
export function textFromCompactStream(stream, max) {
  const limit = Math.max(1, Number(max) || ASSISTANT_TEXT_MAX)
  if (!Array.isArray(stream)) return ''
  const blocks = []
  for (const record of stream) {
    if (!record || typeof record !== 'object') continue
    if (record.type === 'text-chunks' && Array.isArray(record.texts)) {
      for (const text of record.texts) appendText(blocks, record.index, text)
      continue
    }
    if (record.type === 'chunk' && record.chunk && typeof record.chunk === 'object') {
      const chunk = record.chunk
      if (chunk.type === 'text-delta') appendText(blocks, chunk.index, chunk.text)
    }
  }
  const joined = blocks.map((block) => block.text).join('\n')
  if (joined.length <= limit) return joined
  return joined.slice(0, limit)
}

/** Text of the in-flight attempt carried by a `session/follow` snapshot. */
export function snapshotAssistantText(frame, max) {
  const baseline = frame && typeof frame === 'object' ? frame.assistantStream : null
  const attempt = baseline && typeof baseline === 'object' ? baseline.activeAttempt : null
  if (!attempt || !Array.isArray(attempt.stream)) return ''
  return textFromCompactStream(attempt.stream, max)
}

/**
 * Text of a durable assistant settlement event (`assistant/message` or
 * `assistant/attempt`). Falls back to the message text blocks when an older
 * Host does not ship `data.stream`.
 */
export function eventAssistantText(event, max) {
  if (!event || typeof event !== 'object') return ''
  const data = event.data && typeof event.data === 'object' ? event.data : null
  if (!data) return ''
  if (Array.isArray(data.stream)) return textFromCompactStream(data.stream, max)
  const message = data.message && typeof data.message === 'object' ? data.message : null
  const content = message && Array.isArray(message.content) ? message.content : null
  if (!content) return ''
  const parts = []
  for (const block of content) {
    if (!block || typeof block !== 'object' || block.type !== 'text') continue
    if (typeof block.text === 'string' && block.text) parts.push(block.text)
  }
  const joined = parts.join('\n')
  const limit = Math.max(1, Number(max) || ASSISTANT_TEXT_MAX)
  return joined.length <= limit ? joined : joined.slice(0, limit)
}
