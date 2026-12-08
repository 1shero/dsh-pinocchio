// Navigation history is pure logic, so it can be tested without a browser.
import { pushHistory, stepIndex, canStep } from '../src/nav-history.js'

let passed = 0
const failures = []

function check(name, condition, detail) {
  if (condition) {
    passed += 1
    return
  }
  failures.push(name + (detail === undefined ? '' : ' — ' + JSON.stringify(detail)))
}

// Entering a folder appends and moves the cursor.
{
  let state = pushHistory(['C:\\A'], 0, 'C:\\A\\B')
  check('enter-appends', state.history.length === 2 && state.index === 1, state)
  check('back-enabled', canStep(state.history, state.index, -1))
  check('forward-disabled-at-tip', !canStep(state.history, state.index, 1))

  const back = stepIndex(state.history, state.index, -1)
  check('back-index', back === 0, back)
  state = { history: state.history, index: back }
  check('back-enabled-then', canStep(state.history, state.index, 1))
  check('back-disabled-at-start', !canStep(state.history, state.index, -1))

  const forward = stepIndex(state.history, state.index, 1)
  check('forward-index', forward === 1, forward)
  check('forward-target', state.history[forward] === 'C:\\A\\B', state.history[forward])
}

// Going up records history too, so back returns to the child folder.
{
  let state = pushHistory(['C:\\A'], 0, 'C:\\A\\B')
  state = pushHistory(state.history, state.index, 'C:\\A')
  check('up-appends', state.history.join('|') === 'C:\\A|C:\\A\\B|C:\\A', state.history)
  const back = stepIndex(state.history, state.index, -1)
  check('up-back-returns-child', state.history[back] === 'C:\\A\\B', state.history[back])
}

// Navigating after going back drops the forward entries.
{
  let state = pushHistory(['C:\\A'], 0, 'C:\\A\\B')
  state = { history: state.history, index: stepIndex(state.history, state.index, -1) }
  state = pushHistory(state.history, state.index, 'C:\\A\\C')
  check('truncate-forward', state.history.join('|') === 'C:\\A|C:\\A\\C', state.history)
  check('truncate-index', state.index === 1, state.index)
}

// Re-navigating to the current entry must not duplicate it.
{
  const state = pushHistory(['C:\\A'], 0, 'C:\\A')
  check('no-duplicate', state.history.length === 1 && state.index === 0, state)
}

// An empty/missing history still behaves like a fresh window.
{
  const state = pushHistory(undefined, undefined, 'C:\\A')
  check('fresh-history', state.history.length === 1 && state.index === 0, state)
  check('fresh-cannot-back', stepIndex(state.history, state.index, -1) === -1)
}

if (failures.length > 0) {
  console.error('nav history smoke: ' + failures.length + ' failed')
  for (const failure of failures) console.error('  FAIL ' + failure)
  process.exit(1)
}
console.log('nav history smoke: ' + passed + ' checks passed')
