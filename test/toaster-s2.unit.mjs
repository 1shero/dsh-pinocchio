// Comprehensive unit tests for M9.7 Unified Toaster v3, 4-Step Wizard,
// Operational Manager, Embedded Watch Routes, Ephemeral Test Run Sandbox,
// Scheme A + Topbar Path Filter, and File Dock Drag & Sort Overhaul.
// Pure Node + fake React only; no browser, no network.
import { strict as assert } from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  DEFAULT_PAPER_TOASTER,
  MAX_CHAIN_DEPTH,
  NO_UPDATE_TOKEN,
  createToasterStore,
  isNoUpdateReply,
  localDateKey,
  resolveToasterPath,
  validateManualDropLoop,
  validateUnifiedPipelineDag,
} from '../lib/toaster-store.js'
import { createToasterService } from '../lib/toaster-service.js'
import {
  createInternalWorkspaceManager,
  internalChildDir,
  internalWorkspaceRootDir,
  isAnyInternalPath,
  isAnySupervisorPath,
  legacyToasterRunsDir,
} from '../lib/internal-workspaces.js'
import { createSessionTrash } from '../lib/session-trash.js'
import { createSupervisorStore } from '../lib/supervisor-store.js'
import { createSupervisorChatService } from '../lib/supervisor-chat.js'
import { DEFAULT_SETTINGS, sanitizeSettings } from '../src/core/settings-schema.js'
import { buildWindowsPickerScript, normalizeInitialDirectory } from '../lib/folder-picker.js'
import { createTrash } from '../lib/trash.js'
import {
  buildPopoverModel,
  collectPathFilterOptions,
  folderWatchersForPath,
  topbarToasters,
  visibleToastersForWorkspace,
} from '../src/toaster/state.js'
import {
  WIZARD_MODEL_TIERS,
  WIZARD_PATH_PLACEHOLDERS,
  WIZARD_PROMPT_TEMPLATES,
  applyModelTier,
  buildWizardSummary,
  createInitialWizardDraft,
  draftToToasterPayload,
  explainStorePath,
} from '../src/toaster/presets.js'
import { createToasterWizard } from '../src/toaster/wizard.js'
import { createToasterTopbar } from '../src/toaster/topbar.js'
import { createToasterPopover } from '../src/toaster/popover.js'
import { createToasterManager } from '../src/toaster/manager.js'
import { createToasterRail } from '../src/toaster/rail.js'
import { createMarkdownView } from '../src/markdown/view.js'
import { createMarkdownProvider } from '../src/markdown/provider.js'
import { createDragService } from '../src/files/drag.js'
import { createEntryItem } from '../src/files/entry-item.js'
import { renderWatchedFolderGlyph } from '../src/toaster/folder-badges.js'
import { createWorkspaceFolders } from '../src/files/workspace-folders.js'
import { createPolling } from '../src/ai/polling.js'
import { createDialogComponents } from '../src/ui/dialogs.js'
import { createDesktop } from '../src/desktop/desktop.js'
import { DESKTOP_CSS, SHARED_CSS, TOAST_CSS } from '../src/ui/styles.js'

let checks = 0
function ok(label, cond) {
  checks += 1
  assert.ok(cond, label)
}
function eq(actual, expected, label) {
  checks += 1
  assert.deepEqual(actual, expected, label)
}

function makeFakeReact(stateOverrides = {}) {
  const h = (type, props, ...children) => ({
    type,
    props: props || {},
    children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
  })
  const stateValues = []
  let idx = 0
  const React = {
    Fragment: 'Fragment',
    reset() {
      idx = 0
    },
    useState(init) {
      const slot = idx
      idx += 1
      if (!(slot in stateValues)) {
        stateValues[slot] = slot in stateOverrides ? stateOverrides[slot] : typeof init === 'function' ? init() : init
      }
      const setter = (val) => {
        stateValues[slot] = typeof val === 'function' ? val(stateValues[slot]) : val
      }
      return [stateValues[slot], setter]
    },
    useRef: (init) => ({ current: init }),
    useEffect: () => {},
    useLayoutEffect: () => {},
    useMemo: (fn) => fn(),
  }
  return { h, React }
}

function flattenText(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(flattenText).join(' ')
  if (typeof node === 'object') {
    if (typeof node.type === 'function') return flattenText(node.type(node.props || {}))
    return flattenText(node.children || [])
  }
  return ''
}

function findNodes(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) findNodes(item, pred, out)
    return out
  }
  if (typeof node.type === 'function') {
    return findNodes(node.type(node.props || {}), pred, out)
  }
  if (pred(node)) out.push(node)
  if (node.children) findNodes(node.children, pred, out)
  return out
}

async function waitUntil(fn, timeoutMs = 4000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return true
    await new Promise((r) => setTimeout(r, 25))
  }
  return false
}

const FLASH_CATALOG = {
  default: { provider: 'deepseek', model: 'deepseek-chat' },
  groups: [
    {
      id: 'deepseek',
      name: 'DeepSeek',
      models: [
        {
          id: 'deepseek-flash',
          name: 'DeepSeek Flash',
          reasoning: { efforts: ['none', 'minimal', 'low'], defaultEffort: 'low' },
        },
      ],
    },
  ],
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-toaster-v3-'))

try {
  // -------------------------------------------------------------------------
  // 1. Pure Helpers: Path Placeholders, Presets, Visibility, Scope Filtering
  // -------------------------------------------------------------------------
  eq(isNoUpdateReply(NO_UPDATE_TOKEN), true, 'exact [NO_UPDATE] detected')
  eq(isNoUpdateReply('  [no_update]  '), true, 'case-insensitive [no_update] detected')
  eq(isNoUpdateReply('发现 2 篇新论文'), false, 'substantive reply is not silent')
  ok('localDateKey returns YYYY-MM-DD', /^\d{4}-\d{2}-\d{2}$/.test(localDateKey(Date.now())))

  const baseWs = path.join(tempRoot, 'proj')
  const subDir = path.join(baseWs, 'papers', 'cvpr')
  eq(
    resolveToasterPath('{{source_dir}}/notes', { sourceDir: subDir, workspacePath: baseWs }),
    path.resolve(subDir, 'notes'),
    '{{source_dir}} resolves relative to input file directory',
  )
  eq(
    resolveToasterPath('{{parent_dir}}/summaries', { sourceDir: subDir, workspacePath: baseWs }),
    path.resolve(path.dirname(subDir), 'summaries'),
    '{{parent_dir}} resolves relative to parent folder',
  )
  eq(
    resolveToasterPath('{{workspace_dir}}/Toaster', { sourceDir: subDir, workspacePath: baseWs }),
    path.resolve(baseWs, 'Toaster'),
    '{{workspace_dir}} resolves relative to workspace root',
  )

  eq(WIZARD_MODEL_TIERS.length, 3, '3 intuitive wizard model tiers defined')
  eq(WIZARD_PATH_PLACEHOLDERS.length, 3, '3 path placeholders defined')
  ok(
    'wizard has both file and event prompt templates',
    WIZARD_PROMPT_TEMPLATES.some((t) => t.inputMode === 'file') &&
      WIZARD_PROMPT_TEMPLATES.some((t) => t.inputMode === 'event'),
  )

  const d0 = applyModelTier(createInitialWizardDraft({ inputMode: 'file' }), 'llm')
  eq(d0.engine, 'llm', 'applyModelTier(llm) sets lightweight llm engine')
  const sum0 = buildWizardSummary(d0)
  ok(
    'buildWizardSummary generates Chinese summary',
    sum0.modelText.includes('轻量直调') && sum0.deliveryText.includes('产出目录'),
  )
  const payload0 = draftToToasterPayload(d0)
  eq(payload0.engine, 'llm', 'draftToToasterPayload maps engine cleanly')

  // Unified visibility + topbar + watchRoutes indexing
  const unifiedMix = [
    {
      id: 't1',
      name: '论文总结',
      icon: '📄',
      color: '#f59e0b',
      pinned: true,
      topbarPinned: true,
      watchRoutes: [
        { id: 'r1', folderPath: 'D:\\WS-A\\Inbox', folderKey: 'd:/ws-a/inbox', enabled: true, outputMode: 'tray' },
      ],
    },
    { id: 't2', name: 'WS-A 专用', icon: '📝', color: '#38bdf8', pinned: false, topbarPinned: false, watchRoutes: [] },
    { id: 't3', name: '顶栏1', pinned: false, topbarPinned: true, watchRoutes: [] },
    { id: 't4', name: '顶栏2', pinned: false, topbarPinned: true, watchRoutes: [] },
    { id: 't5', name: '顶栏3', pinned: false, topbarPinned: true, watchRoutes: [] },
    { id: 't6', name: '顶栏4', pinned: false, topbarPinned: true, watchRoutes: [] },
  ]
  const visA = visibleToastersForWorkspace(unifiedMix, { byWorkspace: { 'd:/ws-a': ['t2'] } }, 'D:\\WS-A\\')
  eq(
    visA.allVisible.map((x) => x.id),
    ['t1', 't2'],
    'unified visibleToastersForWorkspace returns global pinned + current workspace placed toasters',
  )
  const tbPart = topbarToasters(unifiedMix)
  eq(tbPart.primary.length, 4, 'topbar shows at most 4 inline capsules')
  eq(tbPart.overflow.length, 1, 'extra topbar capsule collapses into overflow')
  const fWatch = folderWatchersForPath(unifiedMix, 'd:/ws-a/inbox')
  eq(fWatch.length, 1, 'folderWatchersForPath indexes embedded watchRoutes')
  eq(fWatch[0].toasterId, 't1', 'enriched folder watcher carries parent toasterId')
  eq(fWatch[0].routeId, 'r1', 'enriched folder watcher carries routeId')

  // Scheme A + Topbar path filter helpers
  const sampleBatches = [
    {
      id: 'b-a',
      toasterId: 't1',
      workspaceKey: 'd:/ws-a',
      workspacePath: 'D:\\WS-A',
      routeFolderPath: 'D:\\WS-A\\Inbox',
      jobs: [{ id: 'j1', status: 'done', outputs: [{ id: 'o1', name: 'a.md', status: 'tray', size: 100 }] }],
    },
    {
      id: 'b-b',
      toasterId: 't1',
      workspaceKey: 'd:/ws-b',
      workspacePath: 'D:\\WS-B',
      routeFolderPath: '',
      jobs: [{ id: 'j2', status: 'done', outputs: [{ id: 'o2', name: 'b.md', status: 'tray', size: 200 }] }],
    },
  ]
  const wsAModel = buildPopoverModel('t1', sampleBatches, [], { scopeKey: 'D:\\WS-A' })
  eq(wsAModel.totalTrayOutputs, 1, 'Scheme A workspace filter returns only current workspace outputs')
  eq(wsAModel.unfilteredTrayCount, 2, 'Scheme A retains unfiltered total so UI can offer 查看全部')
  const filterOpts = collectPathFilterOptions('t1', sampleBatches, [], unifiedMix[0])
  ok('collectPathFilterOptions lists 全部 + distinct scopes', filterOpts.length >= 3 && filterOpts[0].key === 'all')

  // Placeholder self-loop DAG validation (`{{source_dir}}` on watched folder must be rejected!)
  const phSelfLoop = validateUnifiedPipelineDag([
    {
      id: 't-loop',
      name: '自环机',
      watchRoutes: [
        {
          id: 'r-loop',
          folderPath: path.join(tempRoot, 'WatchSelf'),
          enabled: true,
          outputMode: 'store',
          storeDir: '{{source_dir}}',
        },
      ],
    },
  ])
  eq(phSelfLoop.ok, false, 'placeholder {{source_dir}} with store output on watched folder rejected')
  eq(phSelfLoop.code, 'SELF_LOOP', 'placeholder self-loop returns SELF_LOOP')

  // -------------------------------------------------------------------------
  // 2. Lossless v2 -> v3 Migration & Remove Safety
  // -------------------------------------------------------------------------
  const isoWs = path.join(tempRoot, 'ws-iso')
  fs.mkdirSync(isoWs, { recursive: true })
  const sampleDoc = path.join(isoWs, 'paper.md')
  fs.writeFileSync(sampleDoc, '# Sample Paper\nDeep analysis content.', 'utf8')
  const trash = createTrash(path.join(tempRoot, 'trash'))

  const mockLlm = {
    async *stream(req) {
      const prompt = String((req.messages && req.messages[1] && req.messages[1].content[0].text) || '')
      if (prompt.includes('SILENT_TRIGGER')) {
        yield { type: 'text-delta', delta: '[NO_UPDATE]' }
        return
      }
      if (prompt.includes('HYBRID_TRIGGER')) {
        yield { type: 'text-delta', delta: '🔔 发现 3 条新进展：核心指标提升 12%。' }
        return
      }
      yield { type: 'text-delta', delta: `# Processed\n\nPromptLen=${prompt.length}` }
    },
  }
  const mockModelController = {
    async catalog() {
      return FLASH_CATALOG
    },
  }
  const mockSc = {}

  // Test lossless v2 (templates.json + instances.json) -> v5 per-card toaster.json migration
  const migV2Dir = path.join(tempRoot, 'data-mig-v2')
  const migWatchDir = path.join(tempRoot, 'mig-watch-dir')
  fs.mkdirSync(migWatchDir, { recursive: true })
  const migV2ToasterDir = path.join(migV2Dir, 'toaster')
  fs.mkdirSync(migV2ToasterDir, { recursive: true })
  fs.writeFileSync(
    path.join(migV2ToasterDir, 'templates.json'),
    JSON.stringify({
      version: 2,
      items: [Object.assign({}, DEFAULT_PAPER_TOASTER, { id: 'tpl-1', name: '旧模板总结' })],
    }),
    'utf8',
  )
  fs.writeFileSync(
    path.join(migV2ToasterDir, 'instances.json'),
    JSON.stringify({
      version: 2,
      items: [
        {
          id: 'inst-ws',
          templateId: 'tpl-1',
          name: '旧模板总结',
          scope: 'workspace',
          workspaceKey: isoWs,
          workspacePath: isoWs,
          topbarPinned: true,
        },
        {
          id: 'inst-folder',
          templateId: 'tpl-1',
          name: '旧目录监听',
          scope: 'folder',
          workspaceKey: tempRoot,
          workspacePath: tempRoot,
          outputMode: 'store',
          storeDir: path.join(tempRoot, 'mig-out'),
          watch: { folderPath: migWatchDir, enabled: true, mode: 'incremental' },
        },
      ],
    }),
    'utf8',
  )
  const migSvc = createToasterService({ dataDir: migV2Dir, isActive: () => true, autoStartBackground: false })
  const migSt = await migSvc.getState({ workspacePath: isoWs })
  eq(migSt.toasters.length, 1, 'v2 migration folds template + workspace + folder instances into 1 unified toaster')
  eq(migSt.toasters[0].id, 'tpl-1', 'migrated unified toaster preserves template id')
  eq(migSt.toasters[0].topbarPinned, true, 'migrated unified toaster preserves topbarPinned')
  eq(migSt.toasters[0].watchRoutes.length, 1, 'v2 folder instance folded cleanly into embedded watchRoutes[]')
  eq(migSt.toasters[0].watchRoutes[0].folderPath, migWatchDir, 'folded watch route preserves folderPath')
  eq(migSt.toasters[0].railPinned, true, 'v2 workspace placement converged into railPinned: true')
  ok(
    'v2 migration persists per-card toaster.json and deletes legacy templates/instances files',
    fs.existsSync(path.join(migV2ToasterDir, 'toasters', 'tpl-1', 'toaster.json')) &&
      !fs.existsSync(path.join(migV2ToasterDir, 'templates.json')) &&
      !fs.existsSync(path.join(migV2ToasterDir, 'instances.json')),
  )
  ok(
    'v2 workspace placement stays visible in unified global rail',
    visibleToastersForWorkspace(migSt.toasters, migSt.placements, isoWs).pinned.some((t) => t.id === 'tpl-1'),
  )
  migSvc.dispose()

  // Remove toaster safety: trashes unstored tray outputs, never touches stored disk files
  const rmDir = path.join(tempRoot, 'data-rm')
  const rmSvc = createToasterService({
    dataDir: rmDir,
    modelController: mockModelController,
    sessionController: mockSc,
    llm: mockLlm,
    trash,
    isActive: () => true,
    autoStartBackground: false,
  })
  await rmSvc.start()
  const keptOutDir = path.join(isoWs, 'KeptOut')
  const tStored = (
    await rmSvc.saveToaster({
      op: 'upsert',
      toaster: { name: '自动收纳机', engine: 'llm', outputMode: 'store', storeDir: keptOutDir },
      placeInWorkspace: true,
      workspacePath: isoWs,
    })
  ).toaster
  const tTray = (
    await rmSvc.saveToaster({
      op: 'upsert',
      toaster: { name: '托盘机', engine: 'llm', outputMode: 'tray' },
    })
  ).toaster
  await rmSvc.enqueue({ toasterId: tStored.id, paths: [sampleDoc], workspacePath: isoWs })
  await rmSvc.enqueue({ toasterId: tTray.id, paths: [sampleDoc], workspacePath: isoWs })
  await waitUntil(async () => (await rmSvc.getState({ workspacePath: isoWs })).activeSummary.totalActive === 0)
  const keptFiles = fs.readdirSync(keptOutDir)
  eq(keptFiles.length, 1, 'auto-stored output landed on disk')
  const rm1 = await rmSvc.saveToaster({ op: 'removeToaster', id: tStored.id })
  eq(rm1.ok, true, 'removeToaster succeeds for auto-store toaster')
  ok('stored disk file untouched after removeToaster', fs.existsSync(path.join(keptOutDir, keptFiles[0])))
  const rm2 = await rmSvc.saveToaster({ op: 'removeToaster', id: tTray.id })
  eq(rm2.ok, true, 'removeToaster succeeds for managed toaster')
  eq(rm2.trashedDir, false, 'v4 removeToaster never deletes managed output dir by default')
  ok('managed output dir preserved on disk when trashManagedDir omitted', fs.existsSync(tTray.outputDir))
  const tManagedDel = (
    await rmSvc.saveToaster({
      op: 'upsert',
      toaster: { name: '可选删目录机', engine: 'llm' },
    })
  ).toaster
  await rmSvc.enqueue({ toasterId: tManagedDel.id, paths: [sampleDoc], workspacePath: isoWs })
  await waitUntil(async () => (await rmSvc.getState({ workspacePath: isoWs })).activeSummary.totalActive === 0)
  const rm3 = await rmSvc.saveToaster({ op: 'removeToaster', id: tManagedDel.id, trashManagedDir: true })
  eq(rm3.ok, true, 'removeToaster with trashManagedDir succeeds')
  eq(rm3.trashedDir, true, 'explicit trashManagedDir moves managed dir to recycle bin')
  ok('managed output dir moved to recycle bin on opt-in removeToaster', (await trash.list()).entries.length >= 1)
  rmSvc.dispose()

  // -------------------------------------------------------------------------
  // 3. Embedded Watch Routes: Multi-Route, Anti-Loop, Backfill, RemoveRoute & Restart Scan
  // -------------------------------------------------------------------------
  const watchDataDir = path.join(tempRoot, 'data-watch')
  const watchRoot = path.join(tempRoot, 'watch-root')
  const dirInbox = path.join(watchRoot, 'Inbox')
  const dirSub = path.join(dirInbox, 'SubNested')
  const dirOutA = path.join(watchRoot, 'OutA')
  const dirOutB = path.join(watchRoot, 'OutB')
  fs.mkdirSync(dirSub, { recursive: true })
  fs.mkdirSync(dirOutA, { recursive: true })
  fs.mkdirSync(dirOutB, { recursive: true })
  fs.writeFileSync(path.join(dirInbox, 'old-paper.md'), 'Pre-existing before route bind', 'utf8')

  const watchSvc = createToasterService({
    dataDir: watchDataDir,
    modelController: mockModelController,
    sessionController: mockSc,
    llm: mockLlm,
    trash,
    isActive: () => true,
    watchDebounceMs: 40,
    schedulerTickMs: 50000,
  })
  await watchSvc.start()

  const tA = (
    await watchSvc.saveToaster({
      op: 'upsert',
      toaster: { name: '路由机A', engine: 'llm', prompt: '分析 A' },
    })
  ).toaster
  const tB = (
    await watchSvc.saveToaster({
      op: 'upsert',
      toaster: { name: '路由机B', engine: 'llm', prompt: '分析 B' },
    })
  ).toaster

  // Guardrail 1: same-dir rejected
  const badSameDir = await watchSvc.handleWatch({
    op: 'bind',
    toasterId: tA.id,
    folderPath: dirInbox,
    workspacePath: watchRoot,
    watchMode: 'incremental',
    outputMode: 'same-dir',
  })
  eq(badSameDir.ok, false, 'same-dir watch route rejected')
  eq(badSameDir.code, 'SELF_WATCH_SAME_DIR', 'same-dir returns SELF_WATCH_SAME_DIR')

  // Guardrail 2: self-loop (including {{source_dir}}) rejected
  const badSelfLoop = await watchSvc.handleWatch({
    op: 'bind',
    toasterId: tA.id,
    folderPath: dirInbox,
    workspacePath: watchRoot,
    watchMode: 'incremental',
    outputMode: 'store',
    storeDir: '{{source_dir}}',
  })
  eq(badSelfLoop.ok, false, 'placeholder self-loop rejected')
  eq(badSelfLoop.code, 'SELF_LOOP', 'self-loop returns SELF_LOOP')

  // Bind tA: Inbox -> OutA, and tB: Inbox -> OutB (no cloning!)
  const bindA = await watchSvc.handleWatch({
    op: 'bind',
    toasterId: tA.id,
    folderPath: dirInbox,
    workspacePath: watchRoot,
    watchMode: 'incremental',
    outputMode: 'store',
    storeDir: dirOutA,
  })
  eq(bindA.ok, true, 'tA binds route Inbox -> OutA')
  eq(bindA.toaster.id, tA.id, 'binding watch route attaches to existing toaster without cloning')

  const bindB = await watchSvc.handleWatch({
    op: 'bind',
    toasterId: tB.id,
    folderPath: dirInbox,
    workspacePath: watchRoot,
    watchMode: 'incremental',
    outputMode: 'store',
    storeDir: dirOutB,
  })
  eq(bindB.ok, true, 'tB binds independent route Inbox -> OutB on same folder')

  // Guardrail 3: Cross-folder cycle OutA -> Inbox rejected
  const badCycle = await watchSvc.handleWatch({
    op: 'bind',
    toasterId: tB.id,
    folderPath: dirOutA,
    workspacePath: watchRoot,
    watchMode: 'incremental',
    outputMode: 'store',
    storeDir: dirInbox,
  })
  eq(badCycle.ok, false, 'A -> B -> A cross-folder cycle rejected')
  eq(badCycle.code, 'PIPELINE_CYCLE', 'cycle returns PIPELINE_CYCLE')

  // Incremental isolation: temp & nested ignored
  eq(fs.readdirSync(dirOutA).length, 0, 'incremental bind skips pre-existing files')
  fs.writeFileSync(path.join(dirInbox, 'dl.crdownload'), 'partial', 'utf8')
  fs.writeFileSync(path.join(dirSub, 'nested.md'), 'nested ignored', 'utf8')
  await new Promise((r) => setTimeout(r, 120))
  eq(fs.readdirSync(dirOutA).length, 0, 'temp and nested subdir files ignored')

  // Drop new file into Inbox -> both routes fire independently
  fs.writeFileSync(path.join(dirInbox, 'fresh.md'), '# New Doc', 'utf8')
  const bothDone = await waitUntil(() => fs.readdirSync(dirOutA).length >= 1 && fs.readdirSync(dirOutB).length >= 1)
  eq(bothDone, true, 'both bound routes processed new file into their separate output dirs')

  // Pause route B -> second file only goes to OutA
  await watchSvc.handleWatch({ op: 'pause', toasterId: tB.id, routeId: bindB.route.id })
  const countBBefore = fs.readdirSync(dirOutB).length
  fs.writeFileSync(path.join(dirInbox, 'second.md'), '# Second Doc', 'utf8')
  eq(await waitUntil(() => fs.readdirSync(dirOutA).length >= 2), true, 'active route A processed second file')
  await new Promise((r) => setTimeout(r, 120))
  eq(fs.readdirSync(dirOutB).length, countBBefore, 'paused route B did not process second file')

  // Remove route B -> toaster tB STILL exists with 0 routes!
  const rmRouteB = await watchSvc.handleWatch({ op: 'removeRoute', toasterId: tB.id, routeId: bindB.route.id })
  eq(rmRouteB.ok, true, 'removeRoute succeeds')
  const stAfterRmRoute = await watchSvc.getState({ workspacePath: watchRoot })
  const tBAfter = stAfterRmRoute.toasters.find((t) => t.id === tB.id)
  ok('removeRoute keeps parent toaster intact with 0 routes', Boolean(tBAfter && tBAfter.watchRoutes.length === 0))

  // Manual backfill on route A picks up pre-existing old-paper.md
  const bfRes = await watchSvc.handleWatch({ op: 'backfill', toasterId: tA.id, routeId: bindA.route.id })
  eq(bfRes.ok, true, 'manual backfill succeeds')
  eq(bfRes.enqueuedJobs, 1, 'backfill enqueues exact 1 unprocessed pre-existing file')
  eq(await waitUntil(() => fs.readdirSync(dirOutA).length >= 3), true, 'backfill output written to OutA')
  watchSvc.dispose()

  // Startup scan after restart picks up offline-added file
  fs.writeFileSync(path.join(dirInbox, 'offline.md'), '# Offline File', 'utf8')
  const watchSvc2 = createToasterService({
    dataDir: watchDataDir,
    modelController: mockModelController,
    sessionController: mockSc,
    llm: mockLlm,
    trash,
    isActive: () => true,
    watchDebounceMs: 40,
    schedulerTickMs: 50000,
  })
  await watchSvc2.start()
  eq(await waitUntil(() => fs.readdirSync(dirOutA).length >= 4), true, 'startup scan processes file added while closed')
  watchSvc2.dispose()

  // -------------------------------------------------------------------------
  // 4. Runtime 5-Hop Circuit Breaker (`MAX_CHAIN_DEPTH = 5`) across Chained Routes
  // -------------------------------------------------------------------------
  const chainDataDir = path.join(tempRoot, 'data-chain')
  const chainRoot = path.join(tempRoot, 'chain-root')
  const dirs = []
  for (let i = 0; i <= 6; i += 1) {
    const d = path.join(chainRoot, `stage-${i}`)
    fs.mkdirSync(d, { recursive: true })
    dirs.push(d)
  }
  const chainSvc = createToasterService({
    dataDir: chainDataDir,
    modelController: mockModelController,
    sessionController: mockSc,
    llm: mockLlm,
    trash,
    isActive: () => true,
    watchDebounceMs: 30,
    schedulerTickMs: 50000,
  })
  await chainSvc.start()
  const stageToasters = []
  const stageRoutes = []
  for (let i = 0; i < 6; i += 1) {
    const stT = (
      await chainSvc.saveToaster({
        op: 'upsert',
        toaster: { name: `Stage-${i + 1}`, engine: 'llm', outputFilenameTemplate: `step${i + 1}_{{stem}}.md` },
      })
    ).toaster
    const bound = await chainSvc.handleWatch({
      op: 'bind',
      toasterId: stT.id,
      folderPath: dirs[i],
      workspacePath: chainRoot,
      watchMode: 'incremental',
      outputMode: 'store',
      storeDir: dirs[i + 1],
    })
    eq(bound.ok, true, `chain stage ${i + 1} bound cleanly`)
    stageToasters.push(stT)
    stageRoutes.push(bound.route)
  }
  fs.writeFileSync(path.join(dirs[0], 'seed.md'), '# Pipeline Seed', 'utf8')
  const breakerTripped = await waitUntil(async () => {
    const st = await chainSvc.getState({ workspacePath: chainRoot })
    const s6 = st.toasters.find((x) => x.id === stageToasters[5].id)
    return Boolean(s6 && s6.watchRoutes[0] && s6.watchRoutes[0].tripped === true)
  }, 6000)
  eq(breakerTripped, true, `runtime ${MAX_CHAIN_DEPTH}-hop circuit breaker tripped on stage 6 route`)
  const chainState = await chainSvc.getState({ workspacePath: chainRoot })
  const s6 = chainState.toasters.find((x) => x.id === stageToasters[5].id)
  eq(s6.watchRoutes[0].enabled, false, 'tripped route auto-paused')
  ok(
    'tripped route emits error circuit-breaker notification',
    chainState.notifications.some((n) => n.kind === 'circuit-breaker' && n.toasterId === s6.id),
  )
  eq(fs.readdirSync(dirs[6]).length, 0, 'stage 6 blocked output after breaker tripped')
  const resumed = await chainSvc.handleWatch({ op: 'resume', toasterId: s6.id, routeId: stageRoutes[5].id })
  eq(resumed.ok, true, 'manual resume clears circuit breaker')
  eq(resumed.route.tripped, false, 'route tripped flag cleared on resume')
  chainSvc.dispose()

  // -------------------------------------------------------------------------
  // 5. Ephemeral Test Run Sandbox: Identical Behavior, Zero Ledger Pollution, Full Physical Deletion
  // -------------------------------------------------------------------------
  const testRunDataDir = path.join(tempRoot, 'data-testrun')
  const testRunSvc = createToasterService({
    dataDir: testRunDataDir,
    modelController: mockModelController,
    sessionController: mockSc,
    llm: mockLlm,
    trash,
    isActive: () => true,
    autoStartBackground: false,
  })
  await testRunSvc.start()
  const fakeRealStoreDir = path.join(tempRoot, 'should-never-be-created')

  const trStart = await testRunSvc.control({
    op: 'testRunStart',
    draftToaster: {
      name: '试运行测试机',
      engine: 'llm',
      inputMode: 'file',
      deliveryMode: 'hybrid',
      outputMode: 'store',
      storeDir: fakeRealStoreDir,
      prompt: 'HYBRID_TRIGGER 测试提示词',
    },
    paths: [sampleDoc],
    workspacePath: isoWs,
  })
  eq(trStart.ok, true, 'testRunStart succeeds')
  const trDone = await waitUntil(async () => {
    const st = await testRunSvc.getState({ workspacePath: isoWs })
    return Boolean(st.testRun && st.testRun.status === 'done')
  })
  eq(trDone, true, 'ephemeral test run completes live')
  const stWithTr = await testRunSvc.getState({ workspacePath: isoWs })
  eq(stWithTr.testRun.outputs.length, 1, 'test run produces real previewable output file')
  const testOutputPath = stWithTr.testRun.outputs[0].path
  ok('test run output file exists on disk while previewing', fs.existsSync(testOutputPath))
  ok(
    'test run computes simulatedStorePath without touching real storeDir',
    stWithTr.testRun.outputs[0].simulatedStorePath.includes('should-never-be-created') &&
      !fs.existsSync(fakeRealStoreDir),
  )
  ok(
    'test run generates live notification preview',
    Boolean(stWithTr.testRun.notification && stWithTr.testRun.notification.body.includes('核心指标提升 12%')),
  )
  eq(stWithTr.batches.length, 0, 'test run NEVER pollutes real batches')
  eq(stWithTr.notifications.length, 0, 'test run NEVER pollutes real notifications')
  const ledgerAfterTest = await testRunSvc.store.readLedger()
  eq(ledgerAfterTest.entries.length, 0, 'test run NEVER pollutes dedup ledger')

  // Cleanup physically deletes test output file & directory completely!
  const trClean = await testRunSvc.control({ op: 'testRunCleanup' })
  eq(trClean.ok, true, 'testRunCleanup succeeds')
  eq(fs.existsSync(testOutputPath), false, 'test run output file completely physically deleted after cleanup')
  eq((await testRunSvc.getState({ workspacePath: isoWs })).testRun, null, 'testRun cleared from state after cleanup')
  testRunSvc.dispose()

  // -------------------------------------------------------------------------
  // 6. Event Triggers, Nested LLM Chunks, Per-Surface Stash Isolation & Toast Suppression
  // -------------------------------------------------------------------------
  let fakeNow = new Date(2026, 10, 27, 9, 0, 0).getTime()
  const evDataDir = path.join(tempRoot, 'data-event')
  const nestedChunkLlm = {
    async *stream(req) {
      const prompt = String((req.messages && req.messages[1] && req.messages[1].content[0].text) || '')
      if (prompt.includes('SILENT_TRIGGER')) {
        yield { type: 'text-delta', delta: '[NO_UPDATE]' }
        return
      }
      if (prompt.includes('FORCE_FINISH_ERROR')) {
        yield { type: 'finish', reason: { kind: 'error', code: 'quota', message: '配额不足' } }
        return
      }
      yield {
        type: 'chunk',
        chunk: { type: 'text-delta', text: '轻量结果：**更新 1 条** [详情](https://example.com/llm)' },
      }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const evSvc = createToasterService({
    dataDir: evDataDir,
    now: () => fakeNow,
    modelController: mockModelController,
    sessionController: mockSc,
    llm: nestedChunkLlm,
    trash,
    isActive: () => true,
    autoStartBackground: false,
  })
  await evSvc.start()

  const evDual = (
    await evSvc.saveToaster({
      op: 'upsert',
      placeInWorkspace: true,
      workspacePath: 'D:\\ws-dual',
      toaster: {
        name: '双显定时机',
        engine: 'llm',
        inputMode: 'event',
        deliveryMode: 'notification',
        topbarPinned: true,
        trigger: { kind: 'interval', intervalMinutes: 10, cooldownMinutes: 15, paused: false },
        prompt: '汇报最新进展',
      },
    })
  ).toaster

  const seqBefore = (await evSvc.getState({})).notificationSeq
  await evSvc.control({ op: 'runEvent', toasterId: evDual.id })
  await waitUntil(async () => (await evSvc.getState({})).activeSummary.totalActive === 0)
  const stAfterEv = await evSvc.getState({})
  ok('lightweight LLM nested chunk advances notificationSeq', stAfterEv.notificationSeq > seqBefore)
  ok(
    'nested LLM notification carries markdown body',
    stAfterEv.notifications.some((n) => n.toasterId === evDual.id && n.body.includes('**更新 1 条**')),
  )

  // Interval + cooldown respected
  fakeNow += 12 * 60 * 1000
  eq(await evSvc.checkEventSchedules(), 0, 'interval trigger respects 15m cooldown floor')
  fakeNow += 4 * 60 * 1000
  eq(await evSvc.checkEventSchedules(), 1, 'interval trigger fires once elapsed >= 15m')
  await waitUntil(async () => (await evSvc.getState({})).activeSummary.totalActive === 0)

  // Per-surface stash: stashing rail keeps topbar visible & schedule active!
  const stashRail = await evSvc.updatePlacement({
    op: 'stashInstance',
    toasterId: evDual.id,
    surface: 'rail',
    workspaceKey: 'd:/ws-dual',
  })
  eq(stashRail.ok, true, 'per-surface rail stash succeeds')
  eq(stashRail.stashedAll, false, 'still visible on topbar -> stashedAll=false')
  eq(stashRail.toaster.topbarPinned, true, 'topbarPinned remains true after rail stash')
  eq(stashRail.toaster.trigger.paused, false, 'schedule stays active while visible on topbar')

  // Stashing topbar too -> no visible surface -> stashedAll=true & schedule auto-paused
  const stashTb = await evSvc.updatePlacement({ op: 'stashInstance', toasterId: evDual.id, surface: 'topbar' })
  eq(stashTb.ok, true, 'per-surface topbar stash succeeds')
  eq(stashTb.stashedAll, true, 'no visible surface left -> stashedAll=true')
  eq(stashTb.toaster.trigger.paused, true, 'schedule auto-paused once hidden on all surfaces')

  // Error finish in notification mode surfaces error notification
  const errT = (
    await evSvc.saveToaster({
      op: 'upsert',
      toaster: {
        name: '错误通知机',
        engine: 'llm',
        inputMode: 'event',
        deliveryMode: 'notification',
        prompt: 'FORCE_FINISH_ERROR',
      },
    })
  ).toaster
  await evSvc.control({ op: 'runEvent', toasterId: errT.id })
  await waitUntil(async () => (await evSvc.getState({})).activeSummary.totalActive === 0)
  ok(
    'lightweight LLM error surfaces error notification',
    (await evSvc.getState({})).notifications.some(
      (n) => n.toasterId === errT.id && n.level === 'error' && n.body.includes('配额不足'),
    ),
  )
  evSvc.dispose()

  // -------------------------------------------------------------------------
  // 7. Client UI Contracts: 2-Step Wizard (v4), Streamlined Manager (v4),
  //    Morph A Popover, Dock Sort Toggle + Drop-to-Folder Move
  // -------------------------------------------------------------------------
  // 7a. 2-Step Wizard renders step 2 live test card & auto-cleans test run on edit
  {
    let cleanedCount = 0
    const mockWizardDeps = (stepVal) => {
      const { h, React } = makeFakeReact({ 0: stepVal })
      return createToasterWizard({
        h,
        React,
        getState: () => ({
          wmTheme: 'solid',
          toaster: {
            testRun: {
              runId: 'test-1',
              status: 'done',
              outputs: [{ id: 'to1', name: 'demo.summary.md', path: '/tmp/demo.summary.md', size: 120 }],
              notification: null,
            },
          },
        }),
        toasterClient: {
          cleanupTestRun: () => {
            cleanedCount += 1
            return Promise.resolve({ ok: true })
          },
          startTestRun: () => Promise.resolve({ ok: true }),
          saveToaster: () => Promise.resolve({ ok: true, toaster: { id: 'new-1' } }),
          closeWizard: () => {
            cleanedCount += 1
          },
          previewOutput: () => {},
        },
        drag: { isEmpty: () => true, getSelection: () => [] },
      })
    }
    const wizStep2Tree = mockWizardDeps(2).ToasterWizardModal({ modal: { open: true, workspaceKey: 'd:/ws-a' } })
    eq(
      findNodes(wizStep2Tree, (n) => n.props && n.props['data-fm-toaster-wizard'] === '1').length,
      1,
      'wizard modal mounts',
    )
    eq(
      findNodes(wizStep2Tree, (n) => n.props && n.props['data-fm-wiz-test-card'] === '1').length,
      1,
      'step 2 renders live test card',
    )
    eq(
      findNodes(wizStep2Tree, (n) => n.props && n.props['data-fm-wiz-test-outputs'] === '1').length,
      1,
      'step 2 renders test outputs preview',
    )
    const wizStep1Tree = mockWizardDeps(1).ToasterWizardModal({ modal: { open: true, workspaceKey: 'd:/ws-a' } })
    const nameInput = findNodes(wizStep1Tree, (n) => n.props && n.props['data-fm-wiz-name'] === '1')[0]
    nameInput.props.onChange({ target: { value: '改名触发清理' } })
    ok('editing any setting in wizard triggers cleanupTestRun immediately', cleanedCount >= 1)
  }

  // 7b. Streamlined v4 Manager: NO prompt on main screen, NO All-Outputs tab, outputDir + watchRoutes, Advanced & Card Dev drawers, red Remove
  {
    const { h, React } = makeFakeReact()
    const mgrMod = createToasterManager({
      h,
      React,
      getState: () => ({
        toaster: {
          toasters: unifiedMix,
          placements: { byWorkspace: { 'd:/ws-a': ['t2'] }, railPrefs: { columns: 1, side: 'right' } },
          activeSummary: { byToaster: {} },
          batches: sampleBatches,
          notifications: [],
        },
      }),
      toasterClient: {
        closeManager: () => {},
        openWizard: () => {},
        openFolder: () => {},
        cleanupTestRun: () => Promise.resolve(),
        updatePlacement: () => {},
        watchOp: () => Promise.resolve({ ok: true }),
        saveToaster: () => Promise.resolve({ ok: true }),
        removeToasterWithConfirm: () => {},
      },
    })
    const mgrTree = mgrMod.ToasterManagerModal({ modal: { open: true, selectedId: 't1', workspaceKey: 'd:/ws-a' } })
    eq(
      findNodes(mgrTree, (n) => n.props && n.props['data-fm-mgr-create-wizard'] === '1').length,
      1,
      'manager shows ＋ 新建面包机 wizard button',
    )
    eq(
      findNodes(mgrTree, (n) => n.props && n.props['data-fm-mgr-output-sec'] === '1').length,
      1,
      'manager renders unified output folder section',
    )
    eq(
      findNodes(mgrTree, (n) => n.props && n.props['data-fm-mgr-watch-routes'] === '1').length,
      1,
      'manager renders watch routes section',
    )
    eq(
      findNodes(mgrTree, (n) => n.props && n.props['data-fm-mgr-tab'] === 'outputs').length,
      0,
      'v4 manager removes redundant All-Outputs tab',
    )
    eq(
      findNodes(mgrTree, (n) => n.props && n.props['data-fm-mgr-prompt-input'] === '1').length,
      0,
      'prompt textarea is HIDDEN from main manager screen by default',
    )
    eq(
      findNodes(mgrTree, (n) => n.props && n.props['data-fm-mgr-advanced-toggle'] === '1').length,
      1,
      'manager provides collapsible 进阶设置 drawer',
    )
    eq(
      findNodes(mgrTree, (n) => n.props && n.props['data-fm-mgr-card-dev-toggle'] === '1').length,
      1,
      'manager provides separate 卡片开发 section',
    )
    const rmBtn = findNodes(mgrTree, (n) => n.props && n.props['data-fm-mgr-remove'] === 't1')[0]
    ok(
      'manager renders red danger 移除面包机 button',
      Boolean(rmBtn && String(rmBtn.props.className || '').includes('fm-toaster-btn-danger')),
    )
  }

  // 7c. Popover: Topbar path filter chips + Rail Scheme A notice + Markdown notification links
  {
    const { h, React } = makeFakeReact()
    const mdView = createMarkdownView({
      h,
      React,
      highlighter: { highlightCode: async () => null, lastHighlightError: () => '' },
    })
    const mdProvider = createMarkdownProvider({ h, view: mdView })
    const popMod = createToasterPopover({
      h,
      React,
      getState: () => ({ globalNativePending: [], toaster: { promotedSessions: {} } }),
      getMarkdownProvider: () => mdProvider,
      toasterClient: {
        runEventToaster: () => {},
        control: () => {},
        watchOp: () => {},
        handleOutputs: () => {},
        openManager: () => {},
      },
    })
    const tbPop = popMod.ToasterPopover({
      toaster: unifiedMix[0],
      summary: { status: 'done' },
      batches: sampleBatches,
      notifications: [
        {
          id: 'n1',
          toasterId: 't1',
          title: '汇总',
          body: '见 **要点** 与 [链接](https://example.com)',
          level: 'info',
          createdAt: Date.now(),
        },
      ],
      fromTopbar: true,
      preferDownward: true,
      onClose: () => {},
    })
    // v4 Tray = unified real folder across directories (no Scheme A or topbar path-filter bars)
    eq(
      findNodes(tbPop, (n) => n.props && n.props['data-fm-toaster-path-filter'] === '1').length,
      0,
      'v4 topbar popover omits legacy path/workspace filter chip bar',
    )
    eq(
      findNodes(tbPop, (n) => n.props && n.props['data-fm-toaster-pin-topbar'] === '1').length,
      1,
      'v4 popover header renders topbar pushpin toggle',
    )

    const railPop = popMod.ToasterPopover({
      toaster: unifiedMix[0],
      summary: { status: 'done' },
      batches: sampleBatches,
      notifications: [],
      fromTopbar: false,
      workspaceKey: 'D:\\WS-A',
      onClose: () => {},
    })
    eq(
      findNodes(railPop, (n) => n.props && n.props['data-fm-toaster-scope-notice'] === '1').length,
      0,
      'v4 rail popover omits legacy Scheme A workspace filter bar (shows full real folder)',
    )
    mdView.dispose()
  }

  // 7d. File Dock Overhaul: Sort Mode Toggle (default off) + Dedicated Pin Drop Bar + Drop-to-Dock-Folder Move + Watcher Badge
  {
    const { h, React } = makeFakeReact({ 3: true }) // slot 3 = windowDragging = true
    let movedToDockFolder = null
    let pinnedPaths = null
    const mockDrag = {
      isEmpty: () => false,
      getSelection: () => ['D:\\WS-A\\report.pdf'],
      blocked: () => false,
      hideTip: () => {},
      hideBadge: () => {},
      showTipAt: () => {},
      isToasterDragging: () => false,
      subscribe: () => () => {},
      dropInto: (dest) => {
        movedToDockFolder = dest
        return true
      },
    }
    const railMod = createToasterRail({
      h,
      React,
      getState: () => ({
        wmTheme: 'solid',
        info: { toaster: true },
        toaster: {
          toasters: unifiedMix,
          placements: { byWorkspace: {}, railPrefs: { columns: 1, side: 'right', collapsed: false, splitRatio: 0.55 } },
          activeSummary: { byToaster: {} },
          dock: {
            global: [],
            workspace: [
              { id: 'd-folder', path: 'D:\\WS-A\\Inbox', name: 'Inbox', dir: true, exists: true },
              { id: 'd-file', path: 'D:\\WS-A\\readme.md', name: 'readme.md', dir: false, exists: true },
            ],
            byWorkspace: {
              'd:/ws-a': [
                { id: 'd-folder', path: 'D:\\WS-A\\Inbox', name: 'Inbox', dir: true, exists: true },
                { id: 'd-file', path: 'D:\\WS-A\\readme.md', name: 'readme.md', dir: false, exists: true },
              ],
            },
            workspaceKey: 'd:/ws-a',
          },
        },
      }),
      patch: () => {},
      drag: mockDrag,
      icons: { paintChipIcon: () => {} },
      toasterClient: {
        resolveWorkspaceKey: () => 'd:/ws-a',
        resolveDockKey: () => 'd:/ws-a',
        refresh: () => Promise.resolve(),
        dockOp: (p) => {
          if (p && p.op === 'pin') pinnedPaths = p.paths
          return Promise.resolve({ ok: true })
        },
        openDockedItem: () => {},
        openFolderWatchersMenu: () => {},
        handleOutputs: () => {},
        openPopover: () => {},
      },
    })
    const railTree = railMod.ToasterRail({ win: { id: 'w1', path: 'D:\\WS-A' } })
    const dockZone = findNodes(railTree, (n) => n.props && n.props['data-fm-dock-sort-mode'] === '0')[0]
    ok('Dock starts with sortMode OFF by default', Boolean(dockZone))

    // Idle state (not dragging) renders icon-only sort toggle without file count badge
    const { h: hIdle, React: ReactIdle } = makeFakeReact({ 3: false })
    const idleRailTree = createToasterRail({
      h: hIdle,
      React: ReactIdle,
      getState: () => ({
        wmTheme: 'solid',
        info: { toaster: true },
        toaster: {
          toasters: unifiedMix,
          placements: { byWorkspace: {}, railPrefs: { columns: 1, side: 'right', collapsed: false, splitRatio: 0.55 } },
          activeSummary: { byToaster: {} },
          dock: {
            global: [
              { id: 'd-folder', path: 'D:\\WS-A\\Inbox', name: 'Inbox', dir: true, exists: true },
              { id: 'd-file', path: 'D:\\WS-A\\readme.md', name: 'readme.md', dir: false, exists: true },
            ],
            history: [],
            workspace: [],
            byWorkspace: {},
          },
        },
      }),
      patch: () => {},
      drag: { isEmpty: () => true, getSelection: () => [], subscribe: () => () => {} },
      icons: { paintChipIcon: () => {} },
      toasterClient: {
        resolveWorkspaceKey: () => 'd:/ws-a',
        resolveDockKey: () => 'd:/ws-a',
        refresh: () => Promise.resolve(),
        dockOp: () => Promise.resolve({ ok: true }),
        openDockedItem: () => {},
        openFolderWatchersMenu: () => {},
        handleOutputs: () => {},
        openPopover: () => {},
      },
    }).ToasterRail({ win: { id: 'w1', path: 'D:\\WS-A' } })
    const sortToggle = findNodes(idleRailTree, (n) => n.props && n.props['data-fm-dock-sort-toggle'] === '1')[0]
    ok(
      'idle Dock header renders icon-only SVG sort toggle button',
      Boolean(sortToggle) &&
        findNodes(sortToggle, (n) => n.type === 'svg').length === 1 &&
        flattenText(sortToggle).trim() === '',
    )
    eq(
      findNodes(idleRailTree, (n) => n.props && String(n.props.className || '').includes('fm-dock-count')).length,
      0,
      'Dock header omits file count badge',
    )

    // Dropping onto a pinned Dock folder moves the dragged file directly into that folder!
    const folderTile = findNodes(railTree, (n) => n.props && n.props['data-fm-dock-item'] === 'd-folder')[0]
    ok(
      'Dock folder uses shared file-panel folder SVG glyph',
      findNodes(folderTile, (n) => n.props && String(n.props.className || '').includes('fm-folder-glyph')).length === 1,
    )
    ok(
      'Dock folder with bound watchRoute displays unified watcher badge pills in bottom-right glyph container',
      findNodes(folderTile, (n) => n.props && String(n.props.className || '').includes('fm-folder-toaster-badges'))
        .length === 1 &&
        findNodes(folderTile, (n) => n.props && String(n.props.className || '').includes('fm-folder-toaster-pill'))
          .length === 1,
    )
    eq(
      findNodes(folderTile, (n) => n.props && String(n.props.className || '').includes('fm-dock-watcher-badge')).length,
      0,
      'legacy fm-dock-watcher-badge class is no longer rendered on Dock folder',
    )
    eq(
      findNodes(folderTile, (n) => n.props && String(n.props.className || '').includes('fm-folder-toaster-dot')).length,
      0,
      'Dock folder watcher pill does not render a colored dot',
    )
    eq(
      findNodes(folderTile, (n) => n.props && String(n.props.className || '').includes('fm-workspace-folder')).length,
      0,
      'non-workspace-root Dock folder stays normal yellow folder without fm-workspace-folder',
    )
    folderTile.props.onDrop({ preventDefault() {}, stopPropagation() {}, ctrlKey: false })
    eq(
      movedToDockFolder,
      'D:\\WS-A\\Inbox',
      'dropping file onto Dock folder moves file into that folder via drag.dropInto',
    )
    eq(pinnedPaths, null, 'dropping onto Dock folder does NOT accidentally pin file to Dock')

    // During drag, Dock header morphs into pin drop slot cleanly!
    const pinBar = findNodes(railTree, (n) => n.props && n.props['data-fm-dock-pin-drop'] === '1')[0]
    ok('Dock header morphs into pin drop slot during external drag', Boolean(pinBar))
    pinBar.props.onDrop({ preventDefault() {}, stopPropagation() {} })
    eq(pinnedPaths, ['D:\\WS-A\\report.pdf'], 'dropping onto Dock header pin slot pins file to Dock')

    // Dock workspace-root folder turns blue (.fm-workspace-folder) & file-panel EntryItem badge has no colored dot
    const wsDockMod = createToasterRail({
      h,
      React,
      getState: () => ({
        wmTheme: 'solid',
        info: { toaster: true },
        workspaces: [{ id: 'ws-a', path: 'D:\\WS-A', title: 'WS-A' }],
        toaster: {
          toasters: unifiedMix,
          placements: { byWorkspace: {}, railPrefs: { columns: 1, side: 'right', collapsed: false, splitRatio: 0.55 } },
          activeSummary: { byToaster: {} },
          dock: {
            global: [],
            workspace: [{ id: 'd-ws-root', path: 'D:\\WS-A', name: 'WS-A', dir: true, exists: true }],
            byWorkspace: {
              'd:/ws-a': [{ id: 'd-ws-root', path: 'D:\\WS-A', name: 'WS-A', dir: true, exists: true }],
            },
            workspaceKey: 'd:/ws-a',
          },
        },
      }),
      patch: () => {},
      drag: mockDrag,
      icons: { paintChipIcon: () => {} },
      toasterClient: {
        resolveWorkspaceKey: () => 'd:/ws-a',
        resolveDockKey: () => 'd:/ws-a',
        refresh: () => Promise.resolve(),
        dockOp: () => Promise.resolve({ ok: true }),
        openDockedItem: () => {},
        openFolderWatchersMenu: () => {},
        handleOutputs: () => {},
        openPopover: () => {},
      },
    })
    const wsDockTree = wsDockMod.ToasterRail({ win: { id: 'w1', path: 'D:\\WS-A' } })
    const wsRootTile = findNodes(wsDockTree, (n) => n.props && n.props['data-fm-dock-item'] === 'd-ws-root')[0]
    ok(
      'Dock workspace-root folder renders blue fm-workspace-folder glyph',
      findNodes(
        wsRootTile,
        (n) =>
          n.props &&
          String(n.props.className || '').includes('fm-workspace-folder') &&
          n.props['data-fm-workspace-root'] === '1',
      ).length === 1 &&
        findNodes(wsRootTile, (n) => n.props && String(n.props.className || '').includes('fm-workspace-folder-glyph'))
          .length === 1,
    )

    const watchedEntryState = {
      info: { toaster: true },
      workspaces: [{ id: 'ws-a', path: 'D:\\WS-A', title: 'WS-A' }],
      toaster: {
        toasters: unifiedMix,
        activeSummary: { byToaster: {} },
      },
    }
    const { EntryItem } = createEntryItem({
      h,
      getState: () => watchedEntryState,
      patch: () => {},
      icons: { attachIcon: () => {} },
      glyphFor: (target) => (target && target.dir ? '📁' : '📄'),
      selection: {},
      drag: {},
      mutations: {},
    })
    const entryTree = EntryItem({
      entry: { name: 'Inbox', path: 'D:\\WS-A\\Inbox', dir: true },
      onSelect: () => {},
      onOpen: () => {},
      onMenu: () => {},
    })
    ok(
      'File panel folder watch badge renders pill without colored dot',
      findNodes(entryTree, (n) => n.props && String(n.props.className || '').includes('fm-folder-toaster-badges'))
        .length === 1 &&
        findNodes(entryTree, (n) => n.props && String(n.props.className || '').includes('fm-folder-toaster-pill'))
          .length === 1 &&
        findNodes(entryTree, (n) => n.props && String(n.props.className || '').includes('fm-folder-toaster-dot'))
          .length === 0,
    )

    // Desktop grid unified blue workspace-root glyph + watcher badge pills via shared helper + aligned CSS
    const deskSharedState = {
      info: { desktop: 'D:\\Desk', drives: [], toaster: true, workspaceManager: false, balance: false },
      desktop: {
        path: 'D:\\Desk',
        entries: [
          { name: 'WS-Root', path: 'D:\\Desk\\WS-Root', dir: true },
          { name: 'Inbox', path: 'D:\\Desk\\Inbox', dir: true },
          { name: 'WS-Watched', path: 'D:\\Desk\\WS-Watched', dir: true },
        ],
      },
      desktopSelection: [],
      selection: [],
      workspaces: [
        { id: 'ws-desk-1', path: 'D:\\Desk\\WS-Root', title: 'WS-Root' },
        { id: 'ws-desk-2', path: 'D:\\Desk\\WS-Watched', title: 'WS-Watched' },
      ],
      toaster: {
        toasters: [
          {
            id: 't-desk',
            name: 'DeskWatcher',
            icon: '🍞',
            color: '#38bdf8',
            watchRoutes: [
              { id: 'r-desk-1', folderPath: 'D:\\Desk\\Inbox', enabled: true },
              { id: 'r-desk-2', folderPath: 'D:\\Desk\\WS-Watched', enabled: true },
            ],
          },
        ],
        activeSummary: { byToaster: {} },
      },
      windows: [],
      toasts: [],
    }
    const deskWorkspaceFolders = createWorkspaceFolders({ getState: () => deskSharedState })
    const deskEntryItem = createEntryItem({
      h,
      getState: () => deskSharedState,
      patch: () => {},
      icons: { attachIcon: () => {} },
      glyphFor: (target) => (target && target.dir ? '📁' : '📄'),
      selection: { getSelection: () => [], getAnchor: () => null },
      drag: { over: () => {}, leave: () => {}, dropInto: () => {} },
      mutations: {},
      workspaceFolders: deskWorkspaceFolders,
      onFolderWatchBadgeClick: () => {},
      onDropToasterOnFolder: () => {},
    })
    const deskFake = makeFakeReact(deskSharedState)
    const deskMod = createDesktop({
      h,
      React: deskFake.React,
      getState: () => deskSharedState,
      useStore: () => deskSharedState,
      patch: () => {},
      setTip: () => {},
      rpc: async () => ({}),
      t: (k) => k,
      baseName: (p) =>
        String(p || '')
          .split(/[\\/]/)
          .pop(),
      formatSize: String,
      SHARED_CSS,
      DESKTOP_CSS,
      TOAST_CSS,
      DROP_CSS: '',
      WALLPAPERS: 3,
      isWindowOpen: () => false,
      openWindow: () => {},
      bringToFront: () => {},
      focusDesktop: () => {},
      clearSelection: () => {},
      selection: { getSelection: () => [], getAnchor: () => null },
      clipboard: {},
      mutations: {},
      marquee: { start: () => {} },
      drag: {
        over: () => {},
        leave: () => {},
        dropInto: () => {},
        isToasterDragging: () => false,
        isEmpty: () => true,
      },
      menus: { openEntry: () => {}, blankMenuItems: () => [], entryMenuItems: () => [] },
      entryItem: deskEntryItem,
      workspacePanel: { WorkspacePanel: () => null },
    })
    const deskTree = deskMod.Desktop()
    const deskGrid = findNodes(deskTree, (n) => n.props && n.props.className === 'fm-grid')[0]
    ok('Desktop renders .fm-grid with 3 folder tiles', Boolean(deskGrid) && deskGrid.children.length === 3)
    const deskWsTile = findNodes(deskGrid, (n) => n.props && n.props['data-fm-flip-key'] === 'D:\\Desk\\WS-Root')[0]
    ok(
      'Desktop workspace-root folder renders blue fm-workspace-folder glyph',
      findNodes(
        deskWsTile,
        (n) =>
          n.props &&
          String(n.props.className || '').includes('fm-workspace-folder') &&
          n.props['data-fm-workspace-root'] === '1',
      ).length === 1 &&
        findNodes(deskWsTile, (n) => n.props && String(n.props.className || '').includes('fm-workspace-folder-glyph'))
          .length === 1,
    )
    const deskWatchedTile = findNodes(
      deskGrid,
      (n) => n.props && n.props['data-fm-flip-key'] === 'D:\\Desk\\WS-Watched',
    )[0]
    ok(
      'Desktop watched workspace folder renders both blue glyph and watcher badge pills',
      findNodes(
        deskWatchedTile,
        (n) =>
          n.props &&
          String(n.props.className || '').includes('fm-workspace-folder') &&
          String(n.props.className || '').includes('fm-glyph-watched'),
      ).length === 1 &&
        findNodes(
          deskWatchedTile,
          (n) => n.props && String(n.props.className || '').includes('fm-folder-toaster-badges'),
        ).length === 1 &&
        findNodes(deskWatchedTile, (n) => n.props && String(n.props.className || '').includes('fm-folder-toaster-pill'))
          .length === 1,
    )
    const directSharedGlyph = renderWatchedFolderGlyph({
      h,
      entry: { name: 'WS-Watched', path: 'D:\\Desk\\WS-Watched', dir: true },
      workspaceFolders: deskWorkspaceFolders,
      watchers: folderWatchersForPath(deskSharedState.toaster.toasters, 'D:\\Desk\\WS-Watched'),
      summaryMap: {},
      onWatchClick: () => {},
    })
    ok(
      'Shared renderWatchedFolderGlyph produces unified .fm-glyph, blue workspace SVG, and watcher badge pills',
      Boolean(directSharedGlyph) &&
        String(directSharedGlyph.props.className || '').includes('fm-workspace-folder') &&
        String(directSharedGlyph.props.className || '').includes('fm-glyph-watched') &&
        findNodes(
          directSharedGlyph,
          (n) => n.props && String(n.props.className || '').includes('fm-folder-toaster-badges'),
        ).length === 1,
    )
    ok(
      'SHARED_CSS aligns desktop .fm-grid .fm-glyph and file panel .fm-glyph flex centering + relative anchor with Dock',
      SHARED_CSS.includes(
        '.fm-grid .fm-glyph,.fm-win-body:not(.fm-win-body-list) .fm-glyph{position:relative;display:inline-flex;align-items:center;justify-content:center}',
      ),
    )

    // Desktop mount syncs workspaces + watched folders render BOTH blue glyph and watcher badges together
    const mountEffects = []
    let syncedState = Object.assign({}, deskSharedState, {
      workspaces: [],
    })
    const syncWorkspaceFolders = createWorkspaceFolders({ getState: () => syncedState })
    const syncEntryItem = createEntryItem({
      h,
      getState: () => syncedState,
      patch: () => {},
      icons: { attachIcon: () => {} },
      glyphFor: (target) => (target && target.dir ? '📁' : '📄'),
      selection: { getSelection: () => [], getAnchor: () => null },
      drag: { over: () => {}, leave: () => {}, dropInto: () => {} },
      mutations: {},
      workspaceFolders: syncWorkspaceFolders,
      onFolderWatchBadgeClick: () => {},
      onDropToasterOnFolder: () => {},
    })
    const deskSyncReact = Object.assign({}, deskFake.React, {
      useEffect: (fn) => mountEffects.push(fn),
    })
    let activateSyncCount = 0
    const deskSyncMod = createDesktop({
      h,
      React: deskSyncReact,
      getState: () => syncedState,
      useStore: () => syncedState,
      patch: () => {},
      setTip: () => {},
      rpc: async () => ({}),
      t: (k) => k,
      baseName: (p) =>
        String(p || '')
          .split(/[\\/]/)
          .pop(),
      formatSize: String,
      SHARED_CSS,
      DESKTOP_CSS,
      TOAST_CSS,
      DROP_CSS: '',
      WALLPAPERS: 3,
      isWindowOpen: () => false,
      openWindow: () => {},
      bringToFront: () => {},
      focusDesktop: () => {},
      clearSelection: () => {},
      selection: { getSelection: () => [], getAnchor: () => null },
      clipboard: {},
      mutations: {},
      marquee: { start: () => {} },
      drag: {
        over: () => {},
        leave: () => {},
        dropInto: () => {},
        isToasterDragging: () => false,
        isEmpty: () => true,
      },
      menus: { openEntry: () => {}, blankMenuItems: () => [], entryMenuItems: () => [] },
      entryItem: syncEntryItem,
      workspacePanel: { WorkspacePanel: () => null },
      onDesktopActivate: () => {
        activateSyncCount += 1
        syncedState = Object.assign({}, syncedState, {
          workspaces: [{ id: 'ws-inbox', path: 'D:\\Desk\\Inbox', title: 'Inbox' }],
        })
      },
    })
    const beforeSyncTree = deskSyncMod.Desktop()
    const inboxBefore = findNodes(
      beforeSyncTree,
      (n) => n.props && n.props['data-fm-flip-key'] === 'D:\\Desk\\Inbox',
    )[0]
    ok(
      'Before workspace sync, watched desktop folder shows badge without blue workspace class',
      findNodes(inboxBefore, (n) => n.props && String(n.props.className || '').includes('fm-folder-toaster-badges'))
        .length === 1 &&
        findNodes(inboxBefore, (n) => n.props && String(n.props.className || '').includes('fm-workspace-folder'))
          .length === 0,
    )
    for (const eff of mountEffects) eff()
    eq(activateSyncCount, 1, 'Desktop mount effect invokes onDesktopActivate')
    const afterSyncTree = deskSyncMod.Desktop()
    const inboxAfter = findNodes(afterSyncTree, (n) => n.props && n.props['data-fm-flip-key'] === 'D:\\Desk\\Inbox')[0]
    ok(
      'After workspace sync, Desktop watched folder displays BOTH blue workspace glyph and watcher badges',
      findNodes(
        inboxAfter,
        (n) =>
          n.props &&
          String(n.props.className || '').includes('fm-workspace-folder') &&
          String(n.props.className || '').includes('fm-glyph-watched') &&
          n.props['data-fm-workspace-root'] === '1',
      ).length === 1 &&
        findNodes(inboxAfter, (n) => n.props && String(n.props.className || '').includes('fm-workspace-folder-glyph'))
          .length === 1 &&
        findNodes(inboxAfter, (n) => n.props && String(n.props.className || '').includes('fm-folder-toaster-badges'))
          .length === 1,
    )

    // polling.startSync periodically calls loadWorkspaces when supplied (self-scheduling setTimeout)
    const origSetTimeout = globalThis.setTimeout
    const origClearTimeout = globalThis.clearTimeout
    const timeoutCallbacks = []
    let clearedCount = 0
    globalThis.setTimeout = (fn) => {
      timeoutCallbacks.push(fn)
      return timeoutCallbacks.length
    }
    globalThis.clearTimeout = () => {
      clearedCount += 1
    }
    try {
      let pollSessCalls = 0
      let pollWsCalls = 0
      const syncPollingMod = createPolling({
        getState: () => ({ active: true, windows: [] }),
        rpc: async () => ({}),
        windowById: () => null,
        patchWindow: () => {},
        patchWindowAi: () => {},
        applyEvent: () => {},
        applyFrame: () => {},
        createConversation: () => ({}),
        convCache: new Map(),
        syncSessionOptions: async () => {},
        scrollFlowToEnd: () => {},
        loadSessions: async () => {
          pollSessCalls += 1
        },
        loadWorkspaces: async () => {
          pollWsCalls += 1
        },
        describeError: String,
      })
      syncPollingMod.startSync()
      timeoutCallbacks.shift()()
      for (let k = 0; k < 6; k += 1) await Promise.resolve()
      timeoutCallbacks.shift()()
      for (let k = 0; k < 6; k += 1) await Promise.resolve()
      eq(pollSessCalls, 2, 'polling.startSync refreshes sessions every tick')
      eq(pollWsCalls, 1, 'polling.startSync refreshes workspaces every 2nd tick')
      syncPollingMod.dispose()
      ok('polling.dispose clears startSync timer cleanly', clearedCount >= 1)
    } finally {
      globalThis.setTimeout = origSetTimeout
      globalThis.clearTimeout = origClearTimeout
    }
  }

  // 7e. EntryItem folder badge, WatchBindDialog, Topbar fromTopbar=true, Desktop Markdown Toast & CSS
  {
    const { h, React } = makeFakeReact()
    let tbPopPayload = null
    const tbMod = createToasterTopbar({
      h,
      React,
      getState: () => ({
        info: { toaster: true },
        toaster: { toasters: unifiedMix, activeSummary: { byToaster: {} } },
      }),
      patch: () => {},
      drag: { isEmpty: () => true, isToasterDragging: () => false, subscribeToasterDrag: () => () => {} },
      toasterClient: {
        handleOutputs: () => Promise.resolve(),
        openPopover: (p) => {
          tbPopPayload = p
        },
      },
      focusedWindow: () => ({ id: 'w1', path: 'D:\\WS-A' }),
    })
    const tbTree = tbMod.ToasterTopbar({ enabled: true })
    const cap0 = findNodes(tbTree, (n) => n.props && n.props['data-fm-toaster-capsule'])[0]
    cap0.props.onClick({
      stopPropagation() {},
      currentTarget: { getBoundingClientRect: () => ({ left: 500, right: 600, top: 0, bottom: 32 }) },
    })
    eq(tbPopPayload && tbPopPayload.fromTopbar, true, 'clicking topbar capsule opens popover with fromTopbar=true')

    const dialogs = createDialogComponents({ h, React, patch: () => {}, t: (k) => k, clipboard: {} })
    const dlgTree = dialogs.DialogHost({
      dialog: {
        kind: 'toaster-watch-bind',
        sourceName: '论文总结',
        folderPath: dirInbox,
        initialOutputMode: 'store',
        initialStoreDir: '{{parent_dir}}/输出',
        onSubmit: async () => ({ ok: true }),
      },
    })
    eq(
      findNodes(dlgTree, (n) => n.props && n.props['data-fm-watch-mode'] === 'incremental').length,
      1,
      'watch-bind dialog renders incremental button',
    )
    ok('watch-bind dialog offers path placeholder chips', flattenText(dlgTree).includes('上级文件夹'))

    const toastMdView = createMarkdownView({
      h,
      React,
      highlighter: { highlightCode: async () => null, lastHighlightError: () => '' },
    })
    const toastMdProvider = createMarkdownProvider({ h, view: toastMdView })
    const desktopSnapshot = {
      info: { toaster: true, workspaceManager: false, balance: false, drives: [] },
      desktop: { path: 'D:\\Desktop', entries: [] },
      windows: [],
      workspaces: [],
      toasts: [
        {
          id: 't1',
          title: '🍞 通知',
          text: '完成 **分析** [查看](https://example.com)',
          markdown: true,
          level: 'info',
        },
      ],
      wallpaperConfig: { kind: 'preset', preset: 0, customId: '', dim: 0 },
    }
    const deskMod = createDesktop({
      h,
      React,
      useStore: () => desktopSnapshot,
      getState: () => desktopSnapshot,
      patch: () => {},
      trace: () => {},
      boot: () => {},
      t: (k) => k,
      textCommands: {},
      menus: { openDesktopMenu: () => {} },
      WALLPAPERS: [''],
      SHARED_CSS: '',
      DESKTOP_CSS: '',
      TOAST_CSS: '',
      DROP_CSS: '',
      toggleDebug: () => {},
      cycleWallpaper: () => {},
      closeDesktop: () => {},
      openTrashWindow: () => {},
      openWindow: () => {},
      marquee: { start: () => {} },
      drag: { isEmpty: () => true, isToasterDragging: () => false, hideTip: () => {}, dropInto: () => {} },
      mutations: {},
      selection: { getSelection: () => [] },
      entryItem: { EntryItem: () => null },
      windowFrame: { WindowFrame: () => null },
      workspacePanel: {},
      workspaceManager: {},
      toggleWorkspaceManager: () => {},
      toggleWorkspaceManagerTheme: () => {},
      uiDialogs: { ContextMenu: () => null, DialogHost: () => null },
      getMarkdownProvider: () => toastMdProvider,
    })
    const deskTree = deskMod.Desktop({})
    eq(
      findNodes(deskTree, (n) => n.props && n.props['data-fm-toast-md'] === '1').length,
      1,
      'Desktop toast renders Markdown body',
    )
    toastMdView.dispose()

    ok(
      'DESKTOP_CSS includes wizard, floating window, scroll box, route, path filter, and dock overhaul styles',
      DESKTOP_CSS.includes('.fm-toaster-wiz-card{') &&
        DESKTOP_CSS.includes('.fm-toaster-float-win{') &&
        DESKTOP_CSS.includes('.fm-toaster-scroll-box{') &&
        DESKTOP_CSS.includes('.fm-toaster-scope-bar{') &&
        DESKTOP_CSS.includes('.fm-head-drop-slot{') &&
        !DESKTOP_CSS.includes('.fm-dock-pin-dot{') &&
        DESKTOP_CSS.includes('.fm-dock-sort-btn{') &&
        TOAST_CSS.includes('z-index:9680'),
    )
  }

  // -------------------------------------------------------------------------
  // 8. Follow-Up Polish & Safety:
  //    8a. Draggable Non-Modal Floating Windows (Settings & Wizard)
  //    8b. Strict File-vs-Notification Display Isolation (Popover, Manager, activeSummary)
  //    8c. Watched-Folder Manual Drop Loop Vulnerability Protection + Self-Echo Shield
  // -------------------------------------------------------------------------
  {
    // 8a. Non-modal floating windows (NO backdrop, aria-modal=false, drag handle & resize grip)
    const { h: hW, React: ReactW } = makeFakeReact({ 0: 4 })
    const wizFloatMod = createToasterWizard({
      h: hW,
      React: ReactW,
      getState: () => ({ wmTheme: 'solid', toaster: { testRun: null } }),
      toasterClient: {
        cleanupTestRun: () => Promise.resolve({ ok: true }),
        startTestRun: () => Promise.resolve({ ok: true }),
        saveToaster: () => Promise.resolve({ ok: true }),
        closeWizard: () => {},
        previewOutput: () => {},
      },
      drag: { isEmpty: () => true, getSelection: () => [] },
    })
    const wizFloatTree = wizFloatMod.ToasterWizardModal({ modal: { open: true, workspaceKey: 'd:/ws-a' } })
    eq(wizFloatTree.props['data-fm-toaster-floating'], '1', 'wizard renders as floating window')
    eq(
      wizFloatTree.props['aria-modal'],
      'false',
      'wizard is non-modal (aria-modal=false) so background windows stay interactive',
    )
    eq(
      findNodes(wizFloatTree, (n) => n.props && String(n.props.className || '').includes('fm-dialog-backdrop')).length,
      0,
      'wizard has NO blocking modal backdrop',
    )
    eq(
      findNodes(wizFloatTree, (n) => n.props && n.props['data-fm-float-drag-handle'] === '1').length,
      1,
      'wizard header is a pointer drag handle',
    )
    eq(
      findNodes(wizFloatTree, (n) => n.props && n.props.className === 'fm-toaster-float-resize').length,
      1,
      'wizard has corner resize handle',
    )

    const { h: hM, React: ReactM } = makeFakeReact()
    const mgrFloatMod = createToasterManager({
      h: hM,
      React: ReactM,
      getState: () => ({
        toaster: {
          toasters: unifiedMix,
          placements: { byWorkspace: { 'd:/ws-a': ['t2'] }, railPrefs: { columns: 1, side: 'right' } },
          activeSummary: { byToaster: {} },
          batches: sampleBatches,
          notifications: [],
        },
      }),
      toasterClient: {
        closeManager: () => {},
        openWizard: () => {},
        cleanupTestRun: () => Promise.resolve(),
        updatePlacement: () => {},
        watchOp: () => Promise.resolve({ ok: true }),
        saveToaster: () => Promise.resolve({ ok: true }),
        removeToasterWithConfirm: () => {},
      },
    })
    const mgrFloatTree = mgrFloatMod.ToasterManagerModal({
      modal: { open: true, selectedId: 't1', workspaceKey: 'd:/ws-a' },
    })
    eq(mgrFloatTree.props['data-fm-toaster-floating'], '1', 'manager renders as floating window')
    eq(mgrFloatTree.props['aria-modal'], 'false', 'manager is non-modal (aria-modal=false)')
    eq(
      findNodes(mgrFloatTree, (n) => n.props && String(n.props.className || '').includes('fm-dialog-backdrop')).length,
      0,
      'manager has NO blocking modal backdrop',
    )
    eq(
      findNodes(mgrFloatTree, (n) => n.props && n.props['data-fm-float-drag-handle'] === '1').length,
      1,
      'manager header is a pointer drag handle',
    )
    eq(
      findNodes(mgrFloatTree, (n) => n.props && n.props.className === 'fm-toaster-float-resize').length,
      1,
      'manager has corner resize handle',
    )
  }

  // 8b. Strict File-vs-Notification Display Isolation
  {
    const fileOnlyToaster = {
      id: 'iso-file',
      name: '仅文件机',
      inputMode: 'file',
      deliveryMode: 'file',
      outputMode: 'tray',
      watchRoutes: [],
    }
    const notifOnlyToaster = {
      id: 'iso-notif',
      name: '仅通知机',
      inputMode: 'file',
      deliveryMode: 'notification',
      outputMode: 'tray',
      watchRoutes: [],
    }
    const hybridToaster = {
      id: 'iso-hybrid',
      name: '混合机',
      inputMode: 'file',
      deliveryMode: 'hybrid',
      outputMode: 'tray',
      watchRoutes: [],
    }
    const isoBatches = [
      {
        id: 'ib-f',
        toasterId: 'iso-file',
        workspacePath: 'D:\\WS-A',
        jobs: [
          {
            id: 'ij-f',
            status: 'done',
            outputs: [
              { id: 'io-f', name: 'f.summary.md', path: '/tmp/f.md', size: 100, status: 'tray', createdAt: 1000 },
            ],
          },
        ],
      },
      {
        id: 'ib-n',
        toasterId: 'iso-notif',
        workspacePath: 'D:\\WS-A',
        jobs: [
          {
            id: 'ij-n',
            status: 'done',
            outputs: [
              { id: 'io-n', name: 'n.summary.md', path: '/tmp/n.md', size: 100, status: 'tray', createdAt: 1000 },
            ],
          },
        ],
      },
      {
        id: 'ib-h',
        toasterId: 'iso-hybrid',
        workspacePath: 'D:\\WS-A',
        jobs: [
          {
            id: 'ij-h',
            status: 'done',
            outputs: [
              { id: 'io-h', name: 'h.summary.md', path: '/tmp/h.md', size: 100, status: 'tray', createdAt: 1000 },
            ],
          },
        ],
      },
    ]
    const isoNotifs = [
      { id: 'in-f', toasterId: 'iso-file', title: '残留通知', body: '不应该显示', createdAt: 1000 },
      { id: 'in-n', toasterId: 'iso-notif', title: '正常通知', body: '应当显示', createdAt: 1000 },
      { id: 'in-h', toasterId: 'iso-hybrid', title: '混合通知', body: '应当显示', createdAt: 1000 },
    ]

    const { h, React } = makeFakeReact()
    const popIsoMod = createToasterPopover({
      h,
      React,
      getState: () => ({ globalNativePending: [], toaster: { promotedSessions: {} } }),
      toasterClient: {
        runEventToaster: () => {},
        control: () => {},
        watchOp: () => {},
        handleOutputs: () => {},
        openManager: () => {},
      },
    })

    // Popover: file-only never shows notification tab or list
    const filePop = popIsoMod.ToasterPopover({
      toaster: fileOnlyToaster,
      summary: { status: 'done' },
      batches: isoBatches,
      notifications: isoNotifs,
      onClose: () => {},
    })
    eq(filePop.props['data-fm-toaster-tab'], 'outputs', 'file-only popover locks to outputs tab')
    eq(
      findNodes(filePop, (n) => n.props && n.props['data-fm-toaster-pop-tabs'] === '1').length,
      0,
      'file-only popover hides tab switcher even if notifications exist',
    )
    eq(
      findNodes(filePop, (n) => n.props && n.props['data-fm-toaster-notifs'] === '1').length,
      0,
      'file-only popover never renders notifications list',
    )

    // Popover: notification-only never shows tray outputs or tab switcher
    const notifPop = popIsoMod.ToasterPopover({
      toaster: notifOnlyToaster,
      summary: { status: 'done' },
      batches: isoBatches,
      notifications: isoNotifs,
      onClose: () => {},
    })
    eq(notifPop.props['data-fm-toaster-tab'], 'notifications', 'notification-only popover locks to notifications tab')
    eq(
      findNodes(notifPop, (n) => n.props && n.props['data-fm-toaster-pop-tabs'] === '1').length,
      0,
      'notification-only popover hides tab switcher even if tray outputs exist',
    )
    eq(
      findNodes(notifPop, (n) => n.props && n.props['data-fm-toaster-notifs'] === '1').length,
      1,
      'notification-only popover renders notifications stream',
    )
    eq(
      findNodes(notifPop, (n) => n.props && n.props['data-fm-toaster-toolbar'] === '1').length,
      0,
      'notification-only popover never renders tray file toolbar',
    )

    // Popover: hybrid shows both via tab switcher
    const hybridPop = popIsoMod.ToasterPopover({
      toaster: hybridToaster,
      summary: { status: 'done' },
      batches: isoBatches,
      notifications: isoNotifs,
      onClose: () => {},
    })
    eq(
      findNodes(hybridPop, (n) => n.props && n.props['data-fm-toaster-pop-tabs'] === '1').length,
      1,
      'hybrid popover renders dual outputs/notifications switcher',
    )

    // Manager: Tab 2 & Tab 1 respect strict file-vs-notification isolation
    const makeIsoMgr = (selectedId, tab) => {
      const { h: h2, React: R2 } = makeFakeReact()
      const mod = createToasterManager({
        h: h2,
        React: R2,
        getState: () => ({
          toaster: {
            toasters: [fileOnlyToaster, notifOnlyToaster, hybridToaster],
            placements: { byWorkspace: {}, railPrefs: { columns: 1, side: 'right' } },
            activeSummary: { byToaster: {} },
            batches: isoBatches,
            notifications: isoNotifs,
          },
        }),
        toasterClient: {
          closeManager: () => {},
          openWizard: () => {},
          cleanupTestRun: () => Promise.resolve(),
          updatePlacement: () => {},
          watchOp: () => Promise.resolve({ ok: true }),
          saveToaster: () => Promise.resolve({ ok: true }),
          removeToasterWithConfirm: () => {},
        },
      })
      return mod.ToasterManagerModal({ modal: { open: true, selectedId, tab, workspaceKey: 'd:/ws-a' } })
    }

    const mgrFileConfig = makeIsoMgr('iso-file', 'config')
    eq(
      findNodes(mgrFileConfig, (n) => n.props && n.props['data-fm-mgr-output-sec'] === '1').length,
      1,
      'file-only manager renders output folder section',
    )
    eq(
      findNodes(mgrFileConfig, (n) => n.props && n.props['data-fm-mgr-tab'] === 'notifications').length,
      0,
      'file-only manager hides notifications tab',
    )
    eq(
      findNodes(mgrFileConfig, (n) => n.props && n.props['data-fm-mgr-notif-section'] === '1').length,
      0,
      'file-only manager hides notifications section',
    )

    const mgrNotifTab = makeIsoMgr('iso-notif', 'notifications')
    eq(
      findNodes(mgrNotifTab, (n) => n.props && n.props['data-fm-mgr-notif-section'] === '1').length,
      1,
      'notification-only manager notifications tab renders notifications section',
    )
    eq(
      findNodes(mgrNotifTab, (n) => n.props && n.props['data-fm-mgr-output-sec'] === '1').length,
      0,
      'notification-only manager notifications tab hides output folder section',
    )

    const mgrNotifConfig = makeIsoMgr('iso-notif', 'config')
    eq(
      findNodes(mgrNotifConfig, (n) => n.props && n.props['data-fm-mgr-output-sec'] === '1').length,
      0,
      'notification-only manager config hides file output folder section',
    )

    const mgrHybridConfig = makeIsoMgr('iso-hybrid', 'config')
    eq(
      findNodes(mgrHybridConfig, (n) => n.props && n.props['data-fm-mgr-output-sec'] === '1').length,
      1,
      'hybrid manager config renders output folder section',
    )
    eq(
      findNodes(mgrHybridConfig, (n) => n.props && n.props['data-fm-mgr-tab'] === 'notifications').length,
      1,
      'hybrid manager exposes notifications tab',
    )
    const mgrHybridNotif = makeIsoMgr('iso-hybrid', 'notifications')
    eq(
      findNodes(mgrHybridNotif, (n) => n.props && n.props['data-fm-mgr-notif-section'] === '1').length,
      1,
      'hybrid manager notifications tab renders notifications section',
    )
  }

  // 8c. Watched-Folder Manual Drop Loop Vulnerability Protection (Static + Live Service + Self-Echo)
  {
    const loopRoot = path.join(tempRoot, 'loop-guard')
    const dirWatchInbox = path.join(loopRoot, 'WatchInbox')
    const dirWatchB = path.join(loopRoot, 'WatchB')
    const dirSafeOut = path.join(loopRoot, 'SafeOut')
    const dirNormal = path.join(loopRoot, 'Normal')
    fs.mkdirSync(dirWatchInbox, { recursive: true })
    fs.mkdirSync(dirWatchB, { recursive: true })
    fs.mkdirSync(dirSafeOut, { recursive: true })
    fs.mkdirSync(dirNormal, { recursive: true })
    const watchedDoc = path.join(dirWatchInbox, 'note.md')
    const normalDoc = path.join(dirNormal, 'plain.md')
    fs.writeFileSync(watchedDoc, '# Watched Note', 'utf8')
    fs.writeFileSync(normalDoc, '# Normal Note', 'utf8')

    // Static unit checks on validateManualDropLoop
    const watchedToasterA = {
      id: 'wt-a',
      name: '监听机A',
      outputMode: 'tray',
      watchRoutes: [
        { id: 'r-in', folderPath: dirWatchInbox, outputMode: 'store', storeDir: dirSafeOut, enabled: true },
      ],
    }
    const sameDirDropper = {
      id: 'td-same',
      name: '同目录输出机',
      outputMode: 'same-dir',
      watchRoutes: [],
    }
    const parentStoreDropper = {
      id: 'td-parent',
      name: '上级目录收纳机',
      outputMode: 'store',
      storeDir: '{{parent_dir}}',
      watchRoutes: [],
    }
    const trayDropper = {
      id: 'td-tray',
      name: '托盘安全机',
      outputMode: 'tray',
      watchRoutes: [],
    }
    const crossCycleWatchB = {
      id: 'wt-b',
      name: '反向路由机B',
      outputMode: 'tray',
      watchRoutes: [{ id: 'r-b', folderPath: dirWatchB, outputMode: 'store', storeDir: dirWatchInbox, enabled: true }],
    }
    const writesIntoWatchB = {
      id: 'td-to-b',
      name: '写回B机',
      outputMode: 'store',
      storeDir: dirWatchB,
      watchRoutes: [],
    }
    const selfWatchDropper = {
      id: 'td-self',
      name: '自监听收纳机',
      outputMode: 'store',
      storeDir: dirWatchInbox,
      watchRoutes: [{ id: 'r-self', folderPath: dirWatchInbox, outputMode: 'tray', enabled: true }],
    }

    const rSame = validateManualDropLoop({
      toaster: sameDirDropper,
      toasters: [watchedToasterA, sameDirDropper],
      rawPaths: [dirWatchInbox],
      items: [{ path: watchedDoc, folderPath: dirWatchInbox, folderName: 'WatchInbox' }],
      folderGroups: [{ folderPath: dirWatchInbox, folderName: 'WatchInbox' }],
      workspacePath: loopRoot,
    })
    eq(rSame.ok, false, 'dropping watched folder onto same-dir toaster is blocked')
    eq(rSame.code, 'MANUAL_DROP_WATCH_LOOP', 'same-dir watched folder drop returns MANUAL_DROP_WATCH_LOOP')

    const rParent = validateManualDropLoop({
      toaster: parentStoreDropper,
      toasters: [watchedToasterA, parentStoreDropper],
      rawPaths: [dirWatchInbox],
      items: [{ path: watchedDoc, folderPath: dirWatchInbox, folderName: 'WatchInbox' }],
      folderGroups: [{ folderPath: dirWatchInbox, folderName: 'WatchInbox' }],
      workspacePath: loopRoot,
    })
    eq(
      rParent.ok,
      false,
      'dropping watched folder onto {{parent_dir}} store toaster (parent + folderName collision!) is blocked',
    )
    eq(rParent.code, 'MANUAL_DROP_WATCH_LOOP', 'parent_dir + folderName collision returns MANUAL_DROP_WATCH_LOOP')

    const rCross = validateManualDropLoop({
      toaster: writesIntoWatchB,
      toasters: [watchedToasterA, crossCycleWatchB, writesIntoWatchB],
      rawPaths: [dirWatchInbox],
      items: [{ path: watchedDoc, folderPath: dirWatchInbox, folderName: 'WatchInbox' }],
      folderGroups: [{ folderPath: dirWatchInbox, folderName: 'WatchInbox' }],
      workspacePath: loopRoot,
    })
    eq(rCross.ok, false, 'dropping watched folder onto toaster writing to WatchB -> WatchInbox cycle is blocked')
    eq(rCross.code, 'MANUAL_DROP_WATCH_LOOP', 'multi-hop watched folder cycle returns MANUAL_DROP_WATCH_LOOP')

    const rSelf = validateManualDropLoop({
      toaster: selfWatchDropper,
      toasters: [selfWatchDropper],
      rawPaths: [normalDoc],
      items: [{ path: normalDoc }],
      workspacePath: loopRoot,
    })
    eq(rSelf.ok, false, 'dropping any file onto toaster whose storeDir is its own watched folder is blocked')
    eq(
      rSelf.code,
      'MANUAL_DROP_SELF_WATCH_TARGET',
      'self-watched manual storeDir returns MANUAL_DROP_SELF_WATCH_TARGET',
    )

    const rTray = validateManualDropLoop({
      toaster: trayDropper,
      toasters: [watchedToasterA, trayDropper],
      rawPaths: [dirWatchInbox],
      items: [{ path: watchedDoc, folderPath: dirWatchInbox, folderName: 'WatchInbox' }],
      folderGroups: [{ folderPath: dirWatchInbox, folderName: 'WatchInbox' }],
      workspacePath: loopRoot,
    })
    eq(rTray.ok, true, 'dropping watched folder onto tray toaster is allowed (no loop risk)')

    // Live ToasterService: inspectDrop & enqueue both enforce loop guard + deliveryMode unreadTotal isolation
    const loopSvc = createToasterService({
      dataDir: path.join(tempRoot, 'data-loop-guard'),
      modelController: mockModelController,
      sessionController: mockSc,
      llm: mockLlm,
      trash,
      isActive: () => true,
      autoStartBackground: false,
    })
    await loopSvc.start()
    const svcWatched = (
      await loopSvc.saveToaster({
        op: 'upsert',
        toaster: { name: '服务监听机', engine: 'llm', outputMode: 'tray' },
      })
    ).toaster
    const bindLoop = await loopSvc.handleWatch({
      op: 'bind',
      toasterId: svcWatched.id,
      folderPath: dirWatchInbox,
      workspacePath: loopRoot,
      outputMode: 'store',
      storeDir: dirSafeOut,
    })
    eq(bindLoop.ok, true, 'live watch route bound for loop guard test')

    const svcLoopTarget = (
      await loopSvc.saveToaster({
        op: 'upsert',
        toaster: { name: '危险回写机', engine: 'llm', outputMode: 'store', storeDir: '{{source_dir}}' },
      })
    ).toaster
    const inspectBlocked = await loopSvc.inspectDrop({
      toasterId: svcLoopTarget.id,
      paths: [dirWatchInbox],
      workspacePath: loopRoot,
    })
    eq(inspectBlocked.ok, false, 'live inspectDrop rejects watched folder drop with loop risk')
    eq(inspectBlocked.code, 'MANUAL_DROP_WATCH_LOOP', 'live inspectDrop returns MANUAL_DROP_WATCH_LOOP')

    const enqueueBlocked = await loopSvc.enqueue({
      toasterId: svcLoopTarget.id,
      paths: [dirWatchInbox],
      workspacePath: loopRoot,
    })
    eq(enqueueBlocked.ok, false, 'live enqueue rejects watched folder drop with loop risk')
    eq(enqueueBlocked.code, 'MANUAL_DROP_WATCH_LOOP', 'live enqueue returns MANUAL_DROP_WATCH_LOOP')
    eq((await loopSvc.getState({ workspacePath: loopRoot })).batches.length, 0, 'blocked loop drop creates 0 batches')

    // Live activeSummary unreadTotal strictly respects deliveryMode
    const svcFileOnly = (
      await loopSvc.saveToaster({
        op: 'upsert',
        toaster: { name: '统计文件机', engine: 'llm', deliveryMode: 'file', outputMode: 'tray' },
      })
    ).toaster
    const enqOk = await loopSvc.enqueue({
      toasterId: svcFileOnly.id,
      paths: [normalDoc],
      workspacePath: loopRoot,
    })
    eq(enqOk.ok, true, 'safe tray drop succeeds')
    await waitUntil(async () => (await loopSvc.getState({ workspacePath: loopRoot })).activeSummary.totalActive === 0)
    const stSum = await loopSvc.getState({ workspacePath: loopRoot })
    eq(stSum.activeSummary.byToaster[svcFileOnly.id].unreadTotal, 1, 'file-only activeSummary counts tray output')
    eq(
      stSum.activeSummary.byToaster[svcFileOnly.id].unreadNotifications,
      0,
      'file-only activeSummary has 0 notifications',
    )
    loopSvc.dispose()
  }

  // -------------------------------------------------------------------------
  // 9. Settings UX Polish: Vertical Scroll CSS, Collapsed Color Button,
  //    Unified Display Folders Manager, Auto-Store Toggle Switch,
  //    Clear Path Explanations & Native Folder Picker Wiring
  // -------------------------------------------------------------------------
  {
    // 9a. Path explanations demystify legacy bare `Toaster/` and placeholders
    const legacyExplain = explainStorePath('Toaster/论文总结', { workspacePath: 'D:\\workspace' })
    eq(legacyExplain.kind, 'relative', 'legacy bare Toaster/ classified as relative')
    ok(
      'legacy bare Toaster/ explicitly names 当前工作区根目录',
      legacyExplain.summary.includes('当前工作区根目录') &&
        legacyExplain.preview.includes('D:\\workspace\\Toaster\\论文总结'),
    )
    const fixedExplain = explainStorePath('D:\\Archive\\Summaries')
    eq(fixedExplain.kind, 'fixed', 'absolute path classified as fixed')
    eq(fixedExplain.preview, 'D:\\Archive\\Summaries', 'fixed path preview preserves exact directory')

    // 9b. Native Windows picker helper script + initial path normalization
    const pickerScript = buildWindowsPickerScript({ title: '选择收纳目标文件夹', initialPath: tempRoot, dryRun: true })
    ok(
      'Windows picker script uses modern IFileOpenDialog FOS_PICKFOLDERS',
      pickerScript.includes('DshNativeFolderPicker'),
    )
    eq(
      normalizeInitialDirectory('{{workspace_dir}}/Toaster'),
      '',
      'template placeholder does not pass raw braces to OS picker',
    )
    eq(
      normalizeInitialDirectory(tempRoot),
      path.resolve(tempRoot),
      'existing directory normalizes cleanly for OS picker',
    )

    // 9c. Manager UI: collapsed color button, unified display folders with per-folder unplace,
    //     auto-store switch, clear storage path explainer & native browse buttons
    const placementCalls = []
    const pickCalls = []
    const { h, React } = makeFakeReact()
    const polishMgr = createToasterManager({
      h,
      React,
      getState: () => ({
        workspaces: [{ path: 'D:\\Projects\\Alpha' }, { path: 'D:\\Projects\\Beta' }],
        toaster: {
          toasters: [
            {
              id: 't-ux',
              name: '论文总结',
              icon: '📄',
              color: '#f59e0b',
              inputMode: 'file',
              deliveryMode: 'file',
              outputMode: 'tray',
              storeDir: 'Toaster/论文总结',
              pinned: false,
              topbarPinned: false,
              watchRoutes: [],
            },
          ],
          placements: {
            byWorkspace: {
              'd:/projects/alpha': ['t-ux'],
              'd:/projects/beta': ['t-ux'],
            },
            railPrefs: { columns: 1, side: 'right' },
          },
          activeSummary: { byToaster: {} },
          batches: [],
          notifications: [],
        },
      }),
      focusedWindow: () => ({ id: 'w1', path: 'D:\\Projects\\Alpha' }),
      toasterClient: {
        closeManager: () => {},
        openWizard: () => {},
        cleanupTestRun: () => Promise.resolve(),
        resolveWorkspacePath: (w) => (w && w.path) || '',
        updatePlacement: (payload) => {
          placementCalls.push(payload)
          return Promise.resolve({ ok: true })
        },
        pickDirectory: async (opts) => {
          pickCalls.push(opts)
          return { ok: true, cancelled: false, path: 'D:\\Picked\\CustomFolder' }
        },
        watchOp: () => Promise.resolve({ ok: true }),
        saveToaster: () => Promise.resolve({ ok: true }),
        removeToasterWithConfirm: () => {},
      },
    })
    const tree = polishMgr.ToasterManagerModal({
      modal: { open: true, selectedId: 't-ux', workspaceKey: 'd:/projects/alpha' },
    })

    // 1) Scroll container exists & CSS prevents flex-shrink squishing
    eq(
      findNodes(tree, (n) => n.props && n.props['data-fm-mgr-scroll'] === '1').length,
      1,
      'manager right scroll container mounts',
    )
    ok(
      'DESKTOP_CSS prevents flex children from squishing inside right scroll & wizard body',
      DESKTOP_CSS.includes('.fm-toaster-mgr-right-scroll>*{flex:0 0 auto;') &&
        DESKTOP_CSS.includes('.fm-toaster-mgr-section-stack>*{flex:0 0 auto;') &&
        DESKTOP_CSS.includes('.fm-toaster-mgr-list>*{flex:0 0 auto}') &&
        DESKTOP_CSS.includes('.fm-toaster-switch{') &&
        DESKTOP_CSS.includes('.fm-toaster-color-trigger{') &&
        DESKTOP_CSS.includes('.fm-toaster-browse-btn{'),
    )

    // 2) Custom color collapsed into button by default
    const colorBtn = findNodes(tree, (n) => n.props && n.props['data-fm-mgr-color-btn'] === '1')[0]
    ok(
      'color picker is collapsed into a single button by default',
      Boolean(colorBtn && colorBtn.props['aria-expanded'] === 'false'),
    )
    eq(
      findNodes(tree, (n) => n.props && n.props['data-fm-mgr-color-popover'] === '1').length,
      0,
      'color palette popover is hidden until button clicked',
    )

    // 3) v4 removes Display Positions section & per-workspace checkboxes; ★/📌 live on sidebar rows
    eq(flattenText(tree).includes('当前工作区侧栏'), false, 'old per-workspace checkbox removed from manager')
    eq(
      findNodes(tree, (n) => n.props && n.props['data-fm-mgr-display-sec'] === '1').length,
      0,
      'v4 manager removes display folders section in favor of sidebar ★/📌',
    )
    const starBtn = findNodes(tree, (n) => n.props && n.props['data-fm-mgr-star'] === 't-ux')[0]
    const pinBtn = findNodes(tree, (n) => n.props && n.props['data-fm-mgr-pin'] === 't-ux')[0]
    ok('sidebar row has ★ rail-pin and 📌 topbar-pin buttons', Boolean(starBtn && pinBtn))
    starBtn.props.onClick({ stopPropagation: () => {} })
    pinBtn.props.onClick({ stopPropagation: () => {} })
    eq(placementCalls[0], { op: 'pinRail', toasterId: 't-ux' }, 'clicking ★ invokes pinRail via updatePlacement')
    eq(placementCalls[1], { op: 'pinTopbar', toasterId: 't-ux' }, 'clicking 📌 invokes pinTopbar via updatePlacement')

    // 4) Unified Output Folder section: tactile clickable path button + 更改目录… native folder picker
    const openOutBtn = findNodes(tree, (n) => n.props && n.props['data-fm-mgr-open-output'] === '1')[0]
    ok('output folder section renders clickable path button', Boolean(openOutBtn))
    const browseOutBtn = findNodes(tree, (n) => n.props && n.props['data-fm-mgr-browse-output'] === '1')[0]
    ok('output folder section renders native 更改目录… browse button', Boolean(browseOutBtn))
    browseOutBtn.props.onClick()
    await waitUntil(() => pickCalls.length >= 1)
    eq(pickCalls.length, 1, 'clicking 更改目录… invokes native pickDirectory')
  }

  // -------------------------------------------------------------------------
  // 10. Unified Nested Internal Workspace Tree & Disposable Session Cleanup
  // -------------------------------------------------------------------------
  {
    const intDataDir = path.join(tempRoot, 'data-internal-ws')
    const intWsDir = path.join(tempRoot, 'ws-internal-test')
    fs.mkdirSync(intWsDir, { recursive: true })
    const doc1 = path.join(intWsDir, 'a.md')
    const doc2 = path.join(intWsDir, 'b.md')
    fs.writeFileSync(doc1, '# Doc A', 'utf8')
    fs.writeFileSync(doc2, '# Doc B', 'utf8')

    // 10a. Settings schema default & sanitization
    eq(DEFAULT_SETTINGS.ai.showInternalWorkspaces, false, 'showInternalWorkspaces defaults to false')
    eq(sanitizeSettings({}).ai.showInternalWorkspaces, false, 'sanitized default keeps internal workspaces hidden')
    eq(
      sanitizeSettings({ ai: { showInternalWorkspaces: true } }).ai.showInternalWorkspaces,
      true,
      'showInternalWorkspaces persists true cleanly',
    )

    // Mock DSH workspaceRegistry + workspaceController + sessionTrash
    const createdWorkspaces = []
    const attachedLog = []
    const detachedLog = []
    const archivedLog = []
    const unpinnedLog = []
    const deletedLog = []
    const liveSessions = new Map() // sid -> { sessionId, cwd, running }

    const mockRegistry = {
      list() {
        return createdWorkspaces
      },
      async resolveByPath(p) {
        const norm = path.resolve(p).toLowerCase()
        return createdWorkspaces.find((w) => path.resolve(w.path).toLowerCase() === norm) || null
      },
      async create(p, title) {
        const id = `ws-int-${createdWorkspaces.length + 1}`
        const entity = {
          id,
          workspaceId: id,
          path: path.resolve(p),
          title: title || path.basename(p),
          sessionIds: [],
          async attachSession(sid) {
            if (!this.sessionIds.includes(sid)) this.sessionIds.push(sid)
            attachedLog.push({ wsId: id, title: this.title, sid })
          },
          async detachSession(sid) {
            this.sessionIds = this.sessionIds.filter((x) => x !== sid)
            detachedLog.push({ wsId: id, sid })
          },
        }
        createdWorkspaces.push(entity)
        return entity
      },
    }
    const mockWc = {
      async archiveSession({ sessionId }) {
        archivedLog.push(sessionId)
        return { archivedSessionIds: archivedLog.slice() }
      },
      async unpinSession({ sessionId }) {
        unpinnedLog.push(sessionId)
        return { pinnedSessionIds: [] }
      },
    }
    const intTrash = createSessionTrash({
      dataDir: intDataDir,
      workspaceRegistry: () => mockRegistry,
      workspaceController: () => mockWc,
    })

    let nextIntSid = 1
    let failFirstHostList = true
    const agentSc = {
      async create(req) {
        // Strictly enforce real DSH Host contract: workspaceId OR cwd, NEVER both!
        if (req && req.workspaceId && req.cwd) {
          throw new Error('session.create accepts workspaceId or cwd, not both')
        }
        const sid = `int-sess-${nextIntSid++}`
        const wsHit = req && req.workspaceId ? createdWorkspaces.find((w) => w.id === req.workspaceId) : null
        const resolvedCwd = (req && req.cwd) || (wsHit ? wsHit.path : '')
        liveSessions.set(sid, {
          sessionId: sid,
          cwd: resolvedCwd,
          workspaceId: (req && req.workspaceId) || null,
          running: false,
        })
        return { sessionId: sid }
      },
      async list() {
        if (failFirstHostList) {
          failFirstHostList = false
          throw new Error('sessionController booting')
        }
        return { items: Array.from(liveSessions.values()) }
      },
      async prompt({ sessionId, content }) {
        const text = String((content && content[0] && content[0].text) || '')
        const sess = liveSessions.get(sessionId)
        if (text.includes('SILENT_AGENT_RUN')) {
          if (sess) sess.reply = NO_UPDATE_TOKEN
          return { ok: true }
        }
        const outMatch = text.match(/输出目录[：:]\s*`?([^`）\r\n]+?)`?(?=[）\r\n]|$)/)
        const targetOutDir =
          (outMatch && outMatch[1] && outMatch[1].trim()) || (sess && sess.cwd ? path.join(sess.cwd, 'out') : '')
        if (targetOutDir) {
          fs.mkdirSync(targetOutDir, { recursive: true })
          fs.writeFileSync(path.join(targetOutDir, 'result.summary.md'), '# Agent Result\n', 'utf8')
        }
        if (sess) sess.reply = '已完成分析总结。'
        return { ok: true }
      },
      async state({ sessionId }) {
        return { running: false, pendingInput: null, exists: liveSessions.has(sessionId) }
      },
      async events({ address, sessionId }) {
        const sid = (address && address.sessionId) || sessionId
        const rec = liveSessions.get(sid) || {}
        return {
          records: [
            {
              seq: 2,
              event: {
                type: 'assistant/message',
                seq: 2,
                data: { message: { role: 'assistant', content: [{ type: 'text', text: rec.reply || 'ok' }] } },
              },
            },
          ],
        }
      },
      async cancel() {},
      async rename() {},
    }

    // Seed a historical legacy session under `<DATA_DIR>/toaster-runs/legacy-job-1` BEFORE starting service
    const legacyDir = path.join(legacyToasterRunsDir(intDataDir), 'legacy-job-1')
    fs.mkdirSync(legacyDir, { recursive: true })
    fs.writeFileSync(path.join(legacyDir, 'junk.txt'), 'temp', 'utf8')
    liveSessions.set('legacy-unpromoted-1', { sessionId: 'legacy-unpromoted-1', cwd: legacyDir, running: false })
    liveSessions.set('formal-promoted-target', { sessionId: 'formal-promoted-target', cwd: intWsDir, running: false })

    // Seed a pre-existing legacy batch + notification referencing `legacy-unpromoted-1`, plus a formal promoted target
    const preStore = createToasterStore({ dataDir: intDataDir })
    const legacyTrayOut = path.join(intDataDir, 'toaster', 'staging', 'b-leg', 'legacy-job-1', 'out', 'keep-me.md')
    fs.mkdirSync(path.dirname(legacyTrayOut), { recursive: true })
    fs.writeFileSync(legacyTrayOut, '# Keep this output file!', 'utf8')
    await preStore.writeBatches({
      batches: [
        {
          id: 'b-leg',
          toasterId: 'preset-paper-summary',
          workspacePath: intWsDir,
          jobs: [
            {
              id: 'legacy-job-1',
              status: 'done',
              sessionId: 'legacy-unpromoted-1',
              outputs: [{ id: 'out-leg-1', name: 'keep-me.md', path: legacyTrayOut, size: 24, status: 'tray' }],
            },
          ],
        },
      ],
      notifications: [
        {
          id: 'n-leg-1',
          toasterId: 'preset-paper-summary',
          title: '旧通知保留正文',
          body: '保留通知内容',
          sessionId: 'legacy-unpromoted-1',
          createdAt: 1000,
        },
      ],
      seenByToaster: {},
      promotedSessions: {
        'old-promoted-src': {
          originalSessionId: 'old-promoted-src',
          targetSessionId: 'formal-promoted-target',
          workspacePath: intWsDir,
          promotedAt: 900,
        },
      },
    })

    const intMgr = createInternalWorkspaceManager({
      dataDir: intDataDir,
      workspaceRegistry: () => mockRegistry,
      workspaceController: () => mockWc,
      sessionController: () => agentSc,
      // No native sessionPersistence.delete -> tests archive + purged-sessions fallback!
      sessionPersistence: () => ({}),
      markPurged: (ids) => intTrash.markPurged(ids),
    })

    // 10b. Supervisor Chat creates new sessions inside nested `internal-workspace/supervisor`
    const supStore = createSupervisorStore({ dataDir: intDataDir })
    const supSvc = createSupervisorChatService({
      dataDir: intDataDir,
      store: supStore,
      internalWorkspaces: intMgr,
      sessionController: () => agentSc,
    })
    const ensuredSup = await supSvc.ensureChatSession()
    ok('supervisor chat creates session inside nested internal-workspace/supervisor', Boolean(ensuredSup.sessionId))
    ok(
      'root parent internal workspace registered BEFORE child supervisor workspace',
      createdWorkspaces.length >= 2 &&
        createdWorkspaces[0].path === internalWorkspaceRootDir(intDataDir) &&
        createdWorkspaces[1].path === internalChildDir(intDataDir, 'supervisor'),
    )
    ok(
      'supervisor session is attached to AI 总管 child workspace',
      attachedLog.some((a) => a.title === 'AI 总管' && a.sid === ensuredSup.sessionId),
    )
    ok(
      'isAnyInternalPath hides entire nested internal workspace tree + legacy dirs',
      isAnyInternalPath(internalWorkspaceRootDir(intDataDir), intDataDir) &&
        isAnyInternalPath(internalChildDir(intDataDir, 'supervisor'), intDataDir) &&
        isAnyInternalPath(internalChildDir(intDataDir, 'toaster'), intDataDir) &&
        isAnyInternalPath(internalChildDir(intDataDir, 'temp'), intDataDir) &&
        isAnyInternalPath(legacyDir, intDataDir),
    )
    ok(
      'isAnySupervisorPath matches both new supervisor child workspace and legacy supervisor-router',
      isAnySupervisorPath(internalChildDir(intDataDir, 'supervisor'), intDataDir) &&
        isAnySupervisorPath(path.join(intDataDir, 'supervisor-router'), intDataDir),
    )

    // 10c. Start ToasterService -> runs ONE-TIME legacy sweep on `toaster-runs/*`
    const intToasterSvc = createToasterService({
      dataDir: intDataDir,
      internalWorkspaces: intMgr,
      sessionController: () => agentSc,
      workspaceRegistry: () => mockRegistry,
      trash,
      isSessionHidden: (sid) => intTrash.isHidden(sid),
      isActive: () => true,
      autoStartBackground: false,
    })
    await intToasterSvc.start()
    // First host list failed on cold start -> trigger getState() which retries sweep automatically!
    await intToasterSvc.getState({ workspacePath: intWsDir })
    await waitUntil(() => archivedLog.includes('legacy-unpromoted-1'))

    ok(
      'one-time legacy sweep retries after cold start and pulls orphan legacy session into 临时与试运行 before archiving',
      archivedLog.includes('legacy-unpromoted-1') &&
        attachedLog.some((a) => a.title === '临时与试运行' && a.sid === 'legacy-unpromoted-1'),
    )
    eq(intTrash.isHidden('legacy-unpromoted-1'), true, 'swept legacy session marked purged in purged-sessions')
    eq(intTrash.list().entries.length, 0, 'disposable cleanup NEVER pollutes Recycle Bin')
    eq(detachedLog.length, 0, 'archive fallback does NOT detach session back into 无工作区')
    eq(fs.existsSync(legacyDir), false, 'legacy toaster-runs/<jobId> directory physically deleted')
    eq(fs.existsSync(legacyTrayOut), true, 'legacy tray output file preserved intact during session sweep')
    eq(intTrash.isHidden('formal-promoted-target'), false, 'formal promoted target session is NEVER touched')
    const stAfterLegacy = await intToasterSvc.getState({ workspacePath: intWsDir })
    eq(stAfterLegacy.notifications.length, 1, 'legacy notification text preserved')
    eq(stAfterLegacy.notifications[0].sessionId, null, 'cleaned legacy notification clears stale sessionId ref')

    // 10d. Hybrid toaster (v4): attaches to 面包机 child workspace & archives for keep-3 troubleshooting while preserving output file & notification!
    const tHybrid = (
      await intToasterSvc.saveToaster({
        op: 'upsert',
        toaster: { name: '混合引用机', engine: 'agent', deliveryMode: 'hybrid' },
      })
    ).toaster
    const beforeHybSid = nextIntSid
    await intToasterSvc.enqueue({ toasterId: tHybrid.id, paths: [doc1], workspacePath: intWsDir })
    await waitUntil(
      async () => (await intToasterSvc.getState({ workspacePath: intWsDir })).activeSummary.totalActive === 0,
    )
    const hybSid = `int-sess-${beforeHybSid}`
    const stHyb = await intToasterSvc.getState({ workspacePath: intWsDir })
    const hybBatch = stHyb.batches.find((b) => b.toasterId === tHybrid.id)
    const hybOutPath = hybBatch.jobs[0].outputs[0].path
    const hybNotif = stHyb.notifications.find((n) => n.toasterId === tHybrid.id)
    ok(
      'new toaster agent job attaches to nested 面包机 child workspace',
      attachedLog.some((a) => a.title === '面包机' && a.sid === hybSid),
    )
    eq(
      await waitUntil(() => archivedLog.includes(hybSid)),
      true,
      'v4 hybrid session is archived upon completion for keep-3 troubleshooting',
    )
    eq(intTrash.isHidden(hybSid), false, '1st recent toaster session retained (keep-3 troubleshooting policy)')
    ok('hybrid output file preserved directly on disk after session archive', fs.existsSync(hybOutPath))
    ok('hybrid notification preserved after session archive', Boolean(hybNotif && hybNotif.body))

    // 10e. Auto-store pure file toaster -> archived & retained as 2nd of keep-3!
    const tAutoStore = (
      await intToasterSvc.saveToaster({
        op: 'upsert',
        toaster: {
          name: '自动收纳机',
          engine: 'agent',
          deliveryMode: 'file',
          outputMode: 'store',
          storeDir: path.join(intWsDir, 'AutoOut'),
        },
      })
    ).toaster
    const beforeAutoSid = nextIntSid
    await intToasterSvc.enqueue({ toasterId: tAutoStore.id, paths: [doc2], workspacePath: intWsDir })
    await waitUntil(
      async () => (await intToasterSvc.getState({ workspacePath: intWsDir })).activeSummary.totalActive === 0,
    )
    const autoSid = `int-sess-${beforeAutoSid}`
    eq(
      await waitUntil(() => archivedLog.includes(autoSid)),
      true,
      'pure auto-store session is archived upon job completion',
    )
    eq(intTrash.isHidden(autoSid), false, '2nd recent toaster session retained (keep-3 troubleshooting policy)')

    // 10f. Silent [NO_UPDATE] event agent run -> archived & retained as 3rd of keep-3!
    const tSilentEv = (
      await intToasterSvc.saveToaster({
        op: 'upsert',
        toaster: {
          name: '静默巡检机',
          engine: 'agent',
          inputMode: 'event',
          deliveryMode: 'notification',
          prompt: 'SILENT_AGENT_RUN',
        },
      })
    ).toaster
    const beforeSilentSid = nextIntSid
    await intToasterSvc.control({ op: 'runEvent', toasterId: tSilentEv.id, workspacePath: intWsDir })
    await waitUntil(
      async () => (await intToasterSvc.getState({ workspacePath: intWsDir })).activeSummary.totalActive === 0,
    )
    const silentSid = `int-sess-${beforeSilentSid}`
    eq(
      await waitUntil(() => archivedLog.includes(silentSid)),
      true,
      'silent [NO_UPDATE] agent session archived upon completion',
    )
    eq(intTrash.isHidden(silentSid), false, '3rd recent toaster session retained (keep-3 troubleshooting policy)')

    // 10g. Ephemeral test run attaches to nested 临时与试运行 child workspace & cleans on testRunCleanup!
    const beforeTestSid = nextIntSid
    await intToasterSvc.control({
      op: 'testRunStart',
      draftToaster: { name: '试运行机', engine: 'agent', inputMode: 'file', deliveryMode: 'file' },
      paths: [doc1],
      workspacePath: intWsDir,
    })
    await waitUntil(async () => {
      const s = await intToasterSvc.getState({ workspacePath: intWsDir })
      return Boolean(s.testRun && s.testRun.status === 'done')
    })
    const testSid = `int-sess-${beforeTestSid}`
    ok(
      'test run session attaches to nested 临时与试运行 child workspace',
      attachedLog.some((a) => a.title === '临时与试运行' && a.sid === testSid),
    )
    await intToasterSvc.control({ op: 'testRunCleanup' })
    eq(intTrash.isHidden(testSid), true, 'testRunCleanup cleans up temp test-run session')

    // 10h. 4th completed toaster agent job detaches job.sessionId, stays archived, and evicts the oldest 1st session (hybSid)!
    const tProm = (
      await intToasterSvc.saveToaster({
        op: 'upsert',
        toaster: { name: '即用即清测试机', engine: 'agent', deliveryMode: 'file' },
      })
    ).toaster
    const beforePromSid = nextIntSid
    await intToasterSvc.enqueue({ toasterId: tProm.id, paths: [doc1], workspacePath: intWsDir })
    await waitUntil(
      async () => (await intToasterSvc.getState({ workspacePath: intWsDir })).activeSummary.totalActive === 0,
    )
    const origPromSid = `int-sess-${beforePromSid}`
    const promBatch = (await intToasterSvc.getState({ workspacePath: intWsDir })).batches.find(
      (b) => b.toasterId === tProm.id,
    )
    eq(promBatch.jobs[0].sessionId, null, 'v4 completed job detaches disposable sessionId immediately')
    eq(
      await waitUntil(() => archivedLog.includes(origPromSid)),
      true,
      '4th toaster session is archived upon job completion',
    )
    eq(intTrash.isHidden(origPromSid), false, '4th newest toaster session retained within keep-3 window')
    eq(
      await waitUntil(() => intTrash.isHidden(hybSid)),
      true,
      'oldest 1st toaster session evicted & purged once keep-3 limit is exceeded',
    )

    // 10i. Native persistence.delete path + manual cleanupDisposableSessions
    const nativeDelMgr = createInternalWorkspaceManager({
      dataDir: intDataDir,
      workspaceRegistry: () => mockRegistry,
      workspaceController: () => mockWc,
      sessionController: () => agentSc,
      sessionPersistence: () => ({
        async delete(id) {
          deletedLog.push(id)
        },
      }),
      markPurged: (ids) => intTrash.markPurged(ids),
    })
    const delRes = await nativeDelMgr.disposeDisposableSession('native-del-1', { reason: 'unit-test' })
    eq(delRes.physicalDeleted, true, 'prefers native sessionPersistence.delete when available')
    ok('native delete called with session id', deletedLog.includes('native-del-1'))

    // Seed an orphaned unreferenced session under internal-workspace/toaster -> manual cleanup catches it!
    const orphanDir = path.join(internalChildDir(intDataDir, 'toaster'), 'runs', 'orphan-job-x')
    fs.mkdirSync(orphanDir, { recursive: true })
    liveSessions.set('orphan-toaster-sid', { sessionId: 'orphan-toaster-sid', cwd: orphanDir, running: false })
    const manualCleanRes = await intToasterSvc.control({ op: 'cleanupDisposableSessions' })
    eq(manualCleanRes.ok, true, 'manual cleanupDisposableSessions succeeds')
    ok('manual cleanup finds and cleans orphaned internal toaster session', manualCleanRes.cleanedCount >= 1)
    eq(intTrash.isHidden('orphan-toaster-sid'), true, 'orphaned session marked cleaned')
    eq(fs.existsSync(orphanDir), false, 'orphaned run directory physically removed')

    intToasterSvc.dispose()
  }

  console.log(`PASS toaster-s2.unit (${checks} checks)`)
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true })
}
