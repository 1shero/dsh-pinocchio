// Unit & contract tests for macOS P2-A Desktop Shell & Window Management.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const tests = []
function test(name, fn) {
  tests.push({ name, fn })
}

function createMemoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(String(k), String(v)),
    removeItem: (k) => map.delete(k),
  }
}

// ===========================================================================
// Task 1: Core Appearance State & Host Cache / Trash RPCs
// ===========================================================================

test('T1-appearance: dark/light/system, reduced-motion, persist-windows & Rec.709 brightness', async () => {
  const mod = await import('../src/core/appearance-state.js')
  assert.equal(mod.resolveEffectiveAppearance('dark', true), 'dark')
  assert.equal(mod.resolveEffectiveAppearance('light', false), 'light')
  assert.equal(mod.resolveEffectiveAppearance('system', true), 'light')
  assert.equal(mod.resolveEffectiveAppearance('system', false), 'dark')
  assert.equal(mod.sanitizeAppearanceMode('bogus'), 'dark')

  assert.equal(mod.resolveReducedMotion('auto', true), true)
  assert.equal(mod.resolveReducedMotion('auto', false), false)
  assert.equal(mod.resolveReducedMotion('off', true), false)
  assert.equal(mod.resolveReducedMotion('on', false), true)

  const storage = createMemoryStorage()
  assert.equal(mod.loadAppearanceMode(storage), 'dark')
  mod.saveAppearanceMode(storage, 'light')
  assert.equal(mod.loadAppearanceMode(storage), 'light')

  assert.equal(mod.loadReducedMotionMode(storage), 'auto')
  mod.saveReducedMotionMode(storage, 'on')
  assert.equal(mod.loadReducedMotionMode(storage), 'on')

  assert.equal(mod.loadPersistWindows(storage), true)
  mod.savePersistWindows(storage, false)
  assert.equal(mod.loadPersistWindows(storage), false)

  assert.equal(mod.isBrightRgb(235, 240, 248, 0), true)
  assert.equal(mod.isBrightRgb(235, 240, 248, 55), false)
  assert.equal(mod.isBrightRgb(22, 35, 58, 0), false)
})

test('T1-cache: getCacheStats & clearAllCache only touch disposable cache categories', async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'fm-p2a-cache-'))
  const prevEnv = process.env.FM_CACHE_DIR
  process.env.FM_CACHE_DIR = tmpDir
  try {
    const cacheMod = await import('../lib/cache.js')
    cacheMod.configureCache('')
    await fsp.mkdir(path.join(tmpDir, 'pic'), { recursive: true })
    await fsp.mkdir(path.join(tmpDir, 'thumb'), { recursive: true })
    await fsp.writeFile(path.join(tmpDir, 'pic', 'a.png'), Buffer.alloc(1200, 1))
    await fsp.writeFile(path.join(tmpDir, 'thumb', 'b.jpg'), Buffer.alloc(800, 2))
    await fsp.writeFile(path.join(tmpDir, 'keep-me.txt'), 'safe', 'utf8')

    const stats = await cacheMod.getCacheStats()
    assert.equal(stats.bytes, 2000)
    assert.equal(stats.files, 2)
    assert.equal(stats.categories.pic.bytes, 1200)
    assert.equal(stats.categories.thumb.bytes, 800)

    const cleared = await cacheMod.clearAllCache()
    assert.equal(cleared.clearedBytes, 2000)
    assert.equal(cleared.clearedFiles, 2)
    assert.equal(fs.existsSync(path.join(tmpDir, 'pic')), false)
    assert.equal(fs.existsSync(path.join(tmpDir, 'thumb')), false)
    assert.equal(fs.existsSync(path.join(tmpDir, 'keep-me.txt')), true)

    const after = await cacheMod.getCacheStats()
    assert.equal(after.bytes, 0)
    assert.equal(after.files, 0)
  } finally {
    if (prevEnv === undefined) delete process.env.FM_CACHE_DIR
    else process.env.FM_CACHE_DIR = prevEnv
    await fsp.rm(tmpDir, { recursive: true, force: true })
  }
})

test('T1-actions: cacheStats & cacheClear registered in action-catalog and index.js', async () => {
  const catalog = await import('../lib/action-catalog.js')
  assert.equal(catalog.hasAction('cacheStats'), true)
  assert.equal(catalog.hasAction('cacheClear'), true)
  const indexSrc = await fsp.readFile(new URL('../index.js', import.meta.url), 'utf8')
  assert.ok(indexSrc.includes("case 'cacheStats':"))
  assert.ok(indexSrc.includes("case 'cacheClear':"))
  assert.ok(indexSrc.includes('trashHasItems'))
})

// ===========================================================================
// Task 2: styles-core.js Domain Split + Lazy theme-light & ui-overlays Chunks
// ===========================================================================

test('T2-styles-split: styles-core is modularized and excludes light theme and heavy overlays', async () => {
  const core = await import('../src/ui/styles-core.js')
  const light = await import('../src/ui/styles-light.js')
  const overlays = await import('../src/ui/styles-overlays.js')
  const barrel = await import('../src/ui/styles.js')

  const coreSrc = await fsp.readFile(new URL('../src/ui/styles-core.js', import.meta.url), 'utf8')
  assert.ok(coreSrc.length < 8000, 'styles-core.js should be a slim assembler under 8 KB, got ' + coreSrc.length)

  // Eager CSS must not contain Light Mode or Control Center popover rules
  assert.equal(core.CORE_SHARED_CSS.includes('data-fm-appearance="light"'), false)
  assert.equal(core.DESKTOP_CSS.includes('data-fm-appearance="light"'), false)
  assert.equal(core.DESKTOP_CSS.includes('.fm-cc-pop{'), false)
  assert.equal(core.DESKTOP_CSS.includes('.fm-nc-col{'), false)

  // Lazy Light Theme covers Solid + airy Glass + Workspace Manager (.fm-wm)
  assert.ok(light.LIGHT_THEME_CSS.includes('data-fm-appearance="light"'))
  assert.ok(light.LIGHT_THEME_CSS.includes('#f2f3f7'))
  assert.ok(light.LIGHT_THEME_CSS.includes('blur(36px)'))
  assert.ok(light.LIGHT_THEME_CSS.includes('rgba(255,255,255,.22)'))
  assert.ok(light.LIGHT_THEME_CSS.includes('.fm-wm'))

  // Lazy Overlays covers NC drawer, Balance modals, Wallpaper panel & Control Center
  assert.ok(overlays.OVERLAYS_CSS.includes('.fm-nc-col{'))
  assert.ok(overlays.OVERLAYS_CSS.includes('.fm-cc-pop{'))
  assert.ok(overlays.OVERLAYS_CSS.includes('.fm-wall'))
  assert.ok(overlays.OVERLAYS_CSS.includes('.fm-bal'))

  // Compatibility barrel re-exports all split styles for existing tests
  assert.ok(barrel.DESKTOP_CSS.includes(overlays.OVERLAYS_CSS.slice(0, 60)))
  assert.equal(barrel.LIGHT_THEME_CSS, light.LIGHT_THEME_CSS)
  assert.equal(barrel.OVERLAYS_CSS, overlays.OVERLAYS_CSS)

  // Eager desktop & shared CSS include P2-A 32px topbar, min-tray, snap preview, narrow overlays, stacks, no-pill bright wall & reduced-motion
  assert.ok(/\.fm-topbar\{[^}]*height:32px/.test(core.DESKTOP_CSS), '32px slim topbar')
  assert.ok(core.DESKTOP_CSS.includes('.fm-min-tray{'))
  assert.ok(core.DESKTOP_CSS.includes('.fm-snap-preview{'))
  assert.ok(core.CORE_SHARED_CSS.includes('.fm-sidebar.is-overlay{'))
  assert.ok(core.CORE_SHARED_CSS.includes('.fm-toaster-rail.is-overlay{'))
  assert.ok(core.DESKTOP_CSS.includes('.fm-stack-pile{'))
  assert.ok(core.DESKTOP_CSS.includes('.fm-stack-open-head{'))
  assert.ok(core.DESKTOP_CSS.includes('data-fm-bright-wall="1"'))
  assert.ok(core.CORE_SHARED_CSS.includes('prefers-reduced-motion:reduce'))
  assert.ok(core.CORE_SHARED_CSS.includes('data-fm-reduced-motion="1"'))
})

test('T2-chunks: theme-light and ui-overlays registered across build, routes and chunk-loader', async () => {
  const { CHUNK_NAMES: routeChunks } = await import('../lib/http-routes.js')
  const { CHUNK_NAMES: clientChunks } = await import('../src/core/chunk-loader.js')
  const buildSrc = await fsp.readFile(new URL('../build.mjs', import.meta.url), 'utf8')
  for (const name of ['theme-light', 'ui-overlays']) {
    assert.ok(routeChunks.includes(name), 'http-routes includes ' + name)
    assert.ok(clientChunks.includes(name), 'chunk-loader includes ' + name)
    assert.ok(buildSrc.includes(`name: '${name}'`), 'build.mjs includes ' + name)
  }
})

// ===========================================================================
// Task 3: Unified Monochrome Linear SVG Chrome Icons & Trash Icon Upgrade
// ===========================================================================

function fakeH(type, props, ...children) {
  return {
    type,
    props: props || {},
    children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
  }
}
function walkNodes(node, out = []) {
  if (!node || typeof node !== 'object') return out
  if (typeof node.type === 'function') {
    const rendered = node.type(Object.assign({}, node.props, { children: node.children }))
    return walkNodes(rendered, out)
  }
  out.push(node)
  if (Array.isArray(node.children)) for (const c of node.children) walkNodes(c, out)
  return out
}

test('T3-chrome-icons: empty vs full Trash SVG (no badge), drives SVG, and window/topbar SVG set', async () => {
  const icons = await import('../src/ui/chrome-icons.js')
  const emptyTrash = icons.trashSvg(fakeH, { full: false })
  const fullTrash = icons.trashSvg(fakeH, { full: true })
  assert.equal(emptyTrash.type, 'svg')
  assert.equal(fullTrash.type, 'svg')
  assert.equal(emptyTrash.props['data-fm-trash-state'], 'empty')
  assert.equal(fullTrash.props['data-fm-trash-state'], 'full')
  assert.notEqual(JSON.stringify(emptyTrash), JSON.stringify(fullTrash))
  assert.equal(icons.driveSvg(fakeH).type, 'svg')
  assert.equal(icons.folderMiniSvg(fakeH, { accent: true }).type, 'svg')
  assert.equal(icons.controlCenterSvg(fakeH).type, 'svg')
  assert.equal(icons.workspaceManagerSvg(fakeH).type, 'svg')
  assert.equal(icons.windowMinimizeSvg(fakeH).type, 'svg')
  assert.equal(icons.windowMaximizeSvg(fakeH).type, 'svg')
  assert.equal(icons.windowRestoreSvg(fakeH).type, 'svg')
  assert.equal(icons.windowCloseSvg(fakeH).type, 'svg')
  assert.equal(icons.exitDesktopSvg(fakeH).type, 'svg')
  assert.equal(icons.brandLogoSvg(fakeH).type, 'svg')
  assert.equal(icons.chatMiniSvg(fakeH).type, 'svg')
  assert.equal(icons.fileTypeMiniSvg(fakeH, 'images').type, 'svg')
  assert.equal(icons.stackChevronSvg(fakeH).type, 'svg')
})

test('T3-trash-rows: TrashBody renders monochrome SVG file/folder/workspace/session icons without emoji', async () => {
  const { createTrashBody } = await import('../src/ui/trash.js')
  const fakeReact = {
    useRef: (init) => ({ current: init }),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
  }
  const trashApi = createTrashBody({
    h: fakeH,
    React: fakeReact,
    getState: () => ({
      trashedWorkspaces: [{ path: 'D:\\ws-old', title: 'OldWS' }],
      trashedSessions: [{ sessionId: 's1', title: 'Chat1', workspaceTitle: 'OldWS' }],
    }),
    getDeletedWorkspaces: () => [{ path: 'D:\\ws-old', title: 'OldWS' }],
    baseName: (p) =>
      String(p || '')
        .split(/[\\/]/)
        .pop() || '',
    patch: () => {},
    t: (k) => k,
    loadTrash: () => {},
    restoreTrashItem: () => {},
    deleteTrashItems: () => {},
    emptyTrash: () => {},
    drag: { isEmpty: () => true },
    mutations: {},
  })
  const tree = trashApi.TrashBody({
    win: {
      id: 'w-trash',
      kind: 'trash',
      entries: [
        { id: 'f1', name: 'banner.png', dir: false, originalPath: 'D:\\Desktop\\banner.png' },
        { id: 'd1', name: 'temp-dir', dir: true, originalPath: 'D:\\Downloads\\temp-dir' },
      ],
    },
  })
  const serialized = JSON.stringify(tree)
  assert.equal(serialized.includes('📁'), false, 'Trash rows must not render folder emoji')
  assert.equal(serialized.includes('📄'), false, 'Trash rows must not render file emoji')
  const rows = walkNodes(tree).filter((n) => n.props && n.props['data-fm-trash-row'])
  assert.equal(rows.length, 2)
  assert.ok(
    walkNodes(rows[0]).some((n) => n.type === 'svg'),
    'File row renders SVG icon',
  )
  assert.ok(
    walkNodes(rows[1]).some((n) => n.type === 'svg'),
    'Folder row renders SVG icon',
  )
})

// ===========================================================================
// Task 4: Window Tiling Geometry, Proportional Tiled Squeeze & Unsnap Drag
// ===========================================================================

test('T4-tiling: generous L-shaped quarter corners, integer bounds & zero-jump unsnap', async () => {
  const tiling = await import('../src/windows/window-tiling.js')
  const rect = { left: 0, top: 32, width: 1440, height: 860 }

  // Quarter-screen L-shaped zones trigger from side edge OR top/bottom edge
  assert.equal(tiling.detectSnapZone(10, 32 + 80, rect), 'tl')
  assert.equal(tiling.detectSnapZone(120, 32 + 10, rect), 'tl')
  assert.equal(tiling.detectSnapZone(1425, 32 + 80, rect), 'tr')
  assert.equal(tiling.detectSnapZone(1320, 32 + 10, rect), 'tr')
  assert.equal(tiling.detectSnapZone(10, 32 + 760, rect), 'bl')
  assert.equal(tiling.detectSnapZone(120, 32 + 840, rect), 'bl')
  assert.equal(tiling.detectSnapZone(1425, 32 + 760, rect), 'br')
  assert.equal(tiling.detectSnapZone(1320, 32 + 840, rect), 'br')

  // Half-screen and Maximize in middle stretches
  assert.equal(tiling.detectSnapZone(10, 32 + 430, rect), 'left')
  assert.equal(tiling.detectSnapZone(1425, 32 + 430, rect), 'right')
  assert.equal(tiling.detectSnapZone(720, 32 + 10, rect), 'top')
  assert.equal(tiling.detectSnapZone(720, 32 + 430, rect), null)

  // All 7 zones yield exact integer pixel dimensions
  for (const zone of tiling.TILE_ZONES) {
    const b = tiling.computeTileBounds(zone, { width: 1441.7, height: 861.3 })
    assert.ok(b && b.w > 0 && b.h > 0, 'valid bounds for ' + zone)
    assert.equal(Number.isInteger(b.x), true)
    assert.equal(Number.isInteger(b.y), true)
    assert.equal(Number.isInteger(b.w), true)
    assert.equal(Number.isInteger(b.h), true)
  }

  // Unsnap restores original pre-tile dimensions centered horizontally under cursor
  const unsnapped = tiling.computeUnsnapBounds(
    { x: 8, y: 8, w: 710, h: 844, restore: { x: 180, y: 60, w: 620, h: 420 } },
    500,
    60,
    rect,
  )
  assert.equal(unsnapped.w, 620)
  assert.equal(unsnapped.h, 420)
  assert.equal(unsnapped.x, 190)
  assert.equal(unsnapped.y, 12)
})

test('T4-RF3-tiled-squeeze: 3rd panel in tiled window locks bounds & proportionally squeezes to exact room', async () => {
  const { planPanelToggle, solvePanelWidths, PANEL_SPLITTER } = await import('../src/windows/panel-layout.js')
  // Build a canonical window state with AI + Files visible and Preview hidden
  const winState = {
    windowId: 'w1',
    baseWidth: 760,
    panelOrder: ['ai', 'files', 'preview'],
    panels: {
      ai: {
        hidden: false,
        width: 340,
        preferredWidth: 420,
        lastWidth: 420,
        minWidth: 320,
        units: [{ id: 'u1', kind: 'ai', width: 340, lastWidth: 420, minWidth: 320, widthShare: 1, hidden: false }],
      },
      files: {
        hidden: false,
        width: 336,
        preferredWidth: 420,
        lastWidth: 420,
        minWidth: 280,
        units: [{ id: 'f1', kind: 'files', width: 336, lastWidth: 420, minWidth: 280, widthShare: 1, hidden: false }],
      },
      preview: {
        hidden: true,
        width: 0,
        preferredWidth: 610,
        lastWidth: 610,
        minWidth: 0,
        units: [{ id: 'p1', kind: 'preview', width: 0, lastWidth: 610, minWidth: 260, widthShare: 0, hidden: true }],
      },
    },
  }

  // Half-screen tiled window at w = 680 (< 320 + 280 + 260 + 8 = 868!)
  const tiledGeo = { x: 8, y: 8, w: 680, h: 840, maximized: false, tile: 'left', sizeEpoch: 1 }
  const plan = planPanelToggle(winState, tiledGeo, 'preview', { canvasWidth: 1440, borderX: 2 })
  assert.equal(plan.ok, true)
  assert.equal(plan.geometryChanged, false, 'tiled window must never break out of snapped width')
  assert.equal(plan.geometry.w, 680)
  assert.equal(plan.layout.overflow, 0)
  assert.equal(plan.layout.widths.ai + plan.layout.widths.files + plan.layout.widths.preview + PANEL_SPLITTER * 2, 680)
  assert.ok(plan.layout.widths.ai >= 120 && plan.layout.widths.files >= 120 && plan.layout.widths.preview >= 120)
  assert.equal(Number.isInteger(plan.layout.widths.ai), true)
  assert.equal(Number.isInteger(plan.layout.widths.files), true)
  assert.equal(Number.isInteger(plan.layout.widths.preview), true)

  // Floating window keeps original overflow/UNIT_MIN_WIDTH contract untouched
  const solvedFloat = solvePanelWidths(plan.windowState, 680)
  assert.ok(solvedFloat.overflow > 0, 'unconstrained solvePanelWidths keeps UNIT_MIN_WIDTH floor')
})

// ===========================================================================
// Task 5: Minimize Lifecycle, Narrow Overlay Rails & Cross-Refresh Persistence
// ===========================================================================

test('T5-RF2-stack: topStackedWindow & Ctrl+W skip minimized windows', async () => {
  const { topStackedWindow, resolveCloseWindowShortcut } = await import('../src/windows/window-stack.js')
  const w1 = { id: 'w1', zOrder: 1, minimized: false }
  const w2 = { id: 'w2', zOrder: 5, minimized: true }
  assert.equal(topStackedWindow([w1, w2]).id, 'w1')
  assert.equal(topStackedWindow([w2]), null)
  assert.equal(topStackedWindow([w1, w2], { includeMinimized: true }).id, 'w2')

  const ctrlW = { ctrlKey: true, metaKey: false, shiftKey: false, altKey: false, key: 'w' }
  assert.equal(resolveCloseWindowShortcut(ctrlW, { focusId: 'w2', windows: [w1, w2] }), null)
  assert.equal(resolveCloseWindowShortcut(ctrlW, { focusId: 'w1', windows: [w1, w2] }), 'w1')
})

test('T5-RF1-RF2-cache: persistence whitelist, off-screen clamp & cold-start lazy minimized reload', async () => {
  const cache = await import('../src/desktop/desktop-cache.js')
  const snap = cache.captureDesktopSnapshot(
    {
      focusId: 'w1',
      desktop: { path: 'D:\\Desktop' },
      windows: [
        {
          id: 'w1',
          kind: 'folder',
          path: 'D:\\Work',
          title: 'Work',
          x: 2400,
          y: 1200,
          w: 700,
          h: 500,
          minimized: false,
          tile: 'left',
          sidebarExpanded: true,
          entries: [{ name: 'secret-not-cached.txt' }],
          previewData: { text: 'huge' },
          input: 'draft',
        },
        {
          id: 'w2',
          kind: 'folder',
          path: 'D:\\Docs',
          title: 'Docs',
          x: 100,
          y: 80,
          w: 600,
          h: 420,
          minimized: true,
          tile: null,
          sidebarExpanded: false,
        },
      ],
    },
    {
      panelSummaries: {
        w1: {
          order: ['ai', 'files', 'preview'],
          hidden: { ai: false, files: false, preview: true },
          widths: { ai: 340, files: 336, preview: 610 },
        },
      },
    },
  )

  const w1Snap = snap.windows.find((w) => w.id === 'w1')
  assert.equal(w1Snap.tile, 'left')
  assert.equal(w1Snap.sidebarExpanded, true)
  assert.equal(w1Snap.minimized, false)
  assert.equal(w1Snap.panelSummary.hidden.ai, false)
  assert.equal('entries' in w1Snap, false)
  assert.equal('previewData' in w1Snap, false)
  assert.equal('input' in w1Snap, false)

  // RF-1: clamp off-screen persisted bounds into smaller post-refresh viewport
  const clamped = cache.clampWindowToCanvas(w1Snap, { width: 1280, height: 720 })
  assert.ok(clamped.x >= 0 && clamped.x + clamped.w <= 1280)
  assert.ok(clamped.y >= 0 && clamped.y + clamped.h <= 720)
  assert.equal(Number.isInteger(clamped.x) && Number.isInteger(clamped.w), true)

  // RF-2: cold-start restore skips eager reload for minimized windows
  const restored = cache.restoreDesktopState({ windows: [], focusId: 'desktop' }, snap, {
    skipMinimizedReload: true,
    canvasRect: { width: 1280, height: 720 },
  })
  assert.equal(restored.windows.length, 2)
  assert.deepEqual(
    restored.reload.map((r) => r.id),
    ['w1'],
    'only non-minimized windows should eagerly reload on cold start',
  )
  const restoredW2 = restored.windows.find((w) => w.id === 'w2')
  assert.equal(restoredW2.minimized, true)
  assert.equal(restoredW2.entries, null)
})

test('T5-RF3-narrow-rails: auto-collapse only on entering <380px; manual open uses floating overlay', async () => {
  const { FILES_NARROW_THRESHOLD, evaluateNarrowRailTransition } = await import('../src/windows/window-tiling.js')
  assert.equal(FILES_NARROW_THRESHOLD, 380)

  // Wide -> Narrow triggers one-shot auto-collapse
  const entering = evaluateNarrowRailTransition(false, 350)
  assert.equal(entering.isNarrow, true)
  assert.equal(entering.shouldAutoCollapse, true)
  assert.equal(entering.overlayMode, true)

  // Already narrow -> stays narrow, does NOT force-collapse manual toggles!
  const stayingNarrow = evaluateNarrowRailTransition(true, 340)
  assert.equal(stayingNarrow.isNarrow, true)
  assert.equal(stayingNarrow.shouldAutoCollapse, false)
  assert.equal(stayingNarrow.overlayMode, true)

  // Widening back above threshold exits overlay mode cleanly
  const widened = evaluateNarrowRailTransition(true, 440)
  assert.equal(widened.isNarrow, false)
  assert.equal(widened.shouldAutoCollapse, false)
  assert.equal(widened.overlayMode, false)
})

// ===========================================================================
// Task 6: 32px Slim Topbar, Minimize Capsules, Clock NC, Control Center & RF-4
// ===========================================================================

test('T6-control-center: renders all locked controls and invokes callbacks including closeDesktop', async () => {
  const { createControlCenter } = await import('../src/desktop/control-center.js')
  let exited = 0
  let appearancePicked = ''
  let motionToggled = 0
  let cacheCleared = 0
  let layoutCleared = 0
  const cc = createControlCenter({
    h: fakeH,
    React: { useEffect: () => {} },
    onSetAppearance: (m) => {
      appearancePicked = m
    },
    onSetTheme: () => {},
    onSelectWallpaperPreset: () => {},
    onOpenWallpaperPanel: () => {},
    onTogglePersistWindows: () => {},
    onClearWindowLayout: () => {
      layoutCleared += 1
    },
    onRefreshCacheStats: () => {},
    onClearCache: () => {
      cacheCleared += 1
    },
    onToggleReducedMotion: () => {
      motionToggled += 1
    },
    onToggleDebug: () => {},
    closeDesktop: () => {
      exited += 1
    },
  })
  const tree = cc.ControlCenterPopover({
    open: true,
    appearance: 'dark',
    effectiveAppearance: 'dark',
    wmTheme: 'glass',
    wallpaperConfig: { kind: 'preset', preset: 0, dim: 0 },
    brightWallpaper: false,
    persistWindows: true,
    cacheStats: { bytes: 2048 * 1024, files: 12 },
    cacheClearing: false,
    effectiveReducedMotion: false,
    debug: false,
  })
  const text = JSON.stringify(tree)
  for (const label of [
    '外观模式',
    '界面材质',
    '记住上次窗口布局',
    '本地缓存',
    '减弱动态效果',
    '调试日志',
    '退出桌面',
  ]) {
    assert.ok(text.includes(label), 'ControlCenter must render ' + label)
  }
  const nodes = walkNodes(tree)
  const lightBtn = nodes.find((n) => n.type === 'button' && n.props['data-fm-cc-appearance'] === 'light')
  const motionSw = nodes.find((n) => n.type === 'button' && n.props['data-fm-cc-motion'] === '1')
  const clearCacheBtn = nodes.find((n) => n.type === 'button' && n.props['data-fm-cc-clear-cache'] === '1')
  const clearLayoutBtn = nodes.find((n) => n.type === 'button' && n.props['data-fm-cc-clear-layout'] === '1')
  const exitBtn = nodes.find((n) => n.type === 'button' && n.props['data-fm-cc-exit'] === '1')
  assert.ok(lightBtn && motionSw && clearCacheBtn && clearLayoutBtn && exitBtn)
  lightBtn.props.onClick()
  motionSw.props.onClick()
  clearCacheBtn.props.onClick()
  clearLayoutBtn.props.onClick()
  exitBtn.props.onClick()
  assert.equal(appearancePicked, 'light')
  assert.equal(motionToggled, 1)
  assert.equal(cacheCleared, 1)
  assert.equal(layoutCleared, 1)
  assert.equal(exited, 1)
})

test('T6-topbar-clock-and-min-tray: 32px topbar has max 3+N minimize capsules, Control Center & rightmost clock NC', async () => {
  const { createDesktop } = await import('../src/desktop/desktop.js')
  const { createNotificationCenterUi } = await import('../src/desktop/notification-center-drawer.js')
  const fakeReact = {
    useRef: (init) => ({ current: init }),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
  }
  const state = {
    active: true,
    loading: false,
    error: null,
    info: { desktop: 'D:\\Desktop', drives: [{ name: 'C:', path: 'C:\\' }], workspaceManager: true },
    desktop: { path: 'D:\\Desktop', entries: [] },
    windows: [
      { id: 'w1', kind: 'folder', title: 'Alpha', path: 'D:\\Alpha', minimized: true },
      { id: 'w2', kind: 'folder', title: 'Beta', path: 'D:\\Beta', minimized: true },
      { id: 'w3', kind: 'folder', title: 'Gamma', path: 'D:\\Gamma', minimized: true },
      { id: 'w4', kind: 'folder', title: 'Delta', path: 'D:\\Delta', minimized: true },
      { id: 'w5', kind: 'trash', title: '回收站', path: '', minimized: true },
      { id: 'w6', kind: 'folder', title: 'OpenWin', path: 'D:\\OpenWin', minimized: false },
    ],
    workspaces: [],
    wmTheme: 'glass',
    appearance: 'dark',
    effectiveAppearance: 'dark',
    effectiveReducedMotion: true,
    brightWallpaper: true,
    trashHasItems: true,
    persistWindows: true,
    controlCenterOpen: false,
    notifCenterOpen: false,
    snapPreview: { zone: 'left', bounds: { x: 8, y: 8, w: 680, h: 800, label: '左半屏 50% · 680px' } },
  }
  const ncUi = createNotificationCenterUi({
    h: fakeH,
    React: fakeReact,
    getState: () => state,
    patch: () => {},
    t: (k) => k,
    notificationCenter: { dismiss: () => {}, clearAll: () => {} },
    rpc: async () => ({ ok: true }),
    setTip: () => {},
  })
  const desktopApi = createDesktop({
    h: fakeH,
    React: fakeReact,
    useStore: () => state,
    getState: () => state,
    patch: () => {},
    trace: () => {},
    boot: () => {},
    t: (k) => (k === 'trash' ? '回收站' : k === 'close' ? '关闭' : k),
    textCommands: {},
    menus: { blankMenuItems: () => [] },
    WALLPAPERS: 3,
    SHARED_CSS: '',
    DESKTOP_CSS: '',
    TOAST_CSS: '',
    DROP_CSS: '',
    toggleDebug: () => {},
    cycleWallpaper: () => {},
    closeDesktop: () => {},
    openTrashWindow: () => {},
    openWindow: () => {},
    restoreMinimizedWindow: () => {},
    closeWindow: () => {},
    toggleControlCenter: () => {},
    controlCenterUi: { ControlCenterPopover: () => null },
    marquee: { start: () => {}, consumeSuppressedClick: () => false },
    drag: { isEmpty: () => true, subscribe: () => () => {} },
    mutations: {},
    selection: { clearSelection: () => {} },
    entryItem: { EntryItem: () => null },
    windowFrame: { WindowFrame: () => null },
    workspacePanel: { WorkspacePanel: () => null },
    workspaceManager: null,
    toggleWorkspaceManager: () => {},
    toggleWorkspaceManagerTheme: () => {},
    uiDialogs: { DialogHost: () => null, MenuHost: () => null },
    notificationCenterUi: ncUi,
  })
  const tree = desktopApi.Desktop({})
  assert.equal(tree.props['data-fm-appearance'], 'dark')
  assert.equal(tree.props['data-fm-reduced-motion'], '1')
  assert.equal(tree.props['data-fm-bright-wall'], '1')

  const nodes = walkNodes(tree)
  const topbar = nodes.find((n) => n.props && n.props.className === 'fm-topbar')
  assert.ok(topbar)
  const topbarNodes = walkNodes(topbar)

  // Max 3 inline capsules + "+2" overflow button for 5 minimized windows
  const caps = topbarNodes.filter((n) => n.props && n.props['data-fm-min-cap'])
  const more = topbarNodes.find((n) => n.props && n.props['data-fm-min-overflow'] === '1')
  assert.equal(caps.length, 3, 'at most 3 inline minimized capsules')
  assert.ok(more && JSON.stringify(more).includes('+2'), 'overflow pill shows +2')

  // Control center toggle present, standalone Close / Debug / Theme buttons removed from topbar
  assert.ok(topbarNodes.some((n) => n.props && n.props['data-fm-control-center-toggle'] === '1'))
  assert.equal(
    topbarNodes.some((n) => n.props && n.props['data-fm-wm-theme-toggle'] === '1'),
    false,
  )
  const topbarButtons = topbarNodes.filter((n) => n.type === 'button')
  assert.equal(
    topbarButtons.some((b) => JSON.stringify(b.children).includes('"关闭"')),
    false,
  )
  assert.equal(
    topbarButtons.some((b) => JSON.stringify(b.children).includes('"调试"')),
    false,
  )

  // Rightmost button is Clock-integrated Notification Center toggle with live clock text
  const lastBtn = topbarButtons[topbarButtons.length - 1]
  assert.equal(lastBtn.props['data-fm-nc-toggle'], '1')
  assert.ok(/\d{1,2}:\d{2}/.test(JSON.stringify(lastBtn)), 'clock button renders HH:mm time')

  // Drives bar Trash uses full SVG state with NO count badge
  const trashBtn = nodes.find((n) => n.props && n.props['data-fm-trash-btn'] === '1')
  assert.ok(walkNodes(trashBtn).some((n) => n.props && n.props['data-fm-trash-state'] === 'full'))

  // Snap preview overlay renders when snapPreview active
  const snapEl = nodes.find((n) => n.props && String(n.props.className || '').includes('fm-snap-preview'))
  assert.ok(snapEl && String(snapEl.props.className).includes('is-visible'))
})

test('T6-RF4-light-chunk-and-luminance: light CSS mounts/unmounts cleanly and degrades on fetch failure', async () => {
  const { createThemeChunkController, presetWallpaperIsBright } = await import('../src/desktop/wallpaper-luminance.js')
  assert.equal(presetWallpaperIsBright(0, 0), false)

  const mounted = new Map()
  let attempts = 0
  const ctrl = createThemeChunkController({
    loadChunk: async (name) => {
      attempts += 1
      if (attempts === 1) throw new Error('offline')
      return { LIGHT_THEME_CSS: '.light-ok{}' }
    },
    mountChunkStyle: (name, css) => mounted.set(name, css),
    unmountChunkStyle: (name) => mounted.delete(name),
  })

  // First light load fails gracefully without throwing
  const r1 = await ctrl.syncAppearance('light')
  assert.equal(r1.ok, false)
  assert.equal(mounted.has('theme-light'), false)

  // Retry succeeds and mounts
  const r2 = await ctrl.syncAppearance('light')
  assert.equal(r2.ok, true)
  assert.equal(mounted.get('theme-light'), '.light-ok{}')

  // Switching back to dark unmounts light CSS completely (0 DOM style leak)
  await ctrl.syncAppearance('dark')
  assert.equal(mounted.has('theme-light'), false)
})

// ===========================================================================
// Task 7: Desktop Stacks (RF-5) + Layout Persistence + Context Menu Toggle
// ===========================================================================

test('T7-RF5-stacks: folders stay flat, singletons stay flat, inline expand/collapse & orphan cleanup', async () => {
  const { buildDesktopStacks, classifyDesktopFile } = await import('../src/desktop/desktop-stacks.js')
  const { sanitizeDesktopLayout } = await import('../src/desktop/desktop-layout-state.js')

  assert.equal(classifyDesktopFile({ name: 'hero.png' }), 'images')
  assert.equal(classifyDesktopFile({ name: 'report.pdf' }), 'documents')
  assert.equal(classifyDesktopFile({ name: 'app.ts' }), 'code')
  assert.equal(classifyDesktopFile({ name: 'clip.mp4' }), 'media')
  assert.equal(classifyDesktopFile({ name: 'bundle.zip' }), 'archives')
  assert.equal(classifyDesktopFile({ name: 'unknown.xyz' }), 'other')

  const entries = [
    { name: 'Projects', path: 'D:\\Desktop\\Projects', dir: true },
    { name: 'a.png', path: 'D:\\Desktop\\a.png', dir: false },
    { name: 'b.jpg', path: 'D:\\Desktop\\b.jpg', dir: false },
    { name: 'c.webp', path: 'D:\\Desktop\\c.webp', dir: false },
    { name: 'spec.md', path: 'D:\\Desktop\\spec.md', dir: false },
    { name: 'notes.pdf', path: 'D:\\Desktop\\notes.pdf', dir: false },
    { name: 'solo.zip', path: 'D:\\Desktop\\solo.zip', dir: false },
  ]

  // Collapsed state: folder flat, 3 images stacked, 2 docs stacked, lone zip flat
  const collapsed = buildDesktopStacks(entries, null)
  assert.equal(collapsed.activeExpanded, null)
  assert.equal(collapsed.nodes[0].kind, 'entry')
  assert.equal(collapsed.nodes[0].entry.name, 'Projects')
  const imgStack = collapsed.nodes.find((n) => n.kind === 'stack' && n.category === 'images')
  const docStack = collapsed.nodes.find((n) => n.kind === 'stack' && n.category === 'documents')
  const soloZip = collapsed.nodes.find((n) => n.kind === 'entry' && n.entry.name === 'solo.zip')
  assert.ok(imgStack && imgStack.items.length === 3, '3 images group into images stack')
  assert.ok(docStack && docStack.items.length === 2, '2 docs group into documents stack')
  assert.ok(soloZip, 'single-file category stays flat rather than 1-item stack')

  // Expanded images stack emits 1 stack-header + 3 child entries in-place while docs stay stacked
  const expanded = buildDesktopStacks(entries, 'images')
  assert.equal(expanded.activeExpanded, 'images')
  const headerIdx = expanded.nodes.findIndex((n) => n.kind === 'stack-header' && n.category === 'images')
  assert.ok(headerIdx > 0)
  assert.equal(expanded.nodes[headerIdx + 1].stackCategory, 'images')
  assert.equal(expanded.nodes[headerIdx + 2].stackCategory, 'images')
  assert.equal(expanded.nodes[headerIdx + 3].stackCategory, 'images')
  assert.ok(expanded.nodes.some((n) => n.kind === 'stack' && n.category === 'documents'))

  // RF-5: deleting files so <2 remain in expanded category clears activeExpanded with zero orphan header
  const shrunk = buildDesktopStacks([entries[0], entries[1]], 'images')
  assert.equal(shrunk.activeExpanded, null)
  assert.equal(
    shrunk.nodes.some((n) => n.kind === 'stack-header'),
    false,
  )

  // Layout persistence preserves stacksEnabled (default false)
  assert.equal(sanitizeDesktopLayout(null).stacksEnabled, false)
  assert.equal(sanitizeDesktopLayout({ stacksEnabled: true }).stacksEnabled, true)
})

test('T7-stacks-menu: Desktop blank context menu includes 使用叠放 toggle', async () => {
  const { createMenus } = await import('../src/files/menus.js')
  let toggled = 0
  const menus = createMenus({
    getState: () => ({ desktop: { path: 'D:\\Desktop', entries: [] }, windows: [], workspaces: [], clipboard: null }),
    patch: () => {},
    t: (k) => k,
    openWindow: () => {},
    openEntry: () => {},
    mutations: {},
    selection: { getSelection: () => [] },
    desktopLayoutActions: {
      getLayout: () => ({ flow: 'vertical', sortKey: 'name', sortDir: 'asc', dirsFirst: true, stacksEnabled: false }),
      setFlow: () => {},
      setSort: () => {},
      toggleDirsFirst: () => {},
      toggleStacks: () => {
        toggled += 1
      },
    },
  })
  const items = menus.blankMenuItems('D:\\Desktop', { desktop: true })
  const stackItem = items.find((it) => it && String(it.label || '').includes('使用叠放'))
  assert.ok(stackItem, 'Desktop blank menu must include 使用叠放')
  stackItem.onClick()
  assert.equal(toggled, 1)
})

// ---------------------------------------------------------------------------
// Final Review Fix Pass (RED -> GREEN tests for Findings #1 - #9)
// ---------------------------------------------------------------------------

test('R1-light-dark-wall-labels: Light Mode on dark wallpaper keeps desktop & stack filenames crisp white', async () => {
  const { LIGHT_THEME_CSS } = await import('../src/ui/styles-light.js')
  assert.ok(
    LIGHT_THEME_CSS.includes(
      '.fm-root[data-fm-appearance="light"]:not([data-fm-bright-wall="1"]) .fm-grid .fm-item:not(.sel) .fm-name',
    ),
    'LIGHT_THEME_CSS must keep non-bright-wallpaper desktop item labels white',
  )
  assert.ok(
    LIGHT_THEME_CSS.includes(
      '.fm-root[data-fm-appearance="light"]:not([data-fm-bright-wall="1"]) .fm-stack-item .fm-name',
    ),
    'LIGHT_THEME_CSS must keep non-bright-wallpaper stack labels white',
  )
})

test('R2-squeezed-ai-units: RF-3 squeezed tiled window lets AI units shrink cleanly below 320px without clipping', async () => {
  const { rebalanceWidths, UNIT_SPLITTER, emptyPanelState, createWindowState, addAiUnit, showPanel } =
    await import('../src/windows/panel-state.js')
  const { planPanelToggle } = await import('../src/windows/panel-layout.js')
  const { createPanelRuntime } = await import('../src/windows/panel-runtime.js')
  const { AI_CSS, PRISM_EAGER_CSS } = await import('../src/ui/styles/ai.js')

  const one = rebalanceWidths([{ kind: 'ai', width: 320, minWidth: 320 }], 190, { allowProportionalSqueeze: true })
  assert.deepEqual(one.widths, [190], 'single squeezed AI unit shrinks to 190px')
  assert.equal(one.overflow, 0)

  const two = rebalanceWidths(
    [
      { kind: 'ai', width: 320, minWidth: 320 },
      { kind: 'ai', width: 320, minWidth: 320 },
    ],
    260,
    { allowProportionalSqueeze: true },
  )
  assert.equal(two.widths[0] + two.widths[1], 260 - UNIT_SPLITTER, 'two squeezed AI units fit exactly in 260px room')
  assert.equal(two.overflow, 0)

  // planPanelToggle on tiled 680px window opening preview alongside AI + files
  const ps = emptyPanelState()
  let mw = createWindowState({ id: 'w-sq', path: 'D:\\Proj', w: 680, h: 600 })
  mw = showPanel(addAiUnit(mw, { id: 'u1', sessionId: 's1', width: 360 }), 'ai', 360)
  const toggled = planPanelToggle(
    mw,
    { x: 0, y: 0, w: 680, h: 600, tile: 'left', maximized: false, sizeEpoch: 0 },
    'preview',
    { available: { ai: true, files: true, preview: true }, canvasWidth: 1360 },
  )
  assert.equal(toggled.ok, true)
  assert.equal(toggled.layout.squeezed, true)
  assert.equal(
    toggled.windowState.panels.ai.units[0].width,
    toggled.layout.widths.ai,
    'applyTransientSolvedWidths must set squeezed AI unit width to layout.widths.ai',
  )
  assert.ok(toggled.layout.widths.ai < 320)

  // panelRuntime.layoutOf on the same tiled 680px 3-panel window
  const appState = {
    windows: [
      { id: 'w-sq', kind: 'folder', path: 'D:\\Proj', x: 0, y: 0, w: 680, h: 600, tile: 'left', maximized: false },
    ],
    panelState: { ...ps, windows: { 'w-sq': toggled.windowState } },
  }
  const rt = createPanelRuntime({
    getState: () => appState,
    patch: (p) => Object.assign(appState, p),
    availablePanels: () => ({ ai: true, files: true, preview: true }),
    previewAvailable: () => true,
  })
  const lay = rt.layoutOf('w-sq')
  assert.equal(lay.squeezed, true)
  assert.equal(lay.aiUnits[0].width, lay.widths.ai, 'layoutOf aiUnits[0].width matches squeezed ai panel width')
  assert.ok(lay.panelMin.ai <= 120 && lay.panelMin.files <= 120 && lay.panelMin.preview <= 120)
  assert.ok(AI_CSS.includes('.fm-ai-panel .fm-ai{min-width:0}'), 'AI_CSS allows squeezed AI unit below 320px')
})

test('R3-cold-start-persistence: RF-1/RF-2 clears stale tile on clamp, restores AI unit cleanly, restores preview on wake & tracks persist sig', async () => {
  const { restoreDesktopState, captureDesktopSnapshot } = await import('../src/desktop/desktop-cache.js')
  const { createPanelRuntime } = await import('../src/windows/panel-runtime.js')

  const snap = captureDesktopSnapshot({
    windows: [
      {
        id: 'w-tiled',
        kind: 'folder',
        path: 'D:\\Proj',
        title: 'Proj',
        x: 0,
        y: 0,
        w: 720,
        h: 720,
        tile: 'left',
        zOrder: 1,
      },
      { id: 'w-fit', kind: 'folder', path: 'D:\\Fit', title: 'Fit', x: 8, y: 8, w: 480, h: 360, tile: 'tl', zOrder: 2 },
    ],
    focusId: 'w-tiled',
  })
  const shrunk = restoreDesktopState({ windows: [] }, snap, { canvasRect: { width: 520, height: 420 } })
  const wTiled = shrunk.windows.find((w) => w.id === 'w-tiled')
  const wFit = shrunk.windows.find((w) => w.id === 'w-fit')
  assert.equal(wTiled.tile, null, 'clamped window whose size/pos changed must clear stale tile badge')
  assert.equal(wFit.tile, 'tl', 'unclamped tiled window keeps tile badge')

  // Persisted open AI panel summary must restore a valid AI unit (inspect().ok === true)
  const appState = {
    windows: [
      {
        id: 'w-ai',
        kind: 'folder',
        path: 'D:\\PlainFolder',
        title: 'PlainFolder',
        x: 40,
        y: 40,
        w: 980,
        h: 620,
        panelSummary: {
          order: ['ai', 'files', 'preview'],
          hidden: { ai: false, files: false, preview: true },
          widths: { ai: 380, files: 590, preview: 420 },
        },
      },
    ],
    panelState: null,
  }
  const rt = createPanelRuntime({
    getState: () => appState,
    patch: (p) => Object.assign(appState, p),
    availablePanels: () => ({ ai: true, files: true, preview: true }),
    previewAvailable: () => true,
  })
  assert.equal(typeof rt.applyPersistedPanelSummary, 'function', 'panelRuntime exposes applyPersistedPanelSummary')
  rt.applyPersistedPanelSummary(appState.windows[0])
  const mw = rt.stateWindow('w-ai')
  assert.equal(mw.panels.ai.hidden, false, 'AI panel stays visible')
  assert.ok(Array.isArray(mw.panels.ai.units) && mw.panels.ai.units.length >= 1, 'restored AI panel has >=1 valid unit')
  const report = rt.inspect()
  assert.equal(
    report.ok,
    true,
    'panelRuntime.inspect() must be valid after restoring persisted panelSummary: ' + JSON.stringify(report),
  )

  // Check app.js restores previewPath on lazy wake & includes focusId/previewPath/sort/panelState in persist sig
  const appSrc = fs.readFileSync(path.join(process.cwd(), 'src/app.js'), 'utf8')
  const wakeIdx = appSrc.indexOf('function restoreMinimizedWindow(')
  const wakeSlice = appSrc.slice(wakeIdx, wakeIdx + 1200)
  assert.ok(
    wakeSlice.includes('previewPath') && wakeSlice.includes('loadPreview('),
    'restoreMinimizedWindow restores previewPath after lazy list',
  )
  const sigIdx = appSrc.indexOf('let lastWindowPersistSig')
  const sigSlice = appSrc.slice(sigIdx, sigIdx + 1100)
  assert.ok(
    sigSlice.includes('state.focusId') &&
      sigSlice.includes('w.previewPath') &&
      sigSlice.includes('collectPanelSummaries'),
    'lastWindowPersistSig tracks focusId, previewPath and panel summaries',
  )
})

test('R4-resize-unsnap-and-split: vertical resize preserves squeezed tile, squeezed split commits, and maximized unsnap clears right/bottom', async () => {
  const { emptyPanelState, createWindowState, addAiUnit, showPanel } = await import('../src/windows/panel-state.js')
  const { planPanelToggle } = await import('../src/windows/panel-layout.js')
  const { createPanelRuntime } = await import('../src/windows/panel-runtime.js')
  const { createPanelActions } = await import('../src/windows/panel-actions.js')
  const { createWindowDrag } = await import('../src/windows/window-drag.js')

  const ps = emptyPanelState()
  let mw = createWindowState({ id: 'w-t', path: 'D:\\Proj', w: 680, h: 600 })
  mw = showPanel(addAiUnit(mw, { id: 'u1', sessionId: 's1', width: 360 }), 'ai', 360)
  const toggled = planPanelToggle(
    mw,
    { x: 0, y: 0, w: 680, h: 600, tile: 'left', maximized: false, sizeEpoch: 0 },
    'preview',
    { available: { ai: true, files: true, preview: true }, canvasWidth: 1360 },
  )
  const appState = {
    windows: [
      {
        id: 'w-t',
        kind: 'folder',
        path: 'D:\\Proj',
        x: 0,
        y: 0,
        w: 680,
        h: 600,
        tile: 'left',
        maximized: false,
        sizeEpoch: 0,
      },
    ],
    panelState: { ...ps, windows: { 'w-t': toggled.windowState } },
  }
  const rt = createPanelRuntime({
    getState: () => appState,
    patch: (p) => Object.assign(appState, p),
    availablePanels: () => ({ ai: true, files: true, preview: true }),
    previewAvailable: () => true,
  })
  const actions = createPanelActions({
    getState: () => appState,
    patch: (p) => Object.assign(appState, p),
    windowById: (id) => appState.windows.find((w) => w.id === id) || null,
    patchWindow: (id, p) => {
      const w = appState.windows.find((x) => x.id === id)
      if (w) Object.assign(w, p)
    },
    runtime: rt,
    canvasBounds: () => ({ w: 1360, h: 800 }),
    availablePanels: () => ({ ai: true, files: true, preview: true }),
    previewAvailable: () => true,
    setTip: () => {},
  })

  // Vertical south resize must keep tile='left' and w=680 instead of jumping to 868
  actions.commitWindowResize('w-t', { x: 0, y: 0, w: 680, h: 520 }, { kind: 's', widths: null })
  assert.equal(appState.windows[0].tile, 'left', 'vertical resize preserves tile')
  assert.equal(appState.windows[0].w, 680, 'vertical resize does not jump squeezed width to 868')
  assert.equal(appState.windows[0].h, 520, 'vertical resize updates height')

  // Squeezed panel split commits cleanly between adjacent squeezed panels
  const layBefore = rt.layoutOf('w-t')
  const leftId = layBefore.order[0]
  const rightId = layBefore.order[1]
  const splitRes = actions.commitPanelSplit(
    'w-t',
    leftId,
    rightId,
    layBefore.widths[leftId] + 20,
    layBefore.widths[rightId] - 20,
  )
  assert.ok(splitRes, 'commitPanelSplit must succeed on squeezed tiled panels')

  // Maximized unsnap clears frame.style.right and frame.style.bottom
  const listeners = {}
  const prevWin = globalThis.window
  globalThis.window = {
    addEventListener: (ev, fn) => {
      listeners[ev] = fn
    },
    removeEventListener: (ev) => {
      delete listeners[ev]
    },
  }
  try {
    const dragApi = createWindowDrag({
      guard: (_n, fn) => fn(),
      shield: { show: () => {}, hide: () => {} },
      canvasRect: () => ({ left: 0, top: 0, width: 1280, height: 800 }),
      canvasBounds: () => ({ w: 1280, h: 800 }),
      runtime: rt,
      panelActions: actions,
      patchWindow: () => {},
      bringToFront: () => {},
    })
    const fakeFrame = {
      style: { left: '8px', top: '8px', right: '8px', bottom: '8px', width: 'auto', height: 'auto', zIndex: '10' },
      getBoundingClientRect: () => ({ width: 1264, height: 784 }),
    }
    const maxWin = {
      id: 'w-max',
      x: 8,
      y: 8,
      w: 1264,
      h: 784,
      maximized: true,
      restore: { x: 100, y: 80, w: 720, h: 500 },
    }
    dragApi.onHeadDown(
      {
        button: 0,
        pointerId: 1,
        clientX: 400,
        clientY: 20,
        target: { closest: () => null },
        currentTarget: { closest: () => fakeFrame, setPointerCapture: () => {} },
      },
      maxWin,
    )
    listeners.pointermove({ pointerId: 1, clientX: 430, clientY: 50 })
    assert.equal(fakeFrame.style.right, '', 'unsnapping maximized window clears inline right')
    assert.equal(fakeFrame.style.bottom, '', 'unsnapping maximized window clears inline bottom')
    if (listeners.pointerup) listeners.pointerup({ pointerId: 1 })
  } finally {
    globalThis.window = prevWin
  }
})

test('R5-narrow-overlay-symmetry: ToasterRail expand collapses overlay sidebar & blank click dismisses both overlays', async () => {
  const { createToasterRail } = await import('../src/toaster/rail.js')
  const { createWindowFrame } = await import('../src/windows/frame.js')
  const fakeReact = {
    useRef: (init) => ({ current: init }),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
  }

  let beforeExpandCalls = 0
  let placementCalls = 0
  const railMod = createToasterRail({
    h: fakeH,
    React: fakeReact,
    getState: () => ({
      toaster: {
        enabled: true,
        instances: [{ id: 't1', name: 'TestToaster', workspaceKey: 'd:/proj', enabled: true }],
        placements: { railPrefs: { collapsed: true, side: 'right' } },
        activeSummary: { byToaster: {} },
        dock: { items: [] },
      },
      workspaces: [{ path: 'D:\\Proj', name: 'Proj' }],
    }),
    toasterClient: {
      resolveWorkspaceKey: () => 'd:/proj',
      resolveDockKey: () => 'd:/proj',
      updatePlacement: () => {
        placementCalls += 1
      },
      handleOutputs: () => {},
      openPopover: () => {},
    },
    drag: { isEmpty: () => true, isToasterDragging: () => false },
    t: (k) => k,
  })
  const railTree = railMod.ToasterRail({
    win: { id: 'w1', path: 'D:\\Proj' },
    narrowOverlay: true,
    onBeforeExpand: () => {
      beforeExpandCalls += 1
    },
  })
  const expandBtn = walkNodes(railTree).find(
    (n) => n.type === 'button' && n.props.className === 'fm-toaster-collapse-btn',
  )
  assert.ok(expandBtn, 'collapsed ToasterRail renders expand button')
  expandBtn.props.onClick()
  assert.equal(beforeExpandCalls, 1, 'expanding collapsed ToasterRail calls onBeforeExpand')
  assert.equal(placementCalls, 1)

  // WindowFrame narrowOverlay: blank body click collapses BOTH sidebar and ToasterRail, and ToasterRail receives onBeforeExpand
  const patched = []
  let toasterCollapsed = 0
  let capturedRailProps = null
  const win = {
    id: 'w-narrow',
    kind: 'folder',
    title: 'Proj',
    path: 'D:\\Proj',
    x: 0,
    y: 0,
    w: 340,
    h: 500,
    entries: [],
    sidebarExpanded: true,
    history: ['D:\\Proj'],
    historyIndex: 0,
    viewMode: 'grid',
  }
  const frameMod = createWindowFrame({
    h: fakeH,
    React: fakeReact,
    getState: () => ({
      info: { desktop: 'D:\\Desktop', drives: [], toaster: true },
      windows: [win],
      workspaces: [{ path: 'D:\\Proj', name: 'Proj' }],
      focusId: 'w-narrow',
      toaster: {
        enabled: true,
        instances: [{ id: 't1', workspaceKey: 'd:/proj' }],
        placements: { railPrefs: { collapsed: false, side: 'right' } },
      },
    }),
    patch: () => {},
    t: (k) => k,
    samePath: (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase(),
    dirName: () => 'D:\\',
    baseName: () => 'Proj',
    windowById: () => win,
    patchWindow: (_id, p) => patched.push(p),
    patchWindowAi: () => {},
    bringToFront: () => {},
    toggleMaximize: () => {},
    minimizeWindow: () => {},
    closeWindow: () => {},
    navigateWindow: () => {},
    canStep: () => false,
    stepHistory: () => {},
    loadTrash: () => {},
    openEntry: () => {},
    refreshPath: () => {},
    panelActions: {
      panelWidths: () => ({
        order: ['files'],
        widths: { files: 300, ai: 0, preview: 0 },
        panelHidden: { ai: true, files: false, preview: true },
        aiUnits: [],
        squeezed: true,
      }),
      togglePanel: () => {},
    },
    runtime: {
      stateWindow: () => ({
        panelOrder: ['ai', 'files', 'preview'],
        panels: {
          ai: { hidden: true, units: [] },
          files: { hidden: false, units: [{}] },
          preview: { hidden: true, units: [] },
        },
      }),
      unitsOfWindow: () => [],
      activeUnitOf: () => null,
      activeSessionOf: () => '',
      allAiUnits: () => [],
      queueSummaryOf: () => ({ pending: 0, queued: 0 }),
      layoutOf: () => ({
        order: ['files'],
        widths: { files: 300, ai: 0, preview: 0 },
        panelHidden: { ai: true, files: false, preview: true },
        aiUnits: [],
        squeezed: true,
      }),
    },
    windowDrag: { onHeadDown: () => {}, onGripDown: () => {} },
    startSplit: { startPanelSplit: () => {}, startUnitSplit: () => {} },
    marquee: { start: () => {}, consumeSuppressedClick: () => false },
    drag: { blocked: () => false, clearTarget: () => {}, setTarget: () => {}, isEmpty: () => true, hideTip: () => {} },
    mutations: { commitRename: async () => {} },
    menus: {
      openBlankMenu: () => {},
      openSidebarMenu: () => {},
      openChromeMenu: () => {},
      blankMenuItems: () => [],
      entryMenuItems: () => [],
    },
    selection: { getSelection: () => [], clearSelection: () => {}, focusSurface: () => {} },
    entryItem: { EntryItem: () => null },
    fileList: { ListView: () => null, sortEntries: (list) => list.slice(), sortOptions: [] },
    previewPanel: { PreviewPanel: () => null, isPreviewWrapped: () => false },
    aiUnitView: { AiUnitView: () => null },
    trashBody: { TrashBody: () => null },
    sessionTabs: { SessionTabs: () => null },
    aiOptions: {
      modelMenuItems: () => [],
      effortMenuItems: () => [],
      permissionMenuItems: () => [],
      modelLabelOf: () => '',
      effortLabelOf: () => '',
      permissionLabelOf: () => '',
      effectiveModelValue: () => '',
    },
    textCommands: { textFieldOf: () => null, textMenuItems: () => [] },
    icons: {},
    references: { add: () => {} },
    viewState: {},
    setTip: () => {},
    toasterRail: {
      ToasterRail: (p) => {
        capturedRailProps = p
        return fakeH('div', { className: 'fm-toaster-rail-stub' })
      },
    },
    onAutoCollapseToaster: () => {
      toasterCollapsed += 1
    },
    bodyNodes: new Map(),
    inputNodes: new Map(),
    scrollMemory: new Map(),
  })
  const frameTree = frameMod.WindowFrame({ win, zIndex: 10 })
  const frameNodes = walkNodes(frameTree)
  assert.ok(
    capturedRailProps && typeof capturedRailProps.onBeforeExpand === 'function',
    'WindowFrame passes onBeforeExpand to ToasterRail',
  )
  capturedRailProps.onBeforeExpand()
  assert.ok(
    patched.some((p) => p.sidebarExpanded === false),
    'ToasterRail onBeforeExpand collapses sidebarExpanded in narrow <320px pane',
  )

  patched.length = 0
  const bodyNode = frameNodes.find((n) => n.props && String(n.props.className || '').includes('fm-win-body'))
  assert.ok(bodyNode, 'WindowFrame renders .fm-win-body')
  bodyNode.props.onClick()
  assert.ok(
    patched.some((p) => p.sidebarExpanded === false),
    'blank body click collapses sidebar overlay',
  )
  assert.equal(toasterCollapsed, 1, 'blank body click also collapses overlay ToasterRail')
})

test('R6-wallpaper-popover-anchor: detached WallpaperControl mounts under .fm-root and anchors top-left at 38px/10px', async () => {
  const { createWallpaperPanel } = await import('../src/desktop/wallpaper-panel.js')
  const { OVERLAYS_CSS } = await import('../src/ui/styles-overlays.js')
  const { createDesktop } = await import('../src/desktop/desktop.js')
  const fakeReact = {
    useRef: (init) => ({ current: init }),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
  }
  const wpMod = createWallpaperPanel({
    h: fakeH,
    React: fakeReact,
    t: (k) => k,
    onToggleOpen: () => {},
    onClose: () => {},
    onSelectPreset: () => {},
    onSelectCustom: () => {},
    onSetDim: () => {},
    onImportFile: async () => {},
    onDeleteCustom: async () => {},
  })
  const wpTree = wpMod.WallpaperControl({
    open: true,
    hideTrigger: true,
    config: { kind: 'preset', preset: 0, dim: 0 },
    customItems: [],
  })
  const pop = walkNodes(wpTree).find((n) => n.props && n.props['data-fm-wallpaper-panel'] === '1')
  assert.ok(
    pop && String(pop.props.className || '').includes('is-detached'),
    'hideTrigger WallpaperControl adds is-detached class to popover',
  )
  assert.ok(
    OVERLAYS_CSS.includes('.fm-wallpaper-popover.is-detached{') && OVERLAYS_CSS.includes('top:38px;left:10px'),
    'OVERLAYS_CSS anchors detached wallpaper popover at top:38px;left:10px',
  )

  const state = {
    active: true,
    info: { desktop: 'D:\\Desktop', drives: [] },
    desktop: { path: 'D:\\Desktop', entries: [] },
    windows: [],
    workspaces: [],
    wallpaperPanelOpen: true,
    wallpaperConfig: { kind: 'preset', preset: 0, dim: 0 },
  }
  const desktopApi = createDesktop({
    h: fakeH,
    React: fakeReact,
    useStore: () => state,
    getState: () => state,
    patch: () => {},
    trace: () => {},
    boot: () => {},
    t: (k) => k,
    textCommands: {},
    menus: { blankMenuItems: () => [] },
    WALLPAPERS: 3,
    SHARED_CSS: '',
    DESKTOP_CSS: '',
    TOAST_CSS: '',
    DROP_CSS: '',
    toggleDebug: () => {},
    cycleWallpaper: () => {},
    closeDesktop: () => {},
    openTrashWindow: () => {},
    openWindow: () => {},
    wallpaperPanel: wpMod,
    marquee: { start: () => {}, consumeSuppressedClick: () => false },
    drag: { isEmpty: () => true, subscribe: () => () => {} },
    mutations: {},
    selection: { clearSelection: () => {} },
    entryItem: { EntryItem: () => null },
    windowFrame: { WindowFrame: () => null },
    workspacePanel: { WorkspacePanel: () => null },
    workspaceManager: null,
    toggleWorkspaceManager: () => {},
    toggleWorkspaceManagerTheme: () => {},
    uiDialogs: { DialogHost: () => null, MenuHost: () => null },
  })
  const rootTree = desktopApi.Desktop({})
  const topbar = walkNodes(rootTree).find((n) => n.props && n.props.className === 'fm-topbar')
  const topbarHasWp = walkNodes(topbar).some((n) => n.props && n.props['data-fm-wallpaper-panel'] === '1')
  const rootHasWp = walkNodes(rootTree).some((n) => n.props && n.props['data-fm-wallpaper-panel'] === '1')
  assert.equal(topbarHasWp, false, 'detached WallpaperControl must not sit inside 32px .fm-topbar flex bar')
  assert.equal(rootHasWp, true, 'detached WallpaperControl mounts cleanly under .fm-root')
})

test('R7-eager-pin-flip-balance-bubbles: eager CSS keeps pin/flip/balance-bubbles & Balance host triggers overlay CSS on click/keydown', async () => {
  const { CORE_SHARED_CSS, DESKTOP_CSS } = await import('../src/ui/styles-core.js')
  const { createDesktop } = await import('../src/desktop/desktop.js')
  assert.ok(CORE_SHARED_CSS.includes('.fm-pin-btn{'), 'CORE_SHARED_CSS includes eager .fm-pin-btn')
  assert.ok(
    CORE_SHARED_CSS.includes('@keyframes fm-flip-enter') && CORE_SHARED_CSS.includes('.fm-flip-enter{'),
    'CORE_SHARED_CSS includes eager .fm-flip-enter',
  )
  assert.ok(
    DESKTOP_CSS.includes('.fm-balance-bubbles{') && DESKTOP_CSS.includes('.fm-balance-bubble{'),
    'DESKTOP_CSS includes eager .fm-balance-bubbles',
  )

  const fakeReact = {
    useRef: (init) => ({ current: init }),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
  }
  let overlayCalls = 0
  const state = {
    active: true,
    info: { desktop: 'D:\\Desktop', drives: [], balance: true },
    desktop: { path: 'D:\\Desktop', entries: [] },
    windows: [],
    workspaces: [],
  }
  const desktopApi = createDesktop({
    h: fakeH,
    React: fakeReact,
    useStore: () => state,
    getState: () => state,
    patch: () => {},
    trace: () => {},
    boot: () => {},
    t: (k) => k,
    textCommands: {},
    menus: { blankMenuItems: () => [] },
    WALLPAPERS: 3,
    SHARED_CSS: '',
    DESKTOP_CSS: '',
    TOAST_CSS: '',
    DROP_CSS: '',
    toggleDebug: () => {},
    cycleWallpaper: () => {},
    closeDesktop: () => {},
    openTrashWindow: () => {},
    openWindow: () => {},
    onOpenOverlay: () => {
      overlayCalls += 1
    },
    balanceWidget: { BalanceWidget: () => fakeH('button', { className: 'fm-bal-stub' }) },
    marquee: { start: () => {}, consumeSuppressedClick: () => false },
    drag: { isEmpty: () => true, subscribe: () => () => {} },
    mutations: {},
    selection: { clearSelection: () => {} },
    entryItem: { EntryItem: () => null },
    windowFrame: { WindowFrame: () => null },
    workspacePanel: { WorkspacePanel: () => null },
    workspaceManager: null,
    toggleWorkspaceManager: () => {},
    toggleWorkspaceManagerTheme: () => {},
    uiDialogs: { DialogHost: () => null, MenuHost: () => null },
  })
  const tree = desktopApi.Desktop({})
  const host = walkNodes(tree).find(
    (n) =>
      n.type === 'div' && n.props && typeof n.props.onPointerDown === 'function' && n.props.className === undefined,
  )
  assert.ok(host, 'Balance host wrapper exists')
  assert.equal(typeof host.props.onClick, 'function', 'Balance host triggers onOpenOverlay on onClick')
  assert.equal(typeof host.props.onKeyDown, 'function', 'Balance host triggers onOpenOverlay on onKeyDown')
  host.props.onPointerDown()
  host.props.onClick()
  host.props.onKeyDown()
  assert.equal(overlayCalls, 3)
})

test('R8-trash-presence-sync: file-grid trashPaths invokes onTrashMutated even when no Trash window is open', async () => {
  const { createMutations } = await import('../src/files/mutations.js')
  let trashMutatedCalls = 0
  const st = {
    windows: [
      {
        id: 'w1',
        kind: 'folder',
        path: 'D:\\Desk',
        entries: [{ path: 'D:\\Desk\\a.txt' }],
        selection: ['D:\\Desk\\a.txt'],
      },
    ],
    desktop: { path: 'D:\\Desk', entries: [] },
    desktopSelection: [],
  }
  const mut = createMutations({
    getState: () => st,
    patch: (p) => Object.assign(st, p),
    rpc: async (action) => (action === 'trash' ? { done: ['D:\\Desk\\a.txt'], failed: [] } : { ok: true }),
    t: (k) => k,
    setTip: () => {},
    describeError: (e) => String(e),
    baseName: (p) => p.split('\\').pop(),
    dirName: () => 'D:\\Desk',
    samePath: (a, b) => a === b,
    refreshPath: () => {},
    refreshHistoryState: () => {},
    onFilesMutated: () => {},
    onTrashMutated: () => {
      trashMutatedCalls += 1
    },
    loadTrash: () => {},
  })
  await mut.trashPaths(['D:\\Desk\\a.txt'])
  assert.equal(trashMutatedCalls, 1, 'trashPaths notifies onTrashMutated even with zero open Trash windows')
})

test('R9-desktop-stacks-integration: marquee ignores stack hits, stale expandedStackCat auto-clears & EntryItem renders is-stack-child', async () => {
  const { createDesktop } = await import('../src/desktop/desktop.js')
  const { createEntryItem } = await import('../src/files/entry-item.js')

  // 1. EntryItem emits is-stack-child when stackChild=true
  const eiMod = createEntryItem({
    h: fakeH,
    React: { useRef: (v) => ({ current: v }), useEffect: () => {} },
    getState: () => ({ clipboard: null, draggingPaths: [] }),
    patch: () => {},
    samePath: (a, b) => a === b,
    isPathUnder: () => false,
    glyphFor: () => fakeH('span', null, 'icon'),
    icons: { attachIcon: () => {} },
    drag: {
      start: () => {},
      end: () => {},
      blocked: () => false,
      setTarget: () => {},
      clearTarget: () => {},
      isEmpty: () => true,
    },
    mutations: {},
    menus: {},
  })
  const childTree = eiMod.EntryItem({
    entry: { path: 'D:\\Desktop\\a.png', name: 'a.png', dir: false },
    surfaceId: 'desktop',
    selected: false,
    stackChild: true,
    onSelect: () => {},
    onOpen: () => {},
  })
  assert.ok(
    String(childTree.props.className || '').includes('is-stack-child'),
    'EntryItem applies is-stack-child class when stackChild=true',
  )

  // 2. Desktop canvas marquee ignores .fm-stack-item and .fm-stack-open-head; clears stale expandedStackCat & passes stackChild
  let expandedState = 'images'
  const effects = []
  let stateSlot = 0
  const fakeReact = {
    useRef: (init) => ({ current: init }),
    useState: (init) => {
      const idx = stateSlot++
      // slot 0: gridSize, slot 1: dropCell, slot 2: minPopOpen, slot 3: expandedStackCat, slot 4: clockTick
      if (idx === 3) {
        return [
          expandedState,
          (next) => {
            expandedState = typeof next === 'function' ? next(expandedState) : next
          },
        ]
      }
      return [typeof init === 'function' ? init() : init, () => {}]
    },
    useEffect: (fn) => effects.push(fn),
  }
  let marqueeStarts = 0
  const capturedEntryProps = []
  const deskState = {
    active: true,
    info: { desktop: 'D:\\Desktop', drives: [] },
    desktop: {
      path: 'D:\\Desktop',
      entries: [
        { path: 'D:\\Desktop\\a.png', name: 'a.png', dir: false },
        { path: 'D:\\Desktop\\b.png', name: 'b.png', dir: false },
      ],
    },
    desktopLayout: {
      flow: 'vertical',
      sortKey: 'name',
      sortDir: 'asc',
      dirsFirst: true,
      stacksEnabled: true,
      positions: {},
    },
    desktopSelection: [],
    windows: [],
    workspaces: [],
  }
  const desktopApi = createDesktop({
    h: fakeH,
    React: fakeReact,
    useStore: () => deskState,
    getState: () => deskState,
    patch: () => {},
    trace: () => {},
    boot: () => {},
    t: (k) => k,
    textCommands: {},
    menus: { blankMenuItems: () => [] },
    WALLPAPERS: 3,
    SHARED_CSS: '',
    DESKTOP_CSS: '',
    TOAST_CSS: '',
    DROP_CSS: '',
    toggleDebug: () => {},
    cycleWallpaper: () => {},
    closeDesktop: () => {},
    openTrashWindow: () => {},
    openWindow: () => {},
    marquee: {
      start: () => {
        marqueeStarts += 1
      },
      consumeSuppressedClick: () => false,
    },
    drag: { isEmpty: () => true, subscribe: () => () => {} },
    mutations: {},
    selection: { clearSelection: () => {} },
    entryItem: {
      EntryItem: (p) => {
        capturedEntryProps.push(p)
        return fakeH('div', { className: 'fm-item-stub' })
      },
    },
    windowFrame: { WindowFrame: () => null },
    workspacePanel: { WorkspacePanel: () => null },
    workspaceManager: null,
    toggleWorkspaceManager: () => {},
    toggleWorkspaceManagerTheme: () => {},
    uiDialogs: { DialogHost: () => null, MenuHost: () => null },
  })

  // Render with 2 images while expandedStackCat='images' -> EntryItems must receive stackChild:true
  const tree1 = desktopApi.Desktop({})
  const tree1Nodes = walkNodes(tree1)
  assert.ok(
    capturedEntryProps.length === 2 && capturedEntryProps.every((p) => p.stackChild === true),
    'expanded stack children pass stackChild:true to EntryItem',
  )

  // Clicking on .fm-stack-item or .fm-stack-open-head must NOT trigger marquee
  const canvas = tree1Nodes.find((n) => n.props && n.props.className === 'fm-canvas')
  assert.ok(canvas)
  const makeTarget = (cls) => ({ closest: (sel) => (sel.includes(cls) ? {} : null) })
  canvas.props.onPointerDown({
    button: 0,
    currentTarget: { contains: () => true },
    target: makeTarget('.fm-stack-item'),
  })
  canvas.props.onPointerDown({
    button: 0,
    currentTarget: { contains: () => true },
    target: makeTarget('.fm-stack-open-head'),
  })
  assert.equal(marqueeStarts, 0, 'marquee must ignore .fm-stack-item and .fm-stack-open-head')

  // Drop images from 2 down to 1 -> effects must clear stale expandedStackCat to null
  deskState.desktop.entries = [{ path: 'D:\\Desktop\\a.png', name: 'a.png', dir: false }]
  stateSlot = 0
  effects.length = 0
  desktopApi.Desktop({})
  for (const fn of effects) fn()
  assert.equal(expandedState, null, 'stale expandedStackCat clears to null when expanded stack drops below 2 items')
})

// ---------------------------------------------------------------------------
// Post-QA Bug Fixes & Improvements (RED -> GREEN)
// ---------------------------------------------------------------------------

test('QA1-consecutive-tile-switch: dragging directly from tl to bl syncs imperative DOM style & passes fromVisualGeo', async () => {
  const { createWindowDrag } = await import('../src/windows/window-drag.js')
  const listeners = {}
  const prevWin = globalThis.window
  globalThis.window = {
    addEventListener: (ev, fn) => {
      listeners[ev] = fn
    },
    removeEventListener: (ev) => {
      delete listeners[ev]
    },
  }
  try {
    let committed = null
    const dragApi = createWindowDrag({
      guard: (_n, fn) => fn(),
      shield: { show: () => {}, hide: () => {} },
      canvasRect: () => ({ left: 0, top: 0, width: 1280, height: 800 }),
      canvasBounds: () => ({ w: 1280, h: 800 }),
      runtime: { applyWindowWidth: () => {}, minWindowWidth: () => 480, layoutOf: () => null },
      panelActions: { commitWindowResize: () => {} },
      patchWindow: () => {},
      bringToFront: () => {},
      onSnapPreview: () => {},
      onSnapCommit: (id, zone, bounds, opts) => {
        committed = { id, zone, bounds, opts }
      },
    })
    const fakeFrame = {
      style: { left: '8px', top: '8px', width: '628px', height: '388px', right: '', bottom: '', zIndex: '5' },
      getBoundingClientRect: () => ({ width: 628, height: 388 }),
    }
    const tlWin = {
      id: 'w-tl',
      x: 8,
      y: 8,
      w: 628,
      h: 388,
      tile: 'tl',
      maximized: false,
      restore: { x: 120, y: 90, w: 720, h: 520 },
    }
    dragApi.onHeadDown(
      {
        button: 0,
        pointerId: 7,
        clientX: 200,
        clientY: 20,
        target: { closest: () => null },
        currentTarget: { closest: () => fakeFrame, setPointerCapture: () => {} },
      },
      tlWin,
    )
    // Drag past 8px unsnap threshold straight into bottom-left corner (clientX=10, clientY=780)
    listeners.pointermove({ pointerId: 7, clientX: 10, clientY: 780 })
    // Release to snap directly into 'bl'
    listeners.pointerup({ pointerId: 7 })
    assert.ok(committed && committed.zone === 'bl', 'direct tl -> bl drag commits bl tile')
    assert.equal(
      fakeFrame.style.left,
      Math.round(committed.bounds.x) + 'px',
      'finishMove resyncs frame.style.left to committed tile bounds so React diff never leaves stale restored width/left',
    )
    assert.equal(fakeFrame.style.width, Math.round(committed.bounds.w) + 'px')
    assert.equal(fakeFrame.style.height, Math.round(committed.bounds.h) + 'px')
    assert.ok(committed.opts && committed.opts.fromVisualGeo, 'passes actual visual drag bounds as fromVisualGeo')
  } finally {
    globalThis.window = prevWin
  }
})

test('QA2-restore-glass-no-transparent-flash: flight-animating glass backing prevents backdrop-filter blanking', async () => {
  const { WINDOWS_CHROME_CSS } = await import('../src/ui/styles/windows.js')
  const { LIGHT_THEME_CSS } = await import('../src/ui/styles-light.js')
  assert.ok(
    WINDOWS_CHROME_CSS.includes('.fm-win.is-flight-animating::before'),
    'Dark Glass provides opaque flight-animating backdrop while WAAPI transform/opacity runs',
  )
  assert.ok(
    LIGHT_THEME_CSS.includes('.fm-win.is-flight-animating::before'),
    'Light Glass provides opaque flight-animating backdrop while WAAPI transform/opacity runs',
  )
  const appSrc = fs.readFileSync(path.join(process.cwd(), 'src/app.js'), 'utf8')
  const restoreSlice = appSrc.slice(
    appSrc.indexOf('function restoreMinimizedWindow('),
    appSrc.indexOf('function snapWindowToTile('),
  )
  assert.ok(
    restoreSlice.includes('is-flight-animating'),
    'restoreMinimizedWindow toggles is-flight-animating during flight animation',
  )
})

test('QA3-live-narrow-collapse-mid-drag: onGripMove invokes onLiveResizeFilesWidth immediately before pointerup', async () => {
  const { createWindowDrag } = await import('../src/windows/window-drag.js')
  const listeners = {}
  const prevWin = globalThis.window
  globalThis.window = {
    addEventListener: (ev, fn) => {
      listeners[ev] = fn
    },
    removeEventListener: (ev) => {
      delete listeners[ev]
    },
  }
  try {
    const liveCalls = []
    const dragApi = createWindowDrag({
      guard: (_n, fn) => fn(),
      shield: { show: () => {}, hide: () => {} },
      canvasRect: () => ({ left: 0, top: 0, width: 1280, height: 800 }),
      canvasBounds: () => ({ w: 1280, h: 800 }),
      runtime: {
        applyWindowWidth: () => {},
        minWindowWidth: () => 300,
        layoutOf: () => ({
          order: ['files'],
          widths: { ai: 0, files: 460, preview: 0 },
          panelMin: { ai: 320, files: 280, preview: 260 },
        }),
      },
      panelActions: { commitWindowResize: () => {} },
      patchWindow: () => {},
      bringToFront: () => {},
      onLiveResizeFilesWidth: (winId, prevW, nextW) => liveCalls.push({ winId, prevW, nextW }),
    })
    const fakeFrame = {
      style: { left: '40px', top: '40px', width: '460px', height: '500px', zIndex: '5' },
      getBoundingClientRect: () => ({ width: 460, height: 500 }),
      querySelectorAll: () => [],
      querySelector: () => null,
    }
    const win = { id: 'w-res', x: 40, y: 40, w: 460, h: 500, maximized: false }
    dragApi.onGripDown(
      {
        button: 0,
        pointerId: 9,
        clientX: 500,
        clientY: 200,
        stopPropagation: () => {},
        currentTarget: { closest: () => fakeFrame, setPointerCapture: () => {} },
      },
      win,
      'e',
    )
    // Shrink width by 110px (460 -> 350, crossing < 380) WITHOUT releasing pointer
    listeners.pointermove({ pointerId: 9, clientX: 390, clientY: 200 })
    assert.ok(
      liveCalls.some((c) => c.winId === 'w-res' && c.prevW >= 380 && c.nextW < 380),
      'live resize reports crossing <380px mid-drag before pointerup',
    )
    if (listeners.pointerup) listeners.pointerup({ pointerId: 9 })
  } finally {
    globalThis.window = prevWin
  }
})

test('QA4-stack-z-index-and-topbar-order: .fm-grid isolates stacks below windows; DSH whale logo is Control Center; min-tray sits right of Workspace button', async () => {
  const { DESKTOP_CSS } = await import('../src/ui/styles-core.js')
  const { brandLogoSvg } = await import('../src/ui/chrome-icons.js')
  const { createDesktop } = await import('../src/desktop/desktop.js')

  assert.ok(
    /\.fm-grid\{[^}]*z-index:0[^}]*isolation:isolate/.test(DESKTOP_CSS),
    '.fm-grid must create z-index:0 stacking context so stacks never paint above windows',
  )
  const logoTree = brandLogoSvg(fakeH, { size: 15 })
  assert.ok(
    JSON.stringify(logoTree).includes('M23.748 4.482'),
    'brandLogoSvg must render the official DeepSeek/DSH whale silhouette path',
  )

  const fakeReact = {
    useRef: (init) => ({ current: init }),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
  }
  const state = {
    active: true,
    info: { desktop: 'D:\\Desktop', drives: [], workspaceManager: true },
    desktop: { path: 'D:\\Desktop', entries: [] },
    windows: [{ id: 'w1', kind: 'folder', title: 'Alpha', path: 'D:\\Alpha', minimized: true }],
    workspaces: [],
  }
  const desktopApi = createDesktop({
    h: fakeH,
    React: fakeReact,
    useStore: () => state,
    getState: () => state,
    patch: () => {},
    trace: () => {},
    boot: () => {},
    t: (k) => k,
    textCommands: {},
    menus: { blankMenuItems: () => [] },
    WALLPAPERS: 3,
    SHARED_CSS: '',
    DESKTOP_CSS: '',
    TOAST_CSS: '',
    DROP_CSS: '',
    toggleDebug: () => {},
    cycleWallpaper: () => {},
    closeDesktop: () => {},
    openTrashWindow: () => {},
    openWindow: () => {},
    marquee: { start: () => {}, consumeSuppressedClick: () => false },
    drag: { isEmpty: () => true, subscribe: () => () => {} },
    mutations: {},
    selection: { clearSelection: () => {} },
    entryItem: { EntryItem: () => null },
    windowFrame: { WindowFrame: () => null },
    workspacePanel: {
      WorkspacePanel: () => null,
      WorkspaceTopbarButton: () => fakeH('button', { 'data-fm-ws-topbar-stub': '1' }, '工作区'),
    },
    workspaceManager: null,
    toggleWorkspaceManager: () => {},
    toggleWorkspaceManagerTheme: () => {},
    uiDialogs: { DialogHost: () => null, MenuHost: () => null },
  })
  const tree = desktopApi.Desktop({})
  const topbar = walkNodes(tree).find((n) => n.props && n.props.className === 'fm-topbar')
  const tbNodes = walkNodes(topbar)
  const ccToggles = tbNodes.filter((n) => n.props && n.props['data-fm-control-center-toggle'] === '1')
  assert.equal(ccToggles.length, 1, 'exactly one Control Center toggle exists (promoted brand logo)')
  assert.ok(
    String(ccToggles[0].props.className || '').includes('fm-brand'),
    'brand logo button IS the Control Center toggle',
  )
  const brandIdx = tbNodes.indexOf(ccToggles[0])
  const wsIdx = tbNodes.findIndex((n) => n.props && n.props['data-fm-ws-topbar-stub'] === '1')
  const minIdx = tbNodes.findIndex((n) => n.props && n.props['data-fm-min-tray'] === '1')
  assert.ok(
    brandIdx >= 0 && wsIdx > brandIdx && minIdx > wsIdx,
    'topbar left order must be Brand(CC) -> Workspace -> Minimized Tray',
  )
})

test('QA5-control-center-position-and-outside-click: Control Center anchors absolute top-left below topbar and closes on outside pointerdown', async () => {
  const { OVERLAYS_CSS } = await import('../src/ui/styles-overlays.js')
  const { createControlCenter } = await import('../src/desktop/control-center.js')

  assert.ok(
    /\.fm-cc-pop\{[^}]*position:absolute;top:38px;left:10px/.test(OVERLAYS_CSS),
    '.fm-cc-pop uses position:absolute;top:38px;left:10px inside .fm-root so it never covers host titlebar or topbar',
  )
  assert.ok(
    /\.fm-wallpaper-popover\.is-detached\{[^}]*position:absolute;top:38px;left:10px/.test(OVERLAYS_CSS),
    'detached wallpaper popover anchors seamlessly at top:38px;left:10px',
  )

  const docListeners = []
  const prevDoc = globalThis.document
  globalThis.document = {
    addEventListener: (ev, fn, cap) => docListeners.push({ ev, fn, cap }),
    removeEventListener: (ev, fn) => {
      const idx = docListeners.findIndex((l) => l.ev === ev && l.fn === fn)
      if (idx >= 0) docListeners.splice(idx, 1)
    },
  }
  try {
    let closed = 0
    const effects = []
    const cc = createControlCenter({
      h: fakeH,
      React: { useEffect: (fn) => effects.push(fn) },
      onClose: () => {
        closed += 1
      },
    })
    cc.ControlCenterPopover({ open: true })
    const cleanups = effects.map((fn) => fn()).filter((c) => typeof c === 'function')
    const pd = docListeners.find((l) => l.ev === 'pointerdown' && l.cap === true)
    assert.ok(pd, 'ControlCenterPopover attaches capture-phase document pointerdown listener')
    // Clicking inside Control Center or its toggle button does NOT close
    pd.fn({ target: { closest: (sel) => (sel.includes('data-fm-control-center="1"') ? {} : null) } })
    pd.fn({ target: { closest: (sel) => (sel.includes('data-fm-control-center-toggle="1"') ? {} : null) } })
    assert.equal(closed, 0)
    // Clicking inside Workspace Manager or anywhere outside DOES close
    pd.fn({ target: { closest: () => null } })
    assert.equal(closed, 1, 'outside pointerdown closes Control Center even in Workspace Manager')
    for (const cleanup of cleanups) cleanup()
  } finally {
    globalThis.document = prevDoc
  }
})

test('QA6-light-mode-complete: mountChunkStyle keeps theme-light last & LIGHT_THEME_CSS beats inline glass + covers Finder & Workspace Manager (Solid + Glass)', async () => {
  const { LIGHT_THEME_CSS } = await import('../src/ui/styles-light.js')
  const appSrc = fs.readFileSync(path.join(process.cwd(), 'src/app.js'), 'utf8')
  const mountIdx = appSrc.indexOf('function mountChunkStyle(')
  const mountSlice = appSrc.slice(mountIdx, mountIdx + 1200)
  assert.ok(
    mountSlice.includes("'theme-light'") && mountSlice.includes('insertBefore'),
    'mountChunkStyle inserts non-theme-light chunk styles before theme-light so Light Mode always cascades last',
  )

  // Specificity prefix strictly beats inline `.fm-root[data-fm-theme="glass"] .foo` (0,3,0)
  assert.ok(
    LIGHT_THEME_CSS.includes('.fm-root[data-fm-appearance="light"][data-fm-theme]'),
    'LIGHT_THEME_CSS uses [data-fm-appearance="light"][data-fm-theme] specificity so Light overrides inline glass rules',
  )

  // Previously broken Finder / Chrome / Preview / AI / Toaster / Prism selectors
  const requiredFinderSelectors = [
    '.fm-brand-btn',
    '.fm-head-btn',
    '.fm-icon-btn',
    '.fm-panel-toggles',
    '.fm-panel-toggle',
    '.fm-sb-title-btn',
    '.fm-sb-hidden-count',
    '.fm-breadcrumb-bar',
    '.fm-path-edit',
    '.fm-search-input',
    '.fm-prism-toggle',
    '.fm-toolbar-prism-btn',
    '.fm-toaster-collapse-btn',
    '.fm-toaster-popover',
    '.fm-preview-body',
    '.fm-preview-open',
    '.fm-ai-bubble',
    '.fm-cmd',
  ]
  for (const sel of requiredFinderSelectors) {
    assert.ok(LIGHT_THEME_CSS.includes(sel), 'LIGHT_THEME_CSS covers Finder/chrome selector: ' + sel)
  }

  // Previously broken Workspace Manager Solid & Glass selectors
  const requiredWmSelectors = [
    '.fm-wm-head',
    '.fm-wm-title',
    '.fm-wm-btn',
    '.fm-wm-col-left',
    '.fm-wm-col-center',
    '.fm-wm-col-right',
    '.fm-wm-split',
    '.fm-wm-toolbar',
    '.fm-wm-modes',
    '.fm-wm-mode-btn',
    '.fm-wm-search',
    '.fm-wm-filter',
    '.fm-wm-sort',
    '.fm-wm-toggle',
    '.fm-wm-selected',
    '.fm-wm-content',
    '.fm-wm-list-head',
    '.fm-wm-row',
    '.fm-wm-cell',
    '.fm-wm-cell-name',
    '.fm-wm-session-row',
    '.fm-wm-card-session',
    '.fm-wm-card-user',
    '.fm-wm-card-ai',
    '.fm-wm-card-workname',
    '.fm-wm-pv-pane',
    '.fm-wm-pv-head',
    '.fm-wm-pv-seg',
    '.fm-wm-pv-seg-btn',
    '.fm-wm-pv-session-card',
    '.fm-wm-pv-session-ai',
    '.fm-wm-sup-head',
    '.fm-wm-sup-mini-btn',
    '.fm-wm-sup-msg-user',
    '.fm-wm-sup-msg-assistant',
    '.fm-wm-sup-msg-text',
    '.fm-wm-sup-composer',
  ]
  for (const sel of requiredWmSelectors) {
    assert.ok(LIGHT_THEME_CSS.includes(sel), 'LIGHT_THEME_CSS covers Workspace Manager selector: ' + sel)
  }
})

test('QA7-grid-alignment-and-click-preview: symmetric file grid tracks, click-to-preview files & folders (including search & already-selected), and entering folder clears preview', async () => {
  const { FILES_BODY_CSS, FILES_FINDER_CSS } = await import('../src/ui/styles/files.js')
  const { createSelectionService } = await import('../src/files/selection.js')
  const { createEntryItem } = await import('../src/files/entry-item.js')

  // Imp 3: balanced horizontal grid with no right-edge gap (zoomable via --fm-cell-w)
  assert.ok(
    FILES_BODY_CSS.includes('grid-template-columns:repeat(auto-fill,minmax(var(--fm-cell-w,76px),1fr))') &&
      FILES_BODY_CSS.includes('justify-items:center'),
    'FILES_BODY_CSS distributes leftover horizontal width evenly with zoomable minmax(--fm-cell-w,1fr) + justify-items:center',
  )

  // Imp 4a: clicking files, folders, and recursive search results refreshes preview cleanly
  const folderEntry = { name: 'docs', path: 'D:\\Proj\\docs', dir: true }
  const fileEntry = { name: 'readme.md', path: 'D:\\Proj\\readme.md', dir: false, size: 120 }
  const searchEntry = { name: 'deep.ts', path: 'D:\\Proj\\src\\deep.ts', dir: false, size: 80 }
  const state = {
    focusId: 'w1',
    selection: [],
    anchor: null,
    windows: [
      {
        id: 'w1',
        kind: 'folder',
        path: 'D:\\Proj',
        entries: [folderEntry, fileEntry],
        searchResults: [searchEntry],
        selection: [],
        previewOn: true,
        previewPath: fileEntry.path,
        previewData: { kind: 'text', text: 'old' },
      },
    ],
  }
  const previewCalls = []
  const sel = createSelectionService({
    getState: () => state,
    patch: (p) => Object.assign(state, p),
    windowById: (id) => state.windows.find((w) => w.id === id) || null,
    patchWindow: (id, p) => {
      const w = state.windows.find((x) => x.id === id)
      if (w) Object.assign(w, p)
    },
    loadPreview: async (_id, entry, opts) => {
      previewCalls.push({ path: entry && entry.path, dir: Boolean(entry && entry.dir), opts: opts || null })
    },
  })

  // Clicking a folder when file preview is already open MUST preview the folder summary!
  sel.selectOnly(folderEntry.path, 'w1')
  assert.equal(previewCalls.length, 1, 'clicking folder triggers loadPreview even when file preview is already loaded')
  assert.equal(previewCalls[0].path, folderEntry.path)
  assert.equal(previewCalls[0].opts && previewCalls[0].opts.allowDirSummary, true)

  // Clicking a recursive search result MUST also trigger loadPreview!
  sel.selectOnly(searchEntry.path, 'w1')
  assert.equal(previewCalls.length, 2, 'clicking recursive search result triggers loadPreview')
  assert.equal(previewCalls[1].path, searchEntry.path)

  // Clicking an ALREADY-selected single entry in EntryItem refreshes preview (e.g. after clearing preview)
  let refreshedCount = 0
  const itemMod = createEntryItem({
    h: fakeH,
    React: { useEffect: () => {} },
    getState: () => state,
    patch: () => {},
    t: (k) => k,
    samePath: (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase(),
    selection: {
      getSelection: () => [fileEntry.path],
      refreshPreviewForSelection: () => {
        refreshedCount += 1
      },
    },
    drag: { blocked: () => false, isEmpty: () => true, getSelection: () => [] },
    mutations: { commitRename: async () => {} },
    glyphFor: () => '📄',
    icons: { iconOf: () => ({ glyph: '📄' }) },
  })
  const node = itemMod.EntryItem({
    entry: fileEntry,
    surfaceId: 'w1',
    selected: true,
    onSelect: () => {},
    onOpen: () => {},
    onMenu: () => {},
  })
  node.props.onPointerDown({ button: 0, detail: 1 })
  assert.equal(refreshedCount, 1, 'clicking already-selected single entry refreshes preview')

  // Imp 4b: onOpenFolderInWindow clears preview state immediately
  const appSrc = fs.readFileSync(path.join(process.cwd(), 'src/app.js'), 'utf8')
  const openIdx = appSrc.indexOf('onOpenFolderInWindow:')
  const openSlice = appSrc.slice(openIdx, openIdx + 700)
  assert.ok(
    openSlice.includes("previewPath: ''") &&
      openSlice.includes('previewData: null') &&
      openSlice.includes('navigateWindow'),
    'onOpenFolderInWindow clears previewPath & previewData before navigating so button gives instant feedback',
  )
})

test('QA8-real-drives-and-network-icons: parseDriveInfoJson & buildSidebarSections display real volume labels and distinguish Local vs Network vs Removable icons', async () => {
  const core = await import('../lib/core.js')
  const { buildSidebarSections, renderSidebarIconSvg } = await import('../src/files/breadcrumbs.js')
  const chromeIcons = await import('../src/ui/chrome-icons.js')

  assert.equal(typeof core.parseDriveInfoJson, 'function', 'lib/core.js exports parseDriveInfoJson')
  assert.equal(typeof core.listDrivesDetailed, 'function', 'lib/core.js exports listDrivesDetailed')
  assert.equal(typeof chromeIcons.networkDriveSvg, 'function', 'chrome-icons exports networkDriveSvg')
  assert.equal(typeof chromeIcons.removableDriveSvg, 'function', 'chrome-icons exports removableDriveSvg')

  const parsed = core.parseDriveInfoJson(
    JSON.stringify([
      { name: 'C:', path: 'C:\\', label: '', kind: 'Fixed' },
      { name: 'F:', path: 'F:\\', label: '下载', kind: 'Fixed' },
      { name: 'I:', path: 'I:\\', label: 'SDcard', kind: 'Removable' },
      { name: 'Y:', path: 'Y:\\', label: '核心数据', kind: 'Network' },
      { name: 'Z:', path: 'Z:\\', label: '', kind: 'Network' },
    ]),
  )
  assert.equal(parsed.length, 5)
  assert.equal(parsed[1].label, '下载')
  assert.equal(parsed[1].driveType, 'fixed')
  assert.equal(parsed[2].driveType, 'removable')
  assert.equal(parsed[3].label, '核心数据')
  assert.equal(parsed[3].driveType, 'network')

  // Single-object PowerShell JSON output is handled safely
  const single = core.parseDriveInfoJson(JSON.stringify({ name: 'C:', path: 'C:\\', label: 'OS', kind: 'Fixed' }))
  assert.equal(single.length, 1)
  assert.equal(single[0].label, 'OS')

  const sections = buildSidebarSections({ drives: parsed }, [])
  const loc = sections.find((s) => s.id === 'drives')
  assert.ok(loc, 'drives section exists')
  assert.deepEqual(
    loc.items.map((it) => ({ label: it.label, icon: it.icon })),
    [
      { label: '本地磁盘 (C:)', icon: 'drive' },
      { label: '下载 (F:)', icon: 'drive' },
      { label: 'SDcard (I:)', icon: 'removable' },
      { label: '核心数据 (Y:)', icon: 'network' },
      { label: '网络位置 (Z:)', icon: 'network' },
    ],
  )

  const localSvg = JSON.stringify(renderSidebarIconSvg(fakeH, 'drive'))
  const netSvg = JSON.stringify(renderSidebarIconSvg(fakeH, 'network'))
  const remSvg = JSON.stringify(renderSidebarIconSvg(fakeH, 'removable'))
  assert.notEqual(localSvg, netSvg, 'network drive icon differs from local drive icon')
  assert.notEqual(localSvg, remSvg, 'removable drive icon differs from local drive icon')
})

test('QA9-motion-choreography-and-stack-children: stack inner expand/collapse motion, window open/close/panel-toggle animations, snap preview morph, WM enter, popover bloom & search stretch', async () => {
  const { MOTION_CSS } = await import('../src/ui/styles/motion.js')
  const { FILES_FINDER_CSS } = await import('../src/ui/styles/files.js')
  const { DESKTOP_CSS } = await import('../src/ui/styles-core.js')
  const { OVERLAYS_CSS } = await import('../src/ui/styles-overlays.js')
  const { TOASTER_CSS } = await import('../src/ui/styles-toaster.js')
  const { SUPERVISOR_CSS } = await import('../src/ui/styles-supervisor.js')
  const { createPanelActions } = await import('../src/windows/panel-actions.js')
  const { emptyPanelState, createWindowState } = await import('../src/windows/panel-state.js')
  const { createPanelRuntime } = await import('../src/windows/panel-runtime.js')

  // 1. Search stretch animation (from P1 prototype: 112px -> 182px on focus-within / is-open)
  assert.ok(
    FILES_FINDER_CSS.includes('.fm-search-wrap:focus-within,.fm-search-wrap.is-open') &&
      FILES_FINDER_CSS.includes('transition:width '),
    'FILES_FINDER_CSS includes smooth search bar stretch transition',
  )
  const frameSrc = fs.readFileSync(path.join(process.cwd(), 'src/windows/frame.js'), 'utf8')
  assert.ok(
    frameSrc.includes("'fm-search-wrap' + (searchQuery ? ' is-open' : '')"),
    'WindowFrame adds is-open class to .fm-search-wrap when searchQuery is non-empty',
  )
  assert.ok(
    frameSrc.includes('anim-open') && frameSrc.includes('is-flight-animating'),
    'WindowFrame applies anim-open + glass flight backing on initial window mount and clears after animation',
  )

  // 2. Popovers & Workspace Manager & Sidebar & ToasterRail animations
  assert.ok(
    MOTION_CSS.includes('@keyframes fm-wm-enter') && SUPERVISOR_CSS.includes('fm-wm-enter'),
    'Workspace Manager has smooth macOS enter animation (backwards fill, zero persistent transform)',
  )
  assert.ok(
    MOTION_CSS.includes('@keyframes fm-sidebar-in') && FILES_FINDER_CSS.includes('fm-sidebar-in'),
    'Docked Finder sidebar animates smoothly on expand',
  )
  assert.ok(
    TOASTER_CSS.includes('.fm-toaster-rail{') &&
      TOASTER_CSS.includes('fm-rail-in-right') &&
      TOASTER_CSS.includes('.fm-toaster-popover{') &&
      TOASTER_CSS.includes('fm-pop-bloom'),
    'ToasterRail has crisp fixed-width drawer animation and Toaster popover has bloom animation',
  )
  assert.ok(
    OVERLAYS_CSS.includes('.fm-balance-popover{') && OVERLAYS_CSS.includes('animation:fm-pop-bloom'),
    'Balance popover has bloom animation',
  )
  assert.ok(
    DESKTOP_CSS.includes('.fm-ws-popover{') && DESKTOP_CSS.includes('.fm-toaster-overflow-pop{'),
    'Workspace & Toaster overflow popovers exist in DESKTOP_CSS',
  )
  assert.ok(
    MOTION_CSS.includes('.fm-panel-toggle:active') && MOTION_CSS.includes('.fm-toaster-capsule:active'),
    'Panel toggles and Toaster buttons have tactile micro-press feedback',
  )

  // 3. Snap preview preserves last bounds instead of resetting to 0x0 at (0,0) for smooth morphing
  const desktopSrc = fs.readFileSync(path.join(process.cwd(), 'src/desktop/desktop.js'), 'utf8')
  assert.ok(
    desktopSrc.includes('lastSnapBoundsRef') && !desktopSrc.includes("width: '0px', height: '0px'"),
    'Desktop preserves lastSnapBoundsRef so snap preview morphs smoothly between zones without resetting to 0x0',
  )

  // 4. Desktop stacks inner children expand/collapse motion
  assert.ok(
    desktopSrc.includes('stackOriginRef') && desktopSrc.includes('collapseExpandedStack'),
    'Desktop animates stack inner children fanning out from & collapsing back into stack origin',
  )

  // 5. Close window animates with anim-close + is-flight-animating in real browser DOM
  const appSrc = fs.readFileSync(path.join(process.cwd(), 'src/app.js'), 'utf8')
  const closeIdx = appSrc.indexOf('function closeWindow(')
  const closeSlice = appSrc.slice(closeIdx, closeIdx + 1200)
  assert.ok(
    closeSlice.includes('anim-close') && closeSlice.includes('is-flight-animating'),
    'closeWindow plays crisp close animation with glass flight backing in real browser DOM',
  )

  // 6. Panel toggle invokes onAnimateGeometry when floating window expands/shrinks
  const ps = emptyPanelState()
  const mw = createWindowState({ id: 'w-anim', path: 'D:\\Proj', w: 680, h: 520 })
  const appState = {
    windows: [
      { id: 'w-anim', kind: 'folder', path: 'D:\\Proj', x: 100, y: 60, w: 680, h: 520, maximized: false, tile: null },
    ],
    panelState: { ...ps, windows: { 'w-anim': mw } },
  }
  const rt = createPanelRuntime({
    getState: () => appState,
    patch: (p) => Object.assign(appState, p),
    availablePanels: () => ({ ai: true, files: true, preview: true }),
    previewAvailable: () => true,
  })
  const animCalls = []
  const actions = createPanelActions({
    getState: () => appState,
    patch: (p) => Object.assign(appState, p),
    windowById: (id) => appState.windows.find((w) => w.id === id) || null,
    patchWindow: (id, p) => {
      const w = appState.windows.find((x) => x.id === id)
      if (w) Object.assign(w, p)
    },
    runtime: rt,
    canvasBounds: () => ({ w: 1440, h: 900 }),
    availablePanels: () => ({ ai: true, files: true, preview: true }),
    previewAvailable: () => true,
    setTip: () => {},
    onAnimateGeometry: (winId, fromGeo, toGeo) => animCalls.push({ winId, fromGeo, toGeo }),
  })
  actions.togglePanel('w-anim', 'preview')
  assert.equal(animCalls.length, 1, 'togglePanel triggers onAnimateGeometry when window width changes')
  assert.ok(animCalls[0].toGeo.w > animCalls[0].fromGeo.w)
})

test('QA10-light-markdown-and-ai-glass-perf: Light Mode adapts Markdown headings/tables/code/deliverables/queue; AI inline cards drop nested backdrop-filter & win::before isolates compositor layer', async () => {
  const { LIGHT_THEME_CSS } = await import('../src/ui/styles-light.js')
  const { AI_CSS, PRISM_EAGER_CSS } = await import('../src/ui/styles/ai.js')
  const { WINDOWS_CHROME_CSS } = await import('../src/ui/styles/windows.js')

  // Bug 1: Light Mode (Solid + Glass) adapts Markdown headings, tables, inline code, code blocks, changed files, deliverables & queue
  const requiredLightMdSelectors = [
    '.fm-ai-md .fm-ai-h',
    '.fm-ai-md .fm-ai-quote',
    '.fm-ai-md .fm-ai-rule',
    '.fm-ai-table-wrap',
    '.fm-ai-table th',
    '.fm-ai-table td',
    '.fm-ai-inline-code',
    '.fm-ai-code',
    '.fm-ai-code-wrap',
    '.fm-ai-native-code-block',
    '.fm-code-fallback',
    '.fm-ai-pre',
    '.fm-changed',
    '.fm-changed-head',
    '.fm-changed-title',
    '.fm-changed-item',
    '.fm-delivered-file',
    '.fm-delivered-menu',
    '.fm-ai-usage-popover',
    '.fm-queue-panel',
    '.fm-code-virtual',
    '.fm-code-wrap-textarea',
    '.ledger-table',
  ]
  for (const sel of requiredLightMdSelectors) {
    assert.ok(LIGHT_THEME_CSS.includes(sel), 'LIGHT_THEME_CSS adapts Markdown/code/table selector: ' + sel)
  }
  assert.ok(
    LIGHT_THEME_CSS.includes('.fm-root[data-fm-theme="glass"][data-fm-appearance="light"] .fm-ai-table-wrap'),
    'Light Glass overrides dark glass .fm-ai-table-wrap background',
  )

  // Bug 5: No nested per-card backdrop-filter inside scrolling/resizing AI panels (causes Chromium Viz color blocks)
  const forbiddenNestedBackdropRules = [
    /\.fm-ai-io-card\{[^}]*backdrop-filter/,
    /\.fm-ai-present-output\{[^}]*backdrop-filter/,
    /\.fm-ai-tool-primitive-card[^}]*\{[^}]*backdrop-filter/,
    /\.fm-ai-turn-trigger\{[^}]*backdrop-filter/,
    /\.fm-ai-details\{[^}]*backdrop-filter/,
    /\.fm-delivered-file\{[^}]*backdrop-filter/,
    /\.fm-ai-native-code-block\{[^}]*backdrop-filter/,
    /\.fm-ai-code-wrap\{[^}]*backdrop-filter/,
    /\.fm-queue-panel\{[^}]*backdrop-filter/,
    /\.fm-tab-close\{[^}]*backdrop-filter/,
    /\.fm-ai-jump\{[^}]*backdrop-filter/,
  ]
  for (const re of forbiddenNestedBackdropRules) {
    assert.equal(re.test(AI_CSS), false, 'AI_CSS must not stack nested backdrop-filter matching ' + re)
  }
  assert.ok(
    /\.fm-root\[data-fm-theme="glass"\] \.fm-win::before\{[^}]*contain:strict[^}]*transform:translateZ\(0\)/.test(
      WINDOWS_CHROME_CSS,
    ),
    'Glass .fm-win::before isolates compositor layer with contain:strict;transform:translateZ(0)',
  )
})

test('QA11-live-glass-flight-and-popover-exit: live frosted glass during win/WM animations, unified exit animations on popovers/menus/slash/mention & tactile session/composer button motion', async () => {
  const { WINDOWS_CHROME_CSS } = await import('../src/ui/styles/windows.js')
  const { LIGHT_THEME_CSS } = await import('../src/ui/styles-light.js')
  const { SUPERVISOR_CSS } = await import('../src/ui/styles-supervisor.js')
  const { MOTION_CSS } = await import('../src/ui/styles/motion.js')
  const { AI_CSS, PRISM_EAGER_CSS } = await import('../src/ui/styles/ai.js')
  const { usePresence } = await import('../src/ui/presence.js')

  // Bug 3: Glass windows & Workspace Manager keep LIVE backdrop-filter on the animating element itself (not opaque graphite!)
  assert.ok(
    /\.fm-root\[data-fm-theme="glass"\] \.fm-win\.is-flight-animating\{[^}]*backdrop-filter:blur\(/.test(
      WINDOWS_CHROME_CSS,
    ),
    'Dark Glass puts live backdrop-filter directly on .fm-win.is-flight-animating during open/close/restore',
  )
  assert.ok(
    /\.fm-root\[data-fm-theme="glass"\]\[data-fm-appearance="light"\] \.fm-win\.is-flight-animating\{[^}]*backdrop-filter:blur\(/.test(
      LIGHT_THEME_CSS,
    ),
    'Light Glass puts live backdrop-filter directly on .fm-win.is-flight-animating during open/close/restore',
  )
  assert.ok(
    /\.fm-wm\[data-fm-wm-theme="glass"\]\.is-wm-animating\{[^}]*backdrop-filter:blur\(/.test(SUPERVISOR_CSS),
    'Dark Glass puts live backdrop-filter directly on .fm-wm.is-wm-animating during enter/exit',
  )
  assert.ok(
    /\.fm-wm\[data-fm-wm-theme="glass"\]\.is-wm-animating\{[^}]*backdrop-filter:blur\(/.test(LIGHT_THEME_CSS),
    'Light Glass puts live backdrop-filter directly on .fm-wm.is-wm-animating during enter/exit',
  )

  // Imp 2: usePresence behaves synchronously in non-DOM test env and supports latched values
  assert.deepEqual(usePresence(null, true, 130, { a: 1 }), { mounted: true, closing: false, value: { a: 1 } })
  assert.deepEqual(usePresence(null, false, 130, null), { mounted: false, closing: false, value: null })

  // Imp 2 & Imp 6: Popover / Menu / Slash / Mention enter + exit keyframes & classes
  assert.ok(MOTION_CSS.includes('@keyframes fm-pop-close'), 'MOTION_CSS defines downward popover exit keyframe')
  assert.ok(MOTION_CSS.includes('@keyframes fm-pop-up-bloom'), 'MOTION_CSS defines upward popup enter keyframe')
  assert.ok(MOTION_CSS.includes('@keyframes fm-pop-up-close'), 'MOTION_CSS defines upward popup exit keyframe')
  assert.ok(MOTION_CSS.includes('@keyframes fm-wm-exit'), 'MOTION_CSS defines Workspace Manager exit keyframe')
  const requiredClosingClasses = [
    '.fm-cc-pop.is-closing',
    '.fm-wallpaper-popover.is-closing',
    '.fm-balance-popover.is-closing',
    '.fm-toaster-popover.is-closing',
    '.fm-toaster-all-drawer.is-closing',
    '.fm-toaster-overflow-pop.is-closing',
    '.fm-ws-popover.is-closing',
    '.fm-min-overflow-pop.is-closing',
    '.fm-menu.is-closing',
    '.fm-loc-pop.is-closing',
    '.fm-mention-menu.is-closing',
    '.fm-cmd-add-menu.is-closing',
    '.fm-tabs-dropup.is-closing',
  ]
  for (const sel of requiredClosingClasses) {
    assert.ok(MOTION_CSS.includes(sel), 'MOTION_CSS wires exit animation for ' + sel)
  }

  // Imp 6: Upward bloom on /, @, +, session dropup + tactile micro-motion on session tabs, + tab, composer buttons
  assert.ok(
    MOTION_CSS.includes('.fm-mention-menu,.fm-cmd-add-menu,.fm-tabs-dropup{animation:fm-pop-up-bloom'),
    '/, @, + and session dropup menus have smooth upward bloom enter animation',
  )
  assert.ok(
    MOTION_CSS.includes('.fm-tab:active') &&
      MOTION_CSS.includes('.fm-tab-new:active') &&
      MOTION_CSS.includes('.fm-cmd-add:active:not(:disabled)') &&
      MOTION_CSS.includes('.fm-cmd-primary:active:not(:disabled)'),
    'Session tabs, new-session button, and composer +/send buttons have tactile press micro-motion',
  )
  assert.ok(
    AI_CSS.includes('.fm-tab{') &&
      AI_CSS.includes('transition:') &&
      AI_CSS.includes('.fm-cmd-add[aria-expanded="true"] svg{transform:rotate(45deg)}'),
    'AI_CSS adds smooth button transitions and composer + icon rotation',
  )
})

test('QA12-sort-flip-drawers-and-pane-spring: virtualized sort FLIP works, narrow ToasterRail preserves 28px flex footprint, symmetric drawers have no width-reflow & pane toggles spring on maximized/tiled windows', async () => {
  const { FILES_FINDER_CSS } = await import('../src/ui/styles/files.js')
  const { TOASTER_CSS } = await import('../src/ui/styles-toaster.js')
  const { MOTION_CSS } = await import('../src/ui/styles/motion.js')
  const { WINDOWS_LAYOUT_CSS } = await import('../src/ui/styles/windows.js')
  const { PREVIEW_CSS } = await import('../src/ui/styles/preview-trash.js')
  const { createToasterRail } = await import('../src/toaster/rail.js')
  const { createPanelActions } = await import('../src/windows/panel-actions.js')
  const { emptyPanelState, createWindowState } = await import('../src/windows/panel-state.js')
  const { createPanelRuntime } = await import('../src/windows/panel-runtime.js')

  // Bug 6: File panel FLIP works on virtualized (>120 item) folders & uses WAAPI animate() in flip-motion.js
  const frameSrc = fs.readFileSync(path.join(process.cwd(), 'src/windows/frame.js'), 'utf8')
  assert.equal(
    /fileOrderSignature\s*=\s*isTrash\s*\|\|\s*virtSlice\.virtualized/.test(frameSrc),
    false,
    'frame.js must not blank fileOrderSignature when virtSlice.virtualized is true',
  )
  const flipBlock = frameSrc.slice(frameSrc.indexOf('const fileOrderSignature'), frameSrc.indexOf('const mentionMenu'))
  assert.equal(
    flipBlock.includes('virtSlice.virtualized ||'),
    false,
    'useFlipList must not be disabled on virtualized folders',
  )
  assert.ok(
    flipBlock.includes('sortKey') && flipBlock.includes('sortDir'),
    'fileOrderSignature incorporates sortKey and sortDir cleanly',
  )
  const flipSrc = fs.readFileSync(path.join(process.cwd(), 'src/ui/flip-motion.js'), 'utf8')
  assert.ok(
    flipSrc.includes("typeof node.animate === 'function'") && flipSrc.includes('data-fm-reduced-motion="1"'),
    'flip-motion.js uses compositor WAAPI animate() when available and respects native reduced-motion toggle',
  )

  // Bug 4: Expanded narrowOverlay ToasterRail wraps in 28px .fm-toaster-overlay-host so .fm-win-body width never shifts
  const fakeReact = {
    useRef: (init) => ({ current: init }),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
  }
  const railMod = createToasterRail({
    h: fakeH,
    React: fakeReact,
    getState: () => ({
      toaster: {
        enabled: true,
        toasters: [{ id: 't1', name: 'TestToaster', railPinned: true, enabled: true }],
        placements: { railPrefs: { collapsed: false, side: 'right', columns: 1 } },
        activeSummary: { byToaster: {} },
        dock: { items: [] },
      },
      workspaces: [{ path: 'D:\\Proj', name: 'Proj' }],
    }),
    toasterClient: {
      resolveWorkspaceKey: () => 'd:/proj',
      resolveDockKey: () => 'd:/proj',
      updatePlacement: () => {},
      handleOutputs: () => {},
      openPopover: () => {},
    },
    drag: { isEmpty: () => true, isToasterDragging: () => false },
    t: (k) => k,
  })
  const expandedOverlayTree = railMod.ToasterRail({ win: { id: 'w1', path: 'D:\\Proj' }, narrowOverlay: true })
  assert.equal(
    expandedOverlayTree.props.className,
    'fm-toaster-overlay-host',
    'expanded narrowOverlay ToasterRail reserves exact 24px flex footprint via .fm-toaster-overlay-host',
  )
  assert.ok(
    FILES_FINDER_CSS.includes('.fm-toaster-overlay-host{flex:0 0 24px;width:24px'),
    'FILES_FINDER_CSS sizes .fm-toaster-overlay-host to exact 24px collapsed strip width (zero 4px jump)',
  )

  // Imp 1: Symmetric Finder sidebar drawer close & zero-reflow GPU ToasterRail drawer (no per-frame margin/width reflow)
  assert.ok(
    MOTION_CSS.includes('@keyframes fm-sidebar-out') &&
      MOTION_CSS.includes('@keyframes fm-rail-in-right') &&
      MOTION_CSS.includes('@keyframes fm-rail-out-right') &&
      MOTION_CSS.includes('@keyframes fm-rail-collapsed-in') &&
      FILES_FINDER_CSS.includes('.fm-sidebar:not(.is-overlay).is-closing') &&
      FILES_FINDER_CSS.includes('.fm-sidebar.is-overlay.is-closing'),
    'Finder sidebar & ToasterRail have symmetric open/close drawer animations',
  )
  const railKeyframes = MOTION_CSS.match(/@keyframes fm-rail-(?:in|out)-(?:left|right)\{[^}]+\}/g) || []
  assert.equal(railKeyframes.length, 4, 'MOTION_CSS defines all 4 directional ToasterRail keyframes')
  for (const kf of railKeyframes) {
    assert.equal(/\bmargin-(?:left|right)\b/.test(kf), false, `ToasterRail keyframe must NOT animate margin: ${kf}`)
    assert.ok(/\btransform:translateX/.test(kf), `ToasterRail keyframe runs on GPU transform: ${kf}`)
  }
  assert.equal(
    /\.fm-toaster-rail\{[^}]*transition:[^}]*width/.test(TOASTER_CSS),
    false,
    'ToasterRail drops slow width-transition that re-wrapped text mid-frame',
  )
  assert.ok(
    TOASTER_CSS.includes('fm-rail-in-right') &&
      TOASTER_CSS.includes(
        '.fm-toaster-rail:not(.is-overlay).is-closing{position:relative;z-index:4;margin-right:calc((var(--fm-rail-w,140px) - 24px) * -1)',
      ) &&
      TOASTER_CSS.includes(
        '.fm-toaster-rail:not(.is-overlay).is-left.is-closing{margin-right:0;margin-left:calc((var(--fm-rail-w,140px) - 24px) * -1)',
      ) &&
      TOASTER_CSS.includes('.fm-toaster-rail.is-collapsed.is-just-collapsed{animation:fm-rail-collapsed-in'),
    'ToasterRail collapses flex footprint to exact 24px in one frame, slides out on GPU, and fades in collapsed strip with zero second jitter',
  )

  // Imp 3: Maximized/tiled panel toggles emit prevPaneWidths & nextPaneWidths for geometric spring (no opacity-only reveal)
  assert.equal(WINDOWS_LAYOUT_CSS.includes('fm-pane-reveal'), false, '.fm-ai-panel drops opacity-only reveal')
  assert.equal(PREVIEW_CSS.includes('fm-pane-reveal'), false, '.fm-preview drops opacity-only reveal')

  const ps = emptyPanelState()
  const mw = createWindowState({ id: 'w-max-spring', path: 'D:\\Proj', w: 1200, h: 720 })
  const appState = {
    windows: [
      {
        id: 'w-max-spring',
        kind: 'folder',
        path: 'D:\\Proj',
        x: 8,
        y: 8,
        w: 1200,
        h: 720,
        maximized: true,
        tile: null,
      },
    ],
    panelState: { ...ps, windows: { 'w-max-spring': mw } },
  }
  const rt = createPanelRuntime({
    getState: () => appState,
    patch: (p) => Object.assign(appState, p),
    availablePanels: () => ({ ai: true, files: true, preview: true }),
    previewAvailable: () => true,
  })
  const calls = []
  const actions = createPanelActions({
    getState: () => appState,
    patch: (p) => Object.assign(appState, p),
    windowById: (id) => appState.windows.find((w) => w.id === id) || null,
    patchWindow: (id, p) => {
      const w = appState.windows.find((x) => x.id === id)
      if (w) Object.assign(w, p)
    },
    runtime: rt,
    canvasBounds: () => ({ w: 1280, h: 800 }),
    availablePanels: () => ({ ai: true, files: true, preview: true }),
    previewAvailable: () => true,
    setTip: () => {},
    onAnimateGeometry: (winId, fromGeo, toGeo, opts) => calls.push({ winId, fromGeo, toGeo, opts }),
  })
  actions.togglePanel('w-max-spring', 'preview')
  assert.equal(calls.length, 1, 'maximized panel toggle still invokes onAnimateGeometry for geometric pane spring')
  assert.equal(calls[0].opts.prevPaneWidths.preview, 0, 'newly shown preview starts from 0px')
  assert.ok(calls[0].opts.nextPaneWidths.preview > 0, 'newly shown preview springs to positive solved width')
  assert.ok(
    calls[0].opts.prevPaneWidths.files > calls[0].opts.nextPaneWidths.files,
    'sibling files pane springs smoothly from wider to narrower width',
  )
})

test('QA13-stacks-full-motion-shortcuts-icons-and-prism-root: >28 stack items animate, first-file icon renders, apps/folder-shortcuts stay unstacked & file-shortcuts classify, orange toaster drop removed & root Prism disabled', async () => {
  const core = await import('../lib/core.js')
  const { buildDesktopStacks, classifyDesktopFile, isUnstackedDesktopEntry } =
    await import('../src/desktop/desktop-stacks.js')
  const { DESKTOP_CSS } = await import('../src/ui/styles-core.js')
  const { AI_CSS, PRISM_EAGER_CSS } = await import('../src/ui/styles/ai.js')
  const { createWindowFrame } = await import('../src/windows/frame.js')

  // Bug 2: Desktop stack expand/collapse motion has NO 28-item cap
  const desktopSrc = fs.readFileSync(path.join(process.cwd(), 'src/desktop/desktop.js'), 'utf8')
  assert.equal(
    desktopSrc.includes('Math.min(children.length, 28)'),
    false,
    'desktop.js must animate ALL stack children beyond 28 items',
  )
  assert.ok(
    desktopSrc.includes('fm-stack-lead-glyph') && desktopSrc.includes('icons.attachIcon'),
    'desktop.js renders the actual first-file icon/thumbnail inside .fm-stack-card.c-front',
  )

  // Bug 7: Legacy orange fm-toaster-folder-drop highlight is removed
  const entryItemSrc = fs.readFileSync(path.join(process.cwd(), 'src/files/entry-item.js'), 'utf8')
  assert.equal(entryItemSrc.includes('fm-toaster-folder-drop'), false, 'entry-item.js drops legacy orange highlight')
  assert.equal(
    DESKTOP_CSS.includes('.fm-toaster-folder-drop'),
    false,
    'DESKTOP_CSS removes .fm-toaster-folder-drop rule',
  )

  // Imp 4: Host .lnk parser + Desktop Stacks classification
  assert.equal(typeof core.parseShortcutMetaJson, 'function', 'lib/core.js exports parseShortcutMetaJson')
  const metaMap = core.parseShortcutMetaJson(
    JSON.stringify([
      { name: 'Chrome.lnk', target: 'C:\\Program Files\\Chrome\\chrome.exe', isDir: false },
      { name: 'WorkDir.lnk', target: 'D:\\Projects', isDir: true },
      { name: 'Poster.lnk', target: 'D:\\Art\\poster.png', isDir: false },
      { name: 'Spec.lnk', target: 'D:\\Docs\\spec.pdf', isDir: false },
      { name: 'Index.lnk', target: 'D:\\Code\\index.ts', isDir: false },
    ]),
  )
  assert.equal(metaMap.get('chrome.lnk').kind, 'app')
  assert.equal(metaMap.get('workdir.lnk').kind, 'dir')
  assert.deepEqual(metaMap.get('poster.lnk'), { kind: 'file', targetExt: 'png' })
  assert.deepEqual(metaMap.get('spec.lnk'), { kind: 'file', targetExt: 'pdf' })
  assert.deepEqual(metaMap.get('index.lnk'), { kind: 'file', targetExt: 'ts' })

  assert.equal(isUnstackedDesktopEntry({ name: 'Docs', dir: true }), true)
  assert.equal(isUnstackedDesktopEntry({ name: 'App.exe', dir: false }), true)
  assert.equal(isUnstackedDesktopEntry({ name: 'WebApp.url', dir: false }), true)
  assert.equal(
    isUnstackedDesktopEntry({ name: 'Chrome.lnk', dir: false, shortcut: { kind: 'app', targetExt: 'exe' } }),
    true,
  )
  assert.equal(
    isUnstackedDesktopEntry({ name: 'WorkDir.lnk', dir: false, shortcut: { kind: 'dir', targetExt: '' } }),
    true,
  )
  assert.equal(isUnstackedDesktopEntry({ name: 'UnknownApp.lnk', dir: false }), true)
  assert.equal(
    isUnstackedDesktopEntry({ name: 'Poster.lnk', dir: false, shortcut: { kind: 'file', targetExt: 'png' } }),
    false,
  )
  assert.equal(
    classifyDesktopFile({ name: 'Poster.lnk', dir: false, shortcut: { kind: 'file', targetExt: 'png' } }),
    'images',
  )
  assert.equal(
    classifyDesktopFile({ name: 'Spec.lnk', dir: false, shortcut: { kind: 'file', targetExt: 'pdf' } }),
    'documents',
  )
  assert.equal(
    classifyDesktopFile({ name: 'Index.lnk', dir: false, shortcut: { kind: 'file', targetExt: 'ts' } }),
    'code',
  )

  const stacked = buildDesktopStacks([
    { name: 'FolderA', path: 'D:\\Desktop\\FolderA', dir: true },
    { name: 'App.exe', path: 'D:\\Desktop\\App.exe', dir: false },
    {
      name: 'Chrome.lnk',
      path: 'D:\\Desktop\\Chrome.lnk',
      dir: false,
      shortcut: { kind: 'app', targetExt: 'exe' },
    },
    {
      name: 'WorkDir.lnk',
      path: 'D:\\Desktop\\WorkDir.lnk',
      dir: false,
      shortcut: { kind: 'dir', targetExt: '' },
    },
    { name: 'a.png', path: 'D:\\Desktop\\a.png', dir: false },
    {
      name: 'Poster.lnk',
      path: 'D:\\Desktop\\Poster.lnk',
      dir: false,
      shortcut: { kind: 'file', targetExt: 'png' },
    },
    { name: 'notes.md', path: 'D:\\Desktop\\notes.md', dir: false },
    {
      name: 'Spec.lnk',
      path: 'D:\\Desktop\\Spec.lnk',
      dir: false,
      shortcut: { kind: 'file', targetExt: 'pdf' },
    },
    { name: 'main.js', path: 'D:\\Desktop\\main.js', dir: false },
    {
      name: 'Index.lnk',
      path: 'D:\\Desktop\\Index.lnk',
      dir: false,
      shortcut: { kind: 'file', targetExt: 'ts' },
    },
  ])
  const flatNames = stacked.nodes.filter((n) => n.kind === 'entry').map((n) => n.entry.name)
  assert.deepEqual(
    flatNames,
    ['FolderA', 'App.exe', 'Chrome.lnk', 'WorkDir.lnk'],
    'folders, apps, app shortcuts & folder shortcuts stay unstacked and out of Other',
  )
  assert.equal(
    stacked.nodes.find((n) => n.kind === 'stack' && n.category === 'images').items.length,
    2,
    'image shortcut joins images stack',
  )
  assert.equal(
    stacked.nodes.find((n) => n.kind === 'stack' && n.category === 'documents').items.length,
    2,
    'document shortcut joins documents stack',
  )
  assert.equal(
    stacked.nodes.find((n) => n.kind === 'stack' && n.category === 'code').items.length,
    2,
    'code shortcut joins code stack',
  )

  // Imp 5: Prism toolbar toggle is disabled & grayed out at drive root (e.g. E:\)
  assert.ok(PRISM_EAGER_CSS.includes('.fm-prism-toggle:disabled'), 'PRISM_EAGER_CSS styles disabled Prism button')
  const fakeReact = {
    useRef: (init) => ({ current: init }),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
  }
  let prismToggleCalls = 0
  const rootWin = {
    id: 'w-root',
    kind: 'folder',
    title: 'E:\\',
    path: 'E:\\',
    x: 20,
    y: 20,
    w: 720,
    h: 500,
    entries: [],
    history: ['E:\\'],
    historyIndex: 0,
    viewMode: 'grid',
    prismOpen: false,
  }
  const frameMod = createWindowFrame({
    h: fakeH,
    React: fakeReact,
    getState: () => ({
      info: { desktop: 'D:\\Desktop', drives: [], prism: true },
      windows: [rootWin],
      workspaces: [],
      focusId: 'w-root',
    }),
    patch: () => {},
    t: (k) => k,
    samePath: (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase(),
    dirName: () => 'E:\\',
    baseName: () => 'E:\\',
    windowById: () => rootWin,
    patchWindow: () => {},
    patchWindowAi: () => {},
    bringToFront: () => {},
    toggleMaximize: () => {},
    minimizeWindow: () => {},
    closeWindow: () => {},
    navigateWindow: () => {},
    canStep: () => false,
    stepHistory: () => {},
    loadTrash: () => {},
    refreshPath: () => {},
    navBack: () => {},
    navForward: () => {},
    navUp: () => {},
    openEntry: () => {},
    openContextMenu: () => {},
    drag: { isEmpty: () => true, blocked: () => false, clearTarget: () => {}, setTarget: () => {}, hideTip: () => {} },
    selection: {
      getSelection: () => [],
      clearSelection: () => {},
      selectOnly: () => {},
      toggleSelected: () => {},
      selectRangeTo: () => {},
      focusSurface: () => {},
    },
    marquee: { start: () => {}, consumeSuppressedClick: () => false },
    mutations: { commitRename: async () => {} },
    runtime: {
      stateWindow: () => ({
        panelOrder: ['ai', 'files', 'preview'],
        panels: {
          ai: { hidden: true, units: [] },
          files: { hidden: false, units: [{ id: 'f1' }] },
          preview: { hidden: true, units: [] },
        },
      }),
      layoutOf: () => ({
        order: ['files'],
        widths: { files: 720, ai: 0, preview: 0 },
        panelHidden: { ai: true, files: false, preview: true },
        aiUnits: [],
        squeezed: false,
      }),
      unitsOfWindow: () => [],
      activeUnitOf: () => null,
      activeSessionOf: () => '',
      allAiUnits: () => [],
      queueSummaryOf: () => ({ pending: 0, queued: 0 }),
      setPanelOrder: () => {},
    },
    panelActions: { togglePanel: () => {} },
    startSplit: { startPanelSplit: () => {}, startAiUnitSplit: () => {}, startUnitSplit: () => {} },
    windowDrag: { onHeadDown: () => {}, onGripDown: () => {} },
    winDrag: { onHeadDown: () => {}, onGripDown: () => {} },
    fileList: { ListView: () => null, sortEntries: (x) => x, sortOptions: [] },
    entryItem: { EntryItem: () => null },
    sessionTabs: { SessionTabs: () => null },
    aiUnitView: { AiUnitView: () => null },
    previewPanel: { PreviewPanel: () => null, isPreviewWrapped: () => false },
    previewView: { PreviewPane: () => null },
    trashBody: { TrashBody: () => null },
    trashView: { TrashBody: () => null },
    aiOptions: {
      modelMenuItems: () => [],
      effortMenuItems: () => [],
      permissionMenuItems: () => [],
      modelLabelOf: () => '',
      effortLabelOf: () => '',
      permissionLabelOf: () => '',
      effectiveModelValue: () => '',
    },
    textCommands: { textFieldOf: () => null, textMenuItems: () => [] },
    icons: {},
    prismCanvas: { PrismCanvas: () => null },
    prismClient: {
      togglePrism: () => {
        prismToggleCalls += 1
      },
    },
    references: { add: () => {}, remove: () => {}, clear: () => {} },
    viewState: { focusInput: () => {}, saveScroll: () => {}, restoreScroll: () => {} },
    bodyNodes: new Map(),
    inputNodes: new Map(),
    scrollMemory: new Map(),
    setWindowInput: () => {},
    submitWindowInput: () => {},
    mentionView: () => null,
    mentionCaret: () => {},
    mentionClose: () => {},
    mentionKeyDown: () => null,
    mentionAccept: () => null,
    slashView: () => null,
    slashCaret: () => {},
    slashClose: () => {},
    slashKeyDown: () => null,
    slashAccept: () => null,
    slashCatalog: () => null,
    slashTriggerItem: () => null,
    menus: { blankMenuItems: () => [] },
    setTip: () => {},
  })
  const tree = frameMod.WindowFrame({ win: rootWin, z: 5 })
  const prismBtn = walkNodes(tree).find((n) => n.props && n.props['data-fm-prism-toggle'] === '1')
  assert.ok(prismBtn, 'WindowFrame renders .fm-prism-toggle button')
  assert.equal(prismBtn.props.disabled, true, 'Prism button is disabled at drive root E:\\')
  assert.ok(String(prismBtn.props.className).includes('is-disabled'), 'Prism button carries is-disabled class')
  prismBtn.props.onClick()
  assert.equal(prismToggleCalls, 0, 'clicking disabled root Prism button does not invoke togglePrism')
})

test('QA14-round3-nc-wm-rail-popover-and-pane-spring: NC drawer eager offscreen shell, no WM return window re-anim, stable rail popover close, 28px rail collapse stop, and non-resizing pane spring forwarding', async () => {
  const core = await import('../src/ui/styles-core.js')
  const { MOTION_CSS } = await import('../src/ui/styles/motion.js')
  const { createWallpaperPanel } = await import('../src/desktop/wallpaper-panel.js')
  const { createPanelActions } = await import('../src/windows/panel-actions.js')
  const { emptyPanelState, createWindowState } = await import('../src/windows/panel-state.js')
  const { createPanelRuntime } = await import('../src/windows/panel-runtime.js')

  const desktopSrc = fs.readFileSync(path.join(process.cwd(), 'src/desktop/desktop.js'), 'utf8')
  const frameSrc =
    fs.readFileSync(path.join(process.cwd(), 'src/windows/frame.js'), 'utf8') +
    '\n' +
    fs.readFileSync(path.join(process.cwd(), 'src/ai/composer-bar.js'), 'utf8')
  const appSrc = fs.readFileSync(path.join(process.cwd(), 'src/app.js'), 'utf8')
  const popoverSrc = fs.readFileSync(path.join(process.cwd(), 'src/toaster/popover.js'), 'utf8')
  const railSrc = fs.readFileSync(path.join(process.cwd(), 'src/toaster/rail.js'), 'utf8')

  // Bug 1: Eager DESKTOP_CSS must position closed NotificationCenterDrawer offscreen (position:absolute; visibility:hidden)
  // before lazy ui-overlays CSS loads so it never blocks the bottom of `.fm-canvas`.
  assert.ok(
    /\.fm-nc-col\[data-fm-nc-drawer="1"\]\{[^}]*position:absolute[^}]*right:-380px[^}]*visibility:hidden/.test(
      core.DESKTOP_CSS,
    ),
    'Eager DESKTOP_CSS keeps always-mounted NotificationCenterDrawer out of flex flow offscreen before lazy overlays load',
  )
  // Detached WallpaperControl returns null when closed so no empty wrapper sits in .fm-root flex flow
  const fakeReactWp = {
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useRef: (init) => ({ current: init }),
    useEffect: () => {},
  }
  const wpMod = createWallpaperPanel({ h: fakeH, React: fakeReactWp, t: (k) => k })
  assert.equal(
    wpMod.WallpaperControl({ open: false, hideTrigger: true, config: { kind: 'preset', preset: 0, dim: 0 } }),
    null,
    'Closed detached WallpaperControl renders null without adding an empty flex child to .fm-root',
  )

  // Bug 2: Returning from Workspace Manager must not replay window open animation or remount desktopCanvas twice
  assert.ok(
    appSrc.includes('openedAt: Date.now()') &&
      frameSrc.includes('Number(win.openedAt) > 0') &&
      frameSrc.includes('Date.now() - Number(win.openedAt) <'),
    'Only freshly opened windows (recent win.openedAt) trigger openingAnim, never windows remounted on WM return',
  )
  assert.ok(
    desktopSrc.includes('showDesktopCanvas ? desktopCanvas() : null'),
    'Desktop keeps a stable 2-slot child shape for desktopCanvas() across wmPres.closing -> false (zero double remount)',
  )
  assert.ok(
    railSrc.includes('is-initial-open') && frameSrc.includes('is-initial-open'),
    'Already-expanded ToasterRail and Finder sidebar skip slide-in animation on window remount',
  )

  // Bug 3: Rail-opened ToasterPopover close must not flash/jump (freeze layout & listFolder while closing, use offsetWidth/offsetHeight, no markSeen on toggle-close, upward close animation, trigger attr on all-cards)
  assert.ok(
    popoverSrc.includes('if (props && props.closing) return'),
    'ToasterPopover freezes layout measurement and side-effects while closing so upward Rail popovers never jump mid-exit',
  )
  assert.ok(
    popoverSrc.includes('offsetHeight') && popoverSrc.includes('offsetWidth'),
    'ToasterPopover measures untransformed offsetWidth/offsetHeight so CSS scale(.94) never skews upward coords',
  )
  assert.ok(
    MOTION_CSS.includes('.fm-toaster-popover[data-direction="up"].is-closing{animation:fm-pop-up-close'),
    'Upward Rail ToasterPopover uses downward retract animation fm-pop-up-close when closing',
  )
  assert.ok(
    railSrc.includes('isToggleClose') &&
      railSrc.includes("'data-fm-all-card': card.id") &&
      /data-fm-all-card[\s\S]{0,180}data-toaster-card-trigger/.test(railSrc),
    'ToasterRail skips redundant markSeen RPC on toggle-close and marks all-cards drawer items as popover triggers',
  )

  // Bug 4: Docked ToasterRail collapse stops at exact 24px collapsed strip width (never 0px overshoot / 28px->24px double grid reflow)
  const { TOASTER_CSS: railToasterCss } = await import('../src/ui/styles-toaster.js')
  assert.ok(
    MOTION_CSS.includes('calc((var(--fm-rail-w,140px) - 24px) * -1)') &&
      railToasterCss.includes('margin-right:calc((var(--fm-rail-w,140px) - 24px) * -1)'),
    'Docked ToasterRail open/close stop at exact 24px collapsed strip footprint with zero 0px overshoot and zero per-frame margin reflow',
  )
  assert.equal(
    MOTION_CSS.includes('calc(var(--fm-rail-w,140px) * -1)'),
    false,
    'Docked ToasterRail keyframes must no longer overshoot all the way to 0px',
  )

  // Bug 5: Non-resizing panel toggles forward `opts` to animateFrameGeometry and animate flex/maxWidth + marginLeft shift
  assert.ok(
    /onAnimateGeometry:\s*\(winId,\s*fromGeo,\s*toGeo,\s*opts\)\s*=>\s*animateFrameGeometry\(winId,\s*fromGeo,\s*toGeo,\s*opts\)/.test(
      appSrc,
    ),
    'app.js forwards 4th argument `opts` from panelActions.onAnimateGeometry into animateFrameGeometry',
  )
  const animBlock = appSrc.slice(
    appSrc.indexOf('function animateFrameGeometry'),
    appSrc.indexOf('function minimizeWindow'),
  )
  assert.ok(
    animBlock.includes('maxWidth:') && animBlock.includes('flexGrow: 0') && animBlock.includes('marginLeft'),
    'animateFrameGeometry overrides inline maxWidth/flexGrow and interpolates marginLeft for closing left/middle panes',
  )

  // Verify panelActions computes prevPaneOffsets & nextPaneOffsets for maximized closing-AI shift
  const maxWin = { id: 'w-max2', kind: 'folder', path: 'D:\\P', x: 0, y: 0, w: 1200, h: 700, maximized: true }
  const st = {
    windows: [maxWin],
    panelState: emptyPanelState(),
    info: { ai: true, preview: true },
  }
  const rt = createPanelRuntime({
    getState: () => st,
    patch: (n) => Object.assign(st, n),
    availablePanels: () => ({ ai: true, preview: true }),
  })
  st.panelState.windows['w-max2'] = createWindowState(maxWin, {
    aiVisible: true,
    filesVisible: true,
    previewVisible: false,
  })
  const calls = []
  const pa = createPanelActions({
    getState: () => st,
    patch: (n) => Object.assign(st, n),
    patchWindow: (id, p) => {
      const w = st.windows.find((x) => x.id === id)
      if (w) Object.assign(w, p)
    },
    runtime: rt,
    windowById: (id) => st.windows.find((x) => x.id === id),
    setTip: () => {},
    availablePanels: () => ({ ai: true, preview: true }),
    onAnimateGeometry: (winId, fromGeo, toGeo, opts) => calls.push({ winId, fromGeo, toGeo, opts }),
  })
  pa.togglePanel('w-max2', 'ai')
  assert.equal(calls.length, 1, 'opening AI on maximized window emits onAnimateGeometry')
  assert.ok(
    calls[0].opts &&
      calls[0].opts.prevPaneWidths.ai === 0 &&
      calls[0].opts.nextPaneWidths.ai > 0 &&
      calls[0].opts.prevPaneOffsets.files === 0 &&
      calls[0].opts.nextPaneOffsets.files > 0 &&
      Array.isArray(calls[0].opts.nextOrder),
    'opening AI on maximized window supplies prev/next widths & offsets for geometric spring',
  )
  pa.togglePanel('w-max2', 'ai')
  assert.equal(calls.length, 2, 'closing AI on maximized window emits onAnimateGeometry with pane offsets')
  assert.ok(
    calls[1].opts &&
      calls[1].opts.prevPaneWidths.ai > 0 &&
      calls[1].opts.nextPaneWidths.ai === 0 &&
      calls[1].opts.prevPaneOffsets.files > 0 &&
      calls[1].opts.nextPaneOffsets.files === 0 &&
      Array.isArray(calls[1].opts.nextOrder),
    'panelActions supplies prevPaneOffsets, nextPaneOffsets and nextOrder so surviving panes glide smoothly from their old x-offset',
  )
})

test('QA15-wm-launchpad-depth-transition-and-state-preservation: Launchpad bidirectional depth zoom (240ms/220ms), z-index above dock, live glass without Backdrop Root, reduced-motion snap, and scroll/draft preservation', async () => {
  const { MOTION_CSS } = await import('../src/ui/styles/motion.js')
  const { SUPERVISOR_CSS } = await import('../src/ui/styles-supervisor.js')
  const { WINDOWS_CHROME_CSS } = await import('../src/ui/styles/windows.js')
  const { LIGHT_THEME_CSS } = await import('../src/ui/styles-light.js')
  const { createWindowViewState } = await import('../src/windows/view-state.js')

  const desktopSrc = fs.readFileSync(path.join(process.cwd(), 'src/desktop/desktop.js'), 'utf8')
  const frameSrc = fs.readFileSync(path.join(process.cwd(), 'src/windows/frame.js'), 'utf8')
  const unitViewSrc = fs.readFileSync(path.join(process.cwd(), 'src/ai/unit-view.js'), 'utf8')
  const previewSrc = fs.readFileSync(path.join(process.cwd(), 'src/preview/panel.js'), 'utf8')
  const appSrc = fs.readFileSync(path.join(process.cwd(), 'src/app.js'), 'utf8')

  // 1. Launchpad bidirectional spatial depth keyframes & timings (enter 240ms, exit 220ms, scale 1.035 <-> 1 & desktop 1 <-> 0.965)
  assert.ok(
    MOTION_CSS.includes('@keyframes fm-wm-enter{from{opacity:0;transform:scale(1.035)}to{opacity:1;transform:none}}'),
    'fm-wm-enter blooms down from slightly near scale(1.035)',
  )
  assert.ok(
    MOTION_CSS.includes(
      '@keyframes fm-wm-exit{from{opacity:1;transform:scale(1)}to{opacity:0;transform:scale(1.035)}}',
    ),
    'fm-wm-exit expands outward to scale(1.035) while fading out',
  )
  assert.ok(
    MOTION_CSS.includes(
      '@keyframes fm-desk-recede{from{opacity:1;transform:scale(1)}to{opacity:0;transform:scale(.965)}}',
    ) &&
      MOTION_CSS.includes(
        '@keyframes fm-desk-return{from{opacity:.45;transform:scale(.965)}to{opacity:1;transform:scale(1)}}',
      ),
    'MOTION_CSS defines matching desktop depth recede and return keyframes (0.965 <-> 1)',
  )
  assert.ok(
    MOTION_CSS.includes('.fm-canvas.is-wm-entering>.fm-win') &&
      MOTION_CSS.includes('.fm-canvas.is-wm-returning>.fm-win:not(.anim-open)'),
    'Desktop depth animation targets direct canvas children (preserving new window anim-open and avoiding Backdrop Root)',
  )

  // 2. Workspace Manager z-index (500) sits above floating workspace dock (.fm-ws at 400) with 240ms enter / 220ms exit
  assert.ok(
    /\.fm-wm\{[^}]*z-index:500[^}]*animation:fm-wm-enter 240ms/.test(SUPERVISOR_CSS),
    'SUPERVISOR_CSS elevates .fm-wm to z-index:500 above .fm-ws(400) with 240ms Launchpad enter',
  )
  assert.ok(
    /\.fm-wm\.is-closing\{[^}]*animation:fm-wm-exit 220ms/.test(SUPERVISOR_CSS),
    'SUPERVISOR_CSS runs 220ms spring Launchpad exit on .fm-wm.is-closing',
  )

  // 3. Live Glass preserved on returning/receding windows in both Dark Glass & Light Glass
  assert.ok(
    WINDOWS_CHROME_CSS.includes('.fm-canvas.is-wm-returning>.fm-win') &&
      WINDOWS_CHROME_CSS.includes('.fm-canvas.is-wm-entering>.fm-win') &&
      LIGHT_THEME_CSS.includes('.fm-canvas.is-wm-returning>.fm-win') &&
      LIGHT_THEME_CSS.includes('.fm-canvas.is-wm-entering>.fm-win'),
    'Dark Glass and Light Glass keep live backdrop-filter directly on .fm-win during WM enter/return transition',
  )

  // 4. Desktop phase state machine keeps desktop mounted during enter/exit transitions, unmounts when settled, and degrades to instant under reduced motion
  assert.ok(
    desktopSrc.includes('is-wm-entering') &&
      desktopSrc.includes('is-wm-returning') &&
      desktopSrc.includes('showDesktopCanvas ? desktopCanvas() : null') &&
      desktopSrc.includes('usePresence(React, managerOpen, 230)'),
    'Desktop coordinates bidirectional Launchpad enter/return classes and stable 2-slot unmount/remount',
  )

  // 5. Full state preservation across WM unmount/remount: viewState pathDrafts & flow pinning, desktop grid scroll, virtualized file scroll, AI flow scroll, preview scroll
  const vs = createWindowViewState()
  assert.ok(vs.pathDrafts instanceof Map, 'viewState exposes pathDrafts Map for uncommitted path-bar drafts')
  assert.equal(typeof vs.setFlowPinned, 'function', 'viewState exposes setFlowPinned for AI scroll restoration')
  assert.equal(typeof vs.isFlowPinned, 'function', 'viewState exposes isFlowPinned for AI scroll capture')
  vs.pathDrafts.set('w1', 'D:\\draft-path')
  assert.equal(vs.pathDrafts.get('w1'), 'D:\\draft-path')
  vs.dispose()
  assert.equal(vs.pathDrafts.size, 0, 'viewState.dispose clears pathDrafts')

  assert.ok(
    desktopSrc.includes('desktopScrollRef'),
    'Desktop saves and restores .fm-grid scrollTop/scrollLeft across WM return',
  )
  assert.ok(
    frameSrc.includes('pathDrafts') && frameSrc.includes('savedFileScrollTop'),
    'WindowFrame preserves uncommitted pathDraft and virtualized file scrollTop across WM remount',
  )
  assert.ok(
    unitViewSrc.includes("'ai|' +") && appSrc.includes('scrollMemory,') && previewSrc.includes("'preview|' +"),
    'AiUnitView and PreviewPanel persist and restore scroll positions in scrollMemory across WM remount',
  )
})

test('QA16-visual-and-desktop-polish-fixes: workspace preview contrast, multi-tab merge, column badges, width-changing panel spring & glass topbar anti-flicker', async () => {
  const { SUPERVISOR_CSS } = await import('../src/ui/styles-supervisor.js')
  const { DESKTOP_BASE_CSS } = await import('../src/ui/styles/desktop.js')
  const { OVERLAYS_CSS } = await import('../src/ui/styles-overlays.js')
  const { TOASTER_CSS } = await import('../src/ui/styles-toaster.js')
  const { MOTION_CSS } = await import('../src/ui/styles/motion.js')
  const { WINDOWS_CHROME_CSS, WINDOWS_LAYOUT_CSS } = await import('../src/ui/styles/windows.js')
  const { mergeAllTabsBetweenWindows } = await import('../src/files/tabs-state.js')
  const { createWindowDrag } = await import('../src/windows/window-drag.js')
  const { createColumnView } = await import('../src/files/column-view.js')
  const { createPanelActions } = await import('../src/windows/panel-actions.js')
  const { createPanelRuntime } = await import('../src/windows/panel-runtime.js')
  const { emptyPanelState, createWindowState, PANEL_SPLITTER } = await import('../src/windows/panel-state.js')

  // 1. Visual Fix 1: Dark & Glass Workspace Preview empty-state text & tint unified with Workspace Briefing
  assert.ok(
    /\.fm-wm-placeholder-title\{[^}]*color:#f2f2f7/.test(SUPERVISOR_CSS),
    '.fm-wm-placeholder-title matches .fm-wm-sup-empty-title color #f2f2f7',
  )
  assert.ok(
    /\.fm-wm-placeholder-note\{[^}]*color:rgba\(255,255,255,\.58\)/.test(SUPERVISOR_CSS),
    '.fm-wm-placeholder-note matches .fm-wm-sup-empty-note color rgba(255,255,255,.58)',
  )
  assert.ok(
    /\.fm-wm\[data-fm-wm-theme="glass"\] \.fm-wm-placeholder\{[^}]*background:rgba\(14,18,28,\.24\)/.test(
      SUPERVISOR_CSS,
    ) &&
      /\.fm-wm\[data-fm-wm-theme="glass"\] \.fm-wm-preview-empty\{[^}]*background:rgba\(14,18,28,\.24\)/.test(
        SUPERVISOR_CSS,
      ),
    'Glass Workspace Preview placeholder shares rgba(14,18,28,.24) backing with Workspace Briefing',
  )

  // 2. Bug 2: Multi-tab window dragged to single-tab window merges all tabs & respects foreground occlusion
  const srcWin = {
    id: 'w-multi',
    kind: 'folder',
    path: 'D:\\SrcB',
    title: 'SrcB',
    tabs: [
      { id: 't1', path: 'D:\\SrcA', title: 'SrcA', history: ['D:\\SrcA'], historyIndex: 0 },
      { id: 't2', path: 'D:\\SrcB', title: 'SrcB', history: ['D:\\SrcB'], historyIndex: 0 },
    ],
    activeTabId: 't2',
  }
  const dstWin = {
    id: 'w-single',
    kind: 'folder',
    path: 'D:\\Dst',
    title: 'Dst',
    tabs: [{ id: 't1', path: 'D:\\Dst', title: 'Dst', history: ['D:\\Dst'], historyIndex: 0 }],
    activeTabId: 't1',
  }
  const merged = mergeAllTabsBetweenWindows([srcWin, dstWin], { fromWinId: 'w-multi', toWinId: 'w-single' })
  assert.equal(merged.merged, true)
  assert.equal(merged.movedCount, 2, 'merges all 2 tabs from multi-tab source into single-tab target')
  assert.equal(merged.closedSourceWinId, 'w-multi')
  assert.equal(merged.windows.length, 1, 'closes source window after merging all tabs')
  assert.equal(merged.windows[0].id, 'w-single')
  assert.equal(merged.windows[0].tabs.length, 3, 'target window now holds 1 + 2 tabs')
  assert.equal(
    new Set(merged.windows[0].tabs.map((t) => t.id)).size,
    3,
    'colliding tab ids (t1) are deduplicated cleanly',
  )
  assert.equal(merged.windows[0].path, 'D:\\SrcB', 'source active tab becomes active in merged window')

  // Verify window-drag allows multi-tab folder window to merge into single-tab folder window
  const listeners = new Map()
  const prevWin = globalThis.window
  const prevDoc = globalThis.document
  const makeFakeWinNode = (id, zIndex, rect, opts = {}) => ({
    style: {
      zIndex: String(zIndex),
      transform: '',
      willChange: '',
      opacity: '',
      left: rect.left + 'px',
      top: rect.top + 'px',
    },
    classList: { contains: (cls) => Boolean(opts.minimized && cls === 'is-minimized') },
    getAttribute: (k) => (k === 'data-win-id' ? id : null),
    getBoundingClientRect: () => rect,
    querySelector: (sel) => {
      if (sel === '.fm-win-main.fm-files-hidden') return opts.filesHidden ? {} : null
      if (sel === '.fm-prism-workbench') return opts.prismOn ? {} : null
      return null
    },
  })
  const dragSrcNode = makeFakeWinNode('w-multi', 20, {
    left: 50,
    top: 50,
    right: 550,
    bottom: 450,
    width: 500,
    height: 400,
  })
  const dragDstNode = makeFakeWinNode('w-single', 10, {
    left: 400,
    top: 100,
    right: 900,
    bottom: 500,
    width: 500,
    height: 400,
  })
  const dragOcclNode = makeFakeWinNode('w-occl', 15, {
    left: 420,
    top: 20,
    right: 880,
    bottom: 420,
    width: 460,
    height: 400,
  })
  let fakeWinNodes = [dragDstNode, dragSrcNode]
  globalThis.window = {
    innerWidth: 1440,
    innerHeight: 900,
    addEventListener: (ev, fn) => listeners.set(ev, fn),
    removeEventListener: (ev) => listeners.delete(ev),
  }
  globalThis.document = {
    querySelector: () => null,
    querySelectorAll: (sel) => (sel === '.fm-win' ? fakeWinNodes : []),
  }
  try {
    const mergePreviews = []
    const mergeCommits = []
    const wd = createWindowDrag({
      getState: () => ({ windows: [srcWin, dstWin] }),
      patch: () => {},
      patchWindow: () => {},
      bringToFront: () => {},
      commitWindowGeometry: () => {},
      isPanelHidden: () => false,
      panelLayout: () => null,
      shield: { show: () => {}, hide: () => {} },
      onTabMergePreview: (id) => mergePreviews.push(id),
      onTabMergeCommit: (fromId, toId) => mergeCommits.push({ fromId, toId }),
    })
    wd.onHeadDown(
      {
        button: 0,
        clientX: 100,
        clientY: 65,
        target: { closest: () => null },
        currentTarget: { closest: () => dragSrcNode },
        preventDefault: () => {},
      },
      { ...srcWin, x: 50, y: 50, w: 500, h: 400 },
    )
    // Move pointer into single-tab target top merge band (y=130 is inside [90..196])
    listeners.get('pointermove')({ clientX: 520, clientY: 130 })
    assert.ok(mergePreviews.includes('w-single'), 'multi-tab titlebar drag previews merge onto single-tab target')
    listeners.get('pointerup')({})
    assert.deepEqual(mergeCommits, [{ fromId: 'w-multi', toId: 'w-single' }], 'multi-tab titlebar drop commits merge')

    // Foreground window covering pointer outside its own top merge band blocks merge onto lower window
    fakeWinNodes = [dragDstNode, dragOcclNode, dragSrcNode]
    mergePreviews.length = 0
    mergeCommits.length = 0
    wd.onHeadDown(
      {
        button: 0,
        clientX: 100,
        clientY: 65,
        target: { closest: () => null },
        currentTarget: { closest: () => dragSrcNode },
        preventDefault: () => {},
      },
      { ...srcWin, x: 50, y: 50, w: 500, h: 400 },
    )
    // y=150 is outside dragOcclNode's merge band (20+96=116) while inside dragOcclNode body, occluding dragDstNode
    listeners.get('pointermove')({ clientX: 520, clientY: 150 })
    listeners.get('pointerup')({})
    assert.equal(mergeCommits.length, 0, 'occluded lower window does not capture tab merge drop')
  } finally {
    globalThis.window = prevWin
    globalThis.document = prevDoc
  }

  // 3. Bug 3: Column View renders Toaster & Prism folder badges and accepts Toaster drag-drop
  const fakeReact = {
    useRef: (init) => ({ current: init }),
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: () => {},
  }
  const droppedToasters = []
  const colState = {
    wmTheme: 'glass',
    info: { toaster: true, prism: true },
    toaster: {
      toasters: [
        {
          id: 't-watch',
          name: 'Inbox Watcher',
          icon: '📥',
          watchRoutes: [{ id: 'r1', folderPath: 'D:\\Root\\WatchedDir', enabled: true }],
        },
      ],
      summaries: { 't-watch': { status: 'idle', unreadCount: 2 } },
    },
    prism: {
      appliedLensesByPathKey: {
        'd:\\root\\watcheddir': ['gazette'],
      },
    },
  }
  const colView = createColumnView({
    h: fakeH,
    React: fakeReact,
    getState: () => colState,
    samePath: (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase(),
    workspaceFolders: { rootForEntry: () => null },
    prismLensRegistry: {
      get: (id) => (id === 'gazette' ? { id: 'gazette', label: '时报', icon: '📰', color: '#60a5fa' } : null),
    },
    drag: {
      isEmpty: () => true,
      isToasterDragging: () => true,
      getToasterDrag: () => ({ toasterId: 't-watch' }),
      clearToasterDrag: () => {},
      setTarget: () => {},
      clearTarget: () => {},
      hideTip: () => {},
    },
    onDropToasterOnFolder: (tid, dirPath) => droppedToasters.push({ tid, dirPath }),
  })
  const colTree = colView.ColumnView({
    surfaceId: 'w-col',
    columns: [
      {
        colIdx: 0,
        dirPath: 'D:\\Root',
        selectedPath: '',
        loading: false,
        entries: [{ name: 'WatchedDir', path: 'D:\\Root\\WatchedDir', dir: true }],
      },
    ],
    columnWidths: {},
    active: true,
    reducedMotion: true,
  })
  const expandTree = (node, out = []) => {
    if (!node) return out
    if (Array.isArray(node)) {
      for (const item of node) expandTree(item, out)
      return out
    }
    if (typeof node !== 'object') return out
    if (typeof node.type === 'function') {
      return expandTree(node.type(node.props || {}), out)
    }
    out.push(node)
    if (Array.isArray(node.children)) expandTree(node.children, out)
    if (node.props && node.props.children) expandTree(node.props.children, out)
    return out
  }
  const colNodes = expandTree(colTree)
  assert.ok(
    colNodes.some((n) => n.props && String(n.props.className || '').includes('fm-folder-prism-badge')),
    'Column View renders inline Prism badge on directory rows',
  )
  assert.ok(
    colNodes.some((n) => n.props && String(n.props.className || '').includes('fm-folder-toaster-badges')),
    'Column View renders inline Toaster watcher badge on directory rows',
  )
  const dirRow = colNodes.find((n) => n.props && n.props['data-fm-col-row'] === 'D:\\Root\\WatchedDir')
  assert.ok(dirRow && typeof dirRow.props.onDrop === 'function', 'Column View directory row exposes onDrop')
  dirRow.props.onDrop({
    preventDefault: () => {},
    stopPropagation: () => {},
    currentTarget: { classList: { remove: () => {} } },
  })
  assert.deepEqual(
    droppedToasters,
    [{ tid: 't-watch', dirPath: 'D:\\Root\\WatchedDir' }],
    'Dropping a Toaster card onto a Column View directory binds watcher',
  )

  // 4. Bug 4: Floating width-changing panel toggle measures nextPaneWidths against NEW toGeo.w
  const flWin = {
    id: 'w-fl',
    kind: 'folder',
    path: 'D:\\Proj',
    x: 120,
    y: 80,
    w: 680,
    h: 520,
    maximized: false,
    tile: null,
  }
  const flState = {
    windows: [flWin],
    panelState: emptyPanelState(),
    info: { ai: true, preview: true },
  }
  const flRt = createPanelRuntime({
    getState: () => flState,
    patch: (n) => Object.assign(flState, n),
    availablePanels: () => ({ ai: true, preview: true }),
    previewAvailable: () => true,
  })
  flState.panelState.windows['w-fl'] = createWindowState(flWin, {
    aiVisible: false,
    filesVisible: true,
    previewVisible: false,
  })
  const flCalls = []
  const flActions = createPanelActions({
    getState: () => flState,
    patch: (n) => Object.assign(flState, n),
    patchWindow: (id, p) => {
      const w = flState.windows.find((x) => x.id === id)
      if (w) Object.assign(w, p)
    },
    runtime: flRt,
    windowById: (id) => flState.windows.find((x) => x.id === id),
    canvasBounds: () => ({ w: 1440, h: 900 }),
    availablePanels: () => ({ ai: true, preview: true }),
    previewAvailable: () => true,
    setTip: () => {},
    onAnimateGeometry: (winId, fromGeo, toGeo, opts) => flCalls.push({ winId, fromGeo, toGeo, opts }),
  })
  flActions.togglePanel('w-fl', 'preview')
  assert.equal(flCalls.length, 1)
  const openCall = flCalls[0]
  assert.ok(openCall.toGeo.w > openCall.fromGeo.w, 'floating open Preview widens window')
  const openPaneSum = openCall.opts.nextPaneWidths.files + openCall.opts.nextPaneWidths.preview + PANEL_SPLITTER
  assert.equal(
    openPaneSum,
    openCall.toGeo.w,
    'open nextPaneWidths + splitter strictly equals new toGeo.w (no stale pre-patch width!)',
  )
  assert.equal(openCall.opts.splitterWidth, PANEL_SPLITTER)
  assert.deepEqual(openCall.opts.prevOrder, ['files'])
  assert.deepEqual(openCall.opts.nextOrder, ['files', 'preview'])

  flActions.togglePanel('w-fl', 'preview')
  assert.equal(flCalls.length, 2)
  const closeCall = flCalls[1]
  assert.ok(closeCall.toGeo.w < closeCall.fromGeo.w, 'floating close Preview narrows window')
  assert.equal(
    closeCall.opts.nextPaneWidths.files,
    closeCall.toGeo.w,
    'close nextPaneWidths strictly equals shrunk toGeo.w',
  )
  assert.ok(WINDOWS_LAYOUT_CSS.includes('.fm-panel-closing-ghost{'), 'closing ghost spacer CSS exists')
  const appSrc = fs.readFileSync(path.join(process.cwd(), 'src/app.js'), 'utf8')
  const frameSrc = fs.readFileSync(path.join(process.cwd(), 'src/windows/frame.js'), 'utf8')
  assert.ok(
    appSrc.includes('activeGeometryAnims') && appSrc.includes('fm-panel-closing-ghost'),
    'animateFrameGeometry cancels overlapping springs and collapses closing ghost spacer in lockstep',
  )
  assert.ok(frameSrc.includes("'data-fm-split': left + '-' + right"), 'WindowFrame tags .fm-split with data-fm-split')

  // 5. Bug 5: Glass topbar popover anti-flicker guarantees
  assert.equal(
    /\.fm-bar-btn\{[^}]*backdrop-filter/.test(DESKTOP_BASE_CSS),
    false,
    '.fm-bar-btn drops redundant nested backdrop-filter inside .fm-topbar',
  )
  assert.equal(
    /\.fm-nc-badge\.is-unread\{[^}]*backdrop-filter/.test(DESKTOP_BASE_CSS),
    false,
    '.fm-nc-badge.is-unread drops nested backdrop-filter inside .fm-topbar',
  )
  assert.ok(
    /\.fm-topbar::before\{[^}]*contain:strict;transform:translateZ\(0\)/.test(DESKTOP_BASE_CSS),
    '.fm-topbar::before isolates compositor layer like .fm-win::before',
  )
  assert.ok(
    DESKTOP_BASE_CSS.includes('[data-fm-control-center="1"]{position:absolute;top:38px;left:10px;z-index:9695}') &&
      !DESKTOP_BASE_CSS.includes('.fm-cc-pop{'),
    'DESKTOP_BASE_CSS positions Control Center eagerly without moving .fm-cc-pop styles out of ui-overlays',
  )
  for (const [css, sel] of [
    [DESKTOP_BASE_CSS, '.fm-ws-popover'],
    [DESKTOP_BASE_CSS, '.fm-toaster-overflow-pop'],
    [DESKTOP_BASE_CSS, '.fm-min-overflow-pop'],
    [OVERLAYS_CSS, '.fm-cc-pop'],
    [OVERLAYS_CSS, '.fm-wallpaper-popover'],
    [OVERLAYS_CSS, '.fm-balance-popover'],
    [TOASTER_CSS, '.fm-toaster-popover'],
    [TOASTER_CSS, '.fm-toaster-all-drawer'],
  ]) {
    const escaped = sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    assert.ok(
      new RegExp(escaped + '\\{[^}]*transform:translateZ\\(0\\)').test(css),
      `${sel} holds resting GPU layer (transform:translateZ(0)) to prevent teardown flicker`,
    )
  }
  assert.ok(
    MOTION_CSS.includes('translate3d(0,-6px,0)') && MOTION_CSS.includes('translate3d(0,0,0)'),
    'MOTION_CSS popover keyframes use 3D transforms matching resting GPU layer',
  )
  assert.ok(
    /\.fm-win\{[^}]*contain:style/.test(WINDOWS_CHROME_CSS) &&
      WINDOWS_CHROME_CSS.includes('.fm-root[data-fm-theme="glass"] .fm-win>.fm-win-head') &&
      WINDOWS_CHROME_CSS.includes(
        '.fm-root[data-fm-theme="glass"] .fm-win>.fm-cmd{transform:translateZ(0);backface-visibility:hidden}',
      ),
    'Glass .fm-win isolates style containment and pre-promotes chrome bands including lower tabs/cmd',
  )
  const desktopSrc = fs.readFileSync(path.join(process.cwd(), 'src/desktop/desktop.js'), 'utf8')
  assert.ok(
    /className:\s*'fm-topbar',\s*onPointerEnter:\s*\(\)\s*=>\s*\{\s*if \(onOpenOverlay\) onOpenOverlay\(\)/.test(
      desktopSrc,
    ),
    '.fm-topbar warms ui-overlays CSS on pointer enter before click',
  )
})

test('QA17: stacks marquee, column marquee, nav close motion, off-canvas overhang, multi-slot popover queue, scrollable context menu & narrow chrome', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const { usePresenceQueue } = await import('../src/ui/presence.js')
  const { computeMenuPlacement, computeSubmenuPlacement } = await import('../src/ui/dialogs.js')
  const { MENUS_CSS } = await import('../src/ui/styles/dialogs-menus.js')
  const { MOTION_CSS } = await import('../src/ui/styles/motion.js')
  const { WINDOWS_CHROME_CSS } = await import('../src/ui/styles/windows.js')
  const { FILES_FINDER_CSS } = await import('../src/ui/styles/files.js')
  const { TOASTER_CSS } = await import('../src/ui/styles-toaster.js')
  const { LIGHT_THEME_CSS } = await import('../src/ui/styles-light.js')
  const { clampWindowDragPosition } = await import('../src/windows/window-tiling.js')
  const { clampWindowToCanvas } = await import('../src/desktop/desktop-cache.js')
  const { createPanelRuntime } = await import('../src/windows/panel-runtime.js')
  const { PANEL_SPLITTER } = await import('../src/windows/panel-state.js')
  const { createColumnView } = await import('../src/files/column-view.js')
  const { buildCompactAiMenuItems, computeToolbarResponsive, createWindowFrame, shouldCollapseTitlebarAi } =
    await import('../src/windows/frame.js')

  const desktopSrc = fs.readFileSync(path.join(process.cwd(), 'src/desktop/desktop.js'), 'utf8')
  const balanceSrc = fs.readFileSync(path.join(process.cwd(), 'src/desktop/balance-widget.js'), 'utf8')
  const frameSrc = fs.readFileSync(path.join(process.cwd(), 'src/windows/frame.js'), 'utf8')
  const dragSrc = fs.readFileSync(path.join(process.cwd(), 'src/windows/window-drag.js'), 'utf8')
  const appSrc = fs.readFileSync(path.join(process.cwd(), 'src/app.js'), 'utf8')

  // 1. Desktop stacks: blank click clears selection without collapsing stack; marquee click suppressed; Esc collapses
  assert.ok(
    !desktopSrc.includes('if (expandedStackCat) collapseExpandedStack()') &&
      desktopSrc.includes("event.key !== 'Escape'") &&
      desktopSrc.includes('collapseExpandedStack()'),
    'desktop stacks keep expanded state on blank click and collapse via header, switch or Escape',
  )
  assert.ok(
    desktopSrc.includes('if (marquee.consumeSuppressedClick()) return') && desktopSrc.includes('marquee.start(event,'),
    'desktop stack children suppress trailing marquee click and allow marquee multi-select',
  )

  // 2. Column View single-column marquee selection
  let startedColMarquee = null
  let activatedColIdx = -1
  const colUi = createColumnView({
    h: fakeH,
    React: {
      useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
      useRef: (init) => ({ current: init }),
      useEffect: () => {},
      useLayoutEffect: () => {},
    },
    icons: { entryIcon: () => fakeH('span') },
    marquee: {
      start: (ev, getContainer, scope, _layer, _topInset, opts) => {
        startedColMarquee = { ev, getContainer, scope, opts }
      },
      consumeSuppressedClick: () => false,
    },
  })
  const colTree = colUi.ColumnView({
    surfaceId: 'w-col',
    win: { id: 'w-col', path: 'D:\\Root', colWidths: [] },
    columns: [
      {
        colIdx: 0,
        dirPath: 'D:\\Root',
        entries: [
          { path: 'D:\\Root\\a.txt', name: 'a.txt', dir: false },
          { path: 'D:\\Root\\b.txt', name: 'b.txt', dir: false },
        ],
        loading: false,
        error: '',
        selectedPath: '',
      },
    ],
    activeColumnIndex: 0,
    isSelected: (p) => p === 'D:\\Root\\a.txt',
    onSelectEntry: () => {},
    onActivateColumn: (idx) => {
      activatedColIdx = idx
    },
    onBlankClick: () => {},
  })
  const colScroll = walkNodes(colTree).find((n) => n.props && n.props.className === 'fm-col-scroll')
  assert.ok(
    colScroll && typeof colScroll.props.onPointerDown === 'function',
    'ColumnView .fm-col-scroll handles marquee pointerdown',
  )
  colScroll.props.onPointerDown({
    button: 0,
    target: { closest: () => null },
    currentTarget: { tagName: 'DIV' },
  })
  assert.equal(activatedColIdx, 0, 'Column marquee activates target column')
  assert.ok(
    startedColMarquee && startedColMarquee.scope === 'w-col' && startedColMarquee.opts.itemSelector === '.fm-col-row',
    'Column marquee scopes to single column with .fm-col-row itemSelector',
  )
  assert.ok(
    FILES_FINDER_CSS.includes('.fm-col-scroll{') && FILES_FINDER_CSS.includes('padding:4px 6px 24px'),
    '.fm-col-scroll reserves bottom gutter padding for marquee initiation',
  )

  // 3. Navigation-triggered panel close animations (floating shrinks width; maximized keeps outer width)
  const navTransitions = []
  let navState = {
    windows: [
      { id: 'w-nav-float', path: 'D:\\WS', x: 80, y: 60, w: 960, h: 600, maximized: false, tile: null },
      { id: 'w-nav-max', path: 'D:\\WS', x: 0, y: 0, w: 1280, h: 720, maximized: true, tile: null },
    ],
    workspaces: [{ path: 'D:\\WS' }],
    info: { ai: true },
  }
  const navRuntime = createPanelRuntime({
    getState: () => navState,
    patch: (p) => {
      navState = Object.assign({}, navState, p)
    },
    availablePanels: () => ({ ai: true, preview: true }),
    isWorkspaceRoot: (p) => p === 'D:\\WS',
    canvasMetricsOf: () => ({ canvasWidth: 1280, borderX: 2 }),
    onNavPanelClose: (tr) => navTransitions.push(tr),
  })
  navRuntime.reconcile()
  navRuntime.ensureUnitForSession('w-nav-float', 'sess-float')
  navRuntime.ensureUnitForSession('w-nav-max', 'sess-max')
  navRuntime.showPanel('w-nav-float', 'ai')
  navRuntime.showPanel('w-nav-max', 'ai')
  assert.equal(navRuntime.stateWindow('w-nav-float').panels.ai.hidden, false, 'workspace window starts with AI visible')
  assert.equal(
    navRuntime.stateWindow('w-nav-max').panels.ai.hidden,
    false,
    'maximized workspace starts with AI visible',
  )
  navState = Object.assign({}, navState, {
    windows: navState.windows.map((w) => Object.assign({}, w, { path: 'D:\\Plain' })),
  })
  navRuntime.reconcile()
  assert.equal(navTransitions.length, 2, 'navigating out of workspace emits close transitions for both windows')
  const floatTr = navTransitions.find((tr) => tr.winId === 'w-nav-float')
  const maxTr = navTransitions.find((tr) => tr.winId === 'w-nav-max')
  assert.ok(floatTr && floatTr.toGeo.w < floatTr.fromGeo.w, 'floating window shrinks outer width on nav AI close')
  assert.equal(
    floatTr.nextWinPatch && floatTr.nextWinPatch.w,
    floatTr.toGeo.w,
    'floating window patch matches target width',
  )
  assert.ok(
    floatTr.opts.prevOrder.includes('ai') && !floatTr.opts.nextOrder.includes('ai'),
    'floating transition tracks closing ai',
  )
  assert.equal(floatTr.opts.nextPaneWidths.files, floatTr.toGeo.w, 'floating files pane matches shrunk width')
  assert.ok(maxTr && maxTr.toGeo.w === maxTr.fromGeo.w, 'maximized window keeps fixed outer width on nav AI close')
  assert.ok(
    maxTr.opts.nextPaneWidths.files > maxTr.opts.prevPaneWidths.files && maxTr.opts.nextPaneWidths.files === 1280,
    'maximized surviving pane expands in place',
  )
  assert.ok(
    frameSrc.includes('(!prismOpen || sidebarPres.closing)'),
    'sidebar stays mounted while closing when Prism auto-enters on navigation',
  )

  // 4. Window partial off-canvas overhang (left, right, bottom; top >= 0) + snap bounce
  const canvasBox = { width: 1280, height: 720 }
  const leftOver = clampWindowDragPosition(-900, 40, 600, 420, canvasBox)
  assert.equal(leftOver.x, 120 - 600, 'left overhang preserves 120px reachable inside canvas')
  const rightOver = clampWindowDragPosition(2000, 40, 600, 420, canvasBox)
  assert.equal(rightOver.x, 1280 - 120, 'right overhang preserves 120px reachable inside canvas')
  const bottomOver = clampWindowDragPosition(100, 2000, 600, 420, canvasBox)
  assert.equal(bottomOver.y, 720 - 38, 'bottom overhang preserves 38px titlebar reachable inside canvas')
  const topClamp = clampWindowDragPosition(100, -150, 600, 420, canvasBox)
  assert.equal(topClamp.y, 0, 'top edge strictly clamped to y >= 0 so topbar stays unobstructed')
  const postRefresh = clampWindowToCanvas({ x: -300, y: 650, w: 600, h: 420 }, canvasBox)
  assert.ok(
    postRefresh.x >= 0 && postRefresh.y + postRefresh.h <= 720,
    'clampWindowToCanvas keeps post-refresh contract',
  )
  assert.ok(
    dragSrc.includes('clampWindowDragPosition') && dragSrc.includes('clampedRestore'),
    'window-drag uses overhang clamping on drag and clamps preTileRestore on snap',
  )
  assert.ok(
    appSrc.includes('snapBounce') && appSrc.includes('cubic-bezier(0.22, 1.06, 0.36, 1)'),
    'animateFrameGeometry applies subtle snap-bounce overshoot spring for tile snaps',
  )

  // 5. Protected multi-slot popover queue for consecutive Toaster & Balance switches
  assert.deepEqual(usePresenceQueue(null, '', null, 135), [], 'usePresenceQueue returns [] synchronously without DOM')
  assert.deepEqual(usePresenceQueue(null, 'status', 'status', 135), [
    { instanceKey: 'status', key: 'status', closing: false, value: 'status' },
  ])
  // Simulate real browser hook harness with controlled timers to verify parallel exiting + entering
  const prevWin = globalThis.window
  const prevSetTimeout = globalThis.setTimeout
  const prevClearTimeout = globalThis.clearTimeout
  try {
    globalThis.window = { matchMedia: () => ({ matches: false }) }
    const scheduled = []
    let nextTid = 1
    globalThis.setTimeout = (fn, ms) => {
      const id = nextTid++
      scheduled.push({ id, fn, ms, cleared: false })
      return id
    }
    globalThis.clearTimeout = (id) => {
      const hit = scheduled.find((t) => t.id === id)
      if (hit) hit.cleared = true
    }
    const states = []
    const refs = []
    const effects = []
    let sIdx = 0
    let rIdx = 0
    const mockReact = {
      useState: (init) => {
        const idx = sIdx++
        if (!(idx in states)) states[idx] = typeof init === 'function' ? init() : init
        return [
          states[idx],
          (next) => {
            states[idx] = typeof next === 'function' ? next(states[idx]) : next
          },
        ]
      },
      useRef: (init) => {
        const idx = rIdx++
        if (!(idx in refs)) refs[idx] = { current: init }
        return refs[idx]
      },
      useEffect: (fn, deps) => {
        effects.push({ fn, deps })
      },
    }
    const renderQueue = (key, val) => {
      sIdx = 0
      rIdx = 0
      effects.length = 0
      const out = usePresenceQueue(mockReact, key, val, 145)
      for (const eff of effects) {
        if (!Array.isArray(eff.deps)) eff.fn()
      }
      return out
    }
    const r1 = renderQueue('toaster-A', { id: 'A' })
    assert.equal(r1.length, 1)
    assert.equal(r1[0].closing, false)
    const keyA1 = r1[0].instanceKey

    const r2 = renderQueue('toaster-B', { id: 'B' })
    assert.equal(r2.length, 2, 'switching A -> B keeps A mounted as closing while B enters immediately')
    assert.equal(r2[0].instanceKey, keyA1, 'exiting A preserves exact original instanceKey (zero remount flicker)')
    assert.equal(r2[0].closing, true)
    assert.equal(r2[1].key, 'toaster-B')
    assert.equal(r2[1].closing, false)
    const keyB1 = r2[1].instanceKey

    const r3 = renderQueue('toaster-A', { id: 'A2' })
    assert.equal(r3.length, 3, 'rapid A -> B -> A keeps both exiting A and B alive alongside fresh A')
    assert.equal(r3[0].instanceKey, keyA1)
    assert.equal(r3[1].instanceKey, keyB1)
    assert.equal(r3[1].closing, true)
    assert.notEqual(r3[2].instanceKey, keyA1, 're-opened A gets fresh unique instanceKey so enter bloom replays')
    assert.equal(r3[2].closing, false)

    // Fire first timer (A1 exits), B1 still exiting, A2 still open
    scheduled[0].fn()
    const r4 = renderQueue('toaster-A', { id: 'A2' })
    assert.equal(r4.length, 2, 'first exiting popover unmounts cleanly on its own timer without disturbing others')
    assert.equal(r4[0].instanceKey, keyB1)
    assert.equal(r4[1].closing, false)

    // Fire second timer (B1 exits), only A2 remains
    scheduled[1].fn()
    const r5 = renderQueue('toaster-A', { id: 'A2' })
    assert.equal(r5.length, 1)
    assert.equal(r5[0].closing, false)
  } finally {
    globalThis.window = prevWin
    globalThis.setTimeout = prevSetTimeout
    globalThis.clearTimeout = prevClearTimeout
  }
  assert.ok(
    desktopSrc.includes('usePresenceQueue(React, activeToasterPopKey, resolvedToasterPop, 145)'),
    'Desktop wires multi-slot presence queue for ToasterPopover switching',
  )
  assert.ok(
    balanceSrc.includes("usePresenceQueue(React, mode || '', mode, 135)"),
    'BalanceWidget wires multi-slot presence queue for status <-> menu switching',
  )
  assert.ok(
    TOASTER_CSS.includes(
      '.fm-toaster-popover[data-direction="up"]{transform-origin:bottom right;animation-name:fm-pop-up-bloom}',
    ) &&
      MOTION_CSS.includes('.fm-balance-popover.is-closing{z-index:9649}') &&
      MOTION_CSS.includes('.fm-toaster-popover.is-closing{z-index:9659}'),
    'upward Toaster enter animation and closing z-index layering are configured',
  )

  // 6. Canvas-clamped context menu with hidden-scrollbar scrolling
  const nearBottom = computeMenuPlacement({
    rawX: 300,
    rawY: 670,
    width: 210,
    height: 300,
    bounds: { left: 0, top: 32, right: 1280, bottom: 720 },
  })
  assert.ok(
    nearBottom.top >= 40 && nearBottom.top + 300 <= 712 && nearBottom.scrollable === false,
    'menu opened near canvas bottom shifts upward cleanly inside canvas bounds',
  )
  const tallInShortCanvas = computeMenuPlacement({
    rawX: 300,
    rawY: 360,
    width: 220,
    height: 540,
    bounds: { left: 0, top: 32, right: 1280, bottom: 420 },
  })
  assert.equal(tallInShortCanvas.top, 40, 'tall menu clamps to top margin of canvas')
  assert.equal(tallInShortCanvas.maxHeight, 372, 'tall menu caps maxHeight to canvas available height')
  assert.equal(tallInShortCanvas.scrollable, true, 'tall menu marks scrollable=true when exceeding canvas height')
  const tallSub = computeSubmenuPlacement({
    anchor: { left: 300, right: 500, top: 340 },
    width: 200,
    height: 460,
    bounds: { left: 0, top: 32, right: 1280, bottom: 420 },
  })
  assert.equal(tallSub.top, 40)
  assert.equal(tallSub.maxHeight, 372)
  assert.equal(tallSub.scrollable, true)
  assert.ok(
    MENUS_CSS.includes('box-sizing:border-box') &&
      MENUS_CSS.includes('overflow-y:auto') &&
      MENUS_CSS.includes('scrollbar-width:none') &&
      MENUS_CSS.includes('.fm-menu::-webkit-scrollbar{display:none}'),
    'MENUS_CSS enables border-box vertical scrolling with hidden scrollbars',
  )

  // 7. Narrow-width Titlebar, Toolbar, and File Tab Bar
  assert.equal(
    shouldCollapseTitlebarAi({
      headWidth: 920,
      hasAi: true,
      hasEffort: true,
      modelLabel: 'DeepSeek-V3.2',
      effortLabel: '高',
      permLabel: '工作区',
      title: '论文总结',
    }),
    false,
    'wide window keeps full AI pills in titlebar',
  )
  assert.equal(
    shouldCollapseTitlebarAi({
      headWidth: 460,
      hasAi: true,
      hasEffort: true,
      modelLabel: 'DeepSeek-V3.2',
      effortLabel: '高',
      permLabel: '工作区',
      title: '论文总结',
    }),
    true,
    'narrow window collapses AI pills into single icon model button',
  )
  const unifiedItems = buildCompactAiMenuItems({
    effortLabel: '高',
    permLabel: '工作区',
    effortItems: [{ label: '✓ 高' }, { label: '　中' }],
    permissionItems: [{ label: '✓ 工作区' }],
    modelItems: [{ label: '✓ DeepSeek-V3.2' }, { label: '　Claude' }],
  })
  assert.equal(unifiedItems[0].id, 'ai.compact.effort', 'Effort submenu sits at top of collapsed model dropdown')
  assert.equal(unifiedItems[0].children.length, 2)
  assert.equal(unifiedItems[1].id, 'ai.compact.permission', 'Permission submenu sits right below Effort')
  assert.equal(unifiedItems[2].separator, true, 'Separator splits submenus from model list')
  assert.equal(unifiedItems[3].label, '✓ DeepSeek-V3.2', 'Model list follows submenus')

  assert.deepEqual(computeToolbarResponsive({ toolbarWidth: 580, prismEnabled: true, prismOpen: false }), {
    prismIconOnly: false,
    compactViewControls: false,
  })
  assert.deepEqual(computeToolbarResponsive({ toolbarWidth: 500, prismEnabled: true, prismOpen: false }), {
    prismIconOnly: true,
    compactViewControls: false,
  })
  assert.deepEqual(computeToolbarResponsive({ toolbarWidth: 420, prismEnabled: true, prismOpen: false }), {
    prismIconOnly: true,
    compactViewControls: true,
  })

  // Render WindowFrame at narrow width (w=420, filesPanelWidth=400) and verify 7a + 7b + 7c DOM
  let openedHeadMenu = null
  const patchedWins = []
  const zoomCalls = []
  const wfState = {
    info: { ai: true, prism: true },
    windows: [],
    workspaces: [],
    wmTheme: 'solid',
    effectiveAppearance: 'dark',
    gridZoom: { desktop: 1, window: 1 },
  }
  const hookSlots = []
  let hookCursor = 0
  const wfReact = {
    useRef: (init) => {
      const i = hookCursor++
      if (!(i in hookSlots)) hookSlots[i] = { current: init }
      return hookSlots[i]
    },
    useState: (init) => {
      const i = hookCursor++
      if (!(i in hookSlots)) hookSlots[i] = typeof init === 'function' ? init() : init
      return [
        hookSlots[i],
        (next) => {
          hookSlots[i] = typeof next === 'function' ? next(hookSlots[i]) : next
        },
      ]
    },
    useEffect: () => {},
    useLayoutEffect: () => {},
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
  }
  let currentNarrowWin = null
  const narrowWf = createWindowFrame({
    h: fakeH,
    React: wfReact,
    getState: () => wfState,
    windowById: () => currentNarrowWin,
    patch: (p) => {
      if (p && p.menu) openedHeadMenu = p.menu
    },
    patchWindow: (_id, p) => patchedWins.push(p),
    t: (k) => k,
    runtime: {
      stateWindow: () => ({
        panelOrder: ['files', 'preview', 'ai'],
        panels: { files: { units: [{}] }, preview: { units: [] }, ai: { units: [] } },
      }),
      layoutOf: () => ({
        order: ['files'],
        widths: { files: 400, ai: 0, preview: 0 },
        mins: { files: 240, ai: 280, preview: 240 },
        panelHidden: { files: false, preview: true, ai: true },
        aiUnits: [],
        squeezed: false,
      }),
      unitsOfWindow: () => [],
      activeUnitOf: () => null,
      activeSessionOf: () => '',
      allAiUnits: () => [],
      queueSummaryOf: () => ({ pending: 0, queued: 0 }),
      setPanelOrder: () => {},
    },
    panelActions: { togglePanel: () => {}, setWidth: () => {} },
    windowDrag: { onHeadDown: () => {}, onGripDown: () => {} },
    winDrag: { onHeadDown: () => {}, onGripDown: () => {} },
    startSplit: {
      startPanelSplit: () => {},
      startAiUnitSplit: () => {},
      startUnitSplit: () => {},
      startResize: () => {},
    },
    selection: { isSelected: () => false, selectOnly: () => {}, clearSelection: () => {}, toggleSelect: () => {} },
    marquee: { start: () => {}, consumeSuppressedClick: () => false },
    drag: { isEmpty: () => true, blocked: () => false, getSelection: () => [] },
    icons: { entryIcon: () => fakeH('span') },
    fileList: { ListView: () => null, sortEntries: (x) => x, sortOptions: [] },
    sessionTabs: { SessionTabs: () => null },
    aiUnitView: { AiUnitView: () => null },
    previewPanel: { PreviewPanel: () => null, isPreviewWrapped: () => false },
    previewView: { PreviewPane: () => null },
    aiOptions: {
      effectiveModelValue: () => 'ds::v3',
      modelLabelOf: () => 'DeepSeek-V3.2',
      effortLabelOf: () => '高',
      permissionLabelOf: () => '工作区',
      modelMenuItems: () => [{ label: '✓ DeepSeek-V3.2' }],
      effortMenuItems: () => [{ label: '✓ 高' }],
      permissionMenuItems: () => [{ label: '✓ 工作区' }],
    },
    textCommands: { textFieldOf: () => null, textMenuItems: () => [] },
    aiViewOf: () => ({ model: 'ds::v3', effort: 'high', permission: 'workspace' }),
    references: { add: () => {}, remove: () => {}, clear: () => {} },
    mentionView: () => null,
    mentionCaret: () => {},
    mentionClose: () => {},
    mentionKeyDown: () => null,
    mentionAccept: () => null,
    slashView: () => null,
    slashCaret: () => {},
    slashClose: () => {},
    slashKeyDown: () => null,
    slashAccept: () => null,
    slashCatalog: () => null,
    slashTriggerItem: () => null,
    menus: { blankMenuItems: () => [] },
    bodyNodes: new Map(),
    inputNodes: new Map(),
    viewState: { focusInput: () => {}, saveScroll: () => {}, restoreScroll: () => {}, pathDrafts: new Map() },
    prismCanvas: { PrismCanvas: () => null, lensRegistry: null },
    prismClient: { togglePrism: () => {} },
    gridZoomActions: { setZoomIdx: (scope, idx) => zoomCalls.push({ scope, idx }) },
    tabActions: { openTab: () => {}, switchTab: () => {}, closeTab: () => {} },
    closeWindow: () => {},
    toggleMaximize: () => {},
    bringToFront: () => {},
    navigateWindow: () => {},
    canStep: () => false,
    stepHistory: () => {},
    openEntry: () => {},
    openEntryContextMenu: () => {},
    openBlankContextMenu: () => {},
    setTip: () => {},
    trashBody: { TrashBody: () => null },
    trashView: { TrashBody: () => null },
    entryItem: { EntryItem: () => null },
    scrollMemory: new Map(),
  })
  const makeNarrowWin = (viewMode) => ({
    id: 'w-narrow',
    kind: 'folder',
    title: '论文总结长目录名',
    path: 'D:\\论文总结长目录名',
    x: 40,
    y: 40,
    w: 420,
    h: 500,
    maximized: false,
    viewMode,
    entries: [],
    history: ['D:\\论文总结长目录名'],
    historyIndex: 0,
    tabs: [
      { id: 't1', title: 'Tab 1', path: 'D:\\Tab1' },
      { id: 't2', title: 'Tab 2', path: 'D:\\Tab2' },
      { id: 't3', title: 'Tab 3', path: 'D:\\Tab3' },
    ],
    activeTabId: 't2',
  })
  const renderNarrow = (viewMode) => {
    hookCursor = 0
    currentNarrowWin = makeNarrowWin(viewMode)
    return narrowWf.WindowFrame({ win: currentNarrowWin, zIndex: 10 })
  }
  let narrowTree = renderNarrow('grid')
  const compactAiBtn = walkNodes(narrowTree).find((n) => n.props && n.props['data-fm-head-model-compact'] === '1')
  assert.ok(compactAiBtn, 'narrow WindowFrame collapses titlebar AI pills into single compact icon button')
  assert.equal(compactAiBtn.props.title, 'DeepSeek-V3.2 · 高 · 工作区', 'compact AI button tooltip shows full summary')
  compactAiBtn.props.onClick({
    stopPropagation: () => {},
    currentTarget: { getBoundingClientRect: () => ({ left: 80, bottom: 36 }) },
  })
  assert.ok(
    openedHeadMenu &&
      openedHeadMenu.items[0].id === 'ai.compact.effort' &&
      openedHeadMenu.items[1].id === 'ai.compact.permission',
    'clicking compact AI button opens unified dropdown with Effort & Permission submenus at top',
  )

  const prismBtn = walkNodes(narrowTree).find((n) => n.props && n.props['data-fm-prism-toggle'] === '1')
  assert.equal(prismBtn.props['data-fm-prism-icon-only'], '1', 'narrow toolbar hides Prism label text')
  assert.ok(
    !walkNodes(prismBtn).some((n) => n.type === 'span' && n.children && n.children.includes('棱镜')),
    'Prism button drops 棱镜 text node when icon-only',
  )

  const compactViewBtn = walkNodes(narrowTree).find((n) => n.props && n.props['data-fm-view-compact-btn'] === '1')
  assert.ok(compactViewBtn, 'narrow toolbar collapses view buttons + zoom button into single compact view button')
  assert.equal(compactViewBtn.props['data-fm-icon'], 'grid')
  compactViewBtn.props.onClick({ stopPropagation: () => {} })
  narrowTree = renderNarrow('grid')
  const viewZoomPop = walkNodes(narrowTree).find((n) => n.props && n.props['data-fm-view-zoom-pop'] === '1')
  assert.ok(viewZoomPop, 'clicking compact view button opens frosted View + Icon-Size bubble popover')
  const popViewBtns = walkNodes(viewZoomPop).filter((n) => n.props && n.props['data-fm-view-mode'])
  const popZoomBtns = walkNodes(viewZoomPop).filter((n) => n.props && n.props['data-fm-zoom-level'])
  assert.equal(popViewBtns.length, 3, 'bubble exposes all 3 view mode buttons')
  assert.equal(popZoomBtns.length, 4, 'bubble exposes all 4 icon-size pills')
  assert.equal(popZoomBtns[2].props.disabled, false, 'icon-size pills are enabled in grid view')
  popZoomBtns[2].props.onClick({ stopPropagation: () => {} })
  assert.deepEqual(zoomCalls[0], { scope: 'window', idx: 2 }, 'clicking icon-size pill applies window grid zoom')

  // Switch to list view: bubble stays open and icon-size pills become disabled/dimmed
  narrowTree = renderNarrow('list')
  const viewZoomPopList = walkNodes(narrowTree).find((n) => n.props && n.props['data-fm-view-zoom-pop'] === '1')
  assert.ok(viewZoomPopList, 'bubble stays open when switching views inside it')
  const listZoomBtns = walkNodes(viewZoomPopList).filter((n) => n.props && n.props['data-fm-zoom-level'])
  assert.ok(
    listZoomBtns.every((b) => b.props.disabled === true),
    'icon-size pills stay visible but disabled in list/column view',
  )

  // 7c. File Tab Bar: tabs live inside .fm-file-tabs-scroll while '+' button sits pinned outside
  const tabsBar = walkNodes(narrowTree).find((n) => n.props && n.props['data-fm-file-tabs'] === '1')
  const tabsScroller =
    tabsBar && tabsBar.children.find((c) => c && c.props && c.props['data-fm-file-tabs-scroll'] === '1')
  const tabAddDirect = tabsBar && tabsBar.children.find((c) => c && c.props && c.props['data-fm-file-tab-add'] === '1')
  assert.ok(tabsScroller && tabAddDirect, '+ new tab button sits outside .fm-file-tabs-scroll so it never scrolls')
  assert.equal(
    walkNodes(tabsScroller).filter((n) => n.props && n.props['data-fm-file-tab']).length,
    3,
    'all file tabs render inside the horizontal scroll container',
  )
  assert.ok(
    WINDOWS_CHROME_CSS.includes('.fm-head-left{flex:1 1 0;min-width:max-content') &&
      !WINDOWS_CHROME_CSS.includes('.fm-win-title{position:absolute;left:50%') &&
      FILES_FINDER_CSS.includes('.fm-file-tabs-scroll{') &&
      FILES_FINDER_CSS.includes('.fm-file-tabs-scroll::-webkit-scrollbar{display:none}') &&
      FILES_FINDER_CSS.includes('.fm-view-zoom-pop{') &&
      LIGHT_THEME_CSS.includes('.fm-view-zoom-pop'),
    'responsive CSS rules for collision-proof titlebar, hidden-scrollbar tab scroller, and light/dark view bubble exist',
  )
})

test('QA18-polish-batch: submenu queue & hover-scroll, blank undo/redo hidden, toaster menu/drag-to-file, prism subfolder inheritance, WM progress cards, elastic scroll bottom rebound & AI initial bottom', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const { computeScrollEdgeFlags, createDialogComponents } = await import('../src/ui/dialogs.js')
  const { MENUS_CSS } = await import('../src/ui/styles/dialogs-menus.js')
  const { MOTION_CSS } = await import('../src/ui/styles/motion.js')
  const { AI_CSS, PRISM_EAGER_CSS } = await import('../src/ui/styles/ai.js')
  const { FILES_BODY_CSS, FILES_FINDER_CSS } = await import('../src/ui/styles/files.js')
  const { createMenus } = await import('../src/files/menus.js')
  const { createContextMenuRegistry } = await import('../src/ui/context-menu.js')
  const { findNearestPrismAncestorPath, resolveToolbarPrismTarget } = await import('../src/prism/state.js')
  const { createPrismClient } = await import('../src/prism/client.js')
  const { toasterAcceptsFilePath, resolveDraggedToaster } = await import('../src/toaster/state.js')
  const { createDragService } = await import('../src/files/drag.js')
  const { createEntryItem } = await import('../src/files/entry-item.js')
  const { createWorkspaceActions } = await import('../src/desktop/workspace-actions.js')
  const { createSessionTransferClient } = await import('../src/ai/session-transfer-client.js')
  const { attachElasticScroll } = await import('../src/ui/elastic-scroll.js')
  const { createWindowViewState } = await import('../src/windows/view-state.js')
  const { createAiUnitView } = await import('../src/ai/unit-view.js')

  const walk = (node, out = []) => {
    if (!node) return out
    if (Array.isArray(node)) {
      for (const c of node) walk(c, out)
      return out
    }
    if (typeof node === 'object') {
      out.push(node)
      if (node.children) walk(node.children, out)
      if (node.props && node.props.children) walk(node.props.children, out)
    }
    return out
  }

  // 1 & 2. Submenu presence queue + top/bottom hover-scroll edge hotzones
  assert.deepEqual(
    computeScrollEdgeFlags({ scrollTop: 0, scrollHeight: 200, clientHeight: 200 }),
    { canUp: false, canDown: false },
    'non-overflowing menu shows neither edge hotzone',
  )
  assert.deepEqual(
    computeScrollEdgeFlags({ scrollTop: 0, scrollHeight: 420, clientHeight: 200 }),
    { canUp: false, canDown: true },
    'scrolled-to-top overflowing menu shows bottom edge hotzone only',
  )
  assert.deepEqual(
    computeScrollEdgeFlags({ scrollTop: 100, scrollHeight: 420, clientHeight: 200 }),
    { canUp: true, canDown: true },
    'mid-scrolled menu shows both top and bottom edge hotzones',
  )
  assert.deepEqual(
    computeScrollEdgeFlags({ scrollTop: 220, scrollHeight: 420, clientHeight: 200 }),
    { canUp: true, canDown: false },
    'scrolled-to-bottom menu shows top edge hotzone only',
  )
  assert.ok(
    MENUS_CSS.includes('.fm-menu-scroll-edge') && MOTION_CSS.includes('.fm-submenu.is-closing'),
    'hover-scroll edge CSS and closing submenu z-index stacking CSS exist',
  )

  const dlgHooks = []
  let dlgCursor = 0
  let dlgEffects = []
  const dlgReact = {
    useState(init) {
      const i = dlgCursor++
      if (!(i in dlgHooks)) dlgHooks[i] = typeof init === 'function' ? init() : init
      return [dlgHooks[i], (v) => (dlgHooks[i] = typeof v === 'function' ? v(dlgHooks[i]) : v)]
    },
    useRef(init) {
      const i = dlgCursor++
      if (!(i in dlgHooks)) dlgHooks[i] = { current: init }
      return dlgHooks[i]
    },
    useEffect(fn, deps) {
      const i = dlgCursor++
      const prev = dlgHooks[i]
      const changed = !prev || !Array.isArray(deps) || deps.some((d, idx) => !Object.is(d, prev[idx]))
      dlgHooks[i] = deps
      if (changed) dlgEffects.push(fn)
    },
    useLayoutEffect() {},
    useCallback(fn) {
      return fn
    },
    useMemo(fn) {
      return fn()
    },
  }
  const { ContextMenu } = createDialogComponents({
    h: fakeH,
    React: dlgReact,
    patch: () => {},
    t: (k) => k,
    clipboard: {},
  })
  const stableMenuObj = { x: 40, y: 40 }
  const twoSubActions = [
    { id: 's1', label: '子菜单 A', children: [{ label: 'A1', onClick: () => {} }] },
    { id: 's2', label: '子菜单 B', children: [{ label: 'B1', onClick: () => {} }] },
  ]
  const renderCm = () => {
    dlgCursor = 0
    dlgEffects = []
    const tree = ContextMenu({ menu: stableMenuObj, actions: twoSubActions })
    for (const fn of dlgEffects) fn()
    return tree
  }
  const prevWinForSub = globalThis.window
  globalThis.window = { innerWidth: 1200, innerHeight: 800, matchMedia: () => ({ matches: false }) }
  try {
    let cmTree = renderCm()
    const rows1 = walk(cmTree).filter((n) => n.props && n.props['data-fm-menu-idx'] !== undefined)
    rows1[0].props.onPointerEnter({
      currentTarget: { getBoundingClientRect: () => ({ right: 180, left: 40, top: 44 }) },
    })
    cmTree = renderCm()
    assert.equal(
      walk(cmTree).filter((n) => n.props && n.props['data-fm-submenu'] === '1').length,
      1,
      'hovering first parent renders one submenu',
    )
    // Switch directly to second submenu: old submenu stays mounted with is-closing while new opens in parallel
    const rows2 = walk(cmTree).filter((n) => n.props && n.props['data-fm-menu-idx'] !== undefined)
    rows2[1].props.onPointerEnter({
      currentTarget: { getBoundingClientRect: () => ({ right: 180, left: 40, top: 72 }) },
    })
    cmTree = renderCm()
    cmTree = renderCm()
    const subPanels = walk(cmTree).filter((n) => n.props && n.props['data-fm-submenu'] === '1')
    assert.equal(subPanels.length, 2, 'consecutive submenu switch keeps closing submenu alongside new submenu')
    assert.ok(
      subPanels.some((n) => String(n.props.className).includes('is-closing')) &&
        subPanels.some((n) => !String(n.props.className).includes('is-closing')),
      'one submenu is closing while the other enters fresh',
    )
  } finally {
    if (prevWinForSub === undefined) delete globalThis.window
    else globalThis.window = prevWinForSub
  }

  // 3 & 4. Blank menu hides unavailable Undo/Redo; File Toaster submenu grays incompatible at bottom + empty hint
  const menuState = {
    info: { toaster: true },
    history: { undo: null, redo: null },
    clipboard: null,
    toaster: {
      toasters: [
        { id: 't-pdf', name: 'PDF 摘要', icon: '📄', inputMode: 'file', fileFilter: { extensions: ['.pdf'] } },
        { id: 't-img', name: '图片压缩', icon: '🖼️', inputMode: 'file', fileFilter: { extensions: ['.png'] } },
        { id: 't-evt', name: '日报事件', icon: '☀️', inputMode: 'event' },
      ],
    },
  }
  const cm = createContextMenuRegistry({ getState: () => menuState, patch: () => {}, setTip: () => {} })
  createMenus({
    contextMenu: cm,
    getState: () => menuState,
    patch: () => {},
    rpc: async () => ({ ok: true }),
    t: (k) => k,
    setTip: () => {},
    describeError: String,
    baseName: (p) =>
      String(p || '')
        .split(/[\\/]/)
        .pop() || '',
    dirName: (p) => String(p || '').replace(/[\\/][^\\/]+$/, ''),
    refreshPath: () => {},
    refreshHistoryState: () => {},
    selection: { getSelection: () => [], ensureSelected: () => {}, selectOnly: () => {} },
    clipboard: { copySelection: () => {}, pasteInto: () => {} },
    mutations: { beginRename: () => {}, remove: () => {}, createIn: () => {} },
    addAiReferences: () => {},
    focusWindowInput: () => {},
    showAiPanel: () => {},
    panelDefs: [],
    windowById: () => null,
    openWindow: () => {},
    navigateWindow: () => {},
    togglePreview: () => {},
    undoLast: async () => {},
    redoLast: async () => {},
    cycleWallpaper: () => {},
    workspaceFolders: { rootForEntry: () => null, rootForPath: () => null, isWorkspace: () => false },
    onDropToToaster: () => {},
  })
  const blankEmpty = cm.resolve(
    cm.resolveContext(null, {
      target: { kind: 'blank', path: 'D:\\Desk' },
      surface: { kind: 'desktop' },
      selection: { mode: 'none', count: 0, items: [] },
    }),
  )
  assert.ok(
    !blankEmpty.some((it) => it.id === 'blank.undo' || it.id === 'blank.redo'),
    'blank context menu hides Undo and Redo completely when unavailable',
  )
  menuState.history = { undo: { label: '删除' }, redo: null }
  const blankWithUndo = cm.resolve(
    cm.resolveContext(null, {
      target: { kind: 'blank', path: 'D:\\Desk' },
      surface: { kind: 'desktop' },
      selection: { mode: 'none', count: 0, items: [] },
    }),
  )
  assert.ok(
    blankWithUndo.some((it) => it.id === 'blank.undo') && !blankWithUndo.some((it) => it.id === 'blank.redo'),
    'blank context menu shows Undo when available while keeping unavailable Redo hidden',
  )

  const filePdfItems = cm.resolve(
    cm.resolveContext(null, {
      target: { kind: 'file', entry: { path: 'D:\\a\\doc.pdf', name: 'doc.pdf', dir: false } },
      surface: { kind: 'files-panel', window: { id: 'w1', path: 'D:\\a' } },
      selection: { mode: 'single', count: 1, items: ['D:\\a\\doc.pdf'] },
    }),
  )
  const toasterSubPdf = filePdfItems.find((it) => it.id === 'file.toaster-drop')
  assert.ok(toasterSubPdf && Array.isArray(toasterSubPdf.children), 'file menu has Toaster submenu')
  assert.equal(toasterSubPdf.children[0].id, 'file.toaster-drop.t-pdf', 'compatible toaster placed first')
  assert.equal(Boolean(toasterSubPdf.children[0].disabled), false, 'compatible toaster is enabled')
  assert.equal(toasterSubPdf.children[1].separator, true, 'separator divides compatible and incompatible toasters')
  assert.equal(toasterSubPdf.children[2].id, 'file.toaster-drop.t-img', 'incompatible toaster placed below separator')
  assert.equal(toasterSubPdf.children[2].disabled, true, 'incompatible toaster is grayed/disabled')

  const fileTxtItems = cm.resolve(
    cm.resolveContext(null, {
      target: { kind: 'file', entry: { path: 'D:\\a\\note.txt', name: 'note.txt', dir: false } },
      surface: { kind: 'files-panel', window: { id: 'w1', path: 'D:\\a' } },
      selection: { mode: 'single', count: 1, items: ['D:\\a\\note.txt'] },
    }),
  )
  const toasterSubTxt = fileTxtItems.find((it) => it.id === 'file.toaster-drop')
  assert.equal(toasterSubTxt.children[0].label, '无可用面包机', 'zero compatible toasters shows hint above separator')
  assert.equal(toasterSubTxt.children[0].disabled, true, 'empty hint item is disabled')
  assert.equal(toasterSubTxt.children[1].separator, true, 'separator appears below empty hint')
  assert.ok(
    toasterSubTxt.children.slice(2).every((c) => c.disabled === true),
    'all incompatible toasters below separator are disabled',
  )

  // 5. Compact Prism icon optical centering, compact composer placeholder, autoFolderRef strictly workspace subfolders
  assert.ok(
    PRISM_EAGER_CSS.includes('.fm-prism-toggle.is-icon-only.is-no-spectrum .prism-icon-sprite'),
    'compact prism icon-only without spectrum rays applies optical centering shift',
  )
  const frameSrc =
    fs.readFileSync(path.join(process.cwd(), 'src/windows/frame.js'), 'utf8') +
    '\n' +
    fs.readFileSync(path.join(process.cwd(), 'src/ai/composer-bar.js'), 'utf8')
  const appSrc = fs.readFileSync(path.join(process.cwd(), 'src/app.js'), 'utf8')
  assert.ok(
    frameSrc.includes('compactComposer') && frameSrc.includes("'问 AI 关于这个文件夹…'"),
    'narrow/compact window hides Enter-to-send suffix in composer placeholder',
  )
  assert.ok(
    appSrc.includes('const mounted = resolveMountedWorkspacePath(win.path)') &&
      !appSrc.includes('mountedFolderOfWindow(winId) || resolveMountedWorkspacePath(win.path) || win.path'),
    'syncSubfolderAutoReference restricts auto folder chip strictly to registered workspace subfolders',
  )

  // 6. Prism subfolder inherits parent Prism state, left-click jumps back, right-click allows separate nested Prism
  const prismSlice = {
    configuredPathKeys: ['d:/proj'],
    appliedLensesByPathKey: {
      'd:/proj': ['briefing'],
    },
  }
  const fakeLensReg = {
    get: (id) => (id === 'briefing' ? { id, title: '目录简报', color: '#fb7185' } : null),
  }
  assert.equal(
    findNearestPrismAncestorPath('D:\\Proj\\src\\deep', prismSlice),
    'D:\\Proj',
    'finds nearest configured Prism ancestor preserving path casing',
  )
  const resolvedSub = resolveToolbarPrismTarget('D:\\Proj\\src\\deep', prismSlice, fakeLensReg)
  assert.equal(resolvedSub.isInherited, true, 'subfolder marks Prism toolbar target as inherited')
  assert.equal(resolvedSub.targetPath, 'D:\\Proj', 'inherited targetPath resolves to parent Prism folder')
  assert.equal(resolvedSub.lenses.length, 1, 'inherited target exposes parent Prism lenses')

  const openedPrismPaths = []
  let patchedPrismMenu = null
  const prismState = {
    info: { prism: true },
    prism: prismSlice,
    windows: [{ id: 'w-sub', path: 'D:\\Proj\\src\\deep', prismOpen: false }],
  }
  const pc = createPrismClient({
    getState: () => prismState,
    patch: (next) => {
      if (next && next.menu) patchedPrismMenu = next.menu
    },
    patchWindow: () => {},
    rpc: async () => ({ ok: true, config: { appliedLenses: ['briefing'] } }),
    navigateWindow: (winId, targetPath) => openedPrismPaths.push({ winId, targetPath }),
    windowById: (id) => prismState.windows.find((w) => w.id === id) || null,
    focusedWindow: () => prismState.windows[0],
    setTip: () => {},
    baseName: (p) => String(p).split(/[\\/]/).pop(),
  })
  await pc.togglePrism('w-sub')
  assert.equal(
    openedPrismPaths.some((call) => call.winId === 'w-sub' && call.targetPath === 'D:\\Proj'),
    true,
    'clicking Prism button in subfolder navigates back to parent Prism directory',
  )
  pc.openToggleContextMenu({ preventDefault: () => {}, stopPropagation: () => {}, clientX: 40, clientY: 40 }, 'w-sub')
  const subCtxItems = (patchedPrismMenu && (patchedPrismMenu.actions || patchedPrismMenu.items)) || []
  assert.ok(
    subCtxItems.some((it) => String(it.label || '').includes('为当前子目录单独开启棱镜')),
    'right-click menu on inherited Prism button offers separate subfolder Prism option',
  )

  // 7. Drag Toaster onto single file + dim incompatible files across EntryItem & Topbar capsule draggable
  const pdfToaster = { id: 't-pdf', name: 'PDF 摘要', inputMode: 'file', fileFilter: { extensions: ['.pdf'] } }
  const evtToaster = { id: 't-evt', name: '日报', inputMode: 'event' }
  assert.equal(toasterAcceptsFilePath(pdfToaster, 'D:\\docs\\report.PDF'), true, 'matches .pdf case-insensitively')
  assert.equal(toasterAcceptsFilePath(pdfToaster, 'D:\\docs\\photo.png'), false, 'rejects non-matching extension')
  assert.equal(
    toasterAcceptsFilePath(pdfToaster, 'D:\\docs\\Makefile'),
    false,
    'rejects extensionless file when restricted',
  )
  assert.equal(
    toasterAcceptsFilePath(evtToaster, 'D:\\docs\\report.pdf'),
    false,
    'event-mode toaster rejects all files',
  )

  const dragSvc = createDragService({
    getState: () => ({ selection: ['D:\\docs\\report.pdf', 'D:\\docs\\other.pdf'] }),
    samePath: (a, b) => String(a).toLowerCase() === String(b).toLowerCase(),
    dirName: (p) => String(p).replace(/[\\/][^\\/]+$/, ''),
    clipboard: {},
  })
  dragSvc.startToasterDrag(
    { clientX: 10, clientY: 10 },
    { toasterId: 't-pdf', name: 'PDF 摘要', icon: '📄', color: '#f59e0b', fromTopbar: true },
  )
  assert.equal(dragSvc.getToasterDrag().fromTopbar, true, 'drag service preserves fromTopbar flag')

  const droppedFileCalls = []
  const eiState = {
    info: { toaster: true },
    draggingToasterId: 't-pdf',
    toaster: { toasters: [pdfToaster] },
  }
  assert.equal(resolveDraggedToaster(eiState, dragSvc).id, 't-pdf', 'resolveDraggedToaster returns live toaster')
  const { EntryItem } = createEntryItem({
    h: fakeH,
    getState: () => eiState,
    patch: () => {},
    icons: { attachIcon: () => {} },
    glyphFor: () => '📄',
    selection: { getSelection: () => ['D:\\docs\\report.pdf', 'D:\\docs\\other.pdf'], ensureSelected: () => {} },
    drag: dragSvc,
    mutations: {},
    onDropToasterOnFile: (tid, fp, sid) => droppedFileCalls.push({ tid, fp, sid }),
  })
  const pngNode = EntryItem({
    entry: { path: 'D:\\docs\\photo.png', name: 'photo.png', dir: false },
    surfaceId: 'w1',
  })
  const pdfNode = EntryItem({
    entry: { path: 'D:\\docs\\report.pdf', name: 'report.pdf', dir: false },
    surfaceId: 'w1',
  })
  assert.equal(pngNode.props['data-fm-toaster-dim'], '1', 'incompatible file is dimmed during toaster drag')
  assert.equal(pdfNode.props['data-fm-toaster-dim'], undefined, 'compatible file is NOT dimmed during toaster drag')
  // Dropping on incompatible file does nothing
  let prevented = false
  pngNode.props.onDrop({
    preventDefault: () => (prevented = true),
    stopPropagation: () => {},
    currentTarget: { classList: { remove: () => {} } },
  })
  assert.equal(prevented, false, 'incompatible file rejects toaster drop')
  assert.equal(droppedFileCalls.length, 0, 'incompatible file drop invokes nothing')
  // Dropping on compatible file feeds ONLY that single hovered file (not multi-selection)
  pdfNode.props.onDrop({
    preventDefault: () => (prevented = true),
    stopPropagation: () => {},
    currentTarget: { classList: { remove: () => {} } },
  })
  assert.equal(prevented, true, 'compatible file accepts toaster drop')
  assert.deepEqual(
    droppedFileCalls,
    [{ tid: 't-pdf', fp: 'D:\\docs\\report.pdf', sid: 'w1' }],
    'dropping toaster onto file feeds ONLY the single hovered file',
  )

  // 8. Workspace Manager delete / session trash progress cards
  const wsTaskLog = []
  const fakeNc = {
    upsertTask: (job) => wsTaskLog.push({ op: 'upsert', job }),
    settleTask: (jobId, spec) => wsTaskLog.push({ op: 'settle', jobId, spec }),
  }
  let capturedConfirm = null
  const wsAct = createWorkspaceActions({
    getState: () => ({ windows: [], fileOps: [] }),
    patch: (next) => {
      if (next && next.dialog) capturedConfirm = next.dialog
    },
    rpc: async () => ({ removed: true }),
    notificationCenter: fakeNc,
    baseName: (p) => String(p).split(/[\\/]/).pop(),
    samePath: (a, b) => a === b,
    loadWorkspaces: async () => {},
    setTip: () => {},
    describeError: String,
    resetWindowAi: () => {},
    focusOrOpenPath: () => {},
  })
  wsAct.removeWorkspace({ id: 'ws-1', path: 'D:\\Alpha', title: 'Alpha' })
  await capturedConfirm.onConfirm()
  assert.ok(
    wsTaskLog.some((e) => e.op === 'upsert' && e.job.kind === 'workspaceDelete' && e.job.status === 'running') &&
      wsTaskLog.some((e) => e.op === 'settle' && e.spec.kind === 'workspaceDelete' && e.spec.status === 'done'),
    'removeWorkspace emits immediate running progress card and settles to done',
  )

  const stTaskLog = []
  const stClient = createSessionTransferClient({
    getState: () => ({ sessions: [{ sessionId: 's1', title: 'Chat 1' }], archivedIds: [], pinnedIds: [], fileOps: [] }),
    patch: () => {},
    rpc: async () => ({ done: [{ sessionId: 's1', title: 'Chat 1' }], failed: [], entries: [] }),
    notificationCenter: {
      upsertTask: (job) => stTaskLog.push({ op: 'upsert', job }),
      settleTask: (jobId, spec) => stTaskLog.push({ op: 'settle', jobId, spec }),
    },
  })
  await stClient.trashSessions([{ sessionId: 's1', title: 'Chat 1' }])
  assert.ok(
    stTaskLog.some((e) => e.op === 'upsert' && e.job.kind === 'sessionTrash' && e.job.status === 'running') &&
      stTaskLog.some((e) => e.op === 'settle' && e.spec.kind === 'sessionTrash' && e.spec.status === 'done'),
    'trashSessions emits immediate running progress card and settles to done',
  )

  // 9. File panel elastic scroll bottom rebound protection & overflow:clip wrappers
  assert.ok(
    FILES_BODY_CSS.includes('.fm-body-clip{') &&
      FILES_BODY_CSS.includes('overflow:clip') &&
      FILES_FINDER_CSS.includes('.fm-col-clip{') &&
      FILES_FINDER_CSS.includes('.fm-cols-clip{'),
    'scroll containers wrap translated elastic children inside overflow:clip boundaries',
  )
  const elasticListeners = new Map()
  const elasticContainer = {
    scrollTop: 600,
    scrollHeight: 1000,
    clientHeight: 400,
    addEventListener(type, fn) {
      elasticListeners.set(type, fn)
    },
    removeEventListener(type) {
      elasticListeners.delete(type)
    },
  }
  const elasticInner = { style: { transform: '', transition: '' } }
  const detachElastic = attachElasticScroll(elasticContainer, elasticInner, {
    axis: 'y',
    settleMs: 30,
    springMs: 120,
  })
  // Scroll past bottom, then simulate Blink clamping scrollTop to 565 during negative translate3d
  elasticListeners.get('wheel')({ deltaY: 120, deltaX: 0, ctrlKey: false, metaKey: false })
  elasticContainer.scrollTop = 565
  await new Promise((r) => setTimeout(r, 220))
  assert.equal(
    elasticContainer.scrollTop,
    600,
    'elastic scroll restores scrollTop to exact bottom maxTop on rebound instead of staying stuck above bottom',
  )
  assert.equal(elasticInner.style.transform, '', 'elastic transform cleared after rebound')
  detachElastic()

  // 10. AI panel initial bottom positioning (zero top-to-bottom jump)
  const vs = createWindowViewState()
  const fakeAiNode = {
    scrollTop: 0,
    scrollHeight: 3200,
    clientHeight: 400,
    isConnected: true,
    addEventListener() {},
  }
  vs.flowNodes.set('w-ai', fakeAiNode)
  vs.scrollToEnd('w-ai', true)
  assert.equal(fakeAiNode.scrollTop, 3200, 'viewState.scrollToEnd snaps scrollTop synchronously before next paint')
  vs.dispose()

  const aiHooks = []
  let aiCursor = 0
  let pendingLayoutEffects = []
  const aiReact = {
    useState(init) {
      const i = aiCursor++
      if (!(i in aiHooks)) aiHooks[i] = typeof init === 'function' ? init() : init
      return [aiHooks[i], (v) => (aiHooks[i] = typeof v === 'function' ? v(aiHooks[i]) : v)]
    },
    useRef(init) {
      const i = aiCursor++
      if (!(i in aiHooks)) aiHooks[i] = { current: init }
      return aiHooks[i]
    },
    useEffect() {},
    useLayoutEffect(fn) {
      pendingLayoutEffects.push(fn)
    },
    useCallback(fn) {
      return fn
    },
    useMemo(fn) {
      return fn()
    },
  }
  const aiFlowNodes = new Map()
  const aiScrollMem = new Map()
  const { AiUnitView } = createAiUnitView({
    h: fakeH,
    React: aiReact,
    rowsView: {
      ConversationRow: (p) => fakeH('div', null, p && p.row ? p.row.key : ''),
      TurnTailRow: () => null,
      ReasoningBlock: () => null,
      RunningTail: () => null,
      renderMarkdown: () => null,
      primitives: { renderIcon: () => 'v' },
    },
    flowNodes: aiFlowNodes,
    scrollMemory: aiScrollMem,
    getDragSelection: () => [],
    setDropTarget: () => {},
    clearDropTarget: () => {},
    hideDropTip: () => {},
    references: { add: () => {} },
    focusWindowInput: () => {},
    setTip: () => {},
    baseName: () => 'Demo',
    loadEarlier: () => Promise.resolve(),
    forkAtMessage: () => Promise.resolve(),
    openInHost: () => {},
    stopWindow: () => {},
    scrollToEnd: () => {},
    withdrawQueued: () => Promise.resolve(),
    sendQueuedNow: () => Promise.resolve(),
    rpc: () => Promise.resolve({}),
    patchWindowAi: () => {},
  })
  const manyRows = []
  for (let idx = 1; idx <= 36; idx += 1) {
    manyRows.push({ kind: 'user', key: 'row-' + idx, seq: idx, turn: idx, text: 'msg ' + idx, time: idx * 1000 })
  }
  aiCursor = 0
  pendingLayoutEffects = []
  const aiTree = AiUnitView({
    win: {
      id: 'w-ai-init',
      path: 'D:\\Demo',
      ai: { sessionId: 's-init', busy: false, conv: { sessionId: 's-init', rows: manyRows } },
    },
    panelWidth: 360,
    order: 0,
  })
  const mountedKeys = walk(aiTree)
    .filter((n) => n.props && n.props.className === 'fm-ai-vitem')
    .map((n) => n.props['data-row-key'])
  assert.ok(
    mountedKeys.includes('row-36') && !mountedKeys.includes('row-1'),
    'first render of AiUnitView mounts bottom rows immediately instead of top rows',
  )
  const flowEl = walk(aiTree).find((n) => n.props && n.props.className === 'fm-ai-flow')
  const domFlow = {
    scrollTop: 0,
    clientHeight: 360,
    scrollHeight: 2800,
    clientWidth: 360,
    __fmScrollBound: false,
    addEventListener() {},
    querySelectorAll: () => [],
  }
  flowEl.props.ref(domFlow)
  assert.equal(domFlow.scrollTop, 2800, 'bindFlow snaps fresh AI panel directly to bottom on mount')
  domFlow.scrollTop = 0
  for (const fn of pendingLayoutEffects) fn()
  assert.equal(domFlow.scrollTop, 2800, 'useLayoutEffect snaps AI panel to bottom synchronously before first paint')
})

test('QA19-three-bugfixes: full slash/mention menus, zoomed file virtual grid bottom reachability & AI scrollbar/jump stabilization', async () => {
  const fs = await import('node:fs')
  const path = await import('node:path')
  const { SLASH_MENU_LIMIT, slashCandidates } = await import('../src/ai/commands.js')
  const { MENTION_MENU_LIMIT, mentionCandidates } = await import('../src/ai/mentions.js')
  const { computeGridColumns } = await import('../src/files/keyboard-nav.js')
  const { computeVirtualSlice, scrollTopForIndex } = await import('../src/files/virtual-window.js')
  const { estimateRowHeight } = await import('../src/ai/row-virtualizer.js')
  const { createAiUnitView } = await import('../src/ai/unit-view.js')

  const walk = (node, out = []) => {
    if (!node) return out
    if (Array.isArray(node)) {
      for (const c of node) walk(c, out)
      return out
    }
    if (typeof node === 'object') {
      out.push(node)
      if (node.children) walk(node.children, out)
      if (node.props && node.props.children) walk(node.props.children, out)
    }
    return out
  }

  // 1. `/` and `@` menus return full scrollable lists (>8 items), not truncated at 8
  const manySkills = Array.from({ length: 30 }, (_, i) => ({
    name: 'skill-' + String(i + 1).padStart(2, '0'),
    description: 'Skill #' + (i + 1),
  }))
  const fewCommands = [
    { name: 'compact', description: 'Compact history' },
    { name: 'plan', description: 'Toggle plan mode' },
    { name: 'help', description: 'Show help' },
  ]
  const slashItems = slashCandidates(
    { commands: fewCommands, skills: manySkills },
    { leading: true, query: '' },
    { limit: SLASH_MENU_LIMIT },
  )
  assert.equal(slashItems.length, 33, 'slash menu exposes all 3 commands + 30 skills instead of truncating at 8')

  const manyFiles = Array.from({ length: 42 }, (_, i) => ({
    name: 'file-' + i + '.md',
    path: 'D:\\ws\\file-' + i + '.md',
    dir: i < 5,
  }))
  const mentionItems = mentionCandidates(manyFiles, '', { limit: MENTION_MENU_LIMIT })
  assert.equal(mentionItems.length, 42, '@ mention menu exposes all 42 entries instead of truncating at 8')

  const frameSrc =
    fs.readFileSync(path.join(process.cwd(), 'src/windows/frame.js'), 'utf8') +
    '\n' +
    fs.readFileSync(path.join(process.cwd(), 'src/ai/composer-bar.js'), 'utf8')
  const composerSrc = fs.readFileSync(path.join(process.cwd(), 'src/ai/composer.js'), 'utf8')
  assert.ok(
    composerSrc.includes('SLASH_MENU_LIMIT') &&
      composerSrc.includes('MENTION_MENU_LIMIT') &&
      frameSrc.includes('fm-mention-section'),
    'composer passes expanded limits and frame renders grouped section headers',
  )

  // 2. File panel virtual grid matches zoomed cellW/cellH so bottom files are never cut off
  assert.equal(computeGridColumns(500, 94, 4), 4, 'standard zoom (94px cellW, 4px gap) at 500px fits 4 cols')
  assert.equal(computeGridColumns(500, 136, 4), 3, 'huge zoom (136px cellW, 4px gap) at 500px fits 3 cols')
  const virt = computeVirtualSlice({
    totalCount: 150,
    viewMode: 'grid',
    scrollTop: 3720,
    viewportHeight: 400,
    cols: 4,
    rowHeight: 108,
  })
  assert.equal(virt.virtualized, true)
  assert.equal(virt.totalRows, 38)
  assert.equal(virt.totalHeight, 38 * 108, 'virtual spacer totalHeight uses actual zoomed rowHeight (108px)')
  assert.equal(virt.endIndex, 150, 'scrolling to bottom reaches the very last file')
  const lastRowTop = scrollTopForIndex({
    index: 149,
    viewMode: 'grid',
    cols: 4,
    rowHeight: 108,
    scrollTop: 0,
    viewportHeight: 400,
  })
  assert.ok(lastRowTop > 3500, 'scrollTopForIndex uses actual zoomed rowHeight to reach bottom row')
  assert.ok(
    frameSrc.includes('gridTemplateColumns:') && frameSrc.includes('virtSlice.cols || gridCols'),
    'virtual grid layer locks CSS column count to virtSlice.cols',
  )

  // 3. AI panel long session: text-aware estimateRowHeight stabilizes thumb + zero jump-button flash while pinned
  assert.equal(estimateRowHeight({ kind: 'assistant' }), 120, 'empty assistant row keeps baseline 120px estimate')
  const longText = Array.from({ length: 45 }, (_, i) => 'Line ' + i + ' with detailed explanation text here.').join(
    '\n',
  )
  const estLong = estimateRowHeight({ kind: 'assistant', blocks: [{ type: 'text', text: longText }] })
  assert.ok(estLong > 600, 'long multi-line assistant reply estimates >600px on frame 1 so scrollbar does not shrink')

  let pinnedFlag = true
  const aiHooks = []
  let aiCursor = 0
  let layoutFns = []
  const aiReact = {
    useState(init) {
      const i = aiCursor++
      if (!(i in aiHooks)) aiHooks[i] = typeof init === 'function' ? init() : init
      return [aiHooks[i], (v) => (aiHooks[i] = typeof v === 'function' ? v(aiHooks[i]) : v)]
    },
    useRef(init) {
      const i = aiCursor++
      if (!(i in aiHooks)) aiHooks[i] = { current: init }
      return aiHooks[i]
    },
    useEffect() {},
    useLayoutEffect(fn) {
      layoutFns.push(fn)
    },
    useCallback(fn) {
      return fn
    },
    useMemo(fn) {
      return fn()
    },
  }
  const aiFlowNodes = new Map()
  const { AiUnitView } = createAiUnitView({
    h: fakeH,
    React: aiReact,
    rowsView: {
      ConversationRow: (p) => fakeH('div', null, p && p.row ? p.row.key : ''),
      TurnTailRow: () => null,
      ReasoningBlock: () => null,
      RunningTail: () => null,
      renderMarkdown: () => null,
      primitives: { renderIcon: () => 'v' },
    },
    flowNodes: aiFlowNodes,
    scrollMemory: new Map(),
    isFlowPinned: () => pinnedFlag,
    setFlowPinned: (_id, next) => (pinnedFlag = Boolean(next)),
    getDragSelection: () => [],
    setDropTarget: () => {},
    clearDropTarget: () => {},
    hideDropTip: () => {},
    references: { add: () => {} },
    focusWindowInput: () => {},
    setTip: () => {},
    baseName: () => 'Demo',
    loadEarlier: () => Promise.resolve(),
    forkAtMessage: () => Promise.resolve(),
    openInHost: () => {},
    stopWindow: () => {},
    scrollToEnd: () => {},
    withdrawQueued: () => Promise.resolve(),
    sendQueuedNow: () => Promise.resolve(),
    rpc: () => Promise.resolve({}),
    patchWindowAi: () => {},
  })
  const longRows = Array.from({ length: 40 }, (_, i) => ({
    kind: 'assistant',
    key: 'r-' + i,
    seq: i + 1,
    turn: i + 1,
    blocks: [{ type: 'text', text: longText }],
    time: (i + 1) * 1000,
  }))
  const domFlow = {
    scrollTop: 0,
    clientHeight: 360,
    scrollHeight: 4800,
    clientWidth: 360,
    __fmScrollBound: false,
    addEventListener() {},
    querySelectorAll: () => [],
  }
  const renderAi = () => {
    aiCursor = 0
    layoutFns = []
    const tree = AiUnitView({
      win: {
        id: 'w-long',
        path: 'D:\\Demo',
        ai: { sessionId: 's-long', busy: false, loading: false, conv: { sessionId: 's-long', rows: longRows } },
      },
      panelWidth: 360,
      order: 0,
    })
    const flowEl = walk(tree).find((n) => n.props && n.props.className === 'fm-ai-flow')
    if (flowEl && typeof flowEl.props.ref === 'function') flowEl.props.ref(domFlow)
    for (const fn of layoutFns) fn()
    return tree
  }
  let tree = renderAi()
  tree = renderAi()
  // Simulate async height growth while still pinned: jump button MUST NOT flash
  domFlow.scrollHeight = 7200
  tree = renderAi()
  assert.equal(domFlow.scrollTop, 7200, 'pinned flow tracks async scrollHeight growth synchronously')
  assert.ok(
    !walk(tree).some((n) => n.props && n.props.className === 'fm-ai-jump'),
    'jump-to-bottom button never flashes while pinned',
  )
  // Once user scrolls up (unpinned), jump button appears cleanly
  pinnedFlag = false
  domFlow.scrollTop = 2000
  tree = renderAi()
  tree = renderAi()
  assert.ok(
    walk(tree).some((n) => n.props && n.props.className === 'fm-ai-jump'),
    'jump-to-bottom button appears cleanly once user scrolls away from bottom',
  )
})

test('QA20: AI scrollbar defers until session layout stabilizes & @ mention Tab drills into subdirectories', async () => {
  // 1. AI panel scrollbar stays hidden during open settle window, resets on height growth, reveals once stable & on user wheel
  const { createAiUnitView } = await import('../src/ai/unit-view.js')
  const { AI_CSS } = await import('../src/ui/styles/ai.js')
  assert.ok(AI_CSS.includes('fm-vscroll-in'), 'AI_CSS includes smooth fade-in keyframe for deferred scrollbar reveal')

  const fakeH = (type, props, ...children) => ({ type, props: props || {}, children: children.flat(Infinity) })
  const walk = (node, out = []) => {
    if (!node || typeof node !== 'object') return out
    out.push(node)
    if (Array.isArray(node.children)) for (const c of node.children) walk(c, out)
    return out
  }
  const sameDeps = (a, b) =>
    Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))
  const hooks = []
  let cursor = 0
  let layoutFns = []
  let pendingEffects = []
  const reactStub = {
    useState(init) {
      const i = cursor++
      if (!(i in hooks)) hooks[i] = typeof init === 'function' ? init() : init
      return [
        hooks[i],
        (next) => {
          hooks[i] = typeof next === 'function' ? next(hooks[i]) : next
        },
      ]
    },
    useRef(init) {
      const i = cursor++
      if (!(i in hooks)) hooks[i] = { current: init }
      return hooks[i]
    },
    useEffect(fn, deps) {
      const i = cursor++
      const prev = hooks[i]
      if (!prev || !sameDeps(prev.deps, deps)) {
        pendingEffects.push({ index: i, fn, deps, prevCleanup: prev && prev.cleanup })
      }
    },
    useLayoutEffect(fn) {
      layoutFns.push(fn)
    },
    useCallback(fn) {
      return fn
    },
    useMemo(fn) {
      return fn()
    },
  }
  const listeners = new Map()
  const domFlow = {
    scrollTop: 0,
    clientHeight: 360,
    scrollHeight: 4800,
    clientWidth: 360,
    __fmScrollBound: false,
    addEventListener(type, fn) {
      const list = listeners.get(type) || []
      list.push(fn)
      listeners.set(type, list)
    },
    querySelectorAll: () => [],
  }
  let pinned = true
  const { AiUnitView } = createAiUnitView({
    h: fakeH,
    React: reactStub,
    rowsView: {
      ConversationRow: (p) => fakeH('div', null, p && p.row ? p.row.key : ''),
      TurnTailRow: () => null,
      ReasoningBlock: () => null,
      RunningTail: () => null,
      renderMarkdown: () => null,
      primitives: { renderIcon: () => 'v' },
    },
    flowNodes: new Map(),
    scrollMemory: new Map(),
    isFlowPinned: () => pinned,
    setFlowPinned: (_id, next) => (pinned = Boolean(next)),
    getDragSelection: () => [],
    setDropTarget: () => {},
    clearDropTarget: () => {},
    hideDropTip: () => {},
    references: { add: () => {} },
    focusWindowInput: () => {},
    setTip: () => {},
    baseName: () => 'Demo',
    loadEarlier: () => Promise.resolve(),
    forkAtMessage: () => Promise.resolve(),
    openInHost: () => {},
    stopWindow: () => {},
    scrollToEnd: () => {},
    withdrawQueued: () => Promise.resolve(),
    sendQueuedNow: () => Promise.resolve(),
    rpc: () => Promise.resolve({}),
    patchWindowAi: () => {},
  })
  const rows = Array.from({ length: 30 }, (_, i) => ({
    kind: 'assistant',
    key: 'r-' + i,
    seq: i + 1,
    turn: i + 1,
    blocks: [{ type: 'text', text: 'Paragraph '.repeat(24) }],
    time: (i + 1) * 1000,
  }))
  let currentSession = 's-a'
  const renderView = () => {
    cursor = 0
    layoutFns = []
    pendingEffects = []
    const tree = AiUnitView({
      win: {
        id: 'w-defer',
        path: 'D:\\Demo',
        ai: { sessionId: currentSession, busy: false, loading: false, conv: { sessionId: currentSession, rows } },
      },
      panelWidth: 360,
      order: 0,
    })
    const flowEl = walk(tree).find((n) => n.props && n.props.className === 'fm-ai-flow')
    if (flowEl && typeof flowEl.props.ref === 'function') flowEl.props.ref(domFlow)
    for (const fn of layoutFns) fn()
    for (const eff of pendingEffects) {
      if (typeof eff.prevCleanup === 'function') eff.prevCleanup()
      const cleanup = eff.fn()
      hooks[eff.index] = { deps: eff.deps, cleanup }
    }
    return tree
  }
  let tree = renderView()
  tree = renderView()
  assert.ok(
    !walk(tree).some((n) => n.props && n.props.className === 'fm-ai-vscroll'),
    'scrollbar stays hidden immediately after opening a long session',
  )
  // Layout grows mid-window (140ms < 280ms): timer resets and scrollbar remains hidden
  await new Promise((r) => setTimeout(r, 140))
  domFlow.scrollHeight = 7600
  tree = renderView()
  tree = renderView()
  assert.ok(
    !walk(tree).some((n) => n.props && n.props.className === 'fm-ai-vscroll'),
    'scrollbar remains hidden when scrollHeight changes before settle window completes',
  )
  // Wait for 280ms settle window after layout stops changing
  await new Promise((r) => setTimeout(r, 340))
  tree = renderView()
  assert.ok(
    walk(tree).some((n) => n.props && n.props.className === 'fm-ai-vscroll'),
    'scrollbar appears cleanly once session layout stabilizes',
  )
  const flowShellNode = walk(tree).find((n) => n.props && n.props.className === 'fm-ai-flow-shell')
  const flowNode = walk(tree).find((n) => n.props && n.props.className === 'fm-ai-flow')
  assert.ok(
    flowShellNode &&
      Array.isArray(flowShellNode.children) &&
      flowShellNode.children.some((c) => c && c.props && c.props.className === 'fm-ai-vscroll'),
    '.fm-ai-vscroll mounts directly under .fm-ai-flow-shell so sticky clipPath on .fm-ai-flow never clips it',
  )
  assert.ok(
    flowNode && !walk(flowNode).some((n) => n.props && n.props.className === 'fm-ai-vscroll'),
    '.fm-ai-vscroll is no longer nested inside .fm-ai-flow',
  )
  // Switching to another session hides scrollbar again immediately
  currentSession = 's-b'
  tree = renderView()
  tree = renderView()
  assert.ok(
    !walk(tree).some((n) => n.props && n.props.className === 'fm-ai-vscroll'),
    'switching sessions immediately hides scrollbar until new session settles',
  )
  // User wheel scroll reveals scrollbar immediately without waiting for the debounce timer
  for (const fn of listeners.get('wheel') || []) fn()
  tree = renderView()
  assert.ok(
    walk(tree).some((n) => n.props && n.props.className === 'fm-ai-vscroll'),
    'user wheel scroll immediately reveals scrollbar',
  )
  // Clean up any remaining effect timer
  for (const hSlot of hooks) {
    if (hSlot && typeof hSlot.cleanup === 'function') hSlot.cleanup()
  }

  // 2. Pure mention directory helpers
  const { splitMentionQuery, joinMentionDir, relativeMentionDir, insertMentionDir, sortMentionEntries } =
    await import('../src/ai/mentions.js')
  assert.deepEqual(splitMentionQuery('packages/dsh-pinocchio/src'), {
    dirSegments: ['packages', 'dsh-pinocchio'],
    dirPrefix: 'packages/dsh-pinocchio/',
    leafQuery: 'src',
    hasTrailingSep: false,
  })
  assert.equal(joinMentionDir('D:\\workspace', ['packages', 'dsh-pinocchio']), 'D:\\workspace\\packages\\dsh-pinocchio')
  assert.equal(joinMentionDir('D:\\workspace', ['..', 'escape']), '')
  assert.equal(relativeMentionDir('D:\\workspace', 'D:\\workspace\\packages\\dsh-pinocchio'), 'packages/dsh-pinocchio')
  assert.deepEqual(insertMentionDir('check @pa', { start: 6, end: 9 }, 'packages'), {
    text: 'check @packages/',
    caret: 16,
    query: 'packages/',
  })
  assert.deepEqual(
    sortMentionEntries([
      { name: 'README.md', path: 'D:\\w\\README.md', dir: false },
      { name: '.git', path: 'D:\\w\\.git', dir: true },
      { name: 'src', path: 'D:\\w\\src', dir: true },
    ]).map((e) => e.name),
    ['src', 'README.md', '.git'],
  )

  // 3. Composer Tab directory drill-in (multi-level, spaces, empty dir, Enter accept, 7-key mentions shape)
  const { createComposer } = await import('../src/ai/composer.js')
  const fsTree = {
    'd:\\work\\packages': [
      { name: 'dsh-pinocchio', path: 'D:\\work\\packages\\dsh-pinocchio', dir: true },
      { name: 'index.md', path: 'D:\\work\\packages\\index.md', dir: false },
    ],
    'd:\\work\\packages\\dsh-pinocchio': [
      { name: 'app.js', path: 'D:\\work\\packages\\dsh-pinocchio\\app.js', dir: false },
    ],
    'd:\\work\\my docs': [{ name: 'notes.md', path: 'D:\\work\\My Docs\\notes.md', dir: false }],
    'd:\\work\\emptydir': [],
  }
  let resolvePkgList = null
  const rpcCalls = []
  const win = {
    id: 'w1',
    path: 'D:\\work',
    input: '',
    entries: [
      { name: 'packages', path: 'D:\\work\\packages', dir: true },
      { name: 'My Docs', path: 'D:\\work\\My Docs', dir: true },
      { name: 'emptyDir', path: 'D:\\work\\emptyDir', dir: true },
      { name: 'README.md', path: 'D:\\work\\README.md', dir: false },
    ],
    ai: { sessionId: 's1', mentions: null },
  }
  const composer = createComposer({
    getState: () => ({ windows: [win] }),
    rpc: (method, params) => {
      rpcCalls.push({ method, params })
      if (method === 'list') {
        const key = String((params && params.path) || '').toLowerCase()
        if (key === 'd:\\work\\packages' && !resolvePkgList) {
          return new Promise((resolve) => {
            resolvePkgList = () => resolve({ entries: fsTree[key] || [] })
          })
        }
        return Promise.resolve({ entries: fsTree[key] || [] })
      }
      return Promise.resolve({})
    },
    windowById: (id) => (id === 'w1' ? win : null),
    patchWindow: (_id, patch) => Object.assign(win, patch),
    patchWindowAi: (_id, patch) => Object.assign(win.ai, patch),
    entriesFor: () => win.entries,
  })
  // Open root menu
  composer.setWindowInput('w1', '@', 1)
  assert.equal(rpcCalls.length, 0, 'opening bare @ triggers zero RPCs')
  // Tab on `packages` drills in and shows loading state until list RPC resolves
  const drillRes = composer.mentionKeyDown('w1', 'Tab')
  assert.equal(drillRes.handled, true)
  assert.equal(drillRes.action, 'drill')
  assert.equal(win.input, '@packages/')
  assert.equal(drillRes.caret, 10)
  assert.deepEqual(
    Object.keys(win.ai.mentions).sort(),
    ['dismissed', 'end', 'index', 'open', 'path', 'query', 'start'],
    'drilling preserves strict 7-key win.ai.mentions shape',
  )
  const loadingView = composer.mentionView('w1')
  assert.ok(
    loadingView && loadingView.loading === true && loadingView.dirLabel === 'packages/',
    'menu stays open while loading subdir',
  )
  resolvePkgList()
  await new Promise((r) => setTimeout(r, 0))
  const pkgView = composer.mentionView('w1')
  assert.ok(pkgView && !pkgView.loading, 'subdir view resolves after list RPC')
  assert.deepEqual(
    pkgView.items.map((it) => it.name),
    ['dsh-pinocchio', 'index.md'],
    'drilled directory lists subfolders before files',
  )
  // Second Tab drills deeper into `dsh-pinocchio`
  const drillRes2 = composer.mentionKeyDown('w1', 'Tab')
  assert.equal(drillRes2.action, 'drill')
  assert.equal(win.input, '@packages/dsh-pinocchio/')
  await new Promise((r) => setTimeout(r, 0))
  const deepView = composer.mentionView('w1')
  assert.deepEqual(
    deepView.items.map((it) => it.name),
    ['app.js'],
  )
  // Tab on file `app.js` inserts @"..."
  const acceptFile = composer.mentionKeyDown('w1', 'Tab')
  assert.equal(acceptFile.action, 'accept')
  assert.equal(win.input, '@"D:\\work\\packages\\dsh-pinocchio\\app.js" ')

  // Enter on folder `packages` still inserts @"D:\work\packages" directly
  composer.setWindowInput('w1', '@', 1)
  const enterFolder = composer.mentionKeyDown('w1', 'Enter')
  assert.equal(enterFolder.action, 'accept')
  assert.equal(win.input, '@"D:\\work\\packages" ')

  // Folder with spaces (`My Docs`) drills cleanly and supports Backspace step-up
  composer.setWindowInput('w1', '@My', 3)
  const spaceDrill = composer.mentionKeyDown('w1', 'Tab')
  assert.equal(spaceDrill.action, 'drill')
  assert.equal(win.input, '@')
  await new Promise((r) => setTimeout(r, 0))
  const spaceView = composer.mentionView('w1')
  assert.equal(spaceView.dirLabel, 'My Docs/')
  assert.deepEqual(
    spaceView.items.map((it) => it.name),
    ['notes.md'],
  )
  const backUp = composer.mentionKeyDown('w1', 'Backspace')
  assert.equal(backUp.action, 'drill-up')
  const backRoot = composer.mentionView('w1')
  assert.equal(backRoot.dirLabel, '')

  // Empty folder stays open with emptyDir flag
  composer.setWindowInput('w1', '@empty', 6)
  composer.mentionKeyDown('w1', 'Tab')
  await new Promise((r) => setTimeout(r, 0))
  const emptyView = composer.mentionView('w1')
  assert.ok(
    emptyView && emptyView.emptyDir === true && emptyView.items.length === 0,
    'empty subdir stays open with emptyDir status',
  )

  // Frame & supervisor chat wire chevron drill-in affordance
  const frameSrc =
    fs.readFileSync(new URL('../src/windows/frame.js', import.meta.url), 'utf8') +
    '\n' +
    fs.readFileSync(new URL('../src/ai/composer-bar.js', import.meta.url), 'utf8')
  const supChatSrc = fs.readFileSync(new URL('../src/supervisor/workspace-supervisor-chat.js', import.meta.url), 'utf8')
  assert.ok(
    frameSrc.includes('mentionDrill') && frameSrc.includes('fm-mention-drill'),
    'frame wires mentionDrill and chevron button',
  )
  assert.ok(
    supChatSrc.includes('drillMentionItem') && supChatSrc.includes('fm-mention-drill'),
    'supervisor chat wires drillMentionItem and chevron button',
  )
})

test('toaster-popover-close-stability: SyncLane preemption never unmounts/remounts closing popovers and AllCardsDrawer escapes rail containing block', async () => {
  const { usePresence, usePresenceQueue } = await import('../src/ui/presence.js')
  const { createToasterRail } = await import('../src/toaster/rail.js')
  const { createDesktop } = await import('../src/desktop/desktop.js')
  const { FILES_FINDER_CSS } = await import('../src/ui/styles/files.js')

  const prevWin = globalThis.window
  const prevDoc = globalThis.document
  const prevSetTimeout = globalThis.setTimeout
  const prevClearTimeout = globalThis.clearTimeout

  // Helper: React 18 lane-accurate hook harness where setState called inside useEffect
  // queues on DefaultLane (NOT applied until flushDefaultLane()), while intervening
  // SyncLane renders (e.g. store.patch via useSyncExternalStore) execute immediately.
  function makeLaneHarness({ withLayoutEffect = false } = {}) {
    const states = []
    const pendingDefaultUpdates = []
    const refs = []
    let layoutEffects = []
    let passiveEffects = []
    const prevDepsBySlot = new Map()
    const cleanupsBySlot = new Map()
    let sIdx = 0
    let rIdx = 0
    let eIdx = 0
    let layoutEffectCount = 0
    let passiveEffectCount = 0
    let inEffect = false

    const applyUpdate = (idx, next) => {
      states[idx] = typeof next === 'function' ? next(states[idx]) : next
    }

    const hookReact = {
      Fragment: 'Fragment',
      useState: (init) => {
        const idx = sIdx++
        if (!(idx in states)) states[idx] = typeof init === 'function' ? init() : init
        return [
          states[idx],
          (next) => {
            if (inEffect === 'passive') {
              pendingDefaultUpdates.push(() => applyUpdate(idx, next))
            } else {
              applyUpdate(idx, next)
            }
          },
        ]
      },
      useRef: (init) => {
        const idx = rIdx++
        if (!(idx in refs)) refs[idx] = { current: init }
        return refs[idx]
      },
      useEffect: (fn, deps) => {
        const slot = 'p:' + eIdx++
        passiveEffects.push({ slot, fn, deps })
      },
    }
    if (withLayoutEffect) {
      hookReact.useLayoutEffect = (fn, deps) => {
        const slot = 'l:' + eIdx++
        layoutEffects.push({ slot, fn, deps })
      }
    }

    function depsChanged(prev, next) {
      if (!Array.isArray(next)) return true
      if (!Array.isArray(prev) || prev.length !== next.length) return true
      for (let i = 0; i < next.length; i++) {
        if (!Object.is(prev[i], next[i])) return true
      }
      return false
    }

    function runEffectList(list, phase) {
      for (const eff of list) {
        if (!depsChanged(prevDepsBySlot.get(eff.slot), eff.deps)) continue
        const prevCleanup = cleanupsBySlot.get(eff.slot)
        if (typeof prevCleanup === 'function') prevCleanup()
        prevDepsBySlot.set(eff.slot, Array.isArray(eff.deps) ? eff.deps.slice() : null)
        inEffect = phase
        try {
          if (phase === 'layout') layoutEffectCount += 1
          else passiveEffectCount += 1
          const cleanup = eff.fn()
          cleanupsBySlot.set(eff.slot, typeof cleanup === 'function' ? cleanup : null)
        } finally {
          inEffect = false
        }
      }
    }

    function render(fn) {
      sIdx = 0
      rIdx = 0
      eIdx = 0
      layoutEffects = []
      passiveEffects = []
      const out = fn(hookReact)
      runEffectList(layoutEffects, 'layout')
      runEffectList(passiveEffects, 'passive')
      return out
    }

    function flushDefaultLane() {
      const batch = pendingDefaultUpdates.splice(0, pendingDefaultUpdates.length)
      for (const apply of batch) apply()
    }

    return {
      render,
      flushDefaultLane,
      getLayoutEffectCount: () => layoutEffectCount,
      getPassiveEffectCount: () => passiveEffectCount,
      pendingCount: () => pendingDefaultUpdates.length,
    }
  }

  try {
    globalThis.window = { matchMedia: () => ({ matches: false }), innerWidth: 1280, innerHeight: 720 }
    const scheduled = []
    let nextTid = 1
    globalThis.setTimeout = (fn, ms) => {
      const id = nextTid++
      scheduled.push({ id, fn, ms, cleared: false })
      return id
    }
    globalThis.clearTimeout = (id) => {
      const hit = scheduled.find((t) => t.id === id)
      if (hit) hit.cleared = true
    }

    // 1. usePresenceQueue under SyncLane preemption (passive fallback path)
    const pqHarness = makeLaneHarness({ withLayoutEffect: false })
    const q1 = pqHarness.render((R) => usePresenceQueue(R, 'toaster-A|w1|right', { id: 'A' }, 145))
    assert.equal(q1.length, 1)
    assert.equal(q1[0].closing, false)
    const keyA = q1[0].instanceKey

    // Close popover (SyncLane): effect queues DefaultLane setExiting([keyA])
    const q2 = pqHarness.render((R) => usePresenceQueue(R, '', null, 145))
    assert.equal(q2.length, 1)
    assert.equal(q2[0].instanceKey, keyA)
    assert.equal(q2[0].closing, true)
    assert.equal(scheduled.length, 1, 'exit timer scheduled once on close')

    // Intervening SyncLane store render BEFORE DefaultLane commits (e.g. click/hover/bringToFront)
    const q3 = pqHarness.render((R) => usePresenceQueue(R, '', null, 145))
    assert.equal(
      q3.length,
      1,
      'SyncLane render before DefaultLane setExiting commits MUST NOT drop closing popover to [] (prevents unmount-remount jump/flicker)',
    )
    assert.equal(q3[0].instanceKey, keyA, 'closing popover preserves exact instanceKey across SyncLane preemption')
    assert.equal(q3[0].closing, true)
    assert.equal(scheduled.length, 1, 'intervening SyncLane render does not schedule duplicate exit timers')

    // Flush DefaultLane and render again: still exact same closing instanceKey
    pqHarness.flushDefaultLane()
    const q4 = pqHarness.render((R) => usePresenceQueue(R, '', null, 145))
    assert.equal(q4.length, 1)
    assert.equal(q4[0].instanceKey, keyA)
    assert.equal(q4[0].closing, true)

    // Fire exit timer: unmounts cleanly
    scheduled[0].fn()
    pqHarness.flushDefaultLane()
    const q5 = pqHarness.render((R) => usePresenceQueue(R, '', null, 145))
    assert.equal(q5.length, 0, 'closing popover unmounts cleanly after exit duration')

    // Rapid close + reopen before DefaultLane commits keeps old closing while mounting fresh open instance
    scheduled.length = 0
    const qOpen = pqHarness.render((R) => usePresenceQueue(R, 'toaster-A|w1|right', { id: 'A-open' }, 145))
    const keyAOpen = qOpen[0].instanceKey
    pqHarness.render((R) => usePresenceQueue(R, '', null, 145))
    const qReopen = pqHarness.render((R) => usePresenceQueue(R, 'toaster-A|w1|right', { id: 'A-reopen' }, 145))
    assert.equal(
      qReopen.length,
      2,
      'reopen during preempted close keeps old instance closing while new instance blooms',
    )
    assert.equal(qReopen[0].instanceKey, keyAOpen)
    assert.equal(qReopen[0].closing, true)
    assert.equal(qReopen[1].closing, false)
    assert.notEqual(qReopen[1].instanceKey, keyAOpen)

    // Real React 18 path: usePresenceQueue uses useLayoutEffect so exit promotion commits synchronously before paint
    const pqLayoutHarness = makeLaneHarness({ withLayoutEffect: true })
    pqLayoutHarness.render((R) => usePresenceQueue(R, 'toaster-B|w1|right', { id: 'B' }, 145))
    pqLayoutHarness.render((R) => usePresenceQueue(R, '', null, 145))
    assert.ok(
      pqLayoutHarness.getLayoutEffectCount() >= 2,
      'usePresenceQueue promotes exits in useLayoutEffect when available (synchronous before paint)',
    )

    // 2. usePresence under SyncLane preemption (covers AllCardsDrawer, ToasterOverflowPop, ContextMenu, etc.)
    scheduled.length = 0
    const presHarness = makeLaneHarness({ withLayoutEffect: false })
    const p1 = presHarness.render((R) => usePresence(R, true, 135, { id: 'drawer' }))
    assert.equal(p1.mounted, true)
    assert.equal(p1.closing, false)

    const p2 = presHarness.render((R) => usePresence(R, false, 135, null))
    assert.equal(p2.mounted, true)
    assert.equal(p2.closing, true)

    // Intervening SyncLane render BEFORE DefaultLane setExiting(true) commits
    const p3 = presHarness.render((R) => usePresence(R, false, 135, null))
    assert.equal(
      p3.mounted,
      true,
      'usePresence MUST stay mounted across intervening SyncLane render before DefaultLane setExiting commits',
    )
    assert.equal(p3.closing, true)

    presHarness.flushDefaultLane()
    const p4 = presHarness.render((R) => usePresence(R, false, 135, null))
    assert.equal(p4.mounted, true)
    assert.equal(p4.closing, true)

    scheduled[0].fn()
    presHarness.flushDefaultLane()
    const p5 = presHarness.render((R) => usePresence(R, false, 135, null))
    assert.equal(p5.mounted, false, 'usePresence unmounts cleanly after timer completes')
    assert.equal(p5.closing, false)

    // Rapid reopen before DefaultLane setExiting(true) commits cancels stale exit state
    scheduled.length = 0
    presHarness.render((R) => usePresence(R, true, 135, { id: 'd2' }))
    presHarness.render((R) => usePresence(R, false, 135, null))
    const pReopen = presHarness.render((R) => usePresence(R, true, 135, { id: 'd2' }))
    assert.equal(pReopen.mounted, true)
    assert.equal(pReopen.closing, false)
    presHarness.flushDefaultLane()
    const pAfterFlush = presHarness.render((R) => usePresence(R, true, 135, { id: 'd2' }))
    assert.equal(pAfterFlush.mounted, true)
    assert.equal(pAfterFlush.closing, false)

    const presLayoutHarness = makeLaneHarness({ withLayoutEffect: true })
    presLayoutHarness.render((R) => usePresence(R, true, 135))
    presLayoutHarness.render((R) => usePresence(R, false, 135))
    assert.ok(
      presLayoutHarness.getLayoutEffectCount() >= 2,
      'usePresence promotes exits in useLayoutEffect when available',
    )

    // 3. AllCardsDrawer mounts outside .fm-toaster-rail containing block (overlay, docked browser, and portal)
    function buildRailWithAllCardsOpen({ createPortal = null } = {}) {
      let slot = 0
      const fakeR = {
        Fragment: 'Fragment',
        useState: (init) => {
          const idx = slot++
          if (idx === 6) return [true, () => {}] // slot 6 = allCardsOpen
          return [typeof init === 'function' ? init() : init, () => {}]
        },
        useRef: (init) => ({ current: init }),
        useEffect: () => {},
        useLayoutEffect: () => {},
      }
      return createToasterRail({
        h: fakeH,
        React: fakeR,
        createPortal,
        getState: () => ({
          toaster: {
            enabled: true,
            toasters: [{ id: 't1', name: 'TestToaster', railPinned: true, enabled: true }],
            placements: { railPrefs: { collapsed: false, side: 'right', columns: 1 } },
            activeSummary: { byToaster: {} },
            dock: { items: [] },
          },
          workspaces: [{ path: 'D:\\Proj', name: 'Proj' }],
        }),
        toasterClient: {
          resolveWorkspaceKey: () => 'd:/proj',
          resolveDockKey: () => 'd:/proj',
          updatePlacement: () => {},
          handleOutputs: () => {},
          openPopover: () => {},
        },
        drag: { isEmpty: () => true, isToasterDragging: () => false },
        t: (k) => k,
      })
    }

    // 3a. Narrow overlay mode: AllCardsDrawer is sibling inside .fm-toaster-overlay-host, NOT inside .fm-toaster-rail.is-overlay
    const overlayTree = buildRailWithAllCardsOpen().ToasterRail({
      win: { id: 'w1', path: 'D:\\Proj' },
      narrowOverlay: true,
    })
    assert.equal(overlayTree.props.className, 'fm-toaster-overlay-host')
    const overlayRailNode = walkNodes(overlayTree).find((n) =>
      String((n.props && n.props.className) || '').includes('fm-toaster-rail'),
    )
    assert.ok(overlayRailNode, 'overlay host contains .fm-toaster-rail')
    assert.equal(
      walkNodes(overlayRailNode).filter((n) => n.props && n.props['data-fm-toaster-all-drawer'] === '1').length,
      0,
      'AllCardsDrawer MUST NOT be nested inside .fm-toaster-rail.is-overlay (backdrop-filter/overflow containing block shifts and clips fixed drawer)',
    )
    assert.equal(
      walkNodes(overlayTree).filter((n) => n.props && n.props['data-fm-toaster-all-drawer'] === '1').length,
      1,
      'AllCardsDrawer still renders as sibling inside .fm-toaster-overlay-host',
    )
    assert.ok(
      FILES_FINDER_CSS.includes(
        '.fm-toaster-overlay-host>.fm-toaster-all-drawer:not(.is-closing){pointer-events:auto}',
      ),
      'FILES_FINDER_CSS re-enables pointer-events for open overlay sibling drawer while keeping .is-closing non-interactive',
    )

    // 3b. Docked browser mode (window defined): AllCardsDrawer is sibling outside .fm-toaster-rail (safe when rail animates transform)
    const dockedBrowserTree = buildRailWithAllCardsOpen().ToasterRail({
      win: { id: 'w1', path: 'D:\\Proj' },
      narrowOverlay: false,
    })
    const dockedRailNode = walkNodes(dockedBrowserTree).find((n) =>
      String((n.props && n.props.className) || '').includes('fm-toaster-rail'),
    )
    assert.ok(dockedRailNode, 'docked browser rail renders .fm-toaster-rail')
    assert.equal(
      walkNodes(dockedRailNode).filter((n) => n.props && n.props['data-fm-toaster-all-drawer'] === '1').length,
      0,
      'in browser mode, AllCardsDrawer mounts outside .fm-toaster-rail so rail transform animations cannot shift it',
    )
    assert.equal(
      walkNodes(dockedBrowserTree).filter((n) => n.props && n.props['data-fm-toaster-all-drawer'] === '1').length,
      1,
      'AllCardsDrawer renders as Fragment sibling alongside .fm-toaster-rail',
    )

    // 3c. Portal path: when createPortal & .fm-root exist, AllCardsDrawer portals directly into .fm-root
    const fakeFmRoot = { tagName: 'DIV', className: 'fm-root' }
    globalThis.document = { querySelector: (sel) => (sel === '.fm-root' ? fakeFmRoot : null) }
    const portalCalls = []
    const portalTree = buildRailWithAllCardsOpen({
      createPortal: (node, container) => {
        portalCalls.push({ node, container })
        return { type: 'Portal', props: { container }, children: [node] }
      },
    }).ToasterRail({ win: { id: 'w1', path: 'D:\\Proj' }, narrowOverlay: false })
    assert.ok(
      portalCalls.some(
        (call) =>
          call.container === fakeFmRoot &&
          call.node &&
          call.node.props &&
          call.node.props['data-fm-toaster-all-drawer'] === '1',
      ),
      'AllCardsDrawer portals into .fm-root when createPortal is available',
    )
    assert.equal(
      walkNodes(portalTree).filter((n) => n.props && n.props['data-fm-toaster-all-drawer'] === '1').length,
      1,
    )

    // 4. Desktop .fm-root onClick does not fire redundant SyncLane patch({ menu: null }) when menu & controlCenterOpen are already closed
    globalThis.document = prevDoc
    const patches = []
    let mockSnap = {
      active: true,
      info: { desktop: 'D:\\Desktop', drives: [] },
      windows: [],
      desktop: { path: 'D:\\Desktop', entries: [] },
      workspaces: [],
      menu: null,
      controlCenterOpen: false,
      wmTheme: 'solid',
      effectiveAppearance: 'dark',
    }
    const desktopMod = createDesktop({
      h: fakeH,
      React: {
        useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
        useRef: (init) => ({ current: init }),
        useEffect: () => {},
        useLayoutEffect: () => {},
        useMemo: (fn) => fn(),
        useCallback: (fn) => fn,
      },
      useStore: () => mockSnap,
      patch: (next) => patches.push(next),
      drag: { isEmpty: () => true, isToasterDragging: () => false },
      windowFrame: { WindowFrame: () => null },
      workspacePanel: { WorkspacePanel: () => null },
      uiDialogs: { ContextMenu: () => null, DialogHost: () => null },
      entryItem: { EntryItem: () => null },
      textCommands: { textFieldOf: () => null },
      menus: { blankMenuItems: () => [] },
      icons: {},
      t: (k) => k,
      SHARED_CSS: '',
      DESKTOP_CSS: '',
      TOAST_CSS: '',
      DROP_CSS: '',
    })
    const idleRoot = desktopMod.Desktop({})
    idleRoot.props.onClick()
    assert.equal(patches.length, 0, '.fm-root onClick skips redundant patch when menu and controlCenterOpen are closed')

    mockSnap = Object.assign({}, mockSnap, { menu: { x: 10, y: 10, items: [] } })
    const openMenuRoot = desktopMod.Desktop({})
    openMenuRoot.props.onClick()
    assert.deepEqual(patches, [{ menu: null }], '.fm-root onClick still closes open context menu')
  } finally {
    globalThis.window = prevWin
    globalThis.document = prevDoc
    globalThis.setTimeout = prevSetTimeout
    globalThis.clearTimeout = prevClearTimeout
  }
})

let passed = 0
let failed = 0
for (const { name, fn } of tests) {
  try {
    await fn()
    passed += 1
  } catch (error) {
    failed += 1
    console.error('  FAIL ' + name + ': ' + (error && error.stack ? error.stack : String(error)))
  }
}

if (failed > 0) {
  console.error(`macos-p2a-desktop-shell unit: ${failed} failed, ${passed} passed`)
  process.exit(1)
}
console.log(`macos-p2a-desktop-shell unit: ${passed} checks passed`)
