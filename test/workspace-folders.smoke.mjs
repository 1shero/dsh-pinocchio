// M9.2: normalized workspace-root lookup and the shared blue folder glyph.
// Pure Node: no browser, no RPC. Covers path normalization, exact-root matching
// (children and lookalike siblings stay normal), the cached index factory, the
// grid/list EntryItem contract, the 50px/16px CSS sizes and the file menu's
// conditional "delete workspace" action.
import {
  NORMAL_FOLDER_KIND,
  WORKSPACE_FOLDER_KIND,
  buildWorkspaceRootIndex,
  createWorkspaceFolders,
  folderGlyphAttrs,
  folderGlyphClass,
  folderGlyphKind,
  folderGlyphSvg,
  sameWorkspaceProjection,
  workspacePathKey,
} from '../src/files/workspace-folders.js'
import { createEntryItem } from '../src/files/entry-item.js'
import { createMenus } from '../src/files/menus.js'
import { DESKTOP_CSS, SHARED_CSS } from '../src/ui/styles.js'

let passed = 0
const failures = []
function check(name, condition, detail) {
  if (condition) {
    passed += 1
    return
  }
  failures.push(name + (detail === undefined ? '' : ' — ' + JSON.stringify(detail)))
}

const h = (type, props, ...children) => ({ type, props: props || {}, children: children.flat() })

function walk(node, out) {
  const result = out || []
  if (!node || typeof node !== 'object') return result
  result.push(node)
  for (const child of node.children || []) walk(child, result)
  return result
}

/* ---------------------------------------------------------------- paths -- */
const KEY = 'd:/workspace/workspaces/demo'
check(
  'key-backslashes',
  workspacePathKey('D:\\workspace\\WorkSpaces\\Demo\\') === KEY,
  workspacePathKey('D:\\workspace\\WorkSpaces\\Demo\\'),
)
check('key-forward-slashes', workspacePathKey('D:/workspace/Workspaces/Demo') === KEY)
check('key-case-folded', workspacePathKey('d:/workspace/workspaces/DEMO') === KEY)
check('key-trailing-separators', workspacePathKey('D:\\workspace\\WorkSpaces\\Demo\\\\\\') === KEY)
check('key-mixed-separators', workspacePathKey('D:\\workspace/WorkSpaces\\Demo/') === KEY)
check('key-trims-outer-space', workspacePathKey('  D:\\Demo\\  ') === 'd:/demo', workspacePathKey('  D:\\Demo\\  '))
check('key-drive-root', workspacePathKey('C:\\') === 'c:' && workspacePathKey('c:/') === 'c:')
check(
  'key-unc-preserved',
  workspacePathKey('\\\\Server\\Share\\Dir\\') === '//server/share/dir',
  workspacePathKey('\\\\Server\\Share\\Dir\\'),
)
check('key-unc-not-posix', workspacePathKey('//Server/Share/Dir') !== workspacePathKey('/Server/Share/Dir'))
check(
  'key-empty',
  workspacePathKey('') === '' &&
    workspacePathKey(null) === '' &&
    workspacePathKey(undefined) === '' &&
    workspacePathKey('   ') === '',
)

/* ---------------------------------------------------------------- index -- */
const workspaces = [
  { id: 'ws-a', path: 'D:\\WorkSpaces\\Alpha\\', title: 'Alpha', sessionIds: ['s1'] },
  { workspaceId: 'ws-a2', path: 'd:/workspaces/alpha', title: 'duplicate' },
  { title: 'no path' },
  null,
  { workspaceId: 'ws-b', path: 'D:\\WorkSpaces\\Beta', title: 'Beta', pinned: true },
]
const index = buildWorkspaceRootIndex(workspaces)
check('index-size', index.size === 2, index.size)
check(
  'index-first-wins',
  index.get('d:/workspaces/alpha').key === 'd:/workspaces/alpha',
  index.get('d:/workspaces/alpha'),
)
check(
  'index-copies-only-key',
  JSON.stringify(Object.keys(index.get('d:/workspaces/alpha'))) === JSON.stringify(['key']),
  index.get('d:/workspaces/alpha'),
)
check('index-pathless-skipped', !index.has(''))
const beta = index.get('d:/workspaces/beta')
check('index-no-archived-attribute', Boolean(beta) && beta.archived === undefined, beta)
check('index-frozen', Object.isFrozen(beta))

/* -------------------------------------------------------------- factory -- */
let state = { workspaces }
const folders = createWorkspaceFolders({ getState: () => state })
check('factory-cache-empty-state', createWorkspaceFolders().index().size === 0)
check(
  'factory-root-case-slash',
  folders.rootForEntry({ dir: true, path: 'D:/WORKSPACES/ALPHA/' }).key === 'd:/workspaces/alpha',
)
check('factory-exact-root-only', folders.rootForEntry({ dir: true, path: 'D:\\WorkSpaces\\Alpha\\nested' }) === null)
check('factory-lookalike-sibling', folders.rootForEntry({ dir: true, path: 'D:\\WorkSpaces\\Alpha2' }) === null)
check('factory-files-never-match', folders.rootForEntry({ dir: false, path: 'D:\\WorkSpaces\\Alpha\\a.txt' }) === null)
check('factory-missing-entry', folders.rootForEntry(null) === null && folders.rootForEntry({}) === null)
check('factory-empty-path', folders.rootForPath('') === null && folders.rootForPath('   ') === null)
check(
  'factory-is-workspace-root',
  folders.isWorkspaceRoot({ dir: true, path: 'D:\\WorkSpaces\\Beta' }) === true &&
    folders.isWorkspaceRoot({ dir: true, path: 'D:\\WorkSpaces\\Beta\\child' }) === false,
)
const workspaceRecord = folders.workspaceForEntry({ dir: true, path: 'd:/WORKSPACES/alpha/' })
check('factory-workspace-record-for-root', Boolean(workspaceRecord) && workspaceRecord.id === 'ws-a', workspaceRecord)
check(
  'factory-workspace-record-exact-root',
  folders.workspaceForEntry({ dir: true, path: 'D:\\WorkSpaces\\Alpha\\nested' }) === null &&
    folders.workspaceForEntry({ dir: true, path: 'D:\\Other' }) === null &&
    folders.workspaceForEntry({ dir: false, path: 'D:\\WorkSpaces\\Alpha\\a.txt' }) === null,
)
const firstIndex = folders.index()
check('factory-index-cached-by-array', folders.index() === firstIndex)
state = { workspaces: [{ id: 'ws-c', path: 'D:\\Gamma' }] }
check('factory-index-invalidated', folders.index() !== firstIndex && folders.index().size === 1)
check('factory-new-root', folders.rootForEntry({ dir: true, path: 'D:\\Gamma' }).key === 'd:/gamma')

const many = Array.from({ length: 60 }, (_, at) => ({ id: 'ws-' + at, path: 'D:\\Perf\\Ws' + at }))
const manyState = { workspaces: many }
const manyFolders = createWorkspaceFolders({ getState: () => manyState })
const manyIndex = manyFolders.index()
let matched = 0
for (let at = 0; at < 60; at += 1) {
  if (manyFolders.rootForEntry({ dir: true, path: 'D:\\perf\\ws' + at + '\\' })) matched += 1
}
check('fifty-plus-roots-one-index', matched === 60 && manyFolders.index() === manyIndex, { matched })

/* ---------------------------------------------------------------- glyph -- */
check('kind-normal', folderGlyphKind({}) === NORMAL_FOLDER_KIND)
check('kind-workspace', folderGlyphKind({ workspace: true }) === WORKSPACE_FOLDER_KIND)
check('class-normal-empty', folderGlyphClass({}) === '')
check('class-workspace', folderGlyphClass({ workspace: true }) === 'fm-workspace-folder')
const normalAttrs = folderGlyphAttrs({})
check(
  'attrs-normal',
  normalAttrs['data-fm-folder'] === '1' &&
    normalAttrs['data-fm-folder-kind'] === NORMAL_FOLDER_KIND &&
    normalAttrs['data-fm-workspace-root'] === undefined,
)
const wsAttrs = folderGlyphAttrs({ workspace: true, pathKey: 'd:/x' })
check(
  'attrs-workspace',
  wsAttrs['data-fm-workspace-root'] === '1' && wsAttrs['data-fm-workspace-key'] === 'd:/x',
  wsAttrs,
)

const normalSvg = folderGlyphSvg(h, {})
const normalNodes = walk(normalSvg)
check(
  'svg-shape',
  normalSvg.type === 'svg' &&
    normalSvg.props.className === 'fm-folder-glyph' &&
    normalSvg.props.width === '1em' &&
    normalSvg.props.height === '1em',
)
check(
  'svg-two-folds',
  normalNodes.some((node) => node.props.className === 'fm-folder-back') &&
    normalNodes.some((node) => node.props.className === 'fm-folder-front'),
)
check('svg-normal-two-children', normalSvg.children.length === 2)
const workspaceSvg = folderGlyphSvg(h, { workspace: true })
check('svg-workspace-marker', String(workspaceSvg.props.className).includes('fm-workspace-folder-glyph'))
check(
  'svg-workspace-same-geometry',
  workspaceSvg.children.length === 2 && workspaceSvg.children.every((node) => node.type === 'path'),
)

/* ------------------------------------------------------------------ css -- */
check(
  'css-grid-folder-compact',
  SHARED_CSS.includes(
    '.fm-win-body:not(.fm-win-body-list) .fm-folder-glyph{width:calc(var(--fm-ico-box,42px) * .84);height:calc(var(--fm-ico-box,42px) * .84)}',
  ) &&
    SHARED_CSS.includes(
      '.fm-grid .fm-folder-glyph{width:calc(var(--fm-ico-box,46px) * .84);height:calc(var(--fm-ico-box,46px) * .84)}',
    ),
  SHARED_CSS.slice(0, 600),
)
check(
  'css-list-glyph-centers-icons',
  SHARED_CSS.includes(
    '.fm-win-body-list .fm-list-item .fm-glyph{width:24px;height:20px;display:flex;align-items:center;justify-content:center;font-size:16px',
  ),
)
check(
  'css-list-folder-18px',
  SHARED_CSS.includes('.fm-win-body-list .fm-list-item .fm-folder-glyph{width:18px;height:18px}'),
)
check('css-manager-opaque-default', DESKTOP_CSS.includes('background:var(--fm-manager-bg,#151517)'))

/* ------------------------------------------------------------ entry-item -- */
function renderEntry(entry, options) {
  const config = options || {}
  const stateFor = config.state || { workspaces: [] }
  const item = createEntryItem({
    h,
    getState: () => stateFor,
    patch: () => {},
    icons: { attachIcon: () => {} },
    glyphFor: (target) => (target && target.dir ? '📁' : '📄'),
    selection: {},
    drag: {},
    mutations: {},
    workspaceFolders: createWorkspaceFolders({ getState: () => stateFor }),
  })
  return item.EntryItem(
    Object.assign(
      {
        entry,
        onSelect: () => {},
        onOpen: () => {},
        onMenu: () => {},
      },
      config.props || {},
    ),
  )
}
const stateA = { workspaces: [{ id: 'ws-a', path: 'D:\\WorkSpaces\\Alpha' }] }
const rootEntry = { path: 'D:\\WorkSpaces\\Alpha', name: 'Alpha', dir: true }
const gridRoot = renderEntry(rootEntry, { state: stateA })
const gridRootFolder = walk(gridRoot).find((node) => node.props['data-fm-folder'])
check(
  'grid-root-workspace',
  Boolean(gridRootFolder) &&
    gridRootFolder.props['data-fm-folder-kind'] === WORKSPACE_FOLDER_KIND &&
    gridRootFolder.props['data-fm-workspace-root'] === '1' &&
    gridRootFolder.props['data-fm-workspace-key'] === 'd:/workspaces/alpha',
  gridRootFolder && gridRootFolder.props,
)
check('grid-root-blue-class', String(gridRootFolder && gridRootFolder.props.className).includes('fm-workspace-folder'))
check(
  'grid-root-shared-svg',
  walk(gridRoot).some(
    (node) =>
      node.type === 'svg' &&
      String(node.props.className || '')
        .split(' ')
        .includes('fm-folder-glyph'),
  ),
)
check('grid-root-tooltip', Boolean(gridRootFolder) && gridRootFolder.props.title === '工作区根目录')

const childFolder = walk(
  renderEntry({ path: 'D:\\WorkSpaces\\Alpha\\nested', name: 'nested', dir: true }, { state: stateA }),
).find((node) => node.props['data-fm-folder'])
check(
  'grid-child-normal',
  Boolean(childFolder) &&
    childFolder.props['data-fm-folder-kind'] === NORMAL_FOLDER_KIND &&
    childFolder.props['data-fm-workspace-root'] === undefined &&
    !String(childFolder.props.className).includes('fm-workspace-folder'),
  childFolder && childFolder.props,
)
const normalFolder = walk(renderEntry({ path: 'D:\\Other', name: 'Other', dir: true }, { state: stateA })).find(
  (node) => node.props['data-fm-folder'],
)
check('grid-normal-normal', Boolean(normalFolder) && normalFolder.props['data-fm-folder-kind'] === NORMAL_FOLDER_KIND)

const fileTree = renderEntry({ path: 'D:\\WorkSpaces\\Alpha\\a.txt', name: 'a.txt', dir: false }, { state: stateA })
const fileGlyph = walk(fileTree).find((node) => String(node.props.className || '').includes('fm-glyph'))
check(
  'grid-file-glyph-unchanged',
  Boolean(fileGlyph) &&
    fileGlyph.props['data-fm-folder'] === undefined &&
    JSON.stringify(fileGlyph.children).includes('📄'),
)
check('grid-file-no-svg', !walk(fileTree).some((node) => node.type === 'svg'))

const listRoot = walk(
  renderEntry(rootEntry, {
    state: stateA,
    props: { list: true, cells: [h('span', { key: 'time' }, '')] },
  }),
).find((node) => node.props['data-fm-folder'])
check(
  'list-root-shares-marker',
  Boolean(listRoot) &&
    listRoot.props['data-fm-folder-kind'] === WORKSPACE_FOLDER_KIND &&
    listRoot.props['data-fm-workspace-root'] === '1',
)

const renameRoot = walk(
  renderEntry(rootEntry, {
    state: stateA,
    props: { renaming: { value: 'Alpha' } },
  }),
).find((node) => node.props['data-fm-folder'])
check('rename-keeps-marker', Boolean(renameRoot) && renameRoot.props['data-fm-workspace-root'] === '1')

/* --------------------------------------------------------------- menus -- */
function menuLabels(entry, stateFor, removed) {
  const menus = createMenus({
    getState: () => stateFor,
    patch: () => {},
    rpc: async () => ({}),
    t: (key) => key,
    setTip: () => {},
    describeError: (error) => String(error),
    baseName: (value) => String(value || ''),
    dirName: (value) => String(value || ''),
    refreshPath: () => {},
    refreshHistoryState: () => {},
    selection: { ensureSelected: () => {}, selectOnly: () => {} },
    clipboard: { copySelection: () => {}, pasteInto: () => {} },
    mutations: { beginRename: () => {}, trashSelection: () => {} },
    panelDefs: [],
    windowById: () => null,
    openWindow: () => {},
    navigateWindow: () => {},
    togglePreview: () => {},
    undoLast: async () => {},
    redoLast: async () => {},
    cycleWallpaper: () => {},
    workspaceFolders: createWorkspaceFolders({ getState: () => stateFor }),
    workspaceActions: { removeWorkspace: (workspace) => removed.push(workspace) },
  })
  return menus.entryMenuItems(entry, { kind: 'desktop' })
}
const menuState = { info: {}, workspaces: [{ id: 'ws-a', path: 'D:\\WorkSpaces\\Alpha', title: 'Alpha' }] }
const removed = []
const rootMenu = menuLabels(rootEntry, menuState, removed)
const rootDelete = rootMenu.find((item) => item.id === 'delete-workspace')
const rootActions = rootMenu.filter((item) => item && !item.separator)
check(
  'menu-root-delete-workspace',
  Boolean(rootDelete) && rootDelete.label === '删除工作区',
  rootMenu.map((item) => item.label),
)
check(
  'menu-root-delete-before-properties',
  rootActions.indexOf(rootDelete) === rootActions.length - 2,
  rootActions.map((item) => item.label),
)
check(
  'menu-entry-excludes-refresh',
  !rootActions.some((item) => item.label === 'refresh' || item.label === '刷新'),
  rootActions.map((item) => item.label),
)
rootDelete.onClick()
check('menu-root-delete-calls-existing-action', removed.length === 1 && removed[0].id === 'ws-a', removed)
for (const [name, entry] of [
  ['normal-folder', { path: 'D:\\Other', name: 'Other', dir: true }],
  ['workspace-child', { path: 'D:\\WorkSpaces\\Alpha\\nested', name: 'nested', dir: true }],
  ['workspace-file', { path: 'D:\\WorkSpaces\\Alpha\\a.txt', name: 'a.txt', dir: false }],
]) {
  const removedHere = []
  const items = menuLabels(entry, menuState, removedHere)
  check(
    'menu-no-delete-workspace-' + name,
    !items.some((item) => item.id === 'delete-workspace'),
    items.map((item) => item.label),
  )
}
{
  const removedHere = []
  const items = menuLabels({ path: 'd:/WORKSPACES/alpha/', name: 'Alpha', dir: true }, menuState, removedHere)
  check(
    'menu-delete-workspace-normalized-path',
    items.some((item) => item.id === 'delete-workspace'),
    items.map((item) => item.label),
  )
}

/* ------------------------------------------------- sameWorkspaceProjection -- */
{
  const baseState = {
    workspaces: [{ id: 'w1', path: 'D:\\Desk\\A', title: 'A', sessionIds: ['s1'] }],
    archivedIds: ['s-old'],
    pinnedIds: ['s1'],
  }
  check(
    'same-projection-equal',
    sameWorkspaceProjection(
      baseState,
      [{ id: 'w1', path: 'D:\\Desk\\A', title: 'A', sessionIds: ['s1'] }],
      ['s-old'],
      ['s1'],
    ),
  )
  check(
    'same-projection-detects-added-workspace',
    !sameWorkspaceProjection(
      baseState,
      [
        { id: 'w1', path: 'D:\\Desk\\A', title: 'A', sessionIds: ['s1'] },
        { id: 'w2', path: 'D:\\Desk\\B', title: 'B', sessionIds: [] },
      ],
      ['s-old'],
      ['s1'],
    ),
  )
  check(
    'same-projection-detects-renamed-workspace',
    !sameWorkspaceProjection(
      baseState,
      [{ id: 'w1', path: 'D:\\Desk\\A', title: 'Renamed', sessionIds: ['s1'] }],
      ['s-old'],
      ['s1'],
    ),
  )
  check(
    'same-projection-detects-pinned-or-archived-change',
    !sameWorkspaceProjection(
      baseState,
      [{ id: 'w1', path: 'D:\\Desk\\A', title: 'A', sessionIds: ['s1'] }],
      ['s-old'],
      [],
    ) &&
      !sameWorkspaceProjection(
        baseState,
        [{ id: 'w1', path: 'D:\\Desk\\A', title: 'A', sessionIds: ['s1'] }],
        [],
        ['s1'],
      ),
  )
}

if (failures.length > 0) {
  console.error('workspace folders smoke: ' + failures.length + ' failed')
  for (const failure of failures) console.error('  FAIL ' + failure)
  process.exit(1)
}
console.log('workspace folders smoke: ' + passed + ' checks passed')
