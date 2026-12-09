/**
 * Per-session & workspace `+` composer draft + file reference chip smoke test —
 * run with `node test/drafts.smoke.mjs`.
 *
 * Covers, without a browser, Playwright or a Host:
 * - pure draft helpers (session / new-session / cold-start key rules, reference
 *   dedupe & merge, legacy `folder:*` cleanup);
 * - save on input & reference chip edits, restore on session switch and attach;
 * - cold-start / session-less plain folders never persisting to localStorage,
 *   carrying cross-folder text/manual chips/attachments until send or close,
 *   and merging manual chips when auto-attaching an existing session;
 * - workspace `+` (`newSessionMode`) persisting under `new-session:<workspacePath>`,
 *   only restoring when `+` is explicitly clicked, clearing on first send;
 * - immediate clearing of manual reference chips & persisted drafts on send
 *   (preventing mid-flight `attachFolderSession` resurrection), keeping subfolder
 *   `autoFolderRef`, and rolling back text + manual chips onto `win.composer`
 *   (not `unit.ai`) on failure;
 * - silent degradation when localStorage fails or is absent.
 */
import { strict as assert } from 'node:assert'
import { baseName, isPathUnder, samePath } from '../src/core/paths.js'
import {
  DRAFT_STORAGE_PREFIX,
  LEGACY_FOLDER_DRAFT_PREFIX,
  NEW_SESSION_DRAFT_PREFIX,
  createDrafts,
  draftKey,
  draftSnapshot,
  isBlankDraft,
  mergeDraftReferences,
  normalizeDraft,
  normalizeReferences,
  sameDraft,
  windowDraftKey,
} from '../src/ai/drafts.js'
import { createComposer } from '../src/ai/composer.js'
import { createReferences } from '../src/ai/references.js'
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
  'session id wins over workspace path',
  draftKey({ sessionId: 's1', folderPath: 'D:\\work', newSession: true }),
  DRAFT_STORAGE_PREFIX + 'session:s1',
)
eq('plain folder without newSession has no persistent key', draftKey({ folderPath: 'D:\\work' }), '')
eq('no session and no folder has no key', draftKey({}), '')
eq('empty session id without newSession has no key', draftKey({ sessionId: '', folderPath: 'D:\\work' }), '')
eq(
  'newSession mode uses normalized new-session workspace key',
  draftKey({ sessionId: '', workspacePath: 'D:\\Work\\', newSession: true }),
  NEW_SESSION_DRAFT_PREFIX + 'd:\\work',
)
eq(
  'windowDraftKey prefers the session',
  windowDraftKey({ path: 'D:\\work', ai: { sessionId: 's1' } }),
  DRAFT_STORAGE_PREFIX + 'session:s1',
)
eq('windowDraftKey returns empty for cold-start plain folder', windowDraftKey({ path: 'D:\\work', ai: {} }), '')
eq(
  'windowDraftKey uses workspacePath in newSessionMode',
  windowDraftKey({ path: 'D:\\Work\\src', workspacePath: 'D:\\Work', newSessionMode: true, ai: {} }),
  NEW_SESSION_DRAFT_PREFIX + 'd:\\work',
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
eq(
  'mergeDraftReferences preserves base order and dedupes incoming chips',
  mergeDraftReferences(
    [{ path: 'D:\\work\\spec.md', name: 'spec.md' }],
    [{ path: 'd:\\work\\SPEC.md' }, { path: 'D:\\novels\\大明王朝 1566[lunarora.com].txt' }],
  ),
  [
    { path: 'D:\\work\\spec.md', name: 'spec.md' },
    { path: 'D:\\novels\\大明王朝 1566[lunarora.com].txt', name: '大明王朝 1566[lunarora.com].txt' },
  ],
)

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

const legacyStore = createMemoryStorage()
legacyStore.setItem(LEGACY_FOLDER_DRAFT_PREFIX + 'D:\\stale', JSON.stringify({ version: 1, text: 'stale' }))
legacyStore.setItem(s1Key, JSON.stringify({ version: 1, text: 'keep-session' }))
legacyStore.setItem(NEW_SESSION_DRAFT_PREFIX + 'd:\\work', JSON.stringify({ version: 1, text: 'keep-plus' }))
const legacyDrafts = createDrafts({ storage: legacyStore })
eq('clearLegacyFolderDrafts removes stale folder keys', legacyDrafts.clearLegacyFolderDrafts(), 1)
eq('legacy folder key is gone', legacyStore.getItem(LEGACY_FOLDER_DRAFT_PREFIX + 'D:\\stale'), null)
eq('session draft is untouched by legacy cleanup', legacyDrafts.load(s1Key).text, 'keep-session')
eq(
  'new-session draft is untouched by legacy cleanup',
  legacyDrafts.load(NEW_SESSION_DRAFT_PREFIX + 'd:\\work').text,
  'keep-plus',
)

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
/* harness: composer + references + session actions over a fake store    */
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
      autoFolderRef: settings.autoFolderRef || '',
      dismissedAutoFolderRef: '',
      attachments: settings.attachments || [],
      sendMode: settings.sendMode || 'queue',
      pending: [],
    },
  }
}

function createHarness(options) {
  const settings = options || {}
  const registeredWorkspaces = Array.isArray(settings.workspaces) ? settings.workspaces.slice() : ['D:\\work']
  const state = {
    windows: (settings.windows || [createWindow()]).map((win) =>
      Object.assign({}, win, {
        ai: Object.assign({}, win.ai, {
          references: (win.ai.references || []).slice(),
          attachments: (win.ai.attachments || []).slice(),
        }),
      }),
    ),
    sessions: settings.sessions || [],
  }
  const newSessionFlags = new Map()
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
  function resolveMountedWs(targetPath) {
    let best = ''
    for (const ws of registeredWorkspaces) {
      if (samePath(ws, targetPath) || isPathUnder(ws, targetPath)) {
        if (!best || ws.length > best.length) best = ws
      }
    }
    return best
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
  function draftKeyForWindow(id, winOverride) {
    const win = winOverride || windowById(id)
    if (!win || !win.ai) return ''
    const isNew = newSessionFlags.get(id) === true
    const sid = isNew ? '' : String(win.ai.sessionId || '')
    if (sid) return draftKey({ sessionId: sid })
    if (isNew) {
      const ws = resolveMountedWs(win.path)
      return ws ? draftKey({ newSession: true, workspacePath: ws }) : ''
    }
    return ''
  }
  const runtime = {
    unitsOfWindow: (winId) => {
      const win = windowById(winId)
      return win && win.ai
        ? [{ id: win.id, sessionId: String(win.ai.sessionId || ''), ai: win.ai, path: win.path, folderPath: win.path }]
        : []
    },
    unitForSession: (winId, sessionId) => {
      const win = windowById(winId)
      if (!win || !win.ai || !sessionId) return null
      return win.ai.sessionId === sessionId
        ? { id: win.id, sessionId, ai: win.ai, path: win.path, folderPath: win.path }
        : null
    },
    activeUnitOf: (winId) => {
      const win = windowById(winId)
      return win && win.ai
        ? { id: win.id, sessionId: String(win.ai.sessionId || ''), ai: win.ai, path: win.path, folderPath: win.path }
        : null
    },
    activeSessionOf: (winId) => {
      if (newSessionFlags.get(winId) === true) return ''
      const win = windowById(winId)
      return win && win.ai && win.ai.sessionId ? String(win.ai.sessionId) : ''
    },
    setActiveSession: () => false,
    setWindowActiveSession: (winId, sessionId) => {
      if (sessionId) newSessionFlags.set(winId, false)
      return true
    },
    isNewSessionMode: (winId) => newSessionFlags.get(winId) === true,
    setNewSessionMode: (winId, value) => {
      newSessionFlags.set(winId, Boolean(value))
      return true
    },
    ensureUnitForSession: (winId, sessionId, opts) => {
      const win = windowById(winId)
      if (!win) return null
      patchWindowAi(winId, Object.assign({}, (opts && opts.ai) || {}, { sessionId: sessionId || null }))
      const latest = windowById(winId)
      return {
        unit: { id: latest.id, sessionId: String(latest.ai.sessionId || ''), ai: latest.ai, path: latest.path },
        created: false,
        rebound: false,
      }
    },
    setUnitSessionView: (unitId, sessionId, ai) => {
      patchWindowAi(unitId, Object.assign({}, ai || {}, { sessionId: sessionId || null }))
    },
    patchAiUnit: (unitId, patchAi) => patchWindowAi(unitId, patchAi),
    stateWindow: (winId) => {
      const win = windowById(winId)
      if (!win) return null
      const ws = resolveMountedWs(win.path) || win.path
      return {
        workspaceKey: ws.toLowerCase(),
        workspacePath: ws,
        newSessionMode: newSessionFlags.get(winId) === true,
      }
    },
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
  function resetWindowAi(id) {
    const win = windowById(id)
    if (!win || !win.ai) return
    const wasNew = runtime.isNewSessionMode(id)
    const hadSession = Boolean(!wasNew && win.ai.sessionId)
    if (hadSession || wasNew) {
      const key = draftKeyForWindow(id, win)
      const snapshot = draftSnapshot(win)
      if (key && !isBlankDraft(snapshot)) drafts.save(key, snapshot)
    }
    runtime.setNewSessionMode(id, false)
    patchWindowAi(
      id,
      Object.assign(
        {
          active: false,
          sessionId: null,
          workspaceId: null,
          following: false,
          cursor: 0,
          conv: null,
          busy: false,
          error: null,
          folderPath: win.path,
        },
        hadSession || wasNew ? { references: [], autoFolderRef: '', dismissedAutoFolderRef: '' } : {},
      ),
    )
    if (hadSession || wasNew) patchWindow(id, { input: '' })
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
    draftKeyForWindow,
    runtime,
    targetSession: (winId) => (runtime.isNewSessionMode(winId) ? '' : runtime.activeSessionOf(winId)),
  })
  const references = createReferences({
    windowById,
    patchWindowAi,
    resetWindowAi,
    baseName,
    samePath,
    isAiPanelVisible: () => true,
    isNewSessionMode: (id) => runtime.isNewSessionMode(id),
    onReferencesChanged: (id) => composer.syncDraft(id),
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
      isInsideFolder: (child, parent) => isPathUnder(parent, child),
      folderSessions: (path) => state.sessions.filter((item) => samePath(item.cwd, path)),
    },
    samePath,
    loadSessions: async () => state.sessions,
    loadWorkspaces: async () => [],
    isDeletedWorkspacePath: () => false,
    isRegisteredWorkspace: (path) => Boolean(resolveMountedWs(path)),
    debugLog: () => {},
    describeError: (error) => String((error && error.message) || error),
    setTip: (text) => tips.push(text),
    resetWindowAi,
    flowNodes: new Map(),
    drafts,
    runtime,
  })
  return {
    state,
    windowById,
    patchWindow,
    patchWindowAi,
    composer,
    references,
    sessionActions,
    drafts,
    runtime,
    storage,
    rpcCalls,
    tips,
    onRpc,
  }
}

function inputOf(harness, id = 'w1') {
  return harness.windowById(id).input
}

function refsOf(harness, id = 'w1') {
  return harness.windowById(id).ai.references
}

const S1 = draftKey({ sessionId: 's1' })
const S2 = draftKey({ sessionId: 's2' })
const WORK_PLUS = draftKey({ workspacePath: 'D:\\work', newSession: true })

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
/* window restore & cold-start plain folders                             */
/* --------------------------------------------------------------------- */

const reload = createHarness({
  storage: store,
  windows: [createWindow({ sessionId: null, folderPath: 'D:\\work' })],
  sessions: [{ sessionId: 's1', cwd: 'D:\\work' }],
})
await reload.sessionActions.attachFolderSession('w1')
eq('attaching the folder session restores its draft', reload.windowById('w1').ai.sessionId, 's1')
eq('the restored draft appears in the box', inputOf(reload), 'half written')

const coldStore = createMemoryStorage()
coldStore.setItem(LEGACY_FOLDER_DRAFT_PREFIX + 'D:\\novels', JSON.stringify({ version: 1, text: 'stale legacy' }))
const coldHarness = createHarness({
  storage: coldStore,
  workspaces: ['D:\\work'],
  windows: [createWindow({ sessionId: null, path: 'D:\\novels' })],
  sessions: [],
})
await coldHarness.sessionActions.attachFolderSession('w1')
eq('cold-starting a plain folder does not restore legacy folder drafts', inputOf(coldHarness), '')
coldHarness.references.add('w1', ['D:\\novels\\大明王朝 1566[lunarora.com].txt'])
coldHarness.composer.setWindowInput('w1', '请总结')
eq('cold-start plain folder typing and chips do not persist to storage', coldStore.length, 1) // only the untouched legacy key
coldHarness.patchWindow('w1', { path: 'D:\\notes' })
await coldHarness.sessionActions.attachFolderSession('w1')
eq('cold-start plain folder keeps draft text across directory switches', inputOf(coldHarness), '请总结')
eq(
  'cold-start plain folder keeps manual file chips across directory switches',
  refsOf(coldHarness).map((r) => r.path),
  ['D:\\novels\\大明王朝 1566[lunarora.com].txt'],
)
coldHarness.references.add('w1', ['D:\\notes\\纲要.txt'])
eq(
  'cold-start plain folder can gather chips from multiple folders',
  refsOf(coldHarness).map((r) => r.path),
  ['D:\\novels\\大明王朝 1566[lunarora.com].txt', 'D:\\notes\\纲要.txt'],
)

/* --------------------------------------------------------------------- */
/* cold-start plain folder entering a folder with an existing session    */
/* --------------------------------------------------------------------- */

const coldIntoEmptySessStore = createMemoryStorage()
const coldIntoEmptySess = createHarness({
  storage: coldIntoEmptySessStore,
  workspaces: ['D:\\work'],
  windows: [createWindow({ sessionId: null, path: 'D:\\novels' })],
  sessions: [{ sessionId: 's2', cwd: 'D:\\work' }],
})
coldIntoEmptySess.references.add('w1', ['D:\\novels\\大明王朝 1566[lunarora.com].txt'])
coldIntoEmptySess.composer.setWindowInput('w1', '请分析')
coldIntoEmptySess.patchWindow('w1', { path: 'D:\\work' })
await coldIntoEmptySess.sessionActions.attachFolderSession('w1')
eq('entering workspace auto-attaches its session', coldIntoEmptySess.windowById('w1').ai.sessionId, 's2')
eq('when target session has no draft, carried-over text is kept', inputOf(coldIntoEmptySess), '请分析')
eq(
  'when target session has no draft, carried-over file chip is kept',
  refsOf(coldIntoEmptySess).map((r) => r.path),
  ['D:\\novels\\大明王朝 1566[lunarora.com].txt'],
)
eq('adopted content is saved under target session', coldIntoEmptySess.drafts.load(S2).text, '请分析')

const coldIntoDraftSessStore = createMemoryStorage()
createDrafts({ storage: coldIntoDraftSessStore }).save(S2, {
  text: 's2 existing draft',
  references: [{ path: 'D:\\work\\existing.txt', name: 'existing.txt' }],
  sendMode: 'steer',
})
const coldIntoDraftSess = createHarness({
  storage: coldIntoDraftSessStore,
  workspaces: ['D:\\work'],
  windows: [createWindow({ sessionId: null, path: 'D:\\novels' })],
  sessions: [{ sessionId: 's2', cwd: 'D:\\work' }],
})
coldIntoDraftSess.references.add('w1', ['D:\\novels\\大明王朝 1566[lunarora.com].txt', 'D:\\work\\EXISTING.txt'])
coldIntoDraftSess.composer.setWindowInput('w1', 'temp text')
coldIntoDraftSess.patchWindow('w1', { path: 'D:\\work' })
await coldIntoDraftSess.sessionActions.attachFolderSession('w1')
eq(
  'when target session already has a draft, target session text is preserved',
  inputOf(coldIntoDraftSess),
  's2 existing draft',
)
eq(
  'when target session already has a draft, carried-over manual chips are merged & deduped',
  refsOf(coldIntoDraftSess).map((r) => r.path),
  ['D:\\work\\existing.txt', 'D:\\novels\\大明王朝 1566[lunarora.com].txt'],
)
eq(
  'merged chips are persisted under target session draft',
  coldIntoDraftSess.drafts.load(S2).references.map((r) => r.path),
  ['D:\\work\\existing.txt', 'D:\\novels\\大明王朝 1566[lunarora.com].txt'],
)

/* --------------------------------------------------------------------- */
/* send lifecycle & file reference chip clearing                         */
/* --------------------------------------------------------------------- */

const sendHarness = createHarness({ storage: createMemoryStorage() })
sendHarness.references.add('w1', ['D:\\work\\大明王朝 1566[lunarora.com].txt'])
sendHarness.composer.setWindowInput('w1', 'send me')
ok('a draft with reference exists before the send', sendHarness.drafts.load(S1).references.length === 1)
let draftDuringPrompt = 'unset'
sendHarness.onRpc('sessionPrompt', async () => {
  draftDuringPrompt = sendHarness.drafts.load(S1)
  return { accepted: true }
})
await sendHarness.composer.submitWindowInput('w1')
eq('persisted draft is cleared immediately before RPC so async attach cannot resurrect chips', draftDuringPrompt, null)
eq('a successful send clears the composer text', inputOf(sendHarness), '')
eq('a successful send clears manual file reference chips', refsOf(sendHarness), [])
eq('a successful send leaves no draft in storage', sendHarness.drafts.load(S1), null)
await sendHarness.sessionActions.switchWindowSession('w1', 's2')
await sendHarness.sessionActions.switchWindowSession('w1', 's1')
eq('a sent message is never restored as a draft', inputOf(sendHarness), '')
eq('a sent file chip is never restored as a draft', refsOf(sendHarness), [])

// Regression: cold-start first send + concurrent attachFolderSession during sessionCreate must NEVER resurrect chip!
const firstSendRace = createHarness({
  storage: createMemoryStorage(),
  workspaces: [],
  windows: [createWindow({ sessionId: null, path: 'D:\\novels' })],
  sessions: [],
})
firstSendRace.references.add('w1', ['D:\\novels\\大明王朝 1566[lunarora.com].txt'])
firstSendRace.composer.setWindowInput('w1', '分析第一集')
firstSendRace.onRpc('sessionCreate', async () => {
  // Simulate dirWatchPoll / openWindow firing attachFolderSession mid-flight.
  await firstSendRace.sessionActions.attachFolderSession('w1')
  return { sessionId: 's-new' }
})
await firstSendRace.composer.submitWindowInput('w1')
eq('first send creates session', firstSendRace.windowById('w1').ai.sessionId, 's-new')
eq('mid-flight attachFolderSession never resurrects sent text', inputOf(firstSendRace), '')
eq('mid-flight attachFolderSession never resurrects sent file chip', refsOf(firstSendRace), [])
eq('sent message is not filed under new session', firstSendRace.drafts.load(draftKey({ sessionId: 's-new' })), null)

// Subfolder autoFolderRef stays after send while manual file chip is cleared; failure restores manual chip too.
const subAutoHarness = createHarness({
  storage: createMemoryStorage(),
  windows: [
    createWindow({
      path: 'D:\\work\\sub',
      sessionId: 's1',
      autoFolderRef: 'D:\\work\\sub',
      references: [
        { path: 'D:\\work\\sub', name: 'sub' },
        { path: 'D:\\work\\sub\\a.txt', name: 'a.txt' },
      ],
    }),
  ],
})
subAutoHarness.composer.setWindowInput('w1', 'check this')
await subAutoHarness.composer.submitWindowInput('w1')
eq(
  'send clears manual file chip while keeping subfolder autoFolderRef',
  refsOf(subAutoHarness).map((r) => r.path),
  ['D:\\work\\sub'],
)

// Send failure restores BOTH text and manual file chip onto win.composer (even with distinct unitId != winId!)
const splitUnitState = {
  win: {
    id: 'w1',
    path: 'D:\\work\\sub',
    input: '',
    composer: {
      references: [
        { path: 'D:\\work\\sub', name: 'sub' },
        { path: 'D:\\work\\sub\\fail.txt', name: 'fail.txt' },
      ],
      autoFolderRef: 'D:\\work\\sub',
      dismissedAutoFolderRef: '',
      attachments: [],
      mentions: null,
      slash: null,
      slashCaret: -1,
    },
    activeUnit: {
      id: 'u1',
      sessionId: 's1',
      ai: { sessionId: 's1', following: true, busy: false, pending: [], sendMode: 'queue' },
    },
  },
}
const splitStorage = createMemoryStorage()
const splitDrafts = createDrafts({ storage: splitStorage })
const splitComposer = createComposer({
  getState: () => ({ windows: [splitUnitState.win], sessions: [] }),
  rpc: async (action) => {
    if (action === 'sessionPrompt') throw new Error('host down')
    return { ok: true }
  },
  windowById: (id) => (id === 'u1' ? splitUnitState.win.activeUnit : id === 'w1' ? splitUnitState.win : null),
  patchWindow: (id, next) => {
    if (id === 'w1') Object.assign(splitUnitState.win, next)
  },
  patchWindowAi: (id, patchAi) => {
    if (id === 'u1') {
      Object.assign(splitUnitState.win.activeUnit.ai, patchAi)
      return
    }
    const composerKeys = new Set([
      'references',
      'autoFolderRef',
      'dismissedAutoFolderRef',
      'attachments',
      'mentions',
      'slash',
      'slashCaret',
    ])
    for (const [k, v] of Object.entries(patchAi)) {
      if (composerKeys.has(k)) splitUnitState.win.composer[k] = v
      else splitUnitState.win.activeUnit.ai[k] = v
    }
  },
  createConversation: (sid) => ({ sessionId: sid, rows: [], tools: {}, live: null, cursor: 0, seq: 0, hasMore: false }),
  polling: {
    start() {},
    startDirect() {},
    async drain() {},
    async refreshQueue() {
      return null
    },
  },
  loadSessions: async () => [],
  loadWorkspaces: async () => [],
  aiOptions: { applyPendingAiOptions: async () => {} },
  ensureWorkspaceFor: async () => 'ws1',
  setTip: () => {},
  describeError: (e) => String((e && e.message) || e),
  debugLog: () => {},
  newRequestId: () => 'req-split-1',
  drafts: splitDrafts,
  runtime: {
    unitForSession: () => splitUnitState.win.activeUnit,
    ensureUnitForSession: () => ({ unit: splitUnitState.win.activeUnit, created: false, rebound: false }),
    activeUnitOf: () => splitUnitState.win.activeUnit,
    activeSessionOf: () => 's1',
    setWindowActiveSession: () => true,
    setUnitSessionView: () => {},
    patchAiUnit: () => {},
    unitsOfWindow: () => [splitUnitState.win.activeUnit],
    stateWindow: () => ({ workspacePath: 'D:\\work', workspaceKey: 'd:\\work' }),
  },
})
splitComposer.setWindowInput('w1', 'retry me')
await splitComposer.submitWindowInput('w1')
eq('failed send restores typed text on split win/unit harness', splitUnitState.win.input, 'retry me')
eq(
  'failed send restores manual file chip onto win.composer (not unit.ai) alongside autoFolderRef',
  splitUnitState.win.composer.references.map((r) => r.path),
  ['D:\\work\\sub', 'D:\\work\\sub\\fail.txt'],
)
ok('failed send does not pollute unit.ai with references', !splitUnitState.win.activeUnit.ai.references)
eq(
  'failed send re-saves manual chip and text to session draft',
  splitDrafts.load(S1).references.map((r) => r.path),
  ['D:\\work\\sub\\fail.txt'],
)

const switchDuringSend = createHarness({ storage: createMemoryStorage() })
switchDuringSend.references.add('w1', ['D:\\work\\keep.txt'])
switchDuringSend.onRpc('sessionPrompt', async () => {
  await switchDuringSend.sessionActions.switchWindowSession('w1', 's2')
  throw new Error('host down after switch')
})
switchDuringSend.composer.setWindowInput('w1', 'send from s1')
await switchDuringSend.composer.submitWindowInput('w1')
eq('a failed send never leaks text into the newly selected session', inputOf(switchDuringSend), '')
eq('a failed send never leaks chips into the newly selected session', refsOf(switchDuringSend), [])
eq('the failed send restores its draft for its own session', switchDuringSend.drafts.load(S1).text, 'send from s1')
eq(
  'the failed send restores its chip for its own session',
  switchDuringSend.drafts.load(S1).references.map((r) => r.path),
  ['D:\\work\\keep.txt'],
)
await switchDuringSend.sessionActions.switchWindowSession('w1', 's1')
eq('returning to the session restores the unsent text', inputOf(switchDuringSend), 'send from s1')
eq(
  'returning to the session restores the unsent chip',
  refsOf(switchDuringSend).map((r) => r.path),
  ['D:\\work\\keep.txt'],
)

const inflightHarness = createHarness({ storage: createMemoryStorage() })
inflightHarness.onRpc('sessionPrompt', async () => {
  inflightHarness.composer.setWindowInput('w1', 'newer text')
  return { accepted: true }
})
inflightHarness.composer.setWindowInput('w1', 'send me')
await inflightHarness.composer.submitWindowInput('w1')
eq('a newer draft typed while sending is not overwritten', inflightHarness.drafts.load(S1).text, 'newer text')
eq('the newer draft stays in the composer', inputOf(inflightHarness), 'newer text')

const newSessionInflight = createHarness({
  storage: createMemoryStorage(),
  workspaces: [],
  windows: [createWindow({ sessionId: null, path: 'D:\\novels' })],
})
newSessionInflight.onRpc('sessionPrompt', async () => {
  newSessionInflight.composer.setWindowInput('w1', 'typed during creation')
  return { accepted: true }
})
newSessionInflight.composer.setWindowInput('w1', 'first message')
await newSessionInflight.composer.submitWindowInput('w1')
eq(
  'a draft typed during cold-start session creation follows the new session',
  newSessionInflight.drafts.load(draftKey({ sessionId: 's-new' })).text,
  'typed during creation',
)

/* --------------------------------------------------------------------- */
/* reference add/remove/clear sync with persisted drafts                 */
/* --------------------------------------------------------------------- */

const refsHarness = createHarness({ storage: createMemoryStorage() })
refsHarness.references.add('w1', ['D:\\a.txt', 'D:\\A.TXT', 'D:\\b.txt', 'D:\\c.txt'])
eq(
  'references.add syncs deduped chips to session draft even without typing',
  storedDraft(refsHarness.storage, S1).references.map((item) => item.path),
  ['D:\\a.txt', 'D:\\b.txt', 'D:\\c.txt'],
)
refsHarness.references.remove('w1', 'D:\\b.txt')
eq(
  'references.remove updates session draft immediately',
  storedDraft(refsHarness.storage, S1).references.map((item) => item.path),
  ['D:\\a.txt', 'D:\\c.txt'],
)
refsHarness.references.clear('w1')
eq('references.clear removes blank session draft so deleted chips never resurrect', refsHarness.drafts.load(S1), null)
await refsHarness.sessionActions.switchWindowSession('w1', 's2')
await refsHarness.sessionActions.switchWindowSession('w1', 's1')
eq('cleared chips stay gone after switching sessions', refsOf(refsHarness), [])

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
/* workspace "+" newSessionMode persistence & isolation                  */
/* --------------------------------------------------------------------- */

const plusStore = createMemoryStorage()
const plusHarness = createHarness({
  storage: plusStore,
  workspaces: ['D:\\work'],
  windows: [createWindow({ sessionId: 's1', path: 'D:\\work' })],
  sessions: [{ sessionId: 's1', cwd: 'D:\\work' }],
})
plusHarness.composer.setWindowInput('w1', 'secret s1 draft')
await plusHarness.sessionActions.startNewSession('w1')
eq('clicking + clears the composer when no + draft exists', inputOf(plusHarness), '')
eq('clicking + preserves s1 draft', plusHarness.drafts.load(S1).text, 'secret s1 draft')
plusHarness.composer.setWindowInput('w1', 'plus draft from root')
plusHarness.references.add('w1', ['D:\\work\\plan.md'])
eq(
  'workspace + draft persists under new-session:<workspacePath>',
  plusHarness.drafts.load(WORK_PLUS).text,
  'plus draft from root',
)
// Moving to a subfolder inside the same workspace keeps the same + key and draft.
plusHarness.patchWindow('w1', { path: 'D:\\work\\sub' })
await plusHarness.sessionActions.attachFolderSession('w1')
eq('navigating into subfolder in + mode preserves text', inputOf(plusHarness), 'plus draft from root')
plusHarness.composer.setWindowInput('w1', 'plus draft updated in sub')
eq(
  'subfolder edit in + mode updates workspace-root new-session key',
  plusHarness.drafts.load(WORK_PLUS).text,
  'plus draft updated in sub',
)
// Switching to s1 and back to + keeps both drafts strictly isolated.
await plusHarness.sessionActions.switchWindowSession('w1', 's1')
eq('switching from + to s1 restores s1 draft without leaking + draft', inputOf(plusHarness), 'secret s1 draft')
eq('switching from + to s1 does not leak + chips', refsOf(plusHarness), [])
await plusHarness.sessionActions.startNewSession('w1')
eq('clicking + again restores the workspace + draft', inputOf(plusHarness), 'plus draft updated in sub')
eq(
  'clicking + again restores the workspace + chips',
  refsOf(plusHarness).map((r) => r.path),
  ['D:\\work\\plan.md'],
)
// Leaving workspace in + mode saves + draft and clears composer.
plusHarness.patchWindow('w1', { path: 'D:\\other' })
await plusHarness.sessionActions.attachFolderSession('w1')
eq('leaving workspace in + mode clears composer text', inputOf(plusHarness), '')
eq('leaving workspace in + mode clears composer chips', refsOf(plusHarness), [])
eq(
  'leaving workspace preserves + draft in storage',
  plusHarness.drafts.load(WORK_PLUS).text,
  'plus draft updated in sub',
)
// Cold-starting D:\work (even with 0 sessions) does NOT auto-restore the + draft until + is clicked!
const coldWorkZero = createHarness({
  storage: plusStore,
  workspaces: ['D:\\work'],
  windows: [createWindow({ sessionId: null, path: 'D:\\work' })],
  sessions: [],
})
await coldWorkZero.sessionActions.attachFolderSession('w1')
eq('cold-starting a workspace without clicking + does not auto-restore + draft', inputOf(coldWorkZero), '')
await coldWorkZero.sessionActions.startNewSession('w1')
eq('explicitly clicking + restores the workspace + draft', inputOf(coldWorkZero), 'plus draft updated in sub')
// Sending from + mode clears the + draft immediately and creates the session.
await coldWorkZero.composer.submitWindowInput('w1')
eq('sending from + mode clears the + draft from storage', coldWorkZero.drafts.load(WORK_PLUS), null)
eq('sending from + mode clears composer text', inputOf(coldWorkZero), '')
eq('sending from + mode clears manual chips', refsOf(coldWorkZero), [])
await coldWorkZero.sessionActions.startNewSession('w1')
eq('clicking + after sending starts blank', inputOf(coldWorkZero), '')

/* --------------------------------------------------------------------- */
/* leaving bound workspace clears composer & preserves session draft     */
/* --------------------------------------------------------------------- */

const sessionNav = createHarness({
  storage: createMemoryStorage(),
  workspaces: ['D:\\work', 'D:\\other'],
  windows: [createWindow({ sessionId: 's1', path: 'D:\\work' })],
  sessions: [
    { sessionId: 's1', cwd: 'D:\\work' },
    { sessionId: 's2', cwd: 'D:\\other' },
  ],
})
sessionNav.composer.setWindowInput('w1', 's1 draft')
sessionNav.references.add('w1', ['D:\\work\\only-s1.txt'])
sessionNav.patchWindow('w1', { path: 'D:\\other' })
await sessionNav.sessionActions.attachFolderSession('w1')
eq('navigating away switches to the other folder session', sessionNav.windowById('w1').ai.sessionId, 's2')
eq('the old session text never leaks into the new session', inputOf(sessionNav), '')
eq('the old session chip never leaks into the new session', refsOf(sessionNav), [])
eq('the old session draft is still stored', sessionNav.drafts.load(S1).text, 's1 draft')
await sessionNav.sessionActions.switchWindowSession('w1', 's1')
eq('switching back to the tab restores its draft', inputOf(sessionNav), 's1 draft')
eq(
  'switching back to the tab restores its chip',
  refsOf(sessionNav).map((r) => r.path),
  ['D:\\work\\only-s1.txt'],
)

const leaveToPlain = createHarness({
  storage: createMemoryStorage(),
  workspaces: ['D:\\work'],
  windows: [createWindow({ sessionId: 's1', path: 'D:\\work' })],
  sessions: [{ sessionId: 's1', cwd: 'D:\\work' }],
})
leaveToPlain.composer.setWindowInput('w1', 'bound draft')
leaveToPlain.references.add('w1', ['D:\\work\\bound.txt'])
leaveToPlain.patchWindow('w1', { path: 'D:\\plain' })
await leaveToPlain.sessionActions.attachFolderSession('w1')
eq('leaving bound workspace into plain folder clears text', inputOf(leaveToPlain), '')
eq('leaving bound workspace into plain folder clears chips', refsOf(leaveToPlain), [])
eq('leaving bound workspace preserves s1 draft', leaveToPlain.drafts.load(S1).text, 'bound draft')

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
  windows: [createWindow({ sessionId: null, path: 'D:\\plain' })],
  sessions: [],
})
brokenAttach.composer.setWindowInput('w1', 'typed without storage')
await brokenAttach.sessionActions.attachFolderSession('w1')
eq('attaching with broken storage keeps live typing', inputOf(brokenAttach), 'typed without storage')

console.log('\ncomposer drafts smoke: ' + checks + ' checks passed')
