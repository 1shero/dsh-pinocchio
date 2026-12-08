/**
 * Projection badge smoke test — run with `node test/projection-badges.smoke.mjs`.
 *
 * `normalizeProjectionValues` is a pure function over
 * `conv.projections.values`, so this harness imports it directly (no browser,
 * no React, no Host RPC). The real-shape fixture follows a live Host session
 * probe: title, modelSelection {next,lastUsed}, permissions {currentValue},
 * todos, plan and goal. The test seam used by section 6 is covered unchanged.
 */
import { strict as assert } from 'node:assert'
import { normalizeProjectionValues, projectionBadges, projectionValues } from '../src/ai/projection-badges.js'

let checks = 0
function ok(label, value) {
  checks += 1
  if (!value) throw new Error('FAILED: ' + label)
  console.log('  ok  ' + label)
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
  console.log('  ok  ' + label)
}
const badgeKeys = (result) => result.badges.map((badge) => badge.key)
const badgeTexts = (result) => result.badges.map((badge) => badge.text)
const badgeTitles = (result) => result.badges.map((badge) => badge.title)
const wrap = (values) => ({ projections: { asOfSeq: 1, values } })
const EMPTY = {
  title: '',
  model: '',
  permission: '',
  todos: 0,
  goal: '',
  badges: [],
}

console.log('projection badges smoke\n')

// ---------------------------------------------------------------------------
// Missing / malformed baseline
// ---------------------------------------------------------------------------
console.log('missing fields')

eq(normalizeProjectionValues(null), EMPTY, 'null values normalize to an empty header')
eq(normalizeProjectionValues(undefined), EMPTY, 'undefined values normalize to an empty header')
eq(normalizeProjectionValues('title'), EMPTY, 'a scalar values payload never throws')
eq(normalizeProjectionValues([]), EMPTY, 'an array values payload never throws')
eq(normalizeProjectionValues({}), EMPTY, 'an empty values object yields no badges')
eq(projectionBadges({}), EMPTY, 'a conversation without projections yields no badges')
eq(projectionBadges(null), EMPTY, 'a null conversation yields no badges')
eq(projectionValues(null), null, 'null conversation has no projection values')
eq(projectionValues({}), null, 'missing projections have no values')
eq(projectionValues({ projections: null }), null, 'null projections have no values')
eq(projectionValues({ projections: {} }), null, 'projection baseline without values is null')
eq(projectionValues({ projections: { values: null } }), null, 'null values are not a baseline')
eq(projectionValues({ projections: { values: [] } }), null, 'array values are not a baseline')

const rawValues = { title: '原始标题', goal: '目标' }
const rawConv = wrap(rawValues)
eq(projectionValues(rawConv), rawValues, 'projectionValues returns the raw values object')
ok('projectionValues keeps identity (no copy)', projectionValues(rawConv) === rawValues)
eq(projectionBadges(rawConv), normalizeProjectionValues(rawValues), 'the column helper extracts then normalizes')

// ---------------------------------------------------------------------------
// Title aliases (session title only, never a badge)
// ---------------------------------------------------------------------------
console.log('title aliases')

eq(normalizeProjectionValues({ title: '投影标题' }).title, '投影标题', 'title is used directly')
eq(normalizeProjectionValues({ sessionTitle: '会话标题' }).title, '会话标题', 'sessionTitle is a fallback alias')
eq(normalizeProjectionValues({ 'session/title': '斜杠标题' }).title, '斜杠标题', 'session/title accepts a string')
eq(
  normalizeProjectionValues({ 'session/title': { title: '对象标题' } }).title,
  '对象标题',
  'session/title accepts {title}',
)
eq(
  normalizeProjectionValues({ sessionListMetadata: { title: '列表标题' } }).title,
  '列表标题',
  'sessionListMetadata.title is a last-resort alias',
)
eq(
  normalizeProjectionValues({ title: '一级', sessionTitle: '二级', 'session/title': '三级' }).title,
  '一级',
  'title wins over the fallback aliases',
)
eq(
  normalizeProjectionValues({ title: '   ', sessionTitle: '二级' }).title,
  '二级',
  'a whitespace-only title falls through to the next alias',
)
eq(normalizeProjectionValues({ title: '   ' }).title, '', 'a whitespace-only title stays hidden')
eq(badgeKeys(normalizeProjectionValues({ title: '只是标题' })), [], 'the session title does not emit a business badge')
eq(
  badgeKeys(normalizeProjectionValues({ 'session/title': { title: '对象标题' } })),
  [],
  'an object title does not emit a badge',
)

// ---------------------------------------------------------------------------
// Model: flat string, test-seam object, real modelSelection entries
// ---------------------------------------------------------------------------
console.log('model')

eq(normalizeProjectionValues({ model: 'deepseek-chat' }).model, 'deepseek-chat', 'a model string is shown')
eq(
  normalizeProjectionValues({ model: { name: 'deepseek-projection' } }).model,
  'deepseek-projection',
  'the injected {name} model keeps its exact badge text',
)
eq(normalizeProjectionValues({ model: { label: '标签模型' } }).model, '标签模型', 'a model label object is shown')
eq(
  normalizeProjectionValues({ model: { provider: 'local', model: 'qwen' } }).model,
  'local/qwen',
  'a direct model object joins provider and model',
)
eq(
  normalizeProjectionValues({ 'session/model': 'legacy-model' }).model,
  'legacy-model',
  'session/model is a fallback alias',
)

const modelSelection = {
  next: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' },
  lastUsed: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'low' },
}
eq(
  normalizeProjectionValues({ modelSelection }).model,
  'deepseek/deepseek-reasoner (high)',
  'modelSelection.next wins and carries provider/model/effort',
)
eq(
  normalizeProjectionValues({ modelSelection: { next: null, lastUsed: modelSelection.lastUsed } }).model,
  'deepseek/deepseek-chat (low)',
  'modelSelection.lastUsed is the fallback',
)
eq(
  normalizeProjectionValues({ modelSelection: { next: {}, lastUsed: { provider: 'p', model: 'm' } } }).model,
  'p/m',
  'an empty next entry falls through to lastUsed',
)
eq(
  normalizeProjectionValues({ modelSelection: { next: { provider: 'p', model: 'm' } } }).model,
  'p/m',
  'effort is omitted when the projection has none',
)
eq(
  normalizeProjectionValues({ modelSelection: 'deepseek-chat' }).model,
  'deepseek-chat',
  'modelSelection also accepts a string',
)
eq(normalizeProjectionValues({ model: {} }).model, '', 'an empty model object is hidden')
eq(normalizeProjectionValues({ model: { name: '   ' } }).model, '', 'a whitespace-only model name is hidden')
eq(
  normalizeProjectionValues({ modelSelection: { next: {}, lastUsed: null } }).model,
  '',
  'empty selection entries produce no model',
)

const duplicateModel = normalizeProjectionValues({
  modelSelection: { next: { provider: 'p', model: 'next' } },
  model: 'fallback',
  'session/model': 'legacy',
})
eq(duplicateModel.model, 'p/next', 'the first model source wins over duplicate aliases')
eq(badgeKeys(duplicateModel), ['model'], 'duplicate model aliases emit one badge')
eq(badgeTitles(duplicateModel), ['模型'], 'the model badge keeps its Chinese title')
eq(badgeTexts(duplicateModel), ['p/next'], 'the model badge text matches the normalized model')

// ---------------------------------------------------------------------------
// Permission
// ---------------------------------------------------------------------------
console.log('permission')

eq(
  normalizeProjectionValues({ permissions: { currentValue: 'danger-full-access' } }).permission,
  'danger-full-access',
  'real permissions.currentValue is shown',
)
eq(normalizeProjectionValues({ permission: 'ask' }).permission, 'ask', 'the injected permission string is unchanged')
eq(
  normalizeProjectionValues({ permissions: { currentValue: 'danger-full-access' }, permission: 'ask' }).permission,
  'danger-full-access',
  'permissions.currentValue wins over the flat alias',
)
eq(
  normalizeProjectionValues({ permission: { label: '完全权限' } }).permission,
  '完全权限',
  'a permission label object is shown',
)
eq(
  normalizeProjectionValues({ permissions: {}, permission: 'ask' }).permission,
  'ask',
  'an empty permissions object falls back to the flat alias',
)
eq(
  normalizeProjectionValues({ permissionPreset: 'read-only' }).permission,
  'read-only',
  'permissionPreset is a fallback alias',
)
eq(normalizeProjectionValues({ permission: '   ' }).permission, '', 'a whitespace-only permission is hidden')
eq(normalizeProjectionValues({ permissions: {} }).permission, '', 'an empty permissions object is hidden')
const duplicatePermission = normalizeProjectionValues({
  permissions: { currentValue: 'ask' },
  permission: 'ask',
  permissionPreset: 'read-only',
})
eq(duplicatePermission.permission, 'ask', 'permission aliases normalize to one value')
eq(badgeKeys(duplicatePermission), ['permission'], 'duplicate permission aliases emit one badge')
eq(badgeTitles(duplicatePermission), ['权限'], 'the permission badge keeps its Chinese title')

// ---------------------------------------------------------------------------
// TODOs: only task arrays; no fake TODO from plan state or turnOutline
// ---------------------------------------------------------------------------
console.log('todos')

const injectedTodos = normalizeProjectionValues({ todos: [{ text: '一' }, { text: '二' }] })
eq(injectedTodos.todos, 2, 'the injected todos array counts its entries')
eq(badgeTexts(injectedTodos), ['TODO 2'], 'todos render as the familiar TODO count')
eq(badgeKeys(injectedTodos), ['todos'], 'the todo badge has a stable key')
eq(badgeTitles(injectedTodos), ['待办'], 'the todo badge keeps its Chinese title')
eq(normalizeProjectionValues({ todos: ['a', 'b', 'c'] }).todos, 3, 'string todo entries are counted')
eq(
  normalizeProjectionValues({ todos: null, plan: { tasks: [{ content: 'a' }, { content: 'b' }, { content: 'c' }] } })
    .todos,
  3,
  'plan.tasks is the fallback task array',
)
eq(
  normalizeProjectionValues({ todos: [{ text: 'only' }], plan: { tasks: [{}, {}, {}, {}] } }).todos,
  1,
  'a non-empty todos array wins over plan.tasks',
)
eq(
  normalizeProjectionValues({ todos: [], plan: { tasks: [{ content: 'a' }, { content: 'b' }] } }).todos,
  2,
  'empty todos fall through to plan.tasks',
)
eq(
  normalizeProjectionValues({ todos: null, plan: { active: [1, 2], pending: [3] } }).todos,
  0,
  'plan active/pending state is not a task list',
)
eq(
  normalizeProjectionValues({ turnOutline: [{ text: 'outline one' }, { text: 'outline two' }] }).todos,
  0,
  'turnOutline can never fabricate a TODO',
)
eq(normalizeProjectionValues({ todos: '2' }).todos, 0, 'a string todos value is not a task array')
eq(
  normalizeProjectionValues({ todos: { items: [{ text: 'a' }] } }).todos,
  0,
  'an object todos value is not a task array',
)
eq(normalizeProjectionValues({ plan: { tasks: { length: 2 } } }).todos, 0, 'an object plan.tasks is not a task array')
eq(normalizeProjectionValues({ todos: [] }).todos, 0, 'an empty todos array is hidden')
eq(normalizeProjectionValues({ plan: { tasks: [] } }).todos, 0, 'an empty plan.tasks array is hidden')
eq(normalizeProjectionValues({ todos: [null, '   ', {}] }).todos, 0, 'empty todo entries never create a TODO badge')
eq(
  normalizeProjectionValues({ todos: [null, { text: 'real' }, {}] }).todos,
  1,
  'only content-bearing todo entries are counted',
)
eq(normalizeProjectionValues({ todos: [null] }).badges, [], 'an all-empty todo list emits no badge')

// ---------------------------------------------------------------------------
// Goal: string/non-empty only
// ---------------------------------------------------------------------------
console.log('goal')

eq(normalizeProjectionValues({ goal: '完成投影' }).goal, '完成投影', 'a goal string is shown')
eq(normalizeProjectionValues({ goal: '  完成投影  ' }).goal, '完成投影', 'the goal is trimmed')
eq(
  normalizeProjectionValues({ goal: '完成投影' }).badges,
  [{ key: 'goal', title: '目标', text: '完成投影' }],
  'the goal badge keeps its title and text',
)
eq(normalizeProjectionValues({ 'session/goal': '旧目标' }).goal, '旧目标', 'session/goal is a fallback alias')
eq(normalizeProjectionValues({ goal: null }).goal, '', 'null goal is hidden')
eq(normalizeProjectionValues({ goal: '' }).goal, '', 'empty goal is hidden')
eq(normalizeProjectionValues({ goal: '   ' }).goal, '', 'whitespace-only goal is hidden')
eq(normalizeProjectionValues({ goal: { text: '对象目标' } }).goal, '', 'an object goal is not guessed')
eq(normalizeProjectionValues({ goal: 42 }).goal, '', 'a numeric goal is not a string projection')
eq(badgeKeys(normalizeProjectionValues({ goal: null })), [], 'a null goal emits no badge')

// ---------------------------------------------------------------------------
// Section 6 injection shape is preserved byte-for-byte
// ---------------------------------------------------------------------------
console.log('section 6 injection shape')

const injectedValues = {
  title: '投影会话标题',
  model: { name: 'deepseek-projection' },
  permission: 'ask',
  todos: [{ text: '一' }, { text: '二' }],
  goal: '完成投影',
}
const injected = normalizeProjectionValues(injectedValues)
eq(injected.title, '投影会话标题', 'section 6 title is preserved')
eq(injected.model, 'deepseek-projection', 'section 6 model is preserved')
eq(injected.permission, 'ask', 'section 6 permission is preserved')
eq(injected.todos, 2, 'section 6 todo count is preserved')
eq(injected.goal, '完成投影', 'section 6 goal is preserved')
eq(
  injected.badges,
  [
    { key: 'model', title: '模型', text: 'deepseek-projection' },
    { key: 'permission', title: '权限', text: 'ask' },
    { key: 'todos', title: '待办', text: 'TODO 2' },
    { key: 'goal', title: '目标', text: '完成投影' },
  ],
  'section 6 renders the same four badges in the same order',
)
eq(projectionBadges(wrap(injectedValues)), injected, 'the column entry point reproduces the section 6 shape')

// ---------------------------------------------------------------------------
// Real Host projection fixture (probed live)
// ---------------------------------------------------------------------------
console.log('real projection shape')

const realValues = {
  title: 'AI文件管理器插件框架讨论 (3)',
  modelSelection: {
    lastUsed: { provider: 'deepseek', model: 'deepseek-chat', reasoningEffort: 'medium' },
    next: { provider: 'deepseek', model: 'deepseek-reasoner', reasoningEffort: 'high' },
  },
  permissions: { currentValue: 'danger-full-access' },
  todos: null,
  plan: { active: [], pending: [] },
  goal: null,
  workingDirectory: 'D:\\workspace',
  sessionStats: { turns: 8, messages: 42 },
  tokenUsage: { input: 1000, output: 200 },
  contextPressure: 0.25,
  contextBreakdown: { system: 100, tools: 50 },
  turnOutline: [{ text: 'first turn' }, { text: 'second turn' }],
  userQuestions: { active: [], settled: [] },
  inbox: [],
  agentPreset: 'default',
  imageLimits: { maxCount: 4 },
  conversationContinuation: { available: false },
  sessionListMetadata: { title: 'AI文件管理器插件框架讨论 (3)' },
}
const real = normalizeProjectionValues(realValues)
eq(real.title, 'AI文件管理器插件框架讨论 (3)', 'real title is mapped')
eq(real.model, 'deepseek/deepseek-reasoner (high)', 'real modelSelection.next is mapped')
eq(real.permission, 'danger-full-access', 'real permissions.currentValue is mapped')
eq(real.todos, 0, 'a null todos projection yields no TODO')
eq(real.goal, '', 'a null goal projection yields no goal')
eq(badgeKeys(real), ['model', 'permission'], 'only projected fields produce real badges')
eq(badgeTexts(real), ['deepseek/deepseek-reasoner (high)', 'danger-full-access'], 'real badge text is readable')
eq(real.badges.length, 2, 'turnOutline and plan state do not add badges')

// ---------------------------------------------------------------------------
// Duplicates / purity
// ---------------------------------------------------------------------------
console.log('duplicates and purity')

const full = normalizeProjectionValues({
  title: '标题',
  sessionTitle: '标题别名',
  modelSelection: { next: { provider: 'p', model: 'm' } },
  model: 'duplicate model',
  permissions: { currentValue: 'ask' },
  permission: 'duplicate permission',
  todos: [{ text: '一' }],
  plan: { tasks: [{ content: 'x' }, { content: 'y' }] },
  goal: '目标',
  turnOutline: [{ text: 'ignored' }],
})
eq(full.badges.length, 4, 'one badge per projection category, never duplicates')
eq(new Set(badgeKeys(full)).size, full.badges.length, 'badge keys are unique')
eq(badgeKeys(full), ['model', 'permission', 'todos', 'goal'], 'badge keys keep model/permission/todos/goal order')
eq(badgeTexts(full), ['p/m', 'ask', 'TODO 1', '目标'], 'duplicate aliases keep the first real value')
eq(full.title, '标题', 'a duplicate title alias keeps the first value')

const purityInput = {
  title: '纯净',
  modelSelection: { next: { provider: 'p', model: 'm', reasoningEffort: 'high' } },
  permissions: { currentValue: 'ask' },
  todos: [{ text: '一' }],
  goal: '目标',
}
const puritySnapshot = JSON.stringify(purityInput)
const first = normalizeProjectionValues(purityInput)
normalizeProjectionValues(purityInput)
eq(JSON.stringify(purityInput), puritySnapshot, 'normalization never mutates the projection values')
eq(normalizeProjectionValues(purityInput), first, 'normalization is deterministic for the same input')
ok('badge arrays are new objects per call', normalizeProjectionValues(purityInput).badges !== first.badges)

console.log('\nprojection badges smoke: ' + checks + ' checks passed')
