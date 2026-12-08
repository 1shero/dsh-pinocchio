// Workspace-manager column widths are pure maths, tested without a DOM.
import {
  COLUMN_MINS,
  DEFAULT_SHARES,
  SPLITTER_WIDTH,
  WIDTHS_KEY,
  columnWidths,
  dragColumnPair,
  loadShares,
  normalizeShares,
  parseStoredShares,
  saveShares,
  sharesFromWidths,
} from '../src/supervisor/workspace-manager-widths.js'
import {
  WORKSPACE_MANAGER_SLOT,
  WORKSPACE_MANAGER_SLOT_PROPS,
  projectWorkspaces,
} from '../src/supervisor/workspace-manager.js'

let passed = 0
const failures = []
function check(name, condition, detail) {
  if (condition) {
    passed += 1
    return
  }
  failures.push(name + (detail === undefined ? '' : ' — ' + JSON.stringify(detail)))
}
const near = (a, b, epsilon) => Math.abs(a - b) <= (epsilon === undefined ? 1e-9 : epsilon)
const sum = (values) => values.reduce((total, value) => total + value, 0)

check('key-is-frozen', WIDTHS_KEY === 'fm.workspace-manager.widths.v1', WIDTHS_KEY)
check('default-1-2-1', JSON.stringify(DEFAULT_SHARES) === JSON.stringify([0.25, 0.5, 0.25]), DEFAULT_SHARES)
check('mins-left-center-right', JSON.stringify(COLUMN_MINS) === JSON.stringify([220, 360, 220]), COLUMN_MINS)

// Frozen child-slot boundary (M9.1): the center manager content only sees this
// shape; adding/changing a key is a deliberate contract change.
check('slot-name', WORKSPACE_MANAGER_SLOT === 'pinocchio.workspace-manager', WORKSPACE_MANAGER_SLOT)
check('slot-props-frozen-list', Object.isFrozen(WORKSPACE_MANAGER_SLOT_PROPS), WORKSPACE_MANAGER_SLOT_PROPS)
check(
  'slot-props-shape',
  JSON.stringify(WORKSPACE_MANAGER_SLOT_PROPS) ===
    JSON.stringify([
      'workspaces',
      'selectedId',
      'selectedIds',
      'viewMode',
      'sort',
      'sortDir',
      'filter',
      'query',
      'includeArchived',
      'cardScale',
      'refreshToken',
      'onSelect',
      'onOpen',
      'onAction',
      'onViewChange',
      'onQueryChange',
      'onSelectionChange',
      'onToggleArchived',
      'onDeleteSelected',
      'onDeleteSelection',
    ]),
  WORKSPACE_MANAGER_SLOT_PROPS,
)

{
  const projected = projectWorkspaces(
    [{ id: 'ws-b', path: 'D:\\work\\beta', title: 'Beta', sessionIds: ['s1', 's2'] }],
    [
      { sessionId: 's1', cwd: 'd:/work/beta', running: true, updatedAt: 100 },
      { sessionId: 's2', cwd: 'D:\\WORK\\BETA\\', running: false, updatedAt: 300 },
      { sessionId: 's3', cwd: 'D:\\work\\other', running: true, updatedAt: 999 },
    ],
  )
  check('project-one-workspace', projected.length === 1, projected)
  check('project-frozen-item', Object.isFrozen(projected[0]), projected[0])
  check('project-session-count', projected[0].sessionCount === 2, projected[0])
  check('project-running-count', projected[0].runningCount === 1, projected[0])
  check('project-last-activity', projected[0].lastActivityAt === 300, projected[0])
  check('project-path-kept', projected[0].path === 'D:\\work\\beta', projected[0])
  check('project-skips-pathless', projectWorkspaces([{ title: 'no path' }], []).length === 0)
}

check('normalize-raw-1-2-1', JSON.stringify(normalizeShares([1, 2, 1])) === JSON.stringify([0.25, 0.5, 0.25]))
check(
  'normalize-shares-roundtrip',
  JSON.stringify(normalizeShares([0.25, 0.5, 0.25])) === JSON.stringify([0.25, 0.5, 0.25]),
)
check('normalize-null-fallback', JSON.stringify(normalizeShares(null)) === JSON.stringify(DEFAULT_SHARES))
check('normalize-short-fallback', JSON.stringify(normalizeShares([1, 2])) === JSON.stringify(DEFAULT_SHARES))
check('normalize-long-fallback', JSON.stringify(normalizeShares([1, 2, 3, 4])) === JSON.stringify(DEFAULT_SHARES))
check('normalize-zero-fallback', JSON.stringify(normalizeShares([0, 0, 0])) === JSON.stringify(DEFAULT_SHARES))
check('normalize-negative-fallback', JSON.stringify(normalizeShares([-1, 2, 1])) === JSON.stringify(DEFAULT_SHARES))
check('normalize-nan-fallback', JSON.stringify(normalizeShares(['a', 1, 1])) === JSON.stringify(DEFAULT_SHARES))

check('parse-raw-ratios', JSON.stringify(parseStoredShares('[1,2,1]')) === JSON.stringify([0.25, 0.5, 0.25]))
check('parse-malformed-text', parseStoredShares('not-json') === null)
check('parse-null-json', parseStoredShares('null') === null)
check('parse-empty-array', parseStoredShares('[]') === null)
check('parse-wrong-length', parseStoredShares('[1,2,3,4]') === null)
check('parse-zero-vector', parseStoredShares('[0,0,0]') === null)
check('parse-empty-string', parseStoredShares('') === null)

function fakeStorage(initial, options) {
  const values = new Map(Object.entries(initial || {}))
  const config = options || {}
  return {
    values,
    getItem(key) {
      if (config.throwGet) throw new Error('storage unavailable')
      return values.has(key) ? values.get(key) : null
    },
    setItem(key, value) {
      if (config.throwSet) throw new Error('quota exceeded')
      values.set(key, value)
    },
  }
}

{
  const empty = fakeStorage()
  check('load-missing-defaults', JSON.stringify(loadShares(empty)) === JSON.stringify(DEFAULT_SHARES))
  const stored = fakeStorage({ [WIDTHS_KEY]: '[1,3,1]' })
  check('load-stored-normalized', JSON.stringify(loadShares(stored)) === JSON.stringify([0.2, 0.6, 0.2]))
  const broken = fakeStorage({ [WIDTHS_KEY]: '{oops' })
  check('load-broken-defaults', JSON.stringify(loadShares(broken)) === JSON.stringify(DEFAULT_SHARES))
  const throwing = fakeStorage({}, { throwGet: true })
  check('load-throwing-defaults', JSON.stringify(loadShares(throwing)) === JSON.stringify(DEFAULT_SHARES))
  check('load-null-storage-defaults', JSON.stringify(loadShares(null)) === JSON.stringify(DEFAULT_SHARES))
  check('load-undefined-storage-defaults', JSON.stringify(loadShares(undefined)) === JSON.stringify(DEFAULT_SHARES))

  const target = fakeStorage()
  const saved = saveShares(target, [1, 2, 1])
  check('save-normalizes', JSON.stringify(saved) === JSON.stringify([0.25, 0.5, 0.25]), saved)
  check('save-writes-key', target.values.has(WIDTHS_KEY), [...target.values.keys()])
  check('save-roundtrip', JSON.stringify(loadShares(target)) === JSON.stringify([0.25, 0.5, 0.25]))
  check('save-null-storage', saveShares(null, [1, 2, 1]) === null)
  check('save-throwing-storage', saveShares(fakeStorage({}, { throwSet: true }), [1, 2, 1]) === null)
  check(
    'save-invalid-shares-defaults',
    JSON.stringify(saveShares(fakeStorage(), null)) === JSON.stringify(DEFAULT_SHARES),
  )
}

check(
  'shares-from-widths-even',
  JSON.stringify(sharesFromWidths([300, 600, 300])) === JSON.stringify([0.25, 0.5, 0.25]),
)
check(
  'shares-from-widths-custom',
  JSON.stringify(sharesFromWidths([400, 400, 200])) === JSON.stringify([0.4, 0.4, 0.2]),
)

{
  const widths = columnWidths(1200)
  check('column-1200-sum', sum(widths) === 1200 - SPLITTER_WIDTH * 2, widths)
  check(
    'column-1200-ratio',
    Math.abs(widths[1] / widths[0] - 2) < 0.01 && Math.abs(widths[2] / widths[0] - 1) < 0.01,
    widths,
  )
  check('column-1200-exact', JSON.stringify(widths) === JSON.stringify([297, 594, 297]), widths)
  check(
    'column-1200-all-ints',
    widths.every((width) => Number.isInteger(width)),
    widths,
  )
}
{
  const widths = columnWidths(900)
  check('column-900-proportional', JSON.stringify(widths) === JSON.stringify([222, 444, 222]), widths)
}
{
  const widths = columnWidths(850)
  check('column-850-min-left-right', widths[0] === 220 && widths[2] === 220, widths)
  check('column-850-centre-absorbs', widths[1] === 398, widths)
  check('column-850-sum', sum(widths) === 850 - SPLITTER_WIDTH * 2, widths)
}
{
  const widths = columnWidths(800)
  check('column-800-mins', JSON.stringify(widths) === JSON.stringify([220, 360, 220]), widths)
  const tiny = columnWidths(300)
  check('column-tiny-clamps-to-mins', JSON.stringify(tiny) === JSON.stringify([220, 360, 220]), tiny)
  check('column-zero-empty', JSON.stringify(columnWidths(0)) === JSON.stringify([0, 0, 0]))
  check('column-undefined-empty', JSON.stringify(columnWidths(undefined)) === JSON.stringify([0, 0, 0]))
}
{
  const widths = columnWidths(1200, [0.5, 0.3, 0.2])
  check('column-custom-min-centre', widths[1] === 360, widths)
  check('column-custom-sum', sum(widths) === 1188, widths)
  check('column-custom-left-wins', widths[0] > 500, widths)
}
{
  const widths = columnWidths(400, [1, 2, 1], { mins: [100, 100, 100] })
  check('column-custom-mins', JSON.stringify(widths) === JSON.stringify([100, 188, 100]), widths)
  check('column-custom-splitter', sum(columnWidths(1200, [1, 2, 1], { splitter: 0 })) === 1200)
}
{
  const widths = dragColumnPair([297, 594, 297], 0, 50)
  check('drag-left-grows', JSON.stringify(widths) === JSON.stringify([347, 544, 297]), widths)
  check('drag-pair-total-stable', widths[0] + widths[1] === 891, widths)
  const clampedLeft = dragColumnPair([297, 594, 297], 0, -500)
  check('drag-left-min', clampedLeft[0] === 220 && clampedLeft[1] === 671, clampedLeft)
  const clampedCentre = dragColumnPair([297, 594, 297], 0, 500)
  check('drag-centre-min', clampedCentre[0] === 531 && clampedCentre[1] === 360, clampedCentre)
  const right = dragColumnPair([297, 594, 297], 1, 100)
  check('drag-right-min', right[1] === 671 && right[2] === 220, right)
  check(
    'drag-invalid-splitter',
    JSON.stringify(dragColumnPair([297, 594, 297], 2, 10)) === JSON.stringify([297, 594, 297]),
  )
  check('drag-invalid-widths', JSON.stringify(dragColumnPair(null, 0, 10)) === JSON.stringify([220, 360, 220]))
}

{
  // Invariants across a wide range of canvases: integer widths, summing to the
  // canvas minus splitters, never below the column minimums. Below the total
  // minimum the shell keeps the minimums (and clips), so only clamp there.
  const minsSum = sum(COLUMN_MINS)
  let bad = null
  for (let canvas = 300; canvas <= 2401; canvas += 17) {
    const widths = columnWidths(canvas)
    const available = canvas - SPLITTER_WIDTH * 2
    if (!widths.every((width, index) => Number.isInteger(width) && width >= COLUMN_MINS[index])) {
      bad = { canvas, widths }
      break
    }
    if (available <= minsSum) {
      if (JSON.stringify(widths) !== JSON.stringify(COLUMN_MINS)) {
        bad = { canvas, widths, expected: COLUMN_MINS }
        break
      }
      continue
    }
    if (sum(widths) !== available) {
      bad = { canvas, widths, total: sum(widths), available }
      break
    }
  }
  check('column-invariants', bad === null, bad)
}

if (failures.length > 0) {
  console.error('workspace manager widths smoke: ' + failures.length + ' failed')
  for (const failure of failures) console.error('  FAIL ' + failure)
  process.exit(1)
}
console.log('workspace manager widths smoke: ' + passed + ' checks passed')
