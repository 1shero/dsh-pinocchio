import assert from 'node:assert/strict'
import { samePath } from '../src/core/paths.js'
import { computeVirtualSlice } from '../src/files/virtual-window.js'
import { matchesSearchTypeFilter } from '../src/files/keyboard-nav.js'
import { fileTypeLabel } from '../src/files/file-info.js'
import {
  moveFileTabBetweenWindows,
  projectActiveTabToWindow,
  sanitizePersistedTabs,
  tearOffFileTab,
} from '../src/files/tabs-state.js'
import { snapshotWindow } from '../src/desktop/desktop-cache.js'
import { isPathExpanded, stepListTreeKey } from '../src/files/list-tree.js'
import { remapHistory, stepHistoryWithSkip } from '../src/nav-history.js'
import { splitPathBreadcrumbs } from '../src/files/breadcrumbs.js'
import { normalizeSidebarPathKey } from '../src/files/sidebar-prefs.js'
import { computeBatchRenamePlan } from '../src/files/batch-rename.js'
import { createDragService } from '../src/files/drag.js'
import { createClipboard } from '../src/files/clipboard.js'
import { createFileOpRunner } from '../src/files/file-op-runner.js'
import { createIconPipeline } from '../src/files/icons.js'

let passed = 0
function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed += 1
      console.log(`  ok - ${name}`)
    })
}

async function run() {
  await test('prototype property filenames do not falsely match search filters or type labels', () => {
    assert.equal(matchesSearchTypeFilter({ name: 'foo.toString', dir: false }, 'doc'), false)
    assert.equal(matchesSearchTypeFilter({ name: 'foo.constructor', dir: false }, 'code'), false)
    assert.equal(matchesSearchTypeFilter({ name: 'foo.__proto__', dir: false }, 'img'), false)
    assert.equal(fileTypeLabel({ name: 'evil.toString', dir: false }), 'TOSTRING 文件')
    assert.equal(fileTypeLabel({ name: 'evil.valueOf', dir: false }), 'VALUEOF 文件')
  })

  await test('computeVirtualSlice clamps scrollTop when entry list shrinks', () => {
    const slice = computeVirtualSlice({
      totalCount: 150,
      viewMode: 'list',
      scrollTop: 50000,
      viewportHeight: 360,
      cols: 1,
    })
    assert.equal(slice.virtualized, true)
    assert.ok(slice.startIndex < 150, `startIndex (${slice.startIndex}) must stay within totalCount`)
    assert.ok(slice.endIndex === 150)
  })

  await test('tabs-state isolates search/preview transients, shifts history tail, blocks trash moves, preserves listWidths', () => {
    const hist = Array.from({ length: 205 }, (_, i) => `C:\\dir\\step-${i}`)
    const trimmed = sanitizePersistedTabs([{ id: 't1', path: hist[204], history: hist, historyIndex: 202 }])
    assert.equal(trimmed[0].history.length, 200)
    assert.equal(trimmed[0].history[0], 'C:\\dir\\step-5')
    assert.equal(trimmed[0].historyIndex, 197)

    const projected = projectActiveTabToWindow({
      id: 'w1',
      searchQuery: 'stale',
      searchRecursive: true,
      searchType: 'doc',
      searchResults: [{ path: 'x' }],
      prismOpen: true,
      previewData: { kind: 'text' },
      tabs: [{ id: 't1', path: 'C:\\dest', selection: [] }],
      activeTabId: 't1',
    })
    assert.equal(projected.searchQuery, '')
    assert.equal(projected.searchRecursive, false)
    assert.equal(projected.searchType, 'all')
    assert.equal(projected.searchResults, null)
    assert.equal(projected.prismOpen, false)
    assert.equal(projected.previewData, null)

    const blockedTrashMove = moveFileTabBetweenWindows(
      [
        { id: 'w1', kind: 'trash', path: '', tabs: [{ id: 't1', path: '' }], activeTabId: 't1' },
        { id: 'w2', kind: 'folder', path: 'C:\\a', tabs: [{ id: 't2', path: 'C:\\a' }], activeTabId: 't2' },
      ],
      { fromWinId: 'w1', tabId: 't1', toWinId: 'w2' },
    )
    assert.equal(blockedTrashMove.moved, false)

    const torn = tearOffFileTab(
      [
        {
          id: 'w1',
          kind: 'folder',
          path: 'C:\\a',
          listWidths: { name: 280 },
          tabs: [
            { id: 't1', kind: 'folder', path: 'C:\\a' },
            { id: 't2', kind: 'folder', path: 'C:\\b' },
          ],
          activeTabId: 't1',
        },
      ],
      { fromWinId: 'w1', tabId: 't2', newWinId: 'w2' },
    )
    assert.equal(torn.tornOff, true)
    assert.equal(torn.newWindow.listWidths.name, 280)

    const snap = snapshotWindow({
      id: 'w1',
      kind: 'folder',
      path: 'C:\\live-updated',
      title: 'live-updated',
      tabs: [{ id: 't1', kind: 'folder', path: 'C:\\stale-tab', title: 'stale-tab' }],
      activeTabId: 't1',
    })
    assert.equal(snap.tabs[0].path, 'C:\\live-updated')
  })

  await test('list-tree preserves "/" root and matches focused paths case-insensitively', () => {
    assert.equal(isPathExpanded(['/'], '/'), true)
    const rows = [
      { entry: { path: 'C:\\Work\\Docs', name: 'Docs', dir: true }, depth: 0, expanded: false, parentPath: '' },
    ]
    const step = stepListTreeKey(rows, 'c:/work/docs', 'ArrowRight')
    assert.deepEqual(step, { action: 'expand', path: 'C:\\Work\\Docs' })
  })

  await test('nav-history remaps longest-prefix single-pass and stops cleanly when pruneHistory makes no progress', async () => {
    const mapped = remapHistory(['C:\\a\\file.txt', 'C:\\b\\other.txt'], 1, [
      { from: 'C:\\a', to: 'C:\\b' },
      { from: 'C:\\b', to: 'C:\\c' },
    ])
    assert.deepEqual(mapped.history, ['C:\\b\\file.txt', 'C:\\c\\other.txt'])

    const res = await stepHistoryWithSkip({
      history: ['C:\\one', 'C:\\two'],
      index: 1,
      delta: -1,
      probe: async () => ({ ok: false, missing: true }),
    })
    assert.equal(res.status, 'none')
  })

  await test('breadcrumbs and sidebar-prefs normalize extended Windows, UNC, and POSIX roots', () => {
    const uncExtended = splitPathBreadcrumbs('\\\\?\\UNC\\server\\share\\sub/dir')
    assert.deepEqual(
      uncExtended.map((s) => s.path),
      ['\\\\server\\share', '\\\\server\\share\\sub', '\\\\server\\share\\sub\\dir'],
    )
    const posixSlash = splitPathBreadcrumbs('//host/vol/sub')
    assert.equal(posixSlash[0].path, '\\\\host\\vol')
    const driveExtended = splitPathBreadcrumbs('\\\\?\\C:\\Users\\Alice')
    assert.equal(driveExtended[0].path, 'C:\\')
    assert.equal(driveExtended[2].path, 'C:\\Users\\Alice')
    const driveRelative = splitPathBreadcrumbs('C:foo')
    assert.equal(driveRelative.length, 1)

    assert.equal(normalizeSidebarPathKey('/'), '\\')
    assert.equal(normalizeSidebarPathKey('\\\\Server\\Share\\'), '\\\\server\\share')
  })

  await test('batch-rename rejects Windows reserved device names, trailing dots/spaces, and cross-dir siblings', () => {
    const reserved = computeBatchRenamePlan([{ path: 'C:\\dir\\a.txt', name: 'a.txt', dir: false }], [], {
      mode: 'replace',
      find: 'a',
      replace: 'CON',
    })
    assert.equal(reserved.valid, false)
    assert.ok(reserved.items[0].error.includes('保留'))

    const trailingDot = computeBatchRenamePlan([{ path: 'C:\\dir\\a', name: 'a', dir: true }], [], {
      mode: 'add',
      text: '.',
      position: 'after',
      includeExt: true,
    })
    assert.equal(trailingDot.valid, false)
  })

  await test('drag blocks self/descendant folder drops, allows same-dir Ctrl-copy, and clipboard handles copy/case', () => {
    const drops = []
    const clipboard = {
      dropPathsOn(paths, destination, mode) {
        drops.push({ paths, destination, mode })
      },
    }
    let state = {
      focusId: 'w1',
      windows: [{ id: 'w1', kind: 'folder', path: 'C:\\Root', selection: ['C:\\Root\\Sub', 'C:\\Root\\file.txt'] }],
    }
    const drag = createDragService({
      getState: () => state,
      samePath,
      dirName: (p) => String(p).replace(/[\\/][^\\/]+$/, ''),
      clipboard,
    })
    drag.start({ clientX: 25, clientY: 35, ctrlKey: false }, 'w1')
    assert.deepEqual(drag.getLastClientPos(), { x: 25, y: 35 })
    assert.equal(drag.blocked('C:\\Root\\Sub\\Deep'), true)
    assert.equal(drag.blocked('C:\\Root', { copy: false }), true)
    assert.equal(drag.blocked('C:\\Other', { copy: false }), false)
    drag.dispose()

    // Single file copied into same directory should pass through
    state = {
      focusId: 'w1',
      windows: [{ id: 'w1', kind: 'folder', path: 'C:\\Root', selection: ['C:\\Root\\file.txt'] }],
    }
    drag.start({ clientX: 10, clientY: 20 }, 'w1')
    assert.equal(drag.blocked('C:\\Root', { copy: true }), false)
    const dropped = drag.dropInto('C:\\Root', { ctrlKey: true })
    assert.equal(dropped, true)
    assert.equal(drops[0].mode, 'copy')
    drag.dispose()
  })

  await test('clipboard notifies mutations on copy and detects case-insensitive name collisions', async () => {
    let mutatedCount = 0
    const dialogs = []
    const clip = createClipboard({
      getState: () => ({ dialog: null, focusId: 'desktop', desktopSelection: [], windows: [] }),
      patch: (upd) => {
        if (upd.dialog) dialogs.push(upd.dialog)
      },
      rpc: async () => ({ done: [{ source: 'C:\\a\\Item.txt', destination: 'C:\\b\\Item.txt' }], failed: [] }),
      t: (k) => k,
      setTip: () => {},
      describeError: (e) => String(e),
      baseName: (p) => String(p).split(/[\\/]/).pop(),
      dirName: (p) => String(p).replace(/[\\/][^\\/]+$/, ''),
      samePath,
      refreshPath: () => {},
      onFilesMutated: () => {
        mutatedCount += 1
      },
      entriesIn: () => [{ name: 'item.txt', path: 'C:\\b\\item.txt' }],
      pasteTarget: () => 'C:\\b',
    })
    clip.dropPathsOn(['C:\\a\\Item.txt'], 'C:\\b', 'copy')
    assert.equal(dialogs.length, 1)
    assert.equal(dialogs[0].kind, 'conflict')
    await clip.runPaste('C:\\b', ['C:\\a\\Item.txt'], 'copy', 'rename')
    assert.equal(mutatedCount, 1)
  })

  await test('fileOpRunner cancels real job when placeholder was cancelled before RPC returned', async () => {
    let cancelledJobId = ''
    let state = { info: { fileOps: true }, fileOps: [] }
    let releaseStart = null
    const runner = createFileOpRunner({
      getState: () => state,
      patch: (u) => {
        state = Object.assign({}, state, u)
      },
      rpc: async (action, params) => {
        if (action === 'fileOpStart') {
          await new Promise((r) => {
            releaseStart = r
          })
          return { jobId: 'real-99', status: 'running' }
        }
        if (action === 'fileOpCancel') {
          cancelledJobId = params.jobId
          return { ok: true }
        }
        if (action === 'fileOpStatus') {
          return { jobId: 'real-99', status: 'cancelled' }
        }
        return {}
      },
      pollIntervalMs: 10,
      showDelayMs: 0,
    })
    const runPromise = runner.run({ kind: 'paste', sources: ['a'] }, { showDelayMs: 0 })
    await new Promise((r) => setTimeout(r, 10))
    const placeholder = state.fileOps.find((j) => String(j.jobId).startsWith('fop-local-'))
    assert.ok(placeholder)
    await runner.cancel(placeholder.jobId)
    releaseStart()
    const result = await runPromise
    assert.equal(result.status, 'cancelled')
    assert.equal(cancelledJobId, 'real-99')
    runner.dispose()
  })

  await test('createIconPipeline fetches shell icons & thumbnails cleanly without ReferenceError', async () => {
    const prevDoc = globalThis.document
    const prevStorage = globalThis.localStorage
    const store = new Map()
    const makeEl = (tag) => ({
      tagName: String(tag || 'DIV').toUpperCase(),
      isConnected: true,
      dataset: {},
      children: [],
      firstElementChild: null,
      textContent: 'fallback',
      appendChild(child) {
        this.children.push(child)
        this.firstElementChild = this.children[0] || null
      },
    })
    globalThis.document = { createElement: (tag) => makeEl(tag) }
    globalThis.localStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
    }
    try {
      const rpcCalls = []
      const state = { info: { thumbs: true, shellIcons: true }, tip: '' }
      const pipeline = createIconPipeline({
        getState: () => state,
        imageExt: ['png', 'jpg'],
        rpc: async (action, payload) => {
          rpcCalls.push({ action, payload })
          if (action === 'iconBatch') {
            const icons = {}
            for (const p of payload.paths || []) {
              if (String(p).includes('__fm_icon_probe__')) continue
              icons[p] = { mime: 'image/png', bytes: 'AQID' }
            }
            return { icons }
          }
          if (action === 'thumbSmall') return { mime: 'image/jpeg', bytes: 'BAUG' }
          if (action === 'icon') return { mime: 'image/png', bytes: 'BwgJ' }
          return {}
        },
      })

      const pdfNode = makeEl('span')
      const exeNode = makeEl('span')
      const pngNode = makeEl('span')
      const chipNode = makeEl('span')

      pipeline.attachIcon(pdfNode, { path: 'D:\\docs\\report.pdf', name: 'report.pdf', dir: false })
      pipeline.attachIcon(exeNode, { path: 'D:\\apps\\tool.exe', name: 'tool.exe', dir: false })
      pipeline.attachIcon(pngNode, { path: 'D:\\pics\\photo.png', name: 'photo.png', dir: false })
      pipeline.paintChipIcon(chipNode, { path: 'D:\\docs\\other.pdf', name: 'other.pdf' })

      await new Promise((r) => setTimeout(r, 40))

      assert.equal(pdfNode.children.length, 1)
      assert.equal(pdfNode.children[0].tagName, 'IMG')
      assert.equal(pdfNode.children[0].src, 'data:image/png;base64,AQID')
      assert.equal(exeNode.children.length, 1)
      assert.equal(exeNode.children[0].src, 'data:image/png;base64,AQID')
      assert.equal(pngNode.children.length, 1)
      assert.equal(pngNode.children[0].src, 'data:image/jpeg;base64,BAUG')
      assert.equal(chipNode.children.length, 1)
      assert.equal(chipNode.children[0].className, 'fm-chip-icon')
      const savedExt = JSON.parse(store.get('dsh-file-manager.ext-icons-v3') || '{}')
      assert.equal(savedExt.pdf, 'data:image/png;base64,AQID')
      assert.equal(savedExt.exe, undefined, 'per-file .exe icon is not shared via extIcons')
      assert.ok(rpcCalls.some((c) => c.action === 'thumbSmall'))
    } finally {
      globalThis.document = prevDoc
      globalThis.localStorage = prevStorage
    }
  })

  console.log(`file-panel-client-fixes.unit: ${passed} passed`)
}

run().catch((err) => {
  console.error(err)
  process.exit(1)
})
