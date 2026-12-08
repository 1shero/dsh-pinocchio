// unit tests for windows/panel-dom.js — the shared panel/unit width helpers
// extracted from split.js and window-drag.js.
//
// The extraction must be behavior-preserving, so fitUnitWidths is checked both
// against fixed expectations and against a verbatim copy of the old algorithm
// (`legacyFitUnits`) over a deterministic matrix.
import { fitUnitWidths, paintFixedWidth, panelSelector } from '../src/windows/panel-dom.js'
import { UNIT_MIN_WIDTH, UNIT_SPLITTER } from '../src/windows/panel-state.js'

let checks = 0
let failures = 0
function ok(label, value, detail) {
  checks += 1
  if (!value) {
    failures += 1
    console.log('  FAIL ' + label + (detail === undefined ? '' : ' — ' + JSON.stringify(detail)))
  } else {
    console.log('  ok  ' + label)
  }
}
function eq(label, actual, expected) {
  const same = JSON.stringify(actual) === JSON.stringify(expected)
  ok(label, same, same ? undefined : { actual, expected })
}

/* ------------------------------------------------------------------ */
/* panelSelector                                                       */
/* ------------------------------------------------------------------ */
eq('selector ai', panelSelector('ai'), '.fm-ai-panel')
eq('selector files', panelSelector('files'), '.fm-file-panel')
eq('selector preview', panelSelector('preview'), '.fm-preview')
eq('selector unknown id', panelSelector('trash'), null)
eq('selector undefined id', panelSelector(undefined), null)
ok(
  'selector ids stay distinct',
  new Set([panelSelector('ai'), panelSelector('files'), panelSelector('preview')]).size === 3,
)

/* ------------------------------------------------------------------ */
/* paintFixedWidth                                                     */
/* ------------------------------------------------------------------ */
{
  const node = { style: {} }
  paintFixedWidth(node, 240.4)
  eq(
    'paint rounds and pins all three widths',
    [node.style.width, node.style.minWidth, node.style.maxWidth],
    ['240px', '240px', '240px'],
  )
  paintFixedWidth(node, -12)
  eq(
    'paint clamps negative width to 0',
    [node.style.width, node.style.minWidth, node.style.maxWidth],
    ['0px', '0px', '0px'],
  )
  let threw = false
  try {
    paintFixedWidth(null, 100)
    paintFixedWidth({}, 100)
  } catch (error) {
    threw = true
  }
  ok('paint tolerates a missing node/style', threw === false)
}

/* ------------------------------------------------------------------ */
/* fitUnitWidths — fixed cases                                         */
/* ------------------------------------------------------------------ */
eq('no units leaves the DOM untouched', fitUnitWidths([], 800), null)
eq('panelWidth 0 leaves the DOM untouched', fitUnitWidths([300], 0), null)
eq('room fully consumed by splitters leaves the DOM untouched', fitUnitWidths([300, 300], 5), null)
eq('non-array measurement leaves the DOM untouched', fitUnitWidths(undefined, 800), null)

eq('one unit fills the whole panel', fitUnitWidths([300], 800), [800])
eq('one unit is clamped to the minimum in a narrow panel', fitUnitWidths([300], 200), [320])
eq('custom minimum lets one unit shrink', fitUnitWidths([300], 200, { min: 100 }), [200])

// Measured 400/200/100 clamp up to 400/320/320 (total 1040); room = 1200 - 2*5
// = 1190 -> 457.7 / 366.2 / 366.2 -> 458 / 366 / 366.
eq('N units clamp to the minimum then scale by proportion', fitUnitWidths([400, 200, 100], 1200), [458, 366, 366])

// 3 minima of 320 at room 1190 -> 396.67 each -> 397/397/397 (sum 1191);
// rounding leaves -1 px taken from the last unit.
eq('negative remainder goes from the last unit', fitUnitWidths([320, 320, 320], 1200), [397, 397, 396])

// 320/320 at 640 total, room 795 -> 398/398 then -1 px taken from the last unit.
eq('clamps below the minimum and returns the remainder backwards', fitUnitWidths([100, 50], 800), [398, 397])

// Too narrow for two minima: the negative remainder cannot be taken, so the
// units stay at the minimum (the window must grow instead of squeezing).
eq('never goes below the minimum', fitUnitWidths([300, 300], 6), [320, 320])

eq(
  'default options match explicit minimum/splitter',
  fitUnitWidths([300, 200], 760),
  fitUnitWidths([300, 200], 760, { min: UNIT_MIN_WIDTH.ai, splitter: UNIT_SPLITTER }),
)
eq('custom minimum and splitter are honoured', fitUnitWidths([90, 200], 500, { min: 100, splitter: 0 }), [167, 333])

{
  const measured = [300, 200, 100]
  const widths = fitUnitWidths(measured, 800)
  eq('does not mutate the measurements', measured, [300, 200, 100])
  ok('returns a fresh array', widths !== measured)
}

/* ------------------------------------------------------------------ */
/* fitUnitWidths — equivalence with the pre-extraction algorithm       */
/* ------------------------------------------------------------------ */
// Verbatim copy of the old split.js `paintAiUnits` / window-drag.js `fitUnits`
// width arithmetic (both copies were identical). Kept here on purpose: this is
// the regression oracle, not production code.
function legacyFitUnits(measured, panelWidth) {
  const nodes = measured
  if (nodes.length === 0) return null
  const min = 320
  const gap = 5 * (nodes.length - 1)
  const room = Math.max(0, Math.round(panelWidth) - gap)
  const current = nodes.map((width) => Math.max(min, width))
  const total = current.reduce((sum, width) => sum + width, 0)
  if (room <= 0 || total <= 0) return null
  const widths = current.map((width) => Math.max(min, Math.round(width * (room / total))))
  let delta = room - widths.reduce((sum, width) => sum + width, 0)
  let cursor = widths.length - 1
  while (delta !== 0 && cursor >= 0) {
    if (delta > 0) {
      widths[cursor] += delta
      delta = 0
    } else {
      const take = Math.min(-delta, Math.max(0, widths[cursor] - min))
      widths[cursor] -= take
      delta += take
      cursor -= 1
    }
  }
  return widths
}

const MEASURED_SETS = {
  1: [[240], [300], [512.4], [100]],
  2: [
    [240, 240],
    [300, 200],
    [120.5, 480.25],
    [50, 80],
  ],
  3: [
    [300, 200, 100],
    [240, 240, 240],
    [100, 100, 100],
    [321.6, 199.2, 480.9],
  ],
  4: [
    [240, 300, 200, 500],
    [100, 120, 160, 200],
    [333.3, 222.2, 111.1, 55.5],
  ],
  5: [
    [240, 260, 280, 300, 320],
    [100, 100, 100, 100, 100],
  ],
}
const PANEL_WIDTHS = [0, 4, 5, 100, 239, 240, 359, 480, 760, 800, 1200, 1200.5, 1920, 3000]

let compared = 0
const mismatches = []
for (const count of [1, 2, 3, 4, 5]) {
  for (const measured of MEASURED_SETS[count]) {
    for (const panelWidth of PANEL_WIDTHS) {
      const actual = fitUnitWidths(measured, panelWidth)
      const expected = legacyFitUnits(measured, panelWidth)
      compared += 1
      if (JSON.stringify(actual) !== JSON.stringify(expected)) {
        mismatches.push({ measured, panelWidth, actual, expected })
      }
    }
  }
}
ok(
  'equivalence matrix matches the old algorithm (' + compared + ' cases)',
  mismatches.length === 0,
  mismatches.slice(0, 3),
)

{
  // When every minimum fits, the fitted widths add up to the room exactly.
  let invariant = true
  const violations = []
  for (const count of [1, 2, 3, 4, 5]) {
    for (const measured of MEASURED_SETS[count]) {
      for (const panelWidth of PANEL_WIDTHS) {
        const gap = 5 * (count - 1)
        const room = Math.max(0, Math.round(panelWidth) - gap)
        if (room < count * UNIT_MIN_WIDTH.ai) continue
        const widths = fitUnitWidths(measured, panelWidth)
        const sum = widths.reduce((total, width) => total + width, 0)
        if (sum !== room) {
          invariant = false
          violations.push({ measured, panelWidth, sum, room })
        }
      }
    }
  }
  ok('fitted widths fill the room exactly when every minimum fits', invariant, violations.slice(0, 3))
}

console.log('\npanel-dom smoke: ' + (checks - failures) + '/' + checks + ' checks passed')
if (failures > 0) process.exit(1)
