/**
 * M9.5-S2 AI Supervisor Chat, Memory/Audit Ledger, Governance & Rollback suite (Node only).
 * Covers:
 *   1. Hidden `supervisor-router` path exclusion & `workspaceMetricsService.allOrdinarySessions`
 *   2. Host `createSupervisorStore` (immutable JSONL logs, Windows-safe workspace memory keys,
 *      layered memory caps, checkpoints & file backups)
 *   3. Host `createSupervisorChatService` (context digest, Task deferred guard, Chat prompt
 *      injection + checkpoint, logAssistantReply dedupe, resetChat preserving logs/memories,
 *      stale session scan + batch archive, safe file organization preview/execute + Undo push,
 *      withdrawTurn preview + atomic reverse rollback + sessionFork + refill)
 *   4. Client `workspace-supervisor-state.js` (`chatMode`) & `workspace-supervisor-model.js`
 *      (`parseDropSupervisorRefs`, `stripInjectedSupervisorContext`, `matchTurnForUserRow`)
 *   5. Client mounted `SupervisorPanel` / `SupervisorChatView` interactions & CSS rules
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createTrash } from '../lib/trash.js'
import { createWorkspaceMetricsService } from '../lib/workspace-metrics-service.js'
import {
  createSupervisorStore,
  isHiddenSupervisorPath,
  supervisorRouterDir,
  workspaceMemoryKey,
} from '../lib/supervisor-store.js'
import {
  SUPERVISOR_CTX_END,
  SUPERVISOR_CTX_START,
  buildFileOrganizePlan,
  buildSupervisorPrompt,
  createSupervisorChatService,
  extractSessionContextDigest,
  sanitizeSessionTitle,
  selectStaleSessions,
  validatePlanOperation,
} from '../lib/supervisor-chat.js'
import {
  DEFAULT_SUPERVISOR_UI,
  SUPERVISOR_CHAT_MODES,
  loadSupervisorUi,
  sanitizeSupervisorUi,
} from '../src/supervisor/workspace-supervisor-state.js'
import {
  SUPERVISOR_REF_MIME,
  combineSupervisorRefs,
  matchTurnForUserRow,
  mergeSupervisorRefs,
  parseDropSupervisorRefs,
  resolveAutoSelectionRefs,
  stripInjectedSupervisorContext,
} from '../src/supervisor/workspace-supervisor-model.js'
import { createSupervisorPanel } from '../src/supervisor/workspace-supervisor-panel.js'
import { DESKTOP_CSS } from '../src/ui/styles.js'

const tempRoot = path.join(os.tmpdir(), 'fm-supervisor-s2-' + process.pid + '-' + Date.now())
await fsp.rm(tempRoot, { recursive: true, force: true })
await fsp.mkdir(tempRoot, { recursive: true })

let passed = 0
function check(label, condition, detail) {
  if (!condition) {
    throw new Error('FAIL ' + label + (detail === undefined ? '' : ' — ' + JSON.stringify(detail)))
  }
  passed += 1
}

function makeMemoryStorage() {
  const map = new Map()
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, val) => {
      map.set(key, String(val))
    },
  }
}

const h = (type, props, ...children) => ({
  type,
  props: props || {},
  children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
})

function walk(node, out = []) {
  if (!node || typeof node !== 'object') return out
  out.push(node)
  for (const child of node.children || []) walk(child, out)
  return out
}

function textOf(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'object') return (node.children || []).map(textOf).join('')
  return ''
}

function depsEqual(prev, next) {
  if (prev === next) return true
  if (!Array.isArray(prev) || !Array.isArray(next) || prev.length !== next.length) return false
  for (let i = 0; i < prev.length; i += 1) {
    if (!Object.is(prev[i], next[i])) return false
  }
  return true
}

function createMountedRuntime(renderElement) {
  const states = new Map()
  const refs = new Map()
  const memos = new Map()
  const effects = new Map()
  const pendingEffects = []
  let instance = 'root'
  let cursor = 0
  let dirty = false
  let tree = null

  const api = {
    useState(initial) {
      const key = instance + '#' + cursor++
      if (!states.has(key)) states.set(key, typeof initial === 'function' ? initial() : initial)
      return [
        states.get(key),
        (next) => {
          const prev = states.get(key)
          const value = typeof next === 'function' ? next(prev) : next
          if (Object.is(prev, value)) return
          states.set(key, value)
          dirty = true
        },
      ]
    },
    useRef(initial) {
      const key = instance + '#' + cursor++
      if (!refs.has(key)) refs.set(key, { current: initial })
      return refs.get(key)
    },
    useMemo(factory, deps) {
      const key = instance + '#' + cursor++
      const prev = memos.get(key)
      if (prev && deps && depsEqual(prev.deps, deps)) return prev.value
      const value = factory()
      memos.set(key, { deps, value })
      return value
    },
    useCallback(fn, deps) {
      const key = instance + '#' + cursor++
      const prev = memos.get(key)
      if (prev && deps && depsEqual(prev.deps, deps)) return prev.value
      memos.set(key, { deps, value: fn })
      return fn
    },
    useEffect(effect, deps) {
      const key = instance + '#' + cursor++
      const prev = effects.get(key)
      if (!prev || !deps || !depsEqual(prev.deps, deps)) {
        pendingEffects.push({ key, effect, deps })
      }
    },
  }

  function instantiate(node, pathKey) {
    if (node === null || node === undefined || node === false) return null
    if (Array.isArray(node)) {
      return node.map((child, idx) => instantiate(child, pathKey + '.' + idx)).filter((c) => c !== null)
    }
    if (typeof node !== 'object') return node
    if (typeof node.type === 'function') {
      const compPath = pathKey + ':' + (node.props && node.props.key ? String(node.props.key) : 'c')
      instance = compPath
      cursor = 0
      const rendered = node.type(node.props)
      return instantiate(rendered, compPath)
    }
    return {
      type: node.type,
      props: node.props,
      children: (node.children || [])
        .map((child, idx) => instantiate(child, pathKey + '.' + idx))
        .filter((c) => c !== null),
    }
  }

  let currentElement = renderElement
  function renderOnce(nextElement = currentElement) {
    currentElement = nextElement
    dirty = false
    pendingEffects.length = 0
    tree = instantiate(currentElement, 'root')
    const queue = pendingEffects.splice(0)
    for (const item of queue) {
      const prev = effects.get(item.key)
      if (prev && typeof prev.cleanup === 'function') prev.cleanup()
      const cleanup = item.effect()
      effects.set(item.key, { deps: item.deps, cleanup: typeof cleanup === 'function' ? cleanup : null })
    }
    return tree
  }

  async function flush(nextElement = currentElement) {
    renderOnce(nextElement)
    for (let round = 0; round < 12; round += 1) {
      await Promise.resolve()
      await new Promise((resolve) => setTimeout(resolve, 0))
      if (!dirty) break
      renderOnce(currentElement)
    }
    return tree
  }

  function unmount() {
    for (const entry of effects.values()) {
      if (entry && typeof entry.cleanup === 'function') entry.cleanup()
    }
    effects.clear()
  }

  return {
    api,
    flush,
    unmount,
    get tree() {
      return tree
    },
  }
}

try {
  // 1. Hidden supervisor-router path boundary & metrics filtering
  {
    const dataDir = path.join(tempRoot, 'data-dir')
    const routerDir = supervisorRouterDir(dataDir)
    check('router-dir-resolved', routerDir === path.resolve(dataDir, 'supervisor-router'))
    check('hidden-path-exact', isHiddenSupervisorPath(routerDir, dataDir) === true)
    check('hidden-path-sub', isHiddenSupervisorPath(path.join(routerDir, 'nested', 'a.txt'), dataDir) === true)
    check('hidden-path-case-insensitive', isHiddenSupervisorPath(routerDir.toUpperCase(), dataDir) === true)
    check('hidden-path-sibling-not-matched', isHiddenSupervisorPath(routerDir + '-2', dataDir) === false)

    const wsDir = path.join(tempRoot, 'real-ws')
    await fsp.mkdir(wsDir, { recursive: true })
    const metricsService = createWorkspaceMetricsService({
      hiddenPaths: [routerDir],
      workspaceViews: () => [
        { id: 'ws-real', path: wsDir, title: 'RealWS', sessionIds: ['s-old', 's-run'] },
        { id: 'ws-router', path: routerDir, title: 'HiddenRouter', sessionIds: ['s-hidden'] },
      ],
      archivedSessionIds: () => ['s-arch'],
      pinnedSessionIds: () => ['s-pin'],
      sessionController: () => ({
        async list() {
          return {
            items: [
              {
                sessionId: 's-hidden',
                cwd: routerDir,
                updatedAt: 1000,
                projections: { values: { title: 'SecretRouter' } },
              },
              {
                sessionId: 's-old',
                cwd: wsDir,
                updatedAt: 1000,
                projections: { values: { title: 'OldDone', sessionListMetadata: { blank: false } } },
              },
              {
                sessionId: 's-run',
                cwd: wsDir,
                running: true,
                updatedAt: 9000,
                projections: { values: { title: 'Running' } },
              },
              { sessionId: 's-pin', cwd: wsDir, updatedAt: 1000, projections: { values: { title: 'Pinned' } } },
              { sessionId: 's-arch', cwd: wsDir, updatedAt: 1000, projections: { values: { title: 'Archived' } } },
              {
                sessionId: 's-sub',
                cwd: wsDir,
                parentSessionId: 's-old',
                origin: 'subagent',
                updatedAt: 1000,
                projections: { values: { title: 'Sub' } },
              },
            ],
          }
        },
        async state() {
          return { running: false, pendingInput: [], queue: [] }
        },
      }),
    })

    const sum = await metricsService.summary()
    check('metrics-summary-hides-router-ws', sum.workspaces.length === 1 && sum.workspaces[0].id === 'ws-real')
    const ord = await metricsService.allOrdinarySessions()
    check(
      'allOrdinarySessions-excludes-hidden-and-subagent',
      !ord.some((s) => s.sessionId === 's-hidden' || s.sessionId === 's-sub'),
    )
    check(
      'allOrdinarySessions-preserves-flags',
      ord.find((s) => s.sessionId === 's-pin')?.pinned === true &&
        ord.find((s) => s.sessionId === 's-arch')?.archived === true,
    )
    metricsService.dispose()
  }

  // 2. Host store: Windows-safe keys, immutable JSONL, layered memory cap, checkpoints & backups
  {
    const storeDir = path.join(tempRoot, 'store-test')
    let clock = 50000
    const store = createSupervisorStore({ dataDir: storeDir, now: () => ++clock })

    const safeKey = workspaceMemoryKey('D:\\Proj: Foo/Bar?*')
    check('memory-key-windows-safe', !/[<>:"/\\|?*]/.test(safeKey) && safeKey.length > 8, safeKey)

    await store.writeMemory({ scope: 'global', content: 'Prefer concise Chinese responses.' })
    await store.writeMemory({
      scope: 'workspace',
      workspaceId: 'D:\\Proj: Foo/Bar?*',
      workspaceTitle: 'ProjFoo',
      content: 'Use lib/core.js for FS mutations.',
    })
    const memRead = await store.readMemory({ workspaceId: 'D:\\Proj: Foo/Bar?*' })
    check(
      'store-reads-layered-memory',
      memRead.global.content.includes('concise Chinese') && memRead.workspace.content.includes('lib/core.js'),
    )
    check('store-memory-save-logged', (await store.readLogs({ kind: 'operations' })).total === 2)

    let overLimit = false
    try {
      await store.writeMemory({ scope: 'global', content: 'x'.repeat(70 * 1024) })
    } catch {
      overLimit = true
    }
    check('store-rejects-oversized-memory', overLimit)

    await store.createCheckpoint({
      turnId: 'turn-1',
      sessionId: 'sup-1',
      beforeSeq: 0,
      userText: 'first msg',
      refs: [],
    })
    const sampleFile = path.join(tempRoot, 'backup-src.txt')
    await fsp.writeFile(sampleFile, 'original-content', 'utf8')
    const backupOp = await store.backupFileForTurn('turn-1', sampleFile)
    check('store-backup-recorded', Boolean(backupOp && fs.existsSync(backupOp.backupPath)))

    await store.appendMessage({ kind: 'user', turnId: 'turn-1', text: 'hello ledger' })
    const msgs = await store.readLogs({ kind: 'messages' })
    check('store-messages-append-only', msgs.total === 1 && msgs.entries[0].text === 'hello ledger')
  }

  // 3. Host chat service: context digest, Task guard, Chat send, governance & atomic withdraw rollback
  {
    const chatDataDir = path.join(tempRoot, 'chat-service-data')
    const wsRoot = path.join(tempRoot, 'ws-organize-root')
    await fsp.mkdir(path.join(wsRoot, 'existing-dir'), { recursive: true })
    await fsp.writeFile(path.join(wsRoot, 'README.md'), '# Repo readme', 'utf8')
    await fsp.writeFile(path.join(wsRoot, 'package.json'), '{}', 'utf8')
    await fsp.writeFile(path.join(wsRoot, '.gitignore'), 'node_modules', 'utf8')
    await fsp.writeFile(path.join(wsRoot, 'notes.md'), 'loose doc', 'utf8')
    await fsp.writeFile(path.join(wsRoot, 'diagram.png'), 'pngbytes', 'utf8')
    await fsp.writeFile(path.join(wsRoot, 'bundle.zip'), 'zipbytes', 'utf8')
    await fsp.writeFile(path.join(wsRoot, 'metrics.csv'), 'a,b\n1,2', 'utf8')
    const refFile = path.join(wsRoot, 'existing-dir', 'context-sample.txt')
    await fsp.writeFile(refFile, 'Reference file details line 1', 'utf8')

    // Pure extractors & safety validators
    const digest = extractSessionContextDigest([
      {
        seq: 1,
        type: 'user/message',
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Inspect bug A' }] },
      },
      {
        seq: 2,
        type: 'assistant/message',
        data: {
          message: {
            role: 'assistant',
            content: [
              { type: 'tool-call', name: 'read_file', arguments: '{"path":"a.js"}' },
              { type: 'text', text: 'Fixed bug A cleanly.' },
            ],
          },
        },
      },
    ])
    check(
      'context-digest-includes-user-tool-conclusion',
      digest.includes('Inspect bug A') && digest.includes('read_file') && digest.includes('Fixed bug A cleanly.'),
    )

    check(
      'validate-op-rejects-parent-traversal',
      validatePlanOperation(
        { kind: 'move', from: path.join(wsRoot, '..', 'escape.txt'), toDir: path.join(wsRoot, 'docs') },
        wsRoot,
      ).ok === false,
    )
    check(
      'validate-op-rejects-dotgit',
      validatePlanOperation({ kind: 'mkdir', path: path.join(wsRoot, '.git', 'hooks') }, wsRoot).ok === false,
    )
    check(
      'validate-op-rejects-node-modules',
      validatePlanOperation(
        { kind: 'move', from: path.join(wsRoot, 'node_modules', 'x.js'), toDir: path.join(wsRoot, 'docs') },
        wsRoot,
      ).ok === false,
    )

    const previewListing = {
      entries: [
        { name: 'existing-dir', path: path.join(wsRoot, 'existing-dir'), dir: true },
        { name: 'README.md', path: path.join(wsRoot, 'README.md'), dir: false },
        { name: 'package.json', path: path.join(wsRoot, 'package.json'), dir: false },
        { name: '.gitignore', path: path.join(wsRoot, '.gitignore'), dir: false },
        { name: 'notes.md', path: path.join(wsRoot, 'notes.md'), dir: false },
        { name: 'diagram.png', path: path.join(wsRoot, 'diagram.png'), dir: false },
        { name: 'bundle.zip', path: path.join(wsRoot, 'bundle.zip'), dir: false },
        { name: 'metrics.csv', path: path.join(wsRoot, 'metrics.csv'), dir: false },
      ],
    }
    const purePlan = buildFileOrganizePlan(previewListing, wsRoot)
    check(
      'organize-plan-protects-repo-files-and-categorizes-loose',
      purePlan.moveCount === 4 &&
        !purePlan.operations.some(
          (op) => op.name === 'README.md' || op.name === 'package.json' || op.name === '.gitignore',
        ),
    )

    // Service wiring
    let nowClock = 10 * 86400000 + 50000
    const store = createSupervisorStore({ dataDir: chatDataDir, now: () => ++nowClock })
    const trash = createTrash(chatDataDir)
    const archivedSet = new Set(['already-archived'])
    const promptsReceived = []
    const forkedCalls = []
    const renamedCalls = []
    const titleLlmInputs = []
    const historyPushed = []
    let invalidatedCount = 0
    let sessionSeqCounter = 0

    const fakeMc = {
      async catalog() {
        return {
          default: { provider: 'deepseek', model: 'deepseek-flash' },
          providers: [{ id: 'deepseek', models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash' }] }],
        }
      },
    }
    const fakeSc = {
      async create({ cwd }) {
        return { sessionId: 'router-sess-1', cwd }
      },
      async rename({ sessionId, title }) {
        renamedCalls.push({ sessionId, title })
        return { ok: true }
      },
      async list(_req, signal) {
        signal.throwIfAborted()
        return {
          items: [
            {
              sessionId: 'router-sess-1',
              cwd: supervisorRouterDir(chatDataDir),
              updatedAt: nowClock,
              // Simulate a legacy polluted Host auto-title; listChatSessions must ignore it.
              projections: { values: { title: '<!--FM_SUPERVISOR_CTX_START--> 当前焦' } },
            },
            {
              sessionId: 'router-sess-2',
              cwd: supervisorRouterDir(chatDataDir),
              updatedAt: nowClock - 1000,
              projections: { values: { title: 'Router Chat 2' } },
            },
          ],
        }
      },
      async state({ sessionId }, signal) {
        signal.throwIfAborted()
        return { sessionId, throughSeq: sessionSeqCounter }
      },
      async prompt(payload, signal) {
        signal.throwIfAborted()
        promptsReceived.push(payload)
        sessionSeqCounter += 2
        return { ok: true }
      },
      async events({ address }, signal) {
        signal.throwIfAborted()
        if (address && address.sessionId === 'ctx-sess-9') {
          return {
            records: [
              {
                seq: 1,
                type: 'user/message',
                data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Summarize build failure' }] },
              },
              {
                seq: 2,
                type: 'assistant/message',
                data: {
                  message: {
                    role: 'assistant',
                    content: [{ type: 'text', text: 'Root cause was missing slot declaration.' }],
                  },
                },
              },
            ],
          }
        }
        return { records: [] }
      },
      async fork({ sessionId, atSeq }) {
        forkedCalls.push({ sessionId, atSeq })
        return { sessionId: `${sessionId}-fork-${atSeq}` }
      },
    }

    const fakeMetrics = {
      async briefingContext() {
        return { parentSessions: [{ sessionId: 'p1', title: 'Main work' }] }
      },
      async allOrdinarySessions() {
        return [
          {
            sessionId: 'stale-1',
            title: 'Old done task',
            workspaceId: 'ws-org',
            workspaceTitle: 'OrgWS',
            workspacePath: wsRoot,
            updatedAt: 1000,
            archived: false,
            pinned: false,
            running: false,
            blank: false,
            pending: false,
          },
          {
            sessionId: 'recent-1',
            title: 'Recent task',
            workspaceId: 'ws-org',
            workspaceTitle: 'OrgWS',
            workspacePath: wsRoot,
            updatedAt: nowClock - 60000,
            archived: false,
            pinned: false,
            running: false,
            blank: false,
            pending: false,
          },
          {
            sessionId: 'pinned-old',
            title: 'Pinned old',
            workspaceId: 'ws-org',
            workspaceTitle: 'OrgWS',
            workspacePath: wsRoot,
            updatedAt: 1000,
            archived: false,
            pinned: true,
            running: false,
            blank: false,
            pending: false,
          },
          {
            sessionId: 'running-old',
            title: 'Running old',
            workspaceId: 'ws-org',
            workspaceTitle: 'OrgWS',
            workspacePath: wsRoot,
            updatedAt: 1000,
            archived: false,
            pinned: false,
            running: true,
            blank: false,
            pending: false,
          },
          {
            sessionId: 'pending-old',
            title: 'Pending old',
            workspaceId: 'ws-org',
            workspaceTitle: 'OrgWS',
            workspacePath: wsRoot,
            updatedAt: 1000,
            archived: false,
            pinned: false,
            running: false,
            blank: false,
            pending: true,
            pendingInput: ['approval'],
          },
        ]
      },
    }

    const fakeLlm = {
      stream(req) {
        const userMsg = Array.isArray(req.messages) ? req.messages.find((m) => m.role === 'user') : null
        const text =
          userMsg && Array.isArray(userMsg.content)
            ? userMsg.content.map((b) => b.text || '').join('')
            : String((userMsg && userMsg.content) || '')
        titleLlmInputs.push(text)
        return (async function* () {
          yield { type: 'text-delta', delta: '整理工作区并总结构建' }
        })()
      },
    }

    const chatService = createSupervisorChatService({
      dataDir: chatDataDir,
      store,
      llm: () => fakeLlm,
      modelController: () => fakeMc,
      sessionController: () => fakeSc,
      archiveSession: async ({ sessionId }) => {
        archivedSet.add(sessionId)
        return { archivedSessionIds: Array.from(archivedSet) }
      },
      unarchiveSession: async ({ sessionId }) => {
        archivedSet.delete(sessionId)
        return { archivedSessionIds: Array.from(archivedSet) }
      },
      listWorkspaces: () => [{ id: 'ws-org', path: wsRoot, title: 'OrgWS' }],
      metricsService: () => fakeMetrics,
      trash,
      pushHistory: (entry) => historyPushed.push(entry),
      invalidateFiles: () => {
        invalidatedCount += 1
      },
      now: () => ++nowClock,
    })

    // Task mode is explicitly deferred (Stage 3 entry only)
    const taskRes = await chatService.sendMessage({ text: 'start workflow', mode: 'task' })
    check(
      'chat-service-task-mode-deferred',
      taskRes.ok === false && taskRes.deferred === true && promptsReceived.length === 0,
    )

    // Save layered memory before sending Chat prompt
    await chatService.saveMemory({ scope: 'global', content: 'Always backup before editing.' })
    await chatService.saveMemory({ scope: 'workspace', workspaceId: 'ws-org', content: 'Keep README in root.' })

    // Turn 1: send Chat message with session & file refs
    const send1 = await chatService.sendMessage({
      text: 'Summarize ctx-sess-9 and clean up workspace',
      workspaceId: 'ws-org',
      mode: 'chat',
      refs: [
        { kind: 'session', sessionId: 'ctx-sess-9', title: 'Build Fix Session' },
        { kind: 'file', path: refFile, title: 'context-sample.txt' },
      ],
    })
    check('chat-send1-ok', send1.ok === true && send1.sessionId === 'router-sess-1' && send1.beforeSeq === 0)
    // Wait a tick for async first-turn LLM title summarization to settle
    await new Promise((resolve) => setTimeout(resolve, 20))
    const sentText1 = promptsReceived[0].content[0].text
    check(
      'chat-send1-puts-user-text-first-and-injects-memory-and-refs-with-markers',
      sentText1.startsWith('Summarize ctx-sess-9 and clean up workspace') &&
        sentText1.includes(SUPERVISOR_CTX_START) &&
        sentText1.includes(SUPERVISOR_CTX_END) &&
        sentText1.includes('Always backup before editing.') &&
        sentText1.includes('Keep README in root.') &&
        sentText1.includes('Root cause was missing slot declaration.') &&
        sentText1.includes('Reference file details line 1'),
    )
    check(
      'sanitize-session-title-rejects-polluted-ctx-marker',
      sanitizeSessionTitle('<!--FM_SUPERVISOR_CTX_START--> 当前焦') === '' &&
        sanitizeSessionTitle('「整理工作区。」') === '整理工作区',
    )
    check(
      'first-turn-title-summarized-from-clean-input-and-renamed',
      titleLlmInputs.length === 1 &&
        titleLlmInputs[0] === 'Summarize ctx-sess-9 and clean up workspace' &&
        !titleLlmInputs[0].includes('FM_SUPERVISOR_CTX') &&
        renamedCalls.some((c) => c.sessionId === 'router-sess-1' && c.title === '整理工作区并总结构建'),
    )
    const listedTitled = await chatService.listChatSessions({ includeArchived: true })
    check(
      'list-sessions-uses-clean-summarized-title-not-polluted-host-title',
      listedTitled.sessions.find((s) => s.sessionId === 'router-sess-1')?.title === '整理工作区并总结构建',
    )
    check(
      'strip-injected-context-restores-clean-user-text',
      stripInjectedSupervisorContext(sentText1) === 'Summarize ctx-sess-9 and clean up workspace',
    )

    // Log assistant reply with deduplication
    const rep1 = await chatService.logAssistantReply({
      sessionId: 'router-sess-1',
      seq: 2,
      text: 'I will organize files.',
      turnId: send1.turnId,
    })
    const rep1Dup = await chatService.logAssistantReply({
      sessionId: 'router-sess-1',
      seq: 2,
      text: 'I will organize files.',
      turnId: send1.turnId,
    })
    check('log-reply-deduped', rep1.logged === true && rep1Dup.duplicate === true)

    // Turn 2: second prompt (so beforeSeq > 0 -> sessionFork test on withdraw!)
    const send2 = await chatService.sendMessage({
      text: 'Archive stale sessions & organize loose files',
      workspaceId: 'ws-org',
      mode: 'chat',
    })
    check('chat-send2-has-positive-beforeSeq', send2.beforeSeq === 2)

    // Stale scan & batch archive (attaches archive-session op onto Turn 2 checkpoint)
    const scanned = await chatService.scanStaleSessions({ workspaceId: 'ws-org', staleDays: 7 })
    check(
      'stale-scan-finds-only-stale-completed',
      scanned.candidates.length === 1 && scanned.candidates[0].sessionId === 'stale-1',
    )
    const archivedRes = await chatService.archiveStaleSessions({
      sessionIds: ['stale-1'],
      workspaceId: 'ws-org',
      turnId: send2.turnId,
    })
    check('stale-archive-succeeded', archivedRes.archived.includes('stale-1') && archivedSet.has('stale-1'))

    // File organize preview & execute via core.js
    const orgPlan = await chatService.previewFileOrganize({ workspaceId: 'ws-org' })
    check('organize-preview-has-ops', orgPlan.operations.some((op) => op.kind === 'mkdir') && orgPlan.moveCount === 4)
    const orgExec = await chatService.executeFileOrganize({
      workspaceId: 'ws-org',
      operations: orgPlan.operations,
      turnId: send2.turnId,
    })
    check(
      'organize-execute-moved-files-and-pushed-history',
      orgExec.ok === true &&
        fs.existsSync(path.join(wsRoot, 'docs', 'notes.md')) &&
        !fs.existsSync(path.join(wsRoot, 'notes.md')) &&
        fs.existsSync(path.join(wsRoot, 'README.md')) &&
        historyPushed.length === 1 &&
        invalidatedCount >= 1,
    )

    // Backup an edited file onto Turn 2 checkpoint too, then mutate the file to verify restore on withdraw
    await store.backupFileForTurn(send2.turnId, refFile)
    await fsp.writeFile(refFile, 'MODIFIED CONTENTS AFTER TURN 2', 'utf8')

    // Withdraw Turn 2: Preview first
    const wPreview = await chatService.withdrawTurn({ turnId: send2.turnId, preview: true })
    check(
      'withdraw-preview-lists-reversible-ops',
      wPreview.ok === true &&
        wPreview.preview === true &&
        wPreview.operations.some((op) => op.kind === 'archive-session') &&
        wPreview.operations.some((op) => op.kind === 'move') &&
        wPreview.operations.some((op) => op.kind === 'mkdir') &&
        wPreview.operations.some((op) => op.kind === 'file-backup'),
    )
    check(
      'withdraw-preview-does-not-mutate-state',
      fs.existsSync(path.join(wsRoot, 'docs', 'notes.md')) && archivedSet.has('stale-1'),
    )

    // Withdraw Turn 2: Confirm execution
    const wExec = await chatService.withdrawTurn({ turnId: send2.turnId, preview: false })
    check(
      'withdraw-exec-forks-session',
      wExec.ok === true &&
        forkedCalls.length === 1 &&
        forkedCalls[0].atSeq === 2 &&
        wExec.sessionId === 'router-sess-1-fork-2',
    )
    check(
      'withdraw-exec-restores-moved-files-and-removes-empty-dirs',
      fs.existsSync(path.join(wsRoot, 'notes.md')) && !fs.existsSync(path.join(wsRoot, 'docs')),
    )
    check(
      'withdraw-exec-restores-backed-up-file',
      (await fsp.readFile(refFile, 'utf8')) === 'Reference file details line 1',
    )
    check('withdraw-exec-unarchives-sessions', !archivedSet.has('stale-1'))
    check('withdraw-exec-returns-refill-text', wExec.refillText === 'Archive stale sessions & organize loose files')

    // Leading `/skill` stays at byte 0 so Host `dsh-tool-skill` resolves it, while strip restores clean user text
    const slashPrompt = buildSupervisorPrompt({
      userText: '/review check git diff',
      globalMemory: 'Be strict.',
    })
    check(
      'build-prompt-keeps-leading-slash-skill-first',
      slashPrompt.startsWith('/review check git diff') &&
        slashPrompt.includes(SUPERVISOR_CTX_START) &&
        stripInjectedSupervisorContext(slashPrompt) === '/review check git diff',
    )

    // Attachment-only message sends `{type:'file', receiptId}` parts with AbortSignal
    const sendAttach = await chatService.sendMessage({
      text: '',
      attachments: [{ type: 'file', receiptId: 'rcpt-42', name: 'spec.pdf' }],
      workspaceId: 'ws-org',
      mode: 'chat',
    })
    const attachPrompt = promptsReceived[promptsReceived.length - 1]
    check(
      'chat-send-supports-uploaded-file-attachments',
      sendAttach.ok === true &&
        Array.isArray(attachPrompt.content) &&
        attachPrompt.content.some((part) => part.type === 'file' && part.receiptId === 'rcpt-42'),
    )

    // Supervisor Chat session management: list, switch, archive & unarchive
    const listedBefore = await chatService.listChatSessions({ includeArchived: true })
    check(
      'chat-sessions-list-includes-router-session',
      listedBefore.sessionId === 'router-sess-1-fork-2' &&
        listedBefore.sessions.some((s) => s.sessionId === 'router-sess-1' && s.archived === false) &&
        listedBefore.sessions.some((s) => s.sessionId === 'router-sess-1-fork-2' && s.active === true),
    )
    const switched = await chatService.switchChatSession({ sessionId: 'router-sess-2' })
    check('chat-sessions-switch-updates-active', switched.sessionId === 'router-sess-2')
    const archivedChat = await chatService.archiveChatSession({ sessionId: 'router-sess-2' })
    check(
      'chat-sessions-archive-persists-and-falls-back-active',
      archivedChat.archivedSessionId === 'router-sess-2' &&
        archivedChat.sessions.find((s) => s.sessionId === 'router-sess-2')?.archived === true &&
        archivedChat.sessionId !== 'router-sess-2' &&
        Boolean(archivedChat.sessionId),
    )
    const unarchivedChat = await chatService.unarchiveChatSession({ sessionId: 'router-sess-2' })
    check(
      'chat-sessions-unarchive-clears-flag',
      unarchivedChat.sessions.find((s) => s.sessionId === 'router-sess-2')?.archived === false,
    )

    // Reset chat: clears sessionId, preserves immutable logs & memories
    const resetRes = await chatService.resetChat({ reason: 'clean-start' })
    check('reset-clears-session-id', resetRes.sessionId === null && (await store.readState()).chatSessionId === null)
    const auditAfterReset = await chatService.readMemoryAndLogs({ workspaceId: 'ws-org', limit: 100 })
    check(
      'immutable-logs-and-memories-survive-withdraw-and-reset',
      auditAfterReset.memory.global.content.includes('Always backup before editing.') &&
        auditAfterReset.logs.messages.entries.some((e) => e.kind === 'user') &&
        auditAfterReset.logs.messages.entries.some((e) => e.kind === 'withdraw') &&
        auditAfterReset.logs.messages.entries.some((e) => e.kind === 'reset') &&
        auditAfterReset.logs.operations.entries.some((e) => e.kind === 'batch-archive') &&
        auditAfterReset.logs.operations.entries.some((e) => e.kind === 'file-organize') &&
        auditAfterReset.logs.operations.entries.some((e) => e.kind === 'withdraw-rollback'),
    )
  }

  // 4. Client state & pure model (drag/drop parsers, context stripping, turn matching)
  {
    check('ui-default-chat-mode', DEFAULT_SUPERVISOR_UI.chatMode === 'chat' && SUPERVISOR_CHAT_MODES.includes('task'))
    const badUi = sanitizeSupervisorUi({ activeTab: 'chat', chatMode: 'bogus' })
    check('ui-sanitize-falls-back-chat-mode', badUi.activeTab === 'chat' && badUi.chatMode === 'chat')
    check('ui-accepts-task-mode', sanitizeSupervisorUi({ chatMode: 'task' }).chatMode === 'task')

    // Mixed WorkspaceManager drag payload parsing
    const dtMixed = {
      getData(mime) {
        if (mime === 'application/x-dsh-wm-selection') {
          return JSON.stringify({
            kind: 'mixed',
            workspaces: [{ id: 'w1', path: 'D:\\w1', title: 'Alpha' }],
            sessions: [{ sessionId: 's1', title: 'Parent S1', cwd: 'D:\\w1' }],
          })
        }
        return ''
      },
    }
    const parsedMixed = parseDropSupervisorRefs(dtMixed)
    check(
      'parse-drop-mixed-wm-selection',
      parsedMixed.length === 2 && parsedMixed[0].kind === 'workspace' && parsedMixed[1].kind === 'session',
    )

    // Subagent preview drag payload + dedupe
    const dtSub = {
      getData(mime) {
        if (mime === SUPERVISOR_REF_MIME) {
          return JSON.stringify({ kind: 'subagent', sessionId: 'sub-9', workspaceId: 'w1', subagentLabel: '前端校验' })
        }
        return ''
      },
    }
    const parsedSub = parseDropSupervisorRefs(dtSub)
    const merged = mergeSupervisorRefs(parsedMixed, parsedSub.concat(parsedMixed))
    check('merge-refs-dedupes', merged.length === 3 && merged[2].kind === 'subagent' && merged[2].title === '前端校验')

    const cleanBody = stripInjectedSupervisorContext(
      '<!--FM_SUPERVISOR_CTX_START-->\nsecret\n<!--FM_SUPERVISOR_CTX_END-->\n\nReal question',
    )
    check('strip-injected-context', cleanBody === 'Real question')

    const matchedTurn = matchTurnForUserRow(
      { kind: 'user', seq: 3, text: cleanBody },
      [
        { turnId: 't-1', beforeSeq: 0, userSeq: 1, userText: 'Other' },
        { turnId: 't-2', beforeSeq: 2, userSeq: 3, userText: 'Real question' },
      ],
      1,
    )
    check('match-turn-by-seq', matchedTurn && matchedTurn.turnId === 't-2')

    // Auto-selection refs from middle panel (workspace / session) & dismissal override
    const autoFromWs = resolveAutoSelectionRefs({
      workspace: { id: 'w1', path: 'D:\\w1', title: 'Alpha' },
    })
    check(
      'auto-refs-from-workspace',
      autoFromWs.length === 1 && autoFromWs[0].id === 'workspace:w1' && autoFromWs[0].auto === true,
    )
    const autoFromSess = resolveAutoSelectionRefs({
      workspace: { id: 'w1', path: 'D:\\w1', title: 'Alpha' },
      focusedSessionId: 's-99',
      sessions: [{ sessionId: 's-99', title: 'Focus Session', cwd: 'D:\\w1' }],
    })
    check(
      'auto-refs-from-focused-session',
      autoFromSess.length === 1 && autoFromSess[0].id === 'session:s-99' && autoFromSess[0].title === 'Focus Session',
    )
    const combinedRefs = combineSupervisorRefs(autoFromWs, [{ kind: 'file', path: 'D:\\w1\\a.md', title: 'a.md' }], [])
    const combinedDismissed = combineSupervisorRefs(
      autoFromWs,
      [{ kind: 'file', path: 'D:\\w1\\a.md', title: 'a.md' }],
      ['workspace:w1'],
    )
    check(
      'combine-refs-merges-and-respects-dismissal',
      combinedRefs.length === 2 && combinedDismissed.length === 1 && combinedDismissed[0].kind === 'file',
    )
  }

  // 5. Mounted UI smoke interactions on Chat tab (SVG-only buttons, hover mode float, auto-selected refs, slash palette, file upload, sessions manager, drawer, governance, withdraw refill)
  {
    const storage = makeMemoryStorage()
    storage.setItem(
      'fm.workspace-manager.supervisor-ui.v1',
      JSON.stringify({ activeTab: 'chat', chatMode: 'chat', subagentFilter: 'all' }),
    )
    const calls = []
    let mockSessionId = null
    let mockArchivedChatIds = new Set()
    let mockChatSessions = [
      { sessionId: 'sup-ui-sess', title: 'Inspect App', updatedAt: 499000, turnCount: 1, running: false },
      { sessionId: 'sup-ui-prev', title: 'Previous Chat', updatedAt: 490000, turnCount: 2, running: false },
    ]
    let mockMemoryGlobal = 'Initial global memory'
    let refreshedCount = 0
    const tips = []

    const buildMockSessionsList = () =>
      mockChatSessions.map((s) => ({
        ...s,
        active: s.sessionId === mockSessionId,
        archived: mockArchivedChatIds.has(s.sessionId),
      }))

    const runtime = createMountedRuntime(null)
    const panel = createSupervisorPanel({
      h,
      React: runtime.api,
      storage,
      setTip: (msg) => tips.push(msg),
      now: () => 500000,
      onRefreshWorkspaces: () => {
        refreshedCount += 1
      },
      rpc: async (action, payload) => {
        calls.push({ action, payload })
        if (action === 'pendingInbox') return { items: [] }
        if (action === 'supervisorChatState') {
          const list = buildMockSessionsList()
          return {
            available: true,
            sessionId: mockSessionId,
            sessions: list,
            activeSessionCount: list.filter((s) => !s.archived).length,
            archivedSessionCount: list.filter((s) => s.archived).length,
            turns: mockSessionId
              ? [
                  {
                    turnId: 't-ui-1',
                    sessionId: mockSessionId,
                    beforeSeq: 0,
                    userSeq: 1,
                    userText: 'Inspect App',
                    refs: [{ kind: 'workspace', workspaceId: 'w1', title: 'Alpha' }],
                    opsCount: 1,
                  },
                ]
              : [],
            logCounts: { messages: 2, operations: 1 },
          }
        }
        if (action === 'supervisorChatSessions') {
          if (payload.op === 'ensure') {
            if (!mockSessionId) mockSessionId = 'sup-ui-sess'
            return { ok: true, sessionId: mockSessionId }
          }
          if (payload.op === 'switch') {
            mockSessionId = payload.sessionId
          } else if (payload.op === 'archive') {
            mockArchivedChatIds.add(payload.sessionId)
            if (mockSessionId === payload.sessionId) mockSessionId = 'sup-ui-sess'
          } else if (payload.op === 'unarchive') {
            mockArchivedChatIds.delete(payload.sessionId)
          }
          const list = buildMockSessionsList()
          return {
            ok: true,
            sessionId: mockSessionId,
            sessions: list,
            activeCount: list.filter((s) => !s.archived).length,
            archivedCount: list.filter((s) => s.archived).length,
          }
        }
        if (action === 'aiSlashCatalog') {
          return {
            ok: true,
            sessionId: payload.sessionId,
            skills: [{ name: 'brainstorming', description: 'Design brainstorm skill' }],
            commands: [{ name: 'compact', description: 'Compact conversation context' }],
          }
        }
        if (action === 'aiSlashExecute') {
          return {
            ok: true,
            accepted: true,
            sessionId: payload.sessionId,
            name: 'compact',
            result: { kind: 'success', text: '已压缩上下文' },
          }
        }
        if (action === 'sessionUploadFile') {
          return { receiptId: 'rcpt-file-1' }
        }
        if (action === 'supervisorChatSend') {
          mockSessionId = payload.sessionId || 'sup-ui-sess'
          return { ok: true, sessionId: mockSessionId, turnId: 't-ui-1', beforeSeq: 0 }
        }
        if (action === 'sessionFollow') {
          return {
            frames: [
              {
                type: 'snapshot',
                cursor: 1,
                records: [
                  {
                    seq: 1,
                    type: 'user/message',
                    data: {
                      source: { kind: 'user' },
                      content: [
                        { type: 'text', text: `${SUPERVISOR_CTX_START}\nmem\n${SUPERVISOR_CTX_END}\n\nInspect App` },
                      ],
                    },
                  },
                  {
                    seq: 2,
                    type: 'assistant/message',
                    data: { message: { role: 'assistant', content: [{ type: 'text', text: 'App looks solid.' }] } },
                  },
                ],
              },
            ],
          }
        }
        if (action === 'supervisorMemory') {
          if (payload.op === 'save') {
            mockMemoryGlobal = payload.content
            return { ok: true }
          }
          return {
            memory: {
              global: { content: mockMemoryGlobal, bytes: mockMemoryGlobal.length },
              workspace: { content: '', bytes: 0 },
            },
            logs: {
              messages: { total: 1, entries: [{ id: 'm1', kind: 'user', t: 499000, text: 'Inspect App' }] },
              operations: { total: 1, entries: [{ id: 'o1', kind: 'batch-archive', t: 499500, archived: ['old-s1'] }] },
            },
          }
        }
        if (action === 'supervisorStaleSessions') {
          if (payload.op === 'scan') {
            return {
              staleDays: payload.staleDays || 7,
              candidates: [{ sessionId: 'old-s1', title: 'Old Thread', workspaceTitle: 'Alpha', inactiveDays: 12 }],
            }
          }
          return { ok: true, archived: payload.sessionIds || [] }
        }
        if (action === 'supervisorOrganizeFiles') {
          if (payload.op === 'preview') {
            return {
              ok: true,
              workspaceId: 'w1',
              workspaceTitle: 'Alpha',
              operations: [
                { id: 'mkdir:docs', kind: 'mkdir', folder: 'docs', relativePath: 'docs/' },
                {
                  id: 'move:a.md',
                  kind: 'move',
                  from: 'D:\\w1\\a.md',
                  toDir: 'D:\\w1\\docs',
                  relativeFrom: 'a.md',
                  relativeTo: 'docs/a.md',
                  categoryLabel: '文档',
                },
              ],
            }
          }
          return { ok: true, done: payload.operations || [], historyPushed: true }
        }
        if (action === 'supervisorChatWithdraw') {
          if (payload.preview) {
            return {
              ok: true,
              preview: true,
              turnId: payload.turnId,
              affectedTurnCount: 1,
              refillText: 'Inspect App',
              refillRefs: [{ kind: 'workspace', workspaceId: 'w1', title: 'Alpha' }],
              operations: [{ id: 'op1', kind: 'move', label: '移回文件 a.md' }],
            }
          }
          mockSessionId = null
          return {
            ok: true,
            preview: false,
            sessionId: null,
            refillText: 'Inspect App',
            refillRefs: [{ kind: 'workspace', workspaceId: 'w1', title: 'Alpha' }],
            rolledBackOps: [{ kind: 'move' }],
            failedOps: [],
          }
        }
        return { ok: true }
      },
    })

    const baseProps = {
      workspace: { id: 'w1', path: 'D:\\w1', title: 'Alpha' },
      snapshot: {
        workspaces: [{ id: 'w1', path: 'D:\\w1', title: 'Alpha' }],
        sessions: [],
        info: {
          attachments: { available: true, limits: {} },
          skillsCatalog: true,
          slashCommands: true,
        },
      },
      nativePendingList: [],
    }

    const t1 = await runtime.flush(h(panel.SupervisorPanel, baseProps))
    const chatBtn = walk(t1).find((n) => n.props['data-fm-wm-sup-mode-btn'] === 'chat')
    const taskBtn = walk(t1).find((n) => n.props['data-fm-wm-sup-mode-btn'] === 'task')
    const allUiText = textOf(t1)
    check(
      'ui-renders-chat-view-and-hover-mode-float-without-emojis',
      walk(t1).some(
        (n) =>
          n.props['data-fm-wm-sup-mode'] === 'chat' && String(n.props.className || '').includes('fm-wm-sup-mode-float'),
      ) &&
        textOf(chatBtn) === 'Chat' &&
        textOf(taskBtn) === 'Task' &&
        !/[💬🛠️🧹📂🧠📜]/.test(allUiText),
    )
    check(
      'ui-auto-refs-selected-workspace-without-manual-button-or-corner-badge',
      walk(t1).some((n) => n.props['data-fm-wm-sup-chip'] === 'workspace:w1' && n.props['data-auto'] === '1') &&
        !walk(t1).some((n) => n.props['data-fm-wm-sup-add-current-ws'] === '1') &&
        !walk(t1).some((n) => String(n.props.className || '').includes('fm-wm-sup-ws-pill-compact')),
    )
    check(
      'ui-reuses-ai-composer-attach-button',
      walk(t1).some((n) => n.props['data-fm-wm-sup-attach'] === '1' && n.props['data-fm-icon'] === 'attach'),
    )

    // Typing `/` lazily ensures router session and opens the reused AI slash palette
    const slashInput = walk(t1).find((n) => n.props['data-fm-wm-sup-input'] === '1')
    slashInput.props.onChange({ target: { value: '/', selectionStart: 1 } })
    const tSlash = await runtime.flush()
    check(
      'ui-slash-opens-reused-ai-palette',
      walk(tSlash).some((n) => n.props['data-fm-wm-sup-slash-menu'] === '1') &&
        textOf(tSlash).includes('/compact') &&
        textOf(tSlash).includes('/brainstorming'),
    )
    // Pick `/compact` -> executes Host slash command without sending a chat prompt
    const compactOption = walk(tSlash).find((n) => n.props.role === 'option' && textOf(n).includes('/compact'))
    compactOption.props.onClick({ stopPropagation: () => {} })
    await runtime.flush()
    check(
      'ui-slash-executes-host-command',
      calls.some((c) => c.action === 'aiSlashExecute' && c.payload.line === '/compact'),
    )

    // Chat session manager drawer: list, switch, archive & unarchive
    walk(runtime.tree)
      .find((n) => n.props['data-fm-wm-sup-action'] === 'sessions')
      .props.onClick()
    const tSessDrawer = await runtime.flush()
    check(
      'ui-sessions-drawer-lists-active-sessions',
      walk(tSessDrawer).some((n) => n.props['data-fm-wm-sup-drawer'] === 'sessions') &&
        walk(tSessDrawer).some((n) => n.props['data-fm-wm-sup-session-switch'] === 'sup-ui-prev'),
    )
    walk(tSessDrawer)
      .find((n) => n.props['data-fm-wm-sup-session-switch'] === 'sup-ui-prev')
      .props.onClick()
    await runtime.flush()
    check('ui-sessions-switch-calls-rpc', mockSessionId === 'sup-ui-prev')
    walk(runtime.tree)
      .find((n) => n.props['data-fm-wm-sup-session-archive'] === 'sup-ui-prev')
      .props.onClick({ stopPropagation: () => {} })
    await runtime.flush()
    check('ui-sessions-archive-calls-rpc', mockArchivedChatIds.has('sup-ui-prev') && mockSessionId === 'sup-ui-sess')
    walk(runtime.tree)
      .find((n) => n.props['data-fm-wm-sup-sessions-tab'] === 'archived')
      .props.onClick()
    await runtime.flush()
    walk(runtime.tree)
      .find((n) => n.props['data-fm-wm-sup-session-unarchive'] === 'sup-ui-prev')
      .props.onClick({ stopPropagation: () => {} })
    await runtime.flush()
    check('ui-sessions-unarchive-calls-rpc', !mockArchivedChatIds.has('sup-ui-prev'))
    walk(runtime.tree)
      .find((n) => n.props['data-fm-wm-sup-drawer-close'] === '1')
      .props.onClick()
    await runtime.flush()

    // Attachment picker uploads file on send and sends receiptId to supervisorChatSend
    const fileInput = walk(runtime.tree).find((n) => n.props['data-fm-wm-sup-file-input'] === '1')
    const sampleBytes = new TextEncoder().encode('hello attachment')
    await fileInput.props.onChange({
      currentTarget: {
        value: '',
        files: [
          {
            name: 'notes.txt',
            type: 'text/plain',
            size: sampleBytes.byteLength,
            lastModified: 1,
            arrayBuffer: async () => sampleBytes.buffer,
          },
        ],
      },
    })
    const tAttach = await runtime.flush()
    check(
      'ui-attachment-chip-rendered',
      walk(tAttach).some((n) => n.props['data-fm-wm-sup-attachments'] === '1') && textOf(tAttach).includes('notes.txt'),
    )

    // Drop a session reference onto composer dropzone
    const dropzone = walk(tAttach).find((n) => n.props['data-fm-wm-sup-dropzone'] === '1')
    dropzone.props.onDrop({
      preventDefault: () => {},
      stopPropagation: () => {},
      dataTransfer: {
        getData: (m) =>
          m === SUPERVISOR_REF_MIME ? JSON.stringify({ kind: 'session', sessionId: 's9', title: 'RefSess' }) : '',
      },
    })
    const tDrop = await runtime.flush()
    check(
      'ui-drop-adds-ref-chip',
      walk(tDrop).some((n) => n.props['data-fm-wm-sup-chip'] === 'session:s9'),
    )

    // Send Chat message -> uploads attachment, includes auto-selected workspace + dropped ref, strips markers & logs reply
    const inputNode = walk(tDrop).find((n) => n.props['data-fm-wm-sup-input'] === '1')
    inputNode.props.onChange({ target: { value: 'Inspect App', selectionStart: 11 } })
    await runtime.flush()
    const sendBtn = walk(runtime.tree).find((n) => n.props['data-fm-wm-sup-send'] === '1')
    sendBtn.props.onClick()
    const tSent = await runtime.flush()
    const sendCall = calls.find((c) => c.action === 'supervisorChatSend')
    check(
      'ui-chat-send-uploads-attachment-auto-refs-strips-markers-and-logs-reply',
      calls.some((c) => c.action === 'sessionUploadFile' && c.payload.name === 'notes.txt') &&
        sendCall &&
        sendCall.payload.attachments?.some((a) => a.receiptId === 'rcpt-file-1') &&
        sendCall.payload.refs.some((r) => r.id === 'workspace:w1') &&
        sendCall.payload.refs.some((r) => r.id === 'session:s9') &&
        textOf(tSent).includes('Inspect App') &&
        !textOf(tSent).includes('FM_SUPERVISOR_CTX_START') &&
        textOf(tSent).includes('App looks solid.') &&
        calls.some((c) => c.action === 'supervisorChatLogReply'),
    )

    // Open Memory & Logs drawer -> edit & save memory
    walk(runtime.tree)
      .find((n) => n.props['data-fm-wm-sup-action'] === 'memory-logs')
      .props.onClick()
    await runtime.flush()
    const memEditor = walk(runtime.tree).find((n) => n.props['data-fm-wm-sup-memory-editor'] === 'global')
    memEditor.props.onChange({ target: { value: 'Updated permanent memory' } })
    await runtime.flush()
    walk(runtime.tree)
      .find((n) => n.props['data-fm-wm-sup-memory-save'] === 'global')
      .props.onClick()
    await runtime.flush()
    check('ui-saves-global-memory', mockMemoryGlobal === 'Updated permanent memory')
    walk(runtime.tree)
      .find((n) => n.props['data-fm-wm-sup-drawer-close'] === '1')
      .props.onClick()
    await runtime.flush()

    // Stale sessions scan & confirm archive
    walk(runtime.tree)
      .find((n) => n.props['data-fm-wm-sup-action'] === 'stale-scan')
      .props.onClick()
    await runtime.flush()
    walk(runtime.tree)
      .find((n) => n.props['data-fm-wm-sup-stale-confirm'] === '1')
      .props.onClick()
    await runtime.flush()
    check(
      'ui-stale-archive-rpc-sent',
      calls.some(
        (c) =>
          c.action === 'supervisorStaleSessions' &&
          c.payload.op === 'archive' &&
          c.payload.sessionIds.includes('old-s1'),
      ),
    )

    // Organize files preview & confirm execute
    walk(runtime.tree)
      .find((n) => n.props['data-fm-wm-sup-action'] === 'organize-files')
      .props.onClick()
    await runtime.flush()
    walk(runtime.tree)
      .find((n) => n.props['data-fm-wm-sup-organize-confirm'] === '1')
      .props.onClick()
    await runtime.flush()
    check(
      'ui-organize-execute-rpc-sent',
      calls.some((c) => c.action === 'supervisorOrganizeFiles' && c.payload.op === 'execute') && refreshedCount >= 2,
    )

    // Withdraw turn preview & confirm -> refills composer input & refs
    walk(runtime.tree)
      .find((n) => n.props['data-fm-wm-sup-withdraw'] === 't-ui-1')
      .props.onClick()
    await runtime.flush()
    walk(runtime.tree)
      .find((n) => n.props['data-fm-wm-sup-withdraw-confirm'] === 't-ui-1')
      .props.onClick()
    const tWithdrawn = await runtime.flush()
    const refilledInput = walk(tWithdrawn).find((n) => n.props['data-fm-wm-sup-input'] === '1')
    check(
      'ui-withdraw-refills-text-and-refs',
      refilledInput &&
        refilledInput.props.value === 'Inspect App' &&
        walk(tWithdrawn).some((n) => n.props['data-fm-wm-sup-chip'] === 'workspace:w1'),
    )

    // Toggle to Task mode -> displays Stage-3 deferred card, never sends prompt
    walk(tWithdrawn)
      .find((n) => n.props['data-fm-wm-sup-mode-btn'] === 'task')
      .props.onClick()
    const tTask = await runtime.flush()
    check(
      'ui-task-mode-shows-deferred-entry',
      walk(tTask).some((n) => n.props['data-fm-wm-sup-task-deferred'] === '1') && textOf(tTask).includes('已搁置'),
    )
    walk(tTask)
      .find((n) => n.props['data-fm-wm-sup-back-to-chat'] === '1')
      .props.onClick()
    const tBack = await runtime.flush()
    check(
      'ui-back-to-chat-works',
      walk(tBack).some((n) => n.props['data-fm-wm-sup-dropzone'] === '1'),
    )

    // Without a selected workspace, stale-scan is disabled alongside organize-files and clears staleCard
    const noWsBtnBefore = walk(runtime.tree).find((n) => n.props['data-fm-wm-sup-action'] === 'stale-scan')
    noWsBtnBefore.props.onClick()
    const tStaleOpen = await runtime.flush()
    check(
      'ui-stale-card-opens-when-workspace-selected',
      walk(tStaleOpen).some((n) => n.props['data-fm-wm-sup-gov'] === 'stale'),
    )
    const tNoWs = await runtime.flush(h(panel.SupervisorPanel, Object.assign({}, baseProps, { workspace: null })))
    const noWsStaleBtn = walk(tNoWs).find((n) => n.props['data-fm-wm-sup-action'] === 'stale-scan')
    const noWsOrgBtn = walk(tNoWs).find((n) => n.props['data-fm-wm-sup-action'] === 'organize-files')
    check(
      'ui-stale-scan-disabled-without-workspace',
      Boolean(noWsStaleBtn) &&
        noWsStaleBtn.props.disabled === true &&
        Boolean(noWsOrgBtn) &&
        noWsOrgBtn.props.disabled === true &&
        noWsStaleBtn.props.title === '先在中栏选中一个工作区' &&
        !walk(tNoWs).some((n) => n.props['data-fm-wm-sup-gov'] === 'stale'),
    )

    // CSS rules check (centered empty states, hover mode float, composer & drawer classes)
    check(
      'css-contains-stage2-classes',
      DESKTOP_CSS.includes('.fm-wm-sup-composer') &&
        DESKTOP_CSS.includes('.fm-wm-sup-drawer') &&
        DESKTOP_CSS.includes('.fm-wm-sup-empty{display:flex;flex-direction:column;') &&
        DESKTOP_CSS.includes('.fm-wm-sup-composer-wrap:hover .fm-wm-sup-mode-float'),
    )
    runtime.unmount()
  }

  console.log('supervisor stage 2 unit: ' + passed + ' checks passed')
} finally {
  await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {})
}
