// Unit & integration tests for Notification Center v2 features:
// 1. Independent SQLite (`sql.js`) store (`notifications.db`) + corrupt rebuild + migration;
// 2. Structured 1-3 sentence AI reply summarizer (no thinking/reasoning, 60-char off fallback);
// 3. Unopened AI session reply notifier (click/× never archives, timeout archives, read auto-clears);
// 4. Notification Center settings UI & 3 per-source archiving toggles;
// 5. Balance alert/budget unified floating cards (persistent + timed + topUpUrl + in-place replace);
// 6. Bread-Toaster batch completion popup (file + hybrid click-to-locate) & start-work toaster names.
// Pure Node + fake React only; no browser, no network.
import { strict as assert } from 'node:assert'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createNotificationStore, DEFAULT_NOTIFICATION_SETTINGS } from '../lib/notification-store.js'
import { createReplySummaryService, parseStructuredReplySummary, truncatePlainReply } from '../lib/reply-summary.js'
import { createNotificationCenter, selectVisibleLiveItems } from '../src/ui/notification-center.js'
import { createStore } from '../src/ui/store.js'
import { createFileOpOverlay } from '../src/ui/file-op-toast.js'
import { collectViewedSessionIds, createAiReplyNotifier, isOrdinaryUserSession } from '../src/ai/reply-notifier.js'
import { AI_HISTORY_STORAGE_KEY, createAiInteractionHistory } from '../src/ai/interaction-history.js'
import { createBalanceWidget } from '../src/desktop/balance-widget.js'
import { createToasterClient } from '../src/toaster/client.js'
import { buildNotificationCenterGroups, createNotificationCenterUi } from '../src/desktop/notification-center-drawer.js'

let passed = 0
function ok(label, cond) {
  assert.ok(cond, label)
  passed += 1
}
function eq(label, actual, expected) {
  assert.deepEqual(actual, expected, label)
  passed += 1
}

function makeFakeReact(stateOverrides = {}) {
  const h = (type, props, ...children) => ({
    type,
    props: props || {},
    children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
  })
  const slots = []
  let idx = 0
  const React = {
    Fragment: 'Fragment',
    reset() {
      idx = 0
    },
    useState(init) {
      const i = idx
      idx += 1
      if (!(i in slots)) {
        slots[i] = i in stateOverrides ? stateOverrides[i] : typeof init === 'function' ? init() : init
      }
      return [
        slots[i],
        (val) => {
          slots[i] = typeof val === 'function' ? val(slots[i]) : val
        },
      ]
    },
    useRef: (init) => ({ current: init }),
    useEffect: () => {},
    useLayoutEffect: () => {},
    useMemo: (fn) => fn(),
    useCallback: (fn) => fn,
    useSyncExternalStore: (_sub, get) => get(),
  }
  return { h, React }
}

function findNodes(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) findNodes(item, pred, out)
    return out
  }
  if (typeof node.type === 'function') return findNodes(node.type(node.props || {}), pred, out)
  if (pred(node)) out.push(node)
  if (node.children) findNodes(node.children, pred, out)
  return out
}

function makeMemoryStorage(seed = {}) {
  const map = new Map(Object.entries(seed))
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  }
}

async function main() {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-notif-v2-'))
  try {
    // -------------------------------------------------------------------------
    // 1. Independent SQLite store (`notifications.db`) + persistence + corrupt rebuild
    // -------------------------------------------------------------------------
    {
      const store1 = createNotificationStore({ dataDir: tmpDir })
      const defCfg = await store1.getSettings()
      eq('default notification settings match schema', defCfg, DEFAULT_NOTIFICATION_SETTINGS)

      const updatedCfg = await store1.saveSettings({ replySummaryEnabled: false, storeToasterNotifications: false })
      eq('saveSettings persists partial update', updatedCfg.replySummaryEnabled, false)
      eq('saveSettings keeps untouched defaults true', updatedCfg.replyPopupEnabled, true)

      await store1.saveAiReply({
        id: 'air-1',
        sessionId: 'sess-1',
        workspaceId: 'ws-a',
        workspacePath: 'D:\\ProjA',
        workspaceTitle: 'ProjA',
        sessionTitle: '重构任务',
        headline: '已完成 SQLite 存储模块',
        details: ['新增两张数据表', '支持损坏自动重建'],
        status: 'done',
        mode: 'llm',
        createdAt: 1000,
      })
      // Second reply for same session replaces older unread entry for that session
      await store1.saveAiReply({
        id: 'air-2',
        sessionId: 'sess-1',
        workspaceId: 'ws-a',
        workspacePath: 'D:\\ProjA',
        workspaceTitle: 'ProjA',
        sessionTitle: '重构任务',
        headline: '已完成最新测试验证',
        details: ['全部用例通过'],
        status: 'done',
        mode: 'llm',
        createdAt: 2000,
      })
      await store1.saveAiInteractions([
        {
          id: 'aih-1',
          kind: 'approval',
          title: 'run_command',
          decision: 'allowed-once',
          decisionSummary: '已允许本次',
          sessionId: 'sess-1',
          workspaceTitle: 'ProjA',
          workspacePath: 'D:\\ProjA',
          createdAt: 1500,
          resolvedAt: 1500,
        },
      ])
      store1.dispose()

      // Reopen fresh instance against same DB file on disk
      const store2 = createNotificationStore({ dataDir: tmpDir })
      const snap = await store2.getSnapshot()
      eq('reopened DB preserves settings', snap.settings.replySummaryEnabled, false)
      eq('reopened DB dedups per sessionId', snap.aiReplies.length, 1)
      eq('reopened DB keeps newest reply headline', snap.aiReplies[0].headline, '已完成最新测试验证')
      eq('reopened DB restores structured details', snap.aiReplies[0].details, ['全部用例通过'])
      eq('reopened DB restores interaction history', snap.aiHistory.length, 1)

      await store2.dismissAiReplies({ sessionId: 'sess-1' })
      eq('dismissAiReplies by sessionId clears reply', (await store2.listAiReplies()).length, 0)
      await store2.deleteAiInteractions({ all: true })
      eq('deleteAiInteractions all clears history', (await store2.listAiInteractions()).length, 0)
      store2.dispose()

      // Corrupt file Fail-Closed rebuild
      await fs.writeFile(store2.dbPath, Buffer.from('not-a-valid-sqlite-database'))
      const store3 = createNotificationStore({ dataDir: tmpDir })
      const rebuilt = await store3.getSnapshot()
      eq('corrupt DB rebuilds cleanly with defaults', rebuilt.settings, DEFAULT_NOTIFICATION_SETTINGS)
      eq('rebuilt DB has empty replies', rebuilt.aiReplies, [])
      store3.dispose()
    }

    // -------------------------------------------------------------------------
    // 2. Structured reply summarizer: excludes thinking/reasoning, 60-char off mode, JSON parsing
    // -------------------------------------------------------------------------
    {
      const parsedOk = parseStructuredReplySummary(
        '```json\n{"headline":"已完成核心重构","details":["新增独立 SQLite 存储","支持通知设置开关","多余第四句应被裁掉"],"status":"done"}\n```',
        'fallback',
      )
      eq('structured parser strips code fence and keeps <=2 details (<=3 sentences total)', parsedOk, {
        ok: true,
        headline: '已完成核心重构',
        details: ['新增独立 SQLite 存储', '支持通知设置开关'],
        status: 'done',
      })

      const trunc = truncatePlainReply('**标题**\n' + '一'.repeat(80), 60)
      ok(
        'truncatePlainReply strips markdown and truncates to 60 chars + ellipsis',
        trunc.endsWith('…') && trunc.length === 61,
      )

      const storeDir = path.join(tmpDir, 'sum')
      const notifStore = createNotificationStore({ dataDir: storeDir })
      let llmCalls = 0
      let capturedUserPrompt = ''
      const svc = createReplySummaryService({
        notificationStore: notifStore,
        listModels: async () => ({
          groups: [{ id: 'deepseek', models: [{ id: 'deepseek-flash', reasoning: { efforts: ['none', 'low'] } }] }],
        }),
        sessionController: {
          events: async () => ({
            records: [
              {
                seq: 9,
                event: {
                  type: 'assistant/message',
                  seq: 9,
                  data: {
                    message: {
                      content: [
                        { type: 'thinking', thinking: 'SECRET_REASONING_MUST_NOT_LEAK' },
                        { type: 'tool_use', name: 'read_file', input: {} },
                        {
                          type: 'text',
                          text: '已经完成了通知中心与余额插件的整合，修改了核心状态管理、浮窗卡片渲染以及面包机完成定位逻辑，所有九十项单元测试均已全部通过并成功推广到生产构建产物。',
                        },
                      ],
                    },
                  },
                },
              },
            ],
          }),
        },
        llm: {
          stream: async (req) => {
            llmCalls += 1
            capturedUserPrompt = req.messages[1].content[0].text
            return (async function* () {
              yield {
                type: 'text-delta',
                delta:
                  '{"headline":"已完成通知中心与余额插件整合","details":["统一了浮窗渲染与面包机完成定位","全部 90 项单元测试通过"],"status":"done"}',
              }
            })()
          },
        },
      })

      const resLlm = await svc.summarizeSessionReply({
        sessionId: 's-long',
        workspaceId: 'ws1',
        workspacePath: 'D:\\Work',
        workspaceTitle: 'Work',
        sessionTitle: '整合任务',
      })
      eq('LLM structured summary succeeded', resLlm.ok && resLlm.record.mode, 'llm')
      eq('LLM summary headline parsed', resLlm.record.headline, '已完成通知中心与余额插件整合')
      eq('LLM summary details parsed (2 items -> 3 sentences total)', resLlm.record.details.length, 2)
      ok('thinking block NEVER sent to summarizer LLM', !capturedUserPrompt.includes('SECRET_REASONING_MUST_NOT_LEAK'))

      // Turning off replySummaryEnabled skips LLM and truncates to 60 chars
      await notifStore.saveSettings({ replySummaryEnabled: false })
      const callsBeforeOff = llmCalls
      const resOff = await svc.summarizeSessionReply({
        sessionId: 's-long',
        workspaceId: 'ws1',
        workspacePath: 'D:\\Work',
        workspaceTitle: 'Work',
        sessionTitle: '整合任务',
      })
      eq('summary disabled skips LLM call', llmCalls, callsBeforeOff)
      eq('summary disabled uses truncated mode', resOff.record.mode, 'truncated')
      ok(
        'summary disabled truncates cleanly to <=61 chars',
        resOff.record.headline.length <= 61 && resOff.record.headline.endsWith('…'),
      )

      // Short reply (<=60 chars) skips LLM even when enabled
      await notifStore.saveSettings({ replySummaryEnabled: true })
      const resShort = await svc.summarizeSessionReply({
        sessionId: 's-short',
        overrideReplyText: '好的，已经修改完成。',
      })
      eq('short reply skips LLM', llmCalls, callsBeforeOff)
      eq('short reply uses short mode', resShort.record.mode, 'short')
      eq('short reply keeps full original text', resShort.record.headline, '好的，已经修改完成。')

      svc.dispose()
      notifStore.dispose()
    }

    // -------------------------------------------------------------------------
    // 3. AI reply notifier lifecycle (click / × / timeout / auto-read clear) + SQLite history migration
    // -------------------------------------------------------------------------
    {
      ok('ordinary user session accepted', isOrdinaryUserSession({ sessionId: 's1', cwd: 'D:\\Proj', running: false }))
      ok('subagent excluded', !isOrdinaryUserSession({ sessionId: 's2', origin: 'subagent', cwd: 'D:\\Proj' }))
      ok(
        'internal toaster session excluded',
        !isOrdinaryUserSession({ sessionId: 's3', cwd: 'D:\\App\\.dsh-internal\\toasters' }),
      )

      const rpcCalls = []
      const openedSessions = []
      let viewedIds = new Set()
      let state = {
        fileOps: [],
        toasts: [],
        notifCenterOpen: false,
        aiReplyNotifications: [],
        aiInteractionHistory: [],
        notificationSettings: Object.assign({}, DEFAULT_NOTIFICATION_SETTINGS),
        workspaces: [{ id: 'ws1', path: 'D:\\Proj', title: 'Proj', sessionIds: ['s1', 's2'] }],
        windows: [],
        managerOpen: false,
      }
      const patch = (n) => {
        state = Object.assign({}, state, n)
      }
      let clock = 10000
      const nc = createNotificationCenter({ getState: () => state, patch, now: () => clock, tickMs: 10000 })
      const notifier = createAiReplyNotifier({
        getState: () => state,
        patch,
        notificationCenter: nc,
        getViewedSessionIds: () => viewedIds,
        onOpenSession: (ws, sid) => openedSessions.push({ ws, sid }),
        rpc: async (action, body) => {
          rpcCalls.push({ action, body })
          if (action === 'notifReplySummarize') {
            return {
              ok: true,
              record: {
                id: 'air-' + body.sessionId,
                sessionId: body.sessionId,
                workspaceId: body.workspaceId,
                workspacePath: body.workspacePath,
                workspaceTitle: body.workspaceTitle,
                workspaceKey: 'd:/proj',
                sessionTitle: body.sessionTitle,
                replyHash: 'h-' + body.sessionId + '-' + clock,
                mode: 'llm',
                headline: '新回复结论：' + body.sessionId,
                details: ['细节 1'],
                status: 'done',
                createdAt: clock,
              },
            }
          }
          return { ok: true }
        },
      })

      // Baseline seed does NOT pop
      notifier.observeSessions([
        { sessionId: 's1', cwd: 'D:\\Proj', title: '会话1', running: true, updatedAt: 100 },
        { sessionId: 's2', cwd: 'D:\\Proj', title: '会话2', running: true, updatedAt: 100 },
      ])
      eq('baseline observe does not pop', state.fileOps.length, 0)

      // 3a. s1 finishes -> click floating popup directly -> opens session, NEVER commits to Notification Center!
      clock += 1000
      notifier.observeSessions([
        { sessionId: 's1', cwd: 'D:\\Proj', title: '会话1', running: false, updatedAt: 200 },
        { sessionId: 's2', cwd: 'D:\\Proj', title: '会话2', running: true, updatedAt: 100 },
      ])
      await new Promise((r) => setTimeout(r, 10))
      const s1Card = state.fileOps.find((j) => j.kind === 'aiReply')
      ok('unopened session reply pops structured floating card', Boolean(s1Card && s1Card.structuredReply))
      nc.activate(s1Card.jobId)
      eq('clicking popup opens session', openedSessions.length, 1)
      eq('clicking popup NEVER archives to Notification Center', state.aiReplyNotifications.length, 0)
      ok('clicking popup NEVER calls notifReplyCommit', !rpcCalls.some((c) => c.action === 'notifReplyCommit'))

      // 3b. s2 finishes -> manual `×` dismiss -> ignored, NOT archived!
      clock += 1000
      notifier.observeSessions([
        { sessionId: 's1', cwd: 'D:\\Proj', title: '会话1', running: false, updatedAt: 200 },
        { sessionId: 's2', cwd: 'D:\\Proj', title: '会话2', running: false, updatedAt: 300 },
      ])
      await new Promise((r) => setTimeout(r, 10))
      const s2Card = state.fileOps.find((j) => j.kind === 'aiReply')
      ok('s2 floating reply card shown', Boolean(s2Card))
      nc.dismiss(s2Card.jobId, 'manual')
      eq('manual × does not archive to Notification Center', state.aiReplyNotifications.length, 0)

      // 3c. s1 finishes again -> times out (expire) -> commits to SQLite & Notification Center!
      clock += 1000
      notifier.observeSessions([
        { sessionId: 's1', cwd: 'D:\\Proj', title: '会话1', running: false, updatedAt: 400 },
        { sessionId: 's2', cwd: 'D:\\Proj', title: '会话2', running: false, updatedAt: 300 },
      ])
      await new Promise((r) => setTimeout(r, 10))
      ok(
        's1 second reply pops card',
        state.fileOps.some((j) => j.kind === 'aiReply'),
      )
      nc.tick(7000)
      eq('timed-out reply archives into Notification Center', state.aiReplyNotifications.length, 1)
      ok(
        'timed-out reply commits to SQLite via notifReplyCommit',
        rpcCalls.some((c) => c.action === 'notifReplyCommit'),
      )

      // 3d. Opening s1 in a window automatically clears it from Notification Center & SQLite!
      viewedIds = new Set(['s1'])
      notifier.syncViewedReadState()
      eq('viewing session auto-clears Notification Center reply', state.aiReplyNotifications.length, 0)
      ok(
        'viewing session sends notifReplyDismiss to SQLite',
        rpcCalls.some(
          (c) =>
            c.action === 'notifReplyDismiss' && Array.isArray(c.body.sessionIds) && c.body.sessionIds.includes('s1'),
        ),
      )

      // 3e. collectViewedSessionIds excludes desktop windows when full-screen manager is open
      const mgrViewed = collectViewedSessionIds({
        state: { managerOpen: true, windows: [{ id: 'w1', kind: 'folder' }] },
        panelRuntime: {
          stateWindow: () => ({ panels: { ai: { hidden: false } } }),
          activeSessionOf: () => 'desktop-s1',
        },
        previewSessionId: 'preview-s9',
      })
      eq('managerOpen counts only previewSessionId as viewed', Array.from(mgrViewed), ['preview-s9'])

      // 3f. AI Interaction History one-time legacy localStorage migration + storeAiInteractions toggle
      const legacyItem = {
        id: 'aih-legacy-1',
        kind: 'approval',
        title: 'old_tool',
        decision: 'allowed-once',
        decisionSummary: '已允许本次',
        sessionId: 's-old',
        workspaceTitle: 'Proj',
        workspacePath: 'D:\\Proj',
        createdAt: 500,
        resolvedAt: 500,
      }
      const memStorage = makeMemoryStorage({ [AI_HISTORY_STORAGE_KEY]: JSON.stringify([legacyItem]) })
      const histRpc = []
      const hist = createAiInteractionHistory({
        getState: () => state,
        patch,
        getStorage: () => memStorage,
        rpc: async (action, body) => {
          histRpc.push({ action, body })
          return { ok: true }
        },
      })
      await hist.hydrateFromSql([])
      eq('legacy localStorage migrated into state', state.aiInteractionHistory.length, 1)
      eq('legacy localStorage cleared after migration', memStorage.getItem(AI_HISTORY_STORAGE_KEY), null)
      ok(
        'migration sent notifInteractionSave with migrate:true',
        histRpc.some((c) => c.action === 'notifInteractionSave' && c.body.migrate === true),
      )

      // Turning off storeAiInteractions stops recording new entries while keeping existing ones!
      state.notificationSettings = Object.assign({}, state.notificationSettings, { storeAiInteractions: false })
      hist.recordDecision(
        { id: 'native:s1:k2', sessionId: 's1', key: 'k2', kind: 'approval' },
        { kind: 'result', value: 'rejected' },
      )
      eq(
        'storeAiInteractions=false stops recording new items while keeping existing',
        state.aiInteractionHistory.length,
        1,
      )

      notifier.dispose()
      nc.dispose()
    }

    // -------------------------------------------------------------------------
    // 4. Balance unified floating alerts: persistent + timed + in-place replace + topUpUrl button
    // -------------------------------------------------------------------------
    {
      const { h, React } = makeFakeReact()
      let clock = 20000
      const store = createStore({ React, managedToastTimers: true })
      const nc = createNotificationCenter({
        getState: store.getState,
        patch: store.patch,
        now: () => clock,
        tickMs: 10000,
      })
      const { BalanceWidget } = createBalanceWidget({
        h,
        React,
        rpc: async () => ({ ok: true }),
        onNotify: (opts) => nc.showNotice(opts),
      })
      ok('BalanceWidget factory accepts onNotify', typeof BalanceWidget === 'function')

      // Persistent alert (autoClose=false) + timed notice below it
      nc.showNotice({
        idPrefix: 'bal',
        kind: 'balanceAlert',
        replaceKey: 'balance:alert',
        label: '余额预警',
        detailText: '当前余额已低于 ¥5',
        status: 'error',
        autoDismissMs: 0,
        persistent: true,
        actionHref: 'https://platform.deepseek.com/top_up',
        actionLabel: '去充值 ↗',
      })
      // Re-trigger same kind replaces in-place without repeatCount=2
      nc.showNotice({
        idPrefix: 'bal',
        kind: 'balanceAlert',
        replaceKey: 'balance:alert',
        label: '余额预警',
        detailText: '当前余额已低于 ¥3',
        status: 'error',
        autoDismissMs: 0,
        persistent: true,
        actionHref: 'https://platform.deepseek.com/top_up',
        actionLabel: '去充值 ↗',
      })
      const timedId = nc.showNotice({ label: '已复制文件', detailText: '1 项', status: 'done', autoDismissMs: 2400 })
      eq(
        'replaceKey keeps single balance alert card',
        store.getState().fileOps.filter((j) => j.kind === 'balanceAlert').length,
        1,
      )
      eq(
        'replaceKey keeps repeatCount=1',
        store.getState().fileOps.find((j) => j.kind === 'balanceAlert').repeatCount,
        1,
      )

      // Persistent balance alert does NOT block timed card beneath from counting down!
      const view = selectVisibleLiveItems({ fileOps: store.getState().fileOps, toasts: [], notifCenterOpen: false })
      eq('persistent balance alert placed in persistentNotices', view.persistentNotices.length, 1)
      eq('topTimedId skips persistent card and picks timed notice', view.topTimedId, timedId)
      nc.tick(2400)
      ok(
        'timed card beneath persistent balance alert expired cleanly',
        !store.getState().fileOps.some((j) => j.jobId === timedId),
      )
      ok(
        'persistent balance alert remains visible until manual ×',
        store.getState().fileOps.some((j) => j.kind === 'balanceAlert'),
      )

      const { FileOpOverlay } = createFileOpOverlay({ h, React })
      const tree = FileOpOverlay({ jobs: store.getState().fileOps, toasts: [], notifCenterOpen: false })
      eq(
        'unified balance alert card renders 去充值 action link',
        findNodes(tree, (n) => n.props && n.props['data-fm-notice-action'] === '1').length,
        1,
      )
      nc.dispose()
      store.dispose()
    }

    // -------------------------------------------------------------------------
    // 5. Bread-Toaster start-work names + file-mode & hybrid completion click-to-locate
    // -------------------------------------------------------------------------
    {
      const { React } = makeFakeReact()
      let nc = null
      const store = createStore({
        React,
        managedToastTimers: true,
        onToastPushed: (entry) => {
          if (nc) nc.trackToast(entry)
        },
      })
      nc = createNotificationCenter({ getState: store.getState, patch: store.patch, tickMs: 10000 })
      store.patch({ info: { toaster: true } })
      const tips = []
      const located = []
      let stateCall = 0
      const toasterClient = createToasterClient({
        getState: store.getState,
        patch: store.patch,
        setTip: (m) => tips.push(m),
        pushToast: store.pushToast,
        notificationCenter: nc,
        onLocateOutputs: (dir, paths) => located.push({ dir, paths }),
        describeError: String,
        baseName: (p) =>
          String(p || '')
            .split('\\')
            .pop() || '',
        dirName: (p) => {
          const i = String(p || '').lastIndexOf('\\')
          return i > 0 ? String(p).slice(0, i) : ''
        },
        rpc: async (action) => {
          if (action === 'toasterState') {
            stateCall += 1
            if (stateCall === 1) {
              return {
                ok: true,
                revision: 1,
                completedSeq: 0,
                notificationSeq: 0,
                toasters: [{ id: 't1', name: '论文精读', icon: '📄', deliveryMode: 'file' }],
                notifications: [],
                batches: [],
              }
            }
            if (stateCall === 2) {
              return {
                ok: true,
                revision: 2,
                completedSeq: 1,
                notificationSeq: 0,
                toasters: [{ id: 't1', name: '论文精读', icon: '📄', deliveryMode: 'file' }],
                notifications: [],
                batches: [],
                lastCompletedBatch: {
                  seq: 1,
                  batchId: 'b-file-1',
                  toasterId: 't1',
                  toasterName: '论文精读',
                  toasterIcon: '📄',
                  deliveryMode: 'file',
                  toastEnabled: true,
                  muted: false,
                  outputDir: 'D:\\Out',
                  outputPaths: ['D:\\Out\\summary.md'],
                  outputNames: ['summary.md'],
                  totalOutputs: 1,
                },
              }
            }
            return {
              ok: true,
              revision: 3,
              completedSeq: 2,
              notificationSeq: 1,
              toasters: [{ id: 't2', name: '日报汇总', icon: '📰', deliveryMode: 'hybrid' }],
              notifications: [],
              batches: [],
              lastCompletedBatch: {
                seq: 2,
                batchId: 'b-hyb-1',
                toasterId: 't2',
                toasterName: '日报汇总',
                toasterIcon: '📰',
                deliveryMode: 'hybrid',
                toastEnabled: true,
                muted: false,
                outputDir: 'D:\\Reports',
                outputPaths: ['D:\\Reports\\daily.md'],
                outputNames: ['daily.md'],
                totalOutputs: 1,
              },
              lastLiveNotification: {
                id: 'n-hyb-1',
                toasterId: 't2',
                toasterName: '日报汇总',
                toasterIcon: '📰',
                title: '今日报告',
                body: '已生成今日报告',
                toastEnabled: true,
                outputs: [{ id: 'o1', name: 'daily.md', path: 'D:\\Reports\\daily.md' }],
              },
            }
          }
          if (action === 'toasterControl') return { ok: true }
          return { ok: true }
        },
      })

      await toasterClient.refresh()
      await toasterClient.control({ op: 'runEvent', toasterId: 't1' })
      ok(
        'runEvent start tip includes toaster icon and name',
        tips.some((m) => m.includes('📄 论文精读')),
      )

      // File-mode completion pops unified clickable card
      await toasterClient.refresh({ force: true })
      const doneCard = store.getState().fileOps.find((j) => j.kind === 'toasterDone')
      ok('file-mode batch completion pops toasterDone notice', Boolean(doneCard && doneCard.clickable))
      nc.activate(doneCard.jobId)
      eq('clicking file-mode completion locates output dir and files', located[0], {
        dir: 'D:\\Out',
        paths: ['D:\\Out\\summary.md'],
      })

      // Hybrid-mode completion attaches locate handler to single Markdown toast (NO duplicate toasterDone card!)
      await toasterClient.refresh({ force: true })
      eq(
        'hybrid mode does not spawn duplicate toasterDone card',
        store.getState().fileOps.filter((j) => j.kind === 'toasterDone').length,
        0,
      )
      const hybToast = store.getState().toasts.find((t) => t.markdown === true)
      ok('hybrid mode attaches clickable locate handler to Markdown toast', Boolean(hybToast && hybToast.clickable))
      nc.activate(hybToast.id)
      eq('clicking hybrid Markdown toast locates output dir and files', located[1], {
        dir: 'D:\\Reports',
        paths: ['D:\\Reports\\daily.md'],
      })

      toasterClient.dispose()
      nc.dispose()
      store.dispose()
    }

    // -------------------------------------------------------------------------
    // 6. Notification Center settings UI & separate ai-reply workspace stacks + unread badge
    // -------------------------------------------------------------------------
    {
      const { h, React } = makeFakeReact({ 2: true }) // slot 2 = settingsOpen: true
      const updates = []
      const snapshot = {
        notifCenterOpen: true,
        globalNativePending: [],
        workspaces: [],
        sessions: [],
        toaster: { toasters: [], notifications: [] },
        notificationSettings: Object.assign({}, DEFAULT_NOTIFICATION_SETTINGS),
        aiInteractionHistory: [
          {
            id: 'aih-1',
            workspaceKey: 'd:/proj',
            workspaceTitle: 'Proj',
            title: 'run_command',
            decisionSummary: '已允许本次',
            resolvedAt: 1000,
          },
        ],
        aiReplyNotifications: [
          {
            id: 'air-1',
            sessionId: 's1',
            workspaceKey: 'd:/proj',
            workspaceTitle: 'Proj',
            sessionTitle: '功能开发',
            headline: '已完成功能开发',
            details: ['通过全部测试'],
            status: 'done',
            createdAt: 2000,
          },
        ],
      }
      const groups = buildNotificationCenterGroups({
        toasterNotifications: [],
        toasters: [],
        aiHistory: snapshot.aiInteractionHistory,
        aiReplies: snapshot.aiReplyNotifications,
      })
      eq(
        'ai-reply and ai interaction history group separately even for same workspace',
        groups.map((g) => g.stream),
        ['ai-reply', 'ai'],
      )

      const ncUi = createNotificationCenterUi({
        h,
        React,
        getState: () => snapshot,
        onUpdateSettings: (p) => updates.push(p),
      })
      const btnTree = ncUi.NotificationCenterButton({
        open: false,
        pendingItems: [],
        toasterNotifications: [],
        aiReplyNotifications: snapshot.aiReplyNotifications,
      })
      const badge = findNodes(btnTree, (n) => n.props && n.props['data-fm-nc-badge'] === 'unread')[0]
      ok(
        'topbar frosted unread badge counts unread AI reply notifications',
        Boolean(badge) && badge.children[0] === '1',
      )

      const drawerTree = ncUi.NotificationCenterDrawer({ open: true, snapshot, pendingItems: [] })
      ok(
        'drawer renders gear settings button',
        findNodes(drawerTree, (n) => n.props && n.props['data-fm-nc-settings-btn'] === '1').length === 1,
      )
      ok(
        'drawer renders inline settings panel with all 5 switches',
        findNodes(drawerTree, (n) => n.props && n.props['data-fm-nc-toggle-key']).length === 5,
      )
      const sumToggle = findNodes(
        drawerTree,
        (n) => n.props && n.props['data-fm-nc-toggle-key'] === 'replySummaryEnabled',
      )[0]
      sumToggle.props.onClick({ stopPropagation: () => {} })
      eq('clicking AI summary toggle dispatches onUpdateSettings', updates[0], { replySummaryEnabled: false })
    }

    console.log(`[notification-v2.unit] PASS (${passed} assertions)`)
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
