/**
 * Per-session composer draft smoke test — run with
 * `node test/drafts.smoke.mjs`.
 *
 * Covers, without a browser, Playwright or a Host:
 * - the pure draft helpers (key precedence, reference dedupe, blank/sent matching);
 * - save on input, restore on session switch and on window/attach restore;
 * - key switching between sessions and between folder-keyed windows, with no
 *   cross-session leak and no overwrite of a newer draft;
 * - clearing after a successful send, keeping the text after a failed one;
 * - silent degradation when localStorage fails or is absent;
 * - reference dedupe through a real save/restore round trip.
 *
 * The harness mirrors the composer/session-actions wiring in app.js; the
 * browser-only assembly (app.js) is not imported here.
 */
import { strict as assert } from 'node:assert'
import { baseName, samePath } from '../src/core/paths.js'
import {
  DRAFT_STORAGE_PREFIX,
  createDrafts,
  draftKey,
  draftSnapshot,
  isBlankDraft,
  normalizeDraft,
  normalizeReferences,
  sameDraft,
  windowDraftKey,
} from '../src/ai/drafts.js'
import { createComposer } from '../src/ai/composer.js'
import { createSessionActions } from '../src/ai/session-actions.js'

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
/* in-memory localStorage                                                */
/* --------------------------------------------------------------------- */

function createMemoryStorage(options) {
  const settings = options || {}
  const fail = settings.fail || null
  const data = new Map()
  const gate = (name) => {
    if (fail && fail(name)) throw new Error('storage ' + name + ' unavailable')
  }
  return {
    get length() {
      return data.size
    },
    key(index) {
      const keys = Array.from(data.keys())
      return index >= 0 && index < keys.length ? keys[index] : null
    },
    getItem(key) {
      gate('getItem')
      return data.has(key) ? data.get(key) : null
    },
    setItem(key, value) {
      gate('setItem')
      data.set(key, String(value))
    },
    removeItem(key) {
      gate('removeItem')
      data.delete(key)
    },
    _data: data,
  }
}

const throwingStorage = createMemoryStorage({ fail: () => true })

function storedDraft(storage, key) {
  const raw = storage.getItem(key)
  return raw ? JSON.parse(raw) : null
}

/* --------------------------------------------------------------------- */
/* pure helpers                                                          */
/* --------------------------------------------------------------------- */

eq(
  'session id wins over the folder fallback',
  draftKey({ sessionId: 's1', folderPath: 'D:\\work' }),
  DRAFT_STORAGE_PREFIX + 'session:s1',
)
eq('folder path is the fallback key', draftKey({ folderPath: 'D:\\work' }), DRAFT_STORAGE_PREFIX + 'folder:D:\\work')
eq('no session and no folder has no key', draftKey({}), '')
eq(
  'empty session id falls back to the folder',
  draftKey({ sessionId: '', folderPath: 'D:\\work' }),
  DRAFT_STORAGE_PREFIX + 'folder:D:\\work',
)
eq(
  'windowDraftKey prefers the session',
  windowDraftKey({ path: 'D:\\work', ai: { sessionId: 's1' } }),
  DRAFT_STORAGE_PREFIX + 'session:s1',
)
eq(
  'windowDraftKey falls back to the window path',
  windowDraftKey({ path: 'D:\\work', ai: {} }),
  DRAFT_STORAGE_PREFIX + 'folder:D:\\work',
)
eq('windowDraftKey tolerates a missing window', windowDraftKey(null), '')

const rawReferences = [
  { path: 'D:\\a.txt', name: 'a.txt' },
  { path: 'D:\\A.TXT', name: 'again' },
  { path: 'D:\\b.txt', name: 'b.txt' },
  { path: '', name: 'blank' },
  { path: 'D:\\c.txt' },
]
const normalizedRefs = normalizeReferences(rawReferences)
eq(
  'references are deduped by path (case-insensitive)',
  normalizedRefs.map((item) => item.path),
  ['D:\\a.txt', 'D:\\b.txt', 'D:\\c.txt'],
)
eq('the first duplicate wins', normalizedRefs[0].name, 'a.txt')
eq('a restored reference gets a display name', normalizedRefs[2].name, baseName('D:\\c.txt'))
eq('normalizeReferences tolerates null', normalizeReferences(null), [])

const snapshot = draftSnapshot({
  input: 'typed text',
  ai: { references: rawReferences, sendMode: 'steer' },
})
eq('snapshot keeps the typed text', snapshot.text, 'typed text')
eq('snapshot dedupes references', snapshot.references.length, 3)
eq('snapshot keeps the steer preference', snapshot.sendMode, 'steer')
eq('unknown send modes fall back to queue', draftSnapshot({ ai: { sendMode: 'now' } }).sendMode, 'queue')
eq('snapshot overrides win', draftSnapshot({ input: 'old' }, { text: 'new' }).text, 'new')

eq('normalizeDraft rejects non-objects', normalizeDraft(null), null)
eq('normalizeDraft defaults a partial object', normalizeDraft({ text: ' hi ' }), {
  text: ' hi ',
  references: [],
  sendMode: 'queue',
})
ok('whitespace-only draft is blank', isBlankDraft(normalizeDraft({ text: '   ' })))
ok('a reference-only draft is not blank', !isBlankDraft(normalizeDraft({ text: '', references: [{ path: 'D:\\a' }] })))
ok('sent matching trims text', sameDraft({ text: ' hello ' }, { text: 'hello' }))
ok(
  'sent matching ignores reference order',
  sameDraft(
    { text: 'x', references: [{ path: 'D:\\a' }, { path: 'D:\\b' }] },
    { text: 'x', references: [{ path: 'D:\\b' }, { path: 'D:\\a' }] },
  ),
)
ok('a newer draft does not match the sent one', !sameDraft({ text: 'newer' }, { text: 'sent' }))
ok(
  'a new reference does not match the sent one',
  !sameDraft(
    { text: '', references: [{ path: 'D:\\a' }, { path: 'D:\\b' }] },
    { text: '', references: [{ path: 'D:\\a' }] },
  ),
)

/* --------------------------------------------------------------------- */
/* draft store                                                           */
/* --------------------------------------------------------------------- */

const roundTripStorage = createMemoryStorage()
const roundTrip = createDrafts({ storage: roundTripStorage })
const s1Key = draftKey({ sessionId: 's1' })
ok(
  'save writes a draft',
  roundTrip.save(s1Key, { text: 'hello', references: [{ path: 'D:\\a.txt' }], sendMode: 'steer' }),
)
eq('load restores the text', roundTrip.load(s1Key).text, 'hello')
eq('load restores the reference', roundTrip.load(s1Key).references[0].path, 'D:\\a.txt')
eq('load restores the send mode', roundTrip.load(s1Key).sendMode, 'steer')
eq('stored drafts are versioned JSON', storedDraft(roundTripStorage, s1Key).version, 1)
ok(
  'saving a blank draft removes the entry',
  roundTrip.save(s1Key, { text: '   ', references: [], sendMode: 'queue' }) === true,
)
eq('blank drafts are gone from storage', roundTrip.load(s1Key), null)
roundTripStorage.setItem(s1Key, '{not json')
eq('corrupt JSON loads as no draft', roundTrip.load(s1Key), null)
roundTripStorage.setItem(s1Key, JSON.stringify({ version: 99, text: 'future' }))
eq('a future storage version is ignored', roundTrip.load(s1Key), null)
roundTripStorage.setItem(s1Key, JSON.stringify({ version: 1, text: '   ', references: [] }))
eq('a blank stored entry is ignored', roundTrip.load(s1Key), null)

const noStorage = createDrafts({ storage: null })
ok('a disabled store reports itself', noStorage.enabled === false)
ok('a disabled store does not write', noStorage.save(s1Key, { text: 'x' }) === false)
eq('a disabled store does not load', noStorage.load(s1Key), null)
ok('a disabled store does not throw on clear', noStorage.clear(s1Key) === false)

const brokenStore = createDrafts({ storage: throwingStorage })
ok('throwing storage does not break save', brokenStore.save(s1Key, { text: 'x' }) === false)
eq('throwing storage does not break load', brokenStore.load(s1Key), null)
ok('throwing storage does not break clear', brokenStore.clear(s1Key) === false)

const pruneStorage = createMemoryStorage()
const limited = createDrafts({ storage: pruneStorage, maxEntries: 2 })
limited.save(draftKey({ sessionId: 'a' }), { text: 'a' })
limited.save(draftKey({ sessionId: 'b' }), { text: 'b' })
limited.save(draftKey({ sessionId: 'c' }), { text: 'c' })
eq('prune removes down to the cap', limited.prune(), 1)
eq('prune counts only draft entries', pruneStorage.length, 2)
ok('prune removed the oldest entry', limited.load(draftKey({ sessionId: 'a' })) === null)
ok('prune keeps the newest entries', Boolean(limited.load(draftKey({ sessionId: 'c' }))))

/* --------------------------------------------------------------------- */
/* harness: composer + session actions over a fake store                 */
/* --------------------------------------------------------------------- */

function createWindow(options) {
  const settings = options || {}
  const path = settings.path === undefined ? 'D:\\work' : settings.path
  const sessionId = settings.sessionId === undefined ? 's1' : settings.sessionId
  return {
    id: settings.id || 'w1',
    path,
    input: settings.input === undefined ? '' : settings.input,
    ai: {
      active: Boolean(sessionId),
      sessionId,
      workspaceId: 'ws1',
      following: Boolean(sessionId),
      folderPath: settings.folderPath === undefined ? path : settings.folderPath,
      cursor: 0,
      conv: null,
      busy: false,
      error: null,
      references: settings.references || [],
      sendMode: settings.sendMode || 'queue',
      pending: [],
    },
  }
}

function createHarness(options) {
  const settings = options || {}
  const state = {
    windows: (settings.windows || [createWindow()]).map((win) =>
      Object.assign({}, win, {
        ai: Object.assign({}, win.ai, { references: (win.ai.references || []).slice() }),
      }),
    ),
    sessions: settings.sessions || [],
  }
  const storage = settings.storage === undefined ? createMemoryStorage() : settings.storage
  const drafts = settings.drafts || createDrafts({ storage })
  const rpcCalls = []
  const tips = []
  const handlers = {
    sessionPrompt: async () => ({ accepted: true }),
    sessionCreate: async () => ({ sessionId: 's-new' }),
    sessionFollow: async () => ({ ok: true }),
    sessionState: async () => ({ running: false, queue: [] }),
    sessionStop: async () => ({ ok: true }),
  }
  function onRpc(action, handler) {
    handlers[action] = handler
  }
  async function rpc(action, body) {
    rpcCalls.push({ action, body })
    const handler = handlers[action]
    if (!handler) throw new Error('unexpected rpc ' + action)
    return handler(body)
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
    starts: 0,
    start() {
      this.starts += 1
    },
    startDirect() {},
    stopDirect() {},
    stopIfIdle() {},
    async seed() {},
    async drain() {},
    async refreshQueue() {
      return null
    },
  }
  // Mirrors app.js resetWindowAi: file the session draft, then empty the box.
  function resetWindowAi(id) {
    const win = windowById(id)
    if (!win || !win.ai) return
    const hadSession = Boolean(win.ai.sessionId)
    if (hadSession) {
      const snapshot = draftSnapshot(win)
      if (!isBlankDraft(snapshot)) drafts.save(windowDraftKey(win), snapshot)
    }
    patchWindowAi(id, {
      active: false,
      sessionId: null,
      workspaceId: null,
      following: false,
      cursor: 0,
      conv: null,
      busy: false,
      error: null,
      folderPath: win.path,
    })
    if (hadSession) patchWindow(id, { input: '' })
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
    loadSessions: async () => state.sessions,
    loadWorkspaces: async () => [],
    aiOptions: { applyPendingAiOptions: async () => {} },
    ensureWorkspaceFor: async () => 'ws1',
    setTip: (text) => tips.push(text),
    describeError: (error) => String((error && error.message) || error),
    debugLog: () => {},
    newRequestId: () => 'req-' + (rpcCalls.length + 1),
    drafts,
  })
  const sessionActions = createSessionActions({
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
    applyEvent: () => {},
    convCache: new Map(),
    polling,
    viewState: { focusInput: () => {} },
    sessionMeta: {
      isInsideFolder: () => false,
      folderSessions: (path) => state.sessions.filter((item) => samePath(item.cwd, path)),
    },
    samePath,
    loadSessions: async () => state.sessions,
    loadWorkspaces: async () => [],
    isDeletedWorkspacePath: () => false,
    debugLog: () => {},
    describeError: (error) => String((error && error.message) || error),
    setTip: (text) => tips.push(text),
    resetWindowAi,
    flowNodes: new Map(),
    drafts,
  })
  return {
    state,
    windowById,
    patchWindow,
    patchWindowAi,
    composer,
    sessionActions,
    drafts,
    storage,
    rpcCalls,
    tips,
    onRpc,
  }
}

function inputOf(harness) {
  return harness.windowById('w1').input
}

function refsOf(harness) {
  return harness.windowById('w1').ai.references
}

const S1 = draftKey({ sessionId: 's1' })
const S2 = draftKey({ sessionId: 's2' })

/* --------------------------------------------------------------------- */
/* save on input, restore on switch                                      */
/* --------------------------------------------------------------------- */

const store = createMemoryStorage()
const h = createHarness({ storage: store })

h.composer.setWindowInput('w1', 'half written')
eq('typing saves the draft under the session key', storedDraft(store, S1).text, 'half written')

await h.sessionActions.switchWindowSession('w1', 's2')
eq('switching to a session without a draft empties the composer', inputOf(h), '')
eq('the drafts are kept apart per session', h.drafts.load(S2), null)

h.composer.setWindowInput('w1', 'second session draft')
eq('typing again saves the new session draft', storedDraft(store, S2).text, 'second session draft')

await h.sessionActions.switchWindowSession('w1', 's1')
eq('switching back restores the first session draft', inputOf(h), 'half written')

await h.sessionActions.switchWindowSession('w1', 's2')
eq('switching forward restores the second session draft', inputOf(h), 'second session draft')
eq('the first session draft is still stored', storedDraft(store, S1).text, 'half written')

/* --------------------------------------------------------------------- */
/* window restore (a fresh app load over the same storage)               */
/* --------------------------------------------------------------------- */

const reload = createHarness({
  storage: store,
  windows: [createWindow({ sessionId: null, folderPath: 'D:\\work' })],
  sessions: [{ sessionId: 's1', cwd: 'D:\\work' }],
})
await reload.sessionActions.attachFolderSession('w1')
eq('attaching the folder session restores its draft', reload.windowById('w1').ai.sessionId, 's1')
eq('the restored draft appears in the box', inputOf(reload), 'half written')

const folderStore = createMemoryStorage()
createDrafts({ storage: folderStore }).save(draftKey({ folderPath: 'D:\\work' }), { text: 'saved folder draft' })
const folderReload = createHarness({
  storage: folderStore,
  windows: [createWindow({ sessionId: null, path: 'D:\\work' })],
  sessions: [],
})
await folderReload.sessionActions.attachFolderSession('w1')
eq('reopening a folder-only window restores the folder draft', inputOf(folderReload), 'saved folder draft')
eq(
  'the folder draft stays stored after the restore',
  folderReload.drafts.load(draftKey({ folderPath: 'D:\\work' })).text,
  'saved folder draft',
)

/* --------------------------------------------------------------------- */
/* send lifecycle                                                        */
/* --------------------------------------------------------------------- */

const sendHarness = createHarness({ storage: createMemoryStorage() })
sendHarness.composer.setWindowInput('w1', 'send me')
ok('a draft exists before the send', Boolean(sendHarness.drafts.load(S1)))
await sendHarness.composer.submitWindowInput('w1')
eq('a successful send clears the composer', inputOf(sendHarness), '')
eq('a successful send drops the draft', sendHarness.drafts.load(S1), null)
await sendHarness.sessionActions.switchWindowSession('w1', 's2')
await sendHarness.sessionActions.switchWindowSession('w1', 's1')
eq('a sent message is never restored as a draft', inputOf(sendHarness), '')

const failHarness = createHarness({ storage: createMemoryStorage() })
failHarness.onRpc('sessionPrompt', async () => {
  throw new Error('host down')
})
failHarness.composer.setWindowInput('w1', 'keep me')
await failHarness.composer.submitWindowInput('w1')
eq('a failed send restores the typed text', inputOf(failHarness), 'keep me')
eq('a failed send keeps the draft', failHarness.drafts.load(S1).text, 'keep me')

const switchDuringSend = createHarness({ storage: createMemoryStorage() })
switchDuringSend.onRpc('sessionPrompt', async () => {
  // The user switches tabs while the prompt is still in flight, then it fails.
  await switchDuringSend.sessionActions.switchWindowSession('w1', 's2')
  throw new Error('host down after switch')
})
switchDuringSend.composer.setWindowInput('w1', 'send from s1')
await switchDuringSend.composer.submitWindowInput('w1')
eq('a failed send never leaks into the newly selected session', inputOf(switchDuringSend), '')
eq('the failed send keeps its draft for its own session', switchDuringSend.drafts.load(S1).text, 'send from s1')
await switchDuringSend.sessionActions.switchWindowSession('w1', 's1')
eq('returning to the session restores the unsent text', inputOf(switchDuringSend), 'send from s1')

const inflightHarness = createHarness({ storage: createMemoryStorage() })
inflightHarness.onRpc('sessionPrompt', async () => {
  // The user keeps typing while the prompt is in flight.
  inflightHarness.composer.setWindowInput('w1', 'newer text')
  return { accepted: true }
})
inflightHarness.composer.setWindowInput('w1', 'send me')
await inflightHarness.composer.submitWindowInput('w1')
eq('a newer draft typed while sending is not overwritten', inflightHarness.drafts.load(S1).text, 'newer text')
eq('the newer draft stays in the composer', inputOf(inflightHarness), 'newer text')

const newSessionHarness = createHarness({
  storage: createMemoryStorage(),
  windows: [createWindow({ sessionId: null })],
})
newSessionHarness.composer.setWindowInput('w1', 'first message')
eq(
  'a session-less window files the draft under the folder',
  newSessionHarness.drafts.load(draftKey({ folderPath: 'D:\\work' })).text,
  'first message',
)
await newSessionHarness.composer.submitWindowInput('w1')
eq('the send created a session', newSessionHarness.windowById('w1').ai.sessionId, 's-new')
eq(
  'the folder draft is cleared after the send',
  newSessionHarness.drafts.load(draftKey({ folderPath: 'D:\\work' })),
  null,
)
eq(
  'the sent message is not refiled under the new session',
  newSessionHarness.drafts.load(draftKey({ sessionId: 's-new' })),
  null,
)

const newSessionInflight = createHarness({
  storage: createMemoryStorage(),
  windows: [createWindow({ sessionId: null })],
})
newSessionInflight.onRpc('sessionPrompt', async () => {
  newSessionInflight.composer.setWindowInput('w1', 'typed during creation')
  return { accepted: true }
})
newSessionInflight.composer.setWindowInput('w1', 'first message')
await newSessionInflight.composer.submitWindowInput('w1')
eq(
  'a draft typed during session creation follows the session',
  newSessionInflight.drafts.load(draftKey({ sessionId: 's-new' })).text,
  'typed during creation',
)
eq('the sent folder draft is gone', newSessionInflight.drafts.load(draftKey({ folderPath: 'D:\\work' })), null)

const refsHarness = createHarness({ storage: createMemoryStorage() })
refsHarness.patchWindowAi('w1', { references: rawReferences.map((item) => Object.assign({}, item)) })
refsHarness.composer.setWindowInput('w1', 'with refs')
eq('the draft stores deduped references', storedDraft(refsHarness.storage, S1).references.length, 3)
await refsHarness.sessionActions.switchWindowSession('w1', 's2')
await refsHarness.sessionActions.switchWindowSession('w1', 's1')
eq(
  'restoring a draft restores its references',
  refsOf(refsHarness).map((item) => item.path),
  ['D:\\a.txt', 'D:\\b.txt', 'D:\\c.txt'],
)
eq('restored references keep a display name', refsOf(refsHarness)[2].name, 'c.txt')

const modeHarness = createHarness({ storage: createMemoryStorage() })
modeHarness.composer.setWindowInput('w1', 'steer this')
modeHarness.composer.setSendMode('w1', 'steer')
eq('the draft stores the send mode', storedDraft(modeHarness.storage, S1).sendMode, 'steer')
await modeHarness.sessionActions.switchWindowSession('w1', 's2')
modeHarness.composer.setWindowInput('w1', 'other')
modeHarness.composer.setSendMode('w1', 'queue')
await modeHarness.sessionActions.switchWindowSession('w1', 's1')
eq('restoring a draft restores its send mode', modeHarness.windowById('w1').ai.sendMode, 'steer')
eq('switching sessions does not leak the send mode', modeHarness.drafts.load(S2).sendMode, 'queue')

/* --------------------------------------------------------------------- */
/* new-session state, reset and no cross-session leak                    */
/* --------------------------------------------------------------------- */

const resetHarness = createHarness({ storage: createMemoryStorage() })
resetHarness.composer.setWindowInput('w1', 'secret draft')
// Emulate archiving/dropping the current session (session-menu calls reset).
await resetHarness.sessionActions.switchWindowSession('w1', '')
eq('dropping the session clears the composer', inputOf(resetHarness), '')
eq('dropping the session keeps its draft', resetHarness.drafts.load(S1).text, 'secret draft')
eq(
  'dropping the session does not file text under the folder key',
  resetHarness.drafts.load(draftKey({ folderPath: 'D:\\work' })),
  null,
)
await resetHarness.sessionActions.switchWindowSession('w1', 's2')
eq('the next session never inherits the old text', inputOf(resetHarness), '')
await resetHarness.sessionActions.switchWindowSession('w1', 's1')
eq('picking the session again restores its draft', inputOf(resetHarness), 'secret draft')

const folderHarness = createHarness({
  storage: createMemoryStorage(),
  windows: [createWindow({ sessionId: null })],
})
folderHarness.composer.setWindowInput('w1', 'folder draft')
const folderKey = draftKey({ folderPath: 'D:\\work' })
eq('a session-less window uses the folder key', storedDraft(folderHarness.storage, folderKey).text, 'folder draft')
await folderHarness.sessionActions.switchWindowSession('w1', 's1')
eq('a folder draft follows the first session it binds', inputOf(folderHarness), 'folder draft')
eq('the adopted folder draft is removed', folderHarness.drafts.load(folderKey), null)
eq('the adopted draft is stored under the session', folderHarness.drafts.load(S1).text, 'folder draft')

/* --------------------------------------------------------------------- */
/* navigation: the draft key follows the folder                          */
/* --------------------------------------------------------------------- */

const navHarness = createHarness({
  storage: createMemoryStorage(),
  windows: [createWindow({ sessionId: null, path: 'D:\\work' })],
  sessions: [],
})
navHarness.composer.setWindowInput('w1', 'work draft')
navHarness.patchWindow('w1', { path: 'D:\\other' })
await navHarness.sessionActions.attachFolderSession('w1')
eq('navigating to a folder without a draft does not carry the text', inputOf(navHarness), '')
eq('the old folder draft is kept', navHarness.drafts.load(draftKey({ folderPath: 'D:\\work' })).text, 'work draft')
navHarness.patchWindow('w1', { path: 'D:\\work' })
await navHarness.sessionActions.attachFolderSession('w1')
eq('navigating back restores the folder draft', inputOf(navHarness), 'work draft')

const sessionNav = createHarness({
  storage: createMemoryStorage(),
  windows: [createWindow({ sessionId: 's1', path: 'D:\\work' })],
  sessions: [
    { sessionId: 's1', cwd: 'D:\\work' },
    { sessionId: 's2', cwd: 'D:\\other' },
  ],
})
sessionNav.composer.setWindowInput('w1', 's1 draft')
sessionNav.patchWindow('w1', { path: 'D:\\other' })
await sessionNav.sessionActions.attachFolderSession('w1')
eq('navigating away switches to the other folder session', sessionNav.windowById('w1').ai.sessionId, 's2')
eq('the old session text never leaks into the new session', inputOf(sessionNav), '')
eq('the old session draft is still stored', sessionNav.drafts.load(S1).text, 's1 draft')
await sessionNav.sessionActions.switchWindowSession('w1', 's1')
eq('switching back to the tab restores its draft', inputOf(sessionNav), 's1 draft')

/* --------------------------------------------------------------------- */
/* storage failures stay silent                                          */
/* --------------------------------------------------------------------- */

const brokenHarness = createHarness({ drafts: createDrafts({ storage: throwingStorage }) })
brokenHarness.composer.setWindowInput('w1', 'still types')
eq('typing works when storage throws', inputOf(brokenHarness), 'still types')
await brokenHarness.composer.submitWindowInput('w1')
eq('sending works when storage throws', inputOf(brokenHarness), '')
await brokenHarness.sessionActions.switchWindowSession('w1', 's2')
eq('switching works when storage throws', inputOf(brokenHarness), '')
brokenHarness.composer.setWindowInput('w1', 'second')
eq('typing in the second session also works', inputOf(brokenHarness), 'second')

const absentStorage = createDrafts()
ok('a node/default store has no storage', absentStorage.enabled === false)
ok('the default store silently refuses writes', absentStorage.save(S1, { text: 'x' }) === false)
eq('the default store silently returns no draft', absentStorage.load(S1), null)

const brokenAttach = createHarness({
  drafts: createDrafts({ storage: throwingStorage }),
  windows: [createWindow({ sessionId: null })],
  sessions: [],
})
brokenAttach.composer.setWindowInput('w1', 'typed without storage')
await brokenAttach.sessionActions.attachFolderSession('w1')
eq('attaching with broken storage keeps live typing', inputOf(brokenAttach), 'typed without storage')

console.log('\ncomposer drafts smoke: ' + checks + ' checks passed')
