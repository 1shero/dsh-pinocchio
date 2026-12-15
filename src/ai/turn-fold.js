// Whole-turn process folding and running-tail derivation for the plugin
// transcript (wave 8 P1, docs/wiki/ai-parallel/wave7/native-rendering.md §5.1).
//
// Native Chat shows one TurnProcess control per closed Turn and hides every
// process member under it, while answers stay visible. The plugin's row model
// is flatter (`process`, `tool-group`, individual `tool`/reasoning rows), so
// this module inserts one synthetic `turn-process` row before the first
// process row of each closed Turn and exposes the keys/membership the column
// needs to hide those rows together.
//
// Everything is fail-closed:
//   - rows without a positive turn never form a turn group;
//   - a Turn that is still running gets no control and stays expanded;
//   - aborted/failed Turns and Turns interrupted by an input after process
//     evidence stay expanded and are not collapsible;
//   - missing start/end timestamps never become a fabricated duration.
//
// Pure: no DOM, React, timer or module-level state. The caller owns the open
// state and the clock.

import { rowHasText } from './rows.js'

/** Synthetic row kind inserted for a closed Turn with process content. */
export const TURN_PROCESS_KIND = 'turn-process'

/**
 * Is this derived row part of a Turn's process content (not an answer)?
 * Mirrors `deriveRows`: tools, tool groups and assistant rows without text.
 *
 * @param {object} row Derived row.
 * @returns {boolean} True when whole-turn folding may hide the row.
 */
export function isProcessDerivedRow(row) {
  if (!row || typeof row !== 'object') return false
  if (row.kind === 'process' || row.kind === 'tool-group' || row.kind === 'tool' || row.kind === 'context') return true
  if (row.kind === 'assistant') return !rowHasText(row)
  return false
}

function rowTurn(row) {
  const turn = Number(row && row.turn)
  return Number.isFinite(turn) && turn > 0 ? turn : 0
}

function rowTime(row) {
  const time = Number(row && row.time)
  return Number.isFinite(time) && time > 0 ? time : 0
}

function toolCountOf(row) {
  if (!row) return 0
  if (row.kind === 'tool') return 1
  if (Array.isArray(row.rows)) return row.rows.reduce((sum, member) => sum + toolCountOf(member), 0)
  return 0
}

/**
 * Resolve the Turn the running tail belongs to. Preference order: the reducer's
 * `activeTurn`, the live stream frame's `turn`, then the highest Turn present in
 * the committed rows. A missing value returns 0 and callers fail closed.
 *
 * @param {object|null} conv Conversation state (`activeTurn`, `live.turn`).
 * @param {Array<object>} rows Derived rows.
 * @returns {number} Positive Turn number or 0.
 */
export function resolveActiveTurn(conv, rows) {
  const explicit = Number(conv && conv.activeTurn)
  if (Number.isFinite(explicit) && explicit > 0) return explicit
  const liveTurn = Number(conv && conv.live && conv.live.turn)
  if (Number.isFinite(liveTurn) && liveTurn > 0) return liveTurn
  let highest = 0
  for (const row of rows || []) {
    const turn = rowTurn(row)
    if (turn > highest) highest = turn
  }
  return highest
}

/**
 * Exact Turn start time from the parsed `turn/start` metadata, with a row-based
 * fallback. Never returns a duration from a missing bound.
 *
 * @param {object|null} conv Conversation state (`turns[turn].start`).
 * @param {number} turn Turn number.
 * @param {number} [fallback] Row-derived fallback timestamp.
 * @returns {number} Timestamp in ms, or 0.
 */
export function turnStartTime(conv, turn, fallback) {
  const meta = conv && conv.turns && conv.turns[turn]
  const start = Number(meta && meta.start)
  if (Number.isFinite(start) && start > 0) return start
  const value = Number(fallback)
  return Number.isFinite(value) && value > 0 ? value : 0
}

/** Exact Turn end time from `turn/end`, with a row-based fallback. */
export function turnEndTime(conv, turn, fallback) {
  const meta = conv && conv.turns && conv.turns[turn]
  const end = Number(meta && meta.end)
  if (Number.isFinite(end) && end > 0) return end
  const value = Number(fallback)
  return Number.isFinite(value) && value > 0 ? value : 0
}

/**
 * Approximate the running Turn's start when `turn/start` did not arrive.
 * Uses the nearest user row before the Turn's first committed row, then the
 * first row time of the Turn, then the latest user row. This is a documented
 * approximation; 0 means "show 深度求索中 without a duration".
 *
 * @param {Array<object>} rows Derived rows.
 * @param {number} turn Active Turn (0 when unknown).
 * @returns {number} Approximate start timestamp in ms, or 0.
 */
export function approximateRunningStart(rows, turn) {
  const list = Array.isArray(rows) ? rows : []
  if (turn > 0) {
    const first = list.findIndex((row) => rowTurn(row) === turn)
    if (first >= 0) {
      for (let index = first - 1; index >= 0; index -= 1) {
        if (
          list[index] &&
          (list[index].kind === 'user' || list[index].kind === 'turn-trigger') &&
          rowTime(list[index]) > 0
        )
          return rowTime(list[index])
      }
      const firstTime = rowTime(list[first])
      if (firstTime > 0) return firstTime
    }
  }
  for (let index = list.length - 1; index >= 0; index -= 1) {
    if (list[index] && (list[index].kind === 'user' || list[index].kind === 'turn-trigger') && rowTime(list[index]) > 0)
      return rowTime(list[index])
  }
  return 0
}

/**
 * Running-tail state for the column. `visible` is false once the Turn is no
 * longer running, so a completed answer can never keep a duplicate running row.
 *
 * @param {{ conv?: object|null, rows?: Array<object>, busy?: boolean, activeTurn?: number }} input
 * @returns {{ visible: boolean, startTime: number, turn: number }}
 */
export function runningTailState(input) {
  const source = input && typeof input === 'object' ? input : {}
  if (source.busy !== true) return { visible: false, startTime: 0, turn: 0 }
  const rows = Array.isArray(source.rows) ? source.rows : []
  const turn = Number(source.activeTurn) > 0 ? Number(source.activeTurn) : resolveActiveTurn(source.conv, rows)
  const exact = turnStartTime(source.conv, turn, 0)
  const startTime = exact > 0 ? exact : approximateRunningStart(rows, turn)
  return { visible: true, startTime, turn }
}

function collectProcessRows(rows) {
  const list = Array.isArray(rows) ? rows : []
  const turns = new Map()
  for (let index = 0; index < list.length; index += 1) {
    const row = list[index]
    const turn = rowTurn(row)
    if (turn <= 0) continue
    let info = turns.get(turn)
    if (!info) {
      info = {
        turn,
        firstIndex: index,
        lastTurnRowIndex: index,
        firstProcessIndex: -1,
        processKeys: [],
        toolCount: 0,
        status: '',
        hasAnswer: false,
        startTime: 0,
        endTime: 0,
      }
      turns.set(turn, info)
    }
    info.lastTurnRowIndex = index
    const time = rowTime(row)
    if (time > 0) {
      if (info.startTime === 0 || time < info.startTime) info.startTime = time
      if (time > info.endTime) info.endTime = time
    }
    if (isProcessDerivedRow(row)) {
      if (info.firstProcessIndex < 0) info.firstProcessIndex = index
      info.processKeys.push(row.key)
      info.toolCount += toolCountOf(row)
    } else if (row.kind === 'assistant' && rowHasText(row)) {
      info.hasAnswer = true
    }
    if (row.kind === 'notice') {
      if (row.tone === 'error') info.status = 'failed'
      else if (
        (row.tone === 'warn' || row.tone === 'interrupted' || row.tone === 'stopped') &&
        info.status !== 'failed'
      )
        info.status = 'stopped'
    }
  }
  // A user/steering row between the Turn's first row and its last evidence means
  // the Turn was interrupted mid-process. Native keeps such a Turn expanded.
  for (const info of turns.values()) {
    for (let index = info.firstIndex + 1; index <= info.lastTurnRowIndex; index += 1) {
      if (list[index] && list[index].kind === 'user') {
        info.interleavedInput = true
        break
      }
    }
  }
  return turns
}

function createBar(info, foldable) {
  return {
    kind: TURN_PROCESS_KIND,
    key: 'turn-process:' + info.turn,
    turn: info.turn,
    status: info.status,
    foldable,
    alwaysOpen: !foldable,
    defaultCollapsed: foldable,
    processKeys: info.processKeys.slice(),
    processCount: info.processKeys.length,
    toolCount: info.toolCount,
    hasAnswer: info.hasAnswer,
    startTime: info.startTime,
    endTime: info.endTime,
  }
}

/**
 * Insert the Turn-level process controls and compute fold metadata.
 *
 * The returned `rows` keep every original row (plus one `turn-process` row
 * before the first process row of each closed Turn), so the column can keep the
 * logical/mounted row contract while hiding members with `hidden`. `turns`
 * carries the per-Turn resolved state used for open-state decisions.
 *
 * @param {Array<object>} rows Output of `deriveRows`.
 * @param {{ busy?: boolean, activeTurn?: number }} [options]
 * @returns {{ rows: Array<object>, turns: Array<object> }}
 */
export function groupTurnProcesses(rows, options) {
  const source = Array.isArray(rows) ? rows : []
  const config = options && typeof options === 'object' ? options : {}
  const busy = config.busy === true || config.waitingForInput === true
  const activeTurn = Number(config.activeTurn) > 0 ? Number(config.activeTurn) : 0
  const infos = collectProcessRows(source)
  const bars = new Map()

  for (const info of infos.values()) {
    // A Turn is open while it is the active running Turn, or while the caller
    // has no evidence of which Turn is active. Closed fails open under doubt.
    info.closed = !busy || (activeTurn > 0 && info.turn < activeTurn)
    info.interleavedInput = info.interleavedInput === true
    info.foldable = info.closed && info.status === '' && !info.interleavedInput && info.processKeys.length > 0
    info.defaultCollapsed = info.foldable
    if (info.closed && info.processKeys.length > 0) bars.set(info.turn, createBar(info, info.foldable))
  }

  const out = []
  for (let index = 0; index < source.length; index += 1) {
    const row = source[index]
    const turn = rowTurn(row)
    const info = turn > 0 ? infos.get(turn) : null
    if (info && bars.has(turn) && index === info.firstProcessIndex) out.push(bars.get(turn))
    out.push(row)
  }
  return { rows: out, turns: Array.from(infos.values()) }
}

/**
 * True when a whole-turn fold hides this row. Answers are never process rows,
 * and rows without positive turn evidence are never hidden.
 *
 * @param {object} row Derived row.
 * @param {Set<number>} foldedTurns Turns whose process content is collapsed.
 * @returns {boolean} True when the column should render the row with `hidden`.
 */
export function isTurnProcessHidden(row, foldedTurns) {
  if (!isProcessDerivedRow(row)) return false
  const turn = rowTurn(row)
  return turn > 0 && Boolean(foldedTurns) && foldedTurns.has(turn)
}

/**
 * Compute the effective open state for a Turn control. A non-foldable control
 * is always open; otherwise the user override wins over the default.
 *
 * @param {object} bar `turn-process` row.
 * @param {boolean|undefined} override User choice for this Turn.
 * @returns {boolean} True when process content stays visible.
 */
export function turnProcessOpen(bar, override) {
  if (!bar || bar.foldable !== true) return true
  if (typeof override === 'boolean') return override
  return bar.defaultCollapsed !== true
}

/**
 * Mount map for the turn tails after whole-turn folding.
 *
 * A collapsed Turn hides its process vitems, and the P0 tail anchor can be one
 * of them (a trailing tool row). Re-home such a tail onto the last visible row
 * of the same run so copy/fork/usage/ChangedFiles never disappear when the Turn
 * is folded. The tail still lives inside a `.fm-ai-vitem`, so the virtual-window
 * item count and spacer math are unchanged.
 *
 * When the anchor is not hidden, the tail keeps the anchor `applyTurnTails`
 * chose; the fallback never invents an anchor outside the tail's own Turn.
 *
 * @param {Array<object>} tails `turn-tail` rows returned by `applyTurnTails`.
 * @param {Array<object>} derivedRows Display rows the fold ran on.
 * @param {Set<number>} foldedTurns Turns whose process content is collapsed.
 * @returns {Map<string, object>} Mount row key -> tail rendered inside that vitem.
 */
export function rehomeFoldedTurnTails(tails, derivedRows, foldedTurns) {
  const mounts = new Map()
  const tailList = Array.isArray(tails) ? tails : []
  const rows = Array.isArray(derivedRows) ? derivedRows : []
  if (tailList.length === 0) return mounts
  const indexByKey = new Map()
  const hiddenByKey = new Map()
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]
    if (!row || typeof row.key !== 'string') continue
    indexByKey.set(row.key, index)
    hiddenByKey.set(row.key, isTurnProcessHidden(row, foldedTurns))
  }
  for (const tail of tailList) {
    if (!tail || typeof tail !== 'object') continue
    let mountKey = tail.anchorKey
    if (hiddenByKey.get(mountKey)) {
      const anchorIndex = indexByKey.get(mountKey)
      // Walk back inside the same Turn run only; user/notice/... rows are hard
      // boundaries, exactly like the tail derivation itself.
      for (let index = anchorIndex === undefined ? -1 : anchorIndex; index >= 0; index -= 1) {
        const row = rows[index]
        if (!row || Number(row.turn) !== Number(tail.turn)) break
        const kind = String(row.kind || '')
        if (
          kind === 'user' ||
          kind === 'turn-trigger' ||
          kind === 'pending' ||
          kind === 'notice' ||
          kind === 'approval' ||
          kind === 'question' ||
          kind === 'artifact'
        )
          break
        if (!hiddenByKey.get(row.key) && kind !== 'turn-tail') {
          mountKey = row.key
          break
        }
      }
    }
    mounts.set(mountKey, tail)
  }
  return mounts
}

/**
 * Folded turns for the current render: only foldable controls whose effective
 * open state is false. Running/failed/interleaved turns never enter the set.
 *
 * @param {Array<object>} bars `turn-process` rows.
 * @param {Record<number, boolean>|Map<number, boolean>} overrides User choices.
 * @returns {Set<number>} Turns to hide.
 */
export function foldedTurnSet(bars, overrides) {
  const folded = new Set()
  const read = (turn) => {
    if (!overrides) return undefined
    if (typeof overrides.get === 'function') return overrides.get(turn)
    return overrides[turn]
  }
  for (const bar of bars || []) {
    if (!bar || bar.kind !== TURN_PROCESS_KIND) continue
    if (!turnProcessOpen(bar, read(bar.turn))) folded.add(bar.turn)
  }
  return folded
}
