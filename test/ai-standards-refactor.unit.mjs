/**
 * Direct unit tests for the shared Layer-0 AI modules and Standards fixes:
 * - `src/core/ai-text-diff.js` (splitDiffLines, computeLineDiffCounts, computeUnifiedEditLines, parseApplyPatchSections)
 * - `src/core/ai-events.js` (SILENT_USER_MESSAGE_KINDS, compaction/prune replay tracker)
 * - `src/windows/drag-shield.js` (optional cursor parameter) & `src/ai/timeline-drag.js` (paired show/hide)
 * - `src/ai/phase-client.js` (injected `deps.now` clock)
 * - `src/ai/phase-editor.js` (`hydratePhasesRealSeqs`)
 * - `src/ai/phase-sticky-collapse.js` (`resolvePhaseCollapseAnchor`)
 */
import assert from 'node:assert/strict'
import {
  DEFAULT_MAX_LCS_CELLS,
  computeLineDiffCounts,
  computeUnifiedEditLines,
  parseApplyPatchSections,
  splitDiffLines,
} from '../src/core/ai-text-diff.js'
import {
  SILENT_USER_MESSAGE_KINDS,
  createCompactionPruneTracker,
  isCompactionMetaEventType,
  isSilentUserMessageKind,
  isToolResultEvent,
} from '../src/core/ai-events.js'
import { createDragShield } from '../src/windows/drag-shield.js'
import { createTimelineDividerDragger } from '../src/ai/timeline-drag.js'
import { createPhaseClient } from '../src/ai/phase-client.js'
import { hydratePhasesRealSeqs } from '../src/ai/phase-editor.js'
import { resolvePhaseCollapseAnchor } from '../src/ai/phase-sticky-collapse.js'

// 1. src/core/ai-text-diff.js
{
  assert.deepEqual(splitDiffLines(''), [])
  assert.deepEqual(splitDiffLines(null), [])
  assert.deepEqual(splitDiffLines('a\r\nb\r\n'), ['a', 'b'])
  assert.deepEqual(splitDiffLines('single'), ['single'])

  // 1:1 parity between fast O(n) counts and full unified LCS lines
  const before = 'line1\nline2\nline3\nline4\nline5\n'
  const after = 'line1\nline2-mod\nline3\ninserted\nline5\n'
  const counts = computeLineDiffCounts(before, after)
  const unified = computeUnifiedEditLines(before, after)
  assert.deepEqual(counts, { added: 2, removed: 2 })
  assert.equal(unified.added, counts.added)
  assert.equal(unified.removed, counts.removed)
  assert.equal(unified.oldCount, 5)
  assert.equal(unified.newCount, 5)
  assert.ok(unified.lines.includes(' line1'))
  assert.ok(unified.lines.includes('-line2'))
  assert.ok(unified.lines.includes('+line2-mod'))
  assert.ok(unified.lines.includes('-line4'))
  assert.ok(unified.lines.includes('+inserted'))

  // Cell cap fallback behaves identically on both paths
  const capCounts = computeLineDiffCounts('a\nb\nc', 'x\ny\nz', 4)
  const capUnified = computeUnifiedEditLines('a\nb\nc', 'x\ny\nz', 4)
  assert.deepEqual(capCounts, { added: 3, removed: 3 })
  assert.equal(capUnified.added, 3)
  assert.equal(capUnified.removed, 3)
  assert.equal(DEFAULT_MAX_LCS_CELLS, 160000)

  // apply_patch parsing across Add / Update / Delete / Move to / End Patch
  const patch = [
    '*** Begin Patch',
    '*** Add File: src/new.js',
    '+export const a = 1',
    'raw line without plus',
    '*** Update File: src/mod.js',
    '@@ -1,2 +1,2 @@',
    ' keep',
    '-old',
    '+new1',
    '+new2',
    '*** Delete File: src/gone.js',
    '-bye',
    '*** End Patch',
  ].join('\r\n')
  const sections = parseApplyPatchSections(patch)
  assert.equal(sections.length, 3)
  assert.equal(sections[0].op, 'Add')
  assert.equal(sections[0].path, 'src/new.js')
  assert.equal(sections[0].added, 2)
  assert.equal(sections[0].removed, 0)
  assert.equal(sections[1].op, 'Update')
  assert.equal(sections[1].added, 2)
  assert.equal(sections[1].removed, 1)
  assert.equal(sections[2].op, 'Delete')
  assert.equal(sections[2].removed, 1)
  assert.deepEqual(parseApplyPatchSections(null), [])
}

// 2. src/core/ai-events.js
{
  assert.equal(Object.isFrozen(SILENT_USER_MESSAGE_KINDS), true)
  assert.equal(isSilentUserMessageKind('repeat-tool-reminder'), true)
  assert.equal(isSilentUserMessageKind('compact-checkpoint'), true)
  assert.equal(isSilentUserMessageKind('user'), false)
  assert.equal(isSilentUserMessageKind(''), false)

  assert.equal(isCompactionMetaEventType('compaction/start'), true)
  assert.equal(isCompactionMetaEventType('compaction/summary'), true)
  assert.equal(isCompactionMetaEventType('compaction/end'), true)
  assert.equal(isCompactionMetaEventType('compaction/prune'), false)

  assert.equal(isToolResultEvent('tool/result', null), true)
  assert.equal(isToolResultEvent('tool_result', null), true)
  assert.equal(isToolResultEvent('message', { message: { role: 'tool' } }), true)
  assert.equal(isToolResultEvent('assistant/message', { message: { role: 'assistant' } }), false)

  const tracker = createCompactionPruneTracker()
  assert.equal(tracker.shouldSkip('compaction/prune', { shadowedSeqs: [10, 11] }), true)
  assert.equal(tracker.pending(), 2)
  assert.equal(tracker.shouldSkip('compaction/summary', {}), true)
  // Non-tool events do not consume pending prune count
  assert.equal(tracker.shouldSkip('assistant/message', {}), false)
  assert.equal(tracker.pending(), 2)
  assert.equal(tracker.shouldSkip('tool/result', {}), true)
  assert.equal(tracker.shouldSkip('message', { message: { role: 'tool' } }), true)
  assert.equal(tracker.pending(), 0)
  // Subsequent real tool result passes through
  assert.equal(tracker.shouldSkip('tool/result', {}), false)
}

// 3. src/windows/drag-shield.js (cursor) & src/ai/timeline-drag.js (paired Drag Shield lifecycle)
{
  const appended = []
  const origDoc = globalThis.document
  const origWin = globalThis.window
  const fakeBody = {
    classList: {
      added: new Set(),
      add(c) {
        this.added.add(c)
      },
      remove(c) {
        this.added.delete(c)
      },
    },
    appendChild(el) {
      el.parentNode = fakeBody
      appended.push(el)
    },
    removeChild(el) {
      el.parentNode = null
      const idx = appended.indexOf(el)
      if (idx >= 0) appended.splice(idx, 1)
    },
  }
  const winListeners = new Map()
  globalThis.document = {
    body: fakeBody,
    createElement(tag) {
      return { tagName: tag, className: '', style: {}, parentNode: null }
    },
  }
  globalThis.window = {
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, new Set())
      winListeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      if (winListeners.has(type)) winListeners.get(type).delete(fn)
    },
  }

  try {
    const shield = createDragShield()
    assert.equal(shield.active(), false)
    shield.show('ns-resize')
    assert.equal(shield.active(), true)
    assert.equal(appended.length, 1)
    assert.equal(appended[0].className, 'fm-drag-shield')
    assert.equal(appended[0].style.cursor, 'ns-resize')
    shield.show('ew-resize')
    assert.equal(appended[0].style.cursor, 'ew-resize')
    shield.hide()
    assert.equal(shield.active(), false)
    assert.equal(appended.length, 0)

    // Verify timeline divider drag calls shield.show('ns-resize') and pairs hide() on blur / cancel / pointerup
    const shieldEvents = []
    const spyShield = {
      show(cursor) {
        shieldEvents.push(['show', cursor])
      },
      hide() {
        shieldEvents.push(['hide'])
      },
    }
    const draft = {
      phases: [
        { phaseId: 'p1', startTurn: 1, endTurn: 2, loaded: true },
        { phaseId: 'p2', startTurn: 3, endTurn: 4, loaded: true },
      ],
    }
    const dragCleanupRef = { current: null }
    const startDrag = createTimelineDividerDragger({
      listRef: { current: { querySelector: () => null } },
      editDraftRef: { current: draft },
      undoStackRef: { current: [] },
      dragStateRef: { current: null },
      dragCleanupRef,
      dragLayoutSyncedRef: { current: true },
      shield: spyShield,
      cloneEditDraft: (d) => ({ phases: d.phases.map((p) => Object.assign({}, p)) }),
      setCrossedTurn: () => {},
      setDraggingDividerKey: () => {},
      setUndoStack: () => {},
      applyDraftChange: () => {},
    })

    // pointerup exit
    startDrag({ clientY: 100, preventDefault() {} }, 0, false, { editMode: true, totalTurns: 4 })
    assert.deepEqual(shieldEvents, [['show', 'ns-resize']])
    assert.equal(fakeBody.classList.added.has('fm-ed-dragging'), true)
    for (const fn of Array.from(winListeners.get('pointerup') || [])) fn()
    assert.deepEqual(shieldEvents, [['show', 'ns-resize'], ['hide']])
    assert.equal(fakeBody.classList.added.has('fm-ed-dragging'), false)

    // blur exit
    shieldEvents.length = 0
    startDrag({ clientY: 120, preventDefault() {} }, 0, false, { editMode: true, totalTurns: 4 })
    for (const fn of Array.from(winListeners.get('blur') || [])) fn()
    assert.deepEqual(shieldEvents, [['show', 'ns-resize'], ['hide']])

    // unmount cleanup exit
    shieldEvents.length = 0
    startDrag({ clientY: 140, preventDefault() {} }, 0, false, { editMode: true, totalTurns: 4 })
    assert.equal(typeof dragCleanupRef.current, 'function')
    dragCleanupRef.current()
    assert.deepEqual(shieldEvents, [['show', 'ns-resize'], ['hide']])
  } finally {
    globalThis.document = origDoc
    globalThis.window = origWin
  }
}

// 4. src/ai/phase-client.js injected clock (`deps.now`)
{
  let fakeNow = 1000000
  const tasks = []
  const settled = []
  const client = createPhaseClient({
    now: () => fakeNow,
    pollIntervalMs: 10,
    notificationCenter: {
      upsertTask(task) {
        tasks.push(task)
      },
      settleTask(id, payload) {
        settled.push({ id, payload })
      },
    },
    rpc: async (action) => {
      if (action === 'aiPhaseOrganizeHistory') {
        return {
          ok: true,
          job: {
            status: 'running',
            scope: 'incremental',
            startedAt: 935000, // 65s before fakeNow -> "1m 5s"
            modelLabel: 'Flash 4.1',
            fromTurn: 1,
            toTurn: 8,
            stageLabel: '分析中',
          },
        }
      }
      if (action === 'aiPhaseOrganizeStatus') {
        fakeNow = 1005000
        return {
          ok: true,
          job: {
            status: 'done',
            scope: 'incremental',
            startedAt: 935000,
            addedCount: 1,
          },
        }
      }
      if (action === 'aiPhaseGet') {
        return { ok: true, phases: [], rejections: [], inherited: false }
      }
      return { ok: true }
    },
  })

  await client.startIncrementalCheck('s-clock')
  assert.ok(tasks.length >= 1)
  assert.ok(
    tasks[0].currentName.includes('1m 5s'),
    `expected injected clock elapsed "1m 5s", got: ${tasks[0].currentName}`,
  )

  await new Promise((r) => setTimeout(r, 40))
  const state = client.getSessionState('s-clock')
  assert.equal(state.lastNotice && state.lastNotice.ts, 1005000)
  assert.ok(settled.length >= 1)
  client.dispose()
}

// 5. src/ai/phase-editor.js (`hydratePhasesRealSeqs`) & phase-sticky-collapse (`resolvePhaseCollapseAnchor`)
{
  const hydrated = hydratePhasesRealSeqs(
    [
      { phaseId: 'unloaded', startTurn: 1, endTurn: 2, startSeq: 10, endSeq: 20, loaded: false },
      { phaseId: 'loaded', startTurn: 1, endTurn: 2, startSeq: 1, endSeq: 2, loaded: true },
    ],
    [
      { turn: 1, startSeq: 100, endSeq: 120 },
      { turn: 2, startSeq: 121, endSeq: 150 },
    ],
  )
  assert.equal(hydrated[0].startSeq, 10, 'unloaded phase seq must stay untouched')
  assert.equal(hydrated[0].endSeq, 20)
  assert.equal(hydrated[1].startSeq, 100)
  assert.equal(hydrated[1].endSeq, 150)

  // Sticky target always locks at sticky-top
  assert.deepEqual(resolvePhaseCollapseAnchor(null, 'p1', true), { anchorMode: 'sticky-top', hdrRelTop: 6 })
  // Visible in-viewport header locks at header-exact
  const fakeFlow = {
    getBoundingClientRect: () => ({ top: 100, height: 500 }),
    querySelector: (sel) =>
      sel === '[data-row-key="phase-header:p1"]' ? { getBoundingClientRect: () => ({ top: 180 }) } : null,
  }
  assert.deepEqual(resolvePhaseCollapseAnchor(fakeFlow, 'p1', false), { anchorMode: 'header-exact', hdrRelTop: 80 })
  // Header scrolled above viewport falls back to sticky-top
  const scrolledFlow = {
    getBoundingClientRect: () => ({ top: 100, height: 500 }),
    querySelector: () => ({ getBoundingClientRect: () => ({ top: 80 }) }),
  }
  assert.deepEqual(resolvePhaseCollapseAnchor(scrolledFlow, 'p1', false), { anchorMode: 'sticky-top', hdrRelTop: 6 })
}

console.log('ai-standards-refactor.unit.mjs PASS (5 suites)')
