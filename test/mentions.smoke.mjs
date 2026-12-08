/**
 * `@` path mention smoke test — run with `node test/mentions.smoke.mjs`.
 *
 * Two layers:
 *  - mentions.js pure functions: token parsing, candidate normalization/ranking,
 *    insertion text, the keyboard menu contract and the menu state shape;
 *  - composer.js integration with injected deps: the menu opens from the caret,
 *    filters the window's live entries, moves with the keyboard, inserts
 *    `@"path"` and never sends a prompt (the harness RPC throws if it is called).
 */
import { strict as assert } from 'node:assert'
import {
  MENTION_LIMIT,
  insertMention,
  mentionCandidates,
  mentionKeyAction,
  mentionRank,
  mentionTokenAt,
  moveMentionIndex,
  normalizeMentionEntries,
  normalizeMentionState,
  sameMentionState,
} from '../src/ai/mentions.js'
import { createComposer } from '../src/ai/composer.js'

let checks = 0
function ok(label, value) {
  checks += 1
  if (!value) throw new Error('FAILED: ' + label)
  console.log('  ok  ' + label)
}
function eq(label, actual, expected) {
  try {
    assert.deepEqual(actual, expected)
  } catch (error) {
    throw new Error('FAILED: ' + label + '\n' + error.message)
  }
  checks += 1
  console.log('  ok  ' + label)
}

/* --------------------------------------------------------------------- */
/* token parsing                                                        */
/* --------------------------------------------------------------------- */

eq('a bare @ at the end is an empty-query token', mentionTokenAt('@', 1), { start: 0, end: 1, query: '', key: '0:' })
eq('@ after text at the start of a word is a token', mentionTokenAt('hi @sr', 6), {
  start: 3,
  end: 6,
  query: 'sr',
  key: '3:sr',
})
eq('@ at the very start of the text is a token', mentionTokenAt('@src', 4).query, 'src')
eq('@ after a newline is a token', mentionTokenAt('one\ntwo @ma', 12).start, 8)
eq('query uses the text before the caret only', mentionTokenAt('hello @srX', 9), {
  start: 6,
  end: 9,
  query: 'sr',
  key: '6:sr',
})
eq('caret in the middle of an unfinished word still parses', mentionTokenAt('@source', 4), {
  start: 0,
  end: 4,
  query: 'sou',
  key: '0:sou',
})
eq('caret at 0 has no token', mentionTokenAt('@src', 0), null)
eq('negative caret clamps to 0 and has no token', mentionTokenAt('@src', -4), null)
eq('caret past the end clamps to the text length', mentionTokenAt('@src', 99).end, 4)
eq('plain text has no token', mentionTokenAt('no mention here', 15), null)
eq('empty/null text has no token', mentionTokenAt(null, 0), null)
eq('an email address does not open the menu', mentionTokenAt('write me@example.com', 21), null)
eq('@ glued to a non-space character is not a token', mentionTokenAt('a@b', 3), null)
eq('whitespace after @ ends the token', mentionTokenAt('@foo bar', 8), null)
eq('a leading whitespace-terminated word keeps the menu closed', mentionTokenAt('@foo tail', 4), null)
eq('a quoted mention is not retriggered', mentionTokenAt('@"D:\\work\\readme.md"', 22), null)
eq('typing the opening quote does not open the menu', mentionTokenAt('@"', 2), null)
eq('an apostrophe does not confuse the trigger', mentionTokenAt("it's @src", 9).query, 'src')
eq('a backslash path query is accepted as-is', mentionTokenAt('@work\\src', 9), {
  start: 0,
  end: 9,
  query: 'work\\src',
  key: '0:work\\src',
})

/* --------------------------------------------------------------------- */
/* candidates: normalize, filter, rank                                  */
/* --------------------------------------------------------------------- */

const entries = [
  { name: 'src', path: 'D:\\work\\src', dir: true },
  { name: 'readme.md', path: 'D:\\work\\readme.md', dir: false },
  { name: 'README.txt', path: 'D:\\work\\README.txt', dir: false },
  { name: 'main.js', path: 'D:\\work\\src\\main.js', dir: false },
  { name: 'report.md', path: 'D:\\work\\docs\\report.md', dir: false },
  // Duplicate path with different case: the first occurrence wins.
  { name: 'Readme.md', path: 'D:\\work\\Readme.md', dir: false },
  null,
  { name: 'no-path' },
]

const normalized = normalizeMentionEntries(entries)
eq('normalization keeps objects, drops malformed rows', normalized.length, 5)
eq(
  'normalization dedupes paths case-insensitively',
  normalized.filter((item) => item.path.toLowerCase() === 'd:\\work\\readme.md').length,
  1,
)
eq('normalization reports folders', normalized[0].dir, true)
eq(
  'normalization falls back to the path base name',
  normalizeMentionEntries([{ path: 'D:\\work\\plain.txt' }])[0].name,
  'plain.txt',
)
eq('normalization tolerates null', normalizeMentionEntries(null), [])

eq('exact name ranks first', mentionRank({ name: 'main.js', path: 'D:\\work\\main.js' }, 'main.js'), 0)
eq('name prefix ranks second', mentionRank({ name: 'main.js', path: 'D:\\work\\main.js' }, 'mai'), 1)
eq('name substring ranks third', mentionRank({ name: 'main.js', path: 'D:\\work\\main.js' }, 'ain'), 2)
eq('path-only substring ranks last', mentionRank({ name: 'report.md', path: 'D:\\work\\docs\\report.md' }, 'docs'), 3)
eq('unmatched entries rank -1', mentionRank({ name: 'main.js', path: 'D:\\work\\main.js' }, 'zzz'), -1)
eq('an empty query ranks everything equally', mentionRank({ name: 'main.js', path: 'D:\\work\\main.js' }, ''), 0)

eq(
  'empty query preserves window order and cuts at the limit',
  mentionCandidates(entries, '', { limit: 3 }).map((item) => item.name),
  ['src', 'readme.md', 'README.txt'],
)
eq(
  'default limit is the exported menu size',
  mentionCandidates(entries, '').length,
  Math.min(MENTION_LIMIT, normalized.length),
)
eq(
  'a query filters by name',
  mentionCandidates(entries, 'readme').map((item) => item.name),
  ['readme.md', 'README.txt'],
)
eq(
  'a query can match the path',
  mentionCandidates(entries, 'docs').map((item) => item.name),
  ['report.md'],
)
eq(
  'prefix matches come before substring matches',
  mentionCandidates(
    [
      { name: 'my-report.md', path: 'D:\\work\\my-report.md' },
      { name: 'report.md', path: 'D:\\work\\report.md' },
    ],
    'report',
  ).map((item) => item.name),
  ['report.md', 'my-report.md'],
)
eq(
  'folders win ties at the same rank',
  mentionCandidates(
    [
      { name: 'alpha1.txt', path: 'D:\\work\\alpha1.txt', dir: false },
      { name: 'alpha2', path: 'D:\\work\\alpha2', dir: true },
    ],
    'alpha',
  ).map((item) => item.name),
  ['alpha2', 'alpha1.txt'],
)
eq('unmatched queries produce no candidates', mentionCandidates(entries, 'zzz'), [])
eq('limit clamps and never invents rows', mentionCandidates(entries, '', { limit: 2 }).length, 2)
eq(
  'candidate paths are unique case-insensitively',
  new Set(mentionCandidates(entries, 're').map((item) => item.path.toLowerCase())).size,
  mentionCandidates(entries, 're').length,
)
eq('candidate rows carry path, name and dir', Object.keys(mentionCandidates(entries, 'src')[0]).sort(), [
  'dir',
  'name',
  'path',
])

/* --------------------------------------------------------------------- */
/* insertion                                                             */
/* --------------------------------------------------------------------- */

const insertEnd = insertMention('hi @sr', { start: 3, end: 6 }, 'D:\\work\\src')
eq('insertion replaces the token with a quoted path', insertEnd.text, 'hi @"D:\\work\\src" ')
eq('insertion reports the caret after the inserted mention and gap', insertEnd.caret, insertEnd.text.length)
eq('insertion reports the exact mention text', insertEnd.mention, '@"D:\\work\\src"')

const insertBeforeSpace = insertMention('@a tail', { start: 0, end: 2 }, 'D:\\work\\a.txt')
eq('an existing whitespace after the caret is not duplicated', insertBeforeSpace.text, '@"D:\\work\\a.txt" tail')
const insertBeforeWord = insertMention('@aX', { start: 0, end: 2 }, 'D:\\work\\a.txt')
eq('a following word is separated by exactly one space', insertBeforeWord.text, '@"D:\\work\\a.txt" X')
const insertMiddle = insertMention('see @a now', { start: 4, end: 6 }, 'a.txt')
eq('insertion keeps text after the caret', insertMiddle.text, 'see @"a.txt" now')
eq('insertion caret points inside the updated text', insertMiddle.text.slice(0, insertMiddle.caret), 'see @"a.txt"')
eq('empty path leaves the text untouched', insertMention('keep @x', { start: 5, end: 7 }, '').text, 'keep @x')
eq('insertion clamps a caret past the end', insertMention('@x', { start: 0, end: 99 }, 'p').text, '@"p" ')

/* --------------------------------------------------------------------- */
/* keyboard menu contract                                                */
/* --------------------------------------------------------------------- */

eq('down moves the highlight', mentionKeyAction('ArrowDown', { open: true, count: 3, index: 0 }), {
  handled: true,
  action: 'move',
  index: 1,
})
eq('down wraps at the end', mentionKeyAction('ArrowDown', { open: true, count: 3, index: 2 }), {
  handled: true,
  action: 'move',
  index: 0,
})
eq('up wraps at the start', mentionKeyAction('ArrowUp', { open: true, count: 3, index: 0 }), {
  handled: true,
  action: 'move',
  index: 2,
})
eq('enter accepts the highlighted row', mentionKeyAction('Enter', { open: true, count: 3, index: 1 }), {
  handled: true,
  action: 'accept',
  index: 1,
})
eq('tab accepts the highlighted row', mentionKeyAction('Tab', { open: true, count: 2, index: 1 }), {
  handled: true,
  action: 'accept',
  index: 1,
})
eq('escape closes the menu', mentionKeyAction('Escape', { open: true, count: 3, index: 1 }), {
  handled: true,
  action: 'close',
  index: 1,
})
eq(
  'an out-of-range index is clamped before accepting',
  mentionKeyAction('Enter', { open: true, count: 3, index: 9 }).index,
  2,
)
eq('closed menu never consumes a key', mentionKeyAction('Enter', { open: false, count: 3, index: 0 }), {
  handled: false,
  action: 'none',
  index: -1,
})
eq('an empty menu never consumes a key', mentionKeyAction('ArrowDown', { open: true, count: 0, index: 0 }), {
  handled: false,
  action: 'none',
  index: -1,
})
eq('other keys pass through to the composer', mentionKeyAction('a', { open: true, count: 3, index: 0 }), {
  handled: false,
  action: 'none',
  index: 0,
})
eq('moveMentionIndex handles an empty list', moveMentionIndex(0, 0, 1), -1)
eq('moveMentionIndex wraps negative steps', moveMentionIndex(0, 3, -1), 2)

/* --------------------------------------------------------------------- */
/* per-window menu state                                                 */
/* --------------------------------------------------------------------- */

const CLOSED_MENTION_STATE = {
  open: false,
  start: 0,
  end: 0,
  query: '',
  index: 0,
  path: '',
  dismissed: '',
}

eq('an absent mention state normalizes to the closed shape', normalizeMentionState(null), CLOSED_MENTION_STATE)
eq('an undefined mention state normalizes to the closed shape', normalizeMentionState(undefined), CLOSED_MENTION_STATE)
eq('an empty mention state normalizes to the closed shape', normalizeMentionState({}), CLOSED_MENTION_STATE)
eq(
  'a mention state keeps every persisted field',
  normalizeMentionState({
    open: true,
    start: 3,
    end: 6,
    query: 'sr',
    index: 2,
    path: 'D:\\work',
    dismissed: '3:sr',
  }),
  { open: true, start: 3, end: 6, query: 'sr', index: 2, path: 'D:\\work', dismissed: '3:sr' },
)
eq(
  'non-numeric mention spans fall back to zero',
  [normalizeMentionState({ start: 'x', end: null }).start, normalizeMentionState({ start: 'x', end: null }).end],
  [0, 0],
)
eq('a numeric string mention index becomes a number', normalizeMentionState({ index: '2' }).index, 2)

const mentionState = normalizeMentionState({
  open: true,
  start: 0,
  end: 3,
  query: 'sr',
  index: 1,
  path: 'D:\\work',
})
ok('the same mention state reference compares equal', sameMentionState(mentionState, mentionState))
ok(
  'structurally identical mention states compare equal',
  sameMentionState(mentionState, Object.assign({}, mentionState)),
)
ok(
  'a partial mention state equals its normalized form',
  sameMentionState({ open: true, start: 0, end: 3, query: 'sr', index: 1, path: 'D:\\work' }, mentionState),
)
ok(
  'a dismissed difference makes mention states different',
  sameMentionState(mentionState, Object.assign({}, mentionState, { dismissed: '0:sr' })) === false,
)
ok(
  'an open/closed difference makes mention states different',
  sameMentionState(mentionState, Object.assign({}, mentionState, { open: false })) === false,
)
ok('null never equals an open mention state', sameMentionState(null, mentionState) === false)

/* --------------------------------------------------------------------- */
/* composer integration                                                  */
/* --------------------------------------------------------------------- */

const workEntries = [
  { name: 'src', path: 'D:\\work\\src', dir: true },
  { name: 'readme.md', path: 'D:\\work\\readme.md', dir: false },
  { name: 'report.md', path: 'D:\\work\\report.md', dir: false },
  { name: 'notes.txt', path: 'D:\\work\\notes.txt', dir: false },
  { name: 'main.js', path: 'D:\\work\\main.js', dir: false },
]

function createHarness(options = {}) {
  const state = {
    windows: [
      {
        id: 'w1',
        path: options.path || 'D:\\work',
        input: '',
        entries: (options.entries === undefined ? workEntries : options.entries).slice(),
        ai: {
          sessionId: 's1',
          busy: false,
          following: true,
          cursor: 0,
          conv: null,
          references: [],
          pending: [],
        },
      },
    ],
  }
  const rpcCalls = []
  const drafts = {
    saved: [],
    save(key, value) {
      this.saved.push({ key, value })
      return true
    },
    load() {
      return null
    },
    clear() {},
  }
  async function rpc(action, body) {
    rpcCalls.push({ action, body })
    // Mention insertion must never reach the Host.
    throw new Error('unexpected rpc ' + action)
  }
  function windowById(id) {
    return state.windows.find((win) => win.id === id) || null
  }
  function patchWindow(id, next) {
    const index = state.windows.findIndex((win) => win.id === id)
    if (index < 0) return
    state.windows[index] = Object.assign({}, state.windows[index], next)
  }
  function patchWindowAi(id, patchAi) {
    const win = windowById(id)
    if (!win) return
    patchWindow(id, { ai: Object.assign({}, win.ai, patchAi) })
  }
  const polling = {
    start() {},
    startDirect() {},
    async drain() {},
    async refreshQueue() {
      return null
    },
  }
  const composer = createComposer({
    getState: () => state,
    rpc,
    windowById,
    patchWindow,
    patchWindowAi,
    createConversation: (sessionId) => ({
      sessionId,
      rows: [],
      tools: {},
      live: null,
      cursor: 0,
      seq: 0,
      hasMore: false,
    }),
    polling,
    loadSessions: async () => [],
    loadWorkspaces: async () => [],
    aiOptions: { applyPendingAiOptions: async () => {} },
    ensureWorkspaceFor: async () => 'ws1',
    setTip: () => {},
    describeError: (error) => String((error && error.message) || error),
    debugLog: () => {},
    newRequestId: () => 'req-1',
    drafts,
    entriesFor: (id) => {
      const win = windowById(id)
      return win && Array.isArray(win.entries) ? win.entries : []
    },
  })
  return { state, windowById, patchWindow, patchWindowAi, rpcCalls, drafts, composer }
}

const MENTION_STATE_FIELDS = ['dismissed', 'end', 'index', 'open', 'path', 'query', 'start']

/**
 * The composer persists exactly the normalized shape. A field added to
 * mentions.js without a value at one composer transition would show up as a
 * missing key or an undefined value here.
 */
function checkMentionStateShape(label, state) {
  eq(label, Object.keys(state || {}).sort(), MENTION_STATE_FIELDS)
  ok(
    label + ' leaves no field undefined',
    MENTION_STATE_FIELDS.every((field) => state && state[field] !== undefined),
  )
}

const harness = createHarness()
const composer = harness.composer

// Empty query: first entries of the current window.
composer.setWindowInput('w1', '@', 1)
let view = composer.mentionView('w1')
ok('typing @ opens the menu', Boolean(view))
eq(
  'empty-query candidates are the first window entries',
  view.items.map((item) => item.name),
  ['src', 'readme.md', 'report.md', 'notes.txt', 'main.js'],
)
eq('the first row is highlighted', view.index, 0)
eq(
  'the menu records the token span',
  { start: view.start, end: view.end, query: view.query },
  { start: 0, end: 1, query: '' },
)
eq(
  'the menu lists files and folders',
  view.items.some((item) => item.dir) && view.items.some((item) => !item.dir),
  true,
)
eq('the menu exposes the canonical token key', view.key, mentionTokenAt('@', 1).key)
checkMentionStateShape('the open menu persists the complete state shape', harness.windowById('w1').ai.mentions)
eq('the open menu records the folder it belongs to', harness.windowById('w1').ai.mentions.path, 'D:\\work')

// Typing narrows the query and re-filters.
composer.setWindowInput('w1', '@re', 3)
view = composer.mentionView('w1')
eq(
  'typing filters the candidates',
  view.items.map((item) => item.name),
  ['readme.md', 'report.md'],
)
eq('a changed query resets the highlight', view.index, 0)

// Path-only matches work too.
composer.setWindowInput('w1', '@work\\re', 8)
eq('a path query filters as well', composer.mentionView('w1').items.length, 2)

// Keyboard navigation.
composer.setWindowInput('w1', '@', 1)
const down = composer.mentionKeyDown('w1', 'ArrowDown')
eq(
  'ArrowDown is consumed by the menu',
  { handled: down.handled, action: down.action },
  { handled: true, action: 'move' },
)
eq('ArrowDown moves the highlight', composer.mentionView('w1').index, 1)
checkMentionStateShape('a highlight move persists the complete state shape', harness.windowById('w1').ai.mentions)
eq('a highlight move keeps the token span', harness.windowById('w1').ai.mentions.start, 0)
const up = composer.mentionKeyDown('w1', 'ArrowUp')
eq('ArrowUp is consumed by the menu', { handled: up.handled, action: up.action }, { handled: true, action: 'move' })
eq('ArrowUp moves the highlight back', composer.mentionView('w1').index, 0)
eq('keyboard navigation never sends anything', harness.rpcCalls.length, 0)

// Enter inserts instead of sending.
const accepted = composer.mentionKeyDown('w1', 'Enter')
ok('Enter is consumed by the menu', accepted.handled === true && accepted.action === 'accept')
eq('Enter inserts the highlighted candidate', harness.windowById('w1').input, '@"D:\\work\\src" ')
eq(
  'the returned caret sits after the mention',
  harness.windowById('w1').input.slice(0, accepted.caret),
  '@"D:\\work\\src" ',
)
eq('the menu closes after insertion', composer.mentionView('w1'), null)
eq('insertion does not send a prompt', harness.rpcCalls.length, 0)
eq(
  'the draft keeps the inserted text',
  harness.drafts.saved[harness.drafts.saved.length - 1].value.text,
  '@"D:\\work\\src" ',
)
const acceptedState = harness.windowById('w1').ai.mentions
checkMentionStateShape('an accepted mention persists the complete state shape', acceptedState)
eq(
  'an accepted mention closes with an empty query and no dismissal',
  [acceptedState.open, acceptedState.query, acceptedState.dismissed],
  [false, '', ''],
)
eq(
  'an accepted mention spans from the token start to the inserted caret',
  { start: acceptedState.start, end: acceptedState.end },
  { start: 0, end: accepted.caret },
)

// Tab accepts too.
const tabHarness = createHarness()
tabHarness.composer.setWindowInput('w1', 'see @ma', 7)
const tabView = tabHarness.composer.mentionView('w1')
eq(
  'a prefix query highlights its name match',
  tabView.items.map((item) => item.name),
  ['main.js'],
)
const tabAccepted = tabHarness.composer.mentionKeyDown('w1', 'Tab')
ok('Tab is consumed by the menu', tabAccepted.handled === true && tabAccepted.action === 'accept')
eq('Tab inserts the highlighted candidate', tabHarness.windowById('w1').input, 'see @"D:\\work\\main.js" ')
eq('Tab never sends a prompt', tabHarness.rpcCalls.length, 0)

// Escape closes and stays dismissed for the same token until the query changes.
// The token does not start at 0, so the dismissal proves the canonical key.
const escHarness = createHarness()
escHarness.composer.setWindowInput('w1', 'ask @sr', 7)
const escView = escHarness.composer.mentionView('w1')
ok('Escape has a menu to close', Boolean(escView))
const escaped = escHarness.composer.mentionKeyDown('w1', 'Escape')
ok('Escape is consumed by the menu', escaped.handled === true && escaped.action === 'close')
eq('Escape closes the menu', escHarness.composer.mentionView('w1'), null)
eq(
  'Escape dismisses by the canonical token key',
  escHarness.windowById('w1').ai.mentions.dismissed,
  mentionTokenAt('ask @sr', 7).key,
)
eq('Escape dismissal equals the menu token key', escHarness.windowById('w1').ai.mentions.dismissed, escView.key)
checkMentionStateShape('an Esc close persists the complete state shape', escHarness.windowById('w1').ai.mentions)
eq(
  'an Esc close keeps the token span of the menu',
  {
    start: escHarness.windowById('w1').ai.mentions.start,
    end: escHarness.windowById('w1').ai.mentions.end,
    query: escHarness.windowById('w1').ai.mentions.query,
  },
  { start: escView.start, end: escView.end, query: escView.query },
)
escHarness.composer.mentionCaret('w1', 7)
eq('the dismissed token stays closed on caret re-parse', escHarness.composer.mentionView('w1'), null)
escHarness.composer.setWindowInput('w1', 'ask @src', 8)
ok('a changed query reopens the menu', Boolean(escHarness.composer.mentionView('w1')))
eq('Escape never sends a prompt', escHarness.rpcCalls.length, 0)

// Blur closes without permanently dismissing the current token.
const blurHarness = createHarness()
blurHarness.composer.setWindowInput('w1', '@', 1)
const blurView = blurHarness.composer.mentionView('w1')
blurHarness.composer.mentionClose('w1')
eq('blur closes the menu', blurHarness.composer.mentionView('w1'), null)
const blurState = blurHarness.windowById('w1').ai.mentions
checkMentionStateShape('a blur close persists the complete state shape', blurState)
eq(
  'a blur close keeps the token span and clears the highlight and dismissal',
  [blurState.open, blurState.start, blurState.end, blurState.query, blurState.index, blurState.dismissed],
  [false, blurView.start, blurView.end, blurView.query, 0, ''],
)
blurHarness.composer.mentionCaret('w1', 1)
ok('refocusing the same token reopens the menu', Boolean(blurHarness.composer.mentionView('w1')))

// Clicking a row accepts exactly that index.
const clickHarness = createHarness()
clickHarness.composer.setWindowInput('w1', '@', 1)
const clicked = clickHarness.composer.mentionAccept('w1', 1)
eq('a clicked row is inserted by index', clickHarness.windowById('w1').input, '@"D:\\work\\readme.md" ')
eq('a clicked row returns its caret', clicked.caret, clickHarness.windowById('w1').input.length)
eq('a click never sends a prompt', clickHarness.rpcCalls.length, 0)
checkMentionStateShape('a clicked accept persists the complete state shape', clickHarness.windowById('w1').ai.mentions)

// No entries means no menu at all.
const emptyHarness = createHarness({ entries: [] })
emptyHarness.composer.setWindowInput('w1', 'ask @', 5)
eq('no entries means no empty menu', emptyHarness.composer.mentionView('w1'), null)
emptyHarness.composer.setWindowInput('w1', 'ask @zzz', 8)
eq('no filter match means no menu', emptyHarness.composer.mentionView('w1'), null)

// Duplicate paths (different case) collapse to one row.
const dedupeHarness = createHarness({
  entries: [
    { name: 'Readme.md', path: 'D:\\work\\Readme.md', dir: false },
    { name: 'readme.md', path: 'd:\\work\\readme.md', dir: false },
  ],
})
dedupeHarness.composer.setWindowInput('w1', '@', 1)
eq('duplicate paths appear once', dedupeHarness.composer.mentionView('w1').items.length, 1)

// The window's entries are live: a refresh is reflected and a folder switch
// invalidates the old menu instead of showing stale candidates.
const liveHarness = createHarness()
liveHarness.composer.setWindowInput('w1', '@', 1)
liveHarness.patchWindow('w1', { entries: [{ name: 'only.txt', path: 'D:\\work\\only.txt', dir: false }] })
eq(
  'candidate list follows the live window entries',
  liveHarness.composer.mentionView('w1').items.map((item) => item.name),
  ['only.txt'],
)
liveHarness.patchWindow('w1', { path: 'D:\\other' })
eq('a folder switch invalidates the open menu', liveHarness.composer.mentionView('w1'), null)

// Programmatic writes without a caret close the menu.
const programmatic = createHarness()
programmatic.composer.setWindowInput('w1', '@', 1)
ok('programmatic check has a menu', Boolean(programmatic.composer.mentionView('w1')))
programmatic.composer.setWindowInput('w1', '@ restored')
eq('a write without a caret closes the menu', programmatic.composer.mentionView('w1'), null)

// An ordinary text change (no @) never opens a menu and still saves the draft.
const plainHarness = createHarness()
plainHarness.composer.setWindowInput('w1', 'plain question', 14)
eq('plain text leaves the menu closed', plainHarness.composer.mentionView('w1'), null)
eq('plain typing still saves a draft', plainHarness.drafts.saved.length, 1)
eq('mention typing makes no RPC calls', harness.rpcCalls.length, 0)

console.log('\nmentions smoke: ' + checks + ' checks passed')
