/**
 * Unit tests for Task 6: Immediate in-plugin Toaster drop/copy/move enqueue
 * via `onFilesMutated({ moved, deleted, added })` with strict `fs.watch` dedupe.
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createToasterService } from '../lib/toaster-service.js'
import { createFileOpManager } from '../lib/file-ops.js'
import { createTrash } from '../lib/trash.js'
import { createSupervisorChatService } from '../lib/supervisor-chat.js'
import { createSupervisorStore } from '../lib/supervisor-store.js'

let passed = 0
const failures = []
function check(name, condition, detail) {
  if (condition) {
    passed += 1
    return
  }
  failures.push(name + (detail === undefined ? '' : ' — ' + JSON.stringify(detail)))
}

const FLASH_CATALOG = {
  default: { provider: 'deepseek', model: 'deepseek-chat' },
  groups: [
    {
      id: 'deepseek',
      name: 'DeepSeek',
      models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash', reasoning: { efforts: ['low'], defaultEffort: 'low' } }],
    },
  ],
}

const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'fm-toaster-active-drop-'))
try {
  const dataDir = path.join(tmpRoot, 'data')
  const watchDir = path.join(tmpRoot, 'watched')
  const nestedDir = path.join(watchDir, 'sub')
  const otherDir = path.join(tmpRoot, 'other')
  const outDir = path.join(tmpRoot, 'out')
  fs.mkdirSync(dataDir, { recursive: true })
  fs.mkdirSync(watchDir, { recursive: true })
  fs.mkdirSync(nestedDir, { recursive: true })
  fs.mkdirSync(otherDir, { recursive: true })
  fs.mkdirSync(outDir, { recursive: true })

  // Capture mock watchFactory callbacks so we can simulate concurrent OS fs.watch events
  const watchCallbacks = new Map()
  const mockWatchFactory = (dirPath, _opts, cb) => {
    const key = path.resolve(dirPath).toLowerCase()
    watchCallbacks.set(key, cb)
    return { on() {}, close() {} }
  }

  const llm = {
    async *stream() {
      await new Promise((r) => setTimeout(r, 15))
      yield { type: 'text-delta', delta: '# Summary\nProcessed.' }
    },
  }
  const modelController = {
    async catalog() {
      return FLASH_CATALOG
    },
  }
  const sessionController = {}

  const svc = createToasterService({
    dataDir,
    llm: () => llm,
    modelController: () => modelController,
    sessionController: () => sessionController,
    watchFactory: mockWatchFactory,
    // Intentionally huge debounce (5s) to prove direct trigger fires in ~0ms without waiting on OS debounce
    watchDebounceMs: 5000,
    autoStartBackground: true,
  })
  await svc.start()

  const saved = await svc.saveToaster({
    toaster: {
      name: 'ActiveDropTest',
      icon: '🍞',
      engine: 'llm',
      inputMode: 'file',
      prompt: 'Summarize this document.',
      outputDir: outDir,
      fileFilter: { extensions: ['.md', '.txt'], maxSizeMb: 5 },
      watchRoutes: [{ folderPath: watchDir, enabled: true, outputMode: 'tray' }],
    },
  })
  check('setup-toaster-saved', Boolean(saved && saved.ok && saved.toaster && saved.toaster.id), saved)
  const toasterId = saved.toaster.id

  // 1. In-plugin copy/paste (`added`) immediately enqueues (0ms wait on 5000ms debounce)
  const copiedFile = path.join(watchDir, 'copied.md')
  fs.writeFileSync(copiedFile, '# Copied Doc\nUnique content 1', 'utf8')
  const t0 = Date.now()
  const addRes = await svc.onFilesMutated({ moved: [], deleted: [], added: [copiedFile] })
  const elapsedMs = Date.now() - t0
  check('direct-add-immediate-triggered', addRes && addRes.directTriggered === 1, addRes)
  check('direct-add-no-debounce-wait', elapsedMs < 2000, elapsedMs)

  const st1 = await svc.getState({})
  const matchInputPath = (job, target) =>
    Boolean(
      job &&
      Array.isArray(job.inputs) &&
      job.inputs.some((inp) => inp && inp.path && path.resolve(inp.path) === path.resolve(target)),
    )
  const jobsForCopied = (st1.batches || [])
    .flatMap((b) => (b.jobs || []).map((j) => ({ batch: b, job: j })))
    .filter((x) => matchInputPath(x.job, copiedFile))
  check(
    'direct-add-batch-created-with-drop-direct',
    jobsForCopied.length === 1 && jobsForCopied[0].job.triggerSource === 'drop-direct',
    jobsForCopied.map((x) => ({ src: x.job.triggerSource, inputs: x.job.inputs })),
  )

  // 2. In-plugin move (`moved`) into watched folder immediately enqueues
  const movedDst = path.join(watchDir, 'moved.md')
  fs.writeFileSync(movedDst, '# Moved Doc\nUnique content 2', 'utf8')
  const moveRes = await svc.onFilesMutated({
    moved: [{ from: path.join(otherDir, 'moved.md'), to: movedDst }],
    deleted: [],
    added: [],
  })
  check('direct-move-into-watched-triggered', moveRes && moveRes.directTriggered === 1, moveRes)

  // 3. Review Focus #3: Concurrent OS fs.watch + onFilesMutated({ added }) -> strictly 1 job (0 duplicates)
  const raceFile = path.join(watchDir, 'race.md')
  fs.writeFileSync(raceFile, '# Race Doc\nUnique content 3', 'utf8')
  const watchCb = watchCallbacks.get(path.resolve(watchDir).toLowerCase())
  check('setup-watch-callback-registered', typeof watchCb === 'function')
  // Fire OS fs.watch right before AND right alongside direct drop
  watchCb('rename', 'race.md')
  const [rDirectA, rDirectB] = await Promise.all([
    svc.onFilesMutated({ moved: [], deleted: [], added: [raceFile] }),
    svc.onFilesMutated({ moved: [], deleted: [], added: [raceFile] }),
  ])
  // Fire OS fs.watch again right after
  watchCb('change', 'race.md')
  await new Promise((r) => setTimeout(r, 80))

  const stRace = await svc.getState({})
  const raceJobs = (stRace.batches || []).flatMap((b) => b.jobs || []).filter((j) => matchInputPath(j, raceFile))
  check('concurrent-direct-and-watch-strictly-one-job', raceJobs.length === 1, {
    count: raceJobs.length,
    rDirectA,
    rDirectB,
  })

  // 4. Unwatched folder and nested subdirectory under watched folder are ignored
  const otherFile = path.join(otherDir, 'outside.md')
  const nestedFile = path.join(nestedDir, 'nested.md')
  fs.writeFileSync(otherFile, '# Outside\nContent 4', 'utf8')
  fs.writeFileSync(nestedFile, '# Nested\nContent 5', 'utf8')
  const ignoreRes = await svc.onFilesMutated({ moved: [], deleted: [], added: [otherFile, nestedFile] })
  check('ignores-unwatched-and-nested-subdir', ignoreRes && ignoreRes.directTriggered === 0, ignoreRes)

  svc.dispose()

  // 5. createFileOpManager runPaste notifies onMutated with `added` for BOTH copy and move
  const srcCopy = path.join(otherDir, 'copy-src.txt')
  const srcMove = path.join(otherDir, 'move-src.txt')
  const dstDir = path.join(tmpRoot, 'paste-dst')
  fs.mkdirSync(dstDir, { recursive: true })
  fs.writeFileSync(srcCopy, 'hello copy', 'utf8')
  fs.writeFileSync(srcMove, 'hello move', 'utf8')

  const mutatedDetails = []
  const fileOps = createFileOpManager({
    trash: createTrash(path.join(tmpRoot, 'trash')),
    applyStep: async () => '',
    onMutated: (_touched, _scope, detail) => {
      mutatedDetails.push(detail)
    },
  })

  const copyJob = fileOps.start({ kind: 'paste', mode: 'copy', sources: [srcCopy], destination: dstDir })
  for (let i = 0; i < 60 && fileOps.status(copyJob.jobId).status !== 'done'; i += 1) {
    await new Promise((r) => setTimeout(r, 20))
  }
  const moveJob = fileOps.start({ kind: 'paste', mode: 'move', sources: [srcMove], destination: dstDir })
  for (let i = 0; i < 60 && fileOps.status(moveJob.jobId).status !== 'done'; i += 1) {
    await new Promise((r) => setTimeout(r, 20))
  }
  fileOps.dispose()

  check(
    'file-ops-copy-notifies-added',
    Boolean(mutatedDetails[0] && Array.isArray(mutatedDetails[0].added) && mutatedDetails[0].added.length === 1),
    mutatedDetails[0],
  )
  check(
    'file-ops-move-notifies-moved-and-added',
    Boolean(
      mutatedDetails[1] &&
      Array.isArray(mutatedDetails[1].moved) &&
      mutatedDetails[1].moved.length === 1 &&
      Array.isArray(mutatedDetails[1].added) &&
      mutatedDetails[1].added.length === 1,
    ),
    mutatedDetails[1],
  )

  // 6. Review Fix #8: beginInAppWrite suppresses OS fs.watch during slow copy (no partial-file job)
  {
    const slowWatchDir = path.join(tmpRoot, 'slow-watched')
    const slowDataDir = path.join(tmpRoot, 'slow-data')
    const slowOutDir = path.join(tmpRoot, 'slow-out')
    fs.mkdirSync(slowWatchDir, { recursive: true })
    fs.mkdirSync(slowDataDir, { recursive: true })
    fs.mkdirSync(slowOutDir, { recursive: true })

    let slowWatchCb = null
    const slowSvc = createToasterService({
      dataDir: slowDataDir,
      llm: () => llm,
      modelController: () => modelController,
      sessionController: () => sessionController,
      watchFactory: (_dir, _opts, cb) => {
        slowWatchCb = cb
        return { on() {}, close() {} }
      },
      // Tiny debounce (10ms) to expose slow-copy fs.watch race if unsuppressed
      watchDebounceMs: 10,
      autoStartBackground: true,
    })
    await slowSvc.start()
    await slowSvc.saveToaster({
      toaster: {
        name: 'SlowCopyTest',
        icon: '🍞',
        engine: 'llm',
        inputMode: 'file',
        prompt: 'Summarize.',
        outputDir: slowOutDir,
        fileFilter: { extensions: ['.md'], maxSizeMb: 5 },
        watchRoutes: [{ folderPath: slowWatchDir, enabled: true, outputMode: 'tray' }],
      },
    })
    check(
      'toaster-exposes-inAppWrite-suppression',
      typeof slowSvc.beginInAppWrite === 'function' && typeof slowSvc.endInAppWrite === 'function',
    )
    const partialPath = path.join(slowWatchDir, 'big.md')
    if (typeof slowSvc.beginInAppWrite === 'function') slowSvc.beginInAppWrite([slowWatchDir])
    // Write partial content and fire OS fs.watch while copy is still in progress
    fs.writeFileSync(partialPath, 'PARTIAL_CHUNK_1', 'utf8')
    slowWatchCb('change', 'big.md')
    await new Promise((r) => setTimeout(r, 45))
    // Now finish copy with final content, end suppression, and call onFilesMutated({ added })
    fs.writeFileSync(partialPath, 'PARTIAL_CHUNK_1\nFINAL_COMPLETE_BODY', 'utf8')
    if (typeof slowSvc.endInAppWrite === 'function') slowSvc.endInAppWrite([slowWatchDir])
    const finRes = await slowSvc.onFilesMutated({ moved: [], deleted: [], added: [partialPath] })
    await new Promise((r) => setTimeout(r, 45))
    const stSlow = await slowSvc.getState({})
    const slowJobs = (stSlow.batches || [])
      .flatMap((b) => b.jobs || [])
      .filter(
        (j) => j && Array.isArray(j.inputs) && j.inputs.some((i) => path.resolve(i.path) === path.resolve(partialPath)),
      )
    check(
      'slow-copy-suppressed-watch-yields-single-drop-direct-job',
      slowJobs.length === 1 && slowJobs[0].triggerSource === 'drop-direct' && finRes.directTriggered === 1,
      { count: slowJobs.length, sources: slowJobs.map((j) => j.triggerSource), finRes },
    )
    slowSvc.dispose()
  }

  // 7. Review Fix #8: file-ops runTrashRestore & undo(trash)/redo(copy) emit `added`
  {
    const trashRoot = path.join(tmpRoot, 'trash-fix8')
    const restoreDir = path.join(tmpRoot, 'restore-dir')
    fs.mkdirSync(restoreDir, { recursive: true })
    const victim = path.join(restoreDir, 'restored.md')
    fs.writeFileSync(victim, 'hello restore', 'utf8')
    const trashApi = createTrash(trashRoot)
    const trashed = await trashApi.trash(victim)
    const restoreDetails = []
    const historyStack = {
      undo: [{ kind: 'trash', label: '删除', steps: [{ kind: 'trash', id: trashed.id, path: victim }] }],
      redo: [],
    }
    const fops = createFileOpManager({
      trash: trashApi,
      history: historyStack,
      applyStep: async (step, forward) => {
        if (step.kind === 'trash' && !forward) {
          const r = await trashApi.restore(step.id)
          return r.destination
        }
        if (step.kind === 'copy' && forward) {
          fs.writeFileSync(step.to, 'redone', 'utf8')
          return step.to
        }
        return ''
      },
      onMutated: (_touched, _scope, detail) => {
        restoreDetails.push(detail)
      },
    })
    // Undo trash -> must emit added: [victim]
    const undoJob = fops.start({ kind: 'undo' })
    for (let i = 0; i < 60 && fops.status(undoJob.jobId).status !== 'done'; i += 1) {
      await new Promise((r) => setTimeout(r, 15))
    }
    // Redo copy -> push copy step on top of redo stack so redoJob executes it -> must emit added: [redone.txt]
    historyStack.redo.push({
      kind: 'paste',
      label: '复制',
      steps: [{ kind: 'copy', from: srcCopy, to: path.join(restoreDir, 'redone.txt') }],
    })
    const redoJob = fops.start({ kind: 'redo' })
    for (let i = 0; i < 60 && fops.status(redoJob.jobId).status !== 'done'; i += 1) {
      await new Promise((r) => setTimeout(r, 15))
    }
    // Trash again and restore via runTrashRestore -> must emit added: [victim]
    const trashed2 = await trashApi.trash(victim)
    const trJob = fops.start({ kind: 'trashRestore', ids: [trashed2.id] })
    for (let i = 0; i < 60 && fops.status(trJob.jobId).status !== 'done'; i += 1) {
      await new Promise((r) => setTimeout(r, 15))
    }
    fops.dispose()
    check(
      'file-ops-undo-trash-emits-added',
      Boolean(restoreDetails[0] && Array.isArray(restoreDetails[0].added) && restoreDetails[0].added.length === 1),
      restoreDetails[0],
    )
    check(
      'file-ops-redo-copy-emits-added',
      Boolean(restoreDetails[1] && Array.isArray(restoreDetails[1].added) && restoreDetails[1].added.length === 1),
      restoreDetails[1],
    )
    check(
      'file-ops-trashRestore-emits-added',
      Boolean(restoreDetails[2] && Array.isArray(restoreDetails[2].added) && restoreDetails[2].added.length === 1),
      restoreDetails[2],
    )
  }

  // 8. Review Fix #8: supervisorChat.executeFileOrganize notifies onFilesMutated({ moved })
  {
    const orgWs = path.join(tmpRoot, 'org-ws')
    const orgSub = path.join(orgWs, 'target')
    fs.mkdirSync(orgSub, { recursive: true })
    const orgFile = path.join(orgWs, 'note.md')
    fs.writeFileSync(orgFile, 'organize me', 'utf8')
    const orgStoreDir = path.join(tmpRoot, 'org-sup-data')
    fs.mkdirSync(orgStoreDir, { recursive: true })
    const orgMutated = []
    const supSvc = createSupervisorChatService({
      dataDir: orgStoreDir,
      store: createSupervisorStore({ dataDir: orgStoreDir }),
      listWorkspaces: () => [{ id: 'ws-org', path: orgWs, title: 'OrgWS' }],
      onFilesMutated: (detail) => {
        orgMutated.push(detail)
      },
    })
    await supSvc.executeFileOrganize({
      workspaceId: 'ws-org',
      operations: [{ kind: 'move', from: orgFile, toDir: orgSub }],
    })
    check(
      'supervisor-organize-notifies-onFilesMutated',
      Boolean(orgMutated.length === 1 && Array.isArray(orgMutated[0].moved) && orgMutated[0].moved.length === 1),
      orgMutated,
    )
  }
} finally {
  await fsp.rm(tmpRoot, { recursive: true, force: true })
}

if (failures.length > 0) {
  console.error('toaster-active-drop unit: ' + failures.length + ' failed')
  for (const failure of failures) console.error('  FAIL ' + failure)
  process.exit(1)
}
console.log('toaster-active-drop unit: ' + passed + ' checks passed')
