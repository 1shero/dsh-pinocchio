// Toaster v4 Redesign unit test suite:
// - Task 1: Unified outputDir storage, managed dir allocation, safe trash guard, v3->v4 migration, unified DAG/loop checks
// Pure Node + fake React only; no browser, no network.
import { strict as assert } from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { internalChildDir } from '../lib/internal-workspaces.js'
import {
  DOCK_HISTORY_DISPLAY_LIMIT,
  SCHEMA_VERSION,
  allocateManagedOutputDir,
  canTrashManagedOutputDir,
  createToasterStore,
  effectiveRouteOutputDir,
  isSameOrChildPath,
  migrateStoreToV4,
  resolveCardCodeEntryPath,
  rewritePathPrefix,
  sanitizeToaster,
  validateManualDropLoop,
  validateUnifiedPipelineDag,
} from '../lib/toaster-store.js'
import { createToasterService } from '../lib/toaster-service.js'
import { createFileOpManager } from '../lib/file-ops.js'
import { draftToToasterPayload } from '../src/toaster/presets.js'
import {
  TOASTER_LED_SPECS,
  cardMatchesExtensions,
  dockHistoryItems,
  railWidthForColumns,
  resolveToasterLedAndStatus,
  selectTopbarCapsules,
} from '../src/toaster/state.js'
import { createToasterLiveStream } from '../src/toaster/live-stream.js'
import { buildPopoverContextMenuItems, createToasterPopover } from '../src/toaster/popover.js'
import { createToasterRail } from '../src/toaster/rail.js'
import { createToasterTopbar } from '../src/toaster/topbar.js'
import {
  clampWheelCenter,
  computeWheelSector,
  createToasterWheel,
  shouldLatchWheelOnDragOver,
  sliceWheelPage,
} from '../src/toaster/wheel.js'
import { createDragService } from '../src/files/drag.js'
import { createToasterWizard } from '../src/toaster/wizard.js'
import { createToasterManager } from '../src/toaster/manager.js'

let checks = 0
function ok(label, cond) {
  checks += 1
  assert.ok(cond, label)
}
function eq(actual, expected, label) {
  checks += 1
  assert.deepEqual(actual, expected, label)
}

function makeTempDir(prefix = 'toaster-v4-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

async function runTask1Tests() {
  eq(SCHEMA_VERSION, 5, 'SCHEMA_VERSION must be 5 (per-card formatted toaster.json)')

  const dataDir = makeTempDir('toaster-v4-t1-')
  try {
    const toasterRoot = internalChildDir(dataDir, 'toaster')

    // 1. Review Focus #1: Reserved 'runs', Windows reserved names, illegal chars, collision suffix
    const dirRuns = allocateManagedOutputDir(dataDir, 'runs')
    ok('runs name must not equal toasterRoot/runs', path.basename(dirRuns).toLowerCase() !== 'runs')
    ok('runs dir lives inside toaster workspace', path.dirname(dirRuns) === toasterRoot)

    const dirCon = allocateManagedOutputDir(dataDir, 'CON')
    ok('Windows reserved CON sanitized', path.basename(dirCon).toLowerCase() !== 'con')

    const dirIllegal = allocateManagedOutputDir(dataDir, 'a/b:c*?"<>|  ')
    ok('illegal chars stripped cleanly', !/[<>:"/\\|?*]/.test(path.basename(dirIllegal)))

    const dirPaper1 = allocateManagedOutputDir(dataDir, '论文总结')
    eq(dirPaper1, path.join(toasterRoot, '论文总结'), 'normal name uses <toasterRoot>/<name>')
    const dirPaper2 = allocateManagedOutputDir(dataDir, '论文总结', [dirPaper1])
    eq(dirPaper2, path.join(toasterRoot, '论文总结 (2)'), 'duplicate name appends (2)')
    const dirPaper3 = allocateManagedOutputDir(dataDir, '论文总结', [dirPaper1, dirPaper2])
    eq(dirPaper3, path.join(toasterRoot, '论文总结 (3)'), 'triplicate name appends (3)')

    // 2. Review Focus #4: Safe managed-dir trash guard rejects root, runs, traversal, custom dir
    ok(
      'valid managed dir can be trashed when explicitly requested',
      canTrashManagedOutputDir({ managedOutputDir: true, outputDir: dirPaper1 }, dataDir) === true,
    )
    ok(
      'custom dir (managedOutputDir: false) never allowed',
      canTrashManagedOutputDir({ managedOutputDir: false, outputDir: dirPaper1 }, dataDir) === false,
    )
    ok(
      'external custom path rejected even if managedOutputDir flag corrupted',
      canTrashManagedOutputDir({ managedOutputDir: true, outputDir: path.join(dataDir, 'outside') }, dataDir) === false,
    )
    ok(
      'toaster workspace root rejected',
      canTrashManagedOutputDir({ managedOutputDir: true, outputDir: toasterRoot }, dataDir) === false,
    )
    ok(
      'toaster runs dir rejected',
      canTrashManagedOutputDir({ managedOutputDir: true, outputDir: path.join(toasterRoot, 'runs') }, dataDir) ===
        false,
    )
    ok(
      'nested job dir inside runs/ rejected',
      canTrashManagedOutputDir(
        { managedOutputDir: true, outputDir: path.join(toasterRoot, 'runs', 'job-123') },
        dataDir,
      ) === false,
    )
    ok(
      'path traversal outside toasterRoot rejected',
      canTrashManagedOutputDir(
        { managedOutputDir: true, outputDir: path.join(toasterRoot, '..', 'supervisor') },
        dataDir,
      ) === false,
    )
    ok(
      'dynamic placeholder outputDir rejected',
      canTrashManagedOutputDir({ managedOutputDir: true, outputDir: '{{source_dir}}/out' }, dataDir) === false,
    )

    // 3. effectiveRouteOutputDir
    eq(
      effectiveRouteOutputDir({ outputDir: 'D:/Out/Card' }, { outputDir: '' }),
      'D:/Out/Card',
      'empty route.outputDir inherits toaster.outputDir',
    )
    eq(
      effectiveRouteOutputDir({ outputDir: 'D:/Out/Card' }, { outputDir: 'D:/Out/Route' }),
      'D:/Out/Route',
      'custom route.outputDir overrides toaster.outputDir',
    )

    // 4. Lossless v3 -> v4 migration
    const migDataDir = makeTempDir('toaster-v4-mig-')
    try {
      const stagingFileA = path.join(migDataDir, 'toaster', 'staging', 'b1', 'j1', 'out', 'note.summary.md')
      const stagingFileB = path.join(migDataDir, 'toaster', 'staging', 'b2', 'j2', 'out', 'sub.summary.md')
      fs.mkdirSync(path.dirname(stagingFileA), { recursive: true })
      fs.mkdirSync(path.dirname(stagingFileB), { recursive: true })
      fs.writeFileSync(stagingFileA, '# Note A', 'utf8')
      fs.writeFileSync(stagingFileB, '# Note B in folder', 'utf8')

      const v3Toasters = [
        {
          id: 't-tray',
          name: '论文总结',
          outputMode: 'tray',
          storeDir: 'Toaster/论文总结',
          pinned: false,
          topbarPinned: false,
          watchRoutes: [
            { id: 'r1', folderPath: path.join(migDataDir, 'watch-a'), outputMode: 'tray', storeDir: '' },
            {
              id: 'r2',
              folderPath: path.join(migDataDir, 'watch-b'),
              outputMode: 'store',
              storeDir: path.join(migDataDir, 'custom-route-out'),
            },
          ],
        },
        {
          id: 't-store',
          name: '显式收纳卡',
          outputMode: 'store',
          storeDir: '{{workspace_dir}}/已归档笔记',
          pinned: true,
        },
        {
          id: 't-same',
          name: '原地产出卡',
          outputMode: 'same-dir',
          storeDir: '',
          pinned: false,
        },
      ]
      const v3Placements = {
        byWorkspace: {
          [path.join(migDataDir, 'ws1').replace(/\\/g, '/').toLowerCase()]: ['t-tray'],
        },
        railPrefs: { columns: 1, collapsed: false },
      }
      const v3Batches = {
        batches: [
          {
            id: 'b1',
            toasterId: 't-tray',
            jobs: [
              {
                id: 'j1',
                status: 'done',
                outputs: [{ id: 'o1', name: 'note.summary.md', path: stagingFileA, status: 'tray' }],
              },
            ],
          },
          {
            id: 'b2',
            toasterId: 't-tray',
            folderName: '2025论文批',
            jobs: [
              {
                id: 'j2',
                status: 'done',
                folderName: '2025论文批',
                outputs: [{ id: 'o2', name: 'sub.summary.md', path: stagingFileB, status: 'tray' }],
              },
            ],
          },
        ],
      }

      const migRes = await migrateStoreToV4({
        dataDir: migDataDir,
        toasters: v3Toasters,
        placements: v3Placements,
        batches: v3Batches,
      })
      ok('migration ran', migRes.migrated === true)
      eq(migRes.movedCount, 2, 'moved both staged tray files losslessly')

      const tTray = migRes.toasters.find((t) => t.id === 't-tray')
      const tStore = migRes.toasters.find((t) => t.id === 't-store')
      const tSame = migRes.toasters.find((t) => t.id === 't-same')

      eq(
        tTray.outputDir,
        path.join(internalChildDir(migDataDir, 'toaster'), '论文总结'),
        'tray card migrated to managed toaster workspace dir',
      )
      eq(tTray.managedOutputDir, true, 'tray card marked managedOutputDir: true')
      eq(tTray.railPinned, true, 'workspace-placed card converged to railPinned: true')
      eq(tTray.pinned, true, 'pinned mirrored to railPinned for compat')
      eq(tTray.watchRoutes[0].outputDir, '', 'tray route inherits card outputDir')
      eq(
        tTray.watchRoutes[1].outputDir,
        path.join(migDataDir, 'custom-route-out'),
        'explicit store route preserves custom route.outputDir',
      )

      eq(tStore.outputDir, '{{workspace_dir}}/已归档笔记', 'explicit store card preserves storeDir placeholder')
      eq(tStore.managedOutputDir, false, 'explicit store card is NOT managedOutputDir')
      eq(tStore.railPinned, true, 'globally pinned card stays railPinned: true')

      eq(tSame.outputDir, '{{source_dir}}', 'same-dir card migrates to {{source_dir}}')
      eq(tSame.managedOutputDir, false, 'same-dir card is NOT managedOutputDir')
      eq(tSame.railPinned, false, 'unplaced card becomes railPinned: false')

      // Verify files actually landed on disk in managed outputDir (preserving folderName subdir!)
      const movedA = migRes.batches.batches[0].jobs[0].outputs[0]
      const movedB = migRes.batches.batches[1].jobs[0].outputs[0]
      ok('loose staging file moved into card outputDir', fs.existsSync(movedA.path))
      eq(path.dirname(movedA.path), tTray.outputDir, 'loose file directly under card outputDir')
      eq(fs.readFileSync(movedA.path, 'utf8'), '# Note A', 'loose file contents preserved')
      ok('folder staging file moved preserving folderName subdir', fs.existsSync(movedB.path))
      eq(
        path.dirname(movedB.path),
        path.join(tTray.outputDir, '2025论文批'),
        'folder batch file kept inside folderName subdir',
      )
      ok('old staging files removed after move', !fs.existsSync(stagingFileA) && !fs.existsSync(stagingFileB))

      // Verify store.loadToasters auto-migrates legacy v3 toasters.json into per-card files, deletes legacy file, and is idempotent
      const storeDir = makeTempDir('toaster-v4-store-')
      try {
        fs.mkdirSync(path.join(storeDir, 'toaster'), { recursive: true })
        const legacyFile = path.join(storeDir, 'toaster', 'toasters.json')
        fs.writeFileSync(legacyFile, JSON.stringify({ version: 3, items: v3Toasters }), 'utf8')
        const store = createToasterStore({ dataDir: storeDir })
        const load1 = await store.loadToasters({ placements: v3Placements })
        ok('store load upgraded v3 toasters into per-card v5 files', load1.toasters.length === 3)
        ok('legacy monolithic toasters.json deleted after atomic migration', !fs.existsSync(legacyFile))
        const cardAFile = path.join(storeDir, 'toaster', 'toasters', 't-tray', 'toaster.json')
        ok('per-card formatted toaster.json exists on disk', fs.existsSync(cardAFile))
        const rawCardA = JSON.parse(fs.readFileSync(cardAFile, 'utf8'))
        eq(rawCardA.schemaVersion, 5, 'per-card toaster.json persisted with schemaVersion 5')
        eq(rawCardA.railPinned, undefined, 'layout flag railPinned is kept out of per-card toaster.json')
        eq(rawCardA.order, undefined, 'layout order is kept out of per-card toaster.json')
        eq(rawCardA.scheduleState, undefined, 'volatile scheduleState is kept out of per-card toaster.json')
        ok(
          'placements.json and runtime-state.json persisted alongside per-card files',
          fs.existsSync(path.join(storeDir, 'toaster', 'placements.json')) &&
            fs.existsSync(path.join(storeDir, 'toaster', 'runtime-state.json')),
        )
        const load2 = await store.loadToasters()
        eq(load2.migratedFromV3, false, 'second load is idempotent (does not re-migrate)')
        eq(load2.toasters.length, 3, 'second load traverses all 3 per-card files cleanly')
      } finally {
        fs.rmSync(storeDir, { recursive: true, force: true })
      }
    } finally {
      fs.rmSync(migDataDir, { recursive: true, force: true })
    }

    // 5. Unified DAG & Manual Drop loop guard using outputDir (no outputMode required!)
    const dirA = path.join(dataDir, 'dirA')
    const dirB = path.join(dataDir, 'dirB')
    const tA = sanitizeToaster(
      {
        id: 'dag-a',
        name: '卡A',
        outputDir: dirB,
        watchRoutes: [{ id: 'ra', folderPath: dirA, enabled: true, outputDir: '' }],
      },
      { dataDir },
    )
    const tB = sanitizeToaster(
      {
        id: 'dag-b',
        name: '卡B',
        outputDir: dirA,
        watchRoutes: [{ id: 'rb', folderPath: dirB, enabled: true, outputDir: '' }],
      },
      { dataDir },
    )
    const dagCycle = validateUnifiedPipelineDag([tA, tB])
    eq(dagCycle.ok, false, '2-hop cycle A->B->A rejected using unified outputDir')
    eq(dagCycle.code, 'PIPELINE_CYCLE', 'cycle error code is PIPELINE_CYCLE')

    const tSelf = sanitizeToaster(
      {
        id: 'dag-self',
        name: '自环卡',
        outputDir: dirA,
        watchRoutes: [{ id: 'rs', folderPath: dirA, enabled: true, outputDir: '' }],
      },
      { dataDir },
    )
    const selfRes = validateUnifiedPipelineDag([tSelf])
    eq(selfRes.ok, false, 'self loop watchDir === outputDir rejected')
    eq(selfRes.code, 'SELF_LOOP', 'self loop code is SELF_LOOP')

    const tSameDirWatch = sanitizeToaster(
      {
        id: 'dag-same',
        name: '原地监听卡',
        outputDir: '{{source_dir}}',
        watchRoutes: [{ id: 'rsm', folderPath: dirA, enabled: true, outputDir: '' }],
      },
      { dataDir },
    )
    const sameRes = validateUnifiedPipelineDag([tSameDirWatch])
    eq(sameRes.ok, false, '{{source_dir}} on watched folder rejected as self loop')

    const manualLoop = validateManualDropLoop({
      toaster: tA,
      toasters: [tA, tB],
      rawPaths: [path.join(dirA, 'paper.pdf')],
      items: [{ path: path.join(dirA, 'paper.pdf'), folderName: null }],
    })
    eq(manualLoop.ok, false, 'manual drop causing watch loop rejected via unified outputDir')
    eq(manualLoop.code, 'MANUAL_DROP_WATCH_LOOP', 'manual drop loop code matches')
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
}

async function waitUntil(fn, timeoutMs = 4000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error('waitUntil timeout')
}

async function runTask2Tests() {
  const root = makeTempDir('toaster-v4-t2-')
  try {
    const dataDir = path.join(root, 'data')
    const srcDir = path.join(root, 'src-papers')
    const sharedCustomDir = path.join(root, 'shared-custom-out')
    const watchDir = path.join(root, 'watched-in')
    const customRouteOut = path.join(root, 'route-custom-out')
    fs.mkdirSync(srcDir, { recursive: true })
    fs.mkdirSync(sharedCustomDir, { recursive: true })
    fs.mkdirSync(watchDir, { recursive: true })
    fs.mkdirSync(customRouteOut, { recursive: true })

    const pdf1 = path.join(srcDir, 'paper1.md')
    const pdf2 = path.join(srcDir, 'fail_me.md')
    const watchFile = path.join(watchDir, 'watched.md')
    fs.writeFileSync(pdf1, '# Paper 1 content', 'utf8')
    fs.writeFileSync(pdf2, '# Fail content', 'utf8')
    fs.writeFileSync(watchFile, '# Watched content', 'utf8')

    // Put unrelated user files in sharedCustomDir BEFORE running toaster (Review Focus #2)
    fs.writeFileSync(path.join(sharedCustomDir, 'user-manual-notes.md'), '# Unrelated user file', 'utf8')

    const deletedSessions = []
    const trashedPaths = []
    let sessionSeq = 0
    const mockSc = {
      async modelCatalog() {
        return {
          default: { provider: 'deepseek', model: 'deepseek-flash' },
        }
      },
      async create() {
        sessionSeq += 1
        return { sessionId: `sess-v4-${sessionSeq}` }
      },
      async prompt(req) {
        const text = (req.content && req.content[0] && req.content[0].text) || ''
        if (text.includes('fail_me.md')) throw new Error('Simulated agent error')
      },
      async state() {
        return { running: false, busy: false }
      },
      async events() {
        return {
          records: [
            {
              event: {
                type: 'assistant/message',
                data: { message: { content: [{ type: 'text', text: '# Summary\nDirect landed output.' }] } },
              },
            },
          ],
        }
      },
      cancel() {},
    }
    const mockPersistence = {
      async delete(sid) {
        deletedSessions.push(sid)
      },
    }
    const mockLlm = {
      async stream(req) {
        const userText = (req.messages && req.messages[1] && req.messages[1].content[0].text) || ''
        if (userText.includes('fail_me.md')) {
          return (async function* () {
            throw new Error('LLM simulated failure')
          })()
        }
        return (async function* () {
          yield { type: 'text-delta', delta: '# Live ' }
          yield { type: 'text-delta', delta: 'Snippet Summary' }
        })()
      },
    }
    const mockTrash = {
      async trash(p) {
        trashedPaths.push(p)
        fs.rmSync(p, { recursive: true, force: true })
      },
    }

    const svc = createToasterService({
      dataDir,
      modelController: { catalog: () => mockSc.modelCatalog() },
      sessionController: mockSc,
      sessionPersistence: mockPersistence,
      llm: mockLlm,
      trash: mockTrash,
      pollMs: 25,
      isActive: () => true,
      autoStartBackground: false,
    })

    // 1. Direct landing into managed outputDir + immediate disposable session cleanup
    const st0 = await svc.getState({})
    const paperCard = st0.toasters[0]
    ok('default seeded toaster has managedOutputDir: true', paperCard.managedOutputDir === true)
    ok(
      'default seeded toaster outputDir inside toaster internal workspace',
      paperCard.outputDir.startsWith(internalChildDir(dataDir, 'toaster')),
    )

    const enq1 = await svc.enqueue({ toasterId: paperCard.id, paths: [pdf1], workspacePath: srcDir })
    ok('enqueued paper1', enq1.ok && enq1.enqueuedJobs === 1)
    await waitUntil(async () => {
      const s = await svc.getState({})
      const sum = s.activeSummary.byToaster[paperCard.id]
      return sum && sum.remaining === 0 && sum.unreadOutputs >= 1
    })

    const landedPath = path.join(paperCard.outputDir, 'paper1.summary.md')
    ok('output landed DIRECTLY in card outputDir (no tray staging)', fs.existsSync(landedPath))
    ok('disposable session immediately reclaimed on done', deletedSessions.includes('sess-v4-1'))

    // 2. listFolder: real disk entries + subfolder drill-down + path traversal rejection
    fs.mkdirSync(path.join(paperCard.outputDir, '2025批次'), { recursive: true })
    fs.writeFileSync(path.join(paperCard.outputDir, '2025批次', 'sub.md'), '# Sub', 'utf8')
    const listedRoot = await svc.handleOutputs({ op: 'listFolder', toasterId: paperCard.id })
    ok('listFolder ok', listedRoot.ok === true)
    eq(listedRoot.entries[0].isDir, true, 'folders sorted before files')
    eq(listedRoot.entries[0].name, '2025批次', 'subfolder listed')
    const landedEntry = listedRoot.entries.find((e) => e.name === 'paper1.summary.md')
    ok('landed file overlaid with isNew=true', landedEntry && landedEntry.isNew === true)

    const listedSub = await svc.handleOutputs({ op: 'listFolder', toasterId: paperCard.id, subPath: '2025批次' })
    ok('listFolder subfolder ok', listedSub.ok === true && listedSub.entries.length === 1)
    eq(listedSub.entries[0].name, 'sub.md', 'subfolder entry listed')

    const badSub = await svc.handleOutputs({ op: 'listFolder', toasterId: paperCard.id, subPath: '../..' })
    eq(badSub.ok, false, 'listFolder rejects .. path traversal')

    // 3. Custom watch route outputDir lands directly & merges at top-level listFolder
    const bindRes = await svc.handleWatch({
      op: 'bind',
      toasterId: paperCard.id,
      folderPath: watchDir,
      watchMode: 'backfill',
      outputDir: customRouteOut,
    })
    ok('bind watch route with custom outputDir ok', bindRes.ok === true)
    await waitUntil(async () => {
      const s = await svc.getState({})
      return s.activeSummary.byToaster[paperCard.id].remaining === 0
    })
    const routeLanded = path.join(customRouteOut, 'watched.summary.md')
    ok('custom route output landed in route.outputDir', fs.existsSync(routeLanded))
    const listedWithRoute = await svc.handleOutputs({ op: 'listFolder', toasterId: paperCard.id })
    const customEntry = listedWithRoute.entries.find((e) => e.name === 'watched.summary.md')
    ok(
      'custom route output merged into top-level listFolder with customRouteDir tag',
      Boolean(customEntry && customEntry.customRouteDir),
    )

    // 4. Review Focus #2: shared custom outputDir does NOT count unrelated user files as unread
    const createdCustom = await svc.saveToaster({
      op: 'upsert',
      toaster: {
        name: '共享目录卡',
        engine: 'llm',
        outputDir: sharedCustomDir,
        managedOutputDir: false,
        railPinned: false,
      },
    })
    ok('created shared custom dir card', createdCustom.ok === true)
    const customCard = createdCustom.toaster
    fs.writeFileSync(path.join(sharedCustomDir, 'another-user-edit.md'), '# User edit', 'utf8')
    const stShared = await svc.getState({})
    eq(
      stShared.activeSummary.byToaster[customCard.id].unreadOutputs,
      0,
      'unrelated user files in shared custom dir never trigger unread',
    )

    // 5. Failed job + dismissJob & clearErrors + immediate session cleanup on error
    const enqErr = await svc.enqueue({ toasterId: customCard.id, paths: [pdf2], workspacePath: srcDir })
    ok('enqueued failing job', enqErr.ok === true)
    await waitUntil(async () => {
      const s = await svc.getState({})
      return s.activeSummary.byToaster[customCard.id].errorJobs === 1
    })
    const stErr = await svc.getState({})
    const errJobId = stErr.batches.find((b) => b.toasterId === customCard.id).jobs[0].id
    const disRes = await svc.control({ op: 'dismissJob', toasterId: customCard.id, jobId: errJobId })
    ok('dismissJob succeeded', disRes.ok === true)
    const stAfterDismiss = await svc.getState({})
    eq(stAfterDismiss.activeSummary.byToaster[customCard.id].errorJobs, 0, 'errorJobs cleared after dismissJob')

    // Enqueue error on agent card & verify session cleaned on error + clearErrors works
    await svc.enqueue({ toasterId: paperCard.id, paths: [pdf2], workspacePath: srcDir })
    await waitUntil(async () => {
      const s = await svc.getState({})
      return s.activeSummary.byToaster[paperCard.id].errorJobs === 1
    })
    const stAgentErr = await svc.getState({})
    const agentErrJob = stAgentErr.batches
      .filter((b) => b.toasterId === paperCard.id)
      .flatMap((b) => b.jobs)
      .find((j) => j.status === 'error')
    ok('errored agent job session reclaimed immediately', !agentErrJob.sessionId)
    const clrRes = await svc.control({ op: 'clearErrors', toasterId: paperCard.id })
    ok('clearErrors ok', clrRes.ok === true && clrRes.cleared >= 1)
    const stAfterClr = await svc.getState({})
    eq(stAfterClr.activeSummary.byToaster[paperCard.id].errorJobs, 0, 'errorJobs is 0 after clearErrors')

    // 6. toasterPlace ops: pinRail, unpinRail, reorder, dismissEphemeralTopbar
    const pinRes = await svc.updatePlacement({ op: 'pinRail', toasterId: customCard.id })
    ok('pinRail sets railPinned=true', pinRes.ok && pinRes.toaster.railPinned === true)
    const unpinRes = await svc.updatePlacement({ op: 'unpinRail', toasterId: customCard.id })
    ok('unpinRail sets railPinned=false', unpinRes.ok && unpinRes.toaster.railPinned === false)
    const reordRes = await svc.updatePlacement({ op: 'reorder', orderedIds: [customCard.id, paperCard.id] })
    eq(reordRes.toasters[0].id, customCard.id, 'reorder updates global toaster order')
    const dismissTopRes = await svc.updatePlacement({ op: 'dismissEphemeralTopbar', toasterId: customCard.id })
    ok(
      'dismissEphemeralTopbar records dismissedTopbarAt > 0',
      dismissTopRes.ok && dismissTopRes.toaster.dismissedTopbarAt > 0,
    )

    // 7. Dynamic template outputDir listFolder fallback
    const dynCardRes = await svc.saveToaster({
      op: 'upsert',
      toaster: { name: '动态目录卡', engine: 'llm', outputDir: '{{source_dir}}/动态总结', managedOutputDir: false },
    })
    const dynCard = dynCardRes.toaster
    await svc.enqueue({ toasterId: dynCard.id, paths: [pdf1], workspacePath: srcDir })
    await waitUntil(async () => {
      const s = await svc.getState({})
      return s.activeSummary.byToaster[dynCard.id].remaining === 0
    })
    const dynList = await svc.handleOutputs({ op: 'listFolder', toasterId: dynCard.id })
    ok(
      'dynamic outputDir listFolder returns isDynamic=true with stat-verified outputs',
      dynList.ok && dynList.isDynamic === true && dynList.entries.length === 1,
    )

    // 8. Review Focus #4: Safe removeToaster (never deletes disk by default; rejects custom dir even when trashManagedDir: true)
    const managedCard2 = (await svc.saveToaster({ op: 'upsert', toaster: { name: '默认保留测试卡', engine: 'llm' } }))
      .toaster
    fs.mkdirSync(managedCard2.outputDir, { recursive: true })
    fs.writeFileSync(path.join(managedCard2.outputDir, 'keep.md'), '# keep', 'utf8')
    const rmDefault = await svc.saveToaster({ op: 'remove', id: managedCard2.id })
    ok('remove default does not trash managed dir', rmDefault.ok && rmDefault.trashedDir === false)
    ok('managed dir still exists on disk when trashManagedDir omitted', fs.existsSync(managedCard2.outputDir))

    const rmCustomForced = await svc.saveToaster({ op: 'remove', id: customCard.id, trashManagedDir: true })
    ok(
      'remove with trashManagedDir=true on custom dir refuses to trash',
      rmCustomForced.ok && rmCustomForced.trashedDir === false,
    )
    ok('custom dir untouched on disk', fs.existsSync(sharedCustomDir))

    const rmManagedOptIn = await svc.saveToaster({ op: 'remove', id: paperCard.id, trashManagedDir: true })
    ok(
      'remove with trashManagedDir=true on valid managed dir trashes it',
      rmManagedOptIn.ok && rmManagedOptIn.trashedDir === true,
    )
    ok('managed dir moved to trash', !fs.existsSync(paperCard.outputDir))

    svc.dispose()
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

async function runTask3Tests() {
  // 1. Exact 7-state circular LED palette & blink cadence aligned with led-sprite-cache.js & workspace-preview-model.js
  eq(TOASTER_LED_SPECS.pending.color, '#fde047', 'pending LED is #fde047')
  eq(TOASTER_LED_SPECS.pending.blink, 'solid', 'pending LED is solid')
  eq(TOASTER_LED_SPECS.thinking.color, '#3b82f6', 'thinking LED is #3b82f6')
  eq(TOASTER_LED_SPECS.thinking.blink, 'fast', 'thinking LED blinks fast')
  eq(TOASTER_LED_SPECS.output.color, '#f59e0b', 'output LED is #f59e0b')
  eq(TOASTER_LED_SPECS.output.blink, 'fast', 'output LED blinks fast')
  eq(TOASTER_LED_SPECS.tool.color, '#a3e635', 'tool LED is #a3e635')
  eq(TOASTER_LED_SPECS.tool.blink, 'pulse', 'tool LED pulses')
  eq(TOASTER_LED_SPECS.code.color, '#c084fc', 'code LED is #c084fc')
  eq(TOASTER_LED_SPECS.code.blink, 'pulse', 'code LED pulses')
  eq(TOASTER_LED_SPECS.running.color, '#60a5fa', 'running LED is #60a5fa')
  eq(TOASTER_LED_SPECS.running.blink, 'solid', 'running LED is solid')
  eq(TOASTER_LED_SPECS.error.color, '#ef4444', 'error LED is #ef4444')
  eq(TOASTER_LED_SPECS.error.blink, 'solid', 'error LED is solid')

  // 2. Unified LED & text status priority
  const baseCard = { id: 'c1', name: '论文总结', inputMode: 'file', batchMode: 'per-file', deliveryMode: 'file' }
  const rPending = resolveToasterLedAndStatus(
    baseCard,
    { pending: 1, running: 2, errorJobs: 1, unreadTotal: 3 },
    'thinking',
  )
  eq(rPending.ledState, 'pending', 'pending overrides running & error')
  ok('pending text says 待审批', rPending.statusText.includes('待审批'))

  const rMixed = resolveToasterLedAndStatus(
    baseCard,
    { pending: 0, running: 2, queued: 1, errorJobs: 1, unreadTotal: 0 },
    'tool',
  )
  eq(rMixed.ledState, 'tool', 'active liveActivity drives running LED state')
  ok(
    'mixed running + error shows both counts inline',
    rMixed.statusText.includes('处理中 3') && rMixed.statusText.includes('失败 1'),
  )

  const rErrUnread = resolveToasterLedAndStatus(
    baseCard,
    { pending: 0, running: 0, queued: 0, errorJobs: 2, unreadTotal: 5 },
    '',
  )
  eq(rErrUnread.ledState, 'error', 'error is NEVER masked by unread outputs')
  ok('error text shows failed count', rErrUnread.statusText.includes('失败 2'))

  const rIdleUnread = resolveToasterLedAndStatus(
    baseCard,
    { pending: 0, running: 0, queued: 0, errorJobs: 0, unreadTotal: 4, totalOutputs: 4 },
    '',
  )
  eq(rIdleUnread.ledState, 'idle', 'idle with unread uses neutral idle LED (unread shown by numeric badge)')

  // 3. Smart 4-slot topbar capsules selector
  const cards = [
    { id: 'pin1', name: 'P1', railPinned: true, topbarPinned: true, archived: false },
    { id: 'pin2', name: 'P2', railPinned: false, topbarPinned: true, archived: false },
    { id: 'rail1', name: 'R1', railPinned: true, topbarPinned: false, archived: false },
    { id: 'h1', name: 'H1', railPinned: false, topbarPinned: false, archived: false },
    { id: 'h2', name: 'H2', railPinned: false, topbarPinned: false, archived: false },
    { id: 'h3', name: 'H3', railPinned: false, topbarPinned: false, archived: false },
    { id: 'h4', name: 'H4', railPinned: false, topbarPinned: false, archived: false },
  ]
  const summary = {
    byToaster: {
      rail1: { remaining: 1, lastActivityAt: 9999, dismissedTopbarAt: 0 },
      h1: { remaining: 1, lastActivityAt: 1000, dismissedTopbarAt: 0 },
      h2: { errorJobs: 1, lastActivityAt: 3000, dismissedTopbarAt: 0 },
      h3: { unreadTotal: 2, lastActivityAt: 2000, dismissedTopbarAt: 0 },
      h4: { unreadTotal: 1, lastActivityAt: 2500, dismissedTopbarAt: 2600 }, // dismissed!
    },
  }
  const topRes = selectTopbarCapsules(cards, summary, 4)
  eq(
    topRes.inline.map((x) => x.toaster.id),
    ['pin1', 'pin2', 'h2', 'h3'],
    'pinned first, then newest non-rail active/error/unread up to 4',
  )
  eq(topRes.inline[0].ephemeral, false, 'pinned capsule is not ephemeral')
  eq(topRes.inline[2].ephemeral, true, 'auto-surfaced hidden card is ephemeral')
  eq(
    topRes.overflow.map((x) => x.toaster.id),
    ['h1'],
    'excess hidden card spills to overflow; rail-pinned & dismissed excluded',
  )

  // 4. Rail widths 56 / 98 / 140 (v5 Apple Icon Dock)
  eq(railWidthForColumns(1), 56, '1 col rail width is 56px')
  eq(railWidthForColumns(2), 98, '2 col rail width is 98px')
  eq(railWidthForColumns(3), 140, '3 col rail width is 140px')

  // 5. cardMatchesExtensions
  const pdfCard = { inputMode: 'file', fileFilter: { extensions: ['.pdf', '.md'] } }
  const anyCard = { inputMode: 'file', fileFilter: { extensions: [] } }
  const evCard = { inputMode: 'event', fileFilter: { extensions: [] } }
  eq(cardMatchesExtensions(pdfCard, ['D:/a/paper.PDF']), true, 'matches extension case-insensitively')
  eq(cardMatchesExtensions(pdfCard, ['D:/a/video.mp4']), false, 'rejects non-matching extension')
  eq(cardMatchesExtensions(anyCard, ['D:/a/video.mp4']), true, 'empty filter matches all files')
  eq(cardMatchesExtensions(evCard, ['D:/a/paper.pdf']), false, 'event-mode card always rejects file drops')
}

function makeFakeReact(overrides = {}) {
  const h = (type, props, ...children) => ({
    type,
    props: props || {},
    children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
  })
  let slot = 0
  const React = {
    Fragment: 'Fragment',
    useState: (init) => {
      const idx = slot++
      const val = Object.prototype.hasOwnProperty.call(overrides, idx)
        ? overrides[idx]
        : typeof init === 'function'
          ? init()
          : init
      return [val, () => {}]
    },
    useRef: (init) => ({ current: init }),
    useEffect: () => {},
    useLayoutEffect: () => {},
  }
  return { h, React }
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

function flattenText(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(flattenText).join(' ')
  if (typeof node === 'object') return flattenText(node.children || [])
  return ''
}

async function runTask4Tests() {
  // 1. Review Focus #5: live-stream follows ONLY oldest running job by default, relays on completion,
  //    matches real openDirectFollow ({ onFrames, onStatus }), supports ad-hoc focus & sessionFollow -> sessionDrain -> sessionStop fallback
  const opened = []
  const closed = []
  const handles = new Map()
  const rpcLog = []
  let drainCalls = 0

  const ls = createToasterLiveStream({
    openFollow: (opts) => {
      ok(
        'openFollow receives real openDirectFollow onFrames & onStatus callbacks',
        typeof opts.onFrames === 'function' && typeof opts.onStatus === 'function',
      )
      opened.push(opts.sessionId)
      const rec = { opts, closed: false }
      handles.set(opts.sessionId, rec)
      if (opts.sessionId === 'sess-fallback') {
        setTimeout(() => opts.onStatus && opts.onStatus({ state: 'fallback', error: 'no mux' }), 0)
      }
      return {
        close: () => {
          if (!rec.closed) {
            rec.closed = true
            closed.push(opts.sessionId)
          }
        },
      }
    },
    rpc: async (action, payload) => {
      rpcLog.push({ action, payload })
      if (action === 'sessionFollow') {
        return { ok: true }
      }
      if (action === 'sessionDrain') {
        drainCalls += 1
        return {
          cursor: drainCalls,
          frames: [
            {
              type: 'assistant-stream',
              phase: 'chunk',
              chunk: { type: 'reasoning-delta', delta: '正在读取目录结构…' },
            },
          ],
        }
      }
      return { ok: true }
    },
    pollMs: 25,
    throttleMs: 0,
  })

  const batches3 = [
    {
      id: 'b1',
      toasterId: 't1',
      jobs: [
        { id: 'j1', status: 'running', sessionId: 's1', startedAt: 100, label: 'a.pdf' },
        { id: 'j2', status: 'running', sessionId: 's2', startedAt: 200, label: 'b.pdf' },
        { id: 'j3', status: 'running', sessionId: 's3', startedAt: 300, label: 'c.pdf' },
      ],
    },
  ]
  ls.syncActiveJobs(batches3)
  eq(opened, ['s1'], 'streams ONLY the oldest running job by default')

  // Feed canonical session/follow wire frames via real onFrames([frame]) signature
  const h1 = handles.get('s1')
  h1.opts.onFrames([{ type: 'assistant-stream', frame: { type: 'start', attemptId: 'att-1' } }])
  h1.opts.onFrames([
    {
      type: 'assistant-stream',
      frame: { type: 'chunk', chunk: { type: 'reasoning-delta', text: '思考第一步' } },
    },
  ])
  eq(ls.getCardActivity('t1'), 'thinking', 'reasoning-delta sets card activity to thinking')
  h1.opts.onFrames([
    {
      type: 'assistant-stream',
      frame: { type: 'chunk', chunk: { type: 'tool-call-delta', id: 'tc1', name: 'read_file', argumentsDelta: '{}' } },
    },
  ])
  eq(ls.getCardActivity('t1'), 'tool', 'tool-call-delta sets card activity to tool')
  h1.opts.onFrames([
    {
      type: 'assistant-stream',
      frame: { type: 'chunk', chunk: { type: 'tool-call-delta', id: 'tc2', name: 'write_file', argumentsDelta: '{}' } },
    },
  ])
  h1.opts.onFrames([
    {
      type: 'assistant-stream',
      frame: { type: 'chunk', chunk: { type: 'text-delta', text: '正在写出总结正文…' } },
    },
  ])
  const stream1 = ls.getJobStream('j1')
  ok('stream lines capped at <= 3', stream1.lines.length >= 1 && stream1.lines.length <= 3)

  // Focus j3 ad-hoc -> opens s3; clearFocus -> closes s3 while s1 stays open
  ls.focusJob('t1', 'j3', 's3')
  eq(opened, ['s1', 's3'], 'focusJob opens ad-hoc follow for concurrent job')
  ls.clearFocus('t1')
  eq(closed, ['s3'], 'clearFocus tears down ad-hoc follow without closing oldest job')

  // Relay: j1 finishes -> closes s1 and automatically relays to next oldest j2 (s2)
  const batches2 = [
    {
      id: 'b1',
      toasterId: 't1',
      jobs: [
        { id: 'j1', status: 'done', sessionId: null, startedAt: 100, label: 'a.pdf' },
        { id: 'j2', status: 'running', sessionId: 's2', startedAt: 200, label: 'b.pdf' },
        { id: 'j3', status: 'running', sessionId: 's3', startedAt: 300, label: 'c.pdf' },
      ],
    },
  ]
  ls.syncActiveJobs(batches2)
  ok('finished oldest job s1 closed', closed.includes('s1'))
  ok('auto-relayed to next oldest running job s2', opened.includes('s2'))

  // Direct follow fallback -> sessionFollow pump registration THEN sessionDrain polling, and sessionStop on close
  ls.syncActiveJobs(
    [
      {
        id: 'b2',
        toasterId: 't2',
        jobs: [{ id: 'jf', status: 'running', sessionId: 'sess-fallback', startedAt: 100, label: 'f.pdf' }],
      },
    ],
    { status: 'running', jobId: 'test-j1', sessionId: 'sess-test-1' },
  )
  ok('syncActiveJobs streams active testRun sessionId alongside batches', opened.includes('sess-test-1'))
  await waitUntil(() => drainCalls >= 1, 1000)
  ok('direct follow failure falls back to sessionDrain polling', drainCalls >= 1)
  const firstFollowIdx = rpcLog.findIndex(
    (r) => r.action === 'sessionFollow' && r.payload.sessionId === 'sess-fallback',
  )
  const firstDrainIdx = rpcLog.findIndex((r) => r.action === 'sessionDrain' && r.payload.sessionId === 'sess-fallback')
  ok('sessionFollow is invoked before sessionDrain pump polling', firstFollowIdx >= 0 && firstFollowIdx < firstDrainIdx)
  ls.dispose()
  ok(
    'dispose invokes sessionStop to clean up fallback drain pump',
    rpcLog.some((r) => r.action === 'sessionStop' && r.payload.sessionId === 'sess-fallback'),
  )

  // 2. Popover v4 UI contract: clickable title, topbar pin SVG, header layout toggle, SVG retry, NO 收纳/打开目录/路径行/临时会话
  const { h, React } = makeFakeReact()
  const openedDirs = []
  const pinCalls = []
  const popMod = createToasterPopover({
    h,
    React,
    getState: () => ({ globalNativePending: [], toaster: { promotedSessions: {} } }),
    toasterClient: {
      openFolder: (dir) => openedDirs.push(dir),
      updatePlacement: (p) => pinCalls.push(p),
      control: () => Promise.resolve({ ok: true }),
      dismissJob: () => Promise.resolve({ ok: true }),
      clearErrors: () => Promise.resolve({ ok: true }),
      handleOutputs: () => Promise.resolve({ ok: true }),
      listFolder: () => Promise.resolve({ ok: true, entries: [] }),
      openManager: () => {},
      previewOutput: () => {},
    },
  })
  const sampleToaster = {
    id: 't-pop',
    name: '论文总结',
    icon: '📄',
    color: '#f59e0b',
    outputDir: 'D:/Work/toaster/论文总结',
    deliveryMode: 'file',
    topbarPinned: false,
    watchRoutes: [],
  }
  const popTree = popMod.ToasterPopover({
    toaster: sampleToaster,
    summary: { running: 0, errorJobs: 1, totalOutputs: 1 },
    batches: [
      {
        id: 'bp1',
        toasterId: 't-pop',
        jobs: [
          { id: 'je1', status: 'error', label: 'bad.pdf', error: '解析失败' },
          { id: 'jc1', status: 'cancelled', label: 'stopped.pdf', sessionId: 'dead-sess' },
          {
            id: 'jd1',
            status: 'done',
            label: 'ok.pdf',
            outputs: [
              {
                id: 'o1',
                name: 'ok.summary.md',
                path: 'D:/Work/toaster/论文总结/ok.summary.md',
                status: 'stored',
                size: 1200,
              },
            ],
          },
        ],
      },
    ],
    onClose: () => {},
  })
  const popText = flattenText(popTree)
  ok('popover has NO 收纳 copy', !popText.includes('收纳') && !popText.includes('归纳'))
  ok('popover has NO 打开目录 separate button text', !popText.includes('打开目录'))
  ok(
    'popover has NO 已停止 / 转正 / 💬 copy',
    !popText.includes('转正') && !popText.includes('💬') && !popText.includes('已停止'),
  )
  const titleOpenBtns = findNodes(popTree, (n) => n.props && n.props['data-fm-toaster-title-open-dir'] === '1')
  eq(titleOpenBtns.length, 1, 'popover title is clickable to open outputDir')
  titleOpenBtns[0].props.onClick({ stopPropagation: () => {} })
  eq(openedDirs[0], 'D:/Work/toaster/论文总结', 'clicking popover title opens toaster.outputDir')
  const topbarPinBtns = findNodes(popTree, (n) => n.props && n.props['data-fm-toaster-pin-topbar'] === '1')
  eq(topbarPinBtns.length, 1, 'popover header includes topbar pushpin toggle button')
  const retryBtns = findNodes(popTree, (n) => n.props && n.props['data-fm-toaster-retry-job'] === 'je1')
  eq(retryBtns.length, 1, 'failed job renders SVG retry button')
  const ctxItems = buildPopoverContextMenuItems({
    selectedItems: [
      {
        kind: 'file',
        key: 'file:o1',
        id: 'o1',
        name: 'ok.summary.md',
        out: { id: 'o1', path: 'D:/x/ok.md' },
        outputs: [{ id: 'o1', path: 'D:/x/ok.md' }],
      },
    ],
    selectedOutputs: [{ id: 'o1', path: 'D:/x/ok.md' }],
    toasterId: 't-pop',
    toasterClient: {},
  })
  ok(
    'context menu has NO 收纳 and NO 打开原会话',
    ctxItems.every((it) => it.id !== 'toaster.store' && it.id !== 'toaster.openSession'),
  )
}

async function runTask5Tests() {
  const { h, React } = makeFakeReact()
  const droppedCalls = []
  const topbarUpdates = []
  const dismissedTopbar = []
  const sampleToasters = [
    {
      id: 't-rail-1',
      name: '论文总结',
      icon: '📄',
      color: '#f59e0b',
      inputMode: 'file',
      deliveryMode: 'file',
      railPinned: true,
      topbarPinned: true,
      archived: false,
      order: 0,
      fileFilter: { extensions: ['.pdf'] },
      watchRoutes: [],
    },
    {
      id: 't-rail-ev',
      name: '每日早报',
      icon: '☀️',
      color: '#38bdf8',
      inputMode: 'event',
      deliveryMode: 'notification',
      railPinned: true,
      topbarPinned: false,
      archived: false,
      order: 1,
      fileFilter: { extensions: [] },
      watchRoutes: [],
    },
    {
      id: 't-hidden-active',
      name: '合同排查',
      icon: '⚖️',
      color: '#fb7185',
      inputMode: 'file',
      deliveryMode: 'file',
      railPinned: false,
      topbarPinned: false,
      archived: false,
      order: 2,
      lastActivityAt: 5000,
      dismissedTopbarAt: 0,
      fileFilter: { extensions: ['.docx'] },
      watchRoutes: [],
    },
  ]

  const mockState = {
    wmTheme: 'solid',
    info: { toaster: true },
    toaster: {
      toasters: sampleToasters,
      placements: { byWorkspace: {}, railPrefs: { columns: 1, side: 'right', collapsed: false, splitRatio: 0.62 } },
      dock: { global: [], workspace: [], byWorkspace: {} },
      activeSummary: {
        totalActive: 2,
        byToaster: {
          't-rail-1': { status: 'running', running: 2, remaining: 2, errorJobs: 0, unreadTotal: 0 },
          't-rail-ev': { status: 'idle', running: 0, remaining: 0, errorJobs: 0, unreadTotal: 0 },
          't-hidden-active': {
            status: 'running',
            running: 1,
            remaining: 1,
            errorJobs: 0,
            unreadTotal: 0,
            lastActivityAt: 5000,
          },
        },
      },
    },
  }

  const railMod = createToasterRail({
    h,
    React,
    getState: () => mockState,
    patch: () => {},
    drag: {
      isEmpty: () => false,
      getSelection: () => ['D:/docs/a.pdf'],
      hideTip: () => {},
      hideBadge: () => {},
      subscribe: () => () => {},
      isToasterDragging: () => false,
    },
    icons: {},
    liveStream: { getCardActivity: (id) => (id === 't-rail-1' ? 'thinking' : ''), subscribe: () => () => {} },
    toasterClient: {
      resolveWorkspaceKey: () => 'd:/ws',
      resolveDockKey: () => 'd:/ws',
      refresh: () => Promise.resolve(),
      handleDropOnToaster: (id, paths) => droppedCalls.push({ id, paths }),
      updatePlacement: (p) => topbarUpdates.push(p),
      handleOutputs: () => Promise.resolve(),
      openManager: () => {},
      openPopover: () => {},
      runEventToaster: () => {},
    },
  })
  const railTree = railMod.ToasterRail({ win: { id: 'w1', path: 'D:/ws' } })
  const railHeadBtns = findNodes(
    railTree,
    (n) => n.type === 'button' && String(n.props.className || '').includes('fm-toaster-head-btn'),
  )
  ok(
    'rail header has NO ＋ create button',
    railHeadBtns.every((b) => flattenText(b).trim() !== '＋'),
  )
  const stopBtns = findNodes(
    railTree,
    (n) => n.type === 'button' && (String(n.props.className || '').includes('stop') || flattenText(n).includes('■')),
  )
  eq(stopBtns.length, 0, 'rail cards have NO stop button (prevents overlap with circular LED)')
  const railCards = findNodes(railTree, (n) => n.props && n.props['data-toaster-id'])
  eq(
    railCards.map((c) => c.props['data-toaster-id']),
    ['t-rail-1', 't-rail-ev'],
    'rail renders ONLY railPinned cards',
  )
  const allCardsTrigger = findNodes(railTree, (n) => n.props && n.props['data-fm-toaster-all-cards-trigger'] === '1')
  eq(allCardsTrigger.length, 1, 'rail renders bottom ⋯ 全部卡片 trigger when unpinned cards exist')
  // Event card strictly rejects file drops
  const evCardNode = railCards.find((c) => c.props['data-toaster-id'] === 't-rail-ev')
  evCardNode.props.onDrop({ preventDefault() {}, stopPropagation() {} })
  eq(droppedCalls.length, 0, 'event-mode rail card strictly rejects file drops')
  // File card accepts file drops
  const fileCardNode = railCards.find((c) => c.props['data-toaster-id'] === 't-rail-1')
  fileCardNode.props.onDrop({ preventDefault() {}, stopPropagation() {} })
  eq(droppedCalls.length, 1, 'file-mode rail card accepts file drops')

  // Topbar renders pinned + dashed ephemeral capsule with 1-click pin & dismiss
  const topMod = createToasterTopbar({
    h,
    React,
    getState: () => mockState,
    patch: () => {},
    drag: {
      isEmpty: () => false,
      getSelection: () => ['D:/docs/a.pdf'],
      hideTip: () => {},
      isToasterDragging: () => false,
    },
    liveStream: {
      getCardActivity: (id) => (id === 't-hidden-active' ? 'output' : 'thinking'),
      subscribe: () => () => {},
    },
    toasterClient: {
      handleDropOnToaster: (id, paths) => droppedCalls.push({ id, paths }),
      updatePlacement: (p) => topbarUpdates.push(p),
      dismissEphemeralTopbar: (id) => dismissedTopbar.push(id),
      handleOutputs: () => Promise.resolve(),
      openPopover: () => {},
      openManager: () => {},
    },
    focusedWindow: () => ({ id: 'w1', path: 'D:/ws' }),
  })
  const topTree = topMod.ToasterTopbar({ enabled: true })
  const capsules = findNodes(topTree, (n) => n.props && n.props['data-fm-toaster-capsule'])
  eq(
    capsules.map((c) => c.props['data-fm-toaster-capsule']),
    ['t-rail-1', 't-hidden-active'],
    'topbar renders pinned + ephemeral non-rail active card',
  )
  const ephCap = capsules.find((c) => c.props['data-fm-toaster-capsule'] === 't-hidden-active')
  ok('ephemeral topbar capsule has is-ephemeral class', String(ephCap.props.className || '').includes('is-ephemeral'))
  const ephPinBtn = findNodes(
    ephCap,
    (n) => n.props && n.props['data-fm-topbar-ephemeral-pin'] === 't-hidden-active',
  )[0]
  const ephDismissBtn = findNodes(
    ephCap,
    (n) => n.props && n.props['data-fm-topbar-ephemeral-dismiss'] === 't-hidden-active',
  )[0]
  ok('ephemeral capsule exposes 1-click pin & dismiss buttons', Boolean(ephPinBtn && ephDismissBtn))
  ephDismissBtn.props.onClick({ stopPropagation() {} })
  eq(dismissedTopbar, ['t-hidden-active'], 'clicking × on ephemeral capsule calls dismissEphemeralTopbar')
}

async function runTask6Tests() {
  // 1. computeWheelSector: deadzone (<56px) and 8-sector clockwise starting at 12 o'clock
  eq(computeWheelSector(0, 0), -1, 'origin is inside deadzone')
  eq(computeWheelSector(30, 30), -1, 'hypot(30,30)=42.4 < 56 is inside deadzone')
  eq(computeWheelSector(0, -100), 0, '12 oclock maps to sector 0')
  eq(computeWheelSector(100, -100), 1, '1:30 maps to sector 1')
  eq(computeWheelSector(100, 0), 2, '3 oclock maps to sector 2')
  eq(computeWheelSector(0, 100), 4, '6 oclock maps to sector 4')
  eq(computeWheelSector(-100, 0), 6, '9 oclock maps to sector 6')

  // 2. clampWheelCenter: keeps 396x396 wheel inside [214, vw-214] x [214, vh-214]
  eq(clampWheelCenter(20, 30, 1280, 720), { x: 214, y: 214 }, 'top-left clamped to [214, 214]')
  eq(clampWheelCenter(1270, 710, 1280, 720), { x: 1066, y: 506 }, 'bottom-right clamped inside viewport')
  eq(clampWheelCenter(600, 360, 1280, 720), { x: 600, y: 360 }, 'center coordinate untouched')

  // 3. sliceWheelPage: preserves fixed global order, excludes archived & event cards, wraps pages
  const wheelCards = Array.from({ length: 10 }, (_, i) => ({
    id: 'w-' + i,
    name: 'Card ' + i,
    inputMode: i === 2 ? 'event' : 'file',
    archived: i === 9,
    order: i,
  }))
  const p0 = sliceWheelPage(wheelCards, 0, 8)
  eq(p0.totalPages, 1, '8 eligible file cards fit on 1 page after excluding 1 event + 1 archived')
  eq(
    p0.items.map((c) => c.id),
    ['w-0', 'w-1', 'w-3', 'w-4', 'w-5', 'w-6', 'w-7', 'w-8'],
    'preserves fixed global order',
  )
  const tenEligible = Array.from({ length: 10 }, (_, i) => ({
    id: 'f-' + i,
    inputMode: 'file',
    archived: false,
    order: i,
  }))
  eq(
    sliceWheelPage(tenEligible, 1, 8).items.map((c) => c.id),
    ['f-8', 'f-9'],
    'page 1 returns remaining 2 cards',
  )
  eq(sliceWheelPage(tenEligible, -1, 8).page, 1, 'negative page wraps to last page')
  eq(sliceWheelPage(tenEligible, 2, 8).page, 0, 'overflow page wraps to page 0')

  // 4. Review Focus #3: Shift rising-edge latch guard during active file drag
  const heldAtStart = shouldLatchWheelOnDragOver({
    isFileDrag: true,
    wheelActive: false,
    hadShiftAtStart: true,
    shiftKey: true,
  })
  eq(heldAtStart, { latch: false, nextHadShiftAtStart: true }, 'held Shift from Shift-click dragstart MUST NOT latch')
  const released = shouldLatchWheelOnDragOver({
    isFileDrag: true,
    wheelActive: false,
    hadShiftAtStart: true,
    shiftKey: false,
  })
  eq(released, { latch: false, nextHadShiftAtStart: false }, 'releasing Shift clears hadShiftAtStart')
  const risingEdge = shouldLatchWheelOnDragOver({
    isFileDrag: true,
    wheelActive: false,
    hadShiftAtStart: false,
    shiftKey: true,
  })
  eq(risingEdge, { latch: true, nextHadShiftAtStart: false }, 'fresh Shift rising edge during file drag latches wheel')
  const notFileDrag = shouldLatchWheelOnDragOver({
    isFileDrag: false,
    wheelActive: false,
    hadShiftAtStart: false,
    shiftKey: true,
  })
  eq(notFileDrag.latch, false, 'non-file drag never latches wheel')

  // 5. drag.js setWheelLatched & hadShiftAtStart tracking
  const dragSvc = createDragService({
    getState: () => ({ selection: ['D:/a/paper.pdf'], windows: [] }),
    samePath: (a, b) => a === b,
    dirName: () => 'D:/a',
    clipboard: { dropPathsOn: () => {} },
  })
  dragSvc.startPaths({ shiftKey: true, clientX: 10, clientY: 10 }, ['D:/a/paper.pdf'])
  eq(dragSvc.hadShiftAtStart(), true, 'drag.startPaths records hadShiftAtStart when Shift held at dragstart')
  eq(dragSvc.isWheelLatched(), false, 'wheel starts unlatched')
  dragSvc.setWheelLatched(true)
  eq(dragSvc.isWheelLatched(), true, 'setWheelLatched(true) activates wheel suspend state')
  dragSvc.setWheelLatched(false)
  eq(dragSvc.isWheelLatched(), false, 'setWheelLatched(false) releases wheel suspend state')
  dragSvc.dispose()
  ok('createToasterWheel factory exists', typeof createToasterWheel === 'function')
}

async function runTask7Tests() {
  // 1. 2-Step Wizard: only 2 steps, default managed outputDir preview, rail/topbar switches, top event toggle, 1:1 live test card on step 2
  {
    const { h, React } = makeFakeReact()
    const wizMod = createToasterWizard({
      h,
      React,
      getState: () => ({ wmTheme: 'solid', toaster: { testRun: null } }),
      toasterClient: {
        cleanupTestRun: () => Promise.resolve({ ok: true }),
        startTestRun: () => Promise.resolve({ ok: true }),
        saveToaster: () => Promise.resolve({ ok: true, toaster: { id: 'w-new' } }),
        pickDirectory: () => Promise.resolve({ ok: true, path: 'D:/Custom' }),
        closeWizard: () => {},
        previewOutput: () => {},
      },
      drag: { isEmpty: () => true, getSelection: () => [] },
    })
    const step1Tree = wizMod.ToasterWizardModal({ modal: { open: true, workspaceKey: 'd:/ws' } })
    const stepPills = findNodes(step1Tree, (n) =>
      String((n.props && n.props.className) || '').includes('fm-toaster-wiz-step-pill'),
    )
    eq(stepPills.length, 2, 'v4 wizard has exactly 2 steps')
    const modeToggle = findNodes(step1Tree, (n) => n.props && n.props['data-fm-wiz-mode-toggle'] === '1')
    eq(modeToggle.length, 1, 'v4 wizard has top event-mode toggle')
    const s1Text = flattenText(step1Tree)
    ok('step 1 shows default 面包机工作区 outputDir preview', s1Text.includes('面包机工作区'))
    ok(
      'step 1 includes 常驻侧栏 & 固定桌面顶栏 switches',
      s1Text.includes('常驻侧栏') && s1Text.includes('固定桌面顶栏'),
    )
  }

  // 2. Streamlined Manager Console: card-tinted 34px list rows w/ ★ & 📌 and 📡N, NO color dot,
  //    NO Display Positions section, NO All-Outputs tab, tactile path buttons without ↗,
  //    single-line watch routes with small switch + → + ⚙ menu, NO status badges, safe delete modal
  {
    const openedDirs = []
    const railPinCalls = []
    const topbarCalls = []
    const hooks = []
    let hIdx = 0
    const sReact = {
      Fragment: 'Fragment',
      useState: (init) => {
        const idx = hIdx++
        if (!(idx in hooks)) hooks[idx] = typeof init === 'function' ? init() : init
        return [
          hooks[idx],
          (v) => {
            hooks[idx] = typeof v === 'function' ? v(hooks[idx]) : v
          },
        ]
      },
      useRef: (init) => {
        const idx = hIdx++
        if (!(idx in hooks)) hooks[idx] = { current: init }
        return hooks[idx]
      },
      useEffect: () => {},
      useLayoutEffect: () => {},
    }
    const { h } = makeFakeReact()
    const cards = [
      {
        id: 'm1',
        name: '论文总结',
        icon: '📄',
        color: '#f59e0b',
        inputMode: 'file',
        deliveryMode: 'file',
        railPinned: true,
        topbarPinned: false,
        managedOutputDir: true,
        outputDir: 'D:/Data/internal-workspace/toaster/论文总结',
        watchRoutes: [{ id: 'r1', folderPath: 'D:/Papers/Inbox', outputDir: '', enabled: true, hidden: false }],
      },
    ]
    const mgrMod = createToasterManager({
      h,
      React: sReact,
      getState: () => ({
        wmTheme: 'solid',
        toaster: {
          toasters: cards,
          placements: { byWorkspace: {}, railPrefs: { columns: 1, side: 'right' } },
          activeSummary: { byToaster: {} },
          batches: [],
          notifications: [],
        },
      }),
      toasterClient: {
        closeManager: () => {},
        openWizard: () => {},
        cleanupTestRun: () => Promise.resolve(),
        openFolder: (dir) => openedDirs.push(dir),
        setRailPinned: (id, pinned) => railPinCalls.push({ id, pinned }),
        updatePlacement: (p) => topbarCalls.push(p),
        watchOp: () => Promise.resolve({ ok: true }),
        saveToaster: () => Promise.resolve({ ok: true }),
        pickDirectory: () => Promise.resolve({ ok: true, path: 'D:/Picked' }),
      },
    })
    const renderMgr = () => {
      hIdx = 0
      return mgrMod.ToasterManagerModal({ modal: { open: true, selectedId: 'm1', workspaceKey: 'd:/ws' } })
    }
    const mgrTree = renderMgr()
    const mgrText = flattenText(mgrTree)
    eq(
      findNodes(mgrTree, (n) => String((n.props && n.props.className) || '').includes('fm-toaster-mgr-swatch')).length,
      0,
      'left card list has NO leading color dot',
    )
    eq(
      findNodes(mgrTree, (n) => n.props && n.props['data-fm-mgr-display-sec'] === '1').length,
      0,
      'manager has NO 显示位置 section',
    )
    eq(
      findNodes(mgrTree, (n) => n.props && n.props['data-fm-mgr-tray-section'] === '1').length,
      0,
      'manager has NO 全部产物 section',
    )
    ok('manager left row shows 📡1 watch indicator', mgrText.includes('📡1'))
    ok('manager has NO ↗ diagonal arrows', !mgrText.includes('↗'))
    ok(
      'manager watch route has NO 监听中/已暂停 status pill',
      !mgrText.includes('监听中') && !mgrText.includes('已暂停'),
    )
    const starBtn = findNodes(mgrTree, (n) => n.props && n.props['data-fm-mgr-star'] === 'm1')[0]
    const pinBtn = findNodes(mgrTree, (n) => n.props && n.props['data-fm-mgr-pin'] === 'm1')[0]
    ok('manager left row has ★ rail & 📌 topbar buttons', Boolean(starBtn && pinBtn))
    starBtn.props.onClick({ stopPropagation() {} })
    eq(railPinCalls, [{ id: 'm1', pinned: false }], 'clicking ★ toggles setRailPinned')
    pinBtn.props.onClick({ stopPropagation() {} })
    eq(topbarCalls[0], { op: 'pinTopbar', toasterId: 'm1' }, 'clicking 📌 toggles topbar pin')
    const outPathBtn = findNodes(mgrTree, (n) => n.props && n.props['data-fm-mgr-open-output'] === '1')[0]
    ok('output folder renders tactile clickable path button', Boolean(outPathBtn))
    outPathBtn.props.onClick()
    eq(openedDirs[0], 'D:/Data/internal-workspace/toaster/论文总结', 'clicking output folder path opens it directly')
    const routeSwitch = findNodes(mgrTree, (n) => n.props && n.props['data-fm-route-toggle'] === 'r1')[0]
    const routeGear = findNodes(mgrTree, (n) => n.props && n.props['data-fm-route-gear'] === 'r1')[0]
    ok(
      'watch route row uses role=switch & ⚙ gear menu button',
      Boolean(routeSwitch && routeSwitch.props.role === 'switch' && routeGear),
    )
    // Safe delete modal: clicking remove opens modal with unchecked managed trash checkbox
    const rmBtn = findNodes(mgrTree, (n) => n.props && n.props['data-fm-mgr-remove'] === 'm1')[0]
    rmBtn.props.onClick()
    const mgrWithDel = renderMgr()
    const delModal = findNodes(mgrWithDel, (n) => n.props && n.props['data-fm-mgr-delete-modal'] === '1')[0]
    ok('clicking 移除面包机 opens safe delete confirmation modal', Boolean(delModal))
    const trashChk = findNodes(delModal, (n) => n.props && n.props['data-fm-mgr-delete-trash-check'] === '1')[0]
    ok(
      'managedOutputDir card shows unchecked-by-default trash checkbox',
      Boolean(trashChk && trashChk.props.checked === false),
    )
  }
}

async function runReviewRegressionTests() {
  const tmpDir = makeTempDir('toaster-v4-review-')
  try {
    // Regression 1 (Critical #2): Agent job completion AND failure physically delete runs/<jobId>/ directories
    const regData = path.join(tmpDir, 'data-rundir')
    const regWs = path.join(tmpDir, 'ws-rundir')
    fs.mkdirSync(regWs, { recursive: true })
    const docA = path.join(regWs, 'ok.md')
    const docB = path.join(regWs, 'fail.md')
    fs.writeFileSync(docA, '# OK', 'utf8')
    fs.writeFileSync(docB, '# FAIL', 'utf8')
    let sidSeq = 0
    const createdRunDirs = []
    const svc = createToasterService({
      dataDir: regData,
      isActive: () => true,
      autoStartBackground: false,
      pollMs: 25,
      sessionPersistence: { delete: async () => {} },
      modelController: {
        async catalog() {
          return { default: { provider: 'deepseek', model: 'deepseek-flash' } }
        },
      },
      sessionController: {
        async create() {
          return { sessionId: `sess-reg-${++sidSeq}` }
        },
        async prompt(req) {
          const runsDir = path.join(regData, 'internal-workspace', 'toaster', 'runs')
          if (fs.existsSync(runsDir)) {
            for (const name of fs.readdirSync(runsDir)) {
              createdRunDirs.push(path.join(runsDir, name))
            }
          }
          const text = (req.content && req.content[0] && req.content[0].text) || ''
          if (text.includes('fail.md')) {
            throw new Error('simulated agent crash')
          }
        },
        async state() {
          return { running: false, busy: false }
        },
        async events() {
          return {
            records: [
              {
                event: {
                  type: 'assistant/message',
                  data: { message: { content: [{ type: 'text', text: '# Summary OK' }] } },
                },
              },
            ],
          }
        },
        cancel() {},
      },
    })
    await svc.start()
    const createdCard = (
      await svc.saveToaster({
        op: 'upsert',
        toaster: { name: '清理验证机', engine: 'agent', deliveryMode: 'file', railPinned: true },
      })
    ).toaster
    await svc.enqueue({ toasterId: createdCard.id, paths: [docA], workspacePath: regWs })
    await waitUntil(async () => {
      const st = await svc.getState({})
      const batch = (st.batches || []).find((b) => b.toasterId === createdCard.id)
      return batch && batch.jobs.every((j) => j.status === 'done')
    }, 5000)
    ok('agent job created runs/<jobId> directory during execution', createdRunDirs.length >= 1)
    const runsRoot = path.join(regData, 'internal-workspace', 'toaster', 'runs')
    await waitUntil(() => !fs.existsSync(runsRoot) || fs.readdirSync(runsRoot).length === 0, 2000)
    const remainingAfterDone = fs.existsSync(runsRoot) ? fs.readdirSync(runsRoot) : []
    eq(remainingAfterDone.length, 0, 'runs/<jobId>/ directory is physically deleted immediately on done')

    await svc.enqueue({ toasterId: createdCard.id, paths: [docB], workspacePath: regWs, duplicatePolicy: 'rerun' })
    await waitUntil(async () => {
      const st = await svc.getState({})
      const batches = (st.batches || []).filter((b) => b.toasterId === createdCard.id)
      return batches.some((b) => b.jobs.some((j) => j.status === 'error'))
    }, 5000)
    await waitUntil(() => !fs.existsSync(runsRoot) || fs.readdirSync(runsRoot).length === 0, 2000)
    const remainingAfterErr = fs.existsSync(runsRoot) ? fs.readdirSync(runsRoot) : []
    eq(remainingAfterErr.length, 0, 'runs/<jobId>/ directory is physically deleted immediately on error')

    // Regression 2 (Important #1): listFolder resolves relative outputDir against workspacePath (never process.cwd())
    const relOutDir = path.join(regWs, 'RelOut')
    fs.mkdirSync(relOutDir, { recursive: true })
    fs.writeFileSync(path.join(relOutDir, 'note.summary.md'), '# hello', 'utf8')
    const relCard = (
      await svc.saveToaster({
        op: 'upsert',
        toaster: { name: '相对路径机', outputDir: 'RelOut', managedOutputDir: false, deliveryMode: 'file' },
      })
    ).toaster
    const relListing = await svc.handleOutputs({
      op: 'listFolder',
      toasterId: relCard.id,
      subPath: '',
      workspacePath: regWs,
    })
    eq(relListing.ok, true, 'listFolder succeeds for relative outputDir with workspacePath')
    eq(relListing.rootDir, path.resolve(relOutDir), 'listFolder resolves relative outputDir under workspacePath')
    ok(
      'listFolder lists files inside workspace-relative outputDir',
      relListing.entries.some((e) => e.name === 'note.summary.md'),
    )
    const noWsListing = await svc.handleOutputs({
      op: 'listFolder',
      toasterId: relCard.id,
      subPath: '',
      workspacePath: '',
    })
    eq(
      noWsListing.isDynamic,
      true,
      'relative outputDir without workspacePath safely falls back instead of reading process.cwd()',
    )
    svc.dispose()

    // Regression 3 (Critical #3): v2 migration deduplicates same-name templates, clears placements.byWorkspace, and adopts migratedBatches in memory
    const v2Data = path.join(tmpDir, 'data-v2-mig')
    const v2StoreDir = path.join(v2Data, 'toaster')
    const v2StagingDir = path.join(v2StoreDir, 'staging', 'b-v2', 'j-v2', 'out')
    fs.mkdirSync(v2StagingDir, { recursive: true })
    const v2StagedFile = path.join(v2StagingDir, 'legacy.md')
    fs.writeFileSync(v2StagedFile, '# Legacy V2', 'utf8')
    fs.writeFileSync(
      path.join(v2StoreDir, 'templates.json'),
      JSON.stringify({
        version: 2,
        items: [
          { id: 'tpl-a', name: '同名卡片', deliveryMode: 'file' },
          { id: 'tpl-b', name: '同名卡片', deliveryMode: 'file' },
        ],
      }),
      'utf8',
    )
    fs.writeFileSync(
      path.join(v2StoreDir, 'instances.json'),
      JSON.stringify({
        version: 2,
        items: [
          { id: 'inst-a', templateId: 'tpl-a', scope: 'workspace', workspaceKey: 'd:/old-ws', outputMode: 'tray' },
        ],
      }),
      'utf8',
    )
    fs.writeFileSync(
      path.join(v2StoreDir, 'placements.json'),
      JSON.stringify({ version: 2, byWorkspace: { 'd:/old-ws': ['tpl-a'] }, railPrefs: { columns: 1 } }),
      'utf8',
    )
    fs.writeFileSync(
      path.join(v2StoreDir, 'batches.json'),
      JSON.stringify({
        version: 2,
        batches: [
          {
            id: 'b-v2',
            toasterId: 'tpl-a',
            status: 'done',
            jobs: [
              {
                id: 'j-v2',
                status: 'done',
                outputs: [{ id: 'o-v2', name: 'legacy.md', path: v2StagedFile, status: 'tray', createdAt: 100 }],
              },
            ],
          },
        ],
        notifications: [],
        seenByToaster: {},
      }),
      'utf8',
    )
    const v2Svc = createToasterService({ dataDir: v2Data, isActive: () => true, autoStartBackground: false })
    await v2Svc.start()
    const v2State = await v2Svc.getState({})
    eq(
      Object.keys(v2State.placements.byWorkspace || {}).length,
      0,
      'v2 migration clears placements.byWorkspace in memory and on disk',
    )
    const cardA = v2State.toasters.find((t) => t.id === 'tpl-a')
    const cardB = v2State.toasters.find((t) => t.id === 'tpl-b')
    ok(
      'v2 migration assigns distinct managed outputDir to duplicate-name templates',
      Boolean(cardA && cardB && cardA.outputDir !== cardB.outputDir),
    )
    const migOut = v2State.batches[0].jobs[0].outputs[0]
    eq(migOut.status, 'stored', 'v2 migration adopts migratedBatches in memory immediately on first run')
    ok(
      'v2 migrated output moved out of staging into card outputDir',
      fs.existsSync(migOut.path) && migOut.path.startsWith(cardA.outputDir),
    )
    v2Svc.dispose()

    // Regression 4 (Important #6 & Minor #3): Popover defers previewOutput from onPointerDown to onClick & guards placeholder title click
    const { h, React } = makeFakeReact()
    const previewed = []
    const openedDirs = []
    const tips = []
    const popMod = createToasterPopover({
      h,
      React,
      setTip: (msg) => tips.push(msg),
      getState: () => ({ globalNativePending: [], toaster: { promotedSessions: {} } }),
      toasterClient: {
        openFolder: (dir) => openedDirs.push(dir),
        previewOutput: (out) => previewed.push(out.path),
        updatePlacement: () => Promise.resolve({ ok: true }),
        control: () => Promise.resolve({ ok: true }),
        dismissJob: () => Promise.resolve({ ok: true }),
        clearErrors: () => Promise.resolve({ ok: true }),
        handleOutputs: () => Promise.resolve({ ok: true }),
        listFolder: () => Promise.resolve({ ok: true, entries: [] }),
        openManager: () => {},
      },
    })
    const dynTree = popMod.ToasterPopover({
      toaster: { id: 't-dyn', name: '动态目录', icon: '📄', outputDir: '{{source_dir}}', deliveryMode: 'file' },
      summary: { status: 'idle' },
      batches: [
        {
          id: 'b-p',
          toasterId: 't-dyn',
          jobs: [
            {
              id: 'j-p',
              status: 'done',
              outputs: [
                { id: 'o-p', name: 'paper.summary.md', path: 'D:/Out/paper.summary.md', size: 80, status: 'tray' },
              ],
            },
          ],
        },
      ],
      notifications: [],
      onClose: () => {},
    })
    const titleBtn = findNodes(dynTree, (n) => n.props && n.props['data-fm-toaster-title-open-dir'] === '1')[0]
    titleBtn.props.onClick({ stopPropagation() {} })
    eq(
      openedDirs.length,
      0,
      'placeholder {{source_dir}} with no landed listing does NOT call openFolder with literal placeholder',
    )
    ok('placeholder title click gives friendly tip', tips.length >= 1)

    const fileTile = findNodes(dynTree, (n) => n.props && n.props['data-fm-toaster-item-kind'] === 'file')[0]
    ok('popover renders file item tile', Boolean(fileTile))
    fileTile.props.onPointerDown({ button: 0, stopPropagation() {}, target: {} })
    eq(previewed.length, 0, 'onPointerDown selects file for drag-out WITHOUT prematurely firing previewOutput')
    fileTile.props.onClick({ stopPropagation() {}, target: {} })
    eq(previewed.length, 1, 'onClick fires previewOutput immediately on clean click')

    // Regression 5 (Black screen on agent testRun): Wizard Step 2 & Manager Advanced Drawer must NEVER pass
    // liveStream `{ kind, icon, text }` objects directly as React children (React Error #31 -> full-app black screen).
    const assertNoPlainObjectChildren = (node, label) => {
      if (node === null || node === undefined || typeof node === 'boolean') return
      if (typeof node === 'string' || typeof node === 'number') return
      if (Array.isArray(node)) {
        for (const item of node) assertNoPlainObjectChildren(item, label)
        return
      }
      if (typeof node === 'object') {
        ok(
          `${label}: React child must be a VNode (has type & children), not a plain object (${Object.keys(node).join(',')})`,
          typeof node.type === 'string' || typeof node.type === 'function',
        )
        if (Array.isArray(node.children)) {
          for (const c of node.children) assertNoPlainObjectChildren(c, label)
        }
      }
    }
    const mockAgentLiveStream = {
      subscribe: () => () => {},
      getJobStream: (jid) =>
        jid === 'testjob-agent-1'
          ? {
              lines: [
                { kind: 'reasoning', icon: '✦', text: '正在通读文档结构…' },
                { kind: 'output', icon: '✎', text: '已生成摘要初稿' },
              ],
              activity: 'output',
            }
          : { lines: [], activity: 'running' },
      getCardActivity: (tid) => (tid === '__test_run__' ? 'output' : ''),
    }
    const agentTestRun = {
      runId: 'test-agent-1',
      jobId: 'testjob-agent-1',
      status: 'running',
      sessionId: 'sess-agent-test-1',
      outputs: [],
      notification: null,
      liveSnippet: '',
    }
    {
      const { h: hw, React: Rw } = makeFakeReact({ 0: 2 })
      const wiz = createToasterWizard({
        h: hw,
        React: Rw,
        getState: () => ({ wmTheme: 'solid', toaster: { testRun: agentTestRun } }),
        liveStream: mockAgentLiveStream,
        toasterClient: {
          cleanupTestRun: () => Promise.resolve({ ok: true }),
          startTestRun: () => Promise.resolve({ ok: true }),
          saveToaster: () => Promise.resolve({ ok: true }),
          closeWizard: () => {},
          previewOutput: () => {},
        },
        drag: { isEmpty: () => true, getSelection: () => [] },
      })
      const tree = wiz.ToasterWizardModal({ modal: { open: true, workspaceKey: 'd:/ws' } })
      assertNoPlainObjectChildren(tree, 'Wizard Step 2 with live agent stream')
      const txt = flattenText(tree)
      ok(
        'Wizard Step 2 renders agent live stream icon & text strings cleanly',
        txt.includes('正在通读文档结构…') && txt.includes('已生成摘要初稿'),
      )
    }
    {
      const { h: hm, React: Rm } = makeFakeReact({ 6: true }) // advancedOpen = true
      const mgr = createToasterManager({
        h: hm,
        React: Rm,
        getState: () => ({
          wmTheme: 'solid',
          toaster: {
            toasters: [
              {
                id: 'm-ag',
                name: 'Agent卡片',
                icon: '📄',
                color: '#f59e0b',
                inputMode: 'file',
                deliveryMode: 'file',
                outputDir: 'D:/Out',
                watchRoutes: [],
              },
            ],
            placements: { byWorkspace: {}, railPrefs: { columns: 1, side: 'right' } },
            activeSummary: { byToaster: {} },
            batches: [],
            notifications: [],
            testRun: agentTestRun,
          },
        }),
        liveStream: mockAgentLiveStream,
        toasterClient: {
          closeManager: () => {},
          openWizard: () => {},
          openFolder: () => {},
          cleanupTestRun: () => Promise.resolve({ ok: true }),
          startTestRun: () => Promise.resolve({ ok: true }),
          updatePlacement: () => Promise.resolve({ ok: true }),
          watchOp: () => Promise.resolve({ ok: true }),
          saveToaster: () => Promise.resolve({ ok: true }),
          previewOutput: () => {},
        },
        drag: { isEmpty: () => true, getSelection: () => [] },
      })
      const tree = mgr.ToasterManagerModal({ modal: { open: true, selectedId: 'm-ag', workspaceKey: 'd:/ws' } })
      assertNoPlainObjectChildren(tree, 'Manager Advanced Drawer with live agent stream')
      const txt = flattenText(tree)
      ok(
        'Manager Advanced Drawer renders agent live stream icon & text strings cleanly',
        txt.includes('正在通读文档结构…') && txt.includes('已生成摘要初稿'),
      )
    }
    // Also verify finished agent testRun (status === 'done') renders outputs without stale object children
    {
      const doneTestRun = Object.assign({}, agentTestRun, {
        status: 'done',
        outputs: [
          { id: 'to-done', name: 'paper.summary.md', path: 'D:/tmp/paper.summary.md', size: 256, status: 'landed' },
        ],
      })
      const { h: hw, React: Rw } = makeFakeReact({ 0: 2 })
      const wizDone = createToasterWizard({
        h: hw,
        React: Rw,
        getState: () => ({ wmTheme: 'solid', toaster: { testRun: doneTestRun } }),
        liveStream: mockAgentLiveStream,
        toasterClient: {
          cleanupTestRun: () => Promise.resolve({ ok: true }),
          startTestRun: () => Promise.resolve({ ok: true }),
          saveToaster: () => Promise.resolve({ ok: true }),
          closeWizard: () => {},
          previewOutput: () => {},
        },
        drag: { isEmpty: () => true, getSelection: () => [] },
      })
      const doneTree = wizDone.ToasterWizardModal({ modal: { open: true, workspaceKey: 'd:/ws' } })
      assertNoPlainObjectChildren(doneTree, 'Wizard Step 2 after agent testRun finishes')
      ok(
        'Wizard Step 2 hides running stream box and renders outputs once agent testRun is done',
        flattenText(doneTree).includes('paper.summary.md') && !flattenText(doneTree).includes('正在通读文档结构…'),
      )
    }

    // Regression 6 (Marquee height-oscillation bug): selecting items in Morph A popover places 已选 N + trash SVG
    // button inside fixed-height `.fm-toaster-pop-head` and NEVER inserts a height-changing bar above the file grid.
    {
      const slots = []
      let slotIdx = 0
      const stateful = {
        h: (type, props, ...children) => ({
          type,
          props: props || {},
          children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
        }),
        React: {
          Fragment: 'Fragment',
          useState: (init) => {
            const idx = slotIdx++
            if (!(idx in slots)) slots[idx] = typeof init === 'function' ? init() : init
            return [
              slots[idx],
              (next) => {
                slots[idx] = typeof next === 'function' ? next(slots[idx]) : next
              },
            ]
          },
          useRef: (init) => {
            const idx = slotIdx++
            if (!(idx in slots)) slots[idx] = { current: init }
            return slots[idx]
          },
          useEffect: () => {},
          useLayoutEffect: () => {},
        },
        reset: () => {
          slotIdx = 0
        },
      }
      const trashed = []
      const popMod2 = createToasterPopover({
        h: stateful.h,
        React: stateful.React,
        getState: () => ({ globalNativePending: [], toaster: { promotedSessions: {} } }),
        toasterClient: {
          openFolder: () => {},
          previewOutput: () => {},
          updatePlacement: () => Promise.resolve({ ok: true }),
          control: () => Promise.resolve({ ok: true }),
          dismissJob: () => Promise.resolve({ ok: true }),
          clearErrors: () => Promise.resolve({ ok: true }),
          handleOutputs: (p) => {
            trashed.push(p)
            return Promise.resolve({ ok: true })
          },
          listFolder: () => Promise.resolve({ ok: true, entries: [] }),
          openManager: () => {},
        },
      })
      const renderPop = () => {
        stateful.reset()
        return popMod2.ToasterPopover({
          toaster: { id: 't-sel', name: '框选验证', icon: '📄', outputDir: 'D:/Out', deliveryMode: 'file' },
          summary: { status: 'idle' },
          batches: [
            {
              id: 'b-sel',
              toasterId: 't-sel',
              jobs: [
                {
                  id: 'j-sel',
                  status: 'done',
                  outputs: [
                    { id: 'o1', name: 'a.md', path: 'D:/Out/a.md', size: 10, status: 'tray' },
                    { id: 'o2', name: 'b.md', path: 'D:/Out/b.md', size: 20, status: 'tray' },
                  ],
                },
              ],
            },
          ],
          notifications: [],
          onClose: () => {},
        })
      }
      const beforeTree = renderPop()
      const tiles = findNodes(beforeTree, (n) => n.props && n.props['data-fm-toaster-item-kind'] === 'file')
      eq(tiles.length, 2, 'renders 2 selectable output tiles')
      tiles[0].props.onPointerDown({ button: 0, stopPropagation() {}, target: { closest: () => null } })
      const afterTree = renderPop()
      const headNode = findNodes(afterTree, (n) => n.props && n.props.className === 'fm-toaster-pop-head')[0]
      eq(
        findNodes(headNode, (n) => n.props && n.props['data-fm-toaster-count'] === '1').length,
        1,
        'selected count pill renders inside fixed-height header',
      )
      const headTrashBtn = findNodes(headNode, (n) => n.props && n.props['data-fm-toaster-trash-selected'] === '1')[0]
      ok('trash icon button renders inside fixed-height header', Boolean(headTrashBtn))
      eq(findNodes(headTrashBtn, (n) => n.type === 'svg').length, 1, 'header trash button renders SVG icon')
      eq(
        findNodes(afterTree, (n) => n.props && n.props['data-fm-toaster-toolbar'] === '1').length,
        0,
        'no extra selection bar mounts in body (prevents marquee height oscillation)',
      )
      headTrashBtn.props.onClick({ stopPropagation() {} })
      eq(trashed.length, 1, 'clicking header trash button deletes selected items')
      eq(trashed[0].op, 'trash', 'header trash button sends trash op')
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

async function runPerCardRepositoryAndCodeSeamTests() {
  const tmpDir = makeTempDir('toaster-v5-repo-')
  try {
    // 1. Path traversal guard for `code.entry`
    const fakeCardDir = path.join(tmpDir, 'card-jail')
    eq(
      resolveCardCodeEntryPath(fakeCardDir, './handler.mjs'),
      path.join(fakeCardDir, 'handler.mjs'),
      'relative code.entry resolves inside card config dir',
    )
    eq(resolveCardCodeEntryPath(fakeCardDir, '../escape.mjs'), '', 'code.entry rejecting .. traversal outside card dir')
    eq(
      resolveCardCodeEntryPath(fakeCardDir, path.join(tmpDir, 'abs.mjs')),
      '',
      'code.entry rejecting absolute paths outside card dir',
    )

    // 2. Unified directory traversal: arbitrary dirName, hand-authored defaults, bad JSON isolation, duplicate ID skip, external code hash
    const repoDataDir = path.join(tmpDir, 'data-traverse')
    const toastersRoot = path.join(repoDataDir, 'toaster', 'toasters')
    const handDir = path.join(toastersRoot, 'custom-hand-folder')
    const brokenDir = path.join(toastersRoot, 'broken-card')
    const dupDir = path.join(toastersRoot, 'z-dup-card')
    fs.mkdirSync(handDir, { recursive: true })
    fs.mkdirSync(brokenDir, { recursive: true })
    fs.mkdirSync(dupDir, { recursive: true })

    const handScriptPath = path.join(handDir, 'handler.mjs')
    fs.writeFileSync(handScriptPath, 'export default async function run() { return { replyText: "v1" } }\n', 'utf8')
    const handConfigPath = path.join(handDir, 'toaster.json')
    fs.writeFileSync(
      handConfigPath,
      JSON.stringify(
        {
          schemaVersion: 5,
          id: 'hand-card',
          name: '手工自定义卡',
          engine: 'code',
          code: { mode: 'script-only', runtime: 'node', entry: './handler.mjs', script: '' },
          deliveryMode: 'notification',
          prompt: '',
        },
        null,
        2,
      ),
      'utf8',
    )
    fs.writeFileSync(path.join(brokenDir, 'toaster.json'), '{ invalid json', 'utf8')
    fs.writeFileSync(
      path.join(dupDir, 'toaster.json'),
      JSON.stringify({ schemaVersion: 5, id: 'hand-card', name: '重复ID卡' }, null, 2),
      'utf8',
    )

    const logs = []
    const svc = createToasterService({
      dataDir: repoDataDir,
      isActive: () => true,
      autoStartBackground: false,
      onLog: (ev) => logs.push(ev),
    })
    await svc.start()
    const st1 = await svc.getState({})
    eq(st1.toasters.length, 1, 'unified traversal loads valid hand-authored card and skips malformed & duplicate cards')
    ok(
      'malformed toaster.json logged and left untouched on disk',
      logs.some((e) => e && e.event === 'toaster-config-invalid') &&
        fs.existsSync(path.join(brokenDir, 'toaster.json')),
    )
    ok(
      'duplicate toaster ID logged and second directory skipped',
      logs.some((e) => e && e.event === 'toaster-config-duplicate-id' && e.id === 'hand-card'),
    )
    const handCard = st1.toasters[0]
    eq(handCard.id, 'hand-card', 'hand-authored card preserves declared id')
    eq(handCard.railPinned, true, 'hand-authored card without placement defaults to railPinned: true')
    eq(handCard.topbarPinned, false, 'hand-authored card defaults to topbarPinned: false')
    eq(handCard.configPath, handConfigPath, 'configPath tracks arbitrary hand-authored directory')
    eq(handCard.codeEntryPath, handScriptPath, 'codeEntryPath resolved relative to card config dir')

    // External script edit automatically changes versionHash on reload
    const hashBeforeScriptEdit = handCard.versionHash
    fs.writeFileSync(
      handScriptPath,
      'export default async function run() { return { replyText: "v2-changed" } }\n',
      'utf8',
    )
    const probeStore = createToasterStore({ dataDir: repoDataDir })
    const reloaded = await probeStore.loadToasters()
    ok(
      'editing external code.entry script changes versionHash for dedup invalidation',
      reloaded.toasters[0].versionHash !== hashBeforeScriptEdit,
    )

    // Renaming card updates toaster.json in-place without moving arbitrary folder
    const renamed = await svc.saveToaster({ id: 'hand-card', name: '改名后的手工卡' })
    ok('rename succeeded', Boolean(renamed && renamed.ok))
    eq(renamed.toaster.configPath, handConfigPath, 'rename writes in-place to original card directory')
    eq(
      JSON.parse(fs.readFileSync(handConfigPath, 'utf8')).name,
      '改名后的手工卡',
      'in-place toaster.json reflects renamed title',
    )

    // 3. Zero churn on toaster.json for UI layout & volatile runtime state mutations
    const rawBeforeLayout = fs.readFileSync(handConfigPath, 'utf8')
    await svc.updatePlacement({ op: 'unpinRail', toasterId: 'hand-card' })
    await svc.updatePlacement({ op: 'pinTopbar', toasterId: 'hand-card' })
    await svc.updatePlacement({ op: 'dismissEphemeralTopbar', toasterId: 'hand-card' })
    eq(
      fs.readFileSync(handConfigPath, 'utf8'),
      rawBeforeLayout,
      'pinRail / pinTopbar / dismissEphemeralTopbar never rewrite per-card toaster.json',
    )
    const rawPlacements = JSON.parse(fs.readFileSync(path.join(repoDataDir, 'toaster', 'placements.json'), 'utf8'))
    eq(rawPlacements.cards['hand-card'].railPinned, false, 'placements.json persists railPinned change')
    eq(rawPlacements.cards['hand-card'].topbarPinned, true, 'placements.json persists topbarPinned change')
    const rawRuntime = JSON.parse(fs.readFileSync(path.join(repoDataDir, 'toaster', 'runtime-state.json'), 'utf8'))
    ok('runtime-state.json persists dismissedTopbarAt', Number(rawRuntime.toasters['hand-card'].dismissedTopbarAt) > 0)

    // Bind watch route: declarative route goes to toaster.json; baselineFiles go ONLY to runtime-state.json
    const watchDir = path.join(tmpDir, 'watch-folder')
    fs.mkdirSync(watchDir, { recursive: true })
    fs.writeFileSync(path.join(watchDir, 'existing.pdf'), 'hello', 'utf8')
    const bound = await svc.handleWatch({ op: 'bind', toasterId: 'hand-card', folderPath: watchDir })
    ok('watch route bound cleanly', Boolean(bound && bound.ok))
    const rawAfterBind = JSON.parse(fs.readFileSync(handConfigPath, 'utf8'))
    eq(rawAfterBind.watchRoutes.length, 1, 'declarative watchRoute saved into per-card toaster.json')
    eq(
      rawAfterBind.watchRoutes[0].baselineFiles,
      undefined,
      'watch baselineFiles are strictly excluded from per-card toaster.json',
    )
    const rtAfterBind = JSON.parse(fs.readFileSync(path.join(repoDataDir, 'toaster', 'runtime-state.json'), 'utf8'))
    const routeId = bound.route.id
    eq(
      rtAfterBind.toasters['hand-card'].routes[routeId].baselineFiles.length,
      1,
      'watch baselineFiles persisted cleanly in runtime-state.json',
    )

    // Restart hydrates merged config + layout + runtime state seamlessly
    svc.dispose()
    const svcRestart = createToasterService({ dataDir: repoDataDir, isActive: () => true, autoStartBackground: false })
    await svcRestart.start()
    const stRestart = await svcRestart.getState({})
    const hRestart = stRestart.toasters.find((t) => t.id === 'hand-card')
    eq(hRestart.railPinned, false, 'restart restores railPinned from placements.json')
    eq(hRestart.topbarPinned, true, 'restart restores topbarPinned from placements.json')
    ok('restart restores dismissedTopbarAt from runtime-state.json', Number(hRestart.dismissedTopbarAt) > 0)
    eq(hRestart.watchRoutes[0].baselineFiles.length, 1, 'restart restores baselineFiles from runtime-state.json')

    // Safe delete: removing card removes toaster.json, prunes layout/runtime, and preserves user custom script file!
    const createdNormal = await svcRestart.saveToaster({ name: '普通可删卡', prompt: 'hi' })
    const normalCardDir = path.dirname(createdNormal.toaster.configPath)
    ok('UI-created card saved under stable id directory', fs.existsSync(createdNormal.toaster.configPath))
    await svcRestart.saveToaster({ op: 'remove', id: createdNormal.toaster.id })
    ok('removing card with no extra scripts removes its empty config directory', !fs.existsSync(normalCardDir))
    await svcRestart.saveToaster({ op: 'remove', id: 'hand-card' })
    ok('removing hand-card deletes its toaster.json', !fs.existsSync(handConfigPath))
    ok('removing hand-card preserves sibling user-authored handler.mjs', fs.existsSync(handScriptPath))
    svcRestart.dispose()

    // 4. Legacy v4 monolithic toasters.json auto-migrates and deletes old toasters.json
    const v4MigDir = path.join(tmpDir, 'data-v4-mig')
    fs.mkdirSync(path.join(v4MigDir, 'toaster'), { recursive: true })
    const v4LegacyPath = path.join(v4MigDir, 'toaster', 'toasters.json')
    fs.writeFileSync(
      v4LegacyPath,
      JSON.stringify({
        version: 4,
        schemaVersion: 4,
        items: [
          {
            id: 'legacy-v4-a',
            name: '旧v4卡片',
            outputDir: path.join(v4MigDir, 'out-a'),
            railPinned: false,
            topbarPinned: true,
            scheduleState: { lastRunAt: 123456, lastDailyKey: '2026-11-28', lastSilentAt: 0 },
            watchRoutes: [],
          },
        ],
      }),
      'utf8',
    )
    const v4Svc = createToasterService({ dataDir: v4MigDir, isActive: () => true, autoStartBackground: false })
    await v4Svc.start()
    const v4State = await v4Svc.getState({})
    eq(v4State.toasters.length, 1, 'v4 monolithic migration loads all cards')
    eq(v4State.toasters[0].id, 'legacy-v4-a', 'v4 migration preserves id')
    eq(v4State.toasters[0].railPinned, false, 'v4 migration preserves railPinned')
    eq(v4State.toasters[0].topbarPinned, true, 'v4 migration preserves topbarPinned')
    eq(
      v4State.toasters[0].scheduleState.lastRunAt,
      123456,
      'v4 migration preserves scheduleState in runtime-state.json',
    )
    ok('legacy v4 toasters.json deleted after atomic per-card split', !fs.existsSync(v4LegacyPath))
    ok(
      'per-card file created for migrated v4 card',
      fs.existsSync(path.join(v4MigDir, 'toaster', 'toasters', 'legacy-v4-a', 'toaster.json')),
    )
    v4Svc.dispose()

    // 5. UI round-trip preservation (`draftToToasterPayload` preserves `engine: 'code'` and `code` config)
    const codePayload = draftToToasterPayload({
      name: '代码卡',
      engine: 'code',
      code: { mode: 'pre-script', runtime: 'python', entry: './prep.py', script: 'print(1)' },
      extensionsText: '.csv, .json',
      excludeGlobs: ['**/tmp/**'],
      maxSizeMb: 42,
      trigger: { kind: 'interval', intervalMinutes: 30, cooldownMinutes: 5, paused: true },
    })
    eq(codePayload.engine, 'code', 'draftToToasterPayload preserves engine: code instead of overwriting to agent')
    eq(codePayload.code.mode, 'pre-script', 'draftToToasterPayload preserves code.mode')
    eq(codePayload.code.runtime, 'python', 'draftToToasterPayload preserves code.runtime')
    eq(codePayload.code.entry, './prep.py', 'draftToToasterPayload preserves code.entry')
    eq(codePayload.trigger.paused, true, 'draftToToasterPayload preserves trigger.paused')

    // 6. Injectable `codeRunner` execution seam (`script-only`, `pre-script`, `post-script`, `testRun`)
    const seamDir = path.join(tmpDir, 'data-code-seam')
    const sampleIn = path.join(tmpDir, 'sample.md')
    fs.writeFileSync(sampleIn, '# Source Input\n', 'utf8')
    const runnerCalls = []
    let llmSeenPrompt = ''
    const seamSvc = createToasterService({
      dataDir: seamDir,
      isActive: () => true,
      autoStartBackground: false,
      llm: {
        async *stream(req) {
          llmSeenPrompt = JSON.stringify(req)
          yield { type: 'text', text: 'LLM_BASE_REPLY' }
        },
      },
      codeRunner: async (ctx) => {
        runnerCalls.push({ phase: ctx.phase, entry: ctx.code.entry, isTestRun: ctx.isTestRun })
        if (ctx.phase === 'script-only') {
          fs.mkdirSync(ctx.outputDir, { recursive: true })
          const outFile = path.join(ctx.outputDir, 'custom-out.md')
          fs.writeFileSync(outFile, '# Script Output\n', 'utf8')
          return {
            outputFiles: [{ name: 'custom-out.md', path: outFile, size: 16 }],
            replyText: 'SCRIPT_DONE',
          }
        }
        if (ctx.phase === 'pre-script') {
          return { promptOverride: 'INJECTED_PRE_PROMPT' }
        }
        if (ctx.phase === 'post-script') {
          return { replyText: `${ctx.result.replyText} + POST_HOOK` }
        }
        return null
      },
    })
    await seamSvc.start()

    // 6a. script-only via injected codeRunner
    const outCodeDir = path.join(tmpDir, 'out-code')
    const scriptCard = (
      await seamSvc.saveToaster({
        name: '纯代码卡',
        engine: 'code',
        code: { mode: 'script-only', runtime: 'node', entry: './run.mjs' },
        deliveryMode: 'file',
        outputDir: outCodeDir,
      })
    ).toaster
    await seamSvc.enqueue({ toasterId: scriptCard.id, paths: [sampleIn], workspacePath: tmpDir })
    for (let i = 0; i < 40; i += 1) {
      const s = await seamSvc.getState({})
      if (s.activeSummary.totalActive === 0) break
      await new Promise((r) => setTimeout(r, 20))
    }
    const afterScript = await seamSvc.getState({})
    const scriptBatch = afterScript.batches.find((b) => b.toasterId === scriptCard.id)
    eq(scriptBatch.jobs[0].status, 'done', 'script-only job completes cleanly via injected codeRunner seam')
    eq(scriptBatch.jobs[0].outputs.length, 1, 'script-only job lands output file into outputDir')
    ok('script-only output file exists in outputDir', fs.existsSync(scriptBatch.jobs[0].outputs[0].path))

    // 6b. pre-script prompt override before LLM
    const preCard = (
      await seamSvc.saveToaster({
        name: '前置脚本卡',
        engine: 'llm',
        model: 'deepseek-flash',
        code: { mode: 'pre-script', runtime: 'node', entry: './pre.mjs' },
        deliveryMode: 'notification',
        prompt: 'ORIGINAL_PROMPT',
      })
    ).toaster
    await seamSvc.enqueue({ toasterId: preCard.id, paths: [sampleIn], workspacePath: tmpDir })
    for (let i = 0; i < 40; i += 1) {
      const s = await seamSvc.getState({})
      if (s.activeSummary.totalActive === 0) break
      await new Promise((r) => setTimeout(r, 20))
    }
    ok('pre-script promptOverride reached LLM adapter', llmSeenPrompt.includes('INJECTED_PRE_PROMPT'))

    // 6c. post-script transforms replyText after LLM
    const postCard = (
      await seamSvc.saveToaster({
        name: '后置脚本卡',
        engine: 'llm',
        model: 'deepseek-flash',
        code: { mode: 'post-script', runtime: 'node', entry: './post.mjs' },
        deliveryMode: 'notification',
        prompt: 'POST_TEST',
      })
    ).toaster
    await seamSvc.enqueue({ toasterId: postCard.id, paths: [sampleIn], workspacePath: tmpDir })
    for (let i = 0; i < 40; i += 1) {
      const s = await seamSvc.getState({})
      if (s.activeSummary.totalActive === 0) break
      await new Promise((r) => setTimeout(r, 20))
    }
    const postState = await seamSvc.getState({})
    const postNotif = postState.notifications.find((n) => n.toasterId === postCard.id)
    ok('post-script modified final notification replyText', Boolean(postNotif && postNotif.body.includes('POST_HOOK')))

    // 6d. testRun parity via codeRunner seam
    await seamSvc.control({
      op: 'testRunStart',
      draftToaster: {
        id: scriptCard.id,
        name: '试运行代码卡',
        engine: 'code',
        code: { mode: 'script-only', runtime: 'node', entry: './run.mjs' },
        deliveryMode: 'file',
      },
      paths: [sampleIn],
      workspacePath: tmpDir,
    })
    for (let i = 0; i < 40; i += 1) {
      const s = await seamSvc.getState({})
      if (s.testRun && s.testRun.status !== 'running') break
      await new Promise((r) => setTimeout(r, 20))
    }
    const testRunSt = await seamSvc.getState({})
    eq(testRunSt.testRun.status, 'done', 'testRunStart runs script-only cleanly through the same codeRunner seam')
    ok(
      'codeRunner observed isTestRun: true during testRun',
      runnerCalls.some((c) => c.phase === 'script-only' && c.isTestRun === true),
    )
    await seamSvc.control({ op: 'testRunCleanup' })
    seamSvc.dispose()
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

async function runReloadConfigsSeamTests() {
  const tmpDir = makeTempDir('toaster-v5-reload-')
  try {
    const dataDir = path.join(tmpDir, 'data')
    const watchDir = path.join(tmpDir, 'watch-src')
    const dirA = path.join(tmpDir, 'cycle-a')
    const dirB = path.join(tmpDir, 'cycle-b')
    fs.mkdirSync(watchDir, { recursive: true })
    fs.mkdirSync(dirA, { recursive: true })
    fs.mkdirSync(dirB, { recursive: true })
    fs.writeFileSync(path.join(watchDir, 'seed.pdf'), 'seed-pdf', 'utf8')

    const svc = createToasterService({
      dataDir,
      isActive: () => true,
      autoStartBackground: false,
    })
    await svc.start()
    const st0 = await svc.getState({})
    const expectedRoot = path.join(dataDir, 'toaster', 'toasters')
    eq(st0.toastersRoot, expectedRoot, 'getState exposes toastersRoot for Manager Card Dev links')
    eq(st0.toasters.length, 1, 'fresh start seeds default card')

    // Bind a watch route so baselineFiles exist in runtime-state.json
    const bound = await svc.handleWatch({ op: 'bind', toasterId: 'preset-paper-summary', folderPath: watchDir })
    ok('bound watch route before reload', Boolean(bound && bound.ok))

    // External disk edits: edit seeded card + add code.entry, drop new hand-authored card, drop broken & duplicate dirs
    const seedCfgPath = path.join(expectedRoot, 'preset-paper-summary', 'toaster.json')
    const seedHookPath = path.join(expectedRoot, 'preset-paper-summary', 'hook.mjs')
    fs.writeFileSync(seedHookPath, 'export default () => "v1"\n', 'utf8')
    const seedJson = JSON.parse(fs.readFileSync(seedCfgPath, 'utf8'))
    seedJson.name = '外改论文总结'
    seedJson.code = { mode: 'none', runtime: 'node', entry: './hook.mjs', script: '' }
    fs.writeFileSync(seedCfgPath, JSON.stringify(seedJson, null, 2), 'utf8')

    const extDir = path.join(expectedRoot, 'my-new-card')
    const badDir = path.join(expectedRoot, 'bad-dir')
    const dupDir = path.join(expectedRoot, 'z-dup-dir')
    fs.mkdirSync(extDir, { recursive: true })
    fs.mkdirSync(badDir, { recursive: true })
    fs.mkdirSync(dupDir, { recursive: true })
    fs.writeFileSync(
      path.join(extDir, 'toaster.json'),
      JSON.stringify({ schemaVersion: 5, id: 'ext-card', name: '外部新增卡', prompt: 'hello' }, null, 2),
      'utf8',
    )
    fs.writeFileSync(path.join(badDir, 'toaster.json'), '{ broken json', 'utf8')
    fs.writeFileSync(
      path.join(dupDir, 'toaster.json'),
      JSON.stringify({ schemaVersion: 5, id: 'ext-card', name: '重复卡' }, null, 2),
      'utf8',
    )

    const rel1 = await svc.control({ op: 'reloadConfigs' })
    ok('reloadConfigs succeeds on external edits', Boolean(rel1 && rel1.ok))
    eq(rel1.count, 2, 'reloadConfigs discovers new valid card alongside edited card')
    eq(rel1.added, ['ext-card'], 'reloadConfigs reports newly discovered card id')
    eq(rel1.removed, [], 'reloadConfigs reports zero removed cards')
    eq(rel1.warnings.length, 2, 'reloadConfigs returns structured warnings for invalid JSON and duplicate ID')
    ok(
      'warnings contain INVALID_CONFIG and DUPLICATE_ID codes',
      rel1.warnings.some((w) => w.code === 'INVALID_CONFIG' && w.dirName === 'bad-dir') &&
        rel1.warnings.some((w) => w.code === 'DUPLICATE_ID' && w.dirName === 'z-dup-dir'),
    )
    const reloadedSeed = rel1.toasters.find((t) => t.id === 'preset-paper-summary')
    eq(reloadedSeed.name, '外改论文总结', 'reloadConfigs picks up externally edited name without restart')
    eq(reloadedSeed.codeEntryPath, seedHookPath, 'reloadConfigs resolves external code.entry path')
    eq(
      reloadedSeed.watchRoutes[0].baselineFiles.length,
      1,
      'reloadConfigs preserves live watch baselineFiles across reload',
    )

    // External edit to hook.mjs updates versionHash on reload
    const hashV1 = reloadedSeed.versionHash
    fs.writeFileSync(seedHookPath, 'export default () => "v2-updated"\n', 'utf8')
    const relHash = await svc.control({ op: 'reloadConfigs' })
    ok(
      'reloadConfigs recomputes versionHash when external code.entry script changes',
      relHash.toasters.find((t) => t.id === 'preset-paper-summary').versionHash !== hashV1,
    )

    // DAG cycle introduced on disk must be rejected with full rollback (preserving memory & dirById!)
    const seedBeforeCycle = fs.readFileSync(seedCfgPath, 'utf8')
    const extCfgPath = path.join(extDir, 'toaster.json')
    const extBeforeCycle = fs.readFileSync(extCfgPath, 'utf8')
    const cycSeed = JSON.parse(seedBeforeCycle)
    cycSeed.outputDir = dirB
    cycSeed.watchRoutes = [{ id: 'rc-a', folderPath: dirA, enabled: true, outputDir: '' }]
    fs.writeFileSync(seedCfgPath, JSON.stringify(cycSeed, null, 2), 'utf8')
    const cycExt = JSON.parse(extBeforeCycle)
    cycExt.outputDir = dirA
    cycExt.watchRoutes = [{ id: 'rc-b', folderPath: dirB, enabled: true, outputDir: '' }]
    fs.writeFileSync(extCfgPath, JSON.stringify(cycExt, null, 2), 'utf8')

    const relCycle = await svc.control({ op: 'reloadConfigs' })
    eq(relCycle.ok, false, 'reloadConfigs rejects disk-edited watch DAG cycle')
    eq(relCycle.code, 'PIPELINE_CYCLE', 'reloadConfigs returns PIPELINE_CYCLE error code')
    const afterRejected = await svc.getState({})
    eq(
      afterRejected.toasters.find((t) => t.id === 'preset-paper-summary').watchRoutes[0].folderPath,
      watchDir,
      'rejected reload preserves previous valid in-memory watch routes',
    )
    // Restore valid files before next check & verify dirById stayed intact for `my-new-card`
    fs.writeFileSync(seedCfgPath, seedBeforeCycle, 'utf8')
    fs.writeFileSync(extCfgPath, extBeforeCycle, 'utf8')
    const savedExt = await svc.saveToaster({ id: 'ext-card', name: '仍原地写回' })
    eq(savedExt.toaster.configPath, extCfgPath, 'rejected reload did not corrupt dirById mapping')

    // Deleting all config files on disk and reloading yields [] without re-seeding default card
    fs.rmSync(extDir, { recursive: true, force: true })
    fs.rmSync(badDir, { recursive: true, force: true })
    fs.rmSync(dupDir, { recursive: true, force: true })
    fs.unlinkSync(seedCfgPath)
    const relEmpty = await svc.control({ op: 'reloadConfigs' })
    ok('reloadConfigs succeeds when disk config dir is intentionally emptied', Boolean(relEmpty && relEmpty.ok))
    eq(relEmpty.count, 0, 'reloadConfigs returns 0 cards instead of re-seeding default card')
    eq(relEmpty.removed.length, 2, 'reloadConfigs reports both deleted card IDs')
    eq((await svc.getState({})).toasters.length, 0, 'state reflects 0 cards after empty reload')
    svc.dispose()

    // Manager UI: topbar reload button + Card Dev drawer paths & reload action
    const { h } = makeFakeReact()
    const devHooks = []
    let devHookIdx = 0
    const devReact = {
      Fragment: 'Fragment',
      useState: (init) => {
        const idx = devHookIdx++
        if (!(idx in devHooks)) devHooks[idx] = typeof init === 'function' ? init() : init
        return [
          devHooks[idx],
          (next) => {
            devHooks[idx] = typeof next === 'function' ? next(devHooks[idx]) : next
          },
        ]
      },
      useRef: (v) => {
        const idx = devHookIdx++
        if (!(idx in devHooks)) devHooks[idx] = { current: v }
        return devHooks[idx]
      },
      useEffect: () => {},
      useMemo: (fn) => fn(),
    }
    const openedExternals = []
    const openedFolders = []
    let reloadCalls = 0
    const devCard = {
      id: 'dev-1',
      name: '开发测试卡',
      icon: '🛠️',
      color: '#38bdf8',
      inputMode: 'file',
      engine: 'agent',
      deliveryMode: 'file',
      outputDir: 'D:/Data/internal-workspace/toaster/开发测试卡',
      managedOutputDir: true,
      railPinned: true,
      topbarPinned: false,
      configDir: 'D:/Data/toaster/toasters/dev-1',
      configPath: 'D:/Data/toaster/toasters/dev-1/toaster.json',
      code: { mode: 'pre-script', runtime: 'node', entry: './prep.mjs', script: '' },
      codeEntryPath: 'D:/Data/toaster/toasters/dev-1/prep.mjs',
      watchRoutes: [],
    }
    const mgrMod = createToasterManager({
      h,
      React: devReact,
      getState: () => ({
        wmTheme: 'solid',
        toaster: {
          toasters: [devCard],
          toastersRoot: 'D:/Data/toaster/toasters',
          placements: { byWorkspace: {}, railPrefs: { columns: 1, side: 'right' } },
          activeSummary: { byToaster: {} },
          batches: [],
          notifications: [],
        },
      }),
      toasterClient: {
        reloadConfigs: async () => {
          reloadCalls += 1
          return { ok: true, count: 1, toasters: [devCard], warnings: [] }
        },
        openExternal: (p) => openedExternals.push(p),
        openFolder: (p) => openedFolders.push(p),
        cleanupTestRun: async () => {},
        closeManager: () => {},
      },
    })
    const renderDevMgr = () => {
      devHookIdx = 0
      return mgrMod.ToasterManagerModal({ modal: { selectedId: 'dev-1', workspaceKey: 'd:/ws' } })
    }
    const tree1 = renderDevMgr()
    const topReloadBtn = findNodes(tree1, (n) => n.props && n.props['data-fm-mgr-reload-configs'] === '1')[0]
    ok('Manager header renders ↻ 重扫配置 button', Boolean(topReloadBtn))
    await topReloadBtn.props.onClick()
    eq(reloadCalls, 1, 'clicking header reload button invokes toasterClient.reloadConfigs')

    const devToggle = findNodes(tree1, (n) => n.props && n.props['data-fm-mgr-card-dev-toggle'] === '1')[0]
    devToggle.props.onClick()
    const tree2 = renderDevMgr()
    const openCfgBtn = findNodes(tree2, (n) => n.props && n.props['data-fm-mgr-open-config'] === '1')[0]
    const openCfgDirBtn = findNodes(tree2, (n) => n.props && n.props['data-fm-mgr-open-config-dir'] === '1')[0]
    const openRootBtn = findNodes(tree2, (n) => n.props && n.props['data-fm-mgr-open-configs-root'] === '1')[0]
    const openCodeBtn = findNodes(tree2, (n) => n.props && n.props['data-fm-mgr-open-code-entry'] === '1')[0]
    ok(
      'Card Dev drawer renders configPath, configDir, toastersRoot, and codeEntryPath buttons',
      Boolean(openCfgBtn && openCfgDirBtn && openRootBtn && openCodeBtn),
    )
    openCfgBtn.props.onClick()
    openCodeBtn.props.onClick()
    openCfgDirBtn.props.onClick()
    openRootBtn.props.onClick()
    eq(
      openedExternals,
      ['D:/Data/toaster/toasters/dev-1/toaster.json', 'D:/Data/toaster/toasters/dev-1/prep.mjs'],
      'Card Dev buttons open toaster.json and code.entry via openExternal',
    )
    eq(
      openedFolders,
      ['D:/Data/toaster/toasters/dev-1', 'D:/Data/toaster/toasters'],
      'Card Dev buttons open card dir and toastersRoot via openFolder',
    )
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

async function runWatchAndDockSyncAndHistoryTests() {
  const tmpDir = makeTempDir('toaster-sync-')
  const servicesToDispose = []
  try {
    // 1. Pure path boundary helpers
    const sampleBase = path.join(tmpDir, 'WS', 'A')
    const sampleChild = path.join(tmpDir, 'WS', 'A', 'Sub', 'Paper.PDF')
    const sampleSibling = path.join(tmpDir, 'WS', 'AB')
    const sampleTarget = path.join(tmpDir, 'WS', 'MovedA')
    ok('isSameOrChildPath matches exact path', isSameOrChildPath(sampleBase, sampleBase))
    ok('isSameOrChildPath matches nested descendant', isSameOrChildPath(sampleChild, sampleBase))
    ok(
      'isSameOrChildPath matches Windows mixed casing',
      isSameOrChildPath(sampleChild.toLowerCase(), sampleBase.toUpperCase()),
    )
    ok('isSameOrChildPath rejects sibling prefix WS\\AB for WS\\A', !isSameOrChildPath(sampleSibling, sampleBase))
    eq(rewritePathPrefix(sampleBase, sampleBase, sampleTarget), path.resolve(sampleTarget), 'exact prefix rewrite')
    eq(
      rewritePathPrefix(sampleChild, sampleBase, sampleTarget),
      path.join(path.resolve(sampleTarget), 'Sub', 'Paper.PDF'),
      'descendant rewrite preserves relative subpath casing',
    )
    eq(rewritePathPrefix(sampleSibling, sampleBase, sampleTarget), null, 'sibling prefix is never rewritten')

    // 2. Legacy dock.json workspaces -> unified global Dock migration + 7-item history buffer
    const dockDataDir = path.join(tmpDir, 'data-dock-mig')
    const filesDir = path.join(tmpDir, 'dock-files')
    fs.mkdirSync(filesDir, { recursive: true })
    const sampleFiles = []
    for (let i = 1; i <= 9; i += 1) {
      const fp = path.join(filesDir, `doc-${i}.md`)
      fs.writeFileSync(fp, `# Doc ${i}\n`, 'utf8')
      sampleFiles.push(fp)
    }
    const legacyToasterDir = path.join(dockDataDir, 'toaster')
    fs.mkdirSync(legacyToasterDir, { recursive: true })
    fs.writeFileSync(
      path.join(legacyToasterDir, 'dock.json'),
      JSON.stringify(
        {
          version: 1,
          global: [{ id: 'g-1', path: sampleFiles[0], name: 'doc-1.md', dir: false, pinnedAt: 100 }],
          workspaces: {
            'd:/ws-a': [
              { id: 'w-dup', path: sampleFiles[0], name: 'doc-1.md', dir: false, pinnedAt: 101 },
              { id: 'w-2', path: sampleFiles[1], name: 'doc-2.md', dir: false, pinnedAt: 102 },
            ],
            'd:/ws-b': [{ id: 'w-3', path: sampleFiles[2], name: 'doc-3.md', dir: false, pinnedAt: 103 }],
          },
        },
        null,
        2,
      ),
      'utf8',
    )
    const dockSvc = createToasterService({
      dataDir: dockDataDir,
      isActive: () => true,
      autoStartBackground: false,
    })
    servicesToDispose.push(dockSvc)
    const migratedState = await dockSvc.getState({})
    eq(
      migratedState.dock.global.map((it) => it.name),
      ['doc-1.md', 'doc-2.md', 'doc-3.md'],
      'legacy workspaces dock items auto-merge & deduplicate into unified global Dock',
    )
    const diskDock = JSON.parse(fs.readFileSync(path.join(legacyToasterDir, 'dock.json'), 'utf8'))
    eq(Object.keys(diskDock.workspaces || {}).length, 0, 'migrated dock.json clears legacy workspaces buckets')

    // Pin remaining 6 files (total 9), then unpin all 9 in order 1..9 -> latest 7 (9..3) visible in history
    await dockSvc.handleDock({ op: 'pin', paths: sampleFiles.slice(3) })
    let tick = 1000
    for (const fp of sampleFiles) {
      tick += 10
      await dockSvc.handleDock({ op: 'unpin', path: fp })
    }
    const histState = await dockSvc.getState({})
    eq(histState.dock.global.length, 0, 'all 9 items unpinned from global Dock')
    eq(
      histState.dock.history.length,
      DOCK_HISTORY_DISPLAY_LIMIT,
      'getState exposes at most 7 most recent Dock history entries',
    )
    eq(
      histState.dock.history.map((it) => it.name),
      ['doc-9.md', 'doc-8.md', 'doc-7.md', 'doc-6.md', 'doc-5.md', 'doc-4.md', 'doc-3.md'],
      'Dock history returns newest 7 unpinned items in reverse chronological order',
    )
    // Re-pin doc-7.md -> removed from history, doc-2.md surfaces from disk buffer into 7th visible slot
    await dockSvc.handleDock({ op: 'pin', paths: [sampleFiles[6]] })
    const afterRepin = await dockSvc.getState({})
    eq(
      afterRepin.dock.global.map((it) => it.name),
      ['doc-7.md'],
      're-pinning from history adds item back into global Dock',
    )
    eq(
      afterRepin.dock.history.map((it) => it.name),
      ['doc-9.md', 'doc-8.md', 'doc-6.md', 'doc-5.md', 'doc-4.md', 'doc-3.md', 'doc-2.md'],
      're-pinned item leaves history and next buffered item fills the 7-item window',
    )
    eq(dockHistoryItems(afterRepin.dock, 7).length, 7, 'client dockHistoryItems helper mirrors 7-item cap')
    await dockSvc.handleDock({ op: 'clearHistory' })
    eq((await dockSvc.getState({})).dock.history.length, 0, 'clearHistory empties Dock history')

    // 3. Ancestor move/rename cascade + Windows fs.watch pre-release + outputDir untouched & auto-recreated
    const syncDataDir = path.join(tmpDir, 'data-sync')
    const parentDir = path.join(tmpDir, 'Parent')
    const renamedParentDir = path.join(tmpDir, 'ParentRenamed')
    const inboxDir = path.join(parentDir, 'Inbox')
    const customOutDir = path.join(parentDir, 'CustomOut')
    fs.mkdirSync(inboxDir, { recursive: true })
    fs.mkdirSync(customOutDir, { recursive: true })
    const pinnedInside = path.join(inboxDir, 'paper.md')
    const histInside = path.join(inboxDir, 'old.md')
    fs.writeFileSync(pinnedInside, '# Paper\nhello', 'utf8')
    fs.writeFileSync(histInside, '# Old\n', 'utf8')

    const watchedHandles = []
    const syncSvc = createToasterService({
      dataDir: syncDataDir,
      isActive: () => true,
      autoStartBackground: true,
      watchDebounceMs: 50,
      schedulerTickMs: 60000,
      llm: {
        async *stream() {
          yield { type: 'text-delta', delta: '# Synced Summary\nOK' }
        },
      },
      watchFactory: (dirPath) => {
        const handle = {
          dirPath,
          closed: false,
          close() {
            this.closed = true
          },
          on() {},
        }
        watchedHandles.push(handle)
        return handle
      },
    })
    servicesToDispose.push(syncSvc)
    await syncSvc.start()
    const cardRes = await syncSvc.saveToaster({
      op: 'upsert',
      toaster: {
        name: '监听联动测试',
        engine: 'llm',
        deliveryMode: 'file',
        outputDir: customOutDir,
        prompt: '总结',
        model: 'deepseek-flash',
      },
    })
    const syncCardId = cardRes.toaster.id
    const bindRes = await syncSvc.handleWatch({
      op: 'bind',
      toasterId: syncCardId,
      folderPath: inboxDir,
      workspacePath: parentDir,
    })
    eq(bindRes.ok, true, 'bound watch route on Parent\\Inbox')
    ok(
      'watcher started on original Parent\\Inbox',
      watchedHandles.some((h) => h.dirPath === inboxDir && !h.closed),
    )

    await syncSvc.handleDock({ op: 'pin', paths: [inboxDir, pinnedInside, histInside] })
    await syncSvc.handleDock({ op: 'unpin', path: histInside })

    // Pre-release watcher handles before OS rename
    const prep = syncSvc.prepareFileMutation([parentDir])
    eq(prep.released, 1, 'prepareFileMutation synchronously closes active watcher on descendant watch folder')
    ok(
      'original watcher handle is closed before fs.renameSync',
      watchedHandles.every((h) => h.closed),
    )

    // Real filesystem rename + notify
    fs.renameSync(parentDir, renamedParentDir)
    const movedInbox = path.join(renamedParentDir, 'Inbox')
    const movedPaper = path.join(movedInbox, 'paper.md')
    const movedHist = path.join(movedInbox, 'old.md')
    const mutRes = await syncSvc.onFilesMutated({ moved: [{ from: parentDir, to: renamedParentDir }] })
    eq(mutRes.ok, true, 'onFilesMutated succeeds for ancestor rename')
    eq(mutRes.routesUpdated, 1, 'onFilesMutated updates 1 descendant watch route')
    eq(mutRes.dockUpdated, 2, 'onFilesMutated updates 2 global Dock entries')

    const afterMoveState = await syncSvc.getState({})
    const movedCard = afterMoveState.toasters.find((t) => t.id === syncCardId)
    eq(movedCard.watchRoutes[0].folderPath, movedInbox, 'watch route folderPath cascades to ParentRenamed\\Inbox')
    eq(movedCard.watchRoutes[0].enabled, true, 'moved watch route stays enabled')
    eq(movedCard.outputDir, customOutDir, 'outputDir is intentionally NOT rewritten when ancestor folder moves')
    ok(
      'watcher automatically re-opened on moved folder',
      watchedHandles.some((h) => h.dirPath === movedInbox && !h.closed),
    )
    eq(
      afterMoveState.dock.global.map((it) => it.path),
      [movedInbox, movedPaper],
      'global Dock paths cascade with ancestor folder rename',
    )
    eq(
      afterMoveState.dock.history.map((it) => it.path),
      [movedHist],
      'Dock history paths also cascade with ancestor folder rename',
    )

    // Persisted card toaster.json reflects updated folderPath
    const cardDiskCfg = JSON.parse(fs.readFileSync(movedCard.configPath, 'utf8'))
    eq(cardDiskCfg.watchRoutes[0].folderPath, movedInbox, 'updated watch route persisted to card toaster.json')

    // Undo move follows back cleanly
    syncSvc.prepareFileMutation([renamedParentDir])
    fs.renameSync(renamedParentDir, parentDir)
    await syncSvc.onFilesMutated({ moved: [{ from: renamedParentDir, to: parentDir }] })
    const afterUndoState = await syncSvc.getState({})
    const undoneCard = afterUndoState.toasters.find((t) => t.id === syncCardId)
    eq(
      undoneCard.watchRoutes[0].folderPath,
      inboxDir,
      'undo move restores watch route folderPath back to Parent\\Inbox',
    )
    eq(afterUndoState.dock.global[0].path, inboxDir, 'undo move restores Dock folder path back to Parent\\Inbox')

    // Deleting outputDir never pauses watch route; running a job silently recreates outputDir
    fs.rmSync(customOutDir, { recursive: true, force: true })
    ok('custom outputDir deleted before job run', !fs.existsSync(customOutDir))
    const enqOut = await syncSvc.enqueue({ toasterId: syncCardId, paths: [pinnedInside], workspacePath: parentDir })
    eq(enqOut.ok, true, 'enqueue succeeds even when outputDir was deleted')
    const deadline = Date.now() + 5000
    while (Date.now() < deadline) {
      const cur = await syncSvc.getState({})
      if (cur.activeSummary.totalActive === 0) break
      await new Promise((r) => setTimeout(r, 25))
    }
    ok('output landing silently recreates missing outputDir', fs.existsSync(customOutDir))
    const afterOutCard = (await syncSvc.getState({})).toasters.find((t) => t.id === syncCardId)
    eq(afterOutCard.watchRoutes[0].enabled, true, 'missing outputDir never pauses watch route')

    // 4. Moving watched folder into a DAG cycle auto-pauses the conflicting route
    const dagDirA = path.join(tmpDir, 'dag-a')
    const dagDirB = path.join(tmpDir, 'dag-b')
    const dagDirC = path.join(tmpDir, 'dag-c')
    fs.mkdirSync(dagDirA, { recursive: true })
    fs.mkdirSync(dagDirB, { recursive: true })
    fs.mkdirSync(dagDirC, { recursive: true })
    const dagSvc = createToasterService({
      dataDir: path.join(tmpDir, 'data-dag-move'),
      isActive: () => true,
      autoStartBackground: false,
    })
    servicesToDispose.push(dagSvc)
    const cardA = (
      await dagSvc.saveToaster({
        op: 'upsert',
        toaster: { name: 'DAG-A', engine: 'llm', deliveryMode: 'file', outputDir: dagDirB, prompt: 'A' },
      })
    ).toaster
    const cardB = (
      await dagSvc.saveToaster({
        op: 'upsert',
        toaster: { name: 'DAG-B', engine: 'llm', deliveryMode: 'file', outputDir: dagDirA, prompt: 'B' },
      })
    ).toaster
    eq(
      (await dagSvc.handleWatch({ op: 'bind', toasterId: cardA.id, folderPath: dagDirA })).ok,
      true,
      'DAG-A bound to dirA',
    )
    eq(
      (await dagSvc.handleWatch({ op: 'bind', toasterId: cardB.id, folderPath: dagDirC })).ok,
      true,
      'DAG-B bound to dirC',
    )
    const dagMut = await dagSvc.onFilesMutated({ moved: [{ from: dagDirC, to: dagDirB }] })
    eq(dagMut.routesPausedCycle, 1, 'moving DAG-B watch dir onto dirB auto-pauses conflicting cycle route')
    const dagState = await dagSvc.getState({})
    const dagBRoute = dagState.toasters.find((t) => t.id === cardB.id).watchRoutes[0]
    eq(dagBRoute.folderPath, dagDirB, 'conflicting route still records moved folderPath')
    eq(dagBRoute.enabled, false, 'conflicting route is auto-paused')
    ok('conflicting route sets explicit cycle pausedReason', dagBRoute.pausedReason.includes('循环'))

    // 5. In-app delete + External deletion (ENOENT) for watch routes & Dock
    const delMut = await syncSvc.onFilesMutated({ deleted: [inboxDir] })
    eq(delMut.routesPausedDeleted, 1, 'in-app delete auto-pauses watched route')
    eq(delMut.dockRemoved, 2, 'in-app delete removes deleted Dock entries')
    fs.rmSync(inboxDir, { recursive: true, force: true })
    const afterDelState = await syncSvc.getState({})
    const delRoute = afterDelState.toasters.find((t) => t.id === syncCardId).watchRoutes[0]
    eq(delRoute.enabled, false, 'deleted watch route is disabled')
    eq(delRoute.pausedReason, '监听目录已删除，已自动暂停', 'deleted watch route records deletion reason')
    eq(afterDelState.dock.global.length, 0, 'deleted items removed from global Dock')
    eq(afterDelState.dock.history.length, 0, 'deleted items do NOT enter Dock history and stale history is pruned')
    const resumeMissing = await syncSvc.handleWatch({
      op: 'resume',
      toasterId: syncCardId,
      routeId: delRoute.id,
    })
    eq(resumeMissing.ok, false, 'cannot resume watch route while folder is still missing')
    eq(resumeMissing.code, 'WATCH_DIR_MISSING', 'resume reports WATCH_DIR_MISSING for absent folder')

    // External deletion detected by checkWatchRoutesHealth() & getState() Dock ENOENT prune
    const extDir = path.join(tmpDir, 'ext-watch')
    const extFile = path.join(tmpDir, 'ext-pinned.md')
    const extHistFile = path.join(tmpDir, 'ext-hist.md')
    fs.mkdirSync(extDir, { recursive: true })
    fs.writeFileSync(extFile, 'ext', 'utf8')
    fs.writeFileSync(extHistFile, 'hist', 'utf8')
    const extBind = await syncSvc.handleWatch({ op: 'bind', toasterId: syncCardId, folderPath: extDir })
    eq(extBind.ok, true, 'bound external-delete test watch dir')
    await syncSvc.handleDock({ op: 'pin', paths: [extFile, extHistFile] })
    await syncSvc.handleDock({ op: 'unpin', path: extHistFile })
    // Simulate external OS deletion (no onFilesMutated call)
    fs.rmSync(extDir, { recursive: true, force: true })
    fs.rmSync(extFile, { force: true })
    fs.rmSync(extHistFile, { force: true })
    const pausedExt = await syncSvc.checkWatchRoutesHealth()
    eq(pausedExt, 1, 'checkWatchRoutesHealth detects and auto-pauses externally deleted watch folder')
    const afterExtState = await syncSvc.getState({})
    const extRoute = afterExtState.toasters
      .find((t) => t.id === syncCardId)
      .watchRoutes.find((r) => r.id === extBind.route.id)
    eq(extRoute.enabled, false, 'externally deleted watch route is disabled')
    eq(extRoute.pausedReason, '监听目录不存在，已自动暂停', 'externally deleted watch route records missing reason')
    eq(afterExtState.dock.global.length, 0, 'externally deleted Dock file auto-pruned on getState')
    eq(afterExtState.dock.history.length, 0, 'externally deleted Dock history file auto-pruned on getState')

    // 6. file-ops.js beforeMutate + onMutated(detail) contract
    const fopsSrcDir = path.join(tmpDir, 'fops-src')
    const fopsDstDir = path.join(tmpDir, 'fops-dst')
    fs.mkdirSync(fopsSrcDir, { recursive: true })
    fs.mkdirSync(fopsDstDir, { recursive: true })
    const fopsFile = path.join(fopsSrcDir, 'move-me.txt')
    fs.writeFileSync(fopsFile, 'hello', 'utf8')
    const beforeCalls = []
    const mutatedDetails = []
    const fopsHistory = { undo: [], redo: [] }
    const fopsMgr = createFileOpManager({
      history: fopsHistory,
      pushHistory: (entry) => {
        fopsHistory.undo.push(entry)
        fopsHistory.redo.length = 0
      },
      beforeMutate: (paths) => beforeCalls.push(paths.slice()),
      onMutated: (_touched, _scope, detail) => {
        if (detail) mutatedDetails.push(detail)
      },
    })
    const moveStart = fopsMgr.start({ kind: 'paste', sources: [fopsFile], destination: fopsDstDir, mode: 'move' })
    const moveDeadline = Date.now() + 5000
    while (Date.now() < moveDeadline) {
      const st = fopsMgr.status(moveStart.jobId)
      if (st && st.status === 'done') break
      await new Promise((r) => setTimeout(r, 15))
    }
    eq(beforeCalls.length, 1, 'file-ops invokes beforeMutate before move job')
    eq(beforeCalls[0], [fopsFile], 'beforeMutate receives source path list')
    eq(mutatedDetails.length, 1, 'file-ops passes structured mutation detail to onMutated')
    eq(
      mutatedDetails[0].moved,
      [{ from: fopsFile, to: path.join(fopsDstDir, 'move-me.txt') }],
      'onMutated detail carries exact moved { from, to } pair',
    )

    // 7. Rail UI (global Dock without global dot/toggle + 7-item history menu) & Manager warning bar
    const { h, React } = makeFakeReact()
    let patchedMenu = null
    const dockOps = []
    const railMod = createToasterRail({
      h,
      React,
      getState: () => ({
        wmTheme: 'solid',
        info: { toaster: true },
        toaster: {
          toasters: [
            {
              id: 't-rail-1',
              name: '论文总结',
              icon: '📄',
              color: '#f59e0b',
              inputMode: 'file',
              deliveryMode: 'file',
              railPinned: true,
              watchRoutes: [],
            },
          ],
          placements: { byWorkspace: {}, railPrefs: { columns: 1, side: 'right', collapsed: false, splitRatio: 0.6 } },
          activeSummary: { byToaster: {} },
          dock: {
            global: [],
            history: [
              { id: 'h-1', path: 'D:\\Projects\\Alpha\\spec.md', name: 'spec.md', dir: false, exists: true },
              { id: 'h-2', path: 'D:\\Projects\\Alpha\\Inbox', name: 'Inbox', dir: true, exists: true },
            ],
            workspace: [],
            byWorkspace: {},
          },
        },
      }),
      patch: (next) => {
        if (next && next.menu) patchedMenu = next.menu
      },
      drag: { isEmpty: () => true, getSelection: () => [], subscribe: () => () => {} },
      icons: { paintChipIcon: () => {} },
      toasterClient: {
        resolveWorkspaceKey: () => 'd:/projects/alpha',
        resolveDockKey: () => 'd:/projects/alpha',
        dockOp: (payload) => {
          dockOps.push(payload)
          return Promise.resolve({ ok: true })
        },
        updatePlacement: () => Promise.resolve({ ok: true }),
        openManager: () => {},
        openPopover: () => {},
      },
    })
    const emptyWithHistoryTree = railMod.ToasterRail({ win: { id: 'w1', path: 'D:\\Projects\\Alpha' } })
    const histBtn = findNodes(emptyWithHistoryTree, (n) => n.props && n.props['data-fm-dock-history-btn'] === '1')[0]
    ok('empty global Dock with history keeps Dock header & history button visible', Boolean(histBtn))
    histBtn.props.onClick({
      preventDefault() {},
      stopPropagation() {},
      currentTarget: { getBoundingClientRect: () => ({ left: 100, bottom: 200 }) },
    })
    ok('clicking Dock history button opens menu with recent items and clear action', Boolean(patchedMenu))
    const labels = patchedMenu.items.map((it) => it.label).filter(Boolean)
    ok('history menu omits legacy 最近停放 count header row', !labels.some((l) => l.includes('最近停放')))
    ok(
      'history menu lists file and folder with parent hint directly at top',
      labels[0].includes('📄 spec.md') && labels.some((l) => l.includes('📁 Inbox')),
    )
    const repinItem = patchedMenu.items.find((it) => it.label && it.label.includes('spec.md'))
    repinItem.onClick()
    const clearItem = patchedMenu.items.find((it) => it.label === '清空历史记录')
    clearItem.onClick()
    eq(
      dockOps,
      [{ op: 'pin', paths: ['D:\\Projects\\Alpha\\spec.md'], dir: false, scope: 'global' }, { op: 'clearHistory' }],
      'history menu click pins item back to global Dock and clear invokes clearHistory',
    )

    // Header menu omits legacy workspace-vs-global dock filter; tile omits .fm-dock-global-dot & toggleGlobal menu item
    const gearBtn = findNodes(emptyWithHistoryTree, (n) => n.props && n.props.title === '侧栏设置与面包机管理控制台')[0]
    ok('rail header renders gear settings button', Boolean(gearBtn))
    patchedMenu = null
    gearBtn.props.onClick({
      preventDefault() {},
      stopPropagation() {},
      currentTarget: { getBoundingClientRect: () => ({ left: 10, bottom: 20 }) },
    })
    ok(
      'rail header settings menu omits legacy 停放区仅看全局常驻 option',
      !patchedMenu.items.some((it) => it.label && it.label.includes('停放区仅看全局常驻')),
    )

    const railWithTile = createToasterRail({
      h,
      React,
      getState: () => ({
        wmTheme: 'solid',
        info: { toaster: true },
        toaster: {
          toasters: [],
          placements: { byWorkspace: {}, railPrefs: { columns: 1, side: 'right', collapsed: false, splitRatio: 0.6 } },
          activeSummary: { byToaster: {} },
          dock: {
            global: [{ id: 'd-g1', path: 'D:\\Projects\\Alpha\\spec.md', name: 'spec.md', dir: false, exists: true }],
            history: [],
          },
        },
      }),
      patch: (next) => {
        if (next && next.menu) patchedMenu = next.menu
      },
      drag: { isEmpty: () => true, getSelection: () => [], subscribe: () => () => {} },
      icons: { paintChipIcon: () => {} },
      toasterClient: {
        resolveWorkspaceKey: () => 'd:/projects/alpha',
        resolveDockKey: () => 'd:/projects/alpha',
        dockOp: () => Promise.resolve({ ok: true }),
        openDockedItem: () => {},
      },
    }).ToasterRail({ win: { id: 'w1', path: 'D:\\Projects\\Alpha' } })
    eq(
      findNodes(railWithTile, (n) => n.props && String(n.props.className || '').includes('fm-dock-global-dot')).length,
      0,
      'unified global Dock tile no longer renders top-left fm-dock-global-dot',
    )
    eq(
      findNodes(railWithTile, (n) => n.props && n.props['data-fm-dock-pin-btn']).length,
      0,
      'v5 Option 2 34x34 Dock tile omits inline top-left pin button (pin toggle lives in context menu)',
    )
    eq(
      findNodes(railWithTile, (n) => n.props && n.props['data-fm-dock-pin-dot'] === 'd-g1').length,
      0,
      'unpinned Dock tile renders no blue pin dot',
    )

    const railWithPinnedTile = createToasterRail({
      h,
      React,
      getState: () => ({
        wmTheme: 'solid',
        info: { toaster: true },
        toaster: {
          toasters: [],
          placements: { byWorkspace: {}, railPrefs: { columns: 1, side: 'right', collapsed: false, splitRatio: 0.6 } },
          activeSummary: { byToaster: {} },
          dock: {
            global: [
              {
                id: 'd-g-pin',
                path: 'D:\\Projects\\Alpha\\spec.md',
                name: 'spec.md',
                dir: false,
                exists: true,
                pinned: true,
              },
            ],
            history: [],
          },
        },
      }),
      patch: () => {},
      drag: { isEmpty: () => true, getSelection: () => [], subscribe: () => () => {} },
      icons: { paintChipIcon: () => {} },
      toasterClient: {
        resolveWorkspaceKey: () => 'd:/projects/alpha',
        resolveDockKey: () => 'd:/projects/alpha',
        dockOp: () => Promise.resolve({ ok: true }),
        openDockedItem: () => {},
      },
    }).ToasterRail({ win: { id: 'w1', path: 'D:\\Projects\\Alpha' } })
    const pinnedTileNode = findNodes(
      railWithPinnedTile,
      (n) => n.props && n.props['data-fm-dock-item'] === 'd-g-pin',
    )[0]
    const pinnedDot = findNodes(railWithPinnedTile, (n) => n.props && n.props['data-fm-dock-pin-dot'] === 'd-g-pin')[0]
    ok(
      'pinned Dock tile keeps data-fm-dock-pinned="1" and omits blue .fm-dock-pin-dot indicator',
      Boolean(pinnedTileNode && pinnedTileNode.props['data-fm-dock-pinned'] === '1' && !pinnedDot),
    )

    // Regression: startToasterDrag sets effectAllowed='all' so HTML5 dropEffect='move' commits card reorder in Chromium
    const dragSvcCheck = createDragService({
      getState: () => ({}),
      samePath: (a, b) => a === b,
      dirName: (p) => path.dirname(p),
      clipboard: {},
    })
    const fakeDt = { effectAllowed: '', setData() {} }
    dragSvcCheck.startToasterDrag(
      { clientX: 0, clientY: 0, dataTransfer: fakeDt },
      { toasterId: 'c-1', name: '卡片一' },
    )
    eq(
      fakeDt.effectAllowed,
      'all',
      'startToasterDrag sets effectAllowed=all so move reorder drop is not rejected by browser',
    )
    // Starting a file drag always clears any stale toasterDrag so isFileDragActive stays accurate
    dragSvcCheck.startPaths({ clientX: 0, clientY: 0, dataTransfer: { effectAllowed: '', setData() {} } }, [
      'D:\\WS\\a.pdf',
    ])
    eq(dragSvcCheck.isToasterDragging(), false, 'startPaths clears any stale toasterDrag state')
    dragSvcCheck.dispose()

    // Regression: All Cards header button & drag drop slot still appear even when ALL cards are railPinned (hiddenCards === 0)
    const { h: hAllPinIdle, React: ReactAllPinIdle } = makeFakeReact({ 3: false })
    const allPinnedIdleTree = createToasterRail({
      h: hAllPinIdle,
      React: ReactAllPinIdle,
      getState: () => ({
        wmTheme: 'solid',
        info: { toaster: true },
        toaster: {
          toasters: [
            { id: 'p-only', name: '唯一常驻卡', icon: '📄', color: '#f59e0b', inputMode: 'file', railPinned: true },
          ],
          placements: { byWorkspace: {}, railPrefs: { columns: 1, side: 'right', collapsed: false, splitRatio: 0.6 } },
          activeSummary: { byToaster: {} },
          dock: { global: [], history: [] },
        },
      }),
      patch: () => {},
      drag: { isEmpty: () => true, getSelection: () => [], subscribe: () => () => {} },
      icons: { paintChipIcon: () => {} },
      toasterClient: { resolveWorkspaceKey: () => 'd:/ws', resolveDockKey: () => 'd:/ws' },
    }).ToasterRail({ win: { id: 'w1', path: 'D:\\WS' } })
    ok(
      'Toaster header renders All Cards grid button even when all cards are already railPinned',
      findNodes(allPinnedIdleTree, (n) => n.props && n.props['data-fm-toaster-all-cards-trigger'] === '1').length === 1,
    )
    const { h: hAllPinDrag, React: ReactAllPinDrag } = makeFakeReact({ 3: true })
    const allPinnedDragTree = createToasterRail({
      h: hAllPinDrag,
      React: ReactAllPinDrag,
      getState: () => ({
        wmTheme: 'solid',
        info: { toaster: true },
        toaster: {
          toasters: [
            { id: 'p-only', name: '唯一常驻卡', icon: '📄', color: '#f59e0b', inputMode: 'file', railPinned: true },
          ],
          placements: { byWorkspace: {}, railPrefs: { columns: 1, side: 'right', collapsed: false, splitRatio: 0.6 } },
          activeSummary: { byToaster: {} },
          dock: { global: [], history: [] },
        },
      }),
      patch: () => {},
      drag: {
        isEmpty: () => false,
        getSelection: () => ['D:\\WS\\a.pdf'],
        isToasterDragging: () => false,
        subscribe: () => () => {},
      },
      icons: { paintChipIcon: () => {} },
      toasterClient: { resolveWorkspaceKey: () => 'd:/ws', resolveDockKey: () => 'd:/ws' },
    }).ToasterRail({ win: { id: 'w1', path: 'D:\\WS' } })
    const allPinnedDragSlot = findNodes(
      allPinnedDragTree,
      (n) => n.props && n.props['data-fm-toaster-all-cards-trigger'] === '1',
    )[0]
    ok(
      'Toaster header morphs into All Cards drop slot during file drag even when all cards are railPinned',
      Boolean(allPinnedDragSlot) && String(allPinnedDragSlot.props.className || '').includes('fm-head-drop-slot'),
    )
    const tileNode = findNodes(railWithTile, (n) => n.props && n.props['data-fm-dock-item'] === 'd-g1')[0]
    patchedMenu = null
    tileNode.props.onContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 20, clientY: 30 })
    ok(
      'Dock tile context menu omits global/workspace toggle item',
      !patchedMenu.items.some(
        (it) => it.label && (it.label.includes('全局常驻') || it.label.includes('仅保留在当前目录')),
      ),
    )
    ok(
      'Dock tile context menu includes top-pin toggle item',
      patchedMenu.items.some((it) => it.label && it.label.includes('置顶固定')),
    )

    // 8. Dock top-insert + Pin partition invariant + Toaster header drag-slot & always-on FLIP reorder
    const pinDataDir = path.join(tmpDir, 'data-dock-pin')
    const pinFilesDir = path.join(tmpDir, 'pin-files')
    fs.mkdirSync(pinFilesDir, { recursive: true })
    const pf1 = path.join(pinFilesDir, 'alpha.md')
    const pf2 = path.join(pinFilesDir, 'beta.md')
    const pf3 = path.join(pinFilesDir, 'gamma.md')
    const pf4 = path.join(pinFilesDir, 'delta.md')
    for (const p of [pf1, pf2, pf3, pf4]) fs.writeFileSync(p, 'content', 'utf8')
    const pinSvc = createToasterService({
      dataDir: pinDataDir,
      isActive: () => true,
      autoStartBackground: false,
    })
    servicesToDispose.push(pinSvc)
    await pinSvc.handleDock({ op: 'pin', paths: [pf1] })
    await pinSvc.handleDock({ op: 'pin', paths: [pf2] })
    const sPin1 = await pinSvc.getState({})
    eq(
      sPin1.dock.global.map((it) => it.name),
      ['beta.md', 'alpha.md'],
      'newly pinned item inserts at top of Dock',
    )
    // Pin alpha.md -> moves into pinned top zone
    const alphaId = sPin1.dock.global.find((it) => it.name === 'alpha.md').id
    const toggleRes1 = await pinSvc.handleDock({ op: 'togglePin', id: alphaId })
    eq(toggleRes1.ok, true, 'togglePin succeeds')
    eq(toggleRes1.pinned, true, 'togglePin marks item pinned=true')
    eq(
      (await pinSvc.getState({})).dock.global.map((it) => `${it.name}:${it.pinned ? 'P' : 'U'}`),
      ['alpha.md:P', 'beta.md:U'],
      'pinned item moves to top of Dock',
    )
    // Newly pinned gamma.md inserts right AFTER pinned alpha.md (never displaces pinned item!)
    await pinSvc.handleDock({ op: 'pin', paths: [pf3] })
    eq(
      (await pinSvc.getState({})).dock.global.map((it) => `${it.name}:${it.pinned ? 'P' : 'U'}`),
      ['alpha.md:P', 'gamma.md:U', 'beta.md:U'],
      'new pin inserts at top of unpinned zone without moving pinned item',
    )
    // History restore ALSO inserts right below pinned items
    await pinSvc.handleDock({ op: 'pin', paths: [pf4] })
    await pinSvc.handleDock({ op: 'unpin', path: pf4 })
    await pinSvc.handleDock({ op: 'pin', paths: [pf4] })
    const sPinAfterHist = await pinSvc.getState({})
    eq(
      sPinAfterHist.dock.global.map((it) => `${it.name}:${it.pinned ? 'P' : 'U'}`),
      ['alpha.md:P', 'delta.md:U', 'gamma.md:U', 'beta.md:U'],
      'history restore inserts at top of unpinned zone while keeping pinned item fixed',
    )
    // Pin beta.md too, then verify reorder respects pinned-above-unpinned partition
    const betaId = sPinAfterHist.dock.global.find((it) => it.name === 'beta.md').id
    const gammaId = sPinAfterHist.dock.global.find((it) => it.name === 'gamma.md').id
    const deltaId = sPinAfterHist.dock.global.find((it) => it.name === 'delta.md').id
    await pinSvc.handleDock({ op: 'togglePin', id: betaId })
    eq(
      (await pinSvc.getState({})).dock.global.map((it) => `${it.name}:${it.pinned ? 'P' : 'U'}`),
      ['alpha.md:P', 'beta.md:P', 'delta.md:U', 'gamma.md:U'],
      'second pinned item joins pinned top zone after first pinned item',
    )
    await pinSvc.handleDock({ op: 'reorder', orderIds: [gammaId, betaId, alphaId, deltaId] })
    eq(
      (await pinSvc.getState({})).dock.global.map((it) => `${it.name}:${it.pinned ? 'P' : 'U'}`),
      ['beta.md:P', 'alpha.md:P', 'gamma.md:U', 'delta.md:U'],
      'reorder allows sorting within pinned and unpinned partitions while keeping pinned items on top',
    )

    // Toaster header morphs into All Cards drop-slot during file drag; Toaster cards support always-on live FLIP reorder
    const reorderedRails = []
    const { h: hDrag, React: ReactDrag } = makeFakeReact({ 3: true }) // windowDragging = true
    const dragRailTree = createToasterRail({
      h: hDrag,
      React: ReactDrag,
      getState: () => ({
        wmTheme: 'solid',
        info: { toaster: true },
        toaster: {
          toasters: [
            { id: 'c-1', name: '卡片一', icon: '📄', color: '#f59e0b', inputMode: 'file', railPinned: true, order: 0 },
            { id: 'c-2', name: '卡片二', icon: '📊', color: '#38bdf8', inputMode: 'file', railPinned: true, order: 1 },
            {
              id: 'c-hid',
              name: '隐藏卡',
              icon: '📚',
              color: '#a855f7',
              inputMode: 'file',
              railPinned: false,
              order: 2,
            },
          ],
          placements: { byWorkspace: {}, railPrefs: { columns: 1, side: 'right', collapsed: false, splitRatio: 0.6 } },
          activeSummary: { byToaster: {} },
          dock: { global: [{ id: 'dk-1', path: pf1, name: 'alpha.md', dir: false, exists: true }], history: [] },
        },
      }),
      patch: () => {},
      drag: {
        isEmpty: () => false,
        getSelection: () => [pf1],
        isToasterDragging: () => false,
        startToasterDrag: () => {},
        clearToasterDrag: () => {},
        hideTip: () => {},
        hideBadge: () => {},
        subscribe: () => () => {},
      },
      icons: { paintChipIcon: () => {} },
      toasterClient: {
        resolveWorkspaceKey: () => 'd:/ws',
        resolveDockKey: () => 'd:/ws',
        reorderRail: (ids) => reorderedRails.push(ids),
        dockOp: () => Promise.resolve({ ok: true }),
      },
    }).ToasterRail({ win: { id: 'w1', path: 'D:\\WS' } })
    const toasterHeadSlot = findNodes(
      dragRailTree,
      (n) => n.props && n.props['data-fm-toaster-all-cards-trigger'] === '1',
    )[0]
    ok(
      'during file drag, Toaster header morphs into All Cards drop slot',
      Boolean(toasterHeadSlot) && String(toasterHeadSlot.props.className || '').includes('fm-head-drop-slot'),
    )
    eq(
      findNodes(dragRailTree, (n) => n.props && String(n.props.className || '').includes('fm-toaster-all-wrap')).length,
      0,
      'legacy bottom fm-toaster-all-wrap trigger bar is removed',
    )
    const dockHeadSlot = findNodes(dragRailTree, (n) => n.props && n.props['data-fm-dock-pin-drop'] === '1')[0]
    ok(
      'during file drag, Dock header morphs into pin drop slot',
      Boolean(dockHeadSlot) && String(dockHeadSlot.props.className || '').includes('fm-head-drop-slot'),
    )

    // Always-on FLIP drag-reorder on Toaster cards (no sortMode toggle needed)
    const card1 = findNodes(dragRailTree, (n) => n.props && n.props['data-toaster-id'] === 'c-1')[0]
    const card2 = findNodes(dragRailTree, (n) => n.props && n.props['data-toaster-id'] === 'c-2')[0]
    eq(card1.props['data-fm-flip-key'], 'c-1', 'Toaster card carries data-fm-flip-key for FLIP animation')
    card1.props.onDragStart({ stopPropagation() {}, dataTransfer: {} })
    card2.props.onDragOver({ preventDefault() {}, stopPropagation() {}, dataTransfer: {} })
    card2.props.onDrop({ preventDefault() {}, stopPropagation() {} })
    eq(
      reorderedRails,
      [['c-2', 'c-1', 'c-hid']],
      'dragging Toaster card onto sibling commits live reorder with hidden cards preserved at tail',
    )
    // Cancelling drag outside rail (onDragEnd without onDrop) does NOT commit reorder
    card2.props.onDragStart({ stopPropagation() {}, dataTransfer: {} })
    card1.props.onDragOver({ preventDefault() {}, stopPropagation() {}, dataTransfer: {} })
    card2.props.onDragEnd()
    eq(reorderedRails.length, 1, 'cancelling Toaster card drag outside rail does not commit spurious reorder')

    // Manager warning banner renders for auto-paused routes (deleted/missing/cycle) and hides for manual pause
    const warnMgr = createToasterManager({
      h,
      React,
      getState: () => ({
        wmTheme: 'solid',
        toaster: {
          toasters: [
            {
              id: 't-warn',
              name: '监听告警测试',
              icon: '📡',
              color: '#38bdf8',
              inputMode: 'file',
              engine: 'agent',
              deliveryMode: 'file',
              outputDir: 'D:\\Out',
              watchRoutes: [
                {
                  id: 'r-del',
                  folderPath: 'D:\\WS\\DeletedDir',
                  enabled: false,
                  tripped: false,
                  pausedReason: '监听目录已删除，已自动暂停',
                },
                {
                  id: 'r-manual',
                  folderPath: 'D:\\WS\\ManualDir',
                  enabled: false,
                  tripped: false,
                  pausedReason: '用户手动暂停',
                },
              ],
            },
          ],
          placements: { byWorkspace: {}, railPrefs: { columns: 1, side: 'right' } },
          activeSummary: { byToaster: {} },
          batches: [],
          notifications: [],
        },
      }),
      toasterClient: {
        cleanupTestRun: async () => {},
        closeManager: () => {},
        openFolder: () => {},
      },
    })
    const warnTree = warnMgr.ToasterManagerModal({ modal: { selectedId: 't-warn', workspaceKey: 'd:/ws' } })
    const warnBars = findNodes(
      warnTree,
      (n) => n.props && String(n.props.className || '').includes('fm-toaster-route-trip-msg'),
    )
    eq(warnBars.length, 1, 'Manager renders warning bar for auto-paused deleted route and omits manual pause')
    ok('warning bar displays exact auto-pause reason', flattenText(warnBars[0]).includes('监听目录已删除，已自动暂停'))
  } finally {
    for (const svc of servicesToDispose) {
      try {
        svc.dispose()
      } catch {
        /* ignore */
      }
    }
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

await runTask1Tests()
await runTask2Tests()
await runTask3Tests()
await runTask4Tests()
await runTask5Tests()
await runTask6Tests()
await runTask7Tests()
await runReviewRegressionTests()
await runPerCardRepositoryAndCodeSeamTests()
await runReloadConfigsSeamTests()
await runWatchAndDockSyncAndHistoryTests()
console.log(`[toaster-v4.unit] PASS (${checks} checks)`)
