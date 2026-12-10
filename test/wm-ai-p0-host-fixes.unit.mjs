/**
 * Stage 1 (P0) host security, sandbox, path containment & lifecycle regression tests.
 *
 * Run with: `node test/wm-ai-p0-host-fixes.unit.mjs`
 */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

import { createAiPhaseService } from '../lib/ai-phase-service.js'
import { createAiTurnSummaryStore } from '../lib/ai-turn-summary-store.js'
import { createAiTurnDiffService } from '../lib/ai-turn-diff.js'
import {
  createInternalWorkspaceManager,
  internalPrismRunDir,
  internalTempRunDir,
  internalToasterRunDir,
} from '../lib/internal-workspaces.js'
import { createOrphanSessionPatrol } from '../lib/orphan-session-patrol.js'
import { extractGitDiff } from '../lib/prism-scanner.js'
import { createSessionTrash } from '../lib/session-trash.js'
import { createSupervisorChatService, validatePlanOperation } from '../lib/supervisor-chat.js'
import { createSupervisorStore } from '../lib/supervisor-store.js'

const execFileAsync = promisify(execFile)

async function runGit(cwd, args) {
  return execFileAsync('git', ['-C', cwd, ...args], { windowsHide: true })
}

function makeTempDir(prefix) {
  return fsp.mkdtemp(path.join(os.tmpdir(), prefix))
}

async function run() {
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'

  // ---------------------------------------------------------------------------
  // 1. index.js lifecycle & fail-closed wiring checks
  // ---------------------------------------------------------------------------
  {
    const indexSrc = await fsp.readFile(path.resolve('index.js'), 'utf8')
    const applyActivateCall = /activate\(([\s\S]*?)\)\s*}\s*catch/.exec(indexSrc)
    assert.ok(applyActivateCall, 'index.js calls activate(...) from apply()')
    assert.ok(applyActivateCall[1].includes('phaseServiceForActivation'), 'activate passes phaseServiceForActivation')
    assert.ok(applyActivateCall[1].includes('unsubscribeToasterActive'), 'activate passes unsubscribeToasterActive')
    assert.ok(applyActivateCall[1].includes('replySummaryForActivation'), 'activate passes replySummaryForActivation')
    assert.ok(
      applyActivateCall[1].includes('notificationStoreForActivation'),
      'activate passes notificationStoreForActivation',
    )

    const activateDef = /function activate\(([\s\S]*?)\)\s*\{/.exec(indexSrc)
    assert.ok(activateDef, 'activate(...) declaration exists')
    assert.ok(activateDef[1].includes('phaseServiceForActivation'), 'activate receives phaseServiceForActivation')
    assert.ok(activateDef[1].includes('unsubscribeToasterActive'), 'activate receives unsubscribeToasterActive')
    assert.ok(activateDef[1].includes('replySummaryForActivation'), 'activate receives replySummaryForActivation')
    assert.ok(
      activateDef[1].includes('notificationStoreForActivation'),
      'activate receives notificationStoreForActivation',
    )
    assert.ok(
      indexSrc.includes('isProtectedSession: (sid) => aiSidechatStore.isHidden(sid)'),
      'isProtectedSession wired',
    )
    assert.ok(indexSrc.includes('requireReadonlySandbox: true'), 'requireReadonlySandbox: true wired')
    console.log('  ok  index.js lifecycle & security wiring verified')
  }

  // ---------------------------------------------------------------------------
  // 2. prism-scanner & ai-turn-diff git/path hardening
  // ---------------------------------------------------------------------------
  {
    const tmp = await makeTempDir('dsh-p0-git-')
    try {
      const repoRoot = path.join(tmp, 'repo')
      const workspaceDir = path.join(repoRoot, 'subws')
      const outsideSibling = path.join(repoRoot, 'subws-secret')
      const outsideRepoSecret = path.join(tmp, 'outside-secret')
      await fsp.mkdir(workspaceDir, { recursive: true })
      await fsp.mkdir(outsideSibling, { recursive: true })
      await fsp.mkdir(outsideRepoSecret, { recursive: true })
      await fsp.writeFile(path.join(outsideRepoSecret, 'token.txt'), 'TOP_SECRET_OUTSIDE', 'utf8')
      await fsp.writeFile(path.join(repoRoot, 'repo-root-secret.txt'), 'REPO_ROOT_SECRET', 'utf8')
      await fsp.writeFile(path.join(outsideSibling, 'sibling.txt'), 'SIBLING_SECRET', 'utf8')

      await runGit(repoRoot, ['init'])
      await runGit(repoRoot, ['config', 'user.email', 'test@example.com'])
      await runGit(repoRoot, ['config', 'user.name', 'Test'])
      await fsp.writeFile(path.join(workspaceDir, 'tracked.txt'), 'line1\n', 'utf8')
      await runGit(repoRoot, ['add', '.'])
      await runGit(repoRoot, ['commit', '-m', 'init'])
      await fsp.writeFile(path.join(workspaceDir, 'tracked.txt'), 'line1\nline2\n', 'utf8')

      // Junction inside workspace pointing outside
      const junctionDir = path.join(workspaceDir, 'escaped-link')
      await fsp.symlink(outsideRepoSecret, junctionDir, linkType)

      // Spy on git calls for default vs custom args
      const recordedGitCalls = []
      const scannerCode = await fsp.readFile(path.resolve('lib/prism-scanner.js'), 'utf8')
      assert.equal(scannerCode.includes('safe.directory=*'), false, 'prism-scanner must not inject safe.directory=*')

      // Invalid relPath variants blocked
      for (const badPath of ['../repo-root-secret.txt', 'a/..', 'C:secret.txt', '//server/share/a', '-p']) {
        const res = await extractGitDiff({ rootPath: workspaceDir, relPath: badPath })
        assert.equal(res.ok, false, `extractGitDiff rejects bad relPath: ${badPath}`)
      }

      // Junction escape blocked in untracked working-tree fallback
      const juncRes = await extractGitDiff({ rootPath: workspaceDir, relPath: 'escaped-link/token.txt' })
      assert.equal(juncRes.newText, null, 'extractGitDiff does not read untracked file through junction symlink')

      // Even with pathScope: 'repo', working-tree untracked fallback must NOT read files outside workspaceDir!
      const repoFallbackRes = await extractGitDiff({
        rootPath: workspaceDir,
        relPath: 'repo-root-secret.txt',
        pathScope: 'repo',
      })
      assert.equal(repoFallbackRes.newText, null, 'working-tree fallback with pathScope=repo never reads outside dir')

      // Real single-file working-tree diff succeeds and custom execGit spy receives --no-ext-diff --no-textconv
      const diffSpy = await extractGitDiff({
        rootPath: workspaceDir,
        relPath: 'tracked.txt',
        execGit: async (args) => {
          recordedGitCalls.push(args)
          if (args[0] === 'diff') return { stdout: '@@ -1 +1,2 @@\n line1\n+line2\n', truncated: false }
          if (args[0] === 'show') return { stdout: 'line1\n', truncated: false }
          return { stdout: '', truncated: false }
        },
      })
      assert.equal(diffSpy.ok, true)
      const diffCmd = recordedGitCalls.find((a) => a[0] === 'diff')
      assert.ok(diffCmd && diffCmd.includes('--no-ext-diff') && diffCmd.includes('--no-textconv'))

      // ai-turn-diff: drive-relative C:foo.txt blocked, valid D:\repo\src\foo.js allowed, working-tree never escalates to pathScope='repo'
      let sawScope = null
      const tdSvc = createAiTurnDiffService({
        sessionController: () => ({
          events: async () => ({ records: [] }),
        }),
        extractGitDiff: async (opts) => {
          sawScope = opts.pathScope
          return { ok: true, unifiedDiff: '@@ -1 +1 @@\n-a\n+b\n', oldText: 'a', newText: 'b' }
        },
      })
      const badDriveRel = await tdSvc.getTurnDiff({ sessionId: 's1', filePath: 'C:foo.txt', cwd: workspaceDir })
      assert.equal(badDriveRel.available, false, 'drive-relative C:foo.txt rejected')
      const badOutsideWin = await tdSvc.getTurnDiff({
        sessionId: 's1',
        filePath: path.join(outsideRepoSecret, 'token.txt'),
        cwd: workspaceDir,
      })
      assert.equal(badOutsideWin.available, false, 'outside absolute path rejected by isSafeRelTarget')
      const wtDiff = await tdSvc.getTurnDiff({
        sessionId: 's1',
        filePath: path.join(workspaceDir, 'tracked.txt'),
        cwd: workspaceDir,
        pathScope: 'repo',
      })
      assert.equal(wtDiff.ok, true)
      assert.equal(sawScope, '', 'working-tree diff never escalates to pathScope="repo"')
      console.log('  ok  prism-scanner & ai-turn-diff git/path hardening verified')
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {})
    }
  }

  // ---------------------------------------------------------------------------
  // 3. ai-phase-service read-only sandbox & fail-closed guards
  // ---------------------------------------------------------------------------
  {
    const tmp = await makeTempDir('dsh-p0-phase-')
    const store = createAiTurnSummaryStore({
      dataDir: tmp,
      getSummaryDir: async () => path.join(tmp, 'summary'),
    })
    try {
      const sourceRecords = []
      for (let t = 1; t <= 2; t += 1) {
        sourceRecords.push({
          seq: t * 10 - 1,
          type: 'user/message',
          time: 1700000000000 + t * 60000,
          data: { source: { kind: 'user' }, content: [{ type: 'text', text: `第 ${t} 轮用户输入` }] },
        })
        sourceRecords.push({
          seq: t * 10,
          type: 'assistant/message',
          time: 1700000005000 + t * 60000,
          data: {
            turn: t,
            message: { role: 'assistant', content: [{ type: 'text', text: `第 ${t} 轮助手回复` }] },
          },
        })
      }

      // 3a. requireReadonlySandbox: true aborts BEFORE prompt if preset cannot be applied
      let prompted = false
      let cancelledIds = []
      const failClosedSvc = createAiPhaseService({
        store,
        dataDir: tmp,
        requireReadonlySandbox: true,
        permissionPresets: null,
        sessionController: {
          async create() {
            return { sessionId: 'ag-ro-fail' }
          },
          async cancel(req) {
            cancelledIds.push(req.sessionId)
          },
          async prompt() {
            prompted = true
          },
          async events(req) {
            if (req && req.address && req.address.sessionId === 's-ro')
              return { records: sourceRecords, hasMore: false }
            return { records: [] }
          },
        },
        readSettings: async () => ({ ai: { summaryModel: 'deepseek::deepseek-flash' } }),
        agentPollMs: 5,
      })
      await failClosedSvc.startOrganizeHistory({ sessionId: 's-ro', scope: 'all' })
      while (failClosedSvc.getOrganizeStatus('s-ro')?.status === 'running') {
        await new Promise((r) => setTimeout(r, 10))
      }
      const roSt = failClosedSvc.getOrganizeStatus('s-ro')
      assert.equal(roSt.status, 'error')
      assert.equal(prompted, false, 'prompt must NOT run when readonly preset fails')
      assert.ok(cancelledIds.includes('ag-ro-fail'), 'session cancelled on preset failure')

      // 3b. array pendingInput without kind/type/toolName triggers pending-approval breaker
      let pendingCancelled = []
      const pendingSvc = createAiPhaseService({
        store,
        dataDir: tmp,
        requireReadonlySandbox: false,
        sessionController: {
          async create() {
            return { sessionId: 'ag-pend' }
          },
          async cancel(req) {
            pendingCancelled.push(req.sessionId)
          },
          async prompt() {},
          async state() {
            return { running: true, pendingInput: [{ id: 'approval-without-kind' }] }
          },
          async events(req) {
            if (req && req.address && req.address.sessionId === 's-pend')
              return { records: sourceRecords, hasMore: false }
            return { records: [] }
          },
        },
        readSettings: async () => ({ ai: { summaryModel: 'deepseek::deepseek-flash' } }),
        agentPollMs: 5,
      })
      await pendingSvc.startOrganizeHistory({ sessionId: 's-pend', scope: 'all' })
      while (pendingSvc.getOrganizeStatus('s-pend')?.status === 'running') {
        await new Promise((r) => setTimeout(r, 10))
      }
      assert.ok(pendingCancelled.includes('ag-pend'), 'opaque non-empty pendingInput array triggers cancel')

      // 3c. tool/call targeting path outside runDir triggers immediate abort + cancel
      let escCancelled = []
      const escSvc = createAiPhaseService({
        store,
        dataDir: tmp,
        requireReadonlySandbox: false,
        sessionController: {
          async create() {
            return { sessionId: 'ag-esc' }
          },
          async cancel(req) {
            escCancelled.push(req.sessionId)
          },
          async prompt() {},
          async state() {
            return { running: true }
          },
          async events(req) {
            if (req.address?.sessionId === 's-esc') return { records: sourceRecords }
            return {
              records: [
                {
                  seq: 1,
                  type: 'tool/call',
                  data: { name: 'read', arguments: JSON.stringify({ path: '../secret.txt' }) },
                },
              ],
            }
          },
        },
        readSettings: async () => ({ ai: { summaryModel: 'deepseek::deepseek-flash' } }),
        agentPollMs: 5,
      })
      await escSvc.startOrganizeHistory({ sessionId: 's-esc', scope: 'all' })
      while (escSvc.getOrganizeStatus('s-esc')?.status === 'running') {
        await new Promise((r) => setTimeout(r, 10))
      }
      assert.equal(escSvc.getOrganizeStatus('s-esc').status, 'error')
      assert.ok(escCancelled.includes('ag-esc'), 'out-of-runDir tool/call path triggers cancel')

      // 3d. dispose() cancels active agent sessions & scrubbed temp runs dir on early failure
      let disposeCancelled = []
      let dispPrompted = false
      const dispSvc = createAiPhaseService({
        store,
        dataDir: tmp,
        requireReadonlySandbox: false,
        sessionController: {
          async create() {
            return { sessionId: 'ag-disp' }
          },
          async cancel(req) {
            disposeCancelled.push(req.sessionId)
          },
          async prompt() {
            dispPrompted = true
          },
          async state() {
            return { running: true }
          },
          async events(req) {
            if (req && req.address && req.address.sessionId === 's-disp')
              return { records: sourceRecords, hasMore: false }
            return { records: [] }
          },
        },
        readSettings: async () => ({ ai: { summaryModel: 'deepseek::deepseek-flash' } }),
        agentPollMs: 50,
      })
      await dispSvc.startOrganizeHistory({ sessionId: 's-disp', scope: 'all' })
      for (let i = 0; i < 40 && !dispPrompted; i += 1) {
        await new Promise((r) => setTimeout(r, 10))
      }
      assert.equal(dispPrompted, true, 'phase agent reached prompt before dispose')
      dispSvc.dispose()
      await new Promise((r) => setTimeout(r, 20))
      assert.ok(disposeCancelled.includes('ag-disp'), 'dispose() cancels active phase agent session')
      console.log('  ok  ai-phase-service sandbox, pendingInput, escape & dispose verified')
    } finally {
      await store.close().catch(() => {})
      await fsp.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {})
    }
  }

  // ---------------------------------------------------------------------------
  // 4. internal-workspaces path validation, junction protection & protected sessions
  // ---------------------------------------------------------------------------
  {
    const tmp = await makeTempDir('dsh-p0-iw-')
    try {
      const dataDir = path.join(tmp, 'data')
      const outsideDir = path.join(tmp, 'outside-victim')
      const victimFile = path.join(outsideDir, 'keep-me.txt')
      await fsp.mkdir(dataDir, { recursive: true })
      await fsp.mkdir(outsideDir, { recursive: true })
      await fsp.writeFile(victimFile, 'DO_NOT_DELETE', 'utf8')

      assert.equal(internalToasterRunDir(dataDir, '../escape'), '')
      assert.equal(internalTempRunDir(dataDir, 'a/b'), '')
      assert.equal(internalPrismRunDir(dataDir, '..'), '')
      assert.ok(internalToasterRunDir(dataDir, 'job-1').endsWith(path.join('runs', 'job-1')))

      const legitRunDir = internalTempRunDir(dataDir, 'legit-run')
      await fsp.mkdir(legitRunDir, { recursive: true })
      await fsp.writeFile(path.join(legitRunDir, 'tmp.txt'), 'ok', 'utf8')

      const runsBase = path.dirname(legitRunDir)
      const junctionRunDir = path.join(runsBase, 'evil-junction')
      await fsp.symlink(outsideDir, junctionRunDir, linkType)

      const deletedSessions = []
      const iw = createInternalWorkspaceManager({
        dataDir,
        isProtectedSession: (sid) => sid === 'protected-sidechat',
        sessionController: () => ({
          list: async () => [
            { sessionId: 'protected-sidechat', cwd: internalTempRunDir(dataDir, 'r1'), archived: true, updatedAt: 1 },
            { sessionId: 'old-temp-1', cwd: internalTempRunDir(dataDir, 'r2'), archived: true, updatedAt: 2 },
          ],
        }),
        sessionPersistence: () => ({
          delete: async (sid) => {
            deletedSessions.push(sid)
          },
        }),
      })

      await iw.disposeDisposableSession('disp-1', { runDirs: [legitRunDir, junctionRunDir, outsideDir] })
      assert.equal(fs.existsSync(legitRunDir), false, 'legit runDir inside runs/ is removed')
      assert.equal(fs.existsSync(victimFile), true, 'outside target and junction target are never deleted')

      await iw.archiveAndTrimSessions('temp', '', { keepArchived: 0 })
      assert.equal(deletedSessions.includes('protected-sidechat'), false, 'isProtectedSession skips protected sidechat')
      assert.ok(deletedSessions.includes('old-temp-1'), 'unprotected temp session is trimmed')
      console.log('  ok  internal-workspaces path, junction & protected session guards verified')
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {})
    }
  }

  // ---------------------------------------------------------------------------
  // 5. orphan-session-patrol server-side re-verification on trashSelected
  // ---------------------------------------------------------------------------
  {
    const tmp = await makeTempDir('dsh-p0-patrol-')
    try {
      const dataDir = path.join(tmp, 'data')
      const wsUser = path.join(tmp, 'user-ws')
      await fsp.mkdir(dataDir, { recursive: true })
      await fsp.mkdir(wsUser, { recursive: true })

      const trash = createSessionTrash({ dataDir })
      await trash.load()
      const legitRun = internalToasterRunDir(dataDir, 'toast-run-1')
      const spoofRun = internalTempRunDir(dataDir, 'spoof-run')
      await fsp.mkdir(legitRun, { recursive: true })
      await fsp.mkdir(spoofRun, { recursive: true })

      const patrol = createOrphanSessionPatrol({
        dataDir,
        sessionTrash: trash,
        sessionController: () => ({
          list: async () => [
            { sessionId: 'main-live', cwd: wsUser, origin: 'user', archived: false, updatedAt: 100 },
            {
              sessionId: 'stray-toast-1',
              cwd: legitRun,
              origin: 'user',
              archived: false,
              title: 'Real Stray',
              updatedAt: 90,
            },
          ],
        }),
        workspaceRegistry: () => ({ list: () => [{ id: 'ws-1', path: wsUser }] }),
      })

      // Spoof a living user session + spoof runDirs/childSessionIds/orphanKind on stray item
      const trashRes = await patrol.trashSelected([
        {
          sessionId: 'main-live',
          orphanKind: 'stray-toaster',
          runDirs: [spoofRun],
        },
        {
          sessionId: 'stray-toast-1',
          orphanKind: 'stray-prism',
          internalKind: 'temp',
          childSessionIds: ['main-live'],
          runDirs: [spoofRun],
        },
      ])
      assert.equal(trashRes.trashedCount, 1, 'forged main-live rejected; only scan-verified candidate trashed')
      const entry = trash.list().entries.find((e) => e.sessionId === 'stray-toast-1')
      assert.ok(entry, 'verified stray-toast-1 trashed')
      assert.equal(entry.orphanKind, 'stray-toaster', 'uses server scan orphanKind, ignores client spoof')
      assert.equal(entry.internalKind, 'toaster', 'uses server scan internalKind, ignores client spoof')
      assert.deepEqual(entry.childSessionIds, [], 'ignores client-spoofed childSessionIds')
      assert.deepEqual(entry.runDirs, [legitRun], 'ignores client-spoofed runDirs')
      assert.ok(
        trashRes.failed.some((f) => f.sessionId === 'main-live'),
        'main-live explicitly reported as rejected',
      )
      console.log('  ok  orphan-session-patrol server-side trashSelected verification passed')
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {})
    }
  }

  // ---------------------------------------------------------------------------
  // 6. supervisor-chat validatePlanOperation & executeFileOrganize symlink/junction guards
  // ---------------------------------------------------------------------------
  {
    const tmp = await makeTempDir('dsh-p0-sup-')
    try {
      const dataDir = path.join(tmp, 'data')
      const wsRoot = path.join(tmp, 'ws')
      const outside = path.join(tmp, 'outside')
      await fsp.mkdir(dataDir, { recursive: true })
      await fsp.mkdir(wsRoot, { recursive: true })
      await fsp.mkdir(outside, { recursive: true })
      await fsp.writeFile(path.join(wsRoot, 'note.md'), 'hello', 'utf8')
      await fsp.writeFile(path.join(outside, 'secret.txt'), 'secret', 'utf8')

      // Invalid segments rejected by validatePlanOperation
      assert.equal(validatePlanOperation({ kind: 'mkdir', path: path.join(wsRoot, 'CON') }, wsRoot).ok, false)
      assert.equal(validatePlanOperation({ kind: 'mkdir', path: path.join(wsRoot, 'bad. ') }, wsRoot).ok, false)
      assert.equal(
        validatePlanOperation({ kind: 'rename', from: path.join(wsRoot, 'note.md'), newName: 'NUL' }, wsRoot).ok,
        false,
      )

      // Junction pointing outside workspace
      const junctionDir = path.join(wsRoot, 'docs-link')
      await fsp.symlink(outside, junctionDir, linkType)

      const store = createSupervisorStore({ dataDir })
      const chatService = createSupervisorChatService({
        dataDir,
        store,
        listWorkspaces: () => [{ id: 'ws-1', path: wsRoot, title: 'WS' }],
      })

      await assert.rejects(
        () =>
          chatService.executeFileOrganize({
            workspaceId: 'ws-1',
            operations: [{ kind: 'move', from: path.join(wsRoot, 'note.md'), toDir: path.join(junctionDir, 'nested') }],
          }),
        /符号链接|目录联接|越界/,
        'executeFileOrganize rejects move into junction symlink pointing outside workspace',
      )
      await assert.rejects(
        () =>
          chatService.executeFileOrganize({
            workspaceId: 'ws-1',
            operations: [{ kind: 'mkdir', path: path.join(junctionDir, 'created-outside') }],
          }),
        /符号链接|目录联接|越界/,
        'executeFileOrganize rejects mkdir through junction symlink',
      )
      assert.equal(fs.existsSync(path.join(outside, 'nested')), false, 'outside target directory untouched')
      assert.equal(fs.existsSync(path.join(outside, 'created-outside')), false, 'outside mkdir never executed')
      assert.equal(
        fs.existsSync(path.join(wsRoot, 'note.md')),
        true,
        'workspace source file untouched on preflight reject',
      )
      console.log('  ok  supervisor-chat file-organize segment & symlink/junction guards verified')
    } finally {
      await fsp.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {})
    }
  }

  console.log('\nwm-ai-p0-host-fixes unit: all checks passed')
}

run().catch((err) => {
  console.error(err)
  process.exit(1)
})
