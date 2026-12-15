// Test entry point. Groups keep the default feedback loop short while the
// full matrix stays available for merge/release checks.
//
//   node test/run.mjs fast      default `npm test`
//   node test/run.mjs ai        AI panel suites
//   node test/run.mjs legacy    file/Markdown/window suites
//   node test/run.mjs integration  disk-tier cache suites (no browser)
//   node test/run.mjs full      every suite
//
// Each case is a separate Node process, matching the existing smoke harnesses.
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { exit } from 'node:process'

const cwd = process.cwd()

const CHECKS = [
  'scripts/check-imports.mjs',
  'scripts/check-module-state.mjs',
  // Boot-time manifests must stay BOM-free: the Host JSON.parses them as-is.
  'scripts/check-manifests.mjs',
  // Every dispatch case must be registered in lib/action-catalog.js.
  'scripts/check-action-catalog.mjs',
]

const LEGACY = [
  'test/core.smoke.mjs',
  // Direct module tests for the Client foundation (core/*, store, navigation
  // and window geometry); these are the primary defense, smoke stays as the
  // integration seam around lib/core.
  'test/core-modules.unit.mjs',
  'test/http-routes.smoke.mjs',
  'test/dsh-0.3.0-compat.unit.mjs',
  'test/bundle-route.unit.mjs',
  'test/chunk-loader.unit.mjs',
  'test/pinocchio-identity.unit.mjs',
  'test/release-identity.unit.mjs',
  'test/trash.smoke.mjs',
  'test/conversation.smoke.mjs',
  // Direct module test for the extracted reducer; conversation.smoke reads the
  // built client bundle, so this one fails fast when the source itself drifts.
  'test/conversation.unit.smoke.mjs',
  'test/markdown.smoke.mjs',
  'test/markdown-provider.smoke.mjs',
  'test/markdown-render.smoke.mjs',
  'test/virtual-code-wrap.unit.mjs',
  'test/nav.smoke.mjs',
  'test/geometry.smoke.mjs',
  // Shared panel DOM arithmetic used by both the splitter and window resize.
  'test/panel-dom.smoke.mjs',
  'test/file-list.smoke.mjs',
  // Phase 0 contract for the window/panel/session-unit refactor: reference
  // helpers plus a snapshot captured from the live GUI. Pure Node, no browser.
  'test/panel-state.contract.smoke.mjs',
  // Phase 1 canonical state: workspace registry, window.panels units, width
  // shares, workspace active session, legacy migration/projection rules.
  'test/panel-state.unit.smoke.mjs',
  'test/preview.smoke.mjs',
  'test/cache-prune.smoke.mjs',
  'test/settings.smoke.mjs',
  // M9.1 workspace-manager boundary: pure column-width maths, localStorage
  // fallback, frozen child-slot props and the read-only workspace projection.
  'test/workspace-manager-widths.smoke.mjs',
  'test/workspace-manager-state.smoke.mjs',
  'test/workspace-manager-shell.smoke.mjs',
  'test/workspace-modules.unit.mjs',
  // M9.1/M9.2 view switch: desktop/window snapshot key, whitelist (no
  // panelState/entries/preview) and cached restore, plus the 50px folder glyph
  // and conditional delete-workspace menu in workspace-folders.
  'test/desktop-cache.smoke.mjs',
  'test/workspace-folders.smoke.mjs',
  // M9.3 backend metrics: pure aggregation/archive/completed-only rules, the
  // bounded recursive file index/provider, and the Host metrics service with
  // fixture projections/events/state.
  'test/workspace-metrics.smoke.mjs',
  'test/workspace-file-index.smoke.mjs',
  'test/workspace-metrics-service.smoke.mjs',
  // M9.3 lazy per-workspace session statistics + completed opening text.
  'test/workspace-sessions.smoke.mjs',
  // M9.3 supervisor UI: formatting (null => —), sort/filter/selection/marquee,
  // drag payload, batch metrics source + live line channel, Grid/List/Card.
  'test/workspace-supervisor.smoke.mjs',
  // Shared Host/client live-frame classification (snapshot/event/stream).
  'test/live-frame.smoke.mjs',
  // M9.3 card answer cell through the shared Markdown/highlight port:
  // wrapper contract, real provider pipeline, streaming fence repair, and the
  // unchanged plain-text DOM for no-provider/empty/process rows.
  'test/card-markdown.smoke.mjs',
  // M9.3-sum card AI summary: backend queue/cache/model/redaction + client UI.
  'test/card-summary.unit.mjs',
  // M9.4 workspace preview: nested subagents, 7-state vertical capsule LEDs,
  // 32 recent files grid/list, per-session summary, live stream priority scheduler.
  'test/workspace-preview.unit.mjs',
  // M9.5-S1 AI supervisor panel: 3-turn parent briefing, 20-event subagent progress,
  // cache/briefing persistence, 20s cooldown, and global pending inbox.
  'test/supervisor-stage1.unit.mjs',
  // M9.5-S2 AI supervisor Chat mode, reference chips, immutable logs, layered
  // long-term memory, stale archive, previewed file organize, and rollback withdraw.
  'test/supervisor-stage2.unit.mjs',
  // Balance widget: accounting, peak/valley, dual-route fetch, migration, UI & toggle.
  'test/balance.unit.mjs',
  // M9.7 Toaster & File Dock: component gate, hidden cwd, Flash auto-resolve,
  // 5-concurrency, dual-channel outputs, merged mode, dedup, DAG validation & Dock UI.
  'test/toaster.unit.mjs',
  // M9.7-S2 & Template/Instance model: copy-on-deploy isolation, folder watchers,
  // 5-hop circuit breaker, event triggers, notification stream, topbar capsules & badges.
  'test/toaster-s2.unit.mjs',
  // Toaster v4 redesign: unified outputDir, v3->v4 migration, LED/topbar models, live-stream & wheel.
  'test/toaster-v4.unit.mjs',
  // Toaster v5 Apple redesign: Scheme 3 narrow icon dock, linear SVG registry, traffic lights & 4-state materials.
  'test/toaster-v5-apple.unit.mjs',
  // M9.8 Prism: optional component gate, WASM SQLite dual-store, path relocation & corrupt rebuild.
  'test/prism-store.unit.mjs',
  'test/prism-scanner-guard.unit.mjs',
  'test/prism-gazette-guard.unit.mjs',
  'test/prism-gazette-service.unit.mjs',
  'test/prism-service.unit.mjs',
  'test/prism-ui.unit.mjs',
  'test/prism-gazette-ui.unit.mjs',
  // Shared Session Transfer (Move / Copy / Promote), recursive subagent migration,
  // cancellation + rollback, Session Recycle Bin, fast-path & `.fm-file-ops` UI.
  'test/session-transfer.unit.mjs',
  // Scheme A workspace relocation on folder move/rename (active+archived sessions, busy guard, rollback).
  'test/workspace-relocate.unit.mjs',
  // Unified context menu registry, precedence, trash toolbar/menu & properties dialogs.
  'test/context-menu.unit.mjs',
  // Pinned session sorting/pushpin UI, immediate silent refresh & shared FLIP motion.
  'test/pin-refresh-flip.unit.mjs',
  // Raw-FS ASAR bypass, cancellable rollback file-ops & Workspace Manager 3-view FLIP.
  'test/file-ops-and-wm-flip.unit.mjs',
  // Desktop polish: single-click drives, anti-copy chrome, draggable/dockable workspace dock,
  // status bar removal, readable Ctrl+C copy, root Up disable & wallpaper panel/store.
  'test/desktop-polish.unit.mjs',
  'test/preview-locate-and-desktop-layout.unit.mjs',
  // Per-window session highlighting, parallel per-session sending, same-session sync & dropups.
  'test/concurrent-session-tabs.unit.mjs',
  // Window focus CSS z-index stacking (no scroll reset) & per-window independent file selection.
  'test/window-focus-and-selection.unit.mjs',
  // Unified notification center, live progress stack, zero-duplicate settlement & macOS drawer.
  'test/notification-center.unit.mjs',
  // Notification Center v2: SQLite store, structured AI reply summary, balance & toaster popups.
  'test/notification-v2.unit.mjs',
  // The structural guards are themselves executable behavior; this fixture
  // test keeps re-export edges and stale allowlist entries honest.
  'test/architecture-guards.smoke.mjs',
  // Host action metadata: catalog uniqueness, summary redaction and mutation
  // classification. The matching static check lives in CHECKS.
  'test/action-catalog.smoke.mjs',
  // Diagnostics/memory-probe removal & bounded cache invariants.
  'test/bounded-caches.unit.mjs',
  // Steady-state polling, shared Host session list & visibility gating.
  'test/steady-state.unit.mjs',
  // Immediate in-plugin Toaster drop/copy/move enqueue + fs.watch dedupe.
  'test/toaster-active-drop.unit.mjs',
  // macOS comparison P0 fixes: multi-select click collapse, drag clipboard isolation,
  // file drag-to-trash, 8-way window grips, Esc/Ctrl+W, natural sort, cut opacity, copy path & ellipsis.
  'test/macos-p0-fixes.unit.mjs',
  // macOS comparison P1 features: host dir summary/watch, keyboard nav/search/breadcrumbs/virtualizer,
  // compact 64x76 macOS grid, frosted pill, 1px glass splitter, glass menu & silent Space preview.
  'test/macos-p1-features.unit.mjs',
  // macOS P1 post-review polish: sidebar SVG icons, collapse + star favorites, chrome context menus,
  // back/forward history dropdown, desktop focus bubbling & breadcrumb selection count migration.
  'test/macos-p1-polish.unit.mjs',
  // macOS P2-A desktop shell & window management: appearance/cache, split lazy CSS chunks,
  // monochrome SVG icons, tiling/squeeze, minimize/persistence, slim topbar/control center & stacks.
  'test/macos-p2a-desktop-shell.unit.mjs',
  // macOS P2-B Finder Pro: internal file tabs (bidirectional merge/tear-off), Miller Column View,
  // List Tree inline disclosure, breadcrumb compression + status meta, Grid Zoom, ZIP compress/extract,
  // Batch Rename, Properties Pro, OS external drop/upload & corner-shape: round !important fix.
  'test/macos-p2b-finder-pro.unit.mjs',
  // Mainline B1 Upstream Evidence Board: pluggable component gate, WASM SQLite store, isolated
  // diagnostics + resetAll, read-only Agent engine + SpecGuard, hidden-session & patrol invariants,
  // pure selection capture / DAG layout / RPC bridge, and dual-view float / diag UI.
  'test/upstream-store-diag.unit.mjs',
  'test/upstream-service.unit.mjs',
  'test/upstream-host-wiring.unit.mjs',
  'test/upstream-client-pure.unit.mjs',
  'test/upstream-ui.unit.mjs',
  // Phase 1 macOS Light Mode appearance overhaul regression & contract checks.
  'test/light-mode-phase1.unit.mjs',
  // Phase 2 macOS Light Glass menus, 6 curated wallpapers, unified controls & HIG dialogs.
  'test/macos-phase2-controls.unit.mjs',
  // Phase 3 macOS motion choreography, reduced-motion fixes, SF SVG chrome icons & copy polish.
  'test/macos-phase3-polish.unit.mjs',
  'test/file-panel-host-fixes.unit.mjs',
  'test/file-panel-client-fixes.unit.mjs',
  'test/desktop-cursor-and-tab-detach.unit.mjs',
  'test/toaster-host-fixes.unit.mjs',
  'test/toaster-client-fixes.unit.mjs',
  'test/wm-ai-p0-host-fixes.unit.mjs',
  'test/wm-ai-p0-client-fixes.unit.mjs',
  'test/wm-ai-p1a-host-fixes.unit.mjs',
  'test/wm-ai-p1b-wm-client.unit.mjs',
  'test/wm-ai-p1c-ai-transport.unit.mjs',
  'test/wm-ai-p1d-ai-rendering.unit.mjs',
  'test/wm-ai-p2-host-fixes.unit.mjs',
  'test/wm-ai-p2-client-fixes.unit.mjs',
  // Workspace Schedule V1 (Host pure clustering, SQLite index service, RPC gates, client model, turn jump & UI).
  'test/workspace-schedule.unit.mjs',
  'test/workspace-schedule-service.unit.mjs',
  'test/workspace-schedule-host-rpc.unit.mjs',
  'test/workspace-schedule-state.unit.mjs',
  'test/workspace-schedule-jump.unit.mjs',
  'test/workspace-schedule-ui.unit.mjs',
]

const AI = [
  'test/protocol.smoke.mjs',
  'test/rows.smoke.mjs',
  // Direct module tests for frame folding, pending/queue contracts and the
  // pure row/interactive/draft/mention/command helpers.
  'test/ai-modules.unit.mjs',
  'test/ai-modules.derive.unit.mjs',
  'test/ai-modules.pure.unit.mjs',
  // Pending-row model: key/queue contracts and the no-change identity rule.
  'test/pending-rows.unit.smoke.mjs',
  'test/markdown-stream.smoke.mjs',
  'test/composer-state.smoke.mjs',
  'test/composer-attachments.smoke.mjs',
  'test/direct.smoke.mjs',
  'test/queue-bridge.smoke.mjs',
  'test/row-memo.smoke.mjs',
  'test/row-cache.smoke.mjs',
  'test/drafts.smoke.mjs',
  'test/projection-badges.smoke.mjs',
  'test/markdown-cache.smoke.mjs',
  'test/interactive-variants.smoke.mjs',
  'test/mentions.smoke.mjs',
  'test/question-matrix.smoke.mjs',
  'test/native-pending.smoke.mjs',
  'test/row-virtualizer.smoke.mjs',
  'test/attachments.smoke.mjs',
  'test/commands.smoke.mjs',
  'test/native-p0.smoke.mjs',
  'test/native-p1.smoke.mjs',
  'test/native-p2.smoke.mjs',
  'test/native-alignment.smoke.mjs',
  'test/bugfixes-ai-nav.unit.mjs',
  'test/four-improvements.unit.mjs',
  'test/ai-turn-summary-store.unit.mjs',
  'test/ai-turn-summary-service.unit.mjs',
  'test/ai-turn-diff-search.unit.mjs',
  'test/ai-panel-wave1-client.unit.mjs',
  'test/ai-panel-wave1-ui.unit.mjs',
  'test/ai-panel-wave1-fixes.unit.mjs',
  'test/ai-panel-wave1-polish2.unit.mjs',
  'test/ai-panel-wave1-polish3.unit.mjs',
  'test/ai-sidechat-host.unit.mjs',
  'test/ai-sidechat-client.unit.mjs',
  'test/ai-sidechat-ui.unit.mjs',
  'test/ai-sidechat-polish.unit.mjs',
  'test/orphan-patrol-and-sidechat-lifecycle.unit.mjs',
  'test/bugfixes-sidechat-scroll-options.unit.mjs',
  'test/ai-phase-store.unit.mjs',
  'test/ai-phase-service.unit.mjs',
  'test/ai-phase-diff.unit.mjs',
  'test/ai-phase-host-rpc.unit.mjs',
  'test/ai-phase-editor.unit.mjs',
  'test/ai-phase-client.unit.mjs',
  'test/ai-phase-countdown.unit.mjs',
  'test/ai-phase-timeline-search.unit.mjs',
  'test/ai-phase-flow-ui.unit.mjs',
  'test/ai-phase-review-fixes.unit.mjs',
  'test/ai-phase-turn-identity.unit.mjs',
  'test/ai-history-pagination.unit.mjs',
  'test/ai-collapse-anchor.unit.mjs',
  'test/ai-timeline-bookmark-drawer.unit.mjs',
  'test/ai-standards-refactor.unit.mjs',
  'test/wm-ai-p0-host-fixes.unit.mjs',
  'test/wm-ai-p0-client-fixes.unit.mjs',
  'test/wm-ai-p1a-host-fixes.unit.mjs',
  'test/wm-ai-p1c-ai-transport.unit.mjs',
  'test/wm-ai-p1d-ai-rendering.unit.mjs',
  'test/wm-ai-p2-host-fixes.unit.mjs',
  'test/wm-ai-p2-client-fixes.unit.mjs',
  'test/ai-held-store.unit.mjs',
  'test/ai-held-model.unit.mjs',
  'test/ai-held-composer.unit.mjs',
]

// Cross-module cache checks: real disk tiers under a temp FM_CACHE_DIR, fake
// loaders and no shell worker, browser or DSH runtime involved.
const INTEGRATION = ['test/icon-cache.integration.mjs', 'test/thumb-cache.integration.mjs']

// High-signal fast set: structure checks, the core data/transport contracts,
// and the AI composer/approval/queue/attachment/command seams.
const FAST = [
  'test/core.smoke.mjs',
  'test/core-modules.unit.mjs',
  'test/http-routes.smoke.mjs',
  'test/dsh-0.3.0-compat.unit.mjs',
  'test/bundle-route.unit.mjs',
  'test/chunk-loader.unit.mjs',
  'test/pinocchio-identity.unit.mjs',
  'test/release-identity.unit.mjs',
  'test/conversation.unit.smoke.mjs',
  'test/panel-dom.smoke.mjs',
  'test/cache-prune.smoke.mjs',
  'test/architecture-guards.smoke.mjs',
  'test/action-catalog.smoke.mjs',
  'test/markdown-provider.smoke.mjs',
  'test/virtual-code-wrap.unit.mjs',
  'test/panel-state.contract.smoke.mjs',
  'test/panel-state.unit.smoke.mjs',
  'test/protocol.smoke.mjs',
  'test/rows.smoke.mjs',
  'test/ai-modules.unit.mjs',
  'test/ai-modules.derive.unit.mjs',
  'test/ai-modules.pure.unit.mjs',
  'test/pending-rows.unit.smoke.mjs',
  'test/composer-state.smoke.mjs',
  'test/composer-attachments.smoke.mjs',
  'test/direct.smoke.mjs',
  'test/queue-bridge.smoke.mjs',
  'test/native-alignment.smoke.mjs',
  'test/attachments.smoke.mjs',
  'test/commands.smoke.mjs',
  'test/workspace-manager-widths.smoke.mjs',
  'test/workspace-manager-state.smoke.mjs',
  'test/workspace-manager-shell.smoke.mjs',
  'test/workspace-modules.unit.mjs',
  'test/desktop-cache.smoke.mjs',
  'test/workspace-folders.smoke.mjs',
  'test/workspace-metrics.smoke.mjs',
  'test/workspace-file-index.smoke.mjs',
  'test/workspace-metrics-service.smoke.mjs',
  'test/workspace-sessions.smoke.mjs',
  'test/workspace-supervisor.smoke.mjs',
  'test/live-frame.smoke.mjs',
  // Card Markdown contract: cheap, client-only, and the feature's main
  // regression guard, so it stays in the default feedback loop as well.
  'test/card-markdown.smoke.mjs',
  'test/card-summary.unit.mjs',
  'test/workspace-preview.unit.mjs',
  'test/supervisor-stage1.unit.mjs',
  'test/supervisor-stage2.unit.mjs',
  'test/balance.unit.mjs',
  'test/toaster.unit.mjs',
  'test/toaster-s2.unit.mjs',
  'test/toaster-v4.unit.mjs',
  'test/toaster-v5-apple.unit.mjs',
  'test/prism-store.unit.mjs',
  'test/prism-scanner-guard.unit.mjs',
  'test/prism-gazette-guard.unit.mjs',
  'test/prism-gazette-service.unit.mjs',
  'test/prism-service.unit.mjs',
  'test/prism-ui.unit.mjs',
  'test/prism-gazette-ui.unit.mjs',
  'test/session-transfer.unit.mjs',
  'test/context-menu.unit.mjs',
  'test/pin-refresh-flip.unit.mjs',
  'test/file-ops-and-wm-flip.unit.mjs',
  'test/desktop-polish.unit.mjs',
  'test/preview-locate-and-desktop-layout.unit.mjs',
  'test/concurrent-session-tabs.unit.mjs',
  'test/window-focus-and-selection.unit.mjs',
  'test/bugfixes-ai-nav.unit.mjs',
  'test/four-improvements.unit.mjs',
  'test/bounded-caches.unit.mjs',
  'test/steady-state.unit.mjs',
  'test/toaster-active-drop.unit.mjs',
  'test/macos-p0-fixes.unit.mjs',
  'test/macos-p1-features.unit.mjs',
  'test/macos-p1-polish.unit.mjs',
  'test/macos-p2a-desktop-shell.unit.mjs',
  'test/macos-p2b-finder-pro.unit.mjs',
  'test/ai-turn-summary-store.unit.mjs',
  'test/ai-turn-summary-service.unit.mjs',
  'test/ai-turn-diff-search.unit.mjs',
  'test/ai-panel-wave1-client.unit.mjs',
  'test/ai-panel-wave1-ui.unit.mjs',
  'test/ai-panel-wave1-fixes.unit.mjs',
  'test/ai-panel-wave1-polish2.unit.mjs',
  'test/ai-panel-wave1-polish3.unit.mjs',
  'test/ai-sidechat-host.unit.mjs',
  'test/ai-sidechat-client.unit.mjs',
  'test/ai-sidechat-ui.unit.mjs',
  'test/ai-sidechat-polish.unit.mjs',
  'test/orphan-patrol-and-sidechat-lifecycle.unit.mjs',
  'test/bugfixes-sidechat-scroll-options.unit.mjs',
  'test/ai-phase-store.unit.mjs',
  'test/ai-phase-service.unit.mjs',
  'test/ai-phase-diff.unit.mjs',
  'test/ai-phase-host-rpc.unit.mjs',
  'test/ai-phase-editor.unit.mjs',
  'test/ai-phase-client.unit.mjs',
  'test/ai-phase-countdown.unit.mjs',
  'test/ai-phase-timeline-search.unit.mjs',
  'test/ai-phase-flow-ui.unit.mjs',
  'test/ai-phase-review-fixes.unit.mjs',
  'test/ai-phase-turn-identity.unit.mjs',
  'test/ai-history-pagination.unit.mjs',
  'test/ai-collapse-anchor.unit.mjs',
  'test/ai-timeline-bookmark-drawer.unit.mjs',
  'test/ai-standards-refactor.unit.mjs',
  'test/upstream-store-diag.unit.mjs',
  'test/upstream-service.unit.mjs',
  'test/upstream-host-wiring.unit.mjs',
  'test/upstream-client-pure.unit.mjs',
  'test/upstream-ui.unit.mjs',
  'test/light-mode-phase1.unit.mjs',
  'test/macos-phase2-controls.unit.mjs',
  'test/macos-phase3-polish.unit.mjs',
  'test/file-panel-host-fixes.unit.mjs',
  'test/file-panel-client-fixes.unit.mjs',
  'test/desktop-cursor-and-tab-detach.unit.mjs',
  'test/toaster-host-fixes.unit.mjs',
  'test/toaster-client-fixes.unit.mjs',
  'test/wm-ai-p0-host-fixes.unit.mjs',
  'test/wm-ai-p0-client-fixes.unit.mjs',
  'test/wm-ai-p1a-host-fixes.unit.mjs',
  'test/wm-ai-p1b-wm-client.unit.mjs',
  'test/wm-ai-p1c-ai-transport.unit.mjs',
  'test/wm-ai-p1d-ai-rendering.unit.mjs',
  'test/wm-ai-p2-host-fixes.unit.mjs',
  'test/wm-ai-p2-client-fixes.unit.mjs',
  'test/workspace-schedule.unit.mjs',
  'test/workspace-schedule-service.unit.mjs',
  'test/workspace-schedule-host-rpc.unit.mjs',
  'test/workspace-schedule-state.unit.mjs',
  'test/workspace-schedule-jump.unit.mjs',
  'test/workspace-schedule-ui.unit.mjs',
  'test/ai-held-store.unit.mjs',
  'test/ai-held-model.unit.mjs',
  'test/ai-held-composer.unit.mjs',
]

const GROUPS = {
  fast: CHECKS.concat(FAST),
  ai: AI,
  legacy: LEGACY,
  integration: INTEGRATION,
  full: CHECKS.concat(LEGACY, AI, INTEGRATION),
}

const group = String(process.argv[2] || 'fast')
const cases = GROUPS[group]
if (!cases) {
  console.error('usage: node test/run.mjs <fast|ai|legacy|integration|full>')
  exit(2)
}

const isolatedTempRoot = process.env.FM_CACHE_DIR ? '' : fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pinocchio-test-'))
const isolatedCacheDir = isolatedTempRoot ? path.join(isolatedTempRoot, 'cache') : ''
if (isolatedCacheDir) {
  fs.mkdirSync(isolatedCacheDir, { recursive: true })
}

console.log('[tests] group=' + group + ' cases=' + cases.length)
const started = Date.now()
const failures = []
try {
  for (const file of cases) {
    const caseStarted = Date.now()
    const result = spawnSync(process.execPath, [file], {
      cwd,
      encoding: 'utf8',
      env: Object.assign({}, process.env, {
        NODE_NO_WARNINGS: '1',
        FM_CACHE_DIR: process.env.FM_CACHE_DIR || isolatedCacheDir,
      }),
    })
    const elapsed = Date.now() - caseStarted
    if (result.status !== 0) {
      console.error('[tests] FAIL ' + file + ' (' + elapsed + 'ms)')
      if (result.stdout) process.stdout.write(result.stdout)
      if (result.stderr) process.stderr.write(result.stderr)
      failures.push(file)
    } else {
      console.log('[tests] ok   ' + file + ' (' + elapsed + 'ms)')
    }
  }
} finally {
  if (isolatedTempRoot) {
    fs.rmSync(isolatedTempRoot, { recursive: true, force: true })
  }
}
const total = Date.now() - started
console.log(
  '[tests] ' +
    (failures.length === 0 ? 'PASS' : 'FAIL') +
    ' ' +
    (cases.length - failures.length) +
    '/' +
    cases.length +
    ' in ' +
    total +
    'ms',
)
if (failures.length > 0) {
  console.error('[tests] failed: ' + failures.join(', '))
  exit(1)
}
