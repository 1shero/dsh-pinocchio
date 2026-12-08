// Unit tests for:
//   1. Raw-FS ASAR-safe copy / move / trash / restore & abort cleanup (e.g. Zlib\resources\app.asar)
//   2. Host cancellable + rollback-capable file operation manager (copy, move, trash, undo, redo, restore)
//   3. Client floating progress overlay, anti-flicker runner, and clipboard/mutations cancel handling
//   4. Workspace Manager 3-view (Grid / List / Card) workspace FLIP keys
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { rawFs as fs, rawFsp as fsp, createAbortError, isAbortError } from '../lib/raw-fs.js'
import { copyTree, ensureDirectory, listTree, measureTree, renameTree, safeRemove } from '../lib/core.js'
import { createTrash } from '../lib/trash.js'
import { createFileOpManager } from '../lib/file-ops.js'
import { hasAction, summarizeAction } from '../lib/action-catalog.js'
import { createFileOpOverlay, fileOpProgressModel, formatProgressBytes } from '../src/ui/file-op-toast.js'
import { createFileOpRunner } from '../src/files/file-op-runner.js'
import { createClipboard } from '../src/files/clipboard.js'
import { createMutations } from '../src/files/mutations.js'
import { createWorkspaceSupervisorView } from '../src/supervisor/workspace-manager-view.js'

function h(type, props, ...children) {
  const flat = children.length === 1 ? children[0] : children
  return { type, props: Object.assign({}, props || {}, { children: flat }) }
}

function createFakeReact() {
  const states = []
  const refs = []
  let sIdx = 0
  let rIdx = 0
  return {
    reset() {
      sIdx = 0
      rIdx = 0
    },
    createElement: h,
    useState(init) {
      const i = sIdx++
      if (!(i in states)) states[i] = typeof init === 'function' ? init() : init
      const set = (value) => {
        states[i] = typeof value === 'function' ? value(states[i]) : value
      }
      return [states[i], set]
    },
    useRef(init) {
      const i = rIdx++
      if (!(i in refs)) refs[i] = { current: init }
      return refs[i]
    },
    useMemo(fn) {
      return fn()
    },
    useCallback(fn) {
      return fn
    },
    useEffect() {},
    useLayoutEffect() {},
  }
}

function findElements(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) findElements(child, predicate, out)
    return out
  }
  if (predicate(node)) out.push(node)
  if (node.props && node.props.children) findElements(node.props.children, predicate, out)
  return out
}

function makeFakeEvent() {
  let stopped = false
  return {
    stopPropagation() {
      stopped = true
    },
    get stopped() {
      return stopped
    },
  }
}

let passed = 0
async function test(name, fn) {
  await fn()
  passed += 1
}

const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'fm-fileops-'))

try {
  await test('Action catalog registers fileOpStart, fileOpStatus, fileOpCancel with redacted summaries', () => {
    for (const name of ['fileOpStart', 'fileOpStatus', 'fileOpCancel']) {
      assert.equal(hasAction(name), true)
    }
    assert.deepEqual(summarizeAction('fileOpStart', { kind: 'paste', mode: 'move', sources: ['a', 'b', 'c'] }), {
      kind: 'paste',
      mode: 'move',
      count: 3,
    })
    assert.deepEqual(summarizeAction('fileOpStatus', { jobId: 'fop-123' }), { jobId: 'fop-123' })
    assert.deepEqual(summarizeAction('fileOpCancel', { jobId: 'fop-123' }), { jobId: 'fop-123' })
  })

  await test('Raw-FS copyTree, trash and restore handle malformed .asar files and read-only files cleanly', async () => {
    const workDir = path.join(tmpRoot, 'asar-test')
    const dataDir = path.join(workDir, 'data')
    const zlibDir = path.join(workDir, 'Zlib')
    const resourcesDir = path.join(zlibDir, 'resources')
    const copyDst = path.join(workDir, 'copied')
    await fsp.mkdir(resourcesDir, { recursive: true })
    await fsp.mkdir(copyDst, { recursive: true })

    // Deliberately non-ASAR bytes inside a file named `app.asar` (reproduces Electron Invalid package bug).
    const asarBytes = Buffer.from('CORRUPT_OR_ENCRYPTED_NON_ASAR_PAYLOAD_1234567890')
    const asarFile = path.join(resourcesDir, 'app.asar')
    const roFile = path.join(resourcesDir, 'readonly.txt')
    await fsp.writeFile(asarFile, asarBytes)
    await fsp.writeFile(roFile, 'readonly-content', 'utf8')
    await fsp.chmod(roFile, 0o444)

    // Measure & list
    const measured = await measureTree([zlibDir])
    assert.equal(measured.files, 2)
    assert.equal(measured.complete, true)
    const listed = await listTree(resourcesDir)
    assert.equal(
      listed.entries.some((e) => e.name === 'app.asar' && !e.dir),
      true,
    )

    // Copy tree with progress reporting
    let progressFiles = 0
    const copied = await copyTree(zlibDir, copyDst, {
      mode: 'copy',
      onProgress: (delta) => {
        progressFiles += delta.filesDelta || 0
      },
    })
    assert.equal(progressFiles, 2)
    const copiedAsar = await fsp.readFile(path.join(copied.destination, 'resources', 'app.asar'))
    assert.deepEqual(copiedAsar, asarBytes)

    // Trash & restore the original folder containing `app.asar` + read-only file
    const trash = createTrash(dataDir)
    const record = await trash.trash(zlibDir)
    assert.equal(fs.existsSync(zlibDir), false)
    assert.equal(fs.existsSync(path.join(record.storedPath, 'resources', 'app.asar')), true)

    const restored = await trash.restore(record.id)
    assert.equal(fs.existsSync(path.join(restored.destination, 'resources', 'app.asar')), true)
    const restoredBytes = await fsp.readFile(path.join(restored.destination, 'resources', 'app.asar'))
    assert.deepEqual(restoredBytes, asarBytes)

    // Abort mid-copy cleans up partial destination and preserves source
    const ac = new AbortController()
    let sawFirst = false
    const abortDst = path.join(workDir, 'aborted-copy')
    await fsp.mkdir(abortDst, { recursive: true })
    await assert.rejects(
      () =>
        copyTree(zlibDir, abortDst, {
          mode: 'copy',
          signal: ac.signal,
          onProgress: () => {
            if (!sawFirst) {
              sawFirst = true
              ac.abort()
            }
          },
        }),
      (err) => isAbortError(err),
    )
    assert.equal(fs.existsSync(path.join(abortDst, 'Zlib')), false)
    assert.equal(fs.existsSync(zlibDir), true)

    await safeRemove(workDir)
    assert.equal(fs.existsSync(workDir), false)
  })

  await test('FileOpManager cancel rolls back copy, move, trash, and undo cleanly', async () => {
    const workDir = path.join(tmpRoot, 'ops-rollback')
    const srcDir = path.join(workDir, 'src')
    const dstDir = path.join(workDir, 'dst')
    const dataDir = path.join(workDir, 'data')
    await fsp.mkdir(srcDir, { recursive: true })
    await fsp.mkdir(dstDir, { recursive: true })

    const f1 = path.join(srcDir, 'one.txt')
    const f2 = path.join(srcDir, 'two.txt')
    await fsp.writeFile(f1, 'one-data', 'utf8')
    await fsp.writeFile(f2, 'two-data', 'utf8')

    const trash = createTrash(dataDir)
    const history = { undo: [], redo: [] }
    const pushHistory = (entry) => {
      history.undo.push(entry)
      history.redo.length = 0
    }

    // Controlled gate pauses right before item #2 so tests cancel deterministically mid-batch.
    let gate = null
    let gatedCopyCalls = 0
    const gatedCopyTree = async (src, dst, opts) => {
      gatedCopyCalls += 1
      if (gate && gatedCopyCalls === 2) {
        await gate(opts && opts.signal)
      }
      return copyTree(src, dst, opts)
    }

    const applyStep = async (step, forward, opts = {}) => {
      const fn = opts && opts.signal ? gatedCopyTree : copyTree
      if (step.kind === 'move') {
        const s = forward ? step.from : step.to
        const d = forward ? path.dirname(step.to) : path.dirname(step.from)
        const res = await fn(s, d, {
          mode: 'move',
          conflict: 'rename',
          signal: opts.signal,
          onProgress: opts.onProgress,
        })
        return res.destination
      }
      if (step.kind === 'trash') {
        if (forward) {
          const rec = await trash.trash(step.path, opts)
          step.id = rec.id
          return step.path
        }
        const restored = await trash.restore(step.id, opts)
        return restored.destination
      }
      if (step.kind === 'rename') {
        const s = forward ? step.from : step.to
        const n = forward ? path.basename(step.to) : path.basename(step.from)
        await renameTree(s, n)
        return forward ? step.to : step.from
      }
      throw new Error('unsupported')
    }

    let mutatedCount = 0
    const manager = createFileOpManager({
      copyTree: gatedCopyTree,
      trash,
      history,
      pushHistory,
      applyStep,
      onMutated: () => {
        mutatedCount += 1
      },
    })

    const makeCancelGate =
      (getJobId, targetManager = manager) =>
      (signal) =>
        new Promise((resolve, reject) => {
          const onAbort = () => reject(createAbortError())
          if (signal && signal.aborted) return onAbort()
          if (signal) signal.addEventListener('abort', onAbort, { once: true })
          setTimeout(() => targetManager.cancel(getJobId()), 15)
        })

    // 1. Copy cancel -> removes item 1's copied file, leaves history empty.
    gatedCopyCalls = 0
    let copyJobId = ''
    gate = makeCancelGate(() => copyJobId)
    const copyJob = manager.start({ kind: 'paste', mode: 'copy', sources: [f1, f2], destination: dstDir })
    copyJobId = copyJob.jobId
    const copyFinal = await manager.waitFor(copyJob.jobId)
    assert.equal(copyFinal.status, 'cancelled')
    assert.equal(copyFinal.rollback.attempted, 1)
    assert.equal(copyFinal.rollback.reverted, 1)
    assert.equal(fs.existsSync(path.join(dstDir, 'one.txt')), false)
    assert.equal(fs.existsSync(f1), true)
    assert.equal(history.undo.length, 0)

    // 2. Move cancel -> moves item 1 BACK to srcDir, leaves dstDir empty & history empty.
    gatedCopyCalls = 0
    let moveJobId = ''
    gate = makeCancelGate(() => moveJobId)
    const moveJob = manager.start({ kind: 'paste', mode: 'move', sources: [f1, f2], destination: dstDir })
    moveJobId = moveJob.jobId
    const moveFinal = await manager.waitFor(moveJob.jobId)
    assert.equal(moveFinal.status, 'cancelled')
    assert.equal(moveFinal.rollback.reverted, 1)
    assert.equal(fs.existsSync(f1), true)
    assert.equal(fs.existsSync(f2), true)
    assert.equal(fs.existsSync(path.join(dstDir, 'one.txt')), false)
    assert.equal(history.undo.length, 0)

    // 3. Complete a real move (no gate), then cancel UNDO mid-way -> re-applies undone step & preserves undo entry!
    gate = null
    const moveOk = manager.start({ kind: 'paste', mode: 'move', sources: [f1, f2], destination: dstDir })
    const moveOkFinal = await manager.waitFor(moveOk.jobId)
    assert.equal(moveOkFinal.status, 'done')
    assert.equal(history.undo.length, 1)
    assert.equal(fs.existsSync(path.join(dstDir, 'one.txt')), true)
    assert.equal(fs.existsSync(path.join(dstDir, 'two.txt')), true)

    gatedCopyCalls = 0
    let undoJobId = ''
    gate = makeCancelGate(() => undoJobId)
    const undoJob = manager.start({ kind: 'undo' })
    undoJobId = undoJob.jobId
    const undoFinal = await manager.waitFor(undoJob.jobId)
    assert.equal(undoFinal.status, 'cancelled')
    assert.equal(undoFinal.rollback.reverted, 1)
    // Both files must remain in dstDir (pre-undo state) and history.undo must still hold the entry!
    assert.equal(fs.existsSync(path.join(dstDir, 'one.txt')), true)
    assert.equal(fs.existsSync(path.join(dstDir, 'two.txt')), true)
    assert.equal(fs.existsSync(f1), false)
    assert.equal(fs.existsSync(f2), false)
    assert.equal(history.undo.length, 1)

    // 4. Complete undo normally -> both files return to srcDir.
    gate = null
    const undoOk = manager.start({ kind: 'undo' })
    const undoOkFinal = await manager.waitFor(undoOk.jobId)
    assert.equal(undoOkFinal.status, 'done')
    assert.equal(undoOkFinal.result.ok, true)
    assert.equal(fs.existsSync(f1), true)
    assert.equal(fs.existsSync(f2), true)
    assert.equal(history.redo.length, 1)

    // 5. Trash cancel -> restores item 1 from trash back to srcDir!
    let trashCall = 0
    const origTrash = trash.trash
    let trashJobId = ''
    const gatedTrash = Object.assign({}, trash, {
      trash: async (target, opts) => {
        trashCall += 1
        if (trashCall === 2) {
          await makeCancelGate(() => trashJobId, trashManager)(opts && opts.signal)
        }
        return origTrash(target, opts)
      },
    })
    const trashManager = createFileOpManager({ trash: gatedTrash, history, pushHistory, applyStep })
    const tJob = trashManager.start({ kind: 'trash', paths: [f1, f2] })
    trashJobId = tJob.jobId
    const tFinal = await trashManager.waitFor(tJob.jobId)
    assert.equal(tFinal.status, 'cancelled')
    assert.equal(tFinal.rollback.reverted, 1)
    assert.equal(fs.existsSync(f1), true)
    assert.equal(fs.existsSync(f2), true)
    assert.equal((await trash.list()).entries.length, 0)
    assert.ok(mutatedCount >= 4)

    manager.dispose()
    trashManager.dispose()
  })

  await test('Client FileOpOverlay and FileOpRunner support anti-flicker delay, live progress and cancel', async () => {
    assert.equal(formatProgressBytes(0), '0 B')
    assert.equal(formatProgressBytes(2048), '2.0 KB')
    assert.equal(formatProgressBytes(5 * 1024 * 1024), '5.0 MB')

    const model = fileOpProgressModel({
      jobId: 'j1',
      label: '正在移动',
      status: 'running',
      phase: 'processing',
      totalItems: 10,
      completedItems: 4,
      totalFiles: 100,
      completedFiles: 50,
      totalBytes: 10 * 1024 * 1024,
      completedBytes: 5 * 1024 * 1024,
      scanComplete: true,
      currentName: 'app.asar',
    })
    assert.equal(model.percent, 50)
    assert.equal(model.cancellable, true)
    assert.ok(model.detailText.includes('50 / 100'))
    assert.equal(model.currentName, 'app.asar')

    const cancellingModel = fileOpProgressModel({
      jobId: 'j1',
      label: '正在取消移动并还原…',
      status: 'rolling-back',
      phase: 'rolling-back',
    })
    assert.equal(cancellingModel.percent, null)
    assert.equal(cancellingModel.cancelling, true)
    assert.equal(cancellingModel.cancellable, false)

    // Overlay rendering & cancel click
    const cancelledIds = []
    const { FileOpOverlay } = createFileOpOverlay({ h })
    assert.equal(FileOpOverlay({ jobs: [{ jobId: 'j1', visible: false }], onCancel: () => {} }), null)
    const tree = FileOpOverlay({
      jobs: [
        {
          jobId: 'j1',
          label: '正在移动',
          status: 'running',
          phase: 'processing',
          totalItems: 4,
          completedItems: 2,
          visible: true,
        },
      ],
      onCancel: (id) => cancelledIds.push(id),
    })
    const cancelBtns = findElements(tree, (el) => el.props && el.props['data-fm-file-op-cancel'] === 'j1')
    assert.equal(cancelBtns.length, 1)
    const ev = makeFakeEvent()
    cancelBtns[0].props.onClick(ev)
    assert.equal(ev.stopped, true)
    assert.deepEqual(cancelledIds, ['j1'])

    // Runner: slow job becomes visible, triggers cancel RPC, and cleans up state.fileOps on completion.
    let state = { info: { fileOps: true }, fileOps: [], selection: ['D:\\a.txt'], anchor: 'D:\\a.txt', windows: [] }
    let polls = 0
    let cancelRpcCalled = false
    let sawVisible = false
    const runner = createFileOpRunner({
      getState: () => state,
      patch: (next) => {
        state = Object.assign({}, state, next)
        if ((state.fileOps || []).some((j) => j.visible)) sawVisible = true
      },
      rpc: async (action) => {
        if (action === 'fileOpStart') {
          return {
            jobId: 'j-slow',
            kind: 'trash',
            label: '正在删除',
            status: 'running',
            phase: 'processing',
            totalItems: 2,
            completedItems: 0,
          }
        }
        if (action === 'fileOpCancel') {
          cancelRpcCalled = true
          return { ok: true }
        }
        if (action === 'fileOpStatus') {
          polls += 1
          if (polls === 1) {
            setTimeout(() => runner.cancel('j-slow'), 5)
            return {
              jobId: 'j-slow',
              kind: 'trash',
              label: '正在删除',
              status: 'running',
              phase: 'processing',
              totalItems: 2,
              completedItems: 1,
            }
          }
          return {
            jobId: 'j-slow',
            kind: 'trash',
            label: '正在取消删除并还原…',
            status: 'cancelled',
            phase: 'done',
            rollback: { attempted: 1, reverted: 1, failed: [] },
            result: { cancelled: true, done: [], failed: [] },
          }
        }
        return null
      },
      showDelayMs: 10,
      pollIntervalMs: 15,
    })

    const tips = []
    const refreshed = []
    const mutations = createMutations({
      getState: () => state,
      patch: (next) => {
        state = Object.assign({}, state, next)
      },
      rpc: async () => ({}),
      t: (k) => k,
      setTip: (msg) => tips.push(msg),
      describeError: String,
      baseName: (p) =>
        String(p || '')
          .split('\\')
          .pop() || '',
      dirName: (p) => {
        const idx = String(p || '').lastIndexOf('\\')
        return idx > 0 ? String(p).slice(0, idx) : ''
      },
      samePath: (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase(),
      refreshPath: (dir) => refreshed.push(dir),
      fileOps: runner,
      reportFailures: () => {},
      loadTrash: () => {},
    })

    await mutations.trashSelection()
    assert.equal(sawVisible, true)
    assert.equal(cancelRpcCalled, true)
    assert.equal(state.fileOps.length, 0)
    // Selection preserved on cancelled delete!
    assert.deepEqual(state.selection, ['D:\\a.txt'])
    assert.ok(tips.some((t) => t.includes('已取消删除并还原')))
    assert.deepEqual(refreshed, ['D:'])

    // Clipboard move cancellation preserves clipboard and selection.
    const clipTips = []
    const clipboard = createClipboard({
      getState: () => state,
      patch: (next) => {
        state = Object.assign({}, state, next)
      },
      rpc: async () => ({}),
      t: (k) => k,
      setTip: (msg) => clipTips.push(msg),
      describeError: String,
      baseName: (p) =>
        String(p || '')
          .split('\\')
          .pop() || '',
      dirName: () => 'D:\\src',
      samePath: (a, b) => String(a || '').toLowerCase() === String(b || '').toLowerCase(),
      refreshPath: () => {},
      fileOps: {
        isSupported: () => true,
        run: async () => ({ status: 'cancelled', rollback: { attempted: 1, reverted: 1, failed: [] } }),
      },
      reportFailures: () => {},
      entriesIn: () => [],
      pasteTarget: () => 'D:\\dst',
    })
    await clipboard.runPaste('D:\\dst', ['D:\\src\\a.txt'], 'move', 'rename')
    assert.ok(clipTips.some((t) => t.includes('已取消移动并撤销变更')))
    runner.dispose()
  })

  await test('Workspace Manager Grid, List and Card views all attach data-fm-flip-key on workspace nodes', () => {
    const workspaces = [
      { id: 'ws1', path: 'D:\\alpha', title: 'Alpha' },
      { id: 'ws2', path: 'D:\\beta', title: 'Beta' },
    ]
    const metrics = {
      revision: 1,
      workspaces: [
        { id: 'ws1', path: 'D:\\alpha', title: 'Alpha', sessionCount: 2, updatedAt: 2000 },
        { id: 'ws2', path: 'D:\\beta', title: 'Beta', sessionCount: 1, updatedAt: 1000 },
      ],
    }

    for (const viewMode of ['grid', 'list', 'card']) {
      const fakeReact = createFakeReact()
      const supervisor = createWorkspaceSupervisorView({
        h,
        React: fakeReact,
        storage: null,
        now: () => 5000,
        icons: { attachIcon: () => {} },
        glyphFor: () => '📄',
      })
      const tree = supervisor.SupervisorView({
        viewMode,
        sort: 'updatedAt',
        sortDir: 'desc',
        filter: 'all',
        query: '',
        includeArchived: false,
        cardScale: 1,
        selectedIds: [],
        anchorId: null,
        onSelectionChange: () => {},
        onQueryChange: () => {},
        onViewChange: () => {},
        onOpen: () => {},
        snapshot: {
          workspaces,
          sessions: [],
          pinnedIds: [],
          settings: {},
          wmFixture: { metrics, cards: { revision: 1, cards: [] } },
        },
      })
      const flipNodes = findElements(
        tree,
        (el) =>
          el.props &&
          typeof el.props['data-fm-flip-key'] === 'string' &&
          el.props['data-fm-flip-key'].startsWith('ws:'),
      )
      assert.deepEqual(
        flipNodes.map((n) => n.props['data-fm-flip-key']),
        ['ws:ws1', 'ws:ws2'],
        'viewMode=' + viewMode + ' attaches data-fm-flip-key on every workspace node',
      )
    }
  })
} finally {
  await safeRemove(tmpRoot).catch(() => {})
}

console.log('[file-ops-and-wm-flip.unit] PASS ' + passed + ' cases')
