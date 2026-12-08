// Unit tests for macOS P1 desktop & file-manager upgrades:
//   1. Host roots (downloads/documents), directory summary preview, and fs.watch dir-watch service.
//   2. Pure keyboard navigation, type-ahead, dotfile/search/type filtering, virtual-window math,
//      breadcrumbs & Finder sidebar location builder.
//   3. PreviewPanel folder summary & multi-selection summary rendering.
//   4. ContextMenu keyboard navigation, shortcut kbd hints & glass styles.
//   5. Compact 64x76 macOS Grid styles, unified PingFang-first font stack, 1px glass splitter,
//      soft frosted-white pill, active/inactive window hierarchy, and EntryItem icon-box hit structure.
import { strict as assert } from 'node:assert'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

let passed = 0
let failed = 0
const tests = []
function test(name, fn) {
  tests.push({ name, fn })
}

function h(type, props, ...children) {
  return {
    type,
    props: props || {},
    children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
  }
}

function walk(node, out = []) {
  if (!node || typeof node !== 'object') return out
  out.push(node)
  if (Array.isArray(node.children)) {
    for (const child of node.children) walk(child, out)
  }
  return out
}

function createFakeReact() {
  const states = []
  let idx = 0
  return {
    reset() {
      idx = 0
    },
    api: {
      Fragment: 'fragment',
      useState(init) {
        const slot = idx++
        if (states.length <= slot) states[slot] = typeof init === 'function' ? init() : init
        return [
          states[slot],
          (val) => {
            states[slot] = typeof val === 'function' ? val(states[slot]) : val
          },
        ]
      },
      useRef(init) {
        const slot = idx++
        if (states.length <= slot) states[slot] = { current: init }
        return states[slot]
      },
      useEffect() {},
      useLayoutEffect() {},
      useMemo(fn) {
        return fn()
      },
    },
  }
}

// ===========================================================================
// 1. Host: roots(), previewDirectorySummary(), and createDirWatchService()
// ===========================================================================

test('P1-host: roots() exposes downloads and documents fields alongside home/desktop/drives', async () => {
  const core = await import('../lib/core.js')
  const env = core.roots()
  assert.equal(typeof env.home, 'string')
  assert.equal(typeof env.desktop, 'string')
  assert.equal(typeof env.downloads, 'string')
  assert.equal(typeof env.documents, 'string')
  assert.ok(Array.isArray(env.drives))
})

test('P1-host: previewDirectorySummary returns bounded folder summary with natural-sorted children', async () => {
  const core = await import('../lib/core.js')
  assert.equal(typeof core.previewDirectorySummary, 'function', 'previewDirectorySummary must be exported')
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'fm-p1-dirsum-'))
  try {
    await mkdir(path.join(tmp, 'sub-b'))
    await mkdir(path.join(tmp, 'sub-a'))
    await writeFile(path.join(tmp, 'file-10.txt'), '0123456789', 'utf8')
    await writeFile(path.join(tmp, 'file-2.txt'), 'hello', 'utf8')
    const sum = await core.previewDirectorySummary(tmp, { childLimit: 3 })
    assert.equal(sum.kind, 'dir')
    assert.equal(sum.dirCount, 2)
    assert.equal(sum.fileCount, 2)
    assert.equal(sum.totalBytes, 15)
    assert.equal(sum.children.length, 3)
    assert.deepEqual(
      sum.children.map((c) => c.name),
      ['sub-a', 'sub-b', 'file-2.txt'],
    )
    assert.equal(sum.hasMoreChildren, true)
  } finally {
    await rm(tmp, { recursive: true, force: true })
  }
})

test('P1-host: dir-watch service tracks directory changes, bumps revisions, and prunes unused watchers', async () => {
  const { createDirWatchService } = await import('../lib/dir-watch.js')
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'fm-p1-watch-'))
  const service = createDirWatchService({ debounceMs: 40 })
  try {
    const initial = service.poll([tmp], {})
    assert.equal(typeof initial.revisions[tmp], 'number')
    assert.deepEqual(initial.changed, [])
    assert.equal(service.watchedCount(), 1)

    await writeFile(path.join(tmp, 'created.txt'), 'hi', 'utf8')
    // Wait briefly for fs.watch + debounce
    let changed = []
    for (let attempt = 0; attempt < 20; attempt += 1) {
      await new Promise((r) => setTimeout(r, 40))
      const polled = service.poll([tmp], initial.revisions)
      if (polled.changed.length > 0) {
        changed = polled.changed
        break
      }
    }
    assert.ok(changed.includes(tmp), 'expected watcher to report modified directory')

    // Polling with an empty active list prunes unused watchers
    service.poll([], {})
    assert.equal(service.watchedCount(), 0)
  } finally {
    service.dispose()
    await rm(tmp, { recursive: true, force: true })
  }
})

// ===========================================================================
// 2. Pure client helpers: keyboard-nav, virtual-window, breadcrumbs
// ===========================================================================

test('P1-nav: compact 64x76 grid column math yields 5 cols at 357px and 5 cols at 362px (with 128px toaster)', async () => {
  const nav = await import('../src/files/keyboard-nav.js')
  assert.equal(nav.WINDOW_GRID_CELL_W, 64)
  assert.equal(nav.WINDOW_GRID_CELL_H, 76)
  assert.equal(nav.computeGridColumns(357), 5)
  assert.equal(nav.computeGridColumns(362), 5)
  assert.equal(nav.computeGridColumns(290), 4)
  assert.equal(nav.computeGridColumns(490), 7)
})

test('P1-nav: arrow keys, Shift range selection, type-ahead, and hidden/search/type filtering', async () => {
  const nav = await import('../src/files/keyboard-nav.js')
  const entries = [
    { name: 'src', path: 'D:\\p\\src', dir: true },
    { name: 'test', path: 'D:\\p\\test', dir: true },
    { name: '.env', path: 'D:\\p\\.env', dir: false },
    { name: 'app.js', path: 'D:\\p\\app.js', dir: false },
    { name: 'guide.md', path: 'D:\\p\\guide.md', dir: false },
    { name: 'logo.png', path: 'D:\\p\\logo.png', dir: false },
  ]

  // Hidden files filtered by default, visible when showHidden=true
  const visibleDefault = nav.filterWindowEntries(entries, { showHidden: false })
  assert.equal(visibleDefault.length, 5)
  assert.equal(nav.filterWindowEntries(entries, { showHidden: true }).length, 6)

  // Type filter + query
  assert.deepEqual(
    nav.filterWindowEntries(entries, { showHidden: true, query: '', typeFilter: 'img' }).map((e) => e.name),
    ['logo.png'],
  )
  assert.deepEqual(
    nav.filterWindowEntries(entries, { showHidden: true, query: 'gu', typeFilter: 'doc' }).map((e) => e.name),
    ['guide.md'],
  )

  // Arrow navigation in 3-col grid
  const down = nav.resolveArrowNavigation({
    key: 'ArrowDown',
    entries: visibleDefault,
    selection: ['D:\\p\\src'],
    anchor: 'D:\\p\\src',
    cols: 3,
    shiftKey: false,
  })
  assert.deepEqual(down.selection, ['D:\\p\\guide.md'])

  // Shift+ArrowRight extends range from anchor
  const shiftRight = nav.resolveArrowNavigation({
    key: 'ArrowRight',
    entries: visibleDefault,
    selection: ['D:\\p\\src'],
    anchor: 'D:\\p\\src',
    cols: 3,
    shiftKey: true,
  })
  assert.deepEqual(shiftRight.selection, ['D:\\p\\src', 'D:\\p\\test'])

  // Type-ahead prefers prefix over substring
  const match = nav.findTypeaheadMatch(visibleDefault, 'ap')
  assert.equal(match && match.name, 'app.js')
})

test('P1-virtual: virtual-window skips <=120 items and slices 2,000 items with exact height & scroll target', async () => {
  const virt = await import('../src/files/virtual-window.js')
  const small = virt.computeVirtualSlice({
    totalCount: 50,
    viewMode: 'grid',
    scrollTop: 0,
    viewportHeight: 400,
    cols: 5,
  })
  assert.equal(small.virtualized, false)
  assert.equal(small.startIndex, 0)
  assert.equal(small.endIndex, 50)

  const big = virt.computeVirtualSlice({
    totalCount: 2000,
    viewMode: 'grid',
    scrollTop: 810,
    viewportHeight: 400,
    cols: 5,
  })
  assert.equal(big.virtualized, true)
  assert.equal(big.totalRows, 400)
  assert.equal(big.totalHeight, 400 * (76 + 5))
  assert.ok(big.startIndex > 0 && big.endIndex < 2000)
  assert.ok(big.endIndex - big.startIndex < 90, 'only viewport + overscan rows mounted')
  const targetTop = virt.scrollTopForIndex({
    index: 500,
    viewMode: 'grid',
    cols: 5,
    scrollTop: 0,
    viewportHeight: 400,
  })
  assert.ok(targetTop > 0, 'scrolls down to bring index 500 into view')
})

test('P1-breadcrumbs: splits Windows/UNC/POSIX paths and builds deduplicated Finder sidebar sections', async () => {
  const bc = await import('../src/files/breadcrumbs.js')
  assert.deepEqual(bc.splitPathBreadcrumbs('D:\\workspace\\packages\\dsh-pinocchio'), [
    { label: 'D:', path: 'D:\\' },
    { label: 'workspace', path: 'D:\\workspace' },
    { label: 'packages', path: 'D:\\workspace\\packages' },
    { label: 'dsh-pinocchio', path: 'D:\\workspace\\packages\\dsh-pinocchio' },
  ])
  assert.deepEqual(bc.splitPathBreadcrumbs('C:\\'), [{ label: 'C:', path: 'C:\\' }])

  const sections = bc.buildSidebarSections(
    {
      desktop: 'C:\\Users\\demo\\Desktop',
      home: 'C:\\Users\\demo',
      downloads: 'C:\\Users\\demo\\Downloads',
      documents: 'C:\\Users\\demo\\Documents',
      drives: [
        { name: 'C:', path: 'C:\\' },
        { name: 'D:', path: 'D:\\' },
      ],
    },
    [{ id: 'ws1', title: 'workspace', path: 'D:\\workspace' }],
  )
  assert.equal(sections.length, 3)
  assert.equal(sections[0].id, 'favorites')
  assert.equal(sections[1].id, 'workspaces')
  assert.equal(sections[2].id, 'drives')
  assert.equal(sections[1].items[0].path, 'D:\\workspace')
})

// ===========================================================================
// 3. PreviewPanel: Folder Summary & Multi-Selection Summary
// ===========================================================================

test('P1-preview: PreviewPanel renders rich Folder Summary card for kind=dir and Multi Summary for kind=multi', async () => {
  const { createPreviewPanel } = await import('../src/preview/panel.js')
  const fake = createFakeReact()
  const openedFolders = []
  const panel = createPreviewPanel({
    h,
    React: fake.api,
    getState: () => ({
      info: { preview: true, ai: true },
      settings: { preview: { rawPdf: false } },
      workspaces: [{ id: 'ws1', path: 'D:\\workspace' }],
    }),
    previewActions: {
      togglePdfViewer: async () => {},
      toggleRawPdfDefault: async () => {},
      toggleOfficeViewer: async () => {},
    },
    markdownProvider: { renderMarkdown: () => [], renderCode: () => null },
    patchWindow: () => {},
    onOpenFolderInWindow: (winId, dirPath) => openedFolders.push({ winId, dirPath }),
  })

  const win = {
    id: 'w1',
    path: 'D:\\',
    previewOn: true,
    previewPath: 'D:\\workspace',
    previewData: {
      kind: 'dir',
      name: 'workspace',
      path: 'D:\\workspace',
      mtime: Date.now(),
      dirCount: 3,
      fileCount: 5,
      totalBytes: 4096,
      children: [
        { name: 'packages', dir: true, size: 0 },
        { name: 'README.md', dir: false, size: 1200 },
      ],
      hasMoreChildren: false,
    },
  }
  fake.reset()
  const nodes = walk({ children: panel.PreviewPanel({ win }) })
  const sumCard = nodes.find((n) => n.props && n.props['data-fm-folder-summary'] === '1')
  assert.ok(sumCard, 'folder summary card must render for kind=dir')
  const openBtn = nodes.find((n) => n.props && n.props['data-fm-folder-sum-open'] === '1')
  assert.ok(openBtn, 'folder summary must include open-folder button')
  openBtn.props.onClick({ stopPropagation() {} })
  assert.deepEqual(openedFolders, [{ winId: 'w1', dirPath: 'D:\\workspace' }])

  // Multi-selection summary
  const multiWin = {
    id: 'w1',
    path: 'D:\\workspace',
    previewOn: true,
    previewPath: '',
    previewData: { kind: 'multi', count: 3, fileCount: 2, dirCount: 1, totalBytes: 2048 },
  }
  fake.reset()
  const multiNodes = walk({ children: panel.PreviewPanel({ win: multiWin }) })
  assert.ok(
    multiNodes.find((n) => n.props && n.props['data-fm-multi-summary'] === '1'),
    'multi-selection summary card must render for kind=multi',
  )
})

// ===========================================================================
// 4. ContextMenu: kbd hints, keyboard nav, glass compatibility
// ===========================================================================

test('P1-menu: context menu registry propagates kbd hints and ContextMenu renders .fm-menu-kbd', async () => {
  const { createContextMenuRegistry } = await import('../src/ui/context-menu.js')
  const { createDialogComponents } = await import('../src/ui/dialogs.js')
  const reg = createContextMenuRegistry({ getState: () => ({}), patch: () => {} })
  reg.register({
    id: 'test.open',
    group: 'primary',
    order: 10,
    targets: ['file'],
    surfaces: ['files-panel'],
    label: '打开',
    kbd: '↵',
    execute: () => {},
  })
  const resolved = reg.resolve({
    target: { kind: 'file', entry: { path: 'D:\\a.txt', name: 'a.txt', dir: false } },
    surface: { kind: 'files-panel', windowId: 'w1' },
    selection: { mode: 'single', count: 1, items: ['D:\\a.txt'] },
    capabilities: { ai: true, preview: true },
  })
  assert.equal(resolved[0].kbd, '↵')

  const fake = createFakeReact()
  const dialogs = createDialogComponents({ h, React: fake.api, patch: () => {}, t: (k) => k, clipboard: {} })
  fake.reset()
  const tree = dialogs.ContextMenu({ menu: { x: 20, y: 20 }, actions: resolved })
  const kbdEl = walk(tree).find((n) => n.props && n.props.className === 'fm-menu-kbd')
  assert.ok(kbdEl, 'ContextMenu must render .fm-menu-kbd shortcut hint')
  assert.equal(kbdEl.children[0], '↵')
})

// ===========================================================================
// 5. Styles & EntryItem: fonts, 1px glass splitter, 64x76 grid, frosted pill, icon-box
// ===========================================================================

test('P1-styles: unified PingFang-first font stack, 1px glass splitter, 64x76 grid, frosted pill & glass menu', async () => {
  const { CORE_SHARED_CSS, DESKTOP_CSS } = await import('../src/ui/styles-core.js')
  // Unified font stack on .fm-root & .fm-win
  assert.ok(DESKTOP_CSS.includes('"PingFang SC"'), '.fm-root must include PingFang SC in unified font stack')
  assert.ok(DESKTOP_CSS.includes('"HarmonyOS Sans SC"'), '.fm-root must include HarmonyOS Sans SC fallback')
  assert.ok(CORE_SHARED_CSS.includes('"HarmonyOS Sans SC"'), '.fm-win must share unified font stack')
  // 1px sleek splitter visual line via ::before while preserving 4px contract
  assert.ok(CORE_SHARED_CSS.includes('.fm-split::before'), '1px visual hairline on .fm-split::before')
  // Zoomable compact window grid (symmetric minmax tracks centered across full pane width)
  assert.ok(
    CORE_SHARED_CSS.includes('repeat(auto-fill,minmax(var(--fm-cell-w,76px),1fr))') &&
      CORE_SHARED_CSS.includes('justify-items:center'),
    'window grid uses symmetric zoomable minmax tracks centered across full pane width',
  )
  assert.ok(CORE_SHARED_CSS.includes('grid-auto-rows:var(--fm-cell-h,86px)'), 'window grid uses zoomable row height')
  // Frosted white pill selection & inactive surface dimming
  assert.ok(CORE_SHARED_CSS.includes('.fm-icon-box'), 'grid items use dedicated .fm-icon-box')
  assert.ok(CORE_SHARED_CSS.includes('rgba(255,255,255,.24)'), 'soft frosted-white filename pill')
  assert.ok(CORE_SHARED_CSS.includes('.fm-win.is-inactive-surface'), 'inactive window visual dimming')
  // Glass menu & sidebar popover compatibility
  assert.ok(CORE_SHARED_CSS.includes('.fm-root[data-fm-theme="glass"] .fm-menu'), 'context menu supports glass theme')
  assert.ok(CORE_SHARED_CSS.includes('.fm-loc-pop'), 'quick-location dropdown popover styled')
})

test('P1-grid: Grid EntryItem renders .fm-icon-box and binds hit interaction on icon/name rather than empty cell padding', async () => {
  const { createEntryItem } = await import('../src/files/entry-item.js')
  const { EntryItem } = createEntryItem({
    h,
    getState: () => ({ wmTheme: 'glass', clipboard: null, workspaces: [] }),
    patch: () => {},
    icons: { attachIcon: () => {} },
    glyphFor: () => '📄',
    selection: { getSelection: () => [], ensureSelected: () => {} },
    drag: { blocked: () => false, isEmpty: () => true, start: () => {}, setTarget: () => {}, clearTarget: () => {} },
    mutations: { commitRename: () => {}, cancelRename: () => {} },
  })
  const node = EntryItem({
    entry: { name: 'notes.md', path: 'D:\\notes.md', dir: false },
    surfaceId: 'w1',
    selected: true,
    onSelect: () => {},
    onOpen: () => {},
    onMenu: () => {},
  })
  const all = walk(node)
  const iconBox = all.find((n) => n.props && String(n.props.className || '').includes('fm-icon-box'))
  const nameEl = all.find((n) => n.props && String(n.props.className || '').includes('fm-name'))
  assert.ok(iconBox, 'Grid EntryItem must wrap glyph in .fm-icon-box')
  assert.ok(nameEl, 'Grid EntryItem must render .fm-name')
  assert.equal(typeof iconBox.props.onPointerDown, 'function', 'icon-box owns pointerdown hit')
  assert.equal(typeof nameEl.props.onPointerDown, 'function', 'name pill owns pointerdown hit')
})

for (const { name, fn } of tests) {
  try {
    await fn()
    passed += 1
  } catch (error) {
    failed += 1
    console.error('  FAIL ' + name + ': ' + (error && error.message ? error.message : String(error)))
  }
}

console.log(`[macos-p1-features] ${passed} passed, ${failed} failed`)
if (failed > 0) process.exit(1)
