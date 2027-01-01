/**
 * Skills + slash-command smoke test — run with `node test/commands.smoke.mjs`.
 *
 * Verified Host contract (see docs/wiki/ai-parallel/wave7/host-skills-commands.md):
 *  - `sessionSkillCatalog.list({ sessionId })` lists user-invocable skills for
 *    one Session composition (cold-readable);
 *  - `commands.list(agent)` / `commands.execute(agent, line, [], signal)` list
 *    and run the Session's commands against the exact Agent.
 *
 * Covered here:
 *  1. commands.js pure layer: token parsing, catalog normalization, ranking,
 *     insertion/consume decisions, keyboard contract, typed-line resolution;
 *  2. the Host helpers in index.js with injected services: catalog merge,
 *     partial blocking, execution shape, error paths;
 *  3. composer.js integration: async catalog open, filtering, keyboard,
 *     insert vs execute, Esc, blur, blocked Host, and the hard rule that a
 *     failed/cancelled command never changes the composer text or auto-sends.
 * No browser, React or Playwright is involved.
 */
import { strict as assert } from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  SLASH_LIMIT,
  SLASH_RETRY_MS,
  commandLineAt,
  consumeSlashSpan,
  createSlashAdapter,
  insertSlash,
  moveSlashIndex,
  normalizeCatalogResult,
  normalizeCommandList,
  normalizeExecuteResult,
  normalizeSkillList,
  normalizeSlashCatalog,
  normalizeSlashState,
  sameSlashState,
  slashAcceptPlan,
  slashCandidates,
  slashKeyAction,
  slashRank,
  slashTokenAt,
} from '../src/ai/commands.js'
import { createComposer } from '../src/ai/composer.js'

// index.js resolves its data directory at import time. Point it at a throwaway
// directory so activating the Host half never writes the real plugin log.
process.env.LOCALAPPDATA = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-commands-'))
const {
  apply,
  collectSlashCatalog,
  executeSlashCommand,
  normalizeSlashCommands,
  normalizeSlashSkills,
  slashCapabilities,
} = await import('../index.js')

let checks = 0
function ok(label, value) {
  checks += 1
  if (!value) throw new Error('FAILED: ' + label)
  console.log('  ok  ' + label)
}
function eq(label, actual, expected) {
  try {
    assert.deepEqual(actual, expected)
  } catch (error) {
    throw new Error('FAILED: ' + label + '\n' + error.message)
  }
  checks += 1
  console.log('  ok  ' + label)
}
function tick() {
  return new Promise((resolve) => setTimeout(resolve, 0))
}
function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/* --------------------------------------------------------------------- */
/* token parsing                                                        */
/* --------------------------------------------------------------------- */

eq('a bare / at the start is an empty-query leading token', slashTokenAt('/', 1), {
  start: 0,
  end: 1,
  query: '',
  key: '0:',
  leading: true,
})
eq('/ after text is an inline token', slashTokenAt('hi /pl', 6), {
  start: 3,
  end: 6,
  query: 'pl',
  key: '3:pl',
  leading: false,
})
eq('leading ignores surrounding whitespace', slashTokenAt('  /', 3), {
  start: 2,
  end: 3,
  query: '',
  key: '2:',
  leading: true,
})
eq('caret in the middle of the token parses the prefix', slashTokenAt('/compact', 3), {
  start: 0,
  end: 3,
  query: 'co',
  key: '0:co',
  leading: true,
})
eq('caret at 0 has no token', slashTokenAt('/x', 0), null)
eq('caret past the end clamps to the text length', slashTokenAt('/x', 99).end, 2)
eq('negative caret clamps to 0 and has no token', slashTokenAt('/x', -3), null)
eq('plain text has no token', slashTokenAt('no command here', 15), null)
eq('a token with a whitespace after the caret stays closed', slashTokenAt('/plan off', 9), null)
eq('a URL path never opens the palette', slashTokenAt('https://example.com/x', 21), null)
eq('a double slash is not a token', slashTokenAt('a//b', 4), null)
eq('a slash inside a word is not a token', slashTokenAt('a/b', 3), null)
eq('a slash after punctuation is a token', slashTokenAt('(/plan', 6), {
  start: 1,
  end: 6,
  query: 'plan',
  key: '1:plan',
  leading: false,
})
eq('a slash after ":" glued to a word is a URL-ish non-token', slashTokenAt('x:/plan', 7), null)

/* --------------------------------------------------------------------- */
/* catalog normalization                                                */
/* --------------------------------------------------------------------- */

const rawSkills = [
  { name: 'update-os', description: '更新文件管理器', modelInvocable: true, path: 'D:\\s\\SKILL.md' },
  { name: 'dsh-doc', description: 'DSH 文档', modelInvocable: false, whenToUse: 'questions' },
  { name: 'dsh-doc', description: 'duplicate' },
  { name: 'bad name', description: 'space' },
  { name: 'bad/path', description: 'slash' },
  { name: '', description: 'empty' },
  null,
  'nope',
]
const skills = normalizeSkillList(rawSkills)
eq(
  'skills are deduped, sorted and validated',
  skills.map((skill) => skill.name),
  ['dsh-doc', 'update-os'],
)
eq('skill invocation policy survives normalization', skills[0].modelInvocable, false)
eq(
  'skill whenToUse/path survive normalization',
  { whenToUse: skills[0].whenToUse, path: skills[1].path },
  { whenToUse: 'questions', path: 'D:\\s\\SKILL.md' },
)
eq('malformed skill input becomes an empty list', normalizeSkillList(null), [])

const rawCommands = [
  { name: 'plan', description: 'Enter plan', input: { hint: '[off]', attachments: true } },
  { name: 'compact', description: 'Compact history' },
  { name: 'feedback', description: 'Feedback', input: { hint: '<text>' } },
  { name: 'plan', description: 'duplicate' },
  { name: 'Bad Name', description: 'invalid' },
  { name: 'plain', description: 'no hint', input: { hint: '' } },
  null,
]
const commands = normalizeCommandList(rawCommands)
eq(
  'commands are deduped and sorted by name',
  commands.map((command) => command.name),
  ['compact', 'feedback', 'plain', 'plan'],
)
eq('command input hint and attachments survive', commands[3].input, { hint: '[off]', attachments: true })
eq('an empty input hint is dropped', commands[2].input, undefined)
eq('malformed command input becomes an empty list', normalizeCommandList('x'), [])

const catalog = normalizeSlashCatalog({ skills: rawSkills, commands: rawCommands })
eq(
  'one catalog normalizer applies both halves',
  { skills: catalog.skills.length, commands: catalog.commands.length },
  { skills: 2, commands: 4 },
)

/* --------------------------------------------------------------------- */
/* candidates                                                           */
/* --------------------------------------------------------------------- */

const CATALOG = {
  skills: [
    { name: 'update-os', description: '更新文件管理器', modelInvocable: true },
    { name: 'dsh-doc', description: 'DSH documentation', modelInvocable: false },
    { name: 'office', description: 'Office files', modelInvocable: true },
  ],
  commands: [
    { name: 'compact', description: 'Compact older conversation history' },
    { name: 'feedback', description: 'Record feedback about this session', input: { hint: '<text>' } },
    { name: 'goal', description: 'Set or view the goal', input: { hint: '[<objective>]', attachments: true } },
    { name: 'plan', description: 'Enter or leave plan mode', input: { hint: '[off|message]' } },
  ],
}

const leading = { start: 0, end: 1, query: '', key: '0:', leading: true }
const inline = { start: 3, end: 3, query: '', key: '3:', leading: false }

eq(
  'an empty leading query lists commands then skills',
  slashCandidates(CATALOG, leading).map((item) => item.id),
  [
    'command:compact',
    'command:feedback',
    'command:goal',
    'command:plan',
    'skill:dsh-doc',
    'skill:office',
    'skill:update-os',
  ],
)
eq(
  'an inline token hides argument-free commands',
  slashCandidates(CATALOG, inline).map((item) => item.name),
  ['feedback', 'goal', 'plan', 'dsh-doc', 'office', 'update-os'],
)
eq(
  'a picked argument-free command is executable',
  slashCandidates(CATALOG, leading).find((item) => item.name === 'compact').executable,
  true,
)
eq(
  'a picked argument-taking command is insert-only',
  slashCandidates(CATALOG, leading).find((item) => item.name === 'plan').executable,
  false,
)
eq(
  'a skill is never executable',
  slashCandidates(CATALOG, leading).find((item) => item.name === 'office').executable,
  false,
)

eq('exact name ranks first', slashRank({ name: 'plan', description: '' }, 'plan'), 0)
eq('prefix ranks next', slashRank({ name: 'plan', description: '' }, 'pl'), 1)
eq('substring ranks after prefix', slashRank({ name: 'plan', description: '' }, 'lan'), 2)
eq('description match ranks last', slashRank({ name: 'plan', description: 'mode switch' }, 'switch'), 3)
eq('no match ranks -1', slashRank({ name: 'plan', description: '' }, 'zzz'), -1)

eq(
  'a query filters commands and skills together',
  slashCandidates(CATALOG, { ...leading, query: 'pl' }).map((item) => item.name),
  ['plan'],
)
eq(
  'a query matches skill names too',
  slashCandidates(CATALOG, { ...leading, query: 'off' }).map((item) => item.name),
  ['office'],
)
eq(
  'a description-only match is offered',
  slashCandidates(CATALOG, { ...leading, query: 'conversation' }).map((item) => item.name),
  ['compact'],
)
eq('the candidate limit is enforced', slashCandidates(CATALOG, leading, { limit: 2 }).length, 2)
ok('the default catalog fits in one menu', slashCandidates(CATALOG, leading).length <= SLASH_LIMIT)
eq('a query hides the leading-only command inline', slashCandidates(CATALOG, { ...inline, query: 'compact' }), [])

/* --------------------------------------------------------------------- */
/* insertion / decisions                                                */
/* --------------------------------------------------------------------- */

eq('a skill becomes /name + one space', insertSlash('/upd', { start: 0, end: 4 }, 'update-os'), {
  text: '/update-os ',
  caret: 11,
  token: '/update-os',
})
eq(
  'an existing whitespace after the caret is not doubled',
  insertSlash('see /of next', { start: 4, end: 7 }, 'office'),
  { text: 'see /office next', caret: 11, token: '/office' },
)
eq('an empty name leaves the text alone', insertSlash('/x', { start: 0, end: 2 }, ''), {
  text: '/x',
  caret: 2,
  token: '',
})
eq('consuming a token leaves the surrounding text', consumeSlashSpan('use /compact now', { start: 4, end: 12 }), {
  text: 'use  now',
  caret: 4,
})
eq('consuming the whole draft leaves an empty draft', consumeSlashSpan('/compact', { start: 0, end: 8 }), {
  text: '',
  caret: 0,
})

eq('an argument-free command executes', slashAcceptPlan({ kind: 'command', name: 'compact', executable: true }), {
  action: 'execute',
  name: 'compact',
  line: '/compact',
})
eq('an argument-taking command inserts', slashAcceptPlan({ kind: 'command', name: 'plan', executable: false }), {
  action: 'insert',
  name: 'plan',
  text: '/plan ',
})
eq('a skill inserts', slashAcceptPlan({ kind: 'skill', name: 'update-os', executable: false }), {
  action: 'insert',
  name: 'update-os',
  text: '/update-os ',
})

/* --------------------------------------------------------------------- */
/* keyboard contract                                                    */
/* --------------------------------------------------------------------- */

eq('ArrowDown moves and wraps', slashKeyAction('ArrowDown', { open: true, count: 3, index: 2 }), {
  handled: true,
  action: 'move',
  index: 0,
})
eq('ArrowUp moves and wraps', slashKeyAction('ArrowUp', { open: true, count: 3, index: 0 }), {
  handled: true,
  action: 'move',
  index: 2,
})
eq('Enter accepts the highlighted row', slashKeyAction('Enter', { open: true, count: 3, index: 1 }), {
  handled: true,
  action: 'accept',
  index: 1,
})
eq('Tab accepts the highlighted row', slashKeyAction('Tab', { open: true, count: 3, index: 1 }), {
  handled: true,
  action: 'accept',
  index: 1,
})
eq('Escape closes', slashKeyAction('Escape', { open: true, count: 3, index: 1 }), {
  handled: true,
  action: 'close',
  index: 1,
})
eq('a closed palette consumes nothing', slashKeyAction('Enter', { open: false, count: 3, index: 0 }), {
  handled: false,
  action: 'none',
  index: -1,
})
eq('an empty palette consumes nothing', slashKeyAction('Enter', { open: true, count: 0, index: 0 }), {
  handled: false,
  action: 'none',
  index: -1,
})
eq('wrap helper tolerates empty counts', moveSlashIndex(0, 0, 1), -1)

/* --------------------------------------------------------------------- */
/* typed-line resolution                                                */
/* --------------------------------------------------------------------- */

const lineCatalog = normalizeSlashCatalog(CATALOG)
const compactLine = commandLineAt('/compact', lineCatalog)
eq(
  'a bare argument-free line executes',
  {
    name: compactLine.name,
    bare: compactLine.bare,
    hint: compactLine.hint,
  },
  { name: 'compact', bare: true, hint: '' },
)
const planBareLine = commandLineAt('/plan', lineCatalog)
eq(
  'a bare argument-taking line is claimed',
  {
    name: planBareLine.name,
    bare: planBareLine.bare,
    hint: planBareLine.hint,
  },
  { name: 'plan', bare: true, hint: '[off|message]' },
)
const planArgsLine = commandLineAt('  /plan off  ', lineCatalog)
eq('an argued line keeps the complete line', planArgsLine.line, '/plan off')
eq('an argued line is not bare', planArgsLine.bare, false)
eq(
  'an argued argument-free line is still a command line (the caller sends prose)',
  commandLineAt('/compact extra', lineCatalog).bare,
  false,
)
eq('an unknown command is not a command line', commandLineAt('/nope', lineCatalog), null)
eq('a shared prefix is not a command line', commandLineAt('/planning', lineCatalog), null)
eq('a non-slash line is not a command line', commandLineAt('plan', lineCatalog), null)
eq('the empty catalog resolves nothing', commandLineAt('/compact', { skills: [], commands: [] }), null)

/* --------------------------------------------------------------------- */
/* RPC result normalization                                             */
/* --------------------------------------------------------------------- */

const okCatalog = normalizeCatalogResult(
  {
    ok: true,
    sessionId: 's1',
    skills: [{ name: 'office', description: 'x' }],
    commands: [{ name: 'plan', description: 'y', input: { hint: '[off]' } }],
  },
  's1',
)
eq(
  'a catalog reply normalizes both halves',
  { skills: okCatalog.skills.map((item) => item.name), commands: okCatalog.commands.map((item) => item.name) },
  { skills: ['office'], commands: ['plan'] },
)
const blockedCatalog = normalizeCatalogResult(
  { ok: false, blocked: true, reason: 'host-action-unavailable', error: 'no' },
  's1',
)
ok('a blocked catalog stays blocked', blockedCatalog.ok === false && blockedCatalog.blocked === true)
eq(
  'a blocked catalog carries no rows',
  { skills: blockedCatalog.skills.length, commands: blockedCatalog.commands.length },
  { skills: 0, commands: 0 },
)

const okExecute = normalizeExecuteResult(
  {
    ok: true,
    accepted: true,
    sessionId: 's1',
    name: 'compact',
    commandId: 'cmd-1',
    result: { kind: 'success', text: 'done' },
  },
  's1',
)
eq(
  'an acknowledged execution is normalized',
  { ok: okExecute.ok, kind: okExecute.result.kind, name: okExecute.name },
  { ok: true, kind: 'success', name: 'compact' },
)
const silentExecute = normalizeExecuteResult({ ok: true }, 's1')
ok('an unacknowledged execution is never success', silentExecute.ok === false)
eq('an unacknowledged execution has its own reason', silentExecute.reason, 'host-not-acknowledged')
const handlerError = normalizeExecuteResult(
  {
    ok: true,
    accepted: true,
    name: 'plan',
    result: { kind: 'error', text: 'cannot leave' },
  },
  's1',
)
eq('a handler error keeps its text', handlerError.result, { kind: 'error', text: 'cannot leave' })

/* --------------------------------------------------------------------- */
/* adapter: blocked / success / failure                                 */
/* --------------------------------------------------------------------- */

let invented = 0
const unsupported = createSlashAdapter({
  skills: false,
  commands: false,
  rpc: async () => {
    invented += 1
    return { ok: true }
  },
})
eq('a Host without either capability is unsupported', unsupported.supported, false)
const unsupportedCatalog = await unsupported.catalog('s1')
ok('an unsupported adapter reports blocked', unsupportedCatalog.ok === false && unsupportedCatalog.blocked === true)
eq('a blocked adapter never calls a made-up endpoint', invented, 0)
ok(
  'a blocked adapter never fakes rows',
  unsupportedCatalog.skills.length === 0 && unsupportedCatalog.commands.length === 0,
)
const unsupportedExecute = await unsupported.execute('s1', '/compact')
ok('a blocked adapter blocks execution too', unsupportedExecute.blocked === true && unsupportedExecute.ok === false)

let capable = false
const calls = []
const predicateAdapter = createSlashAdapter({
  skills: () => capable,
  commands: () => capable,
  rpc: async (action, body) => {
    calls.push({ action, body })
    if (action === 'aiSlashCatalog') return { ok: true, sessionId: 's1', skills: [], commands: [] }
    return { ok: true, accepted: true, name: 'compact', result: { kind: 'success' } }
  },
})
eq('a capability predicate starts unsupported', predicateAdapter.supported, false)
await predicateAdapter.catalog('s1')
eq('nothing is sent while the capability is false', calls.length, 0)
capable = true
eq('the capability predicate is re-checked', predicateAdapter.supported, true)
await predicateAdapter.catalog('s1')
eq('the capability path calls aiSlashCatalog', calls[0].action, 'aiSlashCatalog')
eq('the catalog request is the Session id only', calls[0].body, { sessionId: 's1' })
const executed = await predicateAdapter.execute('s1', '/compact')
eq('the execution call shape is session + line', calls[1], {
  action: 'aiSlashExecute',
  body: { sessionId: 's1', line: '/compact' },
})
ok('only a confirmed success is reported', executed.ok === true && executed.result.kind === 'success')

const blockedRpc = createSlashAdapter({
  skills: true,
  commands: true,
  rpc: async () => ({ ok: false, blocked: true, reason: 'host-action-unavailable', error: 'Host 未组合 commands' }),
})
const blockedFromHost = await blockedRpc.execute('s1', '/compact')
ok('a Host blocked reply stays blocked', blockedFromHost.ok === false && blockedFromHost.blocked === true)
eq('a Host blocked reply keeps its message', blockedFromHost.error, 'Host 未组合 commands')

const throwing = createSlashAdapter({
  skills: true,
  commands: true,
  rpc: async () => {
    throw new Error('bridge down')
  },
})
const thrownCatalog = await throwing.catalog('s1')
ok('an RPC failure stays an explicit error', thrownCatalog.ok === false && thrownCatalog.blocked === false)
eq('an RPC failure keeps the message', thrownCatalog.error, 'bridge down')
const thrownExecute = await throwing.execute('s1', '/compact')
eq('an execution RPC failure keeps its reason', thrownExecute.reason, 'rpc-failed')

/* --------------------------------------------------------------------- */
/* Host helpers: catalog merge                                          */
/* --------------------------------------------------------------------- */

eq('the Host capability probe starts false without a Context', slashCapabilities(), {
  skillsCatalog: false,
  slashCommands: false,
})

const noSession = await collectSlashCatalog({ sessionId: '', skillsCatalog: null, commands: null })
ok('a catalog request without a Session is not blocked', noSession.ok === false && noSession.blocked === false)
eq('a catalog request without a Session names the reason', noSession.reason, 'bad-request')

const nothing = await collectSlashCatalog({ sessionId: 's1', skillsCatalog: null, commands: null })
ok('a Host without either service is blocked', nothing.ok === false && nothing.blocked === true)
eq(
  'a fully blocked catalog keeps both flags',
  { skills: nothing.skillsBlocked, commands: nothing.commandsBlocked },
  { skills: true, commands: true },
)
eq(
  'a fully blocked catalog carries no rows',
  { skills: nothing.skills.length, commands: nothing.commands.length },
  { skills: 0, commands: 0 },
)

const skillsOnlyService = {
  async list(request, signal) {
    eq('the skill catalog receives the Session request', request, { sessionId: 's1' })
    ok('the skill catalog receives an abort signal', signal instanceof AbortSignal)
    return { skills: rawSkills }
  },
}
const skillsOnly = await collectSlashCatalog({
  sessionId: 's1',
  skillsCatalog: skillsOnlyService,
  commands: null,
})
eq('skills-only catalogs still succeed', skillsOnly.ok, true)
eq('skills-only catalogs report commands blocked', skillsOnly.commandsBlocked, true)
eq(
  'skills-only catalogs list the real skills',
  skillsOnly.skills.map((skill) => skill.name),
  ['dsh-doc', 'update-os'],
)

const agent = { id: 's1' }
const commandService = {
  async list(received) {
    eq('the command list receives the exact Agent', received, agent)
    return rawCommands
  },
  async execute() {
    throw new Error('not here')
  },
}
const commandsOnly = await collectSlashCatalog({
  sessionId: 's1',
  skillsCatalog: null,
  commands: commandService,
  resolveAgent: async (sessionId) => {
    eq('the command catalog resolves the receiving Session', sessionId, 's1')
    return agent
  },
})
eq('commands-only catalogs still succeed', commandsOnly.ok, true)
eq('commands-only catalogs report skills blocked', commandsOnly.skillsBlocked, true)
eq(
  'commands-only catalogs list the real commands',
  commandsOnly.commands.map((command) => command.name),
  ['compact', 'feedback', 'plain', 'plan'],
)

const failingSkills = await collectSlashCatalog({
  sessionId: 's1',
  skillsCatalog: {
    async list() {
      throw new Error('skill registry absent')
    },
  },
  commands: commandService,
  resolveAgent: async () => agent,
})
eq('a failing skill source leaves the command side usable', failingSkills.ok, true)
eq(
  'a failing skill source is reported per source',
  failingSkills.errors.map((item) => item.source),
  ['skills'],
)

const missingAgent = await collectSlashCatalog({
  sessionId: 's1',
  skillsCatalog: skillsOnlyService,
  commands: commandService,
  resolveAgent: async () => null,
})
eq('an unavailable Agent blocks only the command side', missingAgent.commandsBlocked, true)
eq(
  'an unavailable Agent reports the reason',
  missingAgent.errors.map((item) => item.source),
  ['commands'],
)

eq(
  'host command normalization sorts and validates',
  normalizeSlashCommands(rawCommands).map((command) => command.name),
  ['compact', 'feedback', 'plain', 'plan'],
)
eq(
  'host skill normalization drops malformed rows',
  normalizeSlashSkills(rawSkills).map((skill) => skill.name),
  ['dsh-doc', 'update-os'],
)

/* --------------------------------------------------------------------- */
/* Host helpers: execution                                              */
/* --------------------------------------------------------------------- */

const noLine = await executeSlashCommand({ sessionId: 's1', line: '', commands: commandService })
eq('an empty line is a bad request', noLine.reason, 'bad-request')
const badLine = await executeSlashCommand({ sessionId: 's1', line: 'compact', commands: commandService })
eq('a line without the slash is a bad request', badLine.reason, 'bad-request')
const noCommands = await executeSlashCommand({ sessionId: 's1', line: '/compact', commands: null })
ok('a missing command registry is blocked', noCommands.blocked === true && noCommands.ok === false)
const noResolver = await executeSlashCommand({ sessionId: 's1', line: '/compact', commands: commandService })
ok('a missing Agent resolver is blocked', noResolver.blocked === true)
const noAgent = await executeSlashCommand({
  sessionId: 's1',
  line: '/compact',
  commands: commandService,
  resolveAgent: async () => null,
})
ok('a session with no Agent is an explicit failure', noAgent.ok === false && noAgent.blocked === false)
eq('a session with no Agent names the reason', noAgent.reason, 'no-agent')

const executeCalls = []
const executingCommands = {
  async execute(receivedAgent, line, attachments, signal) {
    executeCalls.push({ agent: receivedAgent, line, attachments, signal })
    return { commandId: 'cmd-7', result: { kind: 'success', text: 'compacted' } }
  },
}
const executedHost = await executeSlashCommand({
  sessionId: 's1',
  line: '  /compact  ',
  commands: executingCommands,
  resolveAgent: async () => agent,
})
eq(
  'the Host executes exactly one acknowledged command',
  {
    ok: executedHost.ok,
    name: executedHost.name,
    commandId: executedHost.commandId,
    kind: executedHost.result.kind,
    text: executedHost.result.text,
  },
  { ok: true, name: 'compact', commandId: 'cmd-7', kind: 'success', text: 'compacted' },
)
eq('the Host forwards the exact Agent', executeCalls[0].agent, agent)
eq('the Host forwards the normalized line', executeCalls[0].line, '/compact')
eq('the Host submits no attachments (the receipt bridge is not implemented)', executeCalls[0].attachments, [])
ok('the Host supplies the command abort signal', executeCalls[0].signal instanceof AbortSignal)

const errorCommands = {
  async execute() {
    return { commandId: 'cmd-8', result: { kind: 'error', text: 'cannot leave plan mode' } }
  },
}
const handlerErrorHost = await executeSlashCommand({
  sessionId: 's1',
  line: '/plan off',
  commands: errorCommands,
  resolveAgent: async () => agent,
})
eq(
  'a handler error is still an admitted execution',
  { ok: handlerErrorHost.ok, kind: handlerErrorHost.result.kind },
  { ok: true, kind: 'error' },
)
eq('a handler error keeps the Host text', handlerErrorHost.result.text, 'cannot leave plan mode')

const unknownCommands = {
  async execute() {
    return undefined
  },
}
const unknownHost = await executeSlashCommand({
  sessionId: 's1',
  line: '/nope',
  commands: unknownCommands,
  resolveAgent: async () => agent,
})
eq('an unresolved line is an explicit failure', unknownHost.reason, 'unresolved-command')

const throwingCommands = {
  async execute() {
    throw new Error('handler exploded')
  },
}
const thrownHost = await executeSlashCommand({
  sessionId: 's1',
  line: '/plan',
  commands: throwingCommands,
  resolveAgent: async () => agent,
})
eq('a thrown handler is an explicit execution failure', thrownHost.reason, 'execute-failed')
eq('a thrown handler keeps the error text', thrownHost.error, 'handler exploded')

/* --------------------------------------------------------------------- */
/* composer integration                                                 */
/* --------------------------------------------------------------------- */

const DEFAULT_CATALOG = {
  skills: CATALOG.skills,
  commands: CATALOG.commands,
}

function createHarness(options) {
  const settings = options || {}
  const rpcCalls = []
  const tips = []
  const state = {
    info: { skillsCatalog: true, slashCommands: true },
    windows: [
      {
        id: 'w1',
        path: 'D:\\work',
        input: '',
        entries: [],
        ai: {
          sessionId: 's1',
          busy: false,
          following: true,
          cursor: 0,
          conv: null,
          references: settings.references ? settings.references.slice() : [],
          pending: [],
        },
      },
    ],
  }
  const drafts = {
    saved: [],
    save(key, value) {
      this.saved.push({ key, value })
      return true
    },
    load() {
      return null
    },
    clear() {},
  }
  async function rpc(action, body) {
    rpcCalls.push({ action, body })
    if (action === 'aiSlashCatalog') {
      if (settings.catalogHandler) return settings.catalogHandler(body)
      return {
        ok: true,
        sessionId: body.sessionId,
        skills: DEFAULT_CATALOG.skills,
        commands: DEFAULT_CATALOG.commands,
      }
    }
    if (action === 'aiSlashExecute') {
      if (settings.executeHandler) return settings.executeHandler(body)
      return {
        ok: true,
        accepted: true,
        sessionId: body.sessionId,
        name: 'compact',
        result: { kind: 'success', text: 'compacted' },
      }
    }
    if (action === 'sessionPrompt') return { accepted: true }
    if (action === 'sessionFollow') return { started: true }
    throw new Error('unexpected rpc ' + action)
  }
  function windowById(id) {
    return state.windows.find((win) => win.id === id) || null
  }
  function patchWindow(id, next) {
    const index = state.windows.findIndex((win) => win.id === id)
    if (index < 0) return
    state.windows[index] = Object.assign({}, state.windows[index], next)
  }
  function patchWindowAi(id, patchAi) {
    const win = windowById(id)
    if (!win) return
    patchWindow(id, { ai: Object.assign({}, win.ai, patchAi) })
  }
  const polling = {
    start() {},
    startDirect() {},
    async drain() {},
    async refreshQueue() {
      return null
    },
  }
  const composer = createComposer({
    getState: () => state,
    rpc,
    windowById,
    patchWindow,
    patchWindowAi,
    createConversation: (sessionId) => ({
      sessionId,
      rows: [],
      tools: {},
      live: null,
      cursor: 0,
      seq: 0,
      hasMore: false,
    }),
    polling,
    loadSessions: async () => [],
    loadWorkspaces: async () => [],
    aiOptions: { applyPendingAiOptions: async () => {} },
    ensureWorkspaceFor: async () => 'ws1',
    setTip: (message) => tips.push(String(message)),
    describeError: (error) => String((error && error.message) || error),
    debugLog: () => {},
    newRequestId: () => 'req-1',
    drafts,
    entriesFor: () => [],
    slashSkills:
      settings.slashSkills === undefined ? () => Boolean(state.info.skillsCatalog === true) : settings.slashSkills,
    slashCommands:
      settings.slashCommands === undefined ? () => Boolean(state.info.slashCommands === true) : settings.slashCommands,
  })
  return { state, windowById, patchWindow, patchWindowAi, rpcCalls, tips, drafts, composer }
}

const SLASH_STATE_FIELDS = ['dismissed', 'end', 'index', 'leading', 'open', 'query', 'sessionId', 'start']

/**
 * The composer persists exactly the normalized palette shape. A field added to
 * commands.js without a value at one composer transition would show up as a
 * missing key or an undefined value here.
 */
function checkSlashStateShape(label, state) {
  eq(label, Object.keys(state || {}).sort(), SLASH_STATE_FIELDS)
  ok(
    label + ' leaves no field undefined',
    SLASH_STATE_FIELDS.every((field) => state && state[field] !== undefined),
  )
}

// Opening the palette needs the async catalog fetch.
const harness = createHarness()
const composer = harness.composer
composer.setWindowInput('w1', '/', 1)
eq(
  'the first slash starts one catalog fetch',
  harness.rpcCalls.filter((call) => call.action === 'aiSlashCatalog').length,
  1,
)
eq('the palette waits for the catalog before showing rows', composer.slashView('w1'), null)
await tick()
let view = composer.slashView('w1')
ok('the palette opens once the catalog lands', Boolean(view))
eq(
  'an empty query lists commands then skills',
  view.items.map((item) => item.name),
  ['compact', 'feedback', 'goal', 'plan', 'dsh-doc', 'office', 'update-os'],
)
eq('the first row is highlighted', view.index, 0)
eq(
  'the menu records the token span',
  { start: view.start, end: view.end, query: view.query, leading: view.leading },
  { start: 0, end: 1, query: '', leading: true },
)
eq('the palette exposes the canonical token key', view.key, slashTokenAt('/', 1).key)
checkSlashStateShape('the open palette persists the complete state shape', harness.windowById('w1').ai.slash)
eq('the open palette records the Session it belongs to', harness.windowById('w1').ai.slash.sessionId, 's1')
eq(
  'typing keeps the same single catalog fetch',
  (() => {
    composer.setWindowInput('w1', '/pl', 3)
    return harness.rpcCalls.filter((call) => call.action === 'aiSlashCatalog').length
  })(),
  1,
)
view = composer.slashView('w1')
eq(
  'typing filters the palette',
  view.items.map((item) => item.name),
  ['plan'],
)
eq('a changed query resets the highlight', view.index, 0)

// Keyboard navigation never sends or executes on its own.
composer.setWindowInput('w1', '/', 1)
await tick()
const down = composer.slashKeyDown('w1', 'ArrowDown')
eq(
  'ArrowDown is consumed by the palette',
  { handled: down.handled, action: down.action },
  { handled: true, action: 'move' },
)
eq('ArrowDown moves the highlight', composer.slashView('w1').index, 1)
checkSlashStateShape('a highlight move persists the complete state shape', harness.windowById('w1').ai.slash)
eq(
  'a highlight move keeps the token span and Session',
  [harness.windowById('w1').ai.slash.start, harness.windowById('w1').ai.slash.sessionId],
  [0, 's1'],
)
const up = composer.slashKeyDown('w1', 'ArrowUp')
eq('ArrowUp moves the highlight back', composer.slashView('w1').index, 0)
eq(
  'keyboard navigation never executes anything',
  harness.rpcCalls.filter((call) => call.action === 'aiSlashExecute').length,
  0,
)

// Enter inserts a skill as plain text and never executes or sends.
composer.setWindowInput('w1', '/up', 3)
const skillAccepted = composer.slashKeyDown('w1', 'Enter')
ok('Enter is consumed by the palette', skillAccepted.handled === true && skillAccepted.action === 'accept')
eq('Enter inserts the skill as /name text', harness.windowById('w1').input, '/update-os ')
eq(
  'the returned caret sits after the inserted token',
  harness.windowById('w1').input.slice(0, skillAccepted.caret),
  '/update-os ',
)
eq('the palette closes after insertion', composer.slashView('w1'), null)
checkSlashStateShape('an accepted skill persists the complete state shape', harness.windowById('w1').ai.slash)
eq('an accepted skill closes without a dismissal', harness.windowById('w1').ai.slash.dismissed, '')
eq('skill insertion executes nothing', harness.rpcCalls.filter((call) => call.action === 'aiSlashExecute').length, 0)
eq('skill insertion sends no prompt', harness.rpcCalls.filter((call) => call.action === 'sessionPrompt').length, 0)
eq('the draft keeps the inserted text', harness.drafts.saved[harness.drafts.saved.length - 1].value.text, '/update-os ')

// Picking a command with an input hint only claims the token.
composer.setWindowInput('w1', '/pl', 3)
const claimed = composer.slashAccept('w1', 0)
eq('a command with an input hint inserts its claim', claimed.action, 'insert')
eq('the claim is /plan plus a space', harness.windowById('w1').input, '/plan ')
checkSlashStateShape('an accepted command claim persists the complete state shape', harness.windowById('w1').ai.slash)
eq('the claim does not execute', harness.rpcCalls.filter((call) => call.action === 'aiSlashExecute').length, 0)

// Picking an argument-free command executes it, then consumes the token.
const executeHarness = createHarness()
const executeComposer = executeHarness.composer
executeComposer.setWindowInput('w1', '/', 1)
await tick()
const picked = executeComposer.slashAccept('w1', 0)
eq('an argument-free command pick executes', picked.action, 'execute')
eq('the execution stops the menu immediately', executeComposer.slashView('w1'), null)
checkSlashStateShape('an executed command persists the complete state shape', executeHarness.windowById('w1').ai.slash)
const executedResult = await picked.done
eq(
  'the command RPC carries the exact line',
  executeHarness.rpcCalls.find((call) => call.action === 'aiSlashExecute').body,
  { sessionId: 's1', line: '/compact' },
)
eq('a successful command consumes only its own token', executeHarness.windowById('w1').input, '')
eq(
  'a successful command never sends a prompt',
  executeHarness.rpcCalls.filter((call) => call.action === 'sessionPrompt').length,
  0,
)
eq(
  'the successful execution is reported',
  { ok: executedResult.ok, kind: executedResult.result.kind },
  { ok: true, kind: 'success' },
)
eq('the consumed draft is saved', executeHarness.drafts.saved[executeHarness.drafts.saved.length - 1].value.text, '')

// A handler-error result keeps the composer text exactly as typed.
const errorHarness = createHarness({
  executeHandler: async (body) => ({
    ok: true,
    accepted: true,
    sessionId: body.sessionId,
    name: 'compact',
    result: { kind: 'error', text: 'nothing to compact' },
  }),
})
errorHarness.composer.setWindowInput('w1', '/compact', 8)
await tick()
const errorPicked = errorHarness.composer.slashAccept('w1', 0)
await errorPicked.done
eq('a handler error leaves the composer text untouched', errorHarness.windowById('w1').input, '/compact')
ok('a handler error surfaces its text', errorHarness.tips.includes('nothing to compact'))
eq(
  'a handler error never sends a prompt',
  errorHarness.rpcCalls.filter((call) => call.action === 'sessionPrompt').length,
  0,
)

// A blocked execution keeps the text and reports the block.
const blockedHarness = createHarness({
  executeHandler: async () => ({
    ok: false,
    blocked: true,
    reason: 'host-action-unavailable',
    error: 'Host 没有组合 commands 服务',
  }),
})
blockedHarness.composer.setWindowInput('w1', '/compact', 8)
await tick()
const blockedPicked = blockedHarness.composer.slashAccept('w1', 0)
await blockedPicked.done
eq('a blocked command leaves the composer text untouched', blockedHarness.windowById('w1').input, '/compact')
ok(
  'a blocked command reports blocked',
  blockedHarness.tips.some((tip) => tip.includes('commands')),
)

// A catalog that the Host reports blocked never opens an empty/fake palette.
const blockedCatalogHarness = createHarness({
  catalogHandler: async () => ({
    ok: false,
    blocked: true,
    reason: 'host-action-unavailable',
    error: 'Host 没有组合 skills（sessionSkillCatalog）或 commands 服务',
  }),
})
blockedCatalogHarness.composer.setWindowInput('w1', '/', 1)
await tick()
eq('a blocked Host never opens the palette', blockedCatalogHarness.composer.slashView('w1'), null)
ok(
  'a blocked Host is reported to the user',
  blockedCatalogHarness.tips.some((tip) => tip.includes('skills')),
)
eq(
  'a blocked Host still lists no rows that could be picked',
  blockedCatalogHarness.rpcCalls.filter((call) => call.action === 'aiSlashExecute').length,
  0,
)

// No capability at all: the adapter refuses before any made-up RPC.
const noCapability = createHarness({ slashSkills: false, slashCommands: false })
noCapability.composer.setWindowInput('w1', '/', 1)
await tick()
eq('no Host capability means no palette', noCapability.composer.slashView('w1'), null)
eq(
  'no Host capability means no catalog RPC',
  noCapability.rpcCalls.filter((call) => call.action === 'aiSlashCatalog').length,
  0,
)
ok('no Host capability is reported', noCapability.tips.length > 0)

// The composer is built before boot()'s info probe: a catalog cached while no
// capability existed must not pin the palette after the Host reports it.
let lateCapability = false
const lateHarness = createHarness({
  slashSkills: () => lateCapability,
  slashCommands: () => lateCapability,
})
lateHarness.composer.setWindowInput('w1', '/', 1)
await tick()
eq('a not-yet-reported capability keeps the palette closed', lateHarness.composer.slashView('w1'), null)
lateCapability = true
lateHarness.composer.setWindowInput('w1', '/', 1)
await tick()
ok('a late capability recovers the palette without a reload', Boolean(lateHarness.composer.slashView('w1')))
eq(
  'the recovered palette fetched the real catalog',
  lateHarness.rpcCalls.filter((call) => call.action === 'aiSlashCatalog').length,
  1,
)

// A window without a Session cannot list a session-scoped catalog.
const noSessionHarness = createHarness()
noSessionHarness.patchWindowAi('w1', { sessionId: null })
noSessionHarness.composer.setWindowInput('w1', '/', 1)
await tick()
eq('no Session means no palette', noSessionHarness.composer.slashView('w1'), null)
eq(
  'no Session means no catalog RPC',
  noSessionHarness.rpcCalls.filter((call) => call.action === 'aiSlashCatalog').length,
  0,
)
ok(
  'no Session explains why the palette is blocked',
  noSessionHarness.tips.some((tip) => tip.includes('会话')),
)

// Escape closes and stays dismissed for the same token until the query changes.
// The token does not start at 0 but still leads the draft, so the dismissal
// proves the canonical key without changing which commands are offered.
const escHarness = createHarness()
escHarness.composer.setWindowInput('w1', '  /co', 5)
await tick()
const escView = escHarness.composer.slashView('w1')
ok('Escape has a palette to close', Boolean(escView))
const escaped = escHarness.composer.slashKeyDown('w1', 'Escape')
ok('Escape is consumed by the palette', escaped.handled === true && escaped.action === 'close')
eq('Escape closes the palette', escHarness.composer.slashView('w1'), null)
eq(
  'Escape dismisses by the canonical token key',
  escHarness.windowById('w1').ai.slash.dismissed,
  slashTokenAt('  /co', 5).key,
)
eq('Escape dismissal equals the palette token key', escHarness.windowById('w1').ai.slash.dismissed, escView.key)
checkSlashStateShape('an Esc close persists the complete state shape', escHarness.windowById('w1').ai.slash)
eq(
  'an Esc close keeps the token span and Session of the palette',
  {
    start: escHarness.windowById('w1').ai.slash.start,
    end: escHarness.windowById('w1').ai.slash.end,
    query: escHarness.windowById('w1').ai.slash.query,
    sessionId: escHarness.windowById('w1').ai.slash.sessionId,
  },
  { start: escView.start, end: escView.end, query: escView.query, sessionId: escView.sessionId },
)
escHarness.composer.slashCaret('w1', 5)
eq('the dismissed token stays closed on caret re-parse', escHarness.composer.slashView('w1'), null)
escHarness.composer.setWindowInput('w1', '  /com', 6)
ok('a changed query reopens the palette', Boolean(escHarness.composer.slashView('w1')))
eq('Escape executes nothing', escHarness.rpcCalls.filter((call) => call.action === 'aiSlashExecute').length, 0)

// Blur closes without permanently dismissing the token.
const blurHarness = createHarness()
blurHarness.composer.setWindowInput('w1', '/', 1)
await tick()
const blurView = blurHarness.composer.slashView('w1')
blurHarness.composer.slashClose('w1')
eq('blur closes the palette', blurHarness.composer.slashView('w1'), null)
const blurState = blurHarness.windowById('w1').ai.slash
checkSlashStateShape('a blur close persists the complete state shape', blurState)
eq(
  'a blur close keeps the token span and clears the highlight and dismissal',
  [
    blurState.open,
    blurState.start,
    blurState.end,
    blurState.query,
    blurState.index,
    blurState.dismissed,
    blurState.sessionId,
  ],
  [false, blurView.start, blurView.end, blurView.query, 0, '', blurView.sessionId],
)
blurHarness.composer.slashCaret('w1', 1)
ok('refocusing the same token reopens the palette', Boolean(blurHarness.composer.slashView('w1')))

// Programmatic writes close the palette.
const programmatic = createHarness()
programmatic.composer.setWindowInput('w1', '/', 1)
await tick()
ok('programmatic check has a palette', Boolean(programmatic.composer.slashView('w1')))
programmatic.composer.setWindowInput('w1', '/ restored')
eq('a write without a caret closes the palette', programmatic.composer.slashView('w1'), null)

// A session switch invalidates the open palette and the cached catalog.
const switched = createHarness()
switched.composer.setWindowInput('w1', '/', 1)
await tick()
ok('the session-switch check has a palette', Boolean(switched.composer.slashView('w1')))
switched.patchWindowAi('w1', { sessionId: 's2' })
eq('a session switch invalidates the palette', switched.composer.slashView('w1'), null)

// A transiently missing command catalog (Agent not resolvable yet) is retried,
// not pinned for the whole session; the skill rows stay usable meanwhile.
let partialCalls = 0
const partialHarness = createHarness({
  catalogHandler: async (body) => {
    partialCalls += 1
    if (partialCalls === 1) {
      return {
        ok: true,
        sessionId: body.sessionId,
        skills: [{ name: 'office', description: 'Office files', modelInvocable: true }],
        commands: [],
        commandsBlocked: true,
      }
    }
    return {
      ok: true,
      sessionId: body.sessionId,
      skills: CATALOG.skills,
      commands: CATALOG.commands,
    }
  },
})
partialHarness.composer.setWindowInput('w1', '/', 1)
await tick()
eq(
  'a partial catalog still serves the skill rows',
  partialHarness.composer.slashView('w1').items.map((item) => item.name),
  ['office'],
)
const realNow = Date.now
let clockOffset = SLASH_RETRY_MS + 1
Date.now = () => realNow() + clockOffset
try {
  partialHarness.composer.setWindowInput('w1', '/', 1)
  await tick()
  eq(
    'a transient command outage is retried on a later interaction',
    partialHarness.rpcCalls.filter((call) => call.action === 'aiSlashCatalog').length,
    2,
  )
  eq(
    'the retried catalog now lists commands and skills',
    partialHarness.composer.slashView('w1').items.map((item) => item.name),
    ['compact', 'feedback', 'goal', 'plan', 'dsh-doc', 'office', 'update-os'],
  )
} finally {
  Date.now = realNow
  clockOffset = 0
}

// Enter on a typed command executes it instead of sending a prompt.
const enterHarness = createHarness()
enterHarness.composer.setWindowInput('w1', '/compact', 8)
await enterHarness.composer.submitWindowInput('w1')
eq(
  'Enter on an argument-free command executes it',
  enterHarness.rpcCalls.filter((call) => call.action === 'aiSlashExecute').length,
  1,
)
eq('Enter on a command consumes the typed line', enterHarness.windowById('w1').input, '')
eq(
  'Enter on a command never sends a prompt',
  enterHarness.rpcCalls.filter((call) => call.action === 'sessionPrompt').length,
  0,
)

// Enter on a bare argument-taking command claims the token.
const claimHarness = createHarness()
claimHarness.composer.setWindowInput('w1', '/plan', 5)
await claimHarness.composer.submitWindowInput('w1')
eq('Enter on a bare argument-taking command inserts its claim', claimHarness.windowById('w1').input, '/plan ')
eq(
  'a claimed bare command is not executed',
  claimHarness.rpcCalls.filter((call) => call.action === 'aiSlashExecute').length,
  0,
)
eq(
  'a claimed bare command sends no prompt',
  claimHarness.rpcCalls.filter((call) => call.action === 'sessionPrompt').length,
  0,
)

// Enter on an argued command executes the complete line.
const arguedHarness = createHarness()
arguedHarness.composer.setWindowInput('w1', '/plan off', 9)
await arguedHarness.composer.submitWindowInput('w1')
eq(
  'Enter on an argued command executes the complete line',
  arguedHarness.rpcCalls.find((call) => call.action === 'aiSlashExecute').body,
  { sessionId: 's1', line: '/plan off' },
)
eq('the argued command line is consumed', arguedHarness.windowById('w1').input, '')
eq(
  'the argued command sends no prompt',
  arguedHarness.rpcCalls.filter((call) => call.action === 'sessionPrompt').length,
  0,
)

// Unknown slash text is an ordinary prompt (a skill name is resolved Host-side on send).
const proseHarness = createHarness()
proseHarness.composer.setWindowInput('w1', '/update-os', 10)
await proseHarness.composer.submitWindowInput('w1')
const promptCall = proseHarness.rpcCalls.find((call) => call.action === 'sessionPrompt')
ok('unknown slash text is sent as a prompt', Boolean(promptCall))
eq('the skill text reaches the prompt unchanged', promptCall.body.content, [{ type: 'text', text: '/update-os' }])
eq(
  'unknown slash text executes nothing',
  proseHarness.rpcCalls.filter((call) => call.action === 'aiSlashExecute').length,
  0,
)

// An argument-free command with trailing text has no input grammar: send prose.
const proseCommandHarness = createHarness()
proseCommandHarness.composer.setWindowInput('w1', '/compact now', 12)
await proseCommandHarness.composer.submitWindowInput('w1')
eq(
  'an argued argument-free command is sent as prose',
  proseCommandHarness.rpcCalls.filter((call) => call.action === 'sessionPrompt').length,
  1,
)

// References stay in place after a command consumes only its own line.
const refHarness = createHarness({
  references: [{ path: 'D:\\work\\a.txt', name: 'a.txt' }],
})
refHarness.composer.setWindowInput('w1', '/compact', 8)
await tick()
const refPicked = refHarness.composer.slashAccept('w1', 0)
await refPicked.done
eq('references survive a successful command', refHarness.windowById('w1').ai.references.length, 1)
eq('the command line is consumed around the references', refHarness.windowById('w1').input, '')
eq(
  'a command with references sends no prompt',
  refHarness.rpcCalls.filter((call) => call.action === 'sessionPrompt').length,
  0,
)

// A session switch while the command runs cancels the text mutation.
const cancelHarness = createHarness()
const cancelGate = deferred()
const cancelComposer = createComposerCancellable(cancelHarness, cancelGate)
cancelComposer.setWindowInput('w1', '/compact', 8)
await tick()
const cancelPicked = cancelComposer.slashAccept('w1', 0)
cancelHarness.patchWindowAi('w1', { sessionId: 's2' })
cancelGate.resolve({ ok: true, accepted: true, name: 'compact', result: { kind: 'success' } })
const cancelledResult = await cancelPicked.done
ok('a session switch marks the execution cancelled', cancelledResult.cancelled === true)
eq('a cancelled command never alters the composer text', cancelHarness.windowById('w1').input, '/compact')

// User edits during the flight are never overwritten by a late success.
const editHarness = createHarness()
const editGate = deferred()
const editComposer = createComposerCancellable(editHarness, editGate)
editComposer.setWindowInput('w1', '/compact', 8)
await tick()
const editPicked = editComposer.slashAccept('w1', 0)
editComposer.setWindowInput('w1', 'typed while running', 18)
editGate.resolve({ ok: true, accepted: true, name: 'compact', result: { kind: 'success' } })
await editPicked.done
eq('a late success never overwrites newer text', editHarness.windowById('w1').input, 'typed while running')

// Build a composer over the given harness whose execute RPC is gated by a
// caller-controlled promise (cancellation tests only).
function createComposerCancellable(target, gate) {
  const rpc = async (action, body) => {
    target.rpcCalls.push({ action, body })
    if (action === 'aiSlashCatalog') {
      return {
        ok: true,
        sessionId: body.sessionId,
        skills: DEFAULT_CATALOG.skills,
        commands: DEFAULT_CATALOG.commands,
      }
    }
    if (action === 'aiSlashExecute') return gate.promise
    if (action === 'sessionPrompt') return { accepted: true }
    if (action === 'sessionFollow') return { started: true }
    throw new Error('unexpected rpc ' + action)
  }
  return createComposer({
    getState: () => target.state,
    rpc,
    windowById: target.windowById,
    patchWindow: target.patchWindow,
    patchWindowAi: target.patchWindowAi,
    createConversation: (sessionId) => ({
      sessionId,
      rows: [],
      tools: {},
      live: null,
      cursor: 0,
      seq: 0,
      hasMore: false,
    }),
    polling: {
      start() {},
      startDirect() {},
      async drain() {},
      async refreshQueue() {
        return null
      },
    },
    loadSessions: async () => [],
    loadWorkspaces: async () => [],
    aiOptions: { applyPendingAiOptions: async () => {} },
    ensureWorkspaceFor: async () => 'ws1',
    setTip: () => {},
    describeError: (error) => String((error && error.message) || error),
    debugLog: () => {},
    newRequestId: () => 'req-1',
    drafts: {
      saved: [],
      save() {
        return true
      },
      load() {
        return null
      },
      clear() {},
    },
    entriesFor: () => [],
    slashSkills: true,
    slashCommands: true,
  })
}

// State helpers are public so the frame can compare without a store patch.
eq('an absent palette state normalizes to a closed one', normalizeSlashState(null), {
  open: false,
  start: 0,
  end: 0,
  query: '',
  index: 0,
  leading: false,
  dismissed: '',
  sessionId: '',
})
ok(
  'identical palette states compare equal',
  sameSlashState(
    { open: true, start: 0, end: 3, query: 'co', index: 1, leading: true, dismissed: '', sessionId: 's1' },
    { open: true, start: 0, end: 3, query: 'co', index: 1, leading: true, dismissed: '', sessionId: 's1' },
  ),
)
ok(
  'a query difference makes palette states different',
  sameSlashState({ open: true, start: 0, end: 3, query: 'co' }, { open: true, start: 0, end: 3, query: 'com' }) ===
    false,
)

/* --------------------------------------------------------------------- */
/* Host RPC route: real dispatch wiring                                 */
/* --------------------------------------------------------------------- */

/** Activate the Host half on a fake Cordis context and capture the RPC route. */
function createHostRpc(services) {
  const routes = new Map()
  const ctx = {
    effect(run) {
      run()
    },
    get(name) {
      return services[name] || null
    },
    inject() {},
    webServer: {
      register(route) {
        routes.set(route.path, route.handler)
        return () => {}
      },
      getOrigin() {
        return 'http://test.local'
      },
    },
  }
  apply(ctx)
  const handler = routes.get('/api/pinocchio/rpc')
  if (!handler) throw new Error('the Host RPC route did not register')
  return handler
}

/** POST one action through the real route handler and decode its envelope. */
async function callHostRpc(handler, action, payload) {
  const res = {
    status: 0,
    body: '',
    writeHead(status) {
      this.status = status
    },
    end(body) {
      this.body = body
    },
  }
  const req = {
    method: 'POST',
    headers: {},
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(JSON.stringify({ action, payload }), 'utf8')
    },
  }
  await handler(req, res, { principal: { kind: 'owner' } })
  return { status: res.status, envelope: JSON.parse(res.body) }
}

const routeCalls = []
const routeAgent = { id: 's1' }
const hostRpc = createHostRpc({
  sessionController: {
    async resolveAgent(sessionId) {
      routeCalls.push({ kind: 'resolve', sessionId })
      return { agent: routeAgent }
    },
  },
  commands: {
    async list(agent) {
      routeCalls.push({ kind: 'list', agent })
      return rawCommands
    },
    async execute(agent, line, attachments, signal) {
      routeCalls.push({ kind: 'execute', agent, line, attachments, hasSignal: signal instanceof AbortSignal })
      return { commandId: 'cmd-9', result: { kind: 'success', text: 'ran' } }
    },
  },
  sessionSkillCatalog: {
    async list(request) {
      routeCalls.push({ kind: 'skills', request })
      return { skills: rawSkills }
    },
  },
})

const routeInfo = await callHostRpc(hostRpc, 'info', null)
eq('info advertises the real skill catalog capability', routeInfo.envelope.value.skillsCatalog, true)
eq('info advertises the real command capability', routeInfo.envelope.value.slashCommands, true)

const routeCatalog = await callHostRpc(hostRpc, 'aiSlashCatalog', { sessionId: 's1' })
eq('the RPC route answers a catalog with an ok envelope', routeCatalog.envelope.ok, true)
eq(
  'the RPC catalog carries the Host skills',
  routeCatalog.envelope.value.skills.map((skill) => skill.name),
  ['dsh-doc', 'update-os'],
)
eq(
  'the RPC catalog carries the Host commands',
  routeCatalog.envelope.value.commands.map((command) => command.name),
  ['compact', 'feedback', 'plain', 'plan'],
)
eq(
  'the RPC catalog addressed the exact Session',
  routeCalls.filter((call) => call.kind === 'skills').map((call) => call.request),
  [{ sessionId: 's1' }],
)
eq(
  'the RPC catalog resolved the receiving Agent once',
  routeCalls.filter((call) => call.kind === 'resolve').map((call) => call.sessionId),
  ['s1'],
)

const routeExecute = await callHostRpc(hostRpc, 'aiSlashExecute', { sessionId: 's1', line: '/plan off' })
eq('the RPC route answers an execution with an ok envelope', routeExecute.envelope.ok, true)
eq(
  'the RPC execution exposes the Host acknowledgement',
  { accepted: routeExecute.envelope.value.accepted, name: routeExecute.envelope.value.name },
  { accepted: true, name: 'plan' },
)
const routeExecuteCall = routeCalls.find((call) => call.kind === 'execute')
eq('the RPC execution called commands.execute with the exact Agent', routeExecuteCall.agent, routeAgent)
eq('the RPC execution forwarded the complete line', routeExecuteCall.line, '/plan off')
eq('the RPC execution forwarded no attachments', routeExecuteCall.attachments, [])
ok('the RPC execution forwarded an abort signal', routeExecuteCall.hasSignal === true)

const bareHostRpc = createHostRpc({})
const bareInfo = await callHostRpc(bareHostRpc, 'info', null)
eq(
  'info reports both capabilities missing on a bare Host',
  { skills: bareInfo.envelope.value.skillsCatalog, commands: bareInfo.envelope.value.slashCommands },
  { skills: false, commands: false },
)
const bareCatalog = await callHostRpc(bareHostRpc, 'aiSlashCatalog', { sessionId: 's1' })
ok(
  'a bare Host catalog is blocked, never faked',
  bareCatalog.envelope.value.blocked === true && bareCatalog.envelope.value.ok === false,
)
eq(
  'a bare Host catalog returns no rows',
  { skills: bareCatalog.envelope.value.skills.length, commands: bareCatalog.envelope.value.commands.length },
  { skills: 0, commands: 0 },
)
const bareExecute = await callHostRpc(bareHostRpc, 'aiSlashExecute', { sessionId: 's1', line: '/compact' })
ok('a bare Host execution is blocked, never faked', bareExecute.envelope.value.blocked === true)
const badLineExecute = await callHostRpc(hostRpc, 'aiSlashExecute', { sessionId: 's1', line: 'not a command' })
eq('the RPC rejects a non-command line before the Host', badLineExecute.envelope.value.reason, 'bad-request')

console.log('\ncommands smoke: ' + checks + ' checks passed')
