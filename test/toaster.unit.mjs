// Comprehensive unit tests for M9.7 Toaster & File Dock:
// - Optional component flag & disabled guard
// - Hidden isolated cwd filtering (`toaster-runs`)
// - Preset seeding, persistence, versionHash, filters, hashing, filename templating
// - Multi-watcher & DAG pipeline cycle validation
// - Agent engine (Flash auto-resolution, 5-concurrency cap, dual-channel output capture,
//   per-file vs merged single-session, pending approval detection, stop preserving outputs,
//   restart interrupted recovery)
// - Lightweight Flash LLM engine
// - Dedup ledger (`skip` vs `reprocess`), folder grouping, storage, recycle bin trash
// - File Dock pin/unpin/global/stat & Client UI state/render contracts
// Pure Node + fake React only; no browser, no network.
import { strict as assert } from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setToasterActive, toasterActive } from '../lib/toaster.js'
import { apply as applyToasterComponent } from '../lib/toaster-component.js'
import {
  DEFAULT_PAPER_TOASTER,
  computeFileContentHash,
  computeSetFingerprint,
  computeToasterVersionHash,
  createToasterStore,
  isHiddenToasterPath,
  matchesFileFilter,
  renderOutputFilename,
  toasterRunsDir,
  validatePipelineDag,
} from '../lib/toaster-store.js'
import {
  buildAgentPrompt,
  buildPromoteHandoffPrompt,
  createToasterService,
  extractFinalAssistantReply,
  extractSessionTranscriptExcerpt,
  normalizePendingInput,
} from '../lib/toaster-service.js'
import { createTrash } from '../lib/trash.js'
import {
  DOCK_REORDER_COOLDOWN_MS,
  buildPopoverModel,
  cardTintBackground,
  clampRailColumns,
  combinedDockItems,
  lookupWorkspaceBucket,
  normalizeRailSide,
  normalizeToasterKey,
  progressRingMetrics,
  railWidthForColumns,
  reorderIds,
  shouldAcceptDockSwap,
  visibleToastersForWorkspace,
} from '../src/toaster/state.js'
import { normalizeWorkspaceKey as panelNormalizeWorkspaceKey } from '../src/windows/panel-state.js'
import { DESKTOP_CSS } from '../src/ui/styles.js'
import { createToasterClient } from '../src/toaster/client.js'
import { createToasterRail } from '../src/toaster/rail.js'
import {
  buildPopoverContextMenuItems,
  buildPopoverDisplayItems,
  createToasterPopover,
  loadPopoverViewMode,
  resolveMergedSessionTarget,
  resolveSelectedOutputs,
  savePopoverViewMode,
} from '../src/toaster/popover.js'
import { createSessionTabs } from '../src/ai/session-tabs.js'
import { createDragService } from '../src/files/drag.js'
import { createDialogComponents } from '../src/ui/dialogs.js'
import { capabilitiesOf, createContextMenuRegistry } from '../src/ui/context-menu.js'
import { createMenus } from '../src/files/menus.js'

let checks = 0
function ok(label, cond) {
  checks += 1
  assert.ok(cond, label)
}
function eq(actual, expected, label) {
  checks += 1
  assert.deepEqual(actual, expected, label)
}

function makeFakeReact() {
  const h = (type, props, ...children) => ({
    type,
    props: props || {},
    children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
  })
  const React = {
    Fragment: 'Fragment',
    useState: (init) => [typeof init === 'function' ? init() : init, () => {}],
    useRef: (init) => ({ current: init }),
    useEffect: () => {},
    useLayoutEffect: () => {},
  }
  return { h, React }
}

function flattenText(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(flattenText).join(' ')
  if (typeof node === 'object') return flattenText(node.children || [])
  return ''
}

function findNodes(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) findNodes(item, pred, out)
    return out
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

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-toaster-'))
const dataDir = path.join(tempRoot, 'data')
const wsDir = path.join(tempRoot, 'workspace')
const papersDir = path.join(wsDir, 'CVPR2026')
fs.mkdirSync(papersDir, { recursive: true })

const p1 = path.join(papersDir, 'attention.pdf')
const p2 = path.join(papersDir, 'diffusion.pdf')
const p3 = path.join(wsDir, 'notes.md')
const p4 = path.join(wsDir, 'slides.pptx')
fs.writeFileSync(p1, 'Paper 1: Attention Is All You Need content', 'utf8')
fs.writeFileSync(p2, 'Paper 2: Denoising Diffusion Probabilistic Models content', 'utf8')
fs.writeFileSync(p3, '# Research Notes\nKey ideas for experiments.', 'utf8')
fs.writeFileSync(p4, 'PPTX binary placeholder bytes', 'utf8')

const FLASH_CATALOG = {
  default: { provider: 'deepseek', model: 'deepseek-chat' },
  groups: [
    {
      id: 'deepseek',
      name: 'DeepSeek',
      models: [
        {
          id: 'deepseek-reasoner',
          name: 'DeepSeek Reasoner',
          reasoning: { efforts: ['low', 'medium', 'high'], defaultEffort: 'high' },
        },
        {
          id: 'deepseek-flash',
          name: 'DeepSeek Flash',
          reasoning: { efforts: ['none', 'minimal', 'low'], defaultEffort: 'low' },
        },
      ],
    },
  ],
}

try {
  // -------------------------------------------------------------------------
  // 1. Optional component toggle
  // -------------------------------------------------------------------------
  const cleanups = []
  setToasterActive(false)
  eq(toasterActive(), false, 'toaster starts inactive when reset')
  applyToasterComponent({
    effect(fn) {
      const dispose = fn()
      if (typeof dispose === 'function') cleanups.push(dispose)
    },
  })
  eq(toasterActive(), true, 'toaster component activates flag')
  for (const d of cleanups) d()
  eq(toasterActive(), false, 'toaster component disposer resets flag')

  // Disabled service returns { ok: false, disabled: true }
  const disabledSvc = createToasterService({ dataDir, isActive: () => false })
  const disabledRes = await disabledSvc.getState()
  eq(disabledRes.ok, false, 'disabled toasterState ok=false')
  eq(disabledRes.disabled, true, 'disabled toasterState disabled=true')
  disabledSvc.dispose()

  // -------------------------------------------------------------------------
  // 2. Hidden cwd filtering (`toaster-runs`)
  // -------------------------------------------------------------------------
  const runsRoot = toasterRunsDir(dataDir)
  eq(isHiddenToasterPath(runsRoot, dataDir), true, 'exact toaster-runs root is hidden')
  eq(isHiddenToasterPath(path.join(runsRoot, 'job-123'), dataDir), true, 'nested toaster job dir is hidden')
  eq(isHiddenToasterPath(runsRoot + '-2', dataDir), false, 'sibling dir toaster-runs-2 is not hidden')
  eq(isHiddenToasterPath(wsDir, dataDir), false, 'normal workspace dir is not hidden')

  // -------------------------------------------------------------------------
  // 3. Pure helpers: filter, hashing, templating, versionHash, DAG validator
  // -------------------------------------------------------------------------
  eq(matchesFileFilter('a.pdf', 1024, { extensions: ['.pdf'] }), true, 'matching extension allowed')
  eq(matchesFileFilter('a.crdownload', 1024, { extensions: [] }), false, 'temp .crdownload always ignored')
  eq(matchesFileFilter('~$doc.docx', 1024, { extensions: ['.docx'] }), false, 'office lock file ignored')
  eq(
    matchesFileFilter('video.mp4', 1024, { extensions: [] }),
    true,
    'empty extensions accepts arbitrary formats like mp4',
  )
  eq(
    matchesFileFilter('huge.pdf', 200 * 1024 * 1024, { extensions: ['.pdf'], maxSizeMb: 50 }),
    false,
    'size limit enforced',
  )

  const h1 = await computeFileContentHash(p1)
  const h2 = await computeFileContentHash(p2)
  ok('content hash deterministic', h1 === (await computeFileContentHash(p1)))
  ok('different files produce different hashes', h1 !== h2)
  eq(computeSetFingerprint([h1, h2]), computeSetFingerprint([h2, h1]), 'merged set fingerprint is order-independent')

  const renderedName = renderOutputFilename('{{stem}}.summary.md', { stem: 'a:b*c?paper' })
  eq(renderedName, 'a_b_c_paper.summary.md', 'filename template strips illegal Windows chars')

  const v1 = computeToasterVersionHash(DEFAULT_PAPER_TOASTER)
  const v2 = computeToasterVersionHash(Object.assign({}, DEFAULT_PAPER_TOASTER, { prompt: 'Updated prompt' }))
  ok('modifying prompt changes toaster versionHash', v1 !== v2)

  // Pipeline DAG guardrails
  const dagToasters = [
    { id: 't1', name: '汇总机', outputMode: 'store', storeDir: path.join(wsDir, 'stage-b') },
    { id: 't2', name: '翻译机', outputMode: 'store', storeDir: path.join(wsDir, 'stage-c') },
    { id: 't3', name: '原地机', outputMode: 'same-dir', storeDir: '' },
    { id: 'tloop', name: '回环机', outputMode: 'store', storeDir: path.join(wsDir, 'stage-a') },
  ]
  const validChain = validatePipelineDag(dagToasters, [
    { toasterId: 't1', folderPath: path.join(wsDir, 'stage-a') },
    { toasterId: 't2', folderPath: path.join(wsDir, 'stage-b') },
  ])
  eq(validChain.ok, true, 'valid A -> B -> C automation chain passes DAG check')

  const multiSameDir = validatePipelineDag(dagToasters, [
    { toasterId: 't1', folderPath: path.join(wsDir, 'shared') },
    { toasterId: 't3', folderPath: path.join(wsDir, 'shared') },
  ])
  eq(multiSameDir.ok, false, 'multi-watcher same-dir rejected')
  eq(multiSameDir.code, 'MULTI_WATCHER_SAME_DIR', 'multi-watcher same-dir error code matches')

  const cycleRes = validatePipelineDag(dagToasters, [
    { toasterId: 't1', folderPath: path.join(wsDir, 'stage-a') },
    { toasterId: 'tloop', folderPath: path.join(wsDir, 'stage-b') },
  ])
  eq(cycleRes.ok, false, 'A -> B -> A pipeline cycle rejected')
  eq(cycleRes.code, 'PIPELINE_CYCLE', 'cycle error code matches')

  // -------------------------------------------------------------------------
  // 4. End-to-end Agent engine: Flash auto-resolve, 5 concurrency, dual-channel
  //    output, pending approval, dedup skip/reprocess, folder group & storage
  // -------------------------------------------------------------------------
  let sessionSeq = 0
  let currentRunning = 0
  let peakConcurrency = 0
  const selectedModels = []
  const createdCwds = []
  const sessionsState = new Map() // sid -> { running, pendingInput, replyText, outDir, writeFile }

  const mockSessionController = {
    async modelCatalog() {
      return FLASH_CATALOG
    },
    async create({ cwd }) {
      sessionSeq += 1
      const sid = `session-toast-${sessionSeq}`
      createdCwds.push(cwd)
      sessionsState.set(sid, { running: false, pendingInput: null, replyText: '', cwd })
      return { sessionId: sid }
    },
    async selectModel(req) {
      selectedModels.push(req)
      return { ok: true }
    },
    async prompt({ sessionId, content }) {
      const s = sessionsState.get(sessionId)
      const promptText = String((content && content[0] && content[0].text) || '')
      s.running = true
      currentRunning += 1
      if (currentRunning > peakConcurrency) peakConcurrency = currentRunning

      const outMatch = promptText.match(/目录[：:\s]*`([^`]+)`/)
      const targetOutDir = outMatch ? outMatch[1] : ''
      const isPpt = promptText.includes('slides.pptx')
      const triggerPending = promptText.includes('PENDING_TEST')

      setTimeout(() => {
        if (triggerPending) {
          s.pendingInput = { kind: 'approval', tool: 'web_search' }
          setTimeout(() => {
            s.pendingInput = null
            s.replyText = '# Pending Approved Summary\nCompleted after explicit approval.'
            s.running = false
            currentRunning = Math.max(0, currentRunning - 1)
          }, 90)
          return
        }
        if (isPpt && targetOutDir) {
          // Channel 1: Agent writes an arbitrary output file directly into outDir.
          fs.mkdirSync(targetOutDir, { recursive: true })
          fs.writeFileSync(path.join(targetOutDir, 'slides-notes.md'), '# PPT Notes\nExtracted slides.', 'utf8')
          fs.writeFileSync(path.join(targetOutDir, 'diagram.svg'), '<svg></svg>', 'utf8')
        } else {
          // Channel 2: Agent only replies with Markdown text (fallback auto-save).
          s.replyText = `# 论文总结\n\n已使用 Flash 完成深度总结。\n\n长度=${promptText.length}`
        }
        s.running = false
        currentRunning = Math.max(0, currentRunning - 1)
      }, 60)
      return { ok: true }
    },
    async state({ sessionId }) {
      const s = sessionsState.get(sessionId) || { running: false, pendingInput: null }
      return { running: s.running, pendingInput: s.pendingInput }
    },
    async events({ address, sessionId }) {
      const sid = (address && address.sessionId) || sessionId
      const s = sessionsState.get(sid) || { replyText: '' }
      if (!s.replyText) return { records: [] }
      return {
        records: [
          {
            seq: 2,
            event: {
              type: 'assistant/message',
              seq: 2,
              data: { message: { role: 'assistant', content: [{ type: 'text', text: s.replyText }] } },
            },
          },
        ],
      }
    },
    // Intentionally return synchronous void (non-Promise) to guard against
    // real Host `controller.cancel(...).catch is not a function` regression.
    cancel({ sessionId }) {
      const s = sessionsState.get(sessionId)
      if (s && s.running) {
        s.running = false
        s.pendingInput = null
        currentRunning = Math.max(0, currentRunning - 1)
      }
      return undefined
    },
  }

  const trash = createTrash(dataDir)
  const svc = createToasterService({
    dataDir,
    modelController: { catalog: () => mockSessionController.modelCatalog() },
    sessionController: mockSessionController,
    trash,
    isActive: () => true,
    pollMs: 20,
  })
  await svc.start()

  const initState = await svc.getState({ workspacePath: wsDir })
  eq(initState.ok, true, 'initial toasterState succeeds')
  eq(initState.toasters.length, 1, 'built-in paper summarizer seeded once')
  eq(initState.toasters[0].id, 'preset-paper-summary', 'default preset id is preset-paper-summary')
  eq(initState.toasters[0].pinned, true, 'paper summarizer is globally pinned out-of-the-box')

  // Drop folder CVPR2026 (2 PDFs) -> inspect + enqueue
  const inspFolder = await svc.inspectDrop({
    toasterId: 'preset-paper-summary',
    paths: [papersDir],
    workspacePath: wsDir,
  })
  eq(inspFolder.ok, true, 'inspect folder succeeds')
  eq(inspFolder.totalFiles, 2, 'folder expanded into 2 PDFs')
  eq(inspFolder.folderGroups.length, 1, '1 folder group preserved')
  eq(inspFolder.folderGroups[0].folderName, 'CVPR2026', 'folder group retains name CVPR2026')
  eq(inspFolder.duplicateCount, 0, 'fresh folder has 0 duplicates')

  const enqFolder = await svc.enqueue({
    toasterId: 'preset-paper-summary',
    items: inspFolder.items,
    folderGroups: inspFolder.folderGroups,
    workspacePath: wsDir,
    dedupAction: 'skip',
  })
  eq(enqFolder.ok, true, 'enqueue folder succeeds')
  eq(enqFolder.enqueuedJobs, 2, '2 per-file jobs enqueued')

  const folderFinished = await waitUntil(async () => {
    const st = await svc.getState({ workspacePath: wsDir })
    return st.activeSummary.totalActive === 0
  })
  eq(folderFinished, true, 'both paper jobs finished')

  ok(
    'isolated sessions created inside toaster-runs',
    createdCwds.length >= 2 && createdCwds.every((cwd) => isHiddenToasterPath(cwd, dataDir)),
  )
  ok(
    'default empty model auto-resolves to DeepSeek Flash with lowest effort',
    selectedModels.length >= 2 &&
      selectedModels[0].model === 'deepseek-flash' &&
      selectedModels[0].reasoningEffort === 'none',
  )

  const afterFolder = await svc.getState({ workspacePath: wsDir })
  eq(afterFolder.completedSeq, 1, 'completedSeq increments on batch completion for chime trigger')
  const popModel = buildPopoverModel('preset-paper-summary', afterFolder.batches)
  eq(popModel.folderGroups.length, 1, 'popover model preserves folder grouping')
  eq(popModel.folderGroups[0].outputs.length, 2, 'folder group holds both summary .md files')
  eq(popModel.looseOutputs.length, 0, 'no loose outputs when dropped as folder')

  // Channel 1 (multi-file direct write to outDir) with PPTX
  const enqPpt = await svc.enqueue({
    toasterId: 'preset-paper-summary',
    paths: [p4],
    workspacePath: wsDir,
  })
  eq(enqPpt.ok, true, 'pptx job enqueued')
  await waitUntil(async () => (await svc.getState({ workspacePath: wsDir })).activeSummary.totalActive === 0)
  const afterPpt = await svc.getState({ workspacePath: wsDir })
  const pptBatch = afterPpt.batches.find((b) => b.id === enqPpt.batch.id)
  eq(pptBatch.jobs[0].outputs.length, 2, 'Channel 1 captured both slides-notes.md and diagram.svg from outDir')

  // Dedup check: re-drop p1 (already processed) + p3 (new)
  const inspDedup = await svc.inspectDrop({
    toasterId: 'preset-paper-summary',
    paths: [p1, p3],
    workspacePath: wsDir,
  })
  eq(inspDedup.duplicateCount, 1, 'p1 detected as already processed')
  eq(inspDedup.freshCount, 1, 'p3 detected as fresh')
  const enqSkip = await svc.enqueue({
    toasterId: 'preset-paper-summary',
    items: inspDedup.items,
    folderGroups: inspDedup.folderGroups,
    workspacePath: wsDir,
    dedupAction: 'skip',
  })
  eq(enqSkip.enqueuedJobs, 1, 'dedupAction=skip enqueues only fresh p3')
  await waitUntil(async () => (await svc.getState({ workspacePath: wsDir })).activeSummary.totalActive === 0)

  // Dedup reprocess runs both
  const enqReprocess = await svc.enqueue({
    toasterId: 'preset-paper-summary',
    items: inspDedup.items,
    folderGroups: inspDedup.folderGroups,
    workspacePath: wsDir,
    dedupAction: 'reprocess',
  })
  eq(enqReprocess.enqueuedJobs, 2, 'dedupAction=reprocess enqueues all items including duplicates')
  await waitUntil(async () => (await svc.getState({ workspacePath: wsDir })).activeSummary.totalActive === 0)

  // Store folder group -> creates <wsDir>/Toaster/论文总结/CVPR2026/
  const storeRes = await svc.handleOutputs({
    op: 'store',
    toasterId: 'preset-paper-summary',
    folderGroupId: inspFolder.folderGroups[0].id,
  })
  eq(storeRes.ok, true, 'store folder group succeeds')
  eq(storeRes.stored, 2, 'stored 2 files from folder group')
  ok(
    'stored files land inside preserved CVPR2026 subfolder',
    storeRes.paths.every((p) => p.includes('CVPR2026') && fs.existsSync(p)),
  )

  // Trash one output via recycle bin (no hard delete)
  const pptOutId = pptBatch.jobs[0].outputs[0].id
  const trashRes = await svc.handleOutputs({
    op: 'trash',
    toasterId: 'preset-paper-summary',
    outputIds: [pptOutId],
  })
  eq(trashRes.ok, true, 'trash output succeeds')
  eq(trashRes.trashed, 1, '1 output moved to recycle bin')
  const trashListing = await trash.list()
  ok('trashed output exists in recycle bin', Array.isArray(trashListing.entries) && trashListing.entries.length >= 1)

  // -------------------------------------------------------------------------
  // 5. Merged single-session mode + set dedup
  // -------------------------------------------------------------------------
  const mergedCreated = await svc.saveToaster({
    op: 'upsert',
    workspacePath: wsDir,
    toaster: {
      name: '多篇综述合并机',
      icon: '📚',
      color: '#38bdf8',
      engine: 'agent',
      batchMode: 'merged',
      prompt: '合并总结所有论文：{{input_paths}}',
    },
  })
  eq(mergedCreated.ok, true, 'created merged-mode toaster')
  const mergedId = mergedCreated.toaster.id

  const enqMerged = await svc.enqueue({
    toasterId: mergedId,
    paths: [p1, p2],
    workspacePath: wsDir,
  })
  eq(enqMerged.enqueuedJobs, 1, 'merged mode creates 1 single job for 2 files')
  await waitUntil(async () => (await svc.getState({ workspacePath: wsDir })).activeSummary.totalActive === 0)

  const dupMerged = await svc.inspectDrop({
    toasterId: mergedId,
    paths: [p2, p1],
    workspacePath: wsDir,
  })
  eq(dupMerged.duplicateCount, 1, 'merged set dedup detects same file set regardless of order')

  const diffMerged = await svc.inspectDrop({
    toasterId: mergedId,
    paths: [p1, p3],
    workspacePath: wsDir,
  })
  eq(diffMerged.duplicateCount, 0, 'different file set is not flagged as duplicate')

  // -------------------------------------------------------------------------
  // 6. Per-toaster concurrency cap = 5 (enqueue 7 files)
  // -------------------------------------------------------------------------
  peakConcurrency = 0
  const batchFiles = []
  for (let i = 0; i < 7; i += 1) {
    const f = path.join(wsDir, `batch-${i}.md`)
    fs.writeFileSync(f, `Unique batch document #${i}`, 'utf8')
    batchFiles.push(f)
  }
  await svc.enqueue({
    toasterId: 'preset-paper-summary',
    paths: batchFiles,
    workspacePath: wsDir,
    dedupAction: 'reprocess',
  })
  await waitUntil(async () => (await svc.getState({ workspacePath: wsDir })).activeSummary.totalActive === 0)
  ok(`per-toaster peak concurrency <= 5 (got ${peakConcurrency})`, peakConcurrency >= 2 && peakConcurrency <= 5)

  // -------------------------------------------------------------------------
  // 7. Pending approval detection + Stop preserves finished outputs
  // -------------------------------------------------------------------------
  const pendingFile = path.join(wsDir, 'PENDING_TEST.md')
  fs.writeFileSync(pendingFile, 'trigger approval test', 'utf8')
  const pendingToaster = await svc.saveToaster({
    op: 'upsert',
    workspacePath: wsDir,
    toaster: {
      name: '审批检测机',
      engine: 'agent',
      prompt: 'PENDING_TEST {{input_path}}',
    },
  })
  let sawPendingState = false
  let sawPendingInbox = false
  await svc.enqueue({ toasterId: pendingToaster.toaster.id, paths: [pendingFile], workspacePath: wsDir })
  await waitUntil(async () => {
    const st = await svc.getState({ workspacePath: wsDir })
    const sum = st.activeSummary.byToaster[pendingToaster.toaster.id]
    if (sum && sum.status === 'pending') {
      sawPendingState = true
      const inbox = svc.pendingInboxItems()
      if (inbox.some((item) => item && item.workspaceTitle.includes('面包机'))) sawPendingInbox = true
    }
    return sum && sum.remaining === 0
  })
  eq(sawPendingState, true, 'background session pendingInput surfaces amber pending status without auto-approving')
  eq(sawPendingInbox, true, 'pending background toaster session surfaces into M9.5 pendingInboxItems')

  // Sync non-Promise `controller.cancel` stops immediately on FIRST click without throwing
  const stopTestFile = path.join(wsDir, 'PENDING_STOP_TEST.md')
  fs.writeFileSync(stopTestFile, 'stop while pending test', 'utf8')
  const stopToaster = await svc.saveToaster({
    op: 'upsert',
    workspacePath: wsDir,
    toaster: {
      name: '停止测试机',
      engine: 'agent',
      prompt: 'PENDING_TEST {{input_path}}',
    },
  })
  await svc.enqueue({ toasterId: stopToaster.toaster.id, paths: [stopTestFile], workspacePath: wsDir })
  await waitUntil(async () => {
    const st = await svc.getState({ workspacePath: wsDir })
    const sum = st.activeSummary.byToaster[stopToaster.toaster.id]
    return sum && sum.status === 'pending'
  })
  const firstStopRes = await svc.control({ op: 'stopToaster', toasterId: stopToaster.toaster.id })
  eq(firstStopRes.ok, true, 'first stopToaster click succeeds even when controller.cancel returns sync void')
  eq(firstStopRes.stopped, 1, 'first stopToaster click cancels pending job immediately')
  const afterStopState = await svc.getState({ workspacePath: wsDir })
  eq(afterStopState.activeSummary.byToaster[stopToaster.toaster.id].remaining, 0, 'no remaining jobs after first stop')

  // Side preference (`left` / `right`) persists cleanly
  const sideRes = await svc.updatePlacement({ op: 'railPrefs', side: 'left', columns: 1 }, wsDir)
  eq(sideRes.ok, true, 'railPrefs side=left saves')
  const sideState = await svc.getState({ workspacePath: wsDir })
  eq(sideState.placements.railPrefs.side, 'left', 'railPrefs side=left persisted')

  // Dock reorder persists across unified global Dock items
  const dA = path.join(wsDir, 'dock-a.md')
  const dB = path.join(wsDir, 'dock-b.md')
  fs.writeFileSync(dA, 'A', 'utf8')
  fs.writeFileSync(dB, 'B', 'utf8')
  await svc.handleDock({ op: 'pin', paths: [dA, dB], workspacePath: wsDir })
  const beforeReord = await svc.getState({ workspacePath: wsDir })
  const globalDockIds = beforeReord.dock.global.map((item) => item.id)
  const reversedIds = globalDockIds.slice().reverse()
  await svc.handleDock({ op: 'reorder', orderIds: reversedIds, workspacePath: wsDir })
  const afterReord = await svc.getState({ workspacePath: wsDir })
  eq(
    afterReord.dock.global.map((item) => item.id),
    reversedIds,
    'dock reorder persists new order',
  )
  for (const id of reversedIds) {
    await svc.handleDock({ op: 'unpin', id, scope: 'global', workspacePath: wsDir })
  }
  await svc.handleDock({ op: 'clearHistory' })

  // -------------------------------------------------------------------------
  // 8. Lightweight LLM engine using Flash
  // -------------------------------------------------------------------------
  let llmUsedModel = ''
  const llmSvc = createToasterService({
    dataDir: path.join(tempRoot, 'data-llm'),
    modelController: { catalog: () => mockSessionController.modelCatalog() },
    sessionController: mockSessionController,
    llm: {
      async *stream(req) {
        llmUsedModel = req.model || ''
        yield { type: 'text-delta', delta: '# Flash 轻量摘要\n\n核心结论已完成。' }
      },
    },
    trash,
    isActive: () => true,
  })
  await llmSvc.start()
  const llmPreset = await llmSvc.saveToaster({
    op: 'upsert',
    workspacePath: wsDir,
    toaster: {
      name: 'Flash 速读机',
      engine: 'llm',
      batchMode: 'per-file',
      prompt: '用要点总结这篇笔记',
    },
  })
  await llmSvc.enqueue({ toasterId: llmPreset.toaster.id, paths: [p3], workspacePath: wsDir })
  await waitUntil(async () => (await llmSvc.getState({ workspacePath: wsDir })).activeSummary.totalActive === 0)
  eq(llmUsedModel, 'deepseek-flash', 'lightweight LLM engine auto-selects DeepSeek Flash')
  const llmState = await llmSvc.getState({ workspacePath: wsDir })
  eq(llmState.batches[0].jobs[0].outputs.length, 1, 'lightweight LLM engine produces real .md file in staging')
  llmSvc.dispose()

  // -------------------------------------------------------------------------
  // 9. Restart interrupted recovery (never auto-runs unfinished jobs)
  // -------------------------------------------------------------------------
  const crashDataDir = path.join(tempRoot, 'data-crash')
  const crashStore = createToasterStore({ dataDir: crashDataDir })
  await crashStore.loadToasters()
  await crashStore.writeBatches({
    batches: [
      {
        id: 'batch-crash-1',
        toasterId: 'preset-paper-summary',
        toasterName: '论文总结',
        workspaceKey: '',
        workspacePath: wsDir,
        status: 'running',
        jobs: [
          {
            id: 'job-crash-1',
            batchId: 'batch-crash-1',
            toasterId: 'preset-paper-summary',
            status: 'running',
            label: 'attention.pdf',
            inputs: [{ path: p1, name: 'attention.pdf', size: 10, hash: h1 }],
            fingerprint: h1,
            outputs: [],
          },
        ],
      },
    ],
    notifications: [],
    seenByToaster: {},
  })
  const recoveredSvc = createToasterService({
    dataDir: crashDataDir,
    modelController: { catalog: () => mockSessionController.modelCatalog() },
    sessionController: mockSessionController,
    trash,
    isActive: () => true,
    pollMs: 20,
  })
  const recoveredState = await recoveredSvc.getState({ workspacePath: wsDir })
  eq(recoveredState.batches[0].jobs[0].status, 'interrupted', 'leftover running job marked interrupted on restart')
  eq(recoveredState.activeSummary.byToaster['preset-paper-summary'].interruptedJobs, 1, 'interrupted count exposed')
  const resumeRes = await recoveredSvc.control({ op: 'resumeInterrupted', toasterId: 'preset-paper-summary' })
  eq(resumeRes.resumed, 1, 'resumeInterrupted restarts 1 job')
  await waitUntil(async () => (await recoveredSvc.getState({ workspacePath: wsDir })).activeSummary.totalActive === 0)
  recoveredSvc.dispose()

  // -------------------------------------------------------------------------
  // 10. File Dock operations (unified global Pin, stat exists, unpin history)
  // -------------------------------------------------------------------------
  const pinRes = await svc.handleDock({ op: 'pin', paths: [p1, papersDir], workspacePath: wsDir })
  eq(pinRes.added, 2, 'pinned 1 file and 1 folder to unified global Dock')
  const stDock = await svc.getState({ workspacePath: wsDir })
  eq(stDock.dock.global.length, 2, 'global dock returns 2 enriched items')
  eq(stDock.dock.global[0].exists, true, 'dock item reports exists=true')
  eq(stDock.dock.global[1].dir, true, 'dock folder reports dir=true')

  const compatToggle = await svc.handleDock({ op: 'toggleGlobal', id: stDock.dock.global[0].id, workspacePath: wsDir })
  eq(compatToggle.ok, true, 'legacy toggleGlobal remains an idempotent no-op')
  eq(compatToggle.isGlobal, true, 'unified global dock always reports isGlobal=true')

  await svc.handleDock({ op: 'unpin', id: stDock.dock.global[0].id, scope: 'global', workspacePath: wsDir })
  const stAfterUnpin = await svc.getState({ workspacePath: wsDir })
  eq(stAfterUnpin.dock.global.length, 1, 'unpin removes item from global dock')
  eq(stAfterUnpin.dock.history.length, 1, 'unpin records item into recent dock history')
  eq(stAfterUnpin.dock.history[0].name, 'attention.pdf', 'unpinned item sits at front of dock history')
  ok('unpin never deletes real source file', fs.existsSync(p1))

  // -------------------------------------------------------------------------
  // 11. Client state helpers, Context Menu gating & Fake-React UI contracts
  // -------------------------------------------------------------------------
  eq(clampRailColumns(0), 1, 'columns clamps min to 1')
  eq(clampRailColumns(5), 3, 'columns clamps max to 3')
  eq(railWidthForColumns(1), 56, '1-col rail width upgraded to 56px in v5 Apple Icon Dock')
  eq(railWidthForColumns(2), 98, '2-col rail width is 98px in v5 Apple Icon Dock')
  eq(railWidthForColumns(3), 140, '3-col rail width is 140px in v5 Apple Icon Dock')
  eq(normalizeRailSide('left'), 'left', 'normalizeRailSide accepts left')
  eq(normalizeRailSide('anything'), 'right', 'normalizeRailSide defaults to right')
  eq(reorderIds(['a', 'b', 'c'], 'c', 'a'), ['c', 'a', 'b'], 'reorderIds moves item cleanly')
  ok(
    'cardTintBackground applies custom hex color to translucent background',
    cardTintBackground('#38bdf8', true).includes('56,189,248'),
  )
  const ring = progressRingMetrics({ totalInActive: 4, doneInActive: 2, running: 1 }, 14)
  eq(ring.fraction, 0.5, 'progress ring computes exact 50% fraction')

  // Drag service subscribe fires AFTER selection is populated (fixes empty Dock drop reveal)
  const dragEvents = []
  const testDrag = createDragService({
    getState: () => ({ selection: [p1], focusId: 'desktop' }),
    samePath: (a, b) => a === b,
    dirName: (p) => path.dirname(p),
    clipboard: { dropPathsOn: () => {} },
  })
  const unsubDrag = testDrag.subscribe((active) => dragEvents.push({ active, empty: testDrag.isEmpty() }))
  testDrag.startPaths({ clientX: 0, clientY: 0 }, [p1], { defaultMode: 'copy' })
  eq(dragEvents.length, 1, 'drag.subscribe notifies on drag start')
  eq(dragEvents[0], { active: true, empty: false }, 'selection is non-empty when drag subscriber runs')
  unsubDrag()
  testDrag.dispose()

  const vis = visibleToastersForWorkspace(
    [
      { id: 'a', pinned: true, archived: false },
      { id: 'b', pinned: false, archived: false },
      { id: 'c', pinned: false, archived: true },
    ],
    { byWorkspace: { '/ws': ['b', 'c'] } },
    '/ws',
  )
  eq(
    vis.pinned.map((x) => x.id),
    ['a'],
    'pinned partition contains global pinned',
  )
  eq(
    vis.workspace.map((x) => x.id),
    ['b'],
    'workspace partition excludes archived',
  )
  eq(
    combinedDockItems({ global: [{ path: 'A' }], workspace: [{ path: 'B' }, { path: 'a' }] }, false).length,
    2,
    'combinedDockItems deduplicates case-insensitively',
  )

  // Context menu gating: `固定到停放区` is nested under `file.toaster-drop` and only appears when info.toaster === true
  eq(capabilitiesOf({ toaster: true }).toaster, true, 'capabilitiesOf exposes toaster=true')
  eq(capabilitiesOf({ toaster: false }).toaster, false, 'capabilitiesOf exposes toaster=false')
  let menuState = { info: { toaster: false, preview: true, ai: true }, selection: [], clipboard: null }
  const reg = createContextMenuRegistry({ getState: () => menuState, patch: () => {} })
  const menus = createMenus({
    getState: () => menuState,
    patch: () => {},
    rpc: () => Promise.resolve({}),
    t: (k) => k,
    setTip: () => {},
    describeError: (e) => String(e),
    baseName: (p) => path.basename(p),
    dirName: (p) => path.dirname(p),
    refreshPath: () => {},
    refreshHistoryState: () => {},
    selection: { ensureSelected: () => {}, getSelection: () => [] },
    clipboard: { copySelection: () => {}, pasteInto: () => {} },
    mutations: { beginRename: () => {}, trashSelection: () => {} },
    addAiReferences: () => {},
    focusWindowInput: () => {},
    showAiPanel: () => {},
    panelDefs: [],
    windowById: () => ({ id: 'w1', path: wsDir }),
    openWindow: () => {},
    navigateWindow: () => {},
    togglePreview: () => {},
    undoLast: () => Promise.resolve(),
    redoLast: () => Promise.resolve(),
    cycleWallpaper: () => {},
    contextMenu: reg,
    onPinToDock: () => {},
  })
  const itemsDisabled = menus.entryMenuItems({ path: p1, name: 'attention.pdf', dir: false }, { id: 'w1', path: wsDir })
  ok(
    'file.toaster-drop and pin-to-dock hidden when toaster disabled',
    !itemsDisabled.some((it) => it && (it.id === 'file.pin-to-dock' || it.id === 'file.toaster-drop')),
  )
  menuState = Object.assign({}, menuState, { info: { toaster: true, preview: true, ai: true } })
  const itemsEnabled = menus.entryMenuItems({ path: p1, name: 'attention.pdf', dir: false }, { id: 'w1', path: wsDir })
  const toasterParent = itemsEnabled.find((it) => it && it.id === 'file.toaster-drop')
  ok(
    'file.pin-to-dock nested under file.toaster-drop when toaster enabled (and not top-level)',
    !itemsEnabled.some((it) => it && it.id === 'file.pin-to-dock') &&
      Boolean(
        toasterParent &&
        Array.isArray(toasterParent.children) &&
        toasterParent.children.some((c) => c && c.id === 'file.pin-to-dock'),
      ),
  )

  // Fake-React UI contract checks
  const { h, React } = makeFakeReact()
  const dialogs = createDialogComponents({ h, React, patch: () => {}, t: (k) => k, clipboard: {} })
  const dedupTree = dialogs.DialogHost({
    dialog: {
      kind: 'toaster-dedup',
      duplicateCount: 2,
      freshCount: 3,
      duplicates: [
        { name: 'a.pdf', processedAt: Date.now() },
        { name: 'b.pdf', processedAt: Date.now() },
      ],
    },
  })
  const dedupBtns = findNodes(
    dedupTree,
    (n) => n.type === 'button' && String(n.props.className || '').includes('fm-dialog-btn'),
  )
  eq(dedupBtns.length, 2, 'dedup dialog renders exact 2 action buttons (no cancel button)')
  ok('first dedup button skips N processed items', flattenText(dedupBtns[0]).includes('跳过已处理的 2 项'))
  ok('second dedup button reprocesses', flattenText(dedupBtns[1]).includes('重新处理'))

  // Empty Dock hides dock zone completely; clicking idle card opens root-level popover; custom color tints card bg
  let openedPopoverPayload = null
  const railMod = createToasterRail({
    h,
    React,
    getState: () => ({
      info: { toaster: true },
      wmTheme: 'glass',
      toaster: {
        toasters: [Object.assign({}, DEFAULT_PAPER_TOASTER, { color: '#38bdf8' })],
        placements: {
          byWorkspace: {},
          railPrefs: { columns: 1, side: 'left', collapsed: false, splitRatio: 0.62, soundMuted: false },
        },
        dock: { global: [], workspace: [] },
        batches: [],
        activeSummary: { totalActive: 0, byToaster: {} },
      },
    }),
    patch: () => {},
    drag: { isEmpty: () => true, getSelection: () => [], hideTip: () => {}, subscribe: () => () => {} },
    icons: {},
    toasterClient: {
      resolveWorkspaceKey: () => '/ws',
      refresh: () => Promise.resolve(),
      updatePlacement: () => Promise.resolve(),
      handleOutputs: () => Promise.resolve(),
      openPopover: (payload) => {
        openedPopoverPayload = payload
      },
    },
  })
  const railTreeEmpty = railMod.ToasterRail({ win: { id: 'w1', path: wsDir } })
  eq(railTreeEmpty.props['data-side'], 'left', 'rail mirrors data-side=left')
  const dockNodes = findNodes(railTreeEmpty, (n) =>
    String((n.props && n.props.className) || '').includes('fm-dock-zone'),
  )
  eq(dockNodes.length, 0, 'empty Dock renders 0 dock nodes (completely hidden)')
  const cards = findNodes(railTreeEmpty, (n) => n.props && n.props['data-toaster-card-trigger'] === '1')
  eq(cards.length, 1, '1 toaster card rendered')
  ok(
    'custom color applied to card background (not borderColor)',
    String(cards[0].props.style.background || '').includes('56,189,248') && !cards[0].props.style.borderColor,
  )
  cards[0].props.onClick({
    stopPropagation: () => {},
    currentTarget: { getBoundingClientRect: () => ({ left: 10, right: 120, top: 200, bottom: 260 }) },
  })
  eq(
    openedPopoverPayload && openedPopoverPayload.toasterId,
    'preset-paper-summary',
    'clicking idle card with 0 outputs opens root popover',
  )
  eq(openedPopoverPayload && openedPopoverPayload.side, 'left', 'popover receives left rail side alignment')

  // Dock tile renders hover close button, 2-line .fm-name truncation class, and data-fm-flip-key
  const railWithDock = createToasterRail({
    h,
    React,
    getState: () => ({
      info: { toaster: true },
      toaster: {
        toasters: [DEFAULT_PAPER_TOASTER],
        placements: {
          byWorkspace: {},
          railPrefs: { columns: 1, side: 'right', collapsed: false, splitRatio: 0.62, soundMuted: false },
        },
        dock: {
          global: [],
          workspace: [{ id: 'dock-1', path: p1, name: 'very-long-paper-filename.pdf', dir: false, exists: true }],
        },
        batches: [],
        activeSummary: { totalActive: 0, byToaster: {} },
      },
    }),
    patch: () => {},
    drag: { isEmpty: () => true, getSelection: () => [], hideTip: () => {}, subscribe: () => () => {} },
    icons: {},
    toasterClient: {
      resolveWorkspaceKey: () => '/ws',
      refresh: () => Promise.resolve(),
      updatePlacement: () => Promise.resolve(),
      handleOutputs: () => Promise.resolve(),
      dockOp: () => Promise.resolve(),
    },
  })
  const dockTree = railWithDock.ToasterRail({ win: { id: 'w1', path: wsDir } })
  const dockTiles = findNodes(
    dockTree,
    (n) => String((n.props && n.props.className) || '').includes('fm-dock-tile') && n.props['data-fm-flip-key'],
  )
  eq(dockTiles.length, 1, 'dock tile carries data-fm-flip-key for FLIP reorder animation')
  const closeBtns = findNodes(dockTree, (n) => String((n.props && n.props.className) || '').includes('fm-dock-close'))
  eq(closeBtns.length, 1, 'dock tile renders hover top-right close button')
  const nameNodes = findNodes(dockTree, (n) =>
    String((n.props && n.props.className) || '').includes('fm-dock-tile-name'),
  )
  eq(nameNodes.length, 0, 'v5 Scheme 3 icon-only 34x34 dock tile omits inline filename text (uses hover callout)')
  ok(
    'v5 icon-only dock tile retains full path tooltip & hover handler',
    typeof dockTiles[0].props.onMouseEnter === 'function',
  )

  // Popover renders inline approval section (fallback + live NativePendingCard)
  const popMod = createToasterPopover({
    h,
    React,
    getState: () => ({ globalNativePending: [] }),
    toasterClient: {
      openHostSessionFallback: () => {},
      control: () => {},
      handleOutputs: () => {},
      openManager: () => {},
    },
  })
  const popTree = popMod.ToasterPopover({
    toaster: DEFAULT_PAPER_TOASTER,
    summary: { status: 'pending', pending: 1, remaining: 1 },
    batches: [
      {
        id: 'b-pend',
        toasterId: 'preset-paper-summary',
        jobs: [
          {
            id: 'j-pend',
            status: 'pending',
            label: 'paper.pdf',
            sessionId: 'sess-pend',
            pendingInput: { kind: 'approval', toolName: 'bash' },
            outputs: [],
          },
        ],
      },
    ],
    anchorRect: { left: 400, right: 512, top: 300, bottom: 380 },
    side: 'right',
    focusPending: true,
    onClose: () => {},
  })
  ok(
    'popover renders pending approval section with host fallback action button',
    flattenText(popTree).includes('待人工审批') && flattenText(popTree).includes('在宿主中打开处理'),
  )

  // Collapsed rail renders position- and color-synced indicator light for running toaster
  const railCollapsed = createToasterRail({
    h,
    React,
    getState: () => ({
      info: { toaster: true },
      toaster: {
        toasters: [Object.assign({}, DEFAULT_PAPER_TOASTER, { color: '#38bdf8' })],
        placements: {
          byWorkspace: {},
          railPrefs: { columns: 1, side: 'right', collapsed: true, splitRatio: 0.62, soundMuted: false },
        },
        dock: { global: [], workspace: [] },
        batches: [],
        activeSummary: { totalActive: 1, byToaster: { 'preset-paper-summary': { status: 'running', remaining: 2 } } },
      },
    }),
    patch: () => {},
    drag: { isEmpty: () => true, getSelection: () => [], hideTip: () => {}, subscribe: () => () => {} },
    icons: {},
    toasterClient: {
      resolveWorkspaceKey: () => '/ws',
      refresh: () => Promise.resolve(),
      updatePlacement: () => Promise.resolve(),
      handleOutputs: () => Promise.resolve(),
    },
  })
  const collapsedTree = railCollapsed.ToasterRail({ win: { id: 'w1', path: wsDir } })
  const litLights = findNodes(collapsedTree, (n) => String((n.props && n.props.className) || '').includes('is-lit'))
  eq(litLights.length, 1, 'collapsed strip lights 1 indicator for running toaster')
  eq(
    litLights[0].props.style.background,
    '#60a5fa',
    'v4 collapsed indicator light uses shared 7-state running LED color',
  )

  // -------------------------------------------------------------------------
  // 12. Regression checks: empty pendingInput:[], reply fallback, explicit write-file prompt,
  //     Dock FLIP cooldown, cancelled session entry, and session promotion ("转正")
  // -------------------------------------------------------------------------
  eq(normalizePendingInput([]), null, 'real Host empty pendingInput:[] normalizes to null (never false pending)')
  eq(normalizePendingInput(null), null, 'null pendingInput normalizes to null')
  eq(normalizePendingInput({}), null, 'empty object pendingInput normalizes to null')
  eq(normalizePendingInput({ approvals: [], questions: [] }), null, 'empty arrays object normalizes to null')
  eq(
    normalizePendingInput(['approval']),
    { kind: 'approval', kinds: ['approval'] },
    'non-empty approval array normalizes cleanly',
  )
  eq(
    normalizePendingInput(['question']),
    { kind: 'question', kinds: ['question'] },
    'non-empty question array normalizes cleanly',
  )

  // extractFinalAssistantReply skips trailing tool-only empty assistant/message and captures earlier text
  const extractedMulti = extractFinalAssistantReply({
    records: [
      {
        event: {
          type: 'assistant/message',
          seq: 2,
          data: { message: { content: [{ type: 'text', text: '# 真实总结内容' }] } },
        },
      },
      {
        event: {
          type: 'assistant/message',
          seq: 3,
          data: { message: { content: [{ type: 'tool_use', name: 'noop' }] } },
        },
      },
    ],
  })
  eq(
    extractedMulti.text,
    '# 真实总结内容',
    'extractFinalAssistantReply skips trailing empty tool-call assistant message',
  )

  // Explicit write-file instruction in default paper prompt & custom file-output prompt
  const builtDefaultPrompt = buildAgentPrompt(DEFAULT_PAPER_TOASTER, {
    inputs: [{ originalPath: p1, stagedPath: p1, name: 'attention.pdf' }],
    outputDir: path.join(tempRoot, 'run-out'),
    defaultOutputFilename: 'attention.summary.md',
  })
  ok(
    'default paper prompt explicitly instructs writing {{output_file}}',
    builtDefaultPrompt.includes('attention.summary.md') && builtDefaultPrompt.includes('写文件工具'),
  )
  const builtCustomPrompt = buildAgentPrompt(
    Object.assign({}, DEFAULT_PAPER_TOASTER, { prompt: '请翻译这篇文章为中文。' }),
    {
      inputs: [{ originalPath: p1, stagedPath: p1, name: 'attention.pdf' }],
      outputDir: path.join(tempRoot, 'run-out-2'),
      defaultOutputFilename: 'attention.zh.md',
    },
  )
  ok(
    'custom file-output prompt receives mandatory 【输出文件要求】 contract',
    builtCustomPrompt.includes('【输出文件要求】') && builtCustomPrompt.includes('attention.zh.md'),
  )

  // End-to-end Agent job with real Host `pendingInput: []`: never enters pending & falls back to final reply cleanly
  const emptyPendingDataDir = path.join(tempRoot, 'data-empty-pending')
  let sawPendingDuringRun = false
  let pollTick = 0
  const emptyPendingController = {
    async modelCatalog() {
      return { groups: [{ id: 'deepseek', models: [{ id: 'deepseek-flash', reasoning: { efforts: ['low'] } }] }] }
    },
    async create({ cwd }) {
      return { sessionId: 'sess-empty-pending', cwd }
    },
    async selectModel() {},
    async prompt() {},
    async state() {
      pollTick += 1
      return { running: pollTick <= 1, pendingInput: [] }
    },
    async events() {
      return {
        records: [
          {
            event: {
              type: 'assistant/message',
              seq: 1,
              data: { message: { content: [{ type: 'text', text: '# 兜底捕获的正文回复' }] } },
            },
          },
        ],
      }
    },
    cancel() {},
    async rename() {},
  }
  const emptyPendingSvc = createToasterService({
    dataDir: emptyPendingDataDir,
    modelController: { catalog: () => emptyPendingController.modelCatalog() },
    sessionController: emptyPendingController,
    trash,
    isActive: () => true,
    pollMs: 15,
  })
  await emptyPendingSvc.enqueue({ toasterId: 'preset-paper-summary', paths: [p1], workspacePath: wsDir })
  await waitUntil(async () => {
    const s = await emptyPendingSvc.getState({ workspacePath: wsDir })
    const sum = s.activeSummary.byToaster['preset-paper-summary']
    if (sum && sum.pending > 0) sawPendingDuringRun = true
    return s.activeSummary.totalActive === 0
  })
  eq(sawPendingDuringRun, false, 'job with pendingInput:[] never falsely enters pending status')
  const epState = await emptyPendingSvc.getState({ workspacePath: wsDir })
  eq(epState.batches[0].jobs[0].status, 'done', 'job with pendingInput:[] completes cleanly')
  eq(epState.batches[0].jobs[0].outputs.length, 1, 'fallback reply captured into real output file')
  ok(
    'captured fallback file contains assistant reply markdown',
    fs.readFileSync(epState.batches[0].jobs[0].outputs[0].path, 'utf8').includes('兜底捕获的正文回复'),
  )

  // Plan D Session Promotion: creates a brand-new native workspace session (real cwd === wsDir)
  // and seeds it with structured summary + file context + follow-up transcript (idempotent on repeat).
  const promotedCreates = []
  const promotedPrompts = []
  let renamedSessionId = ''
  let renamedTitle = ''
  emptyPendingController.create = async (req) => {
    promotedCreates.push(req)
    return { sessionId: `sess-promoted-${promotedCreates.length}`, cwd: req.cwd }
  }
  emptyPendingController.rename = async ({ sessionId, title }) => {
    renamedSessionId = sessionId
    renamedTitle = title
  }
  emptyPendingController.prompt = async (req) => {
    promotedPrompts.push(req)
  }
  const promoteRes = await emptyPendingSvc.handleOutputs({
    op: 'promoteSession',
    sessionId: 'sess-empty-pending',
    toasterId: 'preset-paper-summary',
    label: 'attention.pdf',
    workspacePath: wsDir,
    workspaceId: 'ws-real-1',
  })
  eq(promoteRes.ok, true, 'Plan D promoteSession succeeds')
  eq(promotedCreates.length, 1, 'Plan D creates 1 new native session')
  eq(
    promotedCreates[0],
    { workspaceId: 'ws-real-1' },
    'session.create passes ONLY workspaceId when available (never both workspaceId and cwd)',
  )
  eq(promoteRes.promoted.targetSessionId, 'sess-promoted-1', 'promoted record points to new native targetSessionId')
  // Also verify fallback passes ONLY cwd when workspaceId is absent
  const promoteByCwd = await emptyPendingSvc.handleOutputs({
    op: 'promoteSession',
    sessionId: 'sess-empty-pending',
    toasterId: 'preset-paper-summary',
    label: 'attention.pdf',
    workspacePath: papersDir,
    forceNew: true,
  })
  eq(promoteByCwd.ok, true, 'promoteSession without workspaceId succeeds')
  eq(promotedCreates[1], { cwd: papersDir }, 'session.create passes ONLY cwd when workspaceId is omitted (never both)')
  // Restore original promotion mapping for idempotency check in wsDir
  await emptyPendingSvc.handleOutputs({
    op: 'promoteSession',
    sessionId: 'sess-empty-pending',
    toasterId: 'preset-paper-summary',
    label: 'attention.pdf',
    workspacePath: wsDir,
    workspaceId: 'ws-real-1',
    forceNew: true,
  })
  const createsBeforeRepeat = promotedCreates.length
  eq(renamedSessionId, 'sess-promoted-3', 'rename targets the new native workspace session')
  ok('promoteSession attempts best-effort Host session rename', renamedTitle.includes('论文总结'))
  ok('handoff context prompt seeded into new native session', promotedPrompts.length >= 1)
  const seededText = String(promotedPrompts[0].content[0].text || '')
  ok(
    'handoff prompt carries input file, output excerpt, and non-re-execute instruction',
    seededText.includes(p1) && seededText.includes('兜底捕获的正文回复') && seededText.includes('不要重新执行原任务'),
  )
  // Idempotent guard: re-promoting same session in same workspace reuses targetSessionId
  const promoteAgain = await emptyPendingSvc.handleOutputs({
    op: 'promoteSession',
    sessionId: 'sess-empty-pending',
    toasterId: 'preset-paper-summary',
    workspacePath: wsDir,
  })
  eq(promoteAgain.alreadyPromoted, true, 'repeat promoteSession reuses existing native session')
  eq(promotedCreates.length, createsBeforeRepeat, 'repeat promoteSession does not create duplicate session')

  // Transcript extraction keeps follow-up Q&A and skips initial system template prompt
  const excerpt = extractSessionTranscriptExcerpt({
    records: [
      { event: { type: 'user/message', data: { content: [{ type: 'text', text: 'LONG_TEMPLATE_PROMPT' }] } } },
      { event: { type: 'assistant/message', data: { content: [{ type: 'text', text: '初步分析了一半…' }] } } },
      { event: { type: 'user/message', data: { content: [{ type: 'text', text: '帮我补充实验细节' }] } } },
      { event: { type: 'assistant/message', data: { content: [{ type: 'text', text: '关键实验数据如下' }] } } },
    ],
  })
  ok(
    'extractSessionTranscriptExcerpt skips initial prompt and keeps follow-up & assistant progress',
    !excerpt.includes('LONG_TEMPLATE_PROMPT') &&
      excerpt.includes('初步分析了一半') &&
      excerpt.includes('帮我补充实验细节') &&
      excerpt.includes('关键实验数据如下'),
  )
  const handoffStopped = buildPromoteHandoffPrompt({
    toaster: DEFAULT_PAPER_TOASTER,
    job: { status: 'cancelled', label: 'half-done.pdf' },
    inputs: [{ path: p1 }],
    outputs: [],
    outputExcerpts: [],
    transcriptExcerpt: excerpt,
  })
  ok(
    'buildPromoteHandoffPrompt marks stopped job state and carries transcript excerpt',
    handoffStopped.includes('已中途停止') && handoffStopped.includes('初步分析了一半'),
  )

  eq(
    emptyPendingSvc.promotedInfoOf('sess-empty-pending').targetSessionId,
    'sess-promoted-3',
    'promotedInfoOf maps original isolated session to native targetSessionId',
  )
  const epStatePromoted = await emptyPendingSvc.getState({ workspacePath: wsDir })
  ok('getState includes promotedSessions map', Boolean(epStatePromoted.promotedSessions['sess-empty-pending']))
  // Verify promotion survives restart
  const persistedBatches = await emptyPendingSvc.store.readBatches()
  eq(
    persistedBatches.promotedSessions['sess-empty-pending'].targetSessionId,
    'sess-promoted-3',
    'promotedSessions persists targetSessionId in batches.json across restarts',
  )
  emptyPendingSvc.dispose()

  // Native zero-LLM-call full-history promotion via `sessionPersistence` + `sessionProjectionCache` + `workspace.attachSession`
  // (mirrors official `@deepseek-ai/dsh-deepseek-chat-import` without sending any extra LLM prompt turn!)
  const nativeDataDir = path.join(tempRoot, 'data-native-promote')
  let persistenceFlushed = 0
  let createdHeader = null
  let appendedEvents = null
  let dstFlushed = false
  let dstClosed = false
  let srcClosed = false
  let coldSnapshotArgs = null
  const attachedWorkspaceSessions = []
  const nativeRenames = []
  let nativePromptCalls = 0
  let nativeCreateCalls = 0
  const sourceEvents = [
    { seq: 0, time: 1735689600001, type: 'turn/start', data: { turn: 1 } },
    {
      seq: 1,
      time: 1735689600002,
      type: 'user/message',
      data: { message: { role: 'user', content: [{ type: 'text', text: '请总结 attention.pdf' }] } },
    },
    {
      seq: 2,
      time: 1735689600003,
      type: 'tool/call',
      data: { callId: 'c1', name: 'read_file', arguments: { path: p1 } },
    },
    {
      seq: 3,
      time: 1735689600004,
      type: 'tool/result',
      data: {
        message: { role: 'tool', toolCallId: 'c1', isError: false, content: [{ type: 'text', text: 'PDF ok' }] },
      },
    },
    {
      seq: 4,
      time: 1735689600005,
      type: 'assistant/message',
      data: { message: { role: 'assistant', content: [{ type: 'text', text: '# Attention 完整总结' }] } },
    },
    { seq: 5, time: 1735689600006, type: 'turn/end', data: { turn: 1 } },
  ]
  const mockPersistence = {
    async flush() {
      persistenceFlushed += 1
    },
    async open(id, mode) {
      eq(id, 'sess-iso-native', 'sessionPersistence.open reads the original isolated session')
      eq(mode, 'read', 'sessionPersistence.open uses read-only mode')
      return {
        id,
        header: {
          version: 4,
          id,
          createdAt: 1735689600000,
          cwd: path.join(nativeDataDir, 'toaster-runs', 'job-x'),
          parentSession: 'should-not-leak',
          isSeeded: false,
        },
        async read() {
          return { eventState: 'detached', events: sourceEvents }
        },
        async close() {
          srcClosed = true
        },
      }
    },
    async create(header) {
      createdHeader = header
      return {
        id: header.id,
        header,
        async append(events) {
          appendedEvents = events
        },
        async flush() {
          dstFlushed = true
        },
        async close() {
          dstClosed = true
        },
      }
    },
  }
  const mockProjectionCache = {
    coldSnapshot(header, inherited, events) {
      coldSnapshotArgs = { header, inherited, events }
    },
  }
  const mockWorkspaceRegistry = {
    get(id) {
      if (id !== 'ws-native-1') return null
      return {
        id: 'ws-native-1',
        path: wsDir,
        async attachSession(sid) {
          attachedWorkspaceSessions.push(sid)
        },
      }
    },
  }
  const nativePromoteSvc = createToasterService({
    dataDir: nativeDataDir,
    sessionController: {
      async create() {
        nativeCreateCalls += 1
        throw new Error('sessionController.create must not be called when sessionPersistence succeeds')
      },
      async prompt() {
        nativePromptCalls += 1
        throw new Error('sessionController.prompt must not be called during native zero-LLM promotion')
      },
      async rename(req) {
        nativeRenames.push(req)
      },
    },
    sessionPersistence: mockPersistence,
    sessionProjectionCache: mockProjectionCache,
    workspaceRegistry: mockWorkspaceRegistry,
    trash,
    isActive: () => true,
  })
  const nativePromRes = await nativePromoteSvc.handleOutputs({
    op: 'promoteSession',
    sessionId: 'sess-iso-native',
    toasterId: 'preset-paper-summary',
    label: 'attention.pdf',
    workspacePath: wsDir,
    workspaceId: 'ws-native-1',
  })
  eq(nativePromRes.ok, true, 'native zero-LLM promoteSession succeeds')
  eq(nativePromRes.mode, 'native-clone', 'promoteSession reports mode=native-clone')
  eq(nativePromptCalls, 0, 'native promotion triggers ZERO LLM prompt turns')
  eq(nativeCreateCalls, 0, 'native promotion bypasses sessionController.create')
  eq(persistenceFlushed, 1, 'flushes persistence once before reading isolated session so no turns are truncated')
  ok(
    'promoted targetSessionId uses DSH session- prefix',
    /^session-/.test(String(nativePromRes.promoted.targetSessionId || '')),
  )
  eq(srcClosed, true, 'source read handle closed cleanly')
  eq(dstFlushed, true, 'destination write handle flushed for durability')
  eq(dstClosed, true, 'destination write handle closed cleanly')
  eq(createdHeader.version, 4, 'new session preserves exact live header.version')
  eq(createdHeader.cwd, wsDir, 'new session header.cwd set to canonical workspace path')
  eq(createdHeader.isSeeded, false, 'new session header.isSeeded is false')
  eq('parentSession' in createdHeader, false, 'new session strips isolated parentSession lineage')
  eq(
    appendedEvents.length,
    sourceEvents.length + 1,
    'all source session events cloned plus embedded session/title event',
  )
  eq(
    appendedEvents.map((e) => e.seq),
    [0, 1, 2, 3, 4, 5, 6],
    'cloned events have contiguous seq 0..N',
  )
  eq(
    appendedEvents[4].data.message.content[0].text,
    '# Attention 完整总结',
    'assistant summary content preserved verbatim',
  )
  eq(appendedEvents[6].type, 'session/title', 'title embedded directly as log-only session/title event')
  ok('embedded session/title uses DSH time field', typeof appendedEvents[6].time === 'number')
  eq('timestamp' in appendedEvents[6], false, 'embedded session/title omits invalid timestamp field')
  eq(
    coldSnapshotArgs && coldSnapshotArgs.header.id,
    nativePromRes.promoted.targetSessionId,
    'sessionProjectionCache.coldSnapshot warmed for immediate sidebar listing',
  )
  eq(
    attachedWorkspaceSessions,
    [nativePromRes.promoted.targetSessionId],
    'workspace.attachSession attaches newly imported session to target workspace',
  )
  eq(nativeRenames.length, 0, 'fast path skips redundant sessionController.rename() hydration')
  nativePromoteSvc.dispose()

  // Unified Global Dock shared across all directories + recent history re-pin
  const multiDockDataDir = path.join(tempRoot, 'data-multidock')
  const multiDockSvc = createToasterService({
    dataDir: multiDockDataDir,
    modelController: { catalog: () => mockSessionController.modelCatalog() },
    sessionController: mockSessionController,
    trash,
    isActive: () => true,
  })
  const dirAKey = wsDir.replace(/\\/g, '/').toLowerCase()
  const dirBKey = papersDir.replace(/\\/g, '/').toLowerCase()
  await multiDockSvc.handleDock({ op: 'pin', paths: [p3], dockKey: dirAKey })
  await multiDockSvc.handleDock({ op: 'pin', paths: [p1], dockKey: dirBKey })
  const multiState = await multiDockSvc.getState({ dockKey: dirBKey })
  const itemsInA = combinedDockItems(multiState.dock, false, dirAKey)
  const itemsInB = combinedDockItems(multiState.dock, false, dirBKey)
  eq(
    itemsInA.map((i) => i.name),
    ['attention.pdf', 'notes.md'],
    'Window A sees all unified global Dock items (newest pin inserted at top)',
  )
  eq(
    itemsInB.map((i) => i.name),
    ['attention.pdf', 'notes.md'],
    'Window B sees the exact same unified global Dock items',
  )
  ok(
    'every unified global Dock item reports scope=global',
    itemsInA.every((i) => i.scope === 'global'),
  )
  await multiDockSvc.handleDock({ op: 'unpin', id: itemsInB[0].id, path: p1 })
  const afterUnpinMulti = await multiDockSvc.getState({ dockKey: dirAKey })
  eq(
    combinedDockItems(afterUnpinMulti.dock, false, dirAKey).map((i) => i.name),
    ['notes.md'],
    'unpinned item disappears globally from all windows',
  )
  eq(
    afterUnpinMulti.dock.history.map((i) => i.name),
    ['attention.pdf'],
    'unpinned item appears in recent Dock history',
  )
  multiDockSvc.dispose()

  // Client optimistic Dock reorder prevents mouse-up double FLIP + lossless temp session close
  let clientState = {
    info: { toaster: true },
    sessions: [{ sessionId: 'ws-sess-1', cwd: wsDir, title: '主会话' }],
    workspaces: [{ id: 'ws-1', path: wsDir }],
    toaster: {
      loaded: true,
      revision: 1,
      completedSeq: 0,
      toasters: [DEFAULT_PAPER_TOASTER],
      placements: { byWorkspace: {}, railPrefs: { columns: 1, side: 'right', collapsed: false, splitRatio: 0.62 } },
      dock: {
        global: [
          { id: 'd1', path: p1, name: 'attention.pdf', exists: true },
          { id: 'd2', path: p2, name: 'diffusion.pdf', exists: true },
        ],
        history: [],
        workspace: [],
        workspaceKey: wsDir.replace(/\\/g, '/').toLowerCase(),
      },
      batches: [
        {
          id: 'b-iso',
          toasterId: 'preset-paper-summary',
          jobs: [{ id: 'j-iso', label: 'attention.pdf', status: 'cancelled', sessionId: 'sess-iso-1', outputs: [] }],
        },
      ],
      notifications: [],
      promotedSessions: {},
      activeSummary: { totalActive: 0, byToaster: {} },
    },
  }
  const switchedCalls = []
  const hiddenAiWins = []
  let resolveReorderRpc = null
  const testClient = createToasterClient({
    getState: () => clientState,
    patch: (next) => {
      clientState = Object.assign({}, clientState, next)
    },
    rpc: (action) => {
      if (action === 'toasterDock') {
        return new Promise((resolve) => {
          resolveReorderRpc = () => resolve({ ok: true, revision: 2 })
        })
      }
      return Promise.resolve({ ok: true, unchanged: true, revision: 2 })
    },
    setTip: () => {},
    describeError: (e) => String(e),
    refreshPath: () => {},
    previewFileInWindow: () => Promise.resolve(),
    openFileDirectly: () => {},
    navigateWindow: () => {},
    openHostSession: () => {},
    switchWindowSession: (winId, sid) => {
      switchedCalls.push({ winId, sid })
      return Promise.resolve()
    },
    loadSessions: () => Promise.resolve([]),
    loadWorkspaces: () => Promise.resolve([]),
    getWindowAiSnapshot: () => ({ sessionId: 'ws-sess-1', hidden: true }),
    hideAiPanel: (winId) => hiddenAiWins.push(winId),
    folderSessions: () => clientState.sessions,
    bringToFront: () => {},
    addAiReferences: () => {},
    showAiPanel: () => {},
    focusWindowInput: () => {},
    drag: { startPaths: () => {} },
    normalizeWorkspaceKey: (p) =>
      String(p || '')
        .replace(/\\/g, '/')
        .toLowerCase(),
    baseName: (p) => path.basename(p),
    dirName: (p) => path.dirname(p),
  })
  const reorderPromise = testClient.dockOp({ op: 'reorder', orderIds: ['d2', 'd1'] }, { id: 'w1', path: wsDir })
  // Must ALREADY be reordered synchronously BEFORE RPC resolves (eliminates mouse-up snap-back FLIP)!
  eq(
    clientState.toaster.dock.global.map((item) => item.id),
    ['d2', 'd1'],
    'dockOp reorder updates dock state synchronously before RPC returns',
  )
  resolveReorderRpc()
  await reorderPromise

  // v4 removes temporary toaster session tabs & promotion from SessionTabs and client
  eq(typeof testClient.openSession, 'undefined', 'v4 client removes openSession temp tab API')
  eq(typeof testClient.closeTempSession, 'undefined', 'v4 client removes closeTempSession API')
  eq(typeof testClient.promoteSession, 'undefined', 'v4 client removes promoteSession API')
  testClient.dispose()

  const tabsMod = createSessionTabs({
    h,
    React,
    getState: () => ({
      sessions: [{ sessionId: 'ws-sess-1', cwd: wsDir, title: '主会话' }],
      windows: [{ id: 'w1', path: wsDir, kind: 'folder' }],
    }),
    patch: () => {},
    samePath: (a, b) => a === b,
    sessionMeta: {
      folderSessions: () => [{ sessionId: 'ws-sess-1', cwd: wsDir, title: '主会话' }],
      archivedSessions: () => [],
      isPinned: () => false,
      isArchived: () => false,
      sessionLabel: (s) => s.title || s.sessionId,
    },
    convCache: { prefetch: () => Promise.resolve() },
    switchWindowSession: () => Promise.resolve(),
    isDeletedWorkspacePath: () => false,
    isSubagentSession: () => false,
    runtime: {
      stateWindow: () => ({ panels: { ai: { hidden: false } } }),
      unitsOfWindow: () => [{ id: 'u1', sessionId: 'sess-iso-1', ai: {} }],
      activeSessionOf: () => 'sess-iso-1',
      unitForSession: () => ({ id: 'u1', sessionId: 'sess-iso-1', ai: {} }),
    },
  })
  const tabsTree = tabsMod.SessionTabs({ win: { id: 'w1', path: wsDir } })
  const tempTabs = findNodes(tabsTree, (n) =>
    String((n.props && n.props.className) || '').includes('fm-tab-toaster-temp'),
  )
  eq(tempTabs.length, 0, 'v4 SessionTabs never renders .fm-tab-toaster-temp temporary tabs')

  // Dock FLIP swap cooldown prevents repeated triggering during one drag
  eq(
    shouldAcceptDockSwap({ now: 1000, lastSwapAt: 0, targetId: 'dock-2' }),
    true,
    'first Dock swap accepted immediately',
  )
  eq(
    shouldAcceptDockSwap({
      now: 1000 + DOCK_REORDER_COOLDOWN_MS - 40,
      lastSwapAt: 1000,
      targetId: 'dock-2',
    }),
    false,
    'Dock swap rejected during FLIP transition cooldown window',
  )
  eq(
    shouldAcceptDockSwap({
      now: 1000 + DOCK_REORDER_COOLDOWN_MS + 10,
      lastSwapAt: 1000,
      targetId: 'dock-2',
    }),
    true,
    'Dock swap allowed again once FLIP transition settles',
  )

  // Cancelled / stopped session appears in buildPopoverModel & renders view + promote controls in ToasterPopover
  const cancelledBatches = [
    {
      id: 'b-stop',
      toasterId: 'preset-paper-summary',
      jobs: [
        {
          id: 'j-stop',
          status: 'cancelled',
          label: 'stopped-paper.pdf',
          sessionId: 'sess-stopped-1',
          outputs: [],
        },
        {
          id: 'j-done-prom',
          status: 'done',
          label: 'done-paper.pdf',
          sessionId: 'sess-done-prom',
          outputs: [
            {
              id: 'out-prom-1',
              toasterId: 'preset-paper-summary',
              name: 'done-paper.summary.md',
              path: p1,
              size: 120,
              sessionId: 'sess-done-prom',
              status: 'tray',
            },
          ],
        },
      ],
    },
  ]
  const cancelledModel = buildPopoverModel('preset-paper-summary', cancelledBatches)
  eq(cancelledModel.cancelledJobs.length, 1, 'buildPopoverModel collects cancelled jobs with sessionId')
  eq(cancelledModel.cancelledJobs[0].sessionId, 'sess-stopped-1', 'cancelled job preserves sessionId')

  let promotedClickPayload = null
  let viewedSessionId = ''
  let externalOpenedPath = ''
  const outputOps = []
  const openedMenus = []
  const memStorage = (() => {
    const map = new Map()
    return {
      getItem: (k) => (map.has(k) ? map.get(k) : null),
      setItem: (k, v) => map.set(k, String(v)),
    }
  })()
  eq(loadPopoverViewMode(memStorage), 'list', 'popover defaults to list view')
  savePopoverViewMode('grid', memStorage)
  eq(loadPopoverViewMode(memStorage), 'grid', 'popover persists grid view selection')
  savePopoverViewMode('list', memStorage)

  const popPromMod = createToasterPopover({
    h,
    React,
    storage: memStorage,
    getState: () => ({
      globalNativePending: [],
      toaster: {
        promotedSessions: {
          'sess-done-prom': {
            sessionId: 'session-formal-99',
            targetSessionId: 'session-formal-99',
            workspacePath: wsDir,
          },
        },
      },
    }),
    onOpenMenu: (payload) => openedMenus.push(payload),
    toasterClient: {
      openSession: (sid) => {
        viewedSessionId = sid
      },
      promoteSession: (payload) => {
        promotedClickPayload = payload
      },
      control: () => {},
      handleOutputs: (payload) => outputOps.push(payload),
      openManager: () => {},
      previewOutput: () => {},
      openExternal: (p) => {
        externalOpenedPath = p
      },
    },
  })
  const popPromTree = popPromMod.ToasterPopover({
    toaster: DEFAULT_PAPER_TOASTER,
    summary: { status: 'idle', pending: 0, remaining: 0 },
    batches: cancelledBatches,
    anchorRect: { left: 400, right: 512, top: 300, bottom: 380 },
    side: 'right',
    win: { id: 'w1', path: wsDir },
    onClose: () => {},
  })
  const popText = flattenText(popPromTree)
  ok('v4 popover omits cancelled/stopped temp session section', !popText.includes('已停止 / 未完成会话'))
  const promoteBtns = findNodes(popPromTree, (n) => n.type === 'button' && flattenText(n).trim() === '转正')
  eq(promoteBtns.length, 0, 'v4 popover renders NO 转正 buttons')
  const openSessBtns = findNodes(popPromTree, (n) => n.type === 'button' && flattenText(n).trim() === '💬')
  eq(openSessBtns.length, 0, 'v4 popover renders NO 💬 temp session buttons')

  // v4 header layout toggle & conditional deletion bar (NO 收纳/归纳 buttons!)
  const trashSelBtn = findNodes(popPromTree, (n) => n.props && n.props['data-fm-toaster-trash-selected'] === '1')[0]
  const listViewBtn = findNodes(popPromTree, (n) => n.props && n.props['data-fm-toaster-view'] === 'list')[0]
  const gridViewBtn = findNodes(popPromTree, (n) => n.props && n.props['data-fm-toaster-view'] === 'grid')[0]
  eq(trashSelBtn, undefined, '删除选中 hidden when no outputs selected')
  ok('list and grid view toggle buttons rendered in popover header', Boolean(listViewBtn && gridViewBtn))

  // Verify 删除选中 appears as soon as at least 1 output item is selected
  const statefulHooks = []
  let hookIdx = 0
  const statefulReact = {
    Fragment: 'Fragment',
    useState: (init) => {
      const idx = hookIdx++
      if (!(idx in statefulHooks)) statefulHooks[idx] = typeof init === 'function' ? init() : init
      const setVal = (next) => {
        statefulHooks[idx] = typeof next === 'function' ? next(statefulHooks[idx]) : next
      }
      return [statefulHooks[idx], setVal]
    },
    useRef: (init) => {
      const idx = hookIdx++
      if (!(idx in statefulHooks)) statefulHooks[idx] = { current: init }
      return statefulHooks[idx]
    },
    useEffect: () => {},
    useLayoutEffect: () => {},
  }
  const statefulMod = createToasterPopover({
    h,
    React: statefulReact,
    storage: memStorage,
    getState: () => ({ globalNativePending: [], toaster: { promotedSessions: {} } }),
    toasterClient: {
      control: () => {},
      handleOutputs: (payload) => outputOps.push(payload),
      openManager: () => {},
      previewOutput: () => {},
      openExternal: () => {},
    },
  })
  const renderStatefulPopover = () => {
    hookIdx = 0
    return statefulMod.ToasterPopover({
      toaster: DEFAULT_PAPER_TOASTER,
      summary: { status: 'idle', pending: 0, remaining: 0 },
      batches: cancelledBatches,
      anchorRect: { left: 400, right: 512, top: 300, bottom: 380 },
      side: 'right',
      win: { id: 'w1', path: wsDir },
      onClose: () => {},
    })
  }
  const treeUnselected = renderStatefulPopover()
  eq(
    findNodes(treeUnselected, (n) => n.props && n.props['data-fm-toaster-trash-selected'] === '1').length,
    0,
    'stateful popover initially hides 删除选中',
  )
  const selectableItem = findNodes(
    treeUnselected,
    (n) => n.props && n.props['data-fm-toaster-item-key'] === 'file:out-prom-1',
  )[0]
  selectableItem.props.onPointerDown({
    button: 0,
    ctrlKey: true,
    stopPropagation() {},
    target: { closest: () => null },
  })
  selectableItem.props.onClick({
    ctrlKey: true,
    stopPropagation() {},
    target: { closest: () => null },
  })
  const treeSelected = renderStatefulPopover()
  const popHead = findNodes(treeSelected, (n) => n.props && n.props.className === 'fm-toaster-pop-head')[0]
  const visibleTrashSel = findNodes(popHead, (n) => n.props && n.props['data-fm-toaster-trash-selected'] === '1')
  const visibleSelPill = findNodes(popHead, (n) => n.props && n.props['data-fm-toaster-count'] === '1')
  eq(visibleTrashSel.length, 1, 'trash icon button appears in fixed-height header once an item is selected')
  eq(visibleTrashSel[0].props['aria-label'], '删除选中 (1)', 'trash icon button aria-label reports selected count')
  eq(
    findNodes(visibleTrashSel[0], (n) => n.type === 'svg').length,
    1,
    'trash button renders Workspace Manager SVG icon',
  )
  eq(visibleSelPill.length, 1, '已选 count pill appears in fixed-height header')
  eq(flattenText(visibleSelPill[0]).trim(), '已选 1', '已选 pill displays selected count')
  eq(
    findNodes(treeSelected, (n) => n.props && n.props['data-fm-toaster-toolbar'] === '1').length,
    0,
    'selecting items at root does NOT insert a height-shifting toolbar row above the file grid',
  )

  // Double-clicking a file opens it directly with system app; right-clicking opens streamlined v4 menu
  const outItemNodes = findNodes(
    popPromTree,
    (n) => n.props && n.props['data-fm-toaster-item-key'] === 'file:out-prom-1',
  )
  eq(outItemNodes.length, 1, 'output file rendered as mini file panel item')
  outItemNodes[0].props.onDoubleClick({ stopPropagation() {} })
  eq(externalOpenedPath, p1, 'double-clicking output file calls openExternal directly')
  outItemNodes[0].props.onContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 50, clientY: 60 })
  eq(openedMenus.length, 1, 'right-clicking output item opens context menu')
  const singleLabels = openedMenus[0].items.filter((it) => !it.separator).map((it) => it.label)
  eq(
    singleLabels,
    ['预览', '系统程序打开', '删除'],
    'v4 single file context menu includes 预览 / 系统程序打开 / 删除 (no 收纳 or 打开原会话)',
  )

  // Virtual folder hierarchy + mixed selection expansion + multi-select context menu
  const groupedBatches = [
    {
      id: 'b-grp',
      toasterId: 'preset-paper-summary',
      jobs: [
        {
          id: 'j-g1',
          status: 'done',
          outputs: [
            {
              id: 'og1',
              toasterId: 'preset-paper-summary',
              name: 'a.md',
              path: p1,
              size: 100,
              folderGroupId: 'fg-1',
              folderName: '论文集',
              sessionId: 'sess-unprom',
              status: 'tray',
            },
            {
              id: 'og2',
              toasterId: 'preset-paper-summary',
              name: 'b.md',
              path: p2,
              size: 200,
              folderGroupId: 'fg-1',
              folderName: '论文集',
              status: 'tray',
            },
          ],
        },
        {
          id: 'j-loose',
          status: 'done',
          outputs: [
            { id: 'ol1', toasterId: 'preset-paper-summary', name: 'loose.md', path: p3, size: 50, status: 'tray' },
          ],
        },
      ],
    },
  ]
  const grpModel = buildPopoverModel('preset-paper-summary', groupedBatches)
  const topView = buildPopoverDisplayItems(grpModel, null)
  eq(topView.activeGroup, null, 'top level has activeGroup=null')
  eq(
    topView.items.map((it) => it.key),
    ['group:fg-1', 'file:ol1'],
    'top level displays virtual folder item before loose files',
  )
  eq(topView.items[0].count, 2, 'virtual folder item carries file count')
  eq(topView.items[0].size, 300, 'virtual folder item sums total bytes')
  const insideView = buildPopoverDisplayItems(grpModel, 'fg-1')
  eq(insideView.activeGroup.id, 'fg-1', 'entering virtual folder binds activeGroup')
  eq(
    insideView.items.map((it) => it.key),
    ['file:og1', 'file:og2'],
    'inside virtual folder displays only group outputs',
  )
  const mixedSelected = resolveSelectedOutputs(topView.items, ['group:fg-1', 'file:ol1'])
  eq(
    mixedSelected.map((o) => o.id),
    ['og1', 'og2', 'ol1'],
    'selecting virtual folder + loose file expands all underlying outputs cleanly',
  )
  eq(resolveMergedSessionTarget('sess-unprom', {}), 'sess-unprom', 'unpromoted session opens isolated sessionId')
  const multiMenu = buildPopoverContextMenuItems({
    selectedItems: topView.items,
    selectedOutputs: mixedSelected,
    toasterId: 'preset-paper-summary',
    win: { id: 'w1', path: wsDir },
    promotedMap: {},
    toasterClient: { handleOutputs: (p) => outputOps.push(p) },
  })
  eq(
    multiMenu.map((it) => it.label),
    ['删除选中 (3)'],
    'v4 multi-select context menu exposes batch 删除选中 (no 收纳)',
  )
  const llmOnlyMenu = buildPopoverContextMenuItems({
    selectedItems: [topView.items[1]],
    selectedOutputs: [topView.items[1].out],
    toasterId: 'preset-paper-summary',
    win: { id: 'w1', path: wsDir },
    promotedMap: {},
    toasterClient: { handleOutputs: () => {}, previewOutput: () => {}, openExternal: () => {} },
  })
  eq(
    llmOnlyMenu.some((it) => it.id === 'toaster.openSession'),
    false,
    'LLM-only output without sessionId omits 打开原会话 from context menu',
  )

  // Regression: Windows backslash vs forward-slash workspace/dock key mismatch
  // Host `lib/toaster-store.js` stores forward-slash keys (`d:/ws`), whereas `panel-state.js`
  // `normalizeWorkspaceKey` returns backslashes (`d:\ws`). Both drag-to-dock & right-click pin must match!
  eq(
    normalizeToasterKey('D:\\demo-project\\'),
    'd:/demo-project',
    'normalizeToasterKey converts Windows backslashes to forward slashes',
  )
  eq(normalizeToasterKey('C:\\'), 'c:/', 'normalizeToasterKey preserves drive root trailing slash')
  eq(normalizeToasterKey('c:'), 'c:/', 'normalizeToasterKey repairs stripped drive root key')
  eq(normalizeToasterKey('/tmp/ws/'), '/tmp/ws', 'normalizeToasterKey normalizes POSIX paths')

  const winDockDataDir = path.join(tempRoot, 'data-win-dock-key')
  const winDockSvc = createToasterService({
    dataDir: winDockDataDir,
    modelController: { catalog: () => mockSessionController.modelCatalog() },
    sessionController: mockSessionController,
    trash,
    isActive: () => true,
  })
  let winDockState = {
    info: { toaster: true },
    workspaces: [{ id: 'ws-win', path: wsDir }],
    toaster: {
      loaded: false,
      revision: 0,
      completedSeq: 0,
      toasters: [],
      placements: { byWorkspace: {}, railPrefs: { columns: 1, side: 'right', collapsed: false, splitRatio: 0.62 } },
      dock: { global: [], workspace: [], byWorkspace: {}, workspaceKey: '' },
      batches: [],
      notifications: [],
      promotedSessions: {},
      activeSummary: { totalActive: 0, byToaster: {} },
    },
  }
  const winDockTips = []
  const winDockClient = createToasterClient({
    getState: () => winDockState,
    patch: (next) => {
      winDockState = Object.assign({}, winDockState, next)
    },
    rpc: async (action, payload) => {
      if (action === 'toasterDock') return winDockSvc.handleDock(payload)
      if (action === 'toasterState') return winDockSvc.getState(payload)
      if (action === 'toasterPlace') return winDockSvc.updatePlacement(payload)
      return { ok: true }
    },
    setTip: (msg) => winDockTips.push(msg),
    describeError: (e) => String(e),
    refreshPath: () => {},
    previewFileInWindow: () => Promise.resolve(),
    openFileDirectly: () => {},
    navigateWindow: () => {},
    openHostSession: () => {},
    switchWindowSession: () => Promise.resolve(),
    loadSessions: () => Promise.resolve([]),
    loadWorkspaces: () => Promise.resolve([]),
    folderSessions: () => [],
    bringToFront: () => {},
    addAiReferences: () => {},
    showAiPanel: () => {},
    focusWindowInput: () => {},
    drag: { startPaths: () => {} },
    // Pass the exact backslash normalizer from panel-state.js as src/app.js does:
    normalizeWorkspaceKey: panelNormalizeWorkspaceKey,
    baseName: (p) => path.basename(p),
    dirName: (p) => path.dirname(p),
  })
  const winFolder = { id: 'w-win-1', path: wsDir }
  const winSubFolder = { id: 'w-win-sub', path: papersDir }
  eq(
    winDockClient.resolveWorkspaceKey(winSubFolder),
    normalizeToasterKey(wsDir),
    'resolveWorkspaceKey matches parent registered workspace across Windows subfolder paths',
  )
  eq(
    winDockClient.resolveDockKey(winFolder),
    normalizeToasterKey(wsDir),
    'resolveDockKey uses canonical forward-slash key matching Host dock.byWorkspace',
  )
  // Simulate right-click menu `固定到停放区` (`onPinToDock`) and verify item renders immediately
  await winDockClient.dockOp({ op: 'pin', paths: [p1] }, winFolder)
  const pinnedDockItems = combinedDockItems(winDockState.toaster.dock, false, winDockClient.resolveDockKey(winFolder))
  eq(
    pinnedDockItems.map((it) => it.name),
    ['attention.pdf'],
    'right-click pin immediately surfaces item in combinedDockItems on Windows',
  )
  // Even if a caller passes a backslash key directly into combinedDockItems / visibleToastersForWorkspace, it still resolves!
  const backslashKey = panelNormalizeWorkspaceKey(wsDir)
  eq(
    combinedDockItems(winDockState.toaster.dock, false, backslashKey).map((it) => it.name),
    ['attention.pdf'],
    'combinedDockItems tolerates raw backslash workspace keys',
  )
  const customToaster = { id: 't-ws-only', name: '仅本工作区', pinned: false, archived: false }
  const wsVisible = visibleToastersForWorkspace(
    [customToaster],
    { byWorkspace: { [normalizeToasterKey(wsDir)]: ['t-ws-only'] } },
    backslashKey,
  )
  eq(
    wsVisible.workspace.map((t) => t.id),
    ['t-ws-only'],
    'visibleToastersForWorkspace matches forward-slash Host placements with backslash client keys',
  )
  eq(
    lookupWorkspaceBucket({ 'd:/demo/dir': ['x'] }, 'D:\\Demo\\Dir\\'),
    ['x'],
    'lookupWorkspaceBucket resolves mixed case and trailing slashes',
  )
  // Re-pinning an already-pinned file gives clear feedback instead of silent no-op
  await winDockClient.dockOp({ op: 'pin', paths: [p1] }, winFolder)
  eq(winDockTips[winDockTips.length - 1], '该文件已在停放区中', 're-pinning existing file notifies user')

  // Simulate dragging a file onto empty Dock in subfolder window via ToasterRail onDrop
  const railDragListeners = new Set()
  let railDragPaths = []
  const railDragMock = {
    isEmpty: () => railDragPaths.length === 0,
    getSelection: () => railDragPaths,
    hideTip: () => {},
    hideBadge: () => {},
    subscribe: (fn) => {
      railDragListeners.add(fn)
      return () => railDragListeners.delete(fn)
    },
  }
  const railHooks = []
  let railHookIdx = 0
  const railReact = {
    Fragment: 'Fragment',
    useState: (init) => {
      const idx = railHookIdx++
      if (!(idx in railHooks)) railHooks[idx] = typeof init === 'function' ? init() : init
      return [
        railHooks[idx],
        (next) => {
          railHooks[idx] = typeof next === 'function' ? next(railHooks[idx]) : next
        },
      ]
    },
    useRef: (init) => {
      const idx = railHookIdx++
      if (!(idx in railHooks)) railHooks[idx] = { current: init }
      return railHooks[idx]
    },
    useMemo: (fn) => fn(),
    useEffect: (fn) => {
      const idx = railHookIdx++
      if (!(idx in railHooks)) {
        railHooks[idx] = true
        fn()
      }
    },
    useLayoutEffect: () => {},
  }
  const winDockRailMod = createToasterRail({
    h,
    React: railReact,
    getState: () => winDockState,
    patch: () => {},
    drag: railDragMock,
    icons: { paintChipIcon: () => {} },
    toasterClient: winDockClient,
  })
  const renderSubRail = () => {
    railHookIdx = 0
    return winDockRailMod.ToasterRail({ win: winSubFolder })
  }
  // Clear pinned item and history first so Dock is completely empty for empty-drop reveal test
  await winDockClient.dockOp({ op: 'unpin', path: p1 }, winFolder)
  await winDockClient.dockOp({ op: 'clearHistory' }, winFolder)
  // Initially empty Dock (with empty history) stays hidden before drag starts
  eq(
    findNodes(renderSubRail(), (n) => String((n.props && n.props.className) || '').includes('fm-dock-zone')).length,
    0,
    'empty Dock stays hidden before drag starts',
  )
  // Start dragging p2 -> Dock drop bar reveals -> drop pins p2 into subfolder Dock
  railDragPaths = [p2]
  for (const fn of railDragListeners) fn(true)
  const subRailDragging = renderSubRail()
  const dropZone = findNodes(subRailDragging, (n) =>
    String((n.props && n.props.className) || '').includes('fm-dock-zone'),
  )[0]
  ok('empty Dock drop zone appears while dragging a file', Boolean(dropZone))
  dropZone.props.onDrop({ preventDefault() {}, stopPropagation() {} })
  await waitUntil(() =>
    combinedDockItems(winDockState.toaster.dock, false, winDockClient.resolveDockKey(winSubFolder)).some(
      (it) => it.name === 'diffusion.pdf',
    ),
  )
  const subRailPinned = renderSubRail()
  ok(
    'dropped file renders immediately inside subfolder Dock tile',
    findNodes(
      subRailPinned,
      (n) =>
        n.props &&
        n.props['data-fm-dock-item'] &&
        String(n.props['aria-label'] || n.props.title || '').includes('diffusion.pdf'),
    ).length === 1,
  )
  winDockClient.dispose()
  winDockSvc.dispose()

  // Compact mini ToasterPopover grid view uses dedicated .fm-toaster-out-grid class and guarantees >=2 rows
  savePopoverViewMode('grid', memStorage)
  const popGridTree = popPromMod.ToasterPopover({
    toaster: DEFAULT_PAPER_TOASTER,
    summary: { status: 'idle', pending: 0, remaining: 0 },
    batches: cancelledBatches,
    anchorRect: { left: 400, right: 512, top: 300, bottom: 380 },
    side: 'right',
    win: { id: 'w1', path: wsDir },
    onClose: () => {},
  })
  eq(
    findNodes(popGridTree, (n) => String((n.props && n.props.className) || '').includes('fm-toaster-out-grid')).length,
    1,
    'popover grid view uses dedicated .fm-toaster-out-grid class without colliding with rail .fm-toaster-grid',
  )
  ok(
    'v4 compact popover viewport CSS guarantees min-height >= 176px, 3-column grid w/ 10px marquee gaps, and compact 24px tile icons',
    DESKTOP_CSS.includes('.fm-toaster-out-viewport{position:relative;overflow-y:auto;min-height:176px;') &&
      DESKTOP_CSS.includes(
        '.fm-toaster-out-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px;',
      ) &&
      DESKTOP_CSS.includes('.fm-toaster-tile-icon{width:24px;height:24px;'),
  )
  savePopoverViewMode('list', memStorage)

  svc.dispose()
  console.log(`toaster.unit.mjs: ${checks} checks passed`)
} finally {
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true })
  } catch {
    /* ignore async persist cleanup race on Windows */
  }
}
