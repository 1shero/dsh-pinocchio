// Canonical panel runtime + model unit tests (target state, no DOM).
import { readFileSync } from 'node:fs'
import * as stateApi from '../src/windows/panel-state.js'
import * as layoutApi from '../src/windows/panel-layout.js'
import { createPanelRuntime } from '../src/windows/panel-runtime.js'
import { createPanelActions } from '../src/windows/panel-actions.js'
import { createSplitService } from '../src/windows/split.js'
import { createWindowDrag } from '../src/windows/window-drag.js'
import { aiOfWindow } from '../src/windows/window-ai.js'
import { createWorkspaceQueues } from '../src/ai/send-queue.js'

let checks = 0
let failures = 0
function ok(label, value, detail) {
  checks += 1
  if (!value) {
    failures += 1
    console.log('  FAIL ' + label + (detail === undefined ? '' : ' 鈥?' + JSON.stringify(detail)))
  } else {
    console.log('  ok  ' + label)
  }
}
function eq(label, actual, expected) {
  const same = JSON.stringify(actual) === JSON.stringify(expected)
  ok(label, same, same ? undefined : { actual, expected })
}

function createHarness(options) {
  const settings = options || {}
  let state = {
    windows: [],
    focusId: 'desktop',
    info: { preview: true },
    settings: { ai: { maxConcurrentUnits: settings.maxAiUnits || 4 }, preview: { rawPdf: false } },
    sessions: [],
    panelState: null,
  }
  const patches = []
  const patch = (next) => {
    patches.push(next)
    state = Object.assign({}, state, next)
  }
  const runtime = createPanelRuntime({
    getState: () => state,
    patch,
    maxAiUnits: () => state.settings.ai.maxConcurrentUnits,
    previewAvailable: () => true,
    availablePanels: settings.availablePanels,
    isWorkspaceRoot: settings.isWorkspaceRoot,
  })
  function addWindow(win) {
    state = Object.assign({}, state, { windows: state.windows.concat([win]) })
    runtime.registerWindow(win)
    return win
  }
  function winById(id) {
    return state.windows.find((win) => win.id === id) || null
  }
  return { runtime, patch, addWindow, winById, state: () => state, patches }
}

function windowRecord(id, extra) {
  return Object.assign(
    {
      id,
      kind: 'folder',
      path: 'D:\\Work\\Demo',
      title: 'Demo',
      x: 40,
      y: 40,
      w: 760,
      h: 500,
      entries: [],
      input: '',
      composer: {
        attachments: [],
        references: [],
        mentions: null,
        slash: null,
        slashCaret: -1,
        slashCatalog: null,
        slashSeq: 0,
        slashPending: '',
        slashNotified: false,
      },
    },
    extra || {},
  )
}

/* ------------------------------------------------------------------ */
/* reconcile / registration                                            */
/* ------------------------------------------------------------------ */
const h = createHarness()
const win = h.addWindow(windowRecord('w1'))
let stateWindow = h.runtime.stateWindow('w1')
ok('registerWindow creates the canonical window', Boolean(stateWindow))
ok(
  'a new folder window opens the file panel only',
  stateWindow.panels.files.hidden === false &&
    stateWindow.panels.ai.hidden === true &&
    stateWindow.panels.preview.hidden === true,
)
eq('file panel fills the initial window', stateWindow.panels.files.width, 760)
eq('AI panel remembers its default width while hidden', stateWindow.panels.ai.preferredWidth, 420)
eq('workspace key is normalized', stateWindow.workspaceKey, 'd:\\work\\demo')

h.runtime.reconcile()
eq('reconcile is idempotent', h.runtime.panelState().windows.w1.panels.files.width, 760)
h.patch({ windows: [Object.assign({}, win, { w: 900 })] })
h.runtime.reconcile()
eq('a window resize lets the file panel absorb the delta', h.runtime.stateWindow('w1').panels.files.width, 900)

/* ------------------------------------------------------------------ */
/* unit creation / session binding                                     */
/* ------------------------------------------------------------------ */
let ensured = h.runtime.ensureUnitForSession('w1', 's1')
ok('ensureUnitForSession creates a hidden draft unit', ensured.unit && ensured.unit.hidden === true)
ok('AI panel stays hidden until shown', h.runtime.stateWindow('w1').panels.ai.hidden === true)
h.runtime.showPanel('w1', 'ai')
stateWindow = h.runtime.stateWindow('w1')
ok(
  'showing the AI panel reveals the unit',
  stateWindow.panels.ai.hidden === false && stateWindow.panels.ai.units.length === 1,
)
eq('the shown panel restores the default width', stateWindow.panels.ai.width, 420)
ok('visible AI unit count is one', h.runtime.layoutOf('w1').aiUnits.length === 1)

ensured = h.runtime.ensureUnitForSession('w1', 's2')
ok(
  'binding another session rebinds the primary unit',
  ensured.rebound === true &&
    h.runtime.unitsOfWindow('w1').length === 1 &&
    h.runtime.unitsOfWindow('w1')[0].sessionId === 's2',
)

h.runtime.setActiveSession('d:\\work\\demo', 's2')
eq('workspace active session is canonical', h.runtime.activeSessionOf('w1'), 's2')
eq('active unit follows the workspace session', h.runtime.activeUnitOf('w1').sessionId, 's2')

function growWindowFor(h, winId, added) {
  if (!added || added.ok === false || !(added.growth > 0)) return
  const current = h.winById(winId)
  h.patch({
    windows: h
      .state()
      .windows.map((win) => (win.id === winId ? Object.assign({}, win, { w: win.w + added.growth }) : win)),
  })
  h.runtime.applyWindowWidth(winId, current.w + added.growth)
}

/* ------------------------------------------------------------------ */
/* concurrent units: copy width, grow, ceiling, dedupe                  */
/* ------------------------------------------------------------------ */
const firstWidth = h.runtime.stateWindow('w1').panels.ai.units[0].width
const added = h.runtime.addAiUnit('w1', 's3')
ok('adding a concurrent unit succeeds', added.ok === true)
growWindowFor(h, 'w1', added)
stateWindow = h.runtime.stateWindow('w1')
eq('new unit copies the current unit width', stateWindow.panels.ai.units[1].width, firstWidth)
eq('panel grows by unit width + splitter', stateWindow.panels.ai.width, firstWidth * 2 + 5)
eq('visible unit count across the workspace is two', h.runtime.layoutOf('w1').aiUnits.length, 2)
eq('activation moves to the new session', h.runtime.activeSessionOf('w1'), 's3')
const duplicate = h.runtime.addAiUnit('w1', 's2')
ok('a visible session is deduped workspace-wide', duplicate.ok === false && duplicate.reason === 'already-visible')
growWindowFor(h, 'w1', h.runtime.addAiUnit('w1', 's4'))
growWindowFor(h, 'w1', h.runtime.addAiUnit('w1', 's5'))
eq(
  'workspace ceiling stops the fifth unit',
  h.runtime.visibleAiCountForTest
    ? 0
    : (() => {
        const count = stateApi.visibleAiUnitsOf(h.runtime.panelState(), 'd:\\work\\demo').length
        return count
      })(),
  4,
)
const overLimit = h.runtime.addAiUnit('w1', 's6')
ok(
  'over-limit add reports the limit and the ceiling',
  overLimit.ok === false && overLimit.reason === 'limit' && overLimit.max === 4,
)

h.patch({ settings: Object.assign({}, h.state().settings, { ai: { maxConcurrentUnits: 2 } }) })
const lowered = h.runtime.addAiUnit('w1', 's7')
ok('lowering the ceiling blocks new units', lowered.ok === false && lowered.reason === 'limit')
ok('lowering the ceiling never closes existing units', h.runtime.unitsOfWindow('w1').length === 4)

/* ------------------------------------------------------------------ */
/* cancel / absorb / hide                                              */
/* ------------------------------------------------------------------ */
const before = h.runtime.stateWindow('w1').panels.ai
const activeBeforeCancel = h.runtime.activeSessionOf('w1')
const target = before.units[1]
const removed = h.runtime.removeAiUnit(target.id)
ok('cancelling a unit keeps the panel visible', removed.panelHidden === false)
const afterRemove = h.runtime.stateWindow('w1').panels.ai
eq('cancelling keeps the panel width', afterRemove.width, before.width)
eq(
  'remaining units absorb the freed width',
  afterRemove.units.reduce((sum, unit) => sum + unit.width, 0) + 5 * (afterRemove.units.length - 1),
  afterRemove.width,
)
eq('cancelling a unit keeps the workspace active session', h.runtime.activeSessionOf('w1'), activeBeforeCancel)

let lastUnit = h.runtime.unitsOfWindow('w1')[0]
h.runtime.removeAiUnit(lastUnit.id)
while (h.runtime.unitsOfWindow('w1').length > 1) h.runtime.removeAiUnit(h.runtime.unitsOfWindow('w1')[1].id)
const last = h.runtime.unitsOfWindow('w1')[0]
h.runtime.removeAiUnit(last.id)
stateWindow = h.runtime.stateWindow('w1')
ok(
  'cancelling the last unit hides the panel',
  stateWindow.panels.ai.hidden === true && stateWindow.panels.ai.units.length === 0,
)
ok('cancelling the last unit keeps the remembered width', stateWindow.panels.ai.lastWidth > 0)
ok('cancelling the last unit keeps the active session', Boolean(h.runtime.activeSessionOf('w1')))

h.patch({ settings: Object.assign({}, h.state().settings, { ai: { maxConcurrentUnits: 4 } }) })
h.runtime.showPanel('w1', 'ai')
ok('showing the empty panel recreates a unit for the active session', h.runtime.unitsOfWindow('w1').length === 1)
ok(
  'restored panel width matches the last width',
  h.runtime.stateWindow('w1').panels.ai.width === h.runtime.stateWindow('w1').panels.ai.lastWidth,
)

/* ------------------------------------------------------------------ */
/* panel toggles / splitters / minimums                                */
/* ------------------------------------------------------------------ */
h.runtime.showPanel('w1', 'preview')
stateWindow = h.runtime.stateWindow('w1')
ok('preview panel opens at its comfort width', stateWindow.panels.preview.width === 610)
const three = h.runtime.layoutOf('w1')
eq('three visible panels', three.order, ['ai', 'files', 'preview'])
const windowWidthNow = h.state().windows[0].w
ok(
  'all visible panels fill the window width exactly',
  three.widths.files === windowWidthNow - three.widths.ai - three.widths.preview - 8,
  { three, windowWidthNow },
)
ok('window minimum includes every unit minimum', h.runtime.minWindowWidth('w1') >= three.panelMin.ai + 280 + 260 + 8)
ok(
  'resizing the AI panel rebalances its units',
  (() => {
    h.runtime.setPanelWidth('w1', 'ai', 700)
    const layout = h.runtime.layoutOf('w1')
    return layout.widths.ai === 700 && layout.aiUnits.every((unit) => unit.width >= 320)
  })(),
)
ok(
  'unit splitter keeps the panel total',
  (() => {
    growWindowFor(h, 'w1', h.runtime.addAiUnit('w1', 's10'))
    const beforeLayout = h.runtime.layoutOf('w1')
    const left = beforeLayout.aiUnits[0]
    const right = beforeLayout.aiUnits[1]
    h.runtime.applyUnitWidths(
      'w1',
      (() => {
        const widths = {}
        for (const unit of beforeLayout.aiUnits) widths[unit.id] = unit.width
        widths[left.id] = left.width + 40
        widths[right.id] = right.width - 40
        return widths
      })(),
    )
    const afterLayout = h.runtime.layoutOf('w1')
    return afterLayout.widths.ai === beforeLayout.widths.ai && afterLayout.aiUnits[0].width === left.width + 40
  })(),
)
ok(
  'hiding a panel keeps the other panel widths when unconstrained',
  (() => {
    const beforeLayout = h.runtime.layoutOf('w1')
    h.runtime.hidePanel('w1', 'preview')
    const afterLayout = h.runtime.layoutOf('w1')
    return afterLayout.widths.ai === beforeLayout.widths.ai && afterLayout.order.indexOf('preview') < 0
  })(),
)
ok('a hidden panel keeps its units', h.runtime.stateWindow('w1').panels.preview.units.length === 1)
ok(
  'showing it restores its preferred width',
  (() => {
    h.runtime.showPanel('w1', 'preview')
    return h.runtime.stateWindow('w1').panels.preview.width === 610
  })(),
)

/* ------------------------------------------------------------------ */
/* independent window = MOVE                                           */
/* ------------------------------------------------------------------ */
const h2 = createHarness()
const source = h2.addWindow(windowRecord('wa'))
h2.runtime.ensureUnitForSession('wa', 's1')
h2.runtime.showPanel('wa', 'ai')
h2.runtime.addAiUnit('wa', 's2')
h2.addWindow(windowRecord('wb', { w: 760, h: 500 }))
const unitToMove = h2.runtime.unitsOfWindow('wa')[1]
const moved = h2.runtime.moveUnitToWindow(unitToMove.id, 'wb')
ok('independent move succeeds', moved.ok === true)
ok('source window keeps its width/units', h2.runtime.unitsOfWindow('wa').length === 1)
ok(
  'target independent window shows the moved unit',
  (() => {
    const target = h2.runtime.stateWindow('wb')
    return (
      target.panels.ai.hidden === false &&
      target.panels.ai.units.length === 1 &&
      target.panels.ai.units[0].sessionId === 's2'
    )
  })(),
)
ok('moved unit keeps its session view identity', h2.runtime.unitOf(unitToMove.id).unit.hostWindowId === 'wb')
ok('inspect reports a consistent state', h2.runtime.inspect().ok === true, h2.runtime.inspect())

/* ------------------------------------------------------------------ */
/* navigation resets the workspace                                     */
/* ------------------------------------------------------------------ */
const h3 = createHarness()
const navWin = h3.addWindow(windowRecord('wn'))
h3.runtime.ensureUnitForSession('wn', 's1')
h3.runtime.showPanel('wn', 'ai')
h3.runtime.setActiveSession('d:\\work\\demo', 's1')
h3.patch({ windows: [Object.assign({}, navWin, { path: 'D:\\Other\\Folder' })] })
h3.runtime.reconcile()
ok(
  'navigating to another folder drops the old AI units',
  h3.runtime.unitsOfWindow('wn').length === 0 && h3.runtime.stateWindow('wn').panels.ai.hidden === true,
)
ok('navigating updates the workspace key', h3.runtime.stateWindow('wn').workspaceKey === 'd:\\other\\folder')
ok('the old workspace active entry is pruned', h3.runtime.activeSessionOf('wn') === '')

/* ------------------------------------------------------------------ */
/* queue mirror                                                        */
/* ------------------------------------------------------------------ */
const h4 = createHarness()
h4.addWindow(windowRecord('wq'))
const queues = createWorkspaceQueues({
  onChange: (key, snapshot) => h4.runtime.setQueue(key, snapshot),
})
queues.setRunner(() => undefined)
queues.enqueue('d:\\work\\demo', { sessionId: 's1', text: 'one' })
queues.enqueue('d:\\work\\demo', { sessionId: 's2', text: 'two' })
let queue = h4.runtime.queueOf('d:\\work\\demo')
ok('canonical queue mirror shows the in-flight entry', queue.inFlight && queue.inFlight.sessionId === 's1')
eq('canonical queue mirror keeps pending entries', queue.pending.length, 1)
ok(
  'queue summary exposes session ids in arrival order',
  JSON.stringify(h4.runtime.queueSummaryOf('d:\\work\\demo').sessionIds) === JSON.stringify(['s1', 's2']),
)
queues.complete('d:\\work\\demo')
queue = h4.runtime.queueOf('d:\\work\\demo')
ok('completing advances the canonical mirror', queue.inFlight && queue.inFlight.sessionId === 's2')
queues.markAccepted('d:\\work\\demo', queue.inFlight.id, 's2')
queues.completeBySession('s2')
ok('an accepted entry completes on its session turn edge', h4.runtime.queueOf('d:\\work\\demo').inFlight === null)

/* ------------------------------------------------------------------ */
/* inspect catches drift                                               */
/* ------------------------------------------------------------------ */
const h5 = createHarness()
h5.addWindow(windowRecord('wd'))
h5.runtime.ensureUnitForSession('wd', 's1')
h5.runtime.showPanel('wd', 'ai')
h5.runtime.patchAiUnit(h5.runtime.unitsOfWindow('wd')[0].id, { busy: true })
ok('runtime inspect accepts a healthy state', h5.runtime.inspect().ok === true)
const stateNow = h5.runtime.panelState()
const drift = JSON.parse(
  JSON.stringify({
    version: stateNow.version,
    windows: stateNow.windows,
    active: stateNow.active,
    queues: stateNow.queues,
  }),
)
drift.windows.wd.panels.ai.units[0].ai.sessionId = 'other'
h5.patch({ panelState: drift })
const inspection = h5.runtime.inspect()
ok(
  'inspector detects an AI view session drift',
  inspection.ok === false && inspection.mismatches.length === 1,
  inspection,
)

/* ------------------------------------------------------------------ */
/* window AI selector                                                   */
/* ------------------------------------------------------------------ */
const selectorUnit = {
  id: 'u1',
  sessionId: 's1',
  ai: { sessionId: 's1', busy: true, conv: { rows: [] } },
}
const selectorWindow = {
  id: 'w1',
  path: 'D:\\work',
  activeUnit: selectorUnit,
  composer: { references: [{ path: 'D:\\work\\a.txt' }], attachments: [] },
}
const selectorView = aiOfWindow(selectorWindow)
ok(
  'selector merges unit AI and composer',
  selectorView.sessionId === 's1' &&
    selectorView.busy === true &&
    Array.isArray(selectorView.references) &&
    selectorView.references.length === 1,
  selectorView,
)
ok(
  'selector does not write composer fields into the unit',
  !Object.prototype.hasOwnProperty.call(selectorUnit.ai, 'references'),
  selectorUnit.ai,
)
ok('selector keeps the legacy fixture fallback', aiOfWindow({ ai: { sessionId: 'legacy' } }).sessionId === 'legacy')
ok(
  'selector is empty without a unit or legacy AI',
  Object.keys(aiOfWindow({ id: 'empty', path: 'D:\\work' })).length === 0,
)

/* ------------------------------------------------------------------ */
/* panel capabilities / visible order (pure derivations)               */
/* ------------------------------------------------------------------ */
const capsAll = { ai: true, files: true, preview: true }
eq('availability: full Host', stateApi.panelAvailability({ ai: true, preview: true }), {
  ai: true,
  files: true,
  preview: true,
})
eq('availability: ai disabled', stateApi.panelAvailability({ ai: false, preview: true }), {
  ai: false,
  files: true,
  preview: true,
})
eq('availability: preview disabled', stateApi.panelAvailability({ ai: true, preview: false }), {
  ai: true,
  files: true,
  preview: false,
})
eq('availability: both disabled', stateApi.panelAvailability({ ai: false }), { ai: false, files: true, preview: false })
eq('availability: a Host without the ai flag keeps AI enabled', stateApi.panelAvailability({ preview: true }), {
  ai: true,
  files: true,
  preview: true,
})
eq('availability: missing info keeps AI unconfirmed and preview off', stateApi.panelAvailability(undefined), {
  ai: false,
  files: true,
  preview: false,
})

const orderWindow = stateApi.showPanel(
  stateApi.addAiUnit(
    stateApi.createWindowState({ id: 'wo', path: 'D:\\Work\\Order', w: 900 }, {}),
    stateApi.createAiUnit({ id: 'uo1', sessionId: 'so1', width: 300 }),
  ),
  'preview',
  260,
)
eq('visible order: every capability keeps the canonical order', stateApi.visiblePanelOrder(orderWindow, capsAll), [
  'ai',
  'files',
  'preview',
])
eq(
  'visible order: ai=false drops the AI panel',
  stateApi.visiblePanelOrder(orderWindow, stateApi.panelAvailability({ ai: false, preview: true })),
  ['files', 'preview'],
)
eq(
  'visible order: preview=false drops the preview panel',
  stateApi.visiblePanelOrder(orderWindow, stateApi.panelAvailability({ ai: true, preview: false })),
  ['ai', 'files'],
)
eq(
  'visible order: both=false leaves the file panel',
  stateApi.visiblePanelOrder(orderWindow, stateApi.panelAvailability({ ai: false, preview: false })),
  ['files'],
)
eq(
  'visible order: a fitted layout result is accepted',
  stateApi.visiblePanelOrder(stateApi.fitPanels(orderWindow, 900), capsAll),
  ['ai', 'files', 'preview'],
)
eq(
  'visible order: a hidden panel is dropped',
  stateApi.visiblePanelOrder(stateApi.hidePanel(orderWindow, 'preview'), capsAll),
  ['ai', 'files'],
)
eq(
  'visible order: filtering never reorders the remaining panels',
  stateApi.visiblePanelOrder(
    stateApi.setPanelOrder(orderWindow, ['preview', 'files', 'ai']),
    stateApi.panelAvailability({ ai: false, preview: true }),
  ),
  ['preview', 'files'],
)
eq('visible order: no window state is empty', stateApi.visiblePanelOrder(null, capsAll), [])
eq('visible order: an empty state object is empty', stateApi.visiblePanelOrder({}, capsAll), [])
eq(
  'visible order: an empty canonical registry is empty',
  stateApi.visiblePanelOrder(stateApi.emptyPanelState(), capsAll),
  [],
)
eq(
  'visible order: no capability map keeps the fitted order',
  stateApi.visiblePanelOrder(stateApi.fitPanels(orderWindow, 900)),
  ['ai', 'files', 'preview'],
)

const filesOnly = stateApi.createWindowState({ id: 'wf', path: 'D:\\Work\\Files', w: 760 }, {})
const twoVisible = stateApi.addAiUnit(filesOnly, stateApi.createAiUnit({ id: 'uf1', sessionId: 'sf1', width: 300 }))
ok(
  'can hide: the only visible panel cannot be hidden',
  stateApi.canHideVisiblePanel(filesOnly, 'files', capsAll) === false,
)
ok(
  'can hide: a visible panel among several can be hidden',
  stateApi.canHideVisiblePanel(twoVisible, 'ai', capsAll) === true &&
    stateApi.canHideVisiblePanel(twoVisible, 'files', capsAll) === true,
)
ok(
  'can hide: an already hidden panel cannot be hidden',
  stateApi.canHideVisiblePanel(twoVisible, 'preview', capsAll) === false,
)
ok(
  'can hide: an unavailable panel is not visible and cannot be hidden',
  stateApi.canHideVisiblePanel(orderWindow, 'ai', stateApi.panelAvailability({ ai: false, preview: true })) === false,
)
ok(
  'can hide: capability filtering can leave the last panel alone',
  stateApi.canHideVisiblePanel(orderWindow, 'files', stateApi.panelAvailability({ ai: false, preview: false })) ===
    false,
)
ok(
  'can hide: the fitted layout result is accepted',
  stateApi.canHideVisiblePanel(stateApi.fitPanels(twoVisible, 760), 'ai', capsAll) === true &&
    stateApi.canHideVisiblePanel(stateApi.fitPanels(filesOnly, 760), 'files', capsAll) === false,
)
ok('can hide: no window state hides nothing', stateApi.canHideVisiblePanel(null, 'files', capsAll) === false)

/* ------------------------------------------------------------------ */
/* capability-aware layout / minimum (pure arithmetic)                 */
/* ------------------------------------------------------------------ */
const capsFull = { ai: true, files: true, preview: true }
const capsNoAi = { ai: false, files: true, preview: true }
const capsNoPreview = { ai: true, files: true, preview: false }
const capsFilesOnly = { ai: false, files: true, preview: false }

// A window with two AI units (645px minimum, 705px width) and a preview panel at 610px.
const layoutWindow = stateApi.showPanel(
  stateApi.addAiUnit(
    stateApi.addAiUnit(
      stateApi.createWindowState({ id: 'wcap', path: 'D:\\Work\\Capability', w: 1800 }, {}),
      stateApi.createAiUnit({ id: 'uc1', sessionId: 'sc1', width: 350 }),
    ),
    stateApi.createAiUnit({ id: 'uc2', sessionId: 'sc2', width: 350 }),
  ),
  'preview',
  610,
)
const layoutAll = stateApi.fitPanels(layoutWindow, 1800)
eq('fitPanels default keeps the three-panel order', layoutAll.order, ['ai', 'files', 'preview'])
eq('fitPanels default: AI takes its stored width', layoutAll.widths.ai, 705)
eq('fitPanels default: preview takes its stored width', layoutAll.widths.preview, 610)
eq('fitPanels default: files takes the remainder', layoutAll.widths.files, 1800 - 705 - 610 - 8)
eq('fitPanels default: minimum covers every panel', layoutAll.minWidth, 645 + 280 + 260 + 8)
eq('fitPanels default: no overflow at 1800', layoutAll.overflow, 0)
eq('fitPanels default: the first visible panel is the filler', layoutAll.filler, 'ai')
eq(
  'fitPanels without options is unchanged by an all-true map',
  stateApi.fitPanels(layoutWindow, 1800, { available: capsFull }),
  layoutAll,
)
eq('fitPanels with an empty options object is unchanged', stateApi.fitPanels(layoutWindow, 1800, {}), layoutAll)

const noAiLayout = stateApi.fitPanels(layoutWindow, 1800, { available: capsNoAi })
eq('fitPanels ai=false: order without the AI panel', noAiLayout.order, ['files', 'preview'])
eq('fitPanels ai=false: AI takes no width', noAiLayout.widths.ai, 0)
eq('fitPanels ai=false: AI takes no minimum', noAiLayout.mins.ai, 0)
eq('fitPanels ai=false: preview keeps its width', noAiLayout.widths.preview, 610)
eq('fitPanels ai=false: files absorbs the AI room minus one splitter', noAiLayout.widths.files, 1800 - 610 - 4)
eq('fitPanels ai=false: minimum drops the AI minimum and a splitter', noAiLayout.minWidth, 280 + 260 + 4)
eq('fitPanels ai=false: no overflow', noAiLayout.overflow, 0)

const noPreviewLayout = stateApi.fitPanels(layoutWindow, 1800, { available: capsNoPreview })
eq('fitPanels preview=false: order without the preview panel', noPreviewLayout.order, ['ai', 'files'])
eq('fitPanels preview=false: preview takes no width', noPreviewLayout.widths.preview, 0)
eq('fitPanels preview=false: AI keeps its width', noPreviewLayout.widths.ai, 705)
eq('fitPanels preview=false: files absorbs the preview room', noPreviewLayout.widths.files, 1800 - 705 - 4)
eq('fitPanels preview=false: minimum drops the preview minimum', noPreviewLayout.minWidth, 645 + 280 + 4)

const filesOnlyLayout = stateApi.fitPanels(layoutWindow, 1800, { available: capsFilesOnly })
eq('fitPanels both=false: files is the only panel', filesOnlyLayout.order, ['files'])
eq('fitPanels both=false: files fills the window without splitters', filesOnlyLayout.widths.files, 1800)
eq('fitPanels both=false: minimum is the file minimum', filesOnlyLayout.minWidth, 280)
eq('fitPanels both=false: splitters disappear with the panels', filesOnlyLayout.splitters, 0)

eq(
  'fitPanels: an unknown map keeps every unmentioned panel',
  stateApi.fitPanels(layoutWindow, 1800, { available: { files: true } }).order,
  ['ai', 'files', 'preview'],
)
eq(
  'fitPanels: only an explicit false hides a panel',
  stateApi.fitPanels(layoutWindow, 1800, { available: { ai: 0, preview: null } }).order,
  ['ai', 'files', 'preview'],
)
eq('fitPanels: a null map keeps every panel', stateApi.fitPanels(layoutWindow, 1800, { available: null }), layoutAll)

// The frame derives its visible order from the same map, so the two must agree.
for (const [label, map] of [
  ['full', capsFull],
  ['no-ai', capsNoAi],
  ['no-preview', capsNoPreview],
  ['files-only', capsFilesOnly],
]) {
  eq(
    'fitPanels agrees with visiblePanelOrder (' + label + ')',
    stateApi.fitPanels(layoutWindow, 1800, { available: map }).order,
    stateApi.visiblePanelOrder(layoutWindow, map),
  )
}

// Narrow window: the unavailable AI minimum must not create overflow.
const narrowNoAi = stateApi.fitPanels(layoutWindow, 400, { available: capsNoAi })
eq('fitPanels ai=false: narrow window overflows by missing minimum room', narrowNoAi.overflow, 280 + 260 - (400 - 4))
eq('fitPanels ai=false: a squeezed file panel keeps its minimum', narrowNoAi.widths.files, 280)
ok(
  'fitPanels default: the same width overflows harder',
  stateApi.fitPanels(layoutWindow, 400).overflow > narrowNoAi.overflow,
)

// Empty layout: every panel hidden renders nothing regardless of capability.
const emptyLayoutWindow = stateApi.createWindowState(
  { id: 'wempty', path: 'D:\\Work\\None', w: 760 },
  { filesVisible: false },
)
eq('fitPanels empty: no visible panel', stateApi.fitPanels(emptyLayoutWindow, 760).order, [])
eq('fitPanels empty: no widths', stateApi.fitPanels(emptyLayoutWindow, 760).widths, { ai: 0, files: 0, preview: 0 })
eq('fitPanels empty: no minimum', stateApi.fitPanels(emptyLayoutWindow, 760, { available: capsFull }).minWidth, 0)
eq('fitPanels empty: no overflow', stateApi.fitPanels(emptyLayoutWindow, 760).overflow, 0)

// Window minimum: unavailable panels no longer reserve room.
eq('windowMinWidth full capability covers the AI units', stateApi.windowMinWidth(layoutWindow), 645 + 280 + 260 + 8 + 8)
eq(
  'windowMinWidth ai=false drops to capability minimum',
  stateApi.windowMinWidth(layoutWindow, capsNoAi),
  280 + 260 + 4 + 8,
)
eq(
  'windowMinWidth preview=false drops the preview minimum',
  stateApi.windowMinWidth(layoutWindow, capsNoPreview),
  645 + 280 + 4 + 8,
)
ok(
  'windowMinWidth shrinks when a panel is unavailable',
  stateApi.windowMinWidth(layoutWindow, capsNoPreview) < stateApi.windowMinWidth(layoutWindow) &&
    stateApi.windowMinWidth(layoutWindow, capsNoAi) < stateApi.windowMinWidth(layoutWindow),
)
eq(
  'windowMinWidth without options is unchanged by an all-true map',
  stateApi.windowMinWidth(layoutWindow, capsFull),
  stateApi.windowMinWidth(layoutWindow),
)
eq(
  'windowMinWidth unknown map keeps the default minimum',
  stateApi.windowMinWidth(layoutWindow, { files: true }),
  stateApi.windowMinWidth(layoutWindow),
)
eq(
  'windowMinWidth empty layout still keeps the chrome minimum',
  stateApi.windowMinWidth(emptyLayoutWindow, capsFilesOnly),
  360,
)

// Resize: the file panel absorbs the room of an unavailable panel.
const applied = stateApi.applyWindowWidth(layoutWindow, 2000, capsNoAi)
eq('applyWindowWidth ai=false: the AI panel stays out of the layout', applied.layout.order, ['files', 'preview'])
eq('applyWindowWidth ai=false: files absorbs the AI room', applied.state.panels.files.width, 2000 - 610 - 4)
eq(
  'applyWindowWidth without options keeps the full-layout file width',
  stateApi.applyWindowWidth(layoutWindow, 2000).state.panels.files.width,
  2000 - 705 - 610 - 8,
)

/* ------------------------------------------------------------------ */
/* capability-aware layout / minimum (runtime)                         */
/* ------------------------------------------------------------------ */
const capabilityMap = { ai: false, files: true, preview: true }
const capHarness = createHarness({ availablePanels: () => capabilityMap })
capHarness.addWindow(windowRecord('wcap', { w: 1200 }))
capHarness.runtime.ensureUnitForSession('wcap', 's1')
capHarness.runtime.showPanel('wcap', 'ai')
capHarness.runtime.showPanel('wcap', 'preview')
const capWindowState = capHarness.runtime.stateWindow('wcap')
const capLayout = capHarness.runtime.layoutOf('wcap')
eq('runtime layout drops an unavailable AI panel', capLayout.order, ['files', 'preview'])
eq('runtime layout gives an unavailable panel no width', capLayout.widths.ai, 0)
ok('runtime layout exposes no AI units for an unavailable panel', capLayout.aiUnits.length === 0)
eq('runtime files width absorbs the unavailable AI room', capLayout.widths.files, 1200 - capLayout.widths.preview - 4)
eq(
  'runtime layout minWindowWidth uses the capability minimum',
  capLayout.minWindowWidth,
  stateApi.windowMinWidth(capWindowState, capabilityMap),
)
eq(
  'runtime minWindowWidth uses the capability minimum',
  capHarness.runtime.minWindowWidth('wcap'),
  stateApi.windowMinWidth(capWindowState, capabilityMap),
)
ok(
  'runtime minWindowWidth is smaller than the capability-blind minimum',
  capHarness.runtime.minWindowWidth('wcap') < stateApi.windowMinWidth(capWindowState),
)

const capResized = capHarness.runtime.applyWindowWidth('wcap', 1400)
eq('runtime resize keeps the unavailable panel out of the layout', capResized.layout.order, ['files', 'preview'])
eq(
  'runtime resize persists the capability-filtered file width',
  capHarness.runtime.stateWindow('wcap').panels.files.width,
  1400 - capLayout.widths.preview - 4,
)
ok(
  'runtime inspect still validates a capability-filtered layout',
  capHarness.runtime.inspect().ok === true,
  capHarness.runtime.inspect(),
)

// Not injecting the dep keeps the pre-capability layout, even when info says AI is off.
const legacyHarness = createHarness()
legacyHarness.patch({ info: { ai: false, preview: true } })
legacyHarness.addWindow(windowRecord('wlegacy', { w: 1200 }))
legacyHarness.runtime.ensureUnitForSession('wlegacy', 's1')
legacyHarness.runtime.showPanel('wlegacy', 'ai')
eq('runtime without the capability dep keeps the legacy layout', legacyHarness.runtime.layoutOf('wlegacy').order, [
  'ai',
  'files',
])
eq(
  'runtime without the capability dep keeps the legacy minimum',
  legacyHarness.runtime.minWindowWidth('wlegacy'),
  stateApi.windowMinWidth(legacyHarness.runtime.stateWindow('wlegacy')),
)

// Empty (trash) window: no panel to lay out regardless of the capability map.
const trashHarness = createHarness({ availablePanels: () => ({ ai: false, files: true, preview: false }) })
trashHarness.addWindow(windowRecord('wtrash', { kind: 'trash', path: '', w: 900 }))
const trashLayout = trashHarness.runtime.layoutOf('wtrash')
eq('runtime empty layout has no visible panels', trashLayout.order, [])
eq('runtime empty layout reserves no panel room', trashLayout.minWidth, 0)
eq('runtime empty layout still needs the chrome minimum', trashHarness.runtime.minWindowWidth('wtrash'), 360)

// Navigation inside one workspace branch keeps user-owned panel visibility.
const navHarness = createHarness({
  isWorkspaceRoot: (target) => String(target || '').toLowerCase() === 'd:\\work\\demo\\subws',
})
const navBranchWin = navHarness.addWindow(windowRecord('wnav'))
navHarness.runtime.ensureUnitForSession('wnav', 's1')
navHarness.runtime.showPanel('wnav', 'ai')
navHarness.runtime.setPanelWidth('wnav', 'ai', 500)
navHarness.runtime.showPanel('wnav', 'preview')
const navBefore = navHarness.runtime.stateWindow('wnav')
ok(
  'navigation setup keeps AI and preview visible',
  navBefore.panels.ai.hidden === false && navBefore.panels.preview.hidden === false,
)
navHarness.patch({ windows: [Object.assign({}, navBranchWin, { path: 'D:\\Work\\Demo\\Sub' })] })
navHarness.runtime.reconcile()
const navPlain = navHarness.runtime.stateWindow('wnav')
ok('plain subfolder keeps the AI panel visible', navPlain.panels.ai.hidden === false)
ok('plain subfolder keeps the preview panel visible', navPlain.panels.preview.hidden === false)
eq('plain subfolder keeps the preview unit', navPlain.panels.preview.units.length, 1)
eq('plain subfolder keeps the current AI unit', navPlain.panels.ai.units.length, 1)
eq('plain subfolder keeps the branch workspace key', navPlain.workspaceKey, 'd:\\work\\demo')

navHarness.patch({ windows: [Object.assign({}, navHarness.winById('wnav'), { path: 'D:\\Work\\Demo\\SubWs' })] })
navHarness.runtime.reconcile()
const navRoot = navHarness.runtime.stateWindow('wnav')
ok('workspace subfolder keeps the AI panel visible', navRoot.panels.ai.hidden === false)
ok('workspace subfolder keeps the preview panel visible', navRoot.panels.preview.hidden === false)
eq('workspace subfolder keeps one draft unit for rebinding', navRoot.panels.ai.units.length, 1)
eq('workspace draft unit is unbound', navRoot.panels.ai.units[0].sessionId, '')
eq('workspace subfolder adopts its own workspace key', navRoot.workspaceKey, 'd:\\work\\demo\\subws')
eq('workspace subfolder keeps the AI panel width', navRoot.panels.ai.width, 500)
navHarness.runtime.ensureUnitForSession('wnav', 's2')
eq('rebinding a workspace keeps the AI panel width', navHarness.runtime.stateWindow('wnav').panels.ai.width, 500)

navHarness.patch({ windows: [Object.assign({}, navHarness.winById('wnav'), { path: 'D:\\' })] })
navHarness.runtime.reconcile()
const navParent = navHarness.runtime.stateWindow('wnav')
ok('moving to the workspace parent resets the AI panel', navParent.panels.ai.hidden === true)
ok('moving to the workspace parent keeps the preview panel visible', navParent.panels.preview.hidden === false)

navHarness.patch({ windows: [Object.assign({}, navHarness.winById('wnav'), { path: 'D:\\Other' })] })
navHarness.runtime.reconcile()
const navOther = navHarness.runtime.stateWindow('wnav')
ok('leaving the workspace branch resets the AI panel', navOther.panels.ai.hidden === true)
ok('leaving the workspace branch keeps the preview panel visible', navOther.panels.preview.hidden === false)

// Opening the preview panel after selecting a file must notify `onPanelShown`
// once preview is visible so the selected file is loaded immediately (even with
// no prior preview cache), and closing it must not fire `onPanelShown`.
{
  const previewHarness = createHarness()
  const entryA = { path: 'D:\\Work\\Demo\\a.txt', name: 'a.txt', dir: false }
  const entryB = { path: 'D:\\Work\\Demo\\b.txt', name: 'b.txt', dir: false }
  previewHarness.addWindow(
    windowRecord('wprev', {
      w: 900,
      entries: [entryA, entryB],
      previewPath: '',
      previewData: null,
      previewLoading: false,
    }),
  )
  previewHarness.patch({ focusId: 'wprev', selection: [entryA.path] })
  const shownEvents = []
  const actions = createPanelActions({
    getState: () => previewHarness.state(),
    patch: previewHarness.patch,
    patchWindow: (id, next) => {
      const current = previewHarness.state()
      previewHarness.patch({
        windows: current.windows.map((win) => (win.id === id ? Object.assign({}, win, next) : win)),
      })
    },
    runtime: previewHarness.runtime,
    windowById: (id) => previewHarness.winById(id),
    onPanelShown: (winId, panelId) => {
      const mw = previewHarness.runtime.stateWindow(winId)
      shownEvents.push({ winId, panelId, previewVisible: Boolean(mw && !mw.panels.preview.hidden) })
    },
  })

  const openRes = actions.togglePanel('wprev', 'preview')
  ok('togglePanel opens preview panel', Boolean(openRes) && openRes.ok === true && openRes.hidden === false, openRes)
  eq('togglePanel fires onPanelShown after preview becomes visible', shownEvents, [
    { winId: 'wprev', panelId: 'preview', previewVisible: true },
  ])

  const closeRes = actions.togglePanel('wprev', 'preview')
  ok('togglePanel hides preview panel', Boolean(closeRes) && closeRes.ok === true && closeRes.hidden === true, closeRes)
  eq('hiding preview does not fire onPanelShown', shownEvents.length, 1)

  const frameSource = readFileSync(new URL('../src/windows/frame.js', import.meta.url), 'utf8')
  ok(
    'frame togglePane routes preview through togglePreview',
    /function togglePane\(id\)\s*\{[\s\S]*?id === 'preview'[\s\S]*?togglePreview\(win\.id\)/.test(frameSource),
  )
  const appSource = readFileSync(new URL('../src/app.js', import.meta.url), 'utf8')
  ok(
    'app wires createPanelActions onPanelShown to sync preview selection',
    /onPanelShown:\s*\([^)]*\)\s*=>\s*\{[\s\S]*?panelId === 'preview'[\s\S]*?syncPreviewOnShow\(/.test(appSource),
  )
}

/* ------------------------------------------------------------------ */
/* splitter width jump & maximized window sync (Bug 1 regressions)      */
/* ------------------------------------------------------------------ */
{
  const hSplit = createHarness()
  hSplit.addWindow(windowRecord('ws1', { w: 1200 }))
  hSplit.runtime.ensureUnitForSession('ws1', 's1')
  hSplit.runtime.showPanel('ws1', 'ai')
  hSplit.runtime.setPanelWidth('ws1', 'ai', 320)
  hSplit.runtime.showPanel('ws1', 'preview')
  hSplit.runtime.setPanelWidth('ws1', 'preview', 320)
  hSplit.runtime.applyWindowWidth('ws1', 1200)

  const patchWindow = (id, next) => {
    const current = hSplit.state()
    hSplit.patch({
      windows: current.windows.map((win) => (win.id === id ? Object.assign({}, win, next) : win)),
    })
  }
  const actions = createPanelActions({
    getState: () => hSplit.state(),
    patch: hSplit.patch,
    patchWindow,
    runtime: hSplit.runtime,
    windowById: (id) => hSplit.winById(id),
  })

  // Case A: domTotal is 6px smaller than layoutTotal (e.g. border + splitter mismatch)
  // layout: ai=320, files=552, preview=320 -> layoutTotal = 872
  const resSmaller = actions.commitPanelSplit('ws1', 'files', 'preview', 546, 320)
  eq('commitPanelSplit files|preview keeps exact finalRight when domTotal < layoutTotal', resSmaller.rightWidth, 320)
  eq('layout preview width matches finalRight (0px jump)', hSplit.runtime.layoutOf('ws1').widths.preview, 320)

  // Case B: domTotal > layoutTotal (e.g. stale maximized win.w)
  const resLarger = actions.commitPanelSplit('ws1', 'files', 'preview', 360, 520)
  eq('commitPanelSplit files|preview keeps exact finalRight when domTotal > layoutTotal', resLarger.rightWidth, 520)
  eq('layout preview width matches larger finalRight', hSplit.runtime.layoutOf('ws1').widths.preview, 520)

  // Case C: 4-arg legacy caller still computes right from layoutTotal
  hSplit.runtime.setPanelWidth('ws1', 'preview', 320)
  hSplit.runtime.applyWindowWidth('ws1', 1200)
  const resLegacy = actions.commitPanelSplit('ws1', 'files', 'preview', 512)
  eq('commitPanelSplit 4-arg fallback preserves existing contract', resLegacy.rightWidth, 872 - 512)

  // Case D: End-to-end createSplitService drag on files|preview, ai|files, files|ai
  const origWindow = globalThis.window
  const listeners = new Map()
  globalThis.window = {
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(fn)
    },
    removeEventListener(type, fn) {
      if (listeners.has(type)) listeners.get(type).delete(fn)
    },
  }
  try {
    const emit = (type, evt) => {
      for (const fn of Array.from(listeners.get(type) || [])) fn(evt)
    }
    const makeNode = (initialW, unitId) => ({
      style: {
        width: initialW + 'px',
        minWidth: initialW + 'px',
        maxWidth: initialW + 'px',
      },
      dataset: unitId ? { panelWinId: unitId } : {},
      getBoundingClientRect() {
        return { width: parseFloat(this.style.width) }
      },
    })
    const makeFrame = (widths, unitWidths) => {
      const nodes = {
        '.fm-ai-panel': makeNode(widths.ai),
        '.fm-file-panel': makeNode(widths.files),
        '.fm-preview': makeNode(widths.preview),
      }
      const aiUnits = unitWidths.map((w, idx) => makeNode(w, 'u' + idx))
      return {
        nodes,
        aiUnits,
        querySelector(sel) {
          return nodes[sel] || null
        },
        querySelectorAll(sel) {
          return sel === '.fm-ai[data-panel-win-id]' ? aiUnits : []
        },
      }
    }

    hSplit.runtime.setPanelWidth('ws1', 'ai', 320)
    hSplit.runtime.setPanelWidth('ws1', 'preview', 320)
    hSplit.runtime.applyWindowWidth('ws1', 1200)
    // Simulate 6px border/splitter delta in DOM (files = 546 instead of 552)
    const frameFP = makeFrame({ ai: 320, files: 546, preview: 320 }, [320])
    const splitSvc = createSplitService({
      windowById: (id) => hSplit.winById(id),
      patchWindow,
      shield: { show() {}, hide() {} },
      runtime: hSplit.runtime,
      panelActions: actions,
    })
    splitSvc.startPanelSplit(
      {
        button: 0,
        clientX: 870,
        preventDefault() {},
        stopPropagation() {},
        currentTarget: { closest: () => frameFP },
      },
      'ws1',
      'files',
      'preview',
    )
    emit('pointermove', { clientX: 840 })
    const duringPreview = parseFloat(frameFP.nodes['.fm-preview'].style.width)
    emit('pointerup', { clientX: 840 })
    const afterDomPreview = parseFloat(frameFP.nodes['.fm-preview'].style.width)
    const committedPreview = hSplit.runtime.layoutOf('ws1').widths.preview
    eq('files|preview drag painted width equals post-mouseup DOM width (0px jump)', afterDomPreview, duringPreview)
    eq('files|preview drag painted width equals committed state width (0px jump)', committedPreview, duringPreview)

    // Drag ai|files and verify AI units fill panel width with 0px jump
    const frameAF = makeFrame({ ai: 320, files: 522, preview: 350 }, [320])
    splitSvc.startPanelSplit(
      {
        button: 0,
        clientX: 320,
        preventDefault() {},
        stopPropagation() {},
        currentTarget: { closest: () => frameAF },
      },
      'ws1',
      'ai',
      'files',
    )
    emit('pointermove', { clientX: 380 })
    const duringAi = parseFloat(frameAF.nodes['.fm-ai-panel'].style.width)
    const duringUnit = parseFloat(frameAF.aiUnits[0].style.width)
    emit('pointerup', { clientX: 380 })
    const committedAi = hSplit.runtime.layoutOf('ws1').widths.ai
    eq('ai|files drag painted width equals committed AI width', committedAi, duringAi)
    eq('ai|files drag AI unit fills panel', duringUnit, duringAi)

    // Reverse panelOrder to ['preview', 'files', 'ai'] and drag files|ai
    hSplit.runtime.setPanelOrder('ws1', ['preview', 'files', 'ai'])
    const layoutRev = hSplit.runtime.layoutOf('ws1')
    const frameFA = makeFrame(
      { ai: layoutRev.widths.ai, files: layoutRev.widths.files - 2, preview: layoutRev.widths.preview },
      [layoutRev.widths.ai],
    )
    splitSvc.startPanelSplit(
      {
        button: 0,
        clientX: 750,
        preventDefault() {},
        stopPropagation() {},
        currentTarget: { closest: () => frameFA },
      },
      'ws1',
      'files',
      'ai',
    )
    emit('pointermove', { clientX: 710 })
    const duringAiRev = parseFloat(frameFA.nodes['.fm-ai-panel'].style.width)
    emit('pointerup', { clientX: 710 })
    const afterDomAiRev = parseFloat(frameFA.nodes['.fm-ai-panel'].style.width)
    const committedAiRev = hSplit.runtime.layoutOf('ws1').widths.ai
    eq('files|ai drag painted width equals post-mouseup DOM width', afterDomAiRev, duringAiRev)
    eq('files|ai drag painted width equals committed AI width', committedAiRev, duringAiRev)
  } finally {
    globalThis.window = origWindow
  }

  // Maximized window must not have win.w mutated when togglePanel opens a panel
  const maxWin = hSplit.addWindow(windowRecord('wmax', { w: 400, maximized: true }))
  hSplit.runtime.ensureUnitForSession('wmax', 'smax')
  hSplit.runtime.showPanel('wmax', 'ai')
  const toggleMaxRes = actions.togglePanel('wmax', 'preview')
  ok('togglePanel succeeds on maximized window', toggleMaxRes && toggleMaxRes.ok === true)
  eq('maximized window keeps w unchanged on panel open', hSplit.winById('wmax').w, 400)
  eq('maximized window sets no panelGrow', hSplit.winById('wmax').panelGrow, undefined)

  // Source guards for frame minWidth, CSS splitter widths, top-edge grip, and canvas resize observer
  const frameSource = readFileSync(new URL('../src/windows/frame.js', import.meta.url), 'utf8')
  ok(
    'frame renderAiPanel sets minWidth to layout.widths.ai',
    /className:\s*'fm-ai-panel'[\s\S]*?minWidth:\s*layout\.widths\.ai\s*\+\s*'px'/.test(frameSource),
  )
  ok('frame renders top-edge grip n', /fm-grip-n[\s\S]*?onGripDown\(event,\s*win,\s*'n'\)/.test(frameSource))
  const { CORE_SHARED_CSS: stylesSource } = await import('../src/ui/styles-core.js')
  ok('CSS .fm-split width matches PANEL_SPLITTER (4px)', /\.fm-split\{[^}]*flex:0 0 4px;width:4px/.test(stylesSource))
  ok(
    'CSS .fm-unit-split width matches UNIT_SPLITTER (5px)',
    /\.fm-unit-split\{[^}]*flex:0 0 5px;width:5px/.test(stylesSource),
  )
  ok('CSS defines .fm-grip-n top-edge handle', /\.fm-grip-n\{[^}]*top:0[^}]*cursor:ns-resize/.test(stylesSource))
  const desktopSource = readFileSync(new URL('../src/desktop/desktop.js', import.meta.url), 'utf8')
  ok(
    'desktop observes .fm-canvas resize via onCanvasResize',
    /onCanvasResize/.test(desktopSource) && /ResizeObserver/.test(desktopSource),
  )
  void maxWin
}

/* ------------------------------------------------------------------ */
/* unified layout engine: toggle, slack, clamping, memory & edge drag */
/* ------------------------------------------------------------------ */
{
  eq('comfort widths match 4-folder & 79-char PEP8 specs', layoutApi.PANEL_COMFORT_WIDTH, {
    ai: 420,
    files: 420,
    preview: 610,
  })
  eq('unit min widths match specs', layoutApi.UNIT_MIN_WIDTH, { ai: 320, files: 280, preview: 260 })

  const makeActionsHarness = (canvasWidth) => {
    const hTest = createHarness()
    const origDoc = globalThis.document
    globalThis.document = {
      querySelector(sel) {
        if (sel === '.fm-canvas' && Number.isFinite(canvasWidth)) {
          return { getBoundingClientRect: () => ({ width: canvasWidth, height: 900 }) }
        }
        return null
      },
    }
    const patchWindow = (id, next) => {
      const current = hTest.state()
      hTest.patch({
        windows: current.windows.map((w) => (w.id === id ? Object.assign({}, w, next) : w)),
      })
    }
    const actions = createPanelActions({
      getState: () => hTest.state(),
      patch: hTest.patch,
      patchWindow,
      runtime: hTest.runtime,
      windowById: (id) => hTest.winById(id),
    })
    return {
      hTest,
      actions,
      patchWindow,
      cleanup() {
        globalThis.document = origDoc
      },
    }
  }

  // 1. Default 760px window: open AI (absorbs 340 slack, expands 84px left),
  // open preview (expands 614px right), close preview, close AI (restores x/w).
  const env1 = makeActionsHarness(1800)
  try {
    env1.hTest.addWindow(windowRecord('wt1', { x: 200, y: 60, w: 760, h: 500 }))
    const openAi = env1.actions.togglePanel('wt1', 'ai')
    ok('open AI on 760px window succeeds', openAi.ok === true && openAi.grown === true)
    eq(
      'open AI anchors left and expands to 844px',
      [env1.hTest.winById('wt1').x, env1.hTest.winById('wt1').w],
      [116, 844],
    )
    eq(
      'open AI gives ai=420, files=420',
      [env1.actions.layoutOf('wt1').widths.ai, env1.actions.layoutOf('wt1').widths.files],
      [420, 420],
    )

    const openPrev = env1.actions.togglePanel('wt1', 'preview')
    ok('open preview on 844px window expands outward', openPrev.ok === true && openPrev.grown === true)
    eq(
      'open preview anchors right and grows to 1458px',
      [env1.hTest.winById('wt1').x, env1.hTest.winById('wt1').w],
      [116, 1458],
    )
    eq('three panels at exact comfort widths', env1.actions.layoutOf('wt1').widths, {
      ai: 420,
      files: 420,
      preview: 610,
    })

    env1.actions.togglePanel('wt1', 'preview')
    eq(
      'close preview shrinks back to 844px keeping x',
      [env1.hTest.winById('wt1').x, env1.hTest.winById('wt1').w],
      [116, 844],
    )
    env1.actions.togglePanel('wt1', 'ai')
    eq(
      'close AI shrinks back to 760px and restores x=200',
      [env1.hTest.winById('wt1').x, env1.hTest.winById('wt1').w],
      [200, 760],
    )
  } finally {
    env1.cleanup()
  }

  // 2. Wide solo window (1300px): 100% inward split with zero outer frame jump.
  const env2 = makeActionsHarness(1800)
  try {
    env2.hTest.addWindow(windowRecord('wt2', { x: 100, y: 60, w: 760, h: 500 }))
    env2.actions.commitWindowResize('wt2', { x: 100, y: 60, w: 1300, h: 500 }, { kind: 'e', widths: { files: 1300 } })
    eq(
      'solo resize updates baseWidth without polluting files preferredWidth',
      [
        env2.hTest.runtime.stateWindow('wt2').baseWidth,
        env2.hTest.runtime.stateWindow('wt2').panels.files.preferredWidth,
      ],
      [1300, 420],
    )
    const openWidePrev = env2.actions.togglePanel('wt2', 'preview')
    ok(
      'open preview on 1300px window splits inward without growing',
      openWidePrev.ok === true && openWidePrev.grown === false,
    )
    eq('wide window keeps x and w unchanged', [env2.hTest.winById('wt2').x, env2.hTest.winById('wt2').w], [100, 1300])
    eq('wide window gives preview=610 and files=686', env2.actions.layoutOf('wt2').widths, {
      ai: 0,
      files: 686,
      preview: 610,
    })
    env2.actions.togglePanel('wt2', 'preview')
    eq(
      'closing preview restores solo files=1300',
      [env2.hTest.winById('wt2').w, env2.actions.layoutOf('wt2').widths.files],
      [1300, 1300],
    )
  } finally {
    env2.cleanup()
  }

  // 3. Canvas clamping + proportional compression preserves preferredWidth + restores on close.
  const env3 = makeActionsHarness(1202)
  try {
    env3.hTest.addWindow(windowRecord('wt3', { x: 200, y: 40, w: 760, h: 500 }))
    env3.actions.togglePanel('wt3', 'ai')
    eq('before clamp window is at x=116, w=844', [env3.hTest.winById('wt3').x, env3.hTest.winById('wt3').w], [116, 844])
    env3.actions.togglePanel('wt3', 'preview')
    const clampedWin = env3.hTest.winById('wt3')
    const clampedLayout = env3.actions.layoutOf('wt3')
    const clampedState = env3.hTest.runtime.stateWindow('wt3')
    eq('canvas clamping caps w=1200 and shifts x=0', [clampedWin.x, clampedWin.w], [0, 1200])
    ok(
      'proportional compression respects minimums and fills 1200px',
      clampedLayout.widths.ai >= 320 &&
        clampedLayout.widths.files >= 280 &&
        clampedLayout.widths.preview >= 260 &&
        clampedLayout.widths.ai + clampedLayout.widths.files + clampedLayout.widths.preview + 8 === 1200,
      clampedLayout,
    )
    eq(
      'proportional compression never overwrites preferredWidth',
      [
        clampedState.panels.ai.preferredWidth,
        clampedState.panels.files.preferredWidth,
        clampedState.panels.preview.preferredWidth,
      ],
      [420, 420, 610],
    )
    env3.actions.togglePanel('wt3', 'preview')
    eq(
      'closing preview restores x=116 and w=844',
      [env3.hTest.winById('wt3').x, env3.hTest.winById('wt3').w],
      [116, 844],
    )
    eq(
      'closing preview restores squeezed siblings to 420/420',
      [env3.actions.layoutOf('wt3').widths.ai, env3.actions.layoutOf('wt3').widths.files],
      [420, 420],
    )
  } finally {
    env3.cleanup()
  }

  // 4. Left-edge clamping reversibility (x = 10 -> open ai -> close ai -> x = 10).
  const env4 = makeActionsHarness(1800)
  try {
    env4.hTest.addWindow(windowRecord('wt4', { x: 10, y: 40, w: 760, h: 500 }))
    env4.actions.togglePanel('wt4', 'ai')
    eq('left-clamped open clamps x=0', [env4.hTest.winById('wt4').x, env4.hTest.winById('wt4').w], [0, 844])
    env4.actions.togglePanel('wt4', 'ai')
    eq(
      'left-clamped close restores exact x=10, w=760',
      [env4.hTest.winById('wt4').x, env4.hTest.winById('wt4').w],
      [10, 760],
    )
  } finally {
    env4.cleanup()
  }

  // 5. Hidden panel preferredWidth stays frozen across corner & edge resizes.
  const env5 = makeActionsHarness(2000)
  try {
    env5.hTest.addWindow(windowRecord('wt5', { x: 100, y: 40, w: 760, h: 500 }))
    env5.actions.togglePanel('wt5', 'ai')
    const cornerScaled = layoutApi.solveCornerResize(
      ['ai', 'files'],
      { ai: 420, files: 420 },
      { ai: 320, files: 280 },
      700,
    )
    env5.actions.commitWindowResize('wt5', { x: 100, y: 40, w: 700, h: 420 }, { kind: 'se', widths: cornerScaled })
    eq(
      'hidden preview preferredWidth stays 610 after corner scaling',
      env5.hTest.runtime.stateWindow('wt5').panels.preview.preferredWidth,
      610,
    )
    env5.actions.togglePanel('wt5', 'preview')
    eq('re-opening preview restores its preserved 610 target', env5.actions.layoutOf('wt5').widths.preview, 610)
  } finally {
    env5.cleanup()
  }

  // 6. Progressive edge cascade & proportional corner scaling (pure solver).
  {
    const edgeGrowW = layoutApi.solveEdgeResize(
      ['ai', 'files', 'preview'],
      { ai: 420, files: 420, preview: 610 },
      { ai: 320, files: 280, preview: 260 },
      1458,
      1558,
      'w',
    )
    eq('west edge growth expands ai only', edgeGrowW, { ai: 520, files: 420, preview: 610 })

    // Shrink east edge by 400px: preview gives 350 (610->260), files gives 50 (420->370), ai stays 420.
    const edgeCascadeE = layoutApi.solveEdgeResize(
      ['ai', 'files', 'preview'],
      { ai: 420, files: 420, preview: 610 },
      { ai: 320, files: 280, preview: 260 },
      1458,
      1058,
      'e',
    )
    eq('east edge shrink cascades from preview to files', edgeCascadeE, { ai: 420, files: 370, preview: 260 })

    const cornerHalf = layoutApi.solveCornerResize(
      ['ai', 'files', 'preview'],
      { ai: 400, files: 400, preview: 600 },
      { ai: 320, files: 280, preview: 260 },
      1058,
    )
    ok(
      'corner scaling scales all visible panels proportionally and sums to room',
      cornerHalf.ai >= 320 &&
        cornerHalf.files >= 280 &&
        cornerHalf.preview >= 260 &&
        cornerHalf.ai + cornerHalf.files + cornerHalf.preview === 1050,
      cornerHalf,
    )
  }

  // 7. End-to-end window-drag.js top-edge (n) height resize & corner/edge resize.
  {
    const hDrag = createHarness()
    hDrag.addWindow(windowRecord('wdn', { x: 120, y: 100, w: 844, h: 400 }))
    hDrag.runtime.ensureUnitForSession('wdn', 'sn1')
    hDrag.runtime.showPanel('wdn', 'ai')
    hDrag.runtime.applyWindowWidth('wdn', 844)
    const patchWin = (id, next) => {
      const current = hDrag.state()
      hDrag.patch({ windows: current.windows.map((w) => (w.id === id ? Object.assign({}, w, next) : w)) })
    }
    const dragActions = createPanelActions({
      getState: () => hDrag.state(),
      patch: hDrag.patch,
      patchWindow: patchWin,
      runtime: hDrag.runtime,
      windowById: (id) => hDrag.winById(id),
    })

    const origWindow = globalThis.window
    const origDoc = globalThis.document
    const listeners = new Map()
    globalThis.window = {
      innerWidth: 1600,
      innerHeight: 900,
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, new Set())
        listeners.get(type).add(fn)
      },
      removeEventListener(type, fn) {
        if (listeners.has(type)) listeners.get(type).delete(fn)
      },
    }
    globalThis.document = {
      querySelector(sel) {
        if (sel === '.fm-canvas') return { getBoundingClientRect: () => ({ width: 1600, height: 900 }) }
        return null
      },
      querySelectorAll() {
        return []
      },
    }
    try {
      const emit = (type, evt) => {
        for (const fn of Array.from(listeners.get(type) || [])) fn(evt)
      }
      const mkNode = (w) => ({
        style: { width: w + 'px', minWidth: w + 'px', maxWidth: w + 'px' },
        getBoundingClientRect: () => ({ width: w }),
      })
      const frame = {
        style: { left: '120px', top: '100px', width: '844px', height: '400px', zIndex: '' },
        nodes: { '.fm-ai-panel': mkNode(420), '.fm-file-panel': mkNode(420) },
        aiUnits: [mkNode(420)],
        getBoundingClientRect: () => ({ width: 846, height: 402 }),
        querySelector(sel) {
          return this.nodes[sel] || null
        },
        querySelectorAll(sel) {
          return sel === '.fm-ai[data-panel-win-id]' ? this.aiUnits : []
        },
      }
      const dragSvc = createWindowDrag({
        patchWindow: patchWin,
        bringToFront() {},
        shield: { show() {}, hide() {} },
        runtime: hDrag.runtime,
        panelActions: dragActions,
        windowById: (id) => hDrag.winById(id),
      })

      // Drag top edge 'n' upward past y=0: bottom edge stays pinned at 100+400=500.
      dragSvc.onGripDown(
        {
          button: 0,
          pointerId: 1,
          clientX: 300,
          clientY: 100,
          stopPropagation() {},
          currentTarget: { closest: () => frame },
        },
        hDrag.winById('wdn'),
        'n',
      )
      emit('pointermove', { pointerId: 1, clientX: 300, clientY: -80 })
      eq('n grip live top clamps to 0', frame.style.top, '0px')
      eq('n grip live height pins bottom at 500px', frame.style.height, '500px')
      emit('pointerup', { pointerId: 1, clientX: 300, clientY: -80 })
      const afterNUp = hDrag.winById('wdn')
      eq('n grip commit preserves w and pins bottom', [afterNUp.y, afterNUp.w, afterNUp.h], [0, 844, 500])

      // Drag top edge 'n' downward past min height 220: pins bottom at 500, y=280, h=220.
      dragSvc.onGripDown(
        {
          button: 0,
          pointerId: 2,
          clientX: 300,
          clientY: 0,
          stopPropagation() {},
          currentTarget: { closest: () => frame },
        },
        hDrag.winById('wdn'),
        'n',
      )
      emit('pointermove', { pointerId: 2, clientX: 300, clientY: 400 })
      emit('pointerup', { pointerId: 2, clientX: 300, clientY: 400 })
      const afterNDown = hDrag.winById('wdn')
      eq('n grip clamps to WINDOW_MIN.h and pins bottom', [afterNDown.y, afterNDown.h], [280, 220])
    } finally {
      globalThis.window = origWindow
      globalThis.document = origDoc
    }
  }
}

console.log('\npanel-state unit smoke: ' + (checks - failures) + '/' + checks + ' checks passed')
if (failures > 0) process.exit(1)
