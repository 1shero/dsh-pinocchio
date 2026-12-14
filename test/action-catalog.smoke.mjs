// Module test for lib/action-catalog.js: the Host action vocabulary, the
// op-log summary redaction rules and the workspace-cache invalidation scope.
// Pure Node + local files only; no DSH runtime, no browser, no Host services.
import { spawnSync } from 'node:child_process'
import { strict as assert } from 'node:assert'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ACTION_NAMES,
  FILE_MUTATION_SCOPE,
  hasAction,
  isFileMutationAction,
  mutationScope,
  summarizeAction,
} from '../lib/action-catalog.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const packageRoot = path.join(here, '..')

let checks = 0
function ok(label, value) {
  checks += 1
  assert.ok(value, label)
}
function eq(actual, expected, label) {
  checks += 1
  try {
    assert.deepEqual(actual, expected)
  } catch (error) {
    console.error('  actual:  ', actual)
    console.error('  expected:', expected)
    throw new Error('FAILED: ' + label)
  }
}

// 1. The vocabulary itself: a frozen non-empty list with unique, usable names.
ok('ACTION_NAMES is non-empty', ACTION_NAMES.length > 0)
ok('ACTION_NAMES is frozen', Object.isFrozen(ACTION_NAMES))
for (const name of ACTION_NAMES) {
  ok(
    'name is a non-empty trimmed string: ' + JSON.stringify(name),
    typeof name === 'string' && name !== '' && name.trim() === name,
  )
}
ok('ACTION_NAMES has no duplicate entry', new Set(ACTION_NAMES).size === ACTION_NAMES.length)
// The four names that used to be duplicated across index.js constant sets, plus
// the summaries that carry the sensitive-data rules.
for (const name of [
  'opLog',
  'clientEvents',
  'undo',
  'redo',
  'sessionUploadImage',
  'aiSlashExecute',
  'workspaceBriefingState',
  'workspaceBriefingRequest',
  'pendingInbox',
]) {
  ok('ACTION_NAMES includes ' + name, ACTION_NAMES.includes(name))
}

// 2. hasAction: the only accepted input is a known string action.
for (const name of ACTION_NAMES) ok('hasAction accepts ' + name, hasAction(name))
ok('hasAction rejects an unknown name', hasAction('noSuchAction') === false)
ok('hasAction rejects the empty string', hasAction('') === false)
ok('hasAction rejects null', hasAction(null) === false)
ok('hasAction rejects undefined', hasAction(undefined) === false)
ok('hasAction rejects a number', hasAction(42) === false)
ok('hasAction rejects an object', hasAction({ action: 'list' }) === false)
ok('hasAction ignores Object.prototype keys', hasAction('__proto__') === false && hasAction('constructor') === false)

// 3. summarizeAction: paths are truncated, not echoed in full.
const longPath = 'C:\\' + 'x'.repeat(300)
eq(summarizeAction('list', { path: longPath }), { path: longPath.slice(0, 240) }, 'list path is truncated to 240 chars')
eq(
  summarizeAction('rename', { path: 'C:\\a.txt', name: 'b.txt' }),
  { path: 'C:\\a.txt', name: 'b.txt' },
  'rename summary',
)
eq(summarizeAction('iconBatch', { paths: ['a', 'b'] }), { count: 2 }, 'iconBatch summary counts paths')
eq(
  summarizeAction('paste', { target: 'C:\\dst', paths: ['a', 'b', 'c'] }),
  { target: 'C:\\dst', count: 3 },
  'paste summary',
)
eq(summarizeAction('newFile', { dir: 'C:\\dst', name: 'n.txt' }), { dir: 'C:\\dst', name: 'n.txt' }, 'newFile summary')
eq(
  summarizeAction('saveSettings', { settings: { a: 1, b: 1, c: 1, d: 1, e: 1, f: 1, g: 1 } }).keys.length,
  6,
  'saveSettings summary caps keys at 6',
)
eq(
  summarizeAction('sessionSend', { sessionId: 's-1', text: 'hello' }),
  { sessionId: 's-1', chars: 5 },
  'sessionSend summary records a length, not the text',
)
eq(summarizeAction('rename', null), { path: '', name: '' }, 'null body is treated as an empty one')

// Uploads: size and declared type are logged, base64 bytes never are.
const imageBytes = 'QUJD'.repeat(2048)
const imageSummary = summarizeAction('sessionUploadImage', {
  sessionId: 's-1',
  name: 'shot.png',
  mediaType: 'image/png',
  data: imageBytes,
})
eq(
  imageSummary,
  { sessionId: 's-1', name: 'shot.png', mediaType: 'image/png', bytes: imageBytes.length },
  'image upload summary is redacted',
)
ok('image upload summary has no data field', !('data' in imageSummary))
ok('image upload summary does not contain the payload', !JSON.stringify(imageSummary).includes(imageBytes.slice(0, 32)))

const fileSummary = summarizeAction('sessionUploadFile', { sessionId: 's-2', name: 'notes.txt', data: imageBytes })
eq(fileSummary, { sessionId: 's-2', name: 'notes.txt', bytes: imageBytes.length }, 'file upload summary is redacted')
ok('file upload summary does not contain the payload', !JSON.stringify(fileSummary).includes(imageBytes.slice(0, 32)))

const usageLedgerSummary = summarizeAction('aiUsageLogs', {
  op: 'list',
  kind: 'turn-summary',
  status: 'error',
  query: 'SECRET_FILTER_TERM',
  sessionId: 'sess-private-1',
})
eq(
  usageLedgerSummary,
  { op: 'list', kind: 'turn-summary', status: 'error' },
  'aiUsageLogs summary redacts query and sessionId',
)
ok('aiUsageLogs summary has no query field', !('query' in usageLedgerSummary))
ok('aiUsageLogs summary has no sessionId field', !('sessionId' in usageLedgerSummary))

// Supervisor briefing & pending inbox summaries never log message or briefing text.
eq(
  summarizeAction('workspaceBriefingState', { workspaceId: 'w-1', sessionId: 's-1', secretText: 'hidden' }),
  { workspaceId: 'w-1', sessionId: 's-1' },
  'workspaceBriefingState summary logs only ids',
)
const briefingReqSummary = summarizeAction('workspaceBriefingRequest', {
  workspaceId: 'w-1',
  kind: 'subagent',
  sessionId: 's-1',
  subagentId: 'sub-1',
  mode: 'manual',
  prompt: 'secret prompt text',
})
eq(
  briefingReqSummary,
  { workspaceId: 'w-1', kind: 'subagent', sessionId: 's-1', subagentId: 'sub-1', mode: 'manual' },
  'workspaceBriefingRequest summary is redacted',
)
ok('workspaceBriefingRequest summary drops prompt text', !JSON.stringify(briefingReqSummary).includes('secret'))
eq(summarizeAction('pendingInbox', { arbitrary: 'x' }), {}, 'pendingInbox summary is empty object')

// M9.5-S2 supervisor actions: privacy redaction and bounded fields.
for (const action of [
  'supervisorChatState',
  'supervisorChatSend',
  'supervisorChatReset',
  'supervisorChatWithdraw',
  'supervisorChatLogReply',
  'supervisorChatSessions',
  'supervisorMemory',
  'supervisorStaleSessions',
  'supervisorOrganizeFiles',
]) {
  ok('action ' + action + ' is in ACTION_NAMES', hasAction(action))
}
const supSendSummary = summarizeAction('supervisorChatSend', {
  workspaceId: 'w-1',
  mode: 'chat',
  refs: [
    { kind: 'workspace', id: 'w-1' },
    { kind: 'session', id: 's-1' },
  ],
  text: 'secret prompt content that must never leak',
})
eq(
  supSendSummary,
  { workspaceId: 'w-1', mode: 'chat', refs: 2, chars: 42 },
  'supervisorChatSend summary records counts only',
)
ok('supervisorChatSend summary redacts user text', !JSON.stringify(supSendSummary).includes('secret'))
eq(
  summarizeAction('supervisorChatSend', {
    workspaceId: 'w-1',
    mode: 'chat',
    refs: [],
    attachments: [{ type: 'file', receiptId: 'r-1' }],
    text: '',
  }),
  { workspaceId: 'w-1', mode: 'chat', refs: 0, chars: 0, attachments: 1 },
  'supervisorChatSend summary counts attachments without leaking receipts',
)
eq(
  summarizeAction('supervisorChatSessions', { op: 'archive', sessionId: 'sup-1', includeArchived: true }),
  { op: 'archive', sessionId: 'sup-1', includeArchived: true },
  'supervisorChatSessions summary records op and sessionId',
)
const supMemorySummary = summarizeAction('supervisorMemory', {
  op: 'save',
  scope: 'workspace',
  workspaceId: 'w-1',
  content: 'secret memory notes',
})
eq(
  supMemorySummary,
  { op: 'save', scope: 'workspace', workspaceId: 'w-1' },
  'supervisorMemory summary records scope/op only',
)
ok('supervisorMemory summary redacts memory content', !JSON.stringify(supMemorySummary).includes('secret'))

// Slash lines: only the command name, never the user text after it.
const slashSummary = summarizeAction('aiSlashExecute', { sessionId: 's-1', line: '/feedback the secret text' })
eq(slashSummary, { sessionId: 's-1', command: 'feedback' }, 'slash summary records the command name only')
ok('slash summary has no line field', !('line' in slashSummary))
ok('slash summary does not contain the user text', !JSON.stringify(slashSummary).includes('secret'))
eq(
  summarizeAction('aiSlashExecute', { sessionId: 's-1', line: '/model\tfast' }),
  { sessionId: 's-1', command: 'model' },
  'slash summary accepts a tab after the name',
)
eq(
  summarizeAction('aiSlashExecute', { sessionId: 's-1', line: '/feedback' }),
  { sessionId: 's-1', command: 'feedback' },
  'slash summary accepts a line end after the name',
)
eq(
  summarizeAction('aiSlashExecute', { sessionId: 's-1', line: 'not a command' }),
  { sessionId: 's-1', command: '' },
  'invalid slash line yields an empty command',
)
eq(
  summarizeAction('aiSlashExecute', { sessionId: 's-1' }),
  { sessionId: 's-1', command: '' },
  'missing slash line yields an empty command',
)

// 4. Unknown / unsummarized actions return null (recordOp then adds no fields).
eq(summarizeAction('noSuchAction', { path: 'C:\\a' }), null, 'unknown action has no summary')
eq(summarizeAction('opLog', { since: 1 }), null, 'known action without a summary rule returns null')
eq(summarizeAction(undefined, {}), null, 'undefined action has no summary')

// Balance actions: catalog membership and API key redaction.
for (const action of [
  'balanceGet',
  'balanceRecords',
  'balanceSettingsGet',
  'balanceSettingsSave',
  'balanceAdjustmentsGet',
  'balanceAdjustmentsSave',
  'balanceKeySave',
]) {
  ok('action ' + action + ' is in ACTION_NAMES', hasAction(action))
}
const keySaveSummary = summarizeAction('balanceKeySave', { keyValue: 'sk-secret-value', remove: false })
eq(keySaveSummary, { remove: false, hasValue: true }, 'balanceKeySave summary omits raw key')
ok('balanceKeySave summary never includes raw keyValue', !JSON.stringify(keySaveSummary).includes('sk-secret'))

// Wallpaper actions: catalog membership and base64 payload redaction.
for (const action of ['wallpaperList', 'wallpaperImport', 'wallpaperDelete']) {
  ok('action ' + action + ' is in ACTION_NAMES', hasAction(action))
}
const wallImportSummary = summarizeAction('wallpaperImport', {
  name: 'sunset.png',
  mediaType: 'image/png',
  data: imageBytes,
})
eq(
  wallImportSummary,
  { name: 'sunset.png', mediaType: 'image/png', bytes: imageBytes.length },
  'wallpaperImport summary omits raw base64 data',
)
ok(
  'wallpaperImport summary never leaks base64 data',
  !JSON.stringify(wallImportSummary).includes(imageBytes.slice(0, 32)),
)
eq(summarizeAction('wallpaperDelete', { id: 'wp-1' }), { id: 'wp-1' }, 'wallpaperDelete summary records id')
eq(summarizeAction('wallpaperList', {}), {}, 'wallpaperList summary is empty object')

// 5. Mutation scope: one mapping replaces the old two sets.
const PATH_ACTIONS = ['newFolder', 'newFile', 'rename', 'paste', 'trash', 'copy', 'archive']
const ALL_ACTIONS = [
  'trashRestore',
  'trashDelete',
  'trashEmpty',
  'undo',
  'redo',
  'supervisorOrganizeFiles',
  'supervisorChatWithdraw',
]
eq(summarizeAction('trashDelete', { ids: ['a', 'b'] }), { count: 2 }, 'trashDelete summary counts ids')
ok('FILE_MUTATION_SCOPE is frozen', Object.isFrozen(FILE_MUTATION_SCOPE))
for (const action of PATH_ACTIONS) {
  eq(mutationScope(action), 'paths', action + ' invalidates paths only')
  ok(action + ' is a file mutation', isFileMutationAction(action))
}
for (const action of ALL_ACTIONS) {
  eq(mutationScope(action), 'all', action + ' invalidates every workspace')
  ok(action + ' is a file mutation', isFileMutationAction(action))
}
for (const action of ['list', 'opLog', 'sessionSend', 'aiSlashExecute', '']) {
  eq(mutationScope(action), null, JSON.stringify(action) + ' is not a file mutation')
  ok(JSON.stringify(action) + ' is not a file mutation', isFileMutationAction(action) === false)
}
ok(
  'mutationScope ignores Object.prototype keys',
  mutationScope('__proto__') === null && mutationScope('constructor') === null,
)
for (const action of Object.keys(FILE_MUTATION_SCOPE)) {
  ok('mutation action ' + action + ' is dispatchable', hasAction(action))
  ok('mutation scope for ' + action + ' is valid', ['paths', 'all'].includes(FILE_MUTATION_SCOPE[action]))
}

// Prism multi-lens redaction: logs lensId & mode while never leaking editorial topics/wishlist/blocklist.
const prismGenGazetteSummary = summarizeAction('prismGenerate', {
  path: 'D:\\Repo',
  lensId: 'gazette',
  mode: 'pitch',
  approvedTopics: [{ title: 'secret topic title' }],
  wishlist: [{ topic: 'secret wish' }],
})
eq(prismGenGazetteSummary.lensId, 'gazette', 'prismGenerate summary includes lensId')
eq(prismGenGazetteSummary.mode, 'pitch', 'prismGenerate summary includes mode')
ok(
  'prismGenerate summary redacts approvedTopics and wishlist text',
  !JSON.stringify(prismGenGazetteSummary).includes('secret'),
)
const prismCfgGazetteSummary = summarizeAction('prismConfig', {
  op: 'saveGazetteEditorial',
  path: 'D:\\Repo',
  lensId: 'gazette',
  editorial: { wishlist: [{ topic: 'private wish' }], blocklist: ['private block'] },
})
eq(prismCfgGazetteSummary.lensId, 'gazette', 'prismConfig summary includes lensId')
ok('prismConfig summary redacts editorial text', !JSON.stringify(prismCfgGazetteSummary).includes('private'))

// Wave 1 AI panel downlink RPCs: 1:1 registration & strict privacy redaction.
for (const action of [
  'aiTurnSummaryGet',
  'aiTurnSummaryRequest',
  'aiTurnSummaryBatch',
  'aiTurnSummaryCancel',
  'aiTurnDiff',
  'aiTurnSearch',
]) {
  ok('Wave 1 action registered: ' + action, hasAction(action))
  eq(mutationScope(action), null, action + ' is not a file mutation')
}
const turnSumReqSummary = summarizeAction('aiTurnSummaryRequest', {
  sessionId: 'sess-1',
  seq: 9,
  text: 'SECRET_ASSISTANT_REPLY_BODY',
  force: true,
})
eq(turnSumReqSummary.sessionId, 'sess-1', 'aiTurnSummaryRequest logs sessionId')
eq(turnSumReqSummary.seq, 9, 'aiTurnSummaryRequest logs seq')
ok(
  'aiTurnSummaryRequest never leaks assistant reply text',
  !JSON.stringify(turnSumReqSummary).includes('SECRET_ASSISTANT_REPLY_BODY'),
)
const turnSearchSummary = summarizeAction('aiTurnSearch', {
  sessionId: 'sess-1',
  query: 'SECRET_USER_QUERY',
  turnsDigest: [{ turn: 1, summary200: 'SECRET_SUMMARY_BODY' }],
})
eq(turnSearchSummary.sessionId, 'sess-1', 'aiTurnSearch logs sessionId')
eq(turnSearchSummary.count, 1, 'aiTurnSearch logs turn count')
ok(
  'aiTurnSearch never leaks query or turn digest body',
  !JSON.stringify(turnSearchSummary).includes('SECRET_USER_QUERY') &&
    !JSON.stringify(turnSearchSummary).includes('SECRET_SUMMARY_BODY'),
)
const turnDiffSummary = summarizeAction('aiTurnDiff', {
  sessionId: 'sess-1',
  seq: 12,
  filePath: 'src/a.js',
  fromCommit: 'aaaa1111',
  toCommit: 'bbbb2222',
  mode: 'commit-range',
})
eq(turnDiffSummary.sessionId, 'sess-1', 'aiTurnDiff logs sessionId')
eq(turnDiffSummary.seq, 12, 'aiTurnDiff logs seq')
eq(turnDiffSummary.fromCommit, 'aaaa1111', 'aiTurnDiff logs fromCommit')
eq(turnDiffSummary.toCommit, 'bbbb2222', 'aiTurnDiff logs toCommit')

// Wave 2 Sidechat RPCs: 1:1 registration & strict privacy redaction.
for (const action of [
  'aiSidechatList',
  'aiSidechatForkAndSend',
  'aiSidechatClose',
  'aiSidechatResume',
  'aiSidechatPromote',
  'aiSidechatDelete',
  'orphanSessionPatrolScan',
  'orphanSessionPatrolTrash',
]) {
  ok('Wave 2 action registered: ' + action, hasAction(action))
  eq(mutationScope(action), null, action + ' is not a file mutation')
}
eq(summarizeAction('orphanSessionPatrolScan', { ignored: 'x' }), {}, 'orphanSessionPatrolScan summary is empty')
eq(
  summarizeAction('orphanSessionPatrolTrash', { items: [{ sessionId: 'a' }, { sessionId: 'b' }] }),
  { count: 2 },
  'orphanSessionPatrolTrash summary logs count only',
)
eq(
  summarizeAction('aiSidechatPromote', { sessionId: 'sc-99', secretText: 'NEVER_LOG' }),
  { sessionId: 'sc-99' },
  'aiSidechatPromote summary logs only sessionId',
)
const sidechatForkSummary = summarizeAction('aiSidechatForkAndSend', {
  parentSessionId: 'parent-1',
  atSeq: 42,
  prompt: 'TOP_SECRET_SIDECHAT_PROMPT_CONTENT',
  model: 'deepseek-chat',
})
eq(sidechatForkSummary.parentSessionId, 'parent-1', 'aiSidechatForkAndSend logs parentSessionId')
eq(sidechatForkSummary.atSeq, 42, 'aiSidechatForkAndSend logs numeric atSeq')
ok(
  'aiSidechatForkAndSend NEVER leaks prompt text',
  !JSON.stringify(sidechatForkSummary).includes('TOP_SECRET_SIDECHAT_PROMPT_CONTENT'),
)

// Held Messages ("待发消息") RPCs: 1:1 registration & strict privacy redaction.
for (const action of [
  'aiHeldList',
  'aiHeldCreate',
  'aiHeldUpdate',
  'aiHeldDelete',
  'aiHeldRestore',
  'aiHeldStageForSession',
  'aiHeldCheckRefs',
]) {
  ok('Held action registered: ' + action, hasAction(action))
  eq(mutationScope(action), null, action + ' is not a file mutation')
}
const heldCreateSummary = summarizeAction('aiHeldCreate', {
  text: 'PRIVATE_HELD_DRAFT_TEXT',
  sessionId: 'sess-1',
  sessionTitle: 'PRIVATE_SESSION_TITLE',
  workspacePath: 'D:\\secret\\project',
  workspaceTitle: 'PRIVATE_WS_TITLE',
  references: [{ path: 'D:\\secret\\a.ts', name: 'a.ts' }],
  blobRefs: [{ blobId: 'b-1', name: 'PRIVATE_FILE.png' }],
})
eq(
  heldCreateSummary,
  { hasText: true, refCount: 1, attachmentCount: 1, boundSession: true, boundWorkspace: true },
  'aiHeldCreate summary logs counts/booleans only',
)
ok(
  'aiHeldCreate NEVER leaks user text, titles, paths, or filenames',
  !/PRIVATE_|secret/.test(JSON.stringify(heldCreateSummary)),
)
const heldUpdateSummary = summarizeAction('aiHeldUpdate', {
  id: 'held-1',
  text: 'PRIVATE_UPDATED_TEXT',
  pinned: true,
  references: [{ path: 'D:\\secret\\b.ts' }],
  addBlobRefs: [{ blobId: 'b-2', name: 'PRIVATE_B.pdf' }],
})
eq(heldUpdateSummary.id, 'held-1', 'aiHeldUpdate logs id')
eq(heldUpdateSummary.pinned, true, 'aiHeldUpdate logs pinned')
ok('aiHeldUpdate NEVER leaks text, paths, or filenames', !/PRIVATE_|secret/.test(JSON.stringify(heldUpdateSummary)))
eq(
  summarizeAction('aiHeldDelete', { id: 'held-1', soft: true, extra: 'PRIVATE' }),
  { id: 'held-1', soft: true },
  'aiHeldDelete logs id and soft flag only',
)
eq(
  summarizeAction('aiHeldRestore', { id: 'held-1', undoToken: 'SECRET_TOKEN' }),
  { id: 'held-1' },
  'aiHeldRestore redacts undoToken',
)
eq(
  summarizeAction('aiHeldStageForSession', { id: 'held-1', sessionId: 'sess-1', secret: 'PRIVATE' }),
  { id: 'held-1', sessionId: 'sess-1' },
  'aiHeldStageForSession logs id and sessionId only',
)
eq(
  summarizeAction('aiHeldCheckRefs', { paths: ['D:\\secret\\a.ts', 'D:\\secret\\b.ts'] }),
  { count: 2 },
  'aiHeldCheckRefs logs count only and redacts paths',
)

// 6. The structural guard against index.js runs and passes. It resolves both
// files relative to itself, so no repository-external path is involved.
const guard = spawnSync(process.execPath, [path.join(packageRoot, 'scripts', 'check-action-catalog.mjs')], {
  cwd: packageRoot,
  encoding: 'utf8',
  env: Object.assign({}, process.env, { NODE_NO_WARNINGS: '1' }),
})
ok('check-action-catalog.mjs exits 0', guard.status === 0)
ok('check-action-catalog.mjs reports the action count', guard.stdout.includes(`${ACTION_NAMES.length} actions`))
if (guard.status !== 0) console.error(guard.stderr || guard.stdout)

console.log('action-catalog smoke: ' + checks + ' checks passed')
