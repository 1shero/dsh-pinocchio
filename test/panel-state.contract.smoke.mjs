// Target contract for the window / panel / session-unit state (v2).
//
// The reference helpers in test/helpers/panel-state-target.mjs are asserted
// against the production implementation; the workspace snapshot seam is built
// from a synthetic canonical state and validated structurally (including
// deliberately corrupted copies, which must fail).
import * as target from './helpers/panel-state-target.mjs'
import * as stateApi from '../src/windows/panel-state.js'
import { collectWorkspaceSnapshot } from '../src/diagnostics/workspace-snapshot.js'
import { createWorkspaceQueues } from '../src/ai/send-queue.js'

let checks = 0
let failures = 0
function ok(label, value) {
  checks += 1
  if (!value) {
    failures += 1
    console.log('  FAIL ' + label)
  } else {
    console.log('  ok  ' + label)
  }
}
function eq(label, actual, expected) {
  const same = JSON.stringify(actual) === JSON.stringify(expected)
  checks += 1
  if (!same) {
    failures += 1
    console.log('  FAIL ' + label + ' — ' + JSON.stringify(actual) + ' !== ' + JSON.stringify(expected))
  } else {
    console.log('  ok  ' + label)
  }
}

/* ------------------------------------------------------------------ */
/* constants                                                           */
/* ------------------------------------------------------------------ */
eq('panel ids', stateApi.PANEL_IDS, target.PANEL_IDS)
eq('unit minima', stateApi.UNIT_MIN_WIDTH, target.UNIT_MIN_WIDTH)
eq('unit splitter', stateApi.UNIT_SPLITTER, target.UNIT_SPLITTER)
eq('panel splitter', stateApi.PANEL_SPLITTER, target.PANEL_SPLITTER)
eq('default max AI units', stateApi.MAX_AI_UNITS, target.MAX_AI_UNITS)
eq(
  'configurable ceiling range',
  [stateApi.MIN_AI_UNITS_LIMIT, stateApi.MAX_AI_UNITS_LIMIT],
  [target.MIN_AI_UNITS_LIMIT, target.MAX_AI_UNITS_LIMIT],
)
eq('default independent window size', stateApi.DEFAULT_WINDOW_SIZE, target.DEFAULT_WINDOW_SIZE)
eq('canonical state version', stateApi.PANEL_STATE_VERSION, 2)
eq('snapshot schema version', target.SNAPSHOT_VERSION, 2)
eq('content clicks activate the clicked AI unit', stateApi.ACTIVATE_AI_ON_PANEL_CLICK, true)

/* ------------------------------------------------------------------ */
/* pure width arithmetic parity                                        */
/* ------------------------------------------------------------------ */
const unit = (id, width, kind) => ({ id, kind: kind || 'ai', width, minWidth: target.UNIT_MIN_WIDTH[kind || 'ai'] })
for (const units of [
  [unit('a', 360)],
  [unit('a', 360), unit('b', 360)],
  [unit('a', 500), unit('b', 320)],
  [unit('a', 320), unit('b', 320), unit('c', 320)],
  [unit('a', 280, 'files')],
  [unit('a', 610, 'preview'), unit('b', 320, 'ai')],
]) {
  eq('panel min parity ' + units.length, stateApi.panelMinWidth(units), target.panelMinWidth(units))
  eq('share parity ' + units.length, stateApi.normalizeShares(units), target.normalizeShares(units))
  for (const width of [360, 500, 700, 1000, 1200]) {
    eq(
      'rebalance parity ' + units.length + '@' + width,
      stateApi.rebalanceWidths(units, width),
      target.rebalanceWidths(units, width),
    )
  }
}
ok(
  'panel min = Σ unit min + splitter',
  stateApi.panelMinWidth([unit('a', 0), unit('b', 0), unit('c', 0)]) === 320 * 3 + 5 * 2,
)
ok('files panel min is 280', stateApi.panelMinWidth([unit('f', 0, 'files')]) === 280)
ok('preview panel min is 260', stateApi.panelMinWidth([unit('p', 0, 'preview')]) === 260)
eq(
  'cancelling one unit returns the remaining list',
  stateApi.absorbCancelledUnit([unit('a', 360), unit('b', 360), unit('c', 360)], 'b').units.map((entry) => entry.id),
  ['a', 'c'],
)
ok(
  'cancelling absorbs proportionally',
  Math.abs(stateApi.absorbCancelledUnit([unit('a', 360), unit('b', 360)], 'b').units[0].width - 720) <= 1,
)
eq('cancelling the last unit returns an empty list', stateApi.absorbCancelledUnit([unit('a', 360)], 'a').units, [])
ok('max units blocks at the ceiling', stateApi.canAddAiUnit(4, 4) === false && stateApi.canAddAiUnit(3, 4) === true)
ok('a new unit copies the active width', stateApi.newUnitWidth({ width: 417 }) === 417)
ok('a new unit falls back to 320', stateApi.newUnitWidth(null) === 320)

/* ------------------------------------------------------------------ */
/* pure FIFO parity                                                    */
/* ------------------------------------------------------------------ */
const reference = target.createSendQueue()
const referenceOrder = []
reference.enqueue({ sessionId: 's1', text: 'one' })
reference.enqueue({ sessionId: 's2', text: 'two' })
ok('reference FIFO starts empty', reference.busy() === false)
referenceOrder.push(reference.start().sessionId)
ok('reference FIFO has a single in-flight request', reference.start() === null && reference.busy() === true)
reference.complete()
referenceOrder.push(reference.start().sessionId)
reference.complete()
eq('reference FIFO keeps arrival order across sessions', referenceOrder, ['s1', 's2'])

const queues = createWorkspaceQueues({ onChange: () => {} })
const started = []
let running = null
queues.setRunner((key, entry) => {
  started.push(entry.sessionId)
  running = entry
})
queues.enqueue('ws', { sessionId: 's1', text: 'one' })
queues.enqueue('ws', { sessionId: 's2', text: 'two' })
eq('workspace queue serializes different sessions', started, ['s1'])
ok('workspace queue reports one in-flight', queues.busy('ws') === true && queues.pending('ws').length === 1)
ok('queue entry captured its session at enqueue', queues.inFlight('ws').sessionId === 's1')
queues.complete('ws', running.id)
eq('next FIFO entry starts after completion', started, ['s1', 's2'])
ok(
  'queue session ids preserve order',
  JSON.stringify(queues.snapshot('ws').pending.map((entry) => entry.sessionId)) === JSON.stringify([]),
)
queues.complete('ws')
ok('queue drains', queues.busy('ws') === false)

/* ------------------------------------------------------------------ */
/* canonical state operations                                          */
/* ------------------------------------------------------------------ */
const winRecord = { id: 'w1', kind: 'folder', path: 'D:\\Work\\Demo', w: 760, h: 500, x: 10, y: 10 }
let windowState = stateApi.createWindowState(winRecord, { filesWidth: 760 })
eq(
  'new window opens with the file panel only',
  [windowState.panels.ai.hidden, windowState.panels.files.hidden, windowState.panels.preview.hidden],
  [true, false, true],
)
eq('new window workspace key', windowState.workspaceKey, 'd:\\work\\demo')
eq('new window panel order', windowState.panelOrder, ['ai', 'files', 'preview'])
ok('file panel fills the new window', windowState.panels.files.width === 760)

const aiA = stateApi.createAiUnit({ id: 'u1', sessionId: 's1', width: 420, hostWindowId: 'w1', hidden: false })
windowState = stateApi.addAiUnit(windowState, aiA)
ok(
  'adding a unit shows the AI panel',
  windowState.panels.ai.hidden === false && windowState.panels.ai.units.length === 1,
)
eq('AI panel width equals the first unit', windowState.panels.ai.width, 420)
ok('AI panel min is one unit minimum', windowState.panels.ai.minWidth === 320)
const aiB = stateApi.createAiUnit({ id: 'u2', sessionId: 's2', width: 420, hostWindowId: 'w1' })
windowState = stateApi.addAiUnit(windowState, aiB)
ok('adding a unit grows the panel by unit + splitter', windowState.panels.ai.width === 420 * 2 + 5)
ok(
  'unit widths add up inside the panel',
  windowState.panels.ai.units.reduce((sum, entry) => sum + entry.width, 0) === windowState.panels.ai.width - 5,
)
ok('AI panel minimum covers two units', windowState.panels.ai.minWidth === 645)
windowState = stateApi.addAiUnit(
  windowState,
  stateApi.createAiUnit({ id: 'u2b', sessionId: 's2', width: 420, hostWindowId: 'w1' }),
)
ok('the same session is never added twice', windowState.panels.ai.units.length === 2)

const beforeCancel = windowState.panels.ai.width
const afterCancel = stateApi.removeAiUnit(windowState, 'u2')
ok('cancelling a unit keeps the panel width', afterCancel.panels.ai.width === beforeCancel)
ok(
  'remaining units absorb the freed width',
  afterCancel.panels.ai.units.length === 1 && afterCancel.panels.ai.units[0].width === beforeCancel,
)
const afterLast = stateApi.removeAiUnit(afterCancel, 'u1')
ok(
  'cancelling the last unit only hides the panel',
  afterLast.panels.ai.hidden === true && afterLast.panels.ai.units.length === 0,
)
ok('hiding remembers the panel width', afterLast.panels.ai.preferredWidth === beforeCancel)
const shownAgain = stateApi.showPanel(afterLast, 'ai', 420)
ok(
  'showing an empty AI panel restores its remembered width',
  shownAgain.panels.ai.hidden === false && shownAgain.panels.ai.width === beforeCancel,
)

const hidden = stateApi.hidePanel(windowState, 'preview')
ok('hiding a hidden panel is a no-op', hidden === windowState)
const withPreview = stateApi.showPanel(windowState, 'preview', 610)
ok('preview panel min is 260', withPreview.panels.preview.minWidth === 260)
const previewCustom = stateApi.setPanelWidth(withPreview, 'preview', 540)
const previewHidden = stateApi.hidePanel(previewCustom, 'preview')
ok('hiding preview keeps its preferred width', previewHidden.panels.preview.preferredWidth === 540)

const layout = stateApi.fitPanels(withPreview, 2000)
eq('three-panel order', layout.order, ['ai', 'files', 'preview'])
ok('file panel takes the remainder', layout.widths.files === 2000 - layout.widths.ai - layout.widths.preview - 8)
const overflowLayout = stateApi.fitPanels(withPreview, 400)
ok('insufficient space reports overflow instead of squeezing', overflowLayout.overflow > 0)
ok('window minimum grows with the unit count', stateApi.windowMinWidth(withPreview) >= 645 + 280 + 260 + 8)

const resized = stateApi.applyWindowWidth(withPreview, 2200)
ok(
  'window resize lets the file panel absorb the delta when above preferred totals',
  resized.layout.widths.files === 2200 - resized.layout.widths.ai - resized.layout.widths.preview - 8,
)

/* ------------------------------------------------------------------ */
/* panel capabilities + visible order (pure contract)                  */
/* ------------------------------------------------------------------ */
eq('capability: full Host', stateApi.panelAvailability({ ai: true, preview: true }), {
  ai: true,
  files: true,
  preview: true,
})
eq('capability: a legacy Host without flags keeps AI enabled', stateApi.panelAvailability({}), {
  ai: true,
  files: true,
  preview: false,
})
eq('capability: an explicit ai=false disables AI', stateApi.panelAvailability({ ai: false }).ai, false)
eq('capability: preview must be an explicit true', stateApi.panelAvailability({ preview: 'yes' }).preview, false)
eq('capability: no Host info keeps AI unconfirmed', stateApi.panelAvailability(null), {
  ai: false,
  files: true,
  preview: false,
})
eq(
  'visible order matches the fitted layout when every capability exists',
  stateApi.visiblePanelOrder(withPreview, { ai: true, files: true, preview: true }),
  layout.order,
)
eq(
  'visible order drops an unavailable AI panel',
  stateApi.visiblePanelOrder(withPreview, stateApi.panelAvailability({ ai: false, preview: true })),
  ['files', 'preview'],
)
eq(
  'visible order drops an unavailable preview panel',
  stateApi.visiblePanelOrder(withPreview, stateApi.panelAvailability({ ai: true, preview: false })),
  ['ai', 'files'],
)
ok('visible order is empty without a window state', stateApi.visiblePanelOrder(null).length === 0)
ok(
  'the only visible panel cannot be hidden',
  stateApi.canHideVisiblePanel(stateApi.createWindowState({ id: 'w3', path: 'D:\\Solo', w: 760 }, {}), 'files') ===
    false,
)
ok(
  'a visible panel among several can be hidden',
  stateApi.canHideVisiblePanel(withPreview, 'files', { ai: true, files: true, preview: true }) === true,
)
ok(
  'a capability-filtered panel is not hideable',
  stateApi.canHideVisiblePanel(withPreview, 'preview', stateApi.panelAvailability({ ai: true, preview: false })) ===
    false,
)
ok(
  'a hidden panel is not hideable',
  stateApi.canHideVisiblePanel(stateApi.createWindowState({ id: 'w4', path: 'D:\\Solo2', w: 760 }, {}), 'ai') === false,
)

/* ------------------------------------------------------------------ */
/* capability-aware layout / minimum (contract)                        */
/* ------------------------------------------------------------------ */
// `withPreview` above: two AI units at 420px (minimum 645), preview at 610px.
const capsAll = { ai: true, files: true, preview: true }
const capsNoAi = stateApi.panelAvailability({ ai: false, preview: true })
const capsNoPreview = stateApi.panelAvailability({ ai: true, preview: false })
eq(
  'fitPanels without a capability map keeps the full-capability result',
  stateApi.fitPanels(withPreview, 2000),
  stateApi.fitPanels(withPreview, 2000, { available: capsAll }),
)
eq(
  'fitPanels takes its order from the same rule as visiblePanelOrder',
  stateApi.fitPanels(withPreview, 2000, { available: capsNoAi }).order,
  stateApi.visiblePanelOrder(withPreview, capsNoAi),
)
eq(
  'fitPanels drops the unavailable preview from its minimum',
  stateApi.fitPanels(withPreview, 2000, { available: capsNoPreview }).minWidth,
  645 + 280 + 4,
)
ok(
  'windowMinWidth with an unavailable panel never grows the window',
  stateApi.windowMinWidth(withPreview, capsNoAi) <= stateApi.windowMinWidth(withPreview) &&
    stateApi.windowMinWidth(withPreview, capsNoPreview) < stateApi.windowMinWidth(withPreview),
)
eq(
  'applyWindowWidth forwards the capability map to the flexible files panel',
  stateApi.applyWindowWidth(withPreview, 2000, capsNoAi).state.panels.files.width,
  2000 - 610 - 4,
)
eq(
  'applyWindowWidth without a capability map keeps the file width remainder above preferred targets',
  stateApi.applyWindowWidth(withPreview, 2000).state.panels.files.width,
  2000 - 845 - 610 - 8,
)

const sourceWindow = stateApi.createWindowState({ id: 'w1', path: 'D:\\Work\\Demo', w: 900 }, {})
const targetWindow = stateApi.createWindowState({ id: 'w2', path: 'D:\\Work\\Demo', w: 760 }, {})
const withUnit = stateApi.addAiUnit(sourceWindow, stateApi.createAiUnit({ id: 'u9', sessionId: 's9', width: 320 }))
const moved = stateApi.moveAiUnit(withUnit, targetWindow, 'u9')
ok('independent window move removes the unit from the source', moved.from.panels.ai.units.length === 0)
ok(
  'independent window move keeps the unit visible in the target',
  moved.to.panels.ai.units.length === 1 && moved.to.panels.ai.hidden === false,
)
ok('independent window unit is at least 320 wide', moved.to.panels.ai.width >= 320)

const panelState = {
  version: stateApi.PANEL_STATE_VERSION,
  windows: { w1: withUnit, w2: targetWindow },
  active: { 'd:\\work\\demo': 's2' },
  queues: { 'd:\\work\\demo': { inFlight: { id: 'q1', sessionId: 's2', text: 'x' }, pending: [], updatedAt: 1 } },
}
ok('canonical state validates', stateApi.validatePanelState(panelState).ok)
const brokenState = JSON.parse(JSON.stringify(panelState))
brokenState.windows.w1.panels.ai.units[0].width = 10
ok('a unit below its minimum fails validation', stateApi.validatePanelState(brokenState).ok === false)
const brokenStructure = JSON.parse(JSON.stringify(panelState))
brokenStructure.windows.w1.panels.ai.units.push({ ...brokenStructure.windows.w1.panels.ai.units[0], id: 'dup' })
brokenStructure.windows.w1.panels.ai.units[1].id = brokenStructure.windows.w1.panels.ai.units[0].id
ok('duplicate unit ids fail validation', stateApi.validatePanelState(brokenStructure).ok === false)

const registry = stateApi.buildWorkspaceRegistry([withUnit, moved.to], {
  activeByKey: panelState.active,
  queues: panelState.queues,
  maxAiUnits: 4,
})
eq('registry groups windows per workspace', registry['d:\\work\\demo'].windowCount, 2)
eq('registry prefers explicit per-window active session', registry['d:\\work\\demo'].activeAiSessionId, 's9')
const fallbackRegistry = stateApi.buildWorkspaceRegistry([withUnit, targetWindow], {
  activeByKey: panelState.active,
  queues: panelState.queues,
  maxAiUnits: 4,
})
eq(
  'registry falls back to workspace active map when window active is unset',
  fallbackRegistry['d:\\work\\demo'].activeAiSessionId,
  's2',
)
eq('registry counts visible AI units across windows', registry['d:\\work\\demo'].visibleAiUnits, 2)
ok('registry exposes the send queue', registry['d:\\work\\demo'].sendQueue.inFlight === true)

/* ------------------------------------------------------------------ */
/* workspaceSnapshot seam (synthetic canonical state)                  */
/* ------------------------------------------------------------------ */
const sessionList = [
  { sessionId: 's1', title: 'One', cwd: 'D:\\Work\\Demo', running: false, updatedAt: 1 },
  { sessionId: 's2', title: 'Two', cwd: 'D:\\Work\\Demo', running: true, updatedAt: 2 },
]
const multiWindow = stateApi.addAiUnit(
  withUnit,
  stateApi.createAiUnit({
    id: 'u10',
    sessionId: 's2',
    width: 300,
    hostWindowId: 'w1',
    hidden: false,
  }),
)
const fakeState = {
  windows: [
    {
      id: 'w1',
      kind: 'folder',
      path: 'D:\\Work\\Demo',
      title: 'Demo',
      x: 10,
      y: 10,
      w: 900,
      h: 500,
      entries: [],
      composer: {
        attachments: [{ id: 'a1', data: 'xx' }],
        references: [{ path: 'D:\\Work\\Demo\\a.txt', name: 'a.txt' }],
        mentions: null,
        slash: null,
        slashCaret: -1,
        slashCatalog: null,
        slashSeq: 0,
        slashPending: '',
        slashNotified: false,
      },
      previewPath: 'D:\\Work\\Demo\\a.txt',
      previewData: { name: 'a.txt', kind: 'text', text: 'hello' },
    },
  ],
  focusId: 'w1',
  info: { preview: true },
  sessions: sessionList,
  archivedIds: [],
  pinnedIds: ['s1'],
}
const fakeStateSnapshot = {
  windows: { w1: multiWindow },
  ordered: [multiWindow],
  registry: stateApi.buildWorkspaceRegistry([multiWindow], {
    activeByKey: { 'd:\\work\\demo': 's2' },
    queues: { 'd:\\work\\demo': panelState.queues['d:\\work\\demo'] },
    maxAiUnits: 4,
  }),
  active: { 'd:\\work\\demo': 's2' },
  queues: { 'd:\\work\\demo': panelState.queues['d:\\work\\demo'] },
}
const snapshot = collectWorkspaceSnapshot({
  getState: () => fakeState,
  getPanelState: () => fakeStateSnapshot,
  build: 'test',
  maxAiUnits: 4,
  folderSessions: (folder) => (folder === 'D:\\Work\\Demo' ? sessionList : []),
  options: { measure: false },
})
const validation = target.validateSnapshot(snapshot)
ok('workspace snapshot validates against the target contract', validation.ok)
if (!validation.ok) console.log(validation.errors)
ok('snapshot carries the workspace active session', snapshot.workspaces[0].activeAiSessionId === 's2')
ok(
  'snapshot carries one window and two units',
  snapshot.windows.length === 1 && snapshot.windows[0].panels.ai.units.length === 2,
)
ok('snapshot marks the active unit', snapshot.windows[0].panels.ai.units.filter((entry) => entry.active).length === 1)
ok('snapshot reports the workspace send queue', snapshot.workspaces[0].sendQueue.inFlight === true)
ok('snapshot counts renderable tab bars', snapshot.totals.tabs === 1)
eq('snapshot reports files min 280', snapshot.windows[0].panels.files.units[0].minWidth, 280)
eq('snapshot reports preview min 260', snapshot.windows[0].panels.preview.units[0].minWidth, 260)
ok(
  'snapshot panel width equals Σ unit widths + splitters',
  (() => {
    const panel = snapshot.windows[0].panels.ai
    const sum = panel.units.reduce((total, entry) => total + entry.width, 0) + 5 * (panel.units.length - 1)
    return Math.abs(sum - panel.width) <= 1
  })(),
)
ok('widthSource is state without DOM', snapshot.windows[0].panels.ai.widthSource === 'state')

const badSnapshot = JSON.parse(JSON.stringify(snapshot))
badSnapshot.windows[0].panels.ai.minWidth = 240
const badValidation = target.validateSnapshot(badSnapshot)
ok('a corrupted panel minimum fails the snapshot validator', badValidation.ok === false)
const badTotals = JSON.parse(JSON.stringify(snapshot))
badTotals.totals.aiUnits += 1
ok('a corrupted unit total fails the snapshot validator', target.validateSnapshot(badTotals).ok === false)

console.log('\npanel-state contract smoke: ' + (checks - failures) + '/' + checks + ' checks passed')
if (failures > 0) process.exit(1)
