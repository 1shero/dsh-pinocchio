// Cap/fade & streaming bottom-follow state for expanded process/reasoning bodies.
//
// Ported/adapted from deepseek-harness (commit 4b399c39):
//   - packages/client/ui-chat/src/client/chat/ChatGroupSeat.module.css
//   - packages/client/ui-chat/src/client/chat/use-process-scroll.ts
//   - packages/client/ui-chat/src/client/chat/use-scroll-follow.ts
// Copyright (c) DeepSeek — MIT. See THIRD_PARTY_NOTICES.md.
//
// Pure functions only: no DOM, no React, no module-level mutable state.

/** Maximum height of an expanded group/reasoning body; mirrors native `min(400px, 50vh)`. */
export const GROUP_BODY_MAX_HEIGHT = 'min(400px, 50vh)'
/** Width of the edge fade in px; mirrors native 24px mask. */
export const GROUP_BODY_FADE = 24
/** Rounding/tolerance for "at the edge" checks (sub-pixel scroll offsets). */
export const GROUP_BODY_EDGE_SLACK = 1

/** Keys that express reader scroll intent and interrupt active follow animations. */
export const GROUP_BODY_SCROLL_KEYS = Object.freeze(['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '])

function metric(value) {
  const number = Number(value)
  if (!Number.isFinite(number) || number < 0) return 0
  return number
}

/**
 * Classify one metrics snapshot of a capped scrollport body.
 *
 * @param {{scrollTop?: number, clientHeight?: number, scrollHeight?: number}} [metrics]
 * @returns {{
 *   scrollTop: number, clientHeight: number, scrollHeight: number, floor: number,
 *   overflow: boolean, atStart: boolean, atEnd: boolean,
 *   fadeTop: boolean, fadeBottom: boolean,
 * }}
 */
export function classifyGroupBody(metrics) {
  const source = metrics !== null && typeof metrics === 'object' ? metrics : {}
  const scrollTop = Math.max(0, metric(source.scrollTop))
  const clientHeight = metric(source.clientHeight)
  const scrollHeight = Math.max(clientHeight, metric(source.scrollHeight))
  const overflow = scrollHeight > clientHeight + GROUP_BODY_EDGE_SLACK
  const atStart = scrollTop <= GROUP_BODY_EDGE_SLACK
  const atEnd = !overflow || scrollTop + clientHeight >= scrollHeight - GROUP_BODY_EDGE_SLACK
  return {
    scrollTop,
    clientHeight,
    scrollHeight,
    overflow,
    atStart,
    atEnd,
    fadeTop: overflow && !atStart,
    fadeBottom: overflow && !atEnd,
  }
}

/**
 * The `data-*` attribute bag rendered on `.fm-ai-process-body`.
 */
export function groupBodyAttributes(metrics) {
  const state = classifyGroupBody(metrics)
  return {
    'data-overflow': state.overflow ? 'true' : 'false',
    'data-fade-top': state.fadeTop ? 'true' : 'false',
    'data-fade-bottom': state.fadeBottom ? 'true' : 'false',
  }
}

/**
 * Create per-instance scroll-follow state (mirrors native `useProcessScroll` / `ScrollFollow`).
 *
 * @param {{ live?: boolean }} [options]
 * @returns {{ following: boolean, initialPosition: 'top'|'bottom'|null, sampledTop: number|undefined }}
 */
export function createProcessFollowState(options) {
  const live = Boolean(options && options.live)
  return {
    following: live,
    initialPosition: live ? 'bottom' : 'top',
    sampledTop: undefined,
    smoothRange: null,
  }
}

/**
 * Pure step transition for a capped scrollport (`useProcessScroll` logic).
 *
 * - On initial `'open'` / `'resize'` while `initialPosition` is set: jumps to
 *   `floor` (if `'bottom'`) or `0` (if `'top'`), sets `following` accordingly.
 * - On `'scroll'`: samples reader position; scrolling up beyond slack pauses
 *   auto-follow, scrolling back to the bottom re-enables auto-follow.
 * - On `'resize'` (content grew): if `following` is active and not already at
 *   floor, requests scrolling to `floor`.
 *
 * @param {{ following: boolean, initialPosition: 'top'|'bottom'|null, sampledTop: number|undefined }} follow
 * @param {{ scrollTop?: number, clientHeight?: number, scrollHeight?: number }} metrics
 * @param {'open'|'resize'|'scroll'} cause
 * @returns {{ scrollTo: number|null, behavior: 'instant'|'smooth', following: boolean, state: ReturnType<typeof classifyGroupBody> }}
 */
export function stepProcessScroll(follow, metrics, cause) {
  const state = classifyGroupBody(metrics)
  const floor = Math.max(0, state.scrollHeight - state.clientHeight)
  const nearBottom = Math.abs(floor - state.scrollTop) <= GROUP_BODY_EDGE_SLACK

  if (follow.initialPosition !== null && (cause === 'open' || cause === 'resize')) {
    const position = follow.initialPosition
    follow.initialPosition = null
    follow.smoothRange = null
    const target = position === 'bottom' ? floor : 0
    follow.following = position === 'bottom'
    follow.sampledTop = target
    const nextState = classifyGroupBody({
      scrollTop: target,
      clientHeight: state.clientHeight,
      scrollHeight: state.scrollHeight,
    })
    return { scrollTo: target, behavior: 'instant', following: follow.following, state: nextState }
  }

  if (cause === 'scroll') {
    const range = follow.smoothRange
    if (range && state.scrollTop >= range.from - 0.5 && state.scrollTop <= range.to + 0.5) {
      range.from = Math.max(range.from, state.scrollTop)
      if (nearBottom || Math.abs(state.scrollTop - range.to) <= 0.5) {
        follow.smoothRange = null
      }
      follow.sampledTop = state.scrollTop
      return { scrollTo: null, behavior: 'instant', following: follow.following, state }
    }
    const hadSmooth = Boolean(range)
    follow.smoothRange = null
    const movedByReader =
      hadSmooth || follow.sampledTop === undefined || Math.abs(state.scrollTop - follow.sampledTop) > 0.5
    follow.sampledTop = state.scrollTop
    if (movedByReader) follow.following = nearBottom
    return { scrollTo: null, behavior: 'instant', following: follow.following, state }
  }

  // cause === 'resize' (content grew or viewport changed)
  if (follow.following && !nearBottom) {
    follow.smoothRange = { from: state.scrollTop, to: floor }
    follow.sampledTop = state.scrollTop
    const nextState = classifyGroupBody({
      scrollTop: floor,
      clientHeight: state.clientHeight,
      scrollHeight: state.scrollHeight,
    })
    return { scrollTo: floor, behavior: 'smooth', following: true, state: nextState }
  }
  follow.smoothRange = null
  follow.sampledTop = state.scrollTop
  return { scrollTo: null, behavior: 'instant', following: follow.following, state }
}
