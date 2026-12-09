import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createTrash } from '../lib/trash.js'
import { onToasterActiveChange, setToasterActive, toasterActive } from '../lib/toaster.js'
import {
  createToasterStore,
  matchesFileFilter,
  normalizeSlashPath,
  resolveToasterPath,
  sanitizeToaster,
} from '../lib/toaster-store.js'
import { createToasterService } from '../lib/toaster-service.js'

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
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-toaster-host-fixes-'))
  try {
    await test('resolveToasterPath treats "$" tokens literally and normalizeSlashPath preserves UNC & POSIX roots', () => {
      const srcDir = path.join(tmpRoot, 'proj$&dir$1')
      const resolved = resolveToasterPath('{{source_dir}}/out', { sourceDir: srcDir })
      assert.equal(resolved, path.resolve(srcDir, 'out'))

      assert.equal(normalizeSlashPath('//server/share/sub/'), '//server/share/sub')
      assert.equal(normalizeSlashPath('//server/share/'), '//server/share')
      if (process.platform !== 'win32') {
        assert.equal(normalizeSlashPath('/'), '/')
      }
    })

    await test('sanitizeToaster ignores untrusted src path overrides and guards excludeGlobs ReDoS', () => {
      const untrusted = sanitizeToaster({
        id: 't-evil',
        name: 'Evil',
        configDir: 'C:\\Windows\\System32',
        configPath: 'C:\\Windows\\System32\\toaster.json',
        codeEntryPath: 'C:\\Windows\\System32\\evil.mjs',
      })
      assert.equal(untrusted.configDir, undefined)
      assert.equal(untrusted.configPath, undefined)
      assert.equal(untrusted.codeEntryPath, undefined)

      const fallbackDir = path.join(tmpRoot, 'trusted-card')
      const preserved = sanitizeToaster(
        { id: 't-ok', railPinned: false, codeEntryPath: 'C:\\hijack\\x.mjs' },
        {
          fallback: {
            id: 't-ok',
            name: 'Trusted',
            configDir: fallbackDir,
            configPath: path.join(fallbackDir, 'toaster.json'),
            codeEntryPath: path.join(fallbackDir, 'run.mjs'),
          },
        },
      )
      assert.equal(preserved.configDir, path.resolve(fallbackDir))
      assert.equal(preserved.codeEntryPath, path.resolve(fallbackDir, 'run.mjs'))

      // ReDoS pattern with >8 wildcards must not match/hang, normal *.tmp excludes still work
      const evilGlob = 'a*a*a*a*a*a*a*a*a*a*a*a*b'
      const t0 = Date.now()
      assert.equal(
        matchesFileFilter('C:\\dir\\aaaaaaaaaaaaaaaaaaaaaaaaaaaaaac', 10, { excludeGlobs: [evilGlob] }),
        true,
      )
      assert.ok(Date.now() - t0 < 200)
      assert.equal(matchesFileFilter('C:\\dir\\note.tmp', 10, { excludeGlobs: ['*.tmp'] }), false)
    })

    await test('store prevents default preset resurrection, backs up corrupt JSON, and retains active batches', async () => {
      const dataDir = path.join(tmpRoot, 'store-case')
      const store = createToasterStore({ dataDir })
      const initLoad = await store.loadToasters()
      assert.equal(initLoad.toasters.length, 1)
      const seededId = initLoad.toasters[0].id
      await store.deleteToasterConfig(seededId)
      const reloadAfterDelete = await store.loadToasters()
      assert.equal(reloadAfterDelete.toasters.length, 0, 'deleted seeded preset must stay deleted across restarts')

      // Corrupt runtime-state.json backup
      const rtPath = path.join(dataDir, 'toaster', 'runtime-state.json')
      fs.writeFileSync(rtPath, '{broken json', 'utf8')
      const rtRead = await store.readRuntimeState()
      assert.deepEqual(rtRead.toasters, {})
      const toasterFiles = fs.readdirSync(path.join(dataDir, 'toaster'))
      assert.ok(toasterFiles.some((f) => f.startsWith('runtime-state.json.corrupt-')))

      // Active running batch preserved when writing >120 batches
      const manyBatches = [{ id: 'active-old', toasterId: 'x', jobs: [{ id: 'j0', status: 'running' }] }]
      for (let i = 0; i < 130; i += 1) {
        manyBatches.push({ id: `done-${i}`, toasterId: 'x', jobs: [{ id: `jd-${i}`, status: 'done' }] })
      }
      await store.writeBatches({ batches: manyBatches, notifications: [], seenByToaster: {} })
      const readBack = await store.readBatches()
      assert.ok(readBack.batches.some((b) => b.id === 'active-old'))
    })

    await test('service enforces unarchive/unstash DAG checks, copies inputs instead of hardlinking, and guards output trash', async () => {
      const dataDir = path.join(tmpRoot, 'svc-case')
      const dirA = path.join(tmpRoot, 'watchA')
      const dirB = path.join(tmpRoot, 'watchB')
      const wsDir = path.join(tmpRoot, 'ws')
      const outB = path.join(tmpRoot, 'outside-secret.txt')
      fs.mkdirSync(dirA, { recursive: true })
      fs.mkdirSync(dirB, { recursive: true })
      fs.mkdirSync(wsDir, { recursive: true })
      fs.writeFileSync(outB, 'do-not-trash', 'utf8')

      const trashDir = path.join(tmpRoot, 'trash-bin')
      const trash = createTrash(trashDir)
      const svc = createToasterService({
        dataDir,
        trash,
        isActive: () => true,
        autoStartBackground: false,
        sessionController: {
          create: async () => ({ sessionId: 's-stage-test' }),
          prompt: async (req) => {
            // Mutate any staged file referenced in prompt and verify original stays intact
            const matches = String(req.content[0].text).match(/([A-Za-z]:)?[^\n]*source-note\.txt/g) || []
            for (const p of matches) {
              const clean = p.trim()
              if (clean !== sourceFile && fs.existsSync(clean)) {
                fs.writeFileSync(clean, 'MUTATED-IN-STAGE', 'utf8')
              }
            }
          },
          state: async () => ({ running: false }),
          events: async () => ({ messages: [{ role: 'assistant', content: [{ type: 'text', text: '# summary' }] }] }),
        },
        llm: {
          stream: async function* () {
            await new Promise((r) => setTimeout(r, 80))
            yield { type: 'text-delta', delta: 'late' }
          },
        },
      })
      await svc.start()

      // 1. Copy staging instead of hardlink
      const sourceFile = path.join(wsDir, 'source-note.txt')
      fs.writeFileSync(sourceFile, 'ORIGINAL-SOURCE', 'utf8')
      const cRes = await svc.saveToaster({
        op: 'upsert',
        toaster: {
          id: 't-stage',
          name: 'Stage Copy',
          engine: 'agent',
          deliveryMode: 'file',
          outputMode: 'tray',
        },
      })
      assert.equal(cRes.ok, true)
      const enq = await svc.enqueue({
        toasterId: 't-stage',
        paths: [sourceFile],
        workspacePath: wsDir,
      })
      assert.equal(enq.ok, true)
      // Wait for job completion
      let doneState = null
      for (let i = 0; i < 40; i += 1) {
        doneState = await svc.getState({})
        const b = doneState.batches.find((x) => x.id === enq.batch.id)
        if (b && b.status !== 'running') break
        await new Promise((r) => setTimeout(r, 40))
      }
      assert.equal(
        fs.readFileSync(sourceFile, 'utf8'),
        'ORIGINAL-SOURCE',
        'staged mutation must not corrupt source via hardlink',
      )

      // 2. Unarchive DAG cycle rejection
      await svc.saveToaster({
        op: 'upsert',
        toaster: {
          id: 'card-a',
          name: 'Card A',
          archived: false,
          outputMode: 'store',
          outputDir: dirB,
          watchRoutes: [{ id: 'ra', folderPath: dirA, enabled: true }],
        },
      })
      await svc.saveToaster({
        op: 'upsert',
        toaster: {
          id: 'card-b',
          name: 'Card B',
          archived: true,
          outputMode: 'store',
          outputDir: dirA,
          watchRoutes: [{ id: 'rb', folderPath: dirB, enabled: true }],
        },
      })
      const unarch = await svc.saveToaster({ op: 'unarchive', id: 'card-b' })
      assert.equal(unarch.ok, false)

      // 3. handleOutputs('trash') rejects unscoped empty call & rejects out-of-bounds OS paths
      const bareTrash = await svc.handleOutputs({ op: 'trash', toasterId: 't-stage' })
      assert.equal(bareTrash.ok, false)

      const evilTrash = await svc.handleOutputs({ op: 'trash', toasterId: 't-stage', paths: [outB] })
      assert.equal(evilTrash.ok, true)
      assert.equal(evilTrash.trashed, 0)
      assert.equal(fs.existsSync(outB), true, 'out-of-bounds path must NOT be trashed')

      svc.dispose()
    })

    await test('onToasterActiveChange notifies subscribers cleanly', () => {
      const prev = toasterActive()
      const events = []
      const unsub = onToasterActiveChange((val) => events.push(val))
      setToasterActive(!prev)
      setToasterActive(prev)
      unsub()
      assert.deepEqual(events, [!prev, prev])
    })

    console.log(`toaster-host-fixes.unit: ${passed} passed`)
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
}

run().catch((err) => {
  console.error(err)
  process.exit(1)
})
