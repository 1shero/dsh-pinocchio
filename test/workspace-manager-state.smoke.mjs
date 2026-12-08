// Workspace-manager view state is persisted across its React unmount.
import {
  DEFAULT_WORKSPACE_MANAGER_STATE,
  DEFAULT_WORKSPACE_MANAGER_THEME,
  WORKSPACE_MANAGER_STATE_KEY,
  WORKSPACE_MANAGER_THEMES,
  WORKSPACE_MANAGER_THEME_KEY,
  WORKSPACE_VIEW_MODES,
  loadWorkspaceManagerState,
  loadWorkspaceManagerTheme,
  sanitizeWorkspaceManagerState,
  sanitizeWorkspaceManagerTheme,
  saveWorkspaceManagerState,
  saveWorkspaceManagerTheme,
} from '../src/supervisor/workspace-manager-state.js'

let passed = 0
const failures = []
function check(name, condition, detail) {
  if (condition) {
    passed += 1
    return
  }
  failures.push(name + (detail === undefined ? '' : ' — ' + JSON.stringify(detail)))
}

function memoryStorage(initial) {
  const values = new Map(initial === undefined ? [] : Object.entries(initial))
  return {
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => {
      values.set(key, String(value))
    },
    values,
  }
}

function defaultsWith(overrides) {
  return Object.assign(
    {
      selectedId: null,
      selectedIds: [],
      viewMode: 'card',
      sort: 'updatedAt',
      sortDir: 'desc',
      filter: 'all',
      query: '',
      includeArchived: false,
      cardScale: 1,
    },
    overrides || {},
  )
}

check('defaults-frozen', Object.isFrozen(DEFAULT_WORKSPACE_MANAGER_STATE))
check(
  'defaults-shape',
  JSON.stringify(DEFAULT_WORKSPACE_MANAGER_STATE) === JSON.stringify(defaultsWith()),
  DEFAULT_WORKSPACE_MANAGER_STATE,
)
// M9.3 plan §3: Card view is the default mode, remembered per profile.
check(
  'modes-order',
  JSON.stringify(WORKSPACE_VIEW_MODES) === JSON.stringify(['grid', 'list', 'card']),
  WORKSPACE_VIEW_MODES,
)
check(
  'default-mode-is-card',
  DEFAULT_WORKSPACE_MANAGER_STATE.viewMode === 'card',
  DEFAULT_WORKSPACE_MANAGER_STATE.viewMode,
)
check('default-card-scale', DEFAULT_WORKSPACE_MANAGER_STATE.cardScale === 1, DEFAULT_WORKSPACE_MANAGER_STATE.cardScale)
check(
  'default-sort-is-updated-desc',
  DEFAULT_WORKSPACE_MANAGER_STATE.sort === 'updatedAt' && DEFAULT_WORKSPACE_MANAGER_STATE.sortDir === 'desc',
  DEFAULT_WORKSPACE_MANAGER_STATE,
)
check('default-archived-off', DEFAULT_WORKSPACE_MANAGER_STATE.includeArchived === false)
check(
  'default-selection-empty',
  DEFAULT_WORKSPACE_MANAGER_STATE.selectedId === null && DEFAULT_WORKSPACE_MANAGER_STATE.selectedIds.length === 0,
)

check('missing-storage-defaults', JSON.stringify(loadWorkspaceManagerState(null)) === JSON.stringify(defaultsWith()))
check(
  'missing-key-defaults',
  JSON.stringify(loadWorkspaceManagerState(memoryStorage())) === JSON.stringify(defaultsWith()),
)

const malformed = memoryStorage({ [WORKSPACE_MANAGER_STATE_KEY]: '{not json' })
check(
  'malformed-json-defaults',
  JSON.stringify(loadWorkspaceManagerState(malformed)) === JSON.stringify(defaultsWith()),
)

const partial = memoryStorage({
  [WORKSPACE_MANAGER_STATE_KEY]: JSON.stringify({ selectedId: 'ws-1', viewMode: 'list' }),
})
check(
  'partial-fills-defaults',
  JSON.stringify(loadWorkspaceManagerState(partial)) ===
    JSON.stringify(
      defaultsWith({
        selectedId: 'ws-1',
        selectedIds: ['ws-1'],
        viewMode: 'list',
      }),
    ),
  loadWorkspaceManagerState(partial),
)

check(
  'sanitizes-unknown-mode-sort-filter',
  JSON.stringify(
    sanitizeWorkspaceManagerState({
      selectedId: 42,
      viewMode: 'bogus',
      sort: 'bogus',
      filter: 'archived',
      query: 'q',
    }),
  ) ===
    JSON.stringify(
      defaultsWith({
        selectedId: '42',
        selectedIds: ['42'],
        query: 'q',
      }),
    ),
)

// M9.1 shell values keep a sensible M9.3 view instead of resetting to default.
// The pre-card names (`mini`, `cards`, `detail`) all migrate to `card`.
check(
  'legacy-view-modes-map',
  JSON.stringify([
    sanitizeWorkspaceManagerState({ viewMode: 'compact' }).viewMode,
    sanitizeWorkspaceManagerState({ viewMode: 'heat' }).viewMode,
    sanitizeWorkspaceManagerState({ viewMode: 'cards' }).viewMode,
    sanitizeWorkspaceManagerState({ viewMode: 'detail' }).viewMode,
    sanitizeWorkspaceManagerState({ viewMode: 'mini' }).viewMode,
  ]) === JSON.stringify(['grid', 'grid', 'card', 'card', 'card']),
)
check(
  'legacy-sort-keys-map',
  JSON.stringify([
    sanitizeWorkspaceManagerState({ sort: 'recent' }).sort,
    sanitizeWorkspaceManagerState({ sort: 'sessions' }).sort,
    sanitizeWorkspaceManagerState({ sort: 'heat' }).sort,
  ]) === JSON.stringify(['updatedAt', 'sessionCount', 'updatedAt']),
)

// A pre-card profile stored `viewMode:'mini'` plus `miniScale`; both normalise
// to the new names and only `card`/`cardScale` are ever written back.
check(
  'legacy-view-and-scale-migrate',
  JSON.stringify(
    sanitizeWorkspaceManagerState({
      viewMode: 'mini',
      miniScale: 2,
    }),
  ) === JSON.stringify(defaultsWith({ cardScale: 2 })),
)
check(
  'card-scale-clamp',
  JSON.stringify([
    sanitizeWorkspaceManagerState({ cardScale: 0.4 }).cardScale,
    sanitizeWorkspaceManagerState({ cardScale: 9 }).cardScale,
    sanitizeWorkspaceManagerState({ cardScale: '1.5' }).cardScale,
    sanitizeWorkspaceManagerState({ cardScale: 'nope' }).cardScale,
    sanitizeWorkspaceManagerState({ miniScale: 3 }).cardScale,
  ]) === JSON.stringify([1, 2, 1.5, 1, 2]),
)
check(
  'new-card-scale-wins-over-legacy',
  sanitizeWorkspaceManagerState({ cardScale: 1.25, miniScale: 2 }).cardScale === 1.25,
)

check(
  'accepts-known-values',
  JSON.stringify(
    sanitizeWorkspaceManagerState({
      viewMode: 'list',
      sort: 'totalTokens',
      sortDir: 'asc',
      filter: 'pending',
      query: 'needle',
      includeArchived: true,
    }),
  ) ===
    JSON.stringify(
      defaultsWith({
        viewMode: 'list',
        sort: 'totalTokens',
        sortDir: 'asc',
        filter: 'pending',
        query: 'needle',
        includeArchived: true,
      }),
    ),
)

// A new sort key with no direction picks that column's natural direction.
check(
  'sort-dir-defaults-to-column',
  JSON.stringify([
    sanitizeWorkspaceManagerState({ sort: 'name' }).sortDir,
    sanitizeWorkspaceManagerState({ sort: 'fileCount' }).sortDir,
  ]) === JSON.stringify(['asc', 'desc']),
)
check('sort-dir-only-asc-desc', sanitizeWorkspaceManagerState({ sortDir: 'sideways' }).sortDir === 'desc')
check(
  'include-archived-only-true',
  sanitizeWorkspaceManagerState({ includeArchived: 'yes' }).includeArchived === false &&
    sanitizeWorkspaceManagerState({ includeArchived: true }).includeArchived === true,
)

// Selection: array is de-duplicated, and the single-id legacy field reconciles.
check(
  'selected-ids-deduped',
  JSON.stringify(
    sanitizeWorkspaceManagerState({
      selectedIds: ['a', 'a', '', null, 'b'],
    }).selectedIds,
  ) === JSON.stringify(['a', 'b']),
)
check(
  'selected-ids-limit',
  sanitizeWorkspaceManagerState({
    selectedIds: Array.from({ length: 900 }, (_, index) => 'ws-' + index),
  }).selectedIds.length === 500,
)
check(
  'anchor-in-selection',
  JSON.stringify(
    sanitizeWorkspaceManagerState({
      selectedId: 'b',
      selectedIds: ['a', 'b'],
    }),
  ) === JSON.stringify(defaultsWith({ selectedId: 'b', selectedIds: ['a', 'b'] })),
)
check(
  'legacy-anchor-prepended',
  JSON.stringify(
    sanitizeWorkspaceManagerState({
      selectedId: 'gone',
      selectedIds: ['a'],
    }),
  ) === JSON.stringify(defaultsWith({ selectedId: 'gone', selectedIds: ['gone', 'a'] })),
)
check(
  'anchor-falls-back-to-first',
  sanitizeWorkspaceManagerState({
    selectedId: null,
    selectedIds: ['a', 'b'],
  }).selectedId === 'a',
)
check('empty-selection-null', sanitizeWorkspaceManagerState({ selectedId: '' }).selectedId === null)
check('null-selection-null', sanitizeWorkspaceManagerState({ selectedId: null }).selectedId === null)
check('query-truncated', sanitizeWorkspaceManagerState({ query: 'x'.repeat(500) }).query.length === 200)
check('selected-truncated', sanitizeWorkspaceManagerState({ selectedId: 'x'.repeat(900) }).selectedId.length === 500)
check('sanitize-handles-null', JSON.stringify(sanitizeWorkspaceManagerState(null)) === JSON.stringify(defaultsWith()))

const saved = memoryStorage()
const wrote = saveWorkspaceManagerState(saved, {
  selectedId: 'ws-2',
  selectedIds: ['ws-2', 'ws-3'],
  viewMode: 'compact',
  sort: 'name',
  filter: 'running',
  query: 'hello',
  includeArchived: true,
})
check('save-returns-true', wrote === true)
check(
  'save-writes-sanitized-json',
  JSON.stringify(loadWorkspaceManagerState(saved)) ===
    JSON.stringify(
      defaultsWith({
        selectedId: 'ws-2',
        selectedIds: ['ws-2', 'ws-3'],
        viewMode: 'grid',
        sort: 'name',
        sortDir: 'asc',
        filter: 'running',
        query: 'hello',
        includeArchived: true,
      }),
    ),
  loadWorkspaceManagerState(saved),
)

// A record written by the pre-card build loads as the card mode and is
// re-saved under the new names only (same storage key).
const legacySaved = memoryStorage({
  [WORKSPACE_MANAGER_STATE_KEY]: JSON.stringify({ viewMode: 'mini', miniScale: 2, sort: 'updatedAt' }),
})
const legacyLoaded = loadWorkspaceManagerState(legacySaved)
check('legacy-record-normalises', legacyLoaded.viewMode === 'card' && legacyLoaded.cardScale === 2, legacyLoaded)
check(
  'legacy-record-resaves-new-names',
  (() => {
    saveWorkspaceManagerState(legacySaved, legacyLoaded)
    const raw = JSON.parse(legacySaved.getItem(WORKSPACE_MANAGER_STATE_KEY))
    return raw.viewMode === 'card' && raw.cardScale === 2 && !Object.prototype.hasOwnProperty.call(raw, 'miniScale')
  })(),
  legacySaved.getItem(WORKSPACE_MANAGER_STATE_KEY),
)

const broken = {
  getItem: () => {
    throw new Error('read denied')
  },
  setItem: () => {
    throw new Error('write denied')
  },
}
check('read-failure-defaults', JSON.stringify(loadWorkspaceManagerState(broken)) === JSON.stringify(defaultsWith()))
check('write-failure-false', saveWorkspaceManagerState(broken, {}) === false)
check('no-storage-save-false', saveWorkspaceManagerState(null, {}) === false)

// The panel state contract: this store is JSON-only UI state, no functions.
check(
  'state-is-json-only',
  (() => {
    try {
      JSON.parse(JSON.stringify(sanitizeWorkspaceManagerState({ query: 'x' })))
      return true
    } catch (error) {
      return false
    }
  })(),
)

check(
  'theme-defaults',
  WORKSPACE_MANAGER_THEME_KEY === 'fm.workspace-manager.theme.v1' &&
    JSON.stringify(WORKSPACE_MANAGER_THEMES) === JSON.stringify(['glass', 'solid']) &&
    DEFAULT_WORKSPACE_MANAGER_THEME === 'solid',
)
check(
  'theme-sanitize',
  sanitizeWorkspaceManagerTheme('glass') === 'glass' &&
    sanitizeWorkspaceManagerTheme('solid') === 'solid' &&
    sanitizeWorkspaceManagerTheme('bogus') === 'solid' &&
    sanitizeWorkspaceManagerTheme(null) === 'solid',
)
{
  const themeStorage = memoryStorage()
  check('theme-load-missing-defaults-solid', loadWorkspaceManagerTheme(themeStorage) === 'solid')
  check('theme-load-null-storage-defaults-solid', loadWorkspaceManagerTheme(null) === 'solid')
  check(
    'theme-save-and-load-glass',
    saveWorkspaceManagerTheme(themeStorage, 'glass') === true &&
      themeStorage.getItem(WORKSPACE_MANAGER_THEME_KEY) === 'glass' &&
      loadWorkspaceManagerTheme(themeStorage) === 'glass',
  )
  check(
    'theme-save-sanitizes-unknown',
    saveWorkspaceManagerTheme(themeStorage, 'neon') === true && loadWorkspaceManagerTheme(themeStorage) === 'solid',
  )
  check('theme-save-broken-false', saveWorkspaceManagerTheme(broken, 'glass') === false)
  check('theme-read-broken-defaults', loadWorkspaceManagerTheme(broken) === 'solid')
}

if (failures.length > 0) {
  console.error('[workspace-manager-state] failures:')
  for (const failure of failures) console.error('  - ' + failure)
  process.exit(1)
}
console.log('[workspace-manager-state] ' + passed + ' checks passed')
