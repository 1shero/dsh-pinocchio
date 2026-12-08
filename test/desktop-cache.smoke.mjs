// Desktop/window view snapshot used by the workspace-manager switch.
//
// Pure Node with an in-memory storage: asserts the whitelist (no panelState,
// entries or preview payload), the localStorage key, corrupt-version handling,
// content detach and the cached restore path for live + missing windows.
import {
  DESKTOP_CACHE_KEY,
  DESKTOP_CACHE_VERSION,
  captureDesktopSnapshot,
  clearDesktopSnapshot,
  detachWindowContent,
  readDesktopSnapshot,
  restoreDesktopState,
  saveDesktopSnapshot,
  snapshotWindow,
} from '../src/desktop/desktop-cache.js'

let passed = 0
const failures = []
function check(name, condition, detail) {
  if (condition) {
    passed += 1
    return
  }
  failures.push(name + (detail === undefined ? '' : ' — ' + JSON.stringify(detail)))
}

function eq(name, actual, expected) {
  check(name, JSON.stringify(actual) === JSON.stringify(expected), { actual, expected })
}

function createStorage(seed) {
  const map = new Map(seed ? Object.entries(seed) : [])
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => {
      map.set(key, String(value))
    },
    removeItem: (key) => {
      map.delete(key)
    },
    dump: () => Object.fromEntries(map),
  }
}

const windows = [
  {
    id: 'w1',
    kind: 'folder',
    path: 'D:\\Work\\Alpha',
    title: 'Alpha',
    x: 40,
    y: 60,
    w: 900,
    h: 620,
    entries: [{ name: 'a.txt', path: 'D:\\Work\\Alpha\\a.txt', dir: false }],
    viewMode: 'list',
    sortKey: 'mtime',
    sortDir: 'desc',
    dirsFirst: false,
    independent: true,
    parent: 'w0',
    maximized: true,
    restore: { x: 10, y: 20, w: 700, h: 500 },
    sizeEpoch: 3,
    history: ['D:\\Work', 'D:\\Work\\Alpha'],
    historyIndex: 1,
    previewPath: 'D:\\Work\\Alpha\\a.txt',
    previewWrap: true,
    previewData: { kind: 'text', text: 'hello', name: 'a.txt' },
    previewPdfUrl: 'blob:abc',
    composer: { attachments: [{ id: 'x' }] },
    error: null,
  },
  {
    id: 'w2',
    kind: 'trash',
    path: '',
    title: '回收站',
    x: 120,
    y: 80,
    w: 640,
    h: 420,
    entries: [],
    previewPath: '',
  },
]

const state = {
  desktop: { path: 'C:\\Users\\me\\Desktop', entries: [{ name: 'x', dir: false }] },
  info: { desktop: 'C:\\Users\\me\\Desktop' },
  windows,
  focusId: 'w1',
  selection: ['D:\\Work\\Alpha\\a.txt', 'D:\\Work\\Alpha'],
  anchor: 'D:\\Work\\Alpha',
  // Must never reach the snapshot.
  panelState: { version: 1, windows: { w1: { secret: true } }, active: {}, queues: {} },
  settings: { theme: { managerBackground: '#151517' } },
}

/* --------------------------------------------------------------- window -- */
const first = snapshotWindow(windows[0])
eq('window-key-fields', [first.id, first.kind, first.path, first.title], ['w1', 'folder', 'D:\\Work\\Alpha', 'Alpha'])
eq('window-geometry', [first.x, first.y, first.w, first.h], [40, 60, 900, 620])
eq(
  'window-view-state',
  [first.viewMode, first.sortKey, first.sortDir, first.dirsFirst],
  ['list', 'mtime', 'desc', false],
)
eq('window-navigation', [first.history, first.historyIndex], [['D:\\Work', 'D:\\Work\\Alpha'], 1])
eq('window-maximize-and-restore', [first.maximized, first.restore], [true, { x: 10, y: 20, w: 700, h: 500 }])
eq('window-preview-path', first.previewPath, 'D:\\Work\\Alpha\\a.txt')
for (const forbidden of ['entries', 'previewData', 'previewPdfUrl', 'composer', 'error', 'panelState']) {
  check(
    'window-snapshot-excludes-' + forbidden,
    Object.prototype.hasOwnProperty.call(first, forbidden) === false,
    first,
  )
}
check('window-snapshot-invalid', snapshotWindow(null) === null && snapshotWindow({}) === null)

/* ----------------------------------------------------------- snapshot -- */
const captured = captureDesktopSnapshot(state, { now: 1700000000000 })
eq('snapshot-version-and-key', [captured.version, DESKTOP_CACHE_KEY], [DESKTOP_CACHE_VERSION, 'fm.desktop-cache.v1'])
eq('snapshot-saved-at', captured.savedAt, 1700000000000)
eq('snapshot-desktop-path', captured.desktopPath, 'C:\\Users\\me\\Desktop')
eq(
  'snapshot-focus-selection',
  [captured.focusId, captured.selection, captured.anchor],
  ['w1', ['D:\\Work\\Alpha\\a.txt', 'D:\\Work\\Alpha'], 'D:\\Work\\Alpha'],
)
eq('snapshot-window-count', captured.windows.length, 2)
eq('snapshot-reload-markers', captured.reload, ['entries', 'preview'])
{
  const serialized = JSON.stringify(captured)
  check('snapshot-json-has-no-panelstate', !serialized.includes('panelState') && !serialized.includes('"secret"'))
  check('snapshot-json-has-no-entry-list', !serialized.includes('"entries":[') && !serialized.includes('"dir":'))
  check('snapshot-json-has-no-preview-data', !serialized.includes('previewData') && !serialized.includes('hello'))
  check('snapshot-does-not-mutate-store', windows[0].entries.length === 1 && windows[0].previewData.text === 'hello')
}

/* ------------------------------------------------------------ storage -- */
{
  const storage = createStorage()
  const bytes = saveDesktopSnapshot(storage, captured)
  check('storage-write-key-and-bytes', bytes > 0 && storage.getItem(DESKTOP_CACHE_KEY).length === bytes, bytes)
  const loaded = readDesktopSnapshot(storage)
  eq(
    'storage-roundtrip-windows',
    loaded.windows.map((win) => win.id),
    ['w1', 'w2'],
  )
  eq('storage-roundtrip-selection', loaded.selection, captured.selection)
  check('storage-roundtrip-no-panelstate', !JSON.stringify(loaded).includes('panelState'))
}
{
  const storage = createStorage({ [DESKTOP_CACHE_KEY]: '{ not json' })
  check('storage-corrupt-yields-null', readDesktopSnapshot(storage) === null)
  const wrongVersion = createStorage({ [DESKTOP_CACHE_KEY]: JSON.stringify({ version: 99, windows: [] }) })
  check('storage-wrong-version-yields-null', readDesktopSnapshot(wrongVersion) === null)
  check('storage-missing-yields-null', readDesktopSnapshot(createStorage()) === null)
  check(
    'storage-empty-api-is-safe',
    readDesktopSnapshot(null) === null &&
      saveDesktopSnapshot(null, captured) === 0 &&
      clearDesktopSnapshot(null) === false,
  )
  const removable = createStorage({ [DESKTOP_CACHE_KEY]: '{}' })
  check('storage-clear', clearDesktopSnapshot(removable) === true && removable.getItem(DESKTOP_CACHE_KEY) === null)
}
{
  const throwing = {
    getItem: () => {
      throw new Error('denied')
    },
    setItem: () => {
      throw new Error('quota')
    },
    removeItem: () => {
      throw new Error('denied')
    },
  }
  check(
    'storage-quota-denied-is-not-fatal',
    saveDesktopSnapshot(throwing, captured) === 0 &&
      readDesktopSnapshot(throwing) === null &&
      clearDesktopSnapshot(throwing) === false,
  )
}

/* -------------------------------------------------------------- detach -- */
{
  const detached = detachWindowContent(windows)
  check(
    'detach-keeps-chrome',
    detached[0].id === 'w1' &&
      detached[0].path === windows[0].path &&
      detached[0].x === windows[0].x &&
      detached[0].viewMode === 'list',
  )
  check(
    'detach-drops-content',
    detached.every((win) => win.entries === null) &&
      detached[0].previewData === null &&
      detached[0].previewPdfUrl === '',
  )
  check('detach-keeps-composer', detached[0].composer === windows[0].composer)
  check(
    'detach-is-immutable',
    windows[0].entries.length === 1 &&
      windows[0].previewData.text === 'hello' &&
      windows[0].previewPdfUrl === 'blob:abc',
  )
}

/* ------------------------------------------------------------- restore -- */
{
  const detached = detachWindowContent(windows)
  const restored = restoreDesktopState({ ...state, windows: detached }, captured)
  check('restore-applied', restored.applied === true)
  eq(
    'restore-window-order',
    restored.windows.map((win) => win.id),
    ['w1', 'w2'],
  )
  eq(
    'restore-geometry-path',
    [restored.windows[0].x, restored.windows[0].w, restored.windows[0].path],
    [40, 900, 'D:\\Work\\Alpha'],
  )
  eq(
    'restore-focus-selection-anchor',
    [restored.focusId, restored.selection, restored.anchor],
    ['w1', captured.selection, 'D:\\Work\\Alpha'],
  )
  eq(
    'restore-reloads-both-windows',
    restored.reload.map((item) => item.id),
    ['w1', 'w2'],
  )
  check('restore-preserves-live-composer', restored.windows[0].composer === windows[0].composer)
  check('restore-does-not-revive-content-before-reload', restored.windows[0].entries === null)
}
{
  const restored = restoreDesktopState({ ...state, windows: [], focusId: 'desktop' }, captured)
  eq(
    'restore-recreates-missing-windows',
    restored.windows.map((win) => [win.id, win.path]),
    [
      ['w1', 'D:\\Work\\Alpha'],
      ['w2', ''],
    ],
  )
  eq(
    'restore-missing-window-reload',
    restored.reload.map((item) => item.id),
    ['w1', 'w2'],
  )
  eq('restore-focus-when-window-missing', restored.focusId, 'w1')
  check(
    'restore-skeleton-has-navigation',
    restored.windows[0].history.length === 2 &&
      restored.windows[0].restore.w === 700 &&
      restored.windows[0].viewMode === 'list',
  )
}
{
  const desktopCapture = captureDesktopSnapshot({ ...state, focusId: 'desktop' }, { now: 1 })
  const restored = restoreDesktopState(
    { ...state, windows: detachWindowContent(windows), focusId: 'desktop' },
    desktopCapture,
  )
  eq('restore-desktop-focus', restored.focusId, 'desktop')
}
{
  // A window opened while the manager was open survives, after the cached ones.
  const extra = {
    id: 'w9',
    kind: 'folder',
    path: 'D:\\Later',
    title: 'Later',
    x: 0,
    y: 0,
    w: 500,
    h: 400,
    entries: null,
  }
  const restored = restoreDesktopState({ ...state, windows: [extra] }, captured)
  eq(
    'restore-keeps-live-extra-windows',
    restored.windows.map((win) => win.id),
    ['w1', 'w2', 'w9'],
  )
  check(
    'restore-marks-extra-reload',
    restored.reload.some((item) => item.id === 'w9'),
  )
}
{
  // No cache (storage denied): live records are still restored and their
  // detached content is reloaded; nothing is invented.
  const detached = detachWindowContent(windows)
  const restored = restoreDesktopState({ ...state, windows: detached }, null)
  check(
    'restore-without-cache-keeps-live',
    restored.applied === false && restored.windows.length === 2 && restored.windows[0].path === 'D:\\Work\\Alpha',
  )
  eq(
    'restore-without-cache-reloads',
    restored.reload.map((item) => item.id),
    ['w1', 'w2'],
  )
}
{
  const restored = restoreDesktopState({ ...state, windows, focusId: 'w1' }, captured)
  check(
    'restore-keeps-attached-content',
    restored.windows[0].entries === windows[0].entries && restored.windows[0].previewData === windows[0].previewData,
  )
  eq('restore-attached-needs-no-reload', restored.reload, [])
}

if (failures.length > 0) {
  console.error('desktop cache smoke: ' + failures.length + ' failed')
  for (const failure of failures) console.error('  FAIL ' + failure)
  process.exit(1)
}
console.log('desktop cache smoke: ' + passed + ' checks passed')
