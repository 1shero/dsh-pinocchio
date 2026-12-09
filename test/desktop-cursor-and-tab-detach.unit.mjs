import assert from 'node:assert/strict'
import { tearOffFileTab } from '../src/files/tabs-state.js'
import { createWindowFrame } from '../src/windows/frame.js'
import { createWindowDrag } from '../src/windows/window-drag.js'
import { createSplitService } from '../src/windows/split.js'
import {
  CORE_DESKTOP_CSS,
  CORE_SHARED_CSS,
  DESKTOP_CSS,
  DROP_CSS,
  LIGHT_THEME_CSS,
  OVERLAYS_CSS,
  PRISM_CSS,
  SHARED_CSS,
  SUPERVISOR_CSS,
  TOASTER_CSS,
  TOAST_CSS,
} from '../src/ui/styles.js'

let passed = 0
function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed += 1
      console.log(`  ok - ${name}`)
    })
}

function h(type, props, ...children) {
  return { type, props: props || {}, children }
}

function walk(node, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const entry of node) walk(entry, out)
    return out
  }
  out.push(node)
  if (node.children) walk(node.children, out)
  return out
}

function createFakeReact() {
  const hookSlots = []
  let idx = 0
  return {
    reset() {
      idx = 0
    },
    api: {
      useState(init) {
        const i = idx++
        if (!(i in hookSlots)) hookSlots[i] = typeof init === 'function' ? init() : init
        return [hookSlots[i], (v) => (hookSlots[i] = typeof v === 'function' ? v(hookSlots[i]) : v)]
      },
      useRef(init) {
        const i = idx++
        if (!(i in hookSlots)) hookSlots[i] = { current: init }
        return hookSlots[i]
      },
      useEffect() {},
      useLayoutEffect() {},
      useCallback(fn) {
        return fn
      },
      useMemo(fn) {
        return fn()
      },
    },
  }
}

async function run() {
  await test('tearOffFileTab moves tab into new cascaded window and preserves tab state', () => {
    const srcWin = {
      id: 'w1',
      kind: 'folder',
      path: 'D:\\First',
      title: 'First',
      history: ['D:\\First'],
      historyIndex: 0,
      viewMode: 'grid',
      x: 100,
      y: 80,
      w: 720,
      h: 480,
      sidebarExpanded: true,
      listWidths: { name: 260, mtime: 140, size: 90, type: 100 },
      activeTabId: 't1',
      tabs: [
        { id: 't1', kind: 'folder', path: 'D:\\First', title: 'First', history: ['D:\\First'], historyIndex: 0 },
        {
          id: 't2',
          kind: 'folder',
          path: 'D:\\Alpha',
          title: 'Alpha',
          history: ['D:\\Root', 'D:\\Alpha'],
          historyIndex: 1,
          viewMode: 'column',
          sortKey: 'mtime',
          sortDir: 'desc',
          selection: ['D:\\Alpha\\a.txt'],
          columnWidths: { 0: 210 },
        },
      ],
    }

    const res = tearOffFileTab([srcWin], { fromWinId: 'w1', tabId: 't2', newWinId: 'w2', zOrder: 5 })
    assert.equal(res.tornOff, true)
    assert.equal(res.windows.length, 2)
    assert.deepEqual(
      res.windows[0].tabs.map((t) => t.id),
      ['t1'],
      'source window drops the detached tab',
    )
    assert.equal(res.windows[0].activeTabId, 't1')
    assert.equal(res.newWindow.id, 'w2')
    assert.equal(res.newWindow.x, 128, 'new window cascades +28px in X when x omitted')
    assert.equal(res.newWindow.y, 108, 'new window cascades +28px in Y when y omitted')
    assert.equal(res.newWindow.viewMode, 'column')
    assert.equal(res.newWindow.sortKey, 'mtime')
    assert.equal(res.newWindow.sortDir, 'desc')
    assert.deepEqual(res.newWindow.history, ['D:\\Root', 'D:\\Alpha'])
    assert.equal(res.newWindow.historyIndex, 1)
    assert.deepEqual(res.newWindow.selection, ['D:\\Alpha\\a.txt'])
    assert.deepEqual(res.newWindow.columnWidths, { 0: 210 })
    assert.equal(res.newWindow.sidebarExpanded, true)
    assert.deepEqual(res.newWindow.listWidths, { name: 260, mtime: 140, size: 90, type: 100 })

    const singleRes = tearOffFileTab([res.windows[0]], { fromWinId: 'w1', tabId: 't1', newWinId: 'w3' })
    assert.equal(singleRes.tornOff, false, 'single-tab window refuses tearOffFileTab')
    assert.equal(singleRes.newWindow, null)
  })

  await test('WindowFrame file tab menu detaches without coords and closes old tab via tearOffTab', () => {
    const fake = createFakeReact()
    const menus = []
    const tornOff = []
    const openedWindows = []
    const win = {
      id: 'w1',
      kind: 'folder',
      path: 'D:\\Alpha',
      title: 'Alpha',
      parent: 'D:\\',
      x: 20,
      y: 30,
      w: 640,
      h: 440,
      activeTabId: 't1',
      tabs: [
        { id: 't1', kind: 'folder', path: 'D:\\Alpha', title: 'Alpha', history: ['D:\\Alpha'], historyIndex: 0 },
        { id: 't2', kind: 'folder', path: 'D:\\Beta', title: 'Beta', history: ['D:\\Beta'], historyIndex: 0 },
      ],
      entries: [],
      history: ['D:\\Alpha'],
      historyIndex: 0,
    }
    const frame = createWindowFrame({
      h,
      React: fake.api,
      getState: () => ({ focusId: 'w1', wmTheme: 'glass', showHidden: false, selection: [], info: {} }),
      patch: (next) => {
        if (next && next.menu) menus.push(next.menu)
      },
      patchWindow: () => {},
      patchWindowAi: () => {},
      runtime: {
        stateWindow: () => ({
          panelOrder: ['files'],
          panels: {
            ai: { hidden: true, units: [] },
            files: { hidden: false, units: [{}] },
            preview: { hidden: true, units: [] },
          },
        }),
        layoutOf: () => ({ order: ['files'], widths: { files: 640 }, panelMin: { files: 280 }, aiUnits: [] }),
        unitsOfWindow: () => [],
        activeUnitOf: () => null,
      },
      panelActions: { togglePanel: () => {} },
      windowById: () => win,
      t: (k) => k,
      bodyNodes: new Map(),
      inputNodes: new Map(),
      scrollMemory: new Map(),
      textCommands: { textFieldOf: () => null, textMenuItems: () => [] },
      loadTrash: () => {},
      menus: {
        openEntry: () => {},
        entryMenuItems: () => [],
        blankMenuItems: () => [],
        openDirectoryInFileManager: () => {},
        openTerminalHere: () => {},
      },
      bringToFront: () => {},
      drag: { blocked: () => false, isEmpty: () => true, hideTip: () => {}, clearTarget: () => {} },
      windowDrag: { onHeadDown: () => {}, onGripDown: () => {} },
      aiOptions: {
        modelMenuItems: () => [],
        effortMenuItems: () => [],
        permissionMenuItems: () => [],
        modelLabelOf: () => 'Model',
        effortLabelOf: () => '',
        permissionLabelOf: () => 'Default',
        effectiveModelValue: () => '',
      },
      canStep: () => false,
      stepHistory: () => {},
      jumpHistoryIndex: () => {},
      navigateWindow: () => {},
      openWindow: (p) => openedWindows.push(p),
      tabActions: {
        openTab: () => {},
        closeTab: () => {},
        closeOtherTabs: () => {},
        tearOffTab: (winId, tabId, x, y) => tornOff.push({ winId, tabId, x, y }),
        switchTab: () => {},
      },
      loadWindow: () => {},
      togglePreview: () => {},
      toggleMaximize: () => {},
      closeWindow: () => {},
      trashBody: { TrashBody: () => null },
      aiUnitView: { AiUnitView: () => null },
      startSplit: { startPanelSplit: () => {}, startUnitSplit: () => {} },
      marquee: { start: () => {}, consumeSuppressedClick: () => false },
      mutations: { commitRename: async () => {}, trashSelection: () => {} },
      selection: { getSelection: () => [], clearSelection: () => {} },
      entryItem: { EntryItem: () => null },
      fileList: { ListView: () => null, sortEntries: (l) => l, sortOptions: [] },
      previewPanel: { PreviewPanel: () => null, isPreviewWrapped: () => false },
      sessionTabs: { SessionTabs: () => null },
      icons: {},
      references: { add: () => {} },
      viewState: {},
      setTip: () => {},
      setWindowInput: () => {},
      submitWindowInput: () => {},
      copyText: () => Promise.resolve(true),
    })

    fake.reset()
    const tree = frame.WindowFrame({ win })
    const tabNode = walk(tree).find((n) => n.props && n.props['data-fm-file-tab'] === 't2')
    assert.ok(tabNode, 'renders target tab t2')
    tabNode.props.onContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 200, clientY: 40 })
    const item = menus.at(-1).items.find((i) => i.id === 'file-tab.open-new-window')
    assert.equal(item.label, '在新窗口打开')
    assert.equal(item.disabled, false)
    item.onClick()
    assert.deepEqual(tornOff, [{ winId: 'w1', tabId: 't2', x: undefined, y: undefined }])
    assert.deepEqual(openedWindows, [])
  })

  await test('desktop CSS eliminates crosshair move, normalizes chrome cursors, and preserves link/pan/resize semantics', () => {
    const bundles = [
      ['CORE_SHARED_CSS', CORE_SHARED_CSS],
      ['CORE_DESKTOP_CSS', CORE_DESKTOP_CSS],
      ['OVERLAYS_CSS', OVERLAYS_CSS],
      ['LIGHT_THEME_CSS', LIGHT_THEME_CSS],
      ['PRISM_CSS', PRISM_CSS],
      ['TOASTER_CSS', TOASTER_CSS],
      ['SUPERVISOR_CSS', SUPERVISOR_CSS],
      ['TOAST_CSS', TOAST_CSS],
      ['DROP_CSS', DROP_CSS],
    ]
    const allCss = [SHARED_CSS, DESKTOP_CSS, LIGHT_THEME_CSS, TOAST_CSS, DROP_CSS].join('\n')

    for (const [name, css] of bundles) {
      assert.equal(/cursor\s*:\s*move\b/.test(css), false, `${name} must not use cursor:move`)
    }

    const pointerWhitelist = new Set([
      '.fm-ai-tool-web-link',
      '.fm-ai-link,.fm-ai-file-link',
      '.fm-ai-file-mention',
      '.gazette-cite-sup',
      '.gazette-ref-link',
    ])
    for (const [name, css] of bundles) {
      for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        const selector = match[1].replace(/^[\s}]+/, '').trim()
        const body = match[2]
        if (/cursor\s*:\s*pointer\b/.test(body)) {
          assert.ok(
            pointerWhitelist.has(selector),
            `${name} has unwhitelisted cursor:pointer rule on selector: ${selector}`,
          )
        }
      }
    }

    assert.ok(allCss.includes('.fm-drag-shield{position:fixed;inset:0;z-index:2147483647;cursor:default;'))
    assert.ok(/\.fm-win-head\{[^}]*cursor:default/.test(allCss), 'main window titlebar keeps default cursor')
    assert.ok(/\.fm-sidechat-head\{[^}]*cursor:default/.test(allCss), 'sidechat titlebar keeps default cursor')
    assert.ok(/\.fm-sidechat-bubble-head\{cursor:default;/.test(allCss), 'sidechat bubble header keeps default cursor')
    assert.ok(/\.fm-upstream-head\{[^}]*cursor:default/.test(allCss), 'upstream float titlebar keeps default cursor')
    assert.ok(allCss.includes('.fm-ws-head-drag{cursor:default}'), 'workspace dock titlebar keeps default cursor')
    assert.ok(
      allCss.includes('.fm-ws-dragging .fm-ws-head-drag{cursor:default}'),
      'dragging workspace dock keeps default cursor',
    )
    assert.ok(/\.fm-panel-toggle\{[^}]*cursor:default/.test(allCss), 'panel toggle button keeps default cursor')
    assert.ok(/\.fm-wm-list-col-wrap\{[^}]*cursor:default/.test(allCss), 'WM column wrap keeps default cursor')
    assert.ok(allCss.includes('.fm-toaster-float-head{cursor:default;'), 'toaster float head keeps default cursor')

    // Preserved functional cursors
    assert.ok(/\.fm-upstream-board\{[^}]*cursor:grab/.test(allCss), 'upstream board canvas keeps grab cursor')
    assert.ok(allCss.includes('.fm-upstream-board:active{cursor:grabbing}'), 'upstream board active pan keeps grabbing')
    assert.ok(
      allCss.includes('.fm-dock-zone.is-sort-mode .fm-dock-tile{cursor:grab;'),
      'dock sort-mode tile keeps grab cursor',
    )
    assert.ok(/\.fm-ed-divider\{[^}]*cursor:grab/.test(allCss), 'phase divider handle keeps grab cursor')
    assert.ok(allCss.includes('.fm-grip-se{right:0;bottom:0;cursor:nwse-resize}'))
    assert.ok(allCss.includes('.fm-grip-e{right:0;top:10px;bottom:14px;width:6px;height:auto;cursor:col-resize}'))
    assert.ok(/\.fm-unit-split\{[^}]*cursor:col-resize/.test(allCss))
  })

  await test('window resize grips and splitters pass directional resize cursors to drag shield while titlebar drag uses default', () => {
    const prevWin = globalThis.window
    const shieldCalls = []
    const winListeners = new Map()
    globalThis.window = {
      addEventListener(type, fn) {
        if (!winListeners.has(type)) winListeners.set(type, new Set())
        winListeners.get(type).add(fn)
      },
      removeEventListener(type, fn) {
        const set = winListeners.get(type)
        if (set) set.delete(fn)
      },
      innerWidth: 1280,
      innerHeight: 800,
    }

    try {
      const fakeRect = { left: 10, top: 10, width: 640, height: 480 }
      const fakePanel = {
        style: {},
        getBoundingClientRect: () => ({ width: 320, height: 440 }),
      }
      const fakeFrame = {
        style: {},
        getBoundingClientRect: () => fakeRect,
        querySelector: () => fakePanel,
        querySelectorAll: () => [],
      }
      const win = { id: 'w1', x: 10, y: 10, w: 640, h: 480, maximized: false }
      const drag = createWindowDrag({
        patchWindow: () => {},
        bringToFront: () => {},
        shield: { show: (c) => shieldCalls.push(['show', c]), hide: () => shieldCalls.push(['hide']) },
        runtime: {
          layoutOf: () => ({
            order: ['files'],
            widths: { files: 640 },
            panelMin: { ai: 320, files: 280, preview: 260 },
            aiUnits: [],
          }),
        },
        panelActions: { commitWindowMove: () => {}, commitWindowResize: () => {} },
        windowById: () => win,
      })

      const target = { closest: (sel) => (sel === '.fm-win' ? fakeFrame : null), setPointerCapture() {} }
      drag.onHeadDown(
        {
          button: 0,
          clientX: 50,
          clientY: 20,
          pointerId: 1,
          target,
          currentTarget: target,
          preventDefault() {},
          stopPropagation() {},
        },
        win,
      )
      assert.deepEqual(
        shieldCalls.at(-1),
        ['show', undefined],
        'titlebar move does not override shield cursor with crosshair',
      )
      for (const fn of Array.from(winListeners.get('pointerup') || [])) fn({ pointerId: 1 })

      for (const [corner, expected] of [
        ['se', 'nwse-resize'],
        ['ne', 'nesw-resize'],
        ['n', 'ns-resize'],
        ['e', 'col-resize'],
      ]) {
        drag.onGripDown(
          { button: 0, clientX: 100, clientY: 100, pointerId: 2, currentTarget: target, stopPropagation() {} },
          win,
          corner,
        )
        assert.deepEqual(shieldCalls.at(-1), ['show', expected], `${corner} grip passes ${expected} to shield`)
        for (const fn of Array.from(winListeners.get('pointerup') || [])) fn({ pointerId: 2 })
      }

      const split = createSplitService({
        windowById: () => win,
        patchWindow: () => {},
        shield: { show: (c) => shieldCalls.push(['split-show', c]), hide: () => shieldCalls.push(['split-hide']) },
        runtime: {
          layoutOf: () => ({
            order: ['ai', 'files'],
            widths: { ai: 320, files: 320 },
            panelMin: { ai: 320, files: 280 },
            aiUnits: [{ id: 'u1' }, { id: 'u2' }],
          }),
        },
        panelActions: { commitPanelSplit: () => null, commitUnitSplit: () => null },
      })
      split.startPanelSplit(
        { button: 0, clientX: 320, currentTarget: target, preventDefault() {}, stopPropagation() {} },
        'w1',
        'ai',
        'files',
      )
      assert.deepEqual(shieldCalls.at(-1), ['split-show', 'col-resize'])
      for (const fn of Array.from(winListeners.get('pointerup') || [])) fn({})

      split.startUnitSplit(
        { button: 0, clientX: 200, currentTarget: target, preventDefault() {}, stopPropagation() {} },
        'w1',
        'u1',
        'u2',
      )
      assert.deepEqual(shieldCalls.at(-1), ['split-show', 'col-resize'])
      for (const fn of Array.from(winListeners.get('pointerup') || [])) fn({})
    } finally {
      globalThis.window = prevWin
    }
  })

  console.log(`\nPASS desktop-cursor-and-tab-detach: ${passed} cases`)
}

run().catch((err) => {
  console.error(err)
  process.exit(1)
})
