/**
 * AI pure-helper unit test — run with
 * `node test/ai-modules.pure.unit.mjs`.
 *
 * Direct module tests for the pure helpers that do not own composer state:
 *
 * - `src/ai/interactive.js`: outcome validation, approval/result mapping,
 *   legacy answer reshaping, question draft transitions and the exact answer
 *   batch the card submits;
 * - `src/ai/process-summary.js`: category/detail derivation, live/closed
 *   titles, the 150ms hold and duration formatting;
 * - `src/ai/drafts.js`: reference/draft normalization, key precedence,
 *   storage round trips, version gates and prune ordering;
 * - `src/ai/mentions.js`: caret token parsing, candidate ranking/limits,
 *   insertion and menu state normalization;
 * - `src/ai/commands.js`: slash token parsing, catalog normalization, ranking,
 *   insertion/consume plans, typed-line resolution and Host reply shapes.
 *
 * No browser, React, network, real clock or composer state machine is used.
 */
import { strict as assert } from 'node:assert'
import {
  ALWAYS_ALLOW_REASON,
  APPROVAL_DECISIONS,
  APPROVAL_RESULTS,
  OUTCOME_KINDS,
  approvalOutcome,
  buildQuestionAnswers,
  createQuestionDraft,
  legacyAnswerBatch,
  normalizeAnswers,
  normalizeOutcome,
  questionCardOutcome,
  questionOutcome,
  setQuestionCustom,
  toggleQuestionOption,
} from '../src/ai/interactive.js'
import {
  PROCESS_TITLE_MINIMUM_MS,
  formatRunDuration,
  planTitleChange,
  processActivity,
  processCategory,
  processCategoryLabel,
  processLiveTitle,
  processTitle,
  runningTailLabel,
} from '../src/ai/process-summary.js'
import {
  DRAFT_STORAGE_PREFIX,
  DRAFT_VERSION,
  LEGACY_FOLDER_DRAFT_PREFIX,
  MAX_DRAFTS,
  NEW_SESSION_DRAFT_PREFIX,
  createDrafts,
  draftKey,
  draftSnapshot,
  isBlankDraft,
  mergeDraftReferences,
  normalizeDraft,
  normalizeReferences,
  sameDraft,
  windowDraftKey,
} from '../src/ai/drafts.js'
import {
  MENTION_LIMIT,
  insertMention,
  mentionCandidates,
  mentionKeyAction,
  mentionRank,
  mentionTokenAt,
  moveMentionIndex,
  normalizeMentionEntries,
  normalizeMentionState,
  sameMentionState,
} from '../src/ai/mentions.js'
import {
  SLASH_LIMIT,
  SLASH_RETRY_MS,
  commandLineAt,
  consumeSlashSpan,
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

console.log('ai pure modules unit\n')

/* ------------------------------------------------------------------ */
/* interactive: outcome vocabulary                                     */
/* ------------------------------------------------------------------ */

eq(OUTCOME_KINDS, ['result', 'next', 'rejected'], 'the outcome kinds are the Host vocabulary')
eq(APPROVAL_DECISIONS, ['allowed-once', 'rejected', 'next'], 'approval decisions are one-shot')
eq(APPROVAL_RESULTS, ['allowed-once', 'rejected', 'cancelled', 'unavailable'], 'approval result values are pinned')
ok(
  'the always-allow refusal has a human reason',
  typeof ALWAYS_ALLOW_REASON === 'string' && ALWAYS_ALLOW_REASON.length > 0,
)

eq(normalizeOutcome(null).code, 'INVALID_OUTCOME', 'a null outcome is invalid')
eq(normalizeOutcome([]).code, 'INVALID_OUTCOME', 'an array outcome is invalid')
eq(normalizeOutcome('next').code, 'INVALID_OUTCOME', 'a string outcome is invalid')
eq(normalizeOutcome({}).code, 'INVALID_OUTCOME_KIND', 'a missing kind is invalid')
eq(normalizeOutcome({ kind: 'unknown' }).code, 'INVALID_OUTCOME_KIND', 'an unknown kind is invalid')
eq(normalizeOutcome({ kind: 'RESULT' }).code, 'INVALID_OUTCOME_KIND', 'kinds are case-sensitive')
eq(normalizeOutcome({ kind: ' next ' }), { ok: true, outcome: { kind: 'next' } }, 'kind whitespace is trimmed')
eq(normalizeOutcome({ kind: 'next', value: 'x' }).code, 'INVALID_OUTCOME', 'next may only carry kind')
eq(normalizeOutcome({ kind: 'result' }).code, 'INVALID_OUTCOME', 'result requires an explicit value key')
eq(normalizeOutcome({ kind: 'result', value: 1, extra: 1 }).code, 'INVALID_OUTCOME', 'result may not carry extra keys')
eq(
  normalizeOutcome({ kind: 'result', value: undefined }).code,
  'INVALID_OUTCOME',
  'an explicit undefined result value is refused',
)
eq(
  normalizeOutcome({ kind: 'result', value: null }),
  { ok: true, outcome: { kind: 'result', value: null } },
  'a null result value stays legal',
)
eq(
  normalizeOutcome({ kind: 'result', value: 1 }),
  { ok: true, outcome: { kind: 'result', value: 1 } },
  'a scalar result value is kept',
)
const clonedResult = normalizeOutcome({ kind: 'result', value: { nested: ['a'] } })
eq(clonedResult.outcome.value, { nested: ['a'] }, 'an object result value is kept')
eq(
  (() => {
    const input = { kind: 'result', value: { nested: ['a'] } }
    const normalized = normalizeOutcome(input)
    input.value.nested.push('b')
    return normalized.outcome.value.nested
  })(),
  ['a'],
  'an object result value is cloned, not shared',
)

for (const value of [
  'always-allow',
  'ALLOWED-ALWAYS',
  'always',
  { decision: 'always-allow' },
  { outcome: { kind: 'always' } },
  { result: { kind: 'allowed-always' } },
]) {
  const blocked = normalizeOutcome({ kind: 'result', value })
  eq(
    [blocked.ok, blocked.status, blocked.code],
    [false, 'blocked', 'ALWAYS_ALLOW_UNSUPPORTED'],
    'always-allow is refused: ' + JSON.stringify(value),
  )
}
eq(
  normalizeOutcome({ kind: 'result', value: { decision: 'allowed-once' } }).ok,
  true,
  'a non-always-allow decision object passes through',
)

eq(normalizeOutcome({ kind: 'rejected' }).code, 'INVALID_REJECTION', 'rejected requires an error')
eq(normalizeOutcome({ kind: 'rejected', error: 'x' }).code, 'INVALID_REJECTION', 'rejected.error must be an object')
eq(
  normalizeOutcome({ kind: 'rejected', error: { message: 'x', unknown: 1 } }).code,
  'INVALID_REJECTION',
  'rejected.error may not carry unknown fields',
)
eq(normalizeOutcome({ kind: 'rejected', error: {} }).code, 'INVALID_REJECTION', 'rejected.error.message is required')
eq(
  normalizeOutcome({ kind: 'rejected', error: { message: '  ', code: 'C' } }).code,
  'INVALID_REJECTION',
  'a blank rejection message is invalid',
)
eq(
  normalizeOutcome({ kind: 'rejected', error: { name: '  ', message: '  boom  ', code: '  C  ' } }),
  { ok: true, outcome: { kind: 'rejected', error: { name: 'Error', message: 'boom', code: 'C' } } },
  'a rejection defaults its name and trims its message/code',
)
eq(
  normalizeOutcome({ kind: 'rejected', error: { message: 'x', details: [1, { a: 2 }] } }).outcome.error.details,
  [1, { a: 2 }],
  'array rejection details are kept',
)
eq(
  normalizeOutcome({ kind: 'rejected', error: { message: 'x', details: 'not-json' } }).code,
  'INVALID_REJECTION',
  'scalar rejection details are invalid',
)
eq(
  normalizeOutcome({ kind: 'rejected', error: { message: 'x', details: null } }).code,
  'INVALID_REJECTION',
  'null rejection details are invalid',
)

/* ------------------------------------------------------------------ */
/* interactive: approval mapping and legacy reshape                    */
/* ------------------------------------------------------------------ */

eq(approvalOutcome('next'), { ok: true, outcome: { kind: 'next' } }, 'next delegates')
eq(approvalOutcome('delegate'), { ok: true, outcome: { kind: 'next' } }, 'delegate aliases next')
eq(
  approvalOutcome(' allowed-once '),
  { ok: true, outcome: { kind: 'result', value: 'allowed-once' } },
  'allowed-once is trimmed',
)
eq(
  approvalOutcome('rejected'),
  { ok: true, outcome: { kind: 'result', value: 'rejected' } },
  'rejected is a result value',
)
eq(approvalOutcome('always-allow').code, 'ALWAYS_ALLOW_UNSUPPORTED', 'always-allow is blocked, not granted')
eq(approvalOutcome('ALLOWED-ALWAYS').code, 'ALWAYS_ALLOW_UNSUPPORTED', 'always-allow matching is case-insensitive')
eq(approvalOutcome('always').code, 'ALWAYS_ALLOW_UNSUPPORTED', 'the short always alias is blocked')
eq(approvalOutcome('cancelled').code, 'INVALID_APPROVAL_DECISION', 'cancelled is not a card decision')
eq(approvalOutcome('unavailable').code, 'INVALID_APPROVAL_DECISION', 'unavailable is not a card decision')
eq(approvalOutcome(null).code, 'INVALID_APPROVAL_DECISION', 'a null decision is invalid')
eq(approvalOutcome(5).code, 'INVALID_APPROVAL_DECISION', 'a numeric decision is invalid')
eq(
  approvalOutcome({ kind: 'next' }),
  { ok: true, outcome: { kind: 'next' } },
  'an object decision is normalized as an outcome',
)
eq(
  approvalOutcome({ kind: 'result', value: 'always-allow' }).code,
  'ALWAYS_ALLOW_UNSUPPORTED',
  'an object result still refuses always-allow',
)

eq(legacyAnswerBatch(null), [], 'a missing legacy payload is empty')
eq(legacyAnswerBatch('x'), [], 'a string legacy payload is empty')
eq(legacyAnswerBatch([]), [], 'an empty answers array is returned')
const answersArray = [{ id: 'q1', selected: ['a'] }]
ok('an answers array keeps its identity', legacyAnswerBatch(answersArray) === answersArray)
const wrappedAnswers = { answers: answersArray }
ok('a {answers} batch keeps its array identity', legacyAnswerBatch(wrappedAnswers) === answersArray)
eq(
  legacyAnswerBatch({ q1: ['a', 'b'], q2: 'c', q3: 5 }),
  [
    { id: 'q1', selected: ['a', 'b'] },
    { id: 'q2', selected: ['c'] },
    { id: 'q3', selected: ['5'] },
  ],
  'the legacy question-id map is reshaped',
)
eq(legacyAnswerBatch({ answers: 'x' }), [], 'a malformed {answers} wrapper is not reshaped into a question-id map')
eq(legacyAnswerBatch({ answers: 5 }), [], 'a non-array canonical answers value is refused')
eq(legacyAnswerBatch({ answers: null }), [], 'a null canonical answers value is refused')
eq(
  legacyAnswerBatch({ q1: ['a'], q2: ['b', 'c'] }),
  [
    { id: 'q1', selected: ['a'] },
    { id: 'q2', selected: ['b', 'c'] },
  ],
  'a plain map of answer-value arrays is reshaped',
)
eq(legacyAnswerBatch({ q1: null }), [], 'a null legacy map value refuses the whole payload')
eq(legacyAnswerBatch({ q1: {} }), [], 'an object legacy map value refuses the whole payload')
eq(
  normalizeAnswers(legacyAnswerBatch({ answers: 'x' })).code,
  'BAD_ANSWERS',
  'a malformed {answers} wrapper yields nothing to normalize',
)

/* ------------------------------------------------------------------ */
/* interactive: question answers                                       */
/* ------------------------------------------------------------------ */

eq(normalizeAnswers('x').code, 'BAD_ANSWERS', 'a non-array answers payload is invalid')
eq(normalizeAnswers([]).code, 'BAD_ANSWERS', 'an empty answers array is invalid')
eq(normalizeAnswers([null]).code, 'BAD_ANSWERS', 'a non-object answer is invalid')
eq(normalizeAnswers([{ id: 'q', selected: [] }]).ok, true, 'an empty selection is a legal answer')
eq(normalizeAnswers([{ id: 'q', selected: [], extra: 1 }]).code, 'BAD_ANSWERS', 'an answer may not carry extra keys')
eq(normalizeAnswers([{ id: '  ', selected: [] }]).code, 'BAD_ANSWERS', 'a blank answer id is invalid')
eq(normalizeAnswers([{ selected: [] }]).code, 'BAD_ANSWERS', 'a missing answer id is invalid')
eq(
  normalizeAnswers([
    { id: 'q', selected: [] },
    { id: 'q', selected: [] },
  ]).code,
  'BAD_ANSWERS',
  'duplicate answer ids are invalid',
)
eq(normalizeAnswers([{ id: 'q' }]).code, 'BAD_ANSWERS', 'a missing selected list is invalid')
eq(normalizeAnswers([{ id: 'q', selected: 'a' }]).code, 'BAD_ANSWERS', 'a non-array selection is invalid')
eq(normalizeAnswers([{ id: 'q', selected: ['a', 5] }]).code, 'BAD_ANSWERS', 'a non-string selection is invalid')
eq(normalizeAnswers([{ id: 'q', selected: ['  '] }]).code, 'BAD_ANSWERS', 'a blank selection is invalid')
eq(
  normalizeAnswers([{ id: 'q', selected: ['a', ' a '] }]).code,
  'BAD_ANSWERS',
  'selections are deduplicated after trimming',
)
eq(normalizeAnswers([{ id: 'q', selected: [], custom: 5 }]).code, 'BAD_ANSWERS', 'non-string custom text is invalid')
eq(
  normalizeAnswers([{ id: 'q', selected: [], custom: undefined }]).code,
  'BAD_ANSWERS',
  'an explicit undefined custom text is invalid',
)
eq(
  normalizeAnswers({ answers: [{ id: ' q ', selected: [' a ', 'b'], custom: '  free  ' }] }),
  { ok: true, answers: [{ id: 'q', selected: ['a', 'b'], custom: 'free' }] },
  'an answers batch is trimmed and normalized',
)
eq(
  normalizeAnswers([{ id: 'q', selected: [], custom: '   ' }]).answers[0],
  { id: 'q', selected: [] },
  'blank custom text is omitted',
)

eq(questionOutcome('next'), { ok: true, outcome: { kind: 'next' } }, 'question next delegates')
eq(questionOutcome({ kind: 'next' }), { ok: true, outcome: { kind: 'next' } }, 'a next outcome is accepted')
eq(
  questionOutcome({ kind: 'result', value: { answers: [{ id: 'q', selected: [] }] } }),
  { ok: true, outcome: { kind: 'result', value: { answers: [{ id: 'q', selected: [] }] } } },
  'a canonical result outcome is revalidated and kept',
)
eq(questionOutcome({ kind: 'result', value: {} }).code, 'BAD_QUESTION_RESULT', 'a result without answers is invalid')
eq(
  questionOutcome({ kind: 'result', value: { answers: [{ id: 'q', selected: [] }], extra: 1 } }).code,
  'BAD_QUESTION_RESULT',
  'a question result value may not carry extra keys',
)
eq(
  questionOutcome({ kind: 'result', value: { answers: [] } }).code,
  'BAD_ANSWERS',
  'an empty question answer batch stays invalid',
)
eq(questionOutcome({ kind: 'result', value: 'x' }).code, 'BAD_QUESTION_RESULT', 'a scalar result value is invalid')
eq(
  questionOutcome({ kind: 'rejected', error: { message: 'x' } }),
  { ok: true, outcome: { kind: 'rejected', error: { name: 'Error', message: 'x' } } },
  'a rejected outcome passes through the normalizer',
)
eq(
  questionOutcome([{ id: 'q', selected: ['a'] }]),
  { ok: true, outcome: { kind: 'result', value: { answers: [{ id: 'q', selected: ['a'] }] } } },
  'a bare answers array is wrapped in a result',
)
eq(questionOutcome({}).code, 'BAD_ANSWERS', 'an empty object is not an outcome or an answer list')

/* ------------------------------------------------------------------ */
/* interactive: question draft transitions                             */
/* ------------------------------------------------------------------ */

const draft = createQuestionDraft([
  { id: 'q1', options: [{ label: 'a' }, { label: 'b' }], multiSelect: true },
  { id: 'q2', options: ['x', 'y'] },
  { id: 'q1' },
  { id: '  ' },
  null,
  { id: '__proto__', options: [] },
])
eq(Object.keys(draft), ['q1', 'q2', '__proto__'], 'the draft keeps unique ids, including __proto__')
eq(draft.q1, { selected: [], custom: '' }, 'a multi-select draft starts empty')
ok(
  '__proto__ stays a plain own data property',
  Object.hasOwn(draft, '__proto__') && Object.getPrototypeOf(draft) === Object.prototype,
)
eq(createQuestionDraft('x'), {}, 'a non-array draft input is empty')
eq(createQuestionDraft({ questions: [{ id: 'q' }] }).q, { selected: [], custom: '' }, 'a {questions} input is accepted')

const multiDraft = createQuestionDraft([{ id: 'q' }])
const multiQuestion = { id: 'q', multiSelect: true, options: [{ label: 'a' }, { value: 'b' }] }
const afterA = toggleQuestionOption(multiDraft, multiQuestion, 'a')
const afterB = toggleQuestionOption(afterA, multiQuestion, 'b')
eq(afterB.q.selected, ['a', 'b'], 'multi-select selection order is preserved')
eq(toggleQuestionOption(afterB, multiQuestion, 'a').q.selected, ['b'], 'multi-select toggles a selected label off')
eq(
  toggleQuestionOption(afterB, multiQuestion, ' b ').q.selected,
  ['a'],
  'a padded option label matches the trimmed option',
)
eq(toggleQuestionOption(afterB, multiQuestion, 'nope'), afterB, 'an unknown option is ignored')
eq(toggleQuestionOption(multiDraft, multiQuestion, 'a').q.custom, '', 'toggling keeps custom text')
eq(toggleQuestionOption(null, multiQuestion, 'a'), {}, 'a null draft degrades to an empty draft')
eq(toggleQuestionOption(multiDraft, null, 'a'), multiDraft, 'a null question is ignored')
eq(toggleQuestionOption(multiDraft, { id: 'other' }, 'a'), multiDraft, 'a question not in the draft is ignored')

const singleDraft = createQuestionDraft([{ id: 'q', options: ['x', 'y'] }])
const singleX = toggleQuestionOption(singleDraft, { id: 'q', options: ['x', 'y'] }, 'x')
eq(singleX.q.selected, ['x'], 'single-select replaces the selection')
eq(
  toggleQuestionOption(singleX, { id: 'q', options: ['x', 'y'] }, 'x').q.selected,
  [],
  'clicking the active single option clears it',
)
eq(
  toggleQuestionOption(singleX, { id: 'q', options: ['x', 'y'] }, 'y').q.selected,
  ['y'],
  'single-select replaces with another label',
)

const customBase = setQuestionCustom(createQuestionDraft([{ id: 'q' }]), 'q', ' typed ')
eq(customBase.q, { selected: [], custom: ' typed ' }, 'custom text is kept raw while typing')
ok('setting the same custom text keeps the same draft', setQuestionCustom(customBase, 'q', ' typed ') === customBase)
eq(setQuestionCustom(customBase, 'q', 'new').q.custom, 'new', 'custom text updates')
eq(setQuestionCustom(customBase, 'q', null).q.custom, '', 'null custom text becomes empty')
eq(setQuestionCustom(customBase, 'q', 5).q.custom, '5', 'non-string custom text is stringified')
ok('a missing question id keeps the same draft', setQuestionCustom(customBase, 'other', 'x') === customBase)
eq(setQuestionCustom(null, 'q', 'x'), {}, 'a null draft degrades to an empty draft')

const questions = [
  { id: 'q1', options: [{ label: 'a' }, { label: 'b' }], multiSelect: true },
  { id: 'q2', options: ['x', 'y'] },
]
eq(buildQuestionAnswers([], {}).code, 'NO_QUESTIONS', 'no questions is invalid')
eq(buildQuestionAnswers(null, {}).code, 'NO_QUESTIONS', 'a missing question list is invalid')
eq(buildQuestionAnswers([null], {}).code, 'BAD_QUESTION', 'a non-object question is invalid')
eq(buildQuestionAnswers([{ options: [] }], {}).code, 'BAD_QUESTION', 'a question without an id is invalid')
eq(
  buildQuestionAnswers([{ id: 'q' }, { id: 'q' }], {}).code,
  'DUPLICATE_QUESTION_ID',
  'duplicate question ids are invalid',
)
eq(
  buildQuestionAnswers([{ id: 'q', options: [] }], { q: { selected: 'x', custom: '' } }).code,
  'BAD_SELECTION',
  'a non-array draft selection is invalid',
)
eq(
  buildQuestionAnswers([{ id: 'q', options: [] }], { q: { selected: [], custom: 5 } }).code,
  'BAD_CUSTOM_TEXT',
  'a non-string draft custom text is invalid',
)
eq(
  buildQuestionAnswers([{ id: 'q', options: ['a'] }], { q: { selected: [5] } }).code,
  'BAD_SELECTION',
  'a non-string selected label is invalid',
)
eq(
  buildQuestionAnswers([{ id: 'q', options: ['a'] }], { q: { selected: ['  '] } }).code,
  'BAD_SELECTION',
  'a blank selected label is invalid',
)
eq(
  buildQuestionAnswers([{ id: 'q', options: ['a'] }], { q: { selected: ['a', ' a '] } }).code,
  'DUPLICATE_SELECTION',
  'a duplicate trimmed selection is invalid',
)
eq(
  buildQuestionAnswers([{ id: 'q', options: ['a'] }], { q: { selected: ['b'] } }).code,
  'UNKNOWN_OPTION_VALUE',
  'a selection outside the options is invalid',
)
eq(
  buildQuestionAnswers([{ id: 'q', options: ['a', 'b'] }], { q: { selected: ['a', 'b'] } }).code,
  'SINGLE_SELECT_CONFLICT',
  'a single-select question accepts at most one label',
)
eq(
  buildQuestionAnswers(questions, {
    q1: { selected: ['b', 'a'], custom: '' },
    q2: { selected: ['x'], custom: '  free  ' },
  }),
  {
    ok: true,
    answers: [
      { id: 'q1', selected: ['b', 'a'] },
      { id: 'q2', selected: ['x'], custom: 'free' },
    ],
  },
  'multi/single answers keep selection order and trimmed custom text',
)
eq(
  buildQuestionAnswers([{ id: 'q', options: [] }], {}).answers[0],
  { id: 'q', selected: [] },
  'a missing draft entry is an empty answer',
)
eq(
  buildQuestionAnswers([{ id: 'q', multiSelect: true, options: [{ value: 'v' }, { label: 'L', value: 'ignored' }] }], {
    q: { selected: ['v', 'L'] },
  }).ok,
  true,
  'option objects fall back to value when label is absent',
)
eq(
  buildQuestionAnswers([{ id: 'q' }], { q: { selected: ['a'] } }).code,
  'UNKNOWN_OPTION_VALUE',
  'a question without options accepts no selection',
)
eq(questionCardOutcome([], {}).code, 'NO_QUESTIONS', 'the card outcome refuses no questions')
eq(
  questionCardOutcome([{ id: 'q', options: [] }], {}),
  { ok: true, outcome: { kind: 'result', value: { answers: [{ id: 'q', selected: [] }] } } },
  'an empty selection still produces a canonical result outcome',
)

/* ------------------------------------------------------------------ */
/* process-summary                                                     */
/* ------------------------------------------------------------------ */

eq(PROCESS_TITLE_MINIMUM_MS, 150, 'the native title hold is 150ms')
const activityTool = (callId, extra) => ({
  kind: 'tool',
  key: 'call:' + callId,
  callId,
  name: 'read',
  arguments: '{}',
  status: 'running',
  result: '',
  ...extra,
})
eq(
  processActivity([]),
  { counts: [], running: '', detail: '', preparing: false },
  'an empty process group has no activity',
)
eq(
  processActivity([null, 'x', {}, { kind: 'assistant', blocks: [] }]).counts,
  [],
  'malformed rows contribute no categories',
)
eq(
  processActivity([activityTool('r1', { name: 'grep', arguments: '{"pattern":"needle"}' })]).detail,
  'needle',
  'a running grep reports its pattern',
)
eq(
  processActivity([activityTool('r1', { name: 'bash', arguments: '{"title":"T","description":"D"}' })]).detail,
  'T',
  'the native detail key priority prefers title over description',
)
eq(
  processActivity([activityTool('r1', { name: 'bash', arguments: '{"queries":["a","b"]}' })]).detail,
  'a, b',
  'an array of query strings is comma-joined',
)
eq(
  processActivity([
    activityTool('r1', { name: 'ask_user_question', arguments: '{"questions":[{"question":"Q1"},{"question":"  "}]}' }),
  ]).detail,
  'Q1',
  'the first non-blank question text is the detail',
)
eq(
  processActivity([activityTool('r1', { name: 'bash', arguments: '{"command":["x","y"]}' })]).detail,
  'x, y',
  'a command string array is comma-joined',
)
eq(
  processActivity([activityTool('r1', { name: 'read', arguments: '{"path":5}' })]).detail,
  '5',
  'a non-string scalar detail is stringified',
)
eq(
  processActivity([activityTool('r1', { name: 'bash', arguments: { title: 'x'.repeat(200) } })]).detail,
  'x'.repeat(159) + '…',
  'the live detail is capped at 160 characters',
)
eq(
  processActivity([
    activityTool('r1', { name: 'read', arguments: '{"path":"a"}' }),
    activityTool('r2', { name: 'read', arguments: '{"path":"b"}' }),
  ]).counts,
  [{ kind: 'read', count: 2 }],
  'distinct call ids are counted per category',
)
eq(
  processActivity([activityTool('r1'), activityTool('r1')]).counts,
  [{ kind: 'read', count: 1 }],
  'the same call id is counted once',
)
eq(
  processActivity([
    activityTool('r1', { name: 'read', status: 'running', time: 100 }),
    activityTool('b1', { name: 'bash', status: 'running' }),
  ]).running,
  'read',
  'a running tool with a later timestamp beats a later-ordered tool without one',
)
eq(
  processActivity([
    activityTool('r1', { name: 'read', status: 'running' }),
    activityTool('b1', { name: 'bash', status: 'running' }),
  ]).running,
  'commands',
  'without timestamps the latest member order wins',
)
eq(processActivity([activityTool('r1', { status: 'preparing' })]).preparing, true, 'a preparing status is reported')
eq(processActivity([activityTool('r1', { name: '' })]).preparing, true, 'an unnamed running tool counts as preparing')
eq(
  processActivity([{ kind: 'assistant', blocks: [{ type: 'reasoning', text: '**first**\n\nlast paragraph' }] }]).detail,
  'last paragraph',
  'without a running tool the latest reasoning paragraph is the detail',
)
eq(processCategoryLabel('read', 'done'), '已读取文件', 'a done category uses its closed label')
eq(processCategoryLabel('read', 'prepare'), '准备读取文件', 'a prepare category uses its prepare label')
eq(processCategoryLabel('read', 'other'), '正在读取文件', 'an unknown phase falls back to running')
eq(processCategoryLabel('unknown'), '正在分析请求', 'an unknown category falls back to thinking')

eq(
  processTitle({
    counts: [
      { kind: 'commands', count: 2 },
      { kind: 'edit', count: 1 },
    ],
  }),
  '执行了命令并修改了文件',
  'two labels without 已 join with 并',
)
eq(
  processTitle({
    counts: [
      { kind: 'commands', count: 2 },
      { kind: 'read', count: 1 },
    ],
  }),
  '执行了命令并已读取文件',
  'the second label keeps 已 when only it has the prefix',
)
eq(
  processTitle({ counts: [{ kind: 'unknown', count: 1 }] }),
  '已完成分析',
  'an unknown category title falls back to analysis',
)
eq(processTitle({}), '已完成分析', 'a missing summary uses the analysis title')
eq(
  processLiveTitle({ running: 'read', detail: '', preparing: true }),
  '准备读取文件',
  'a preparing live title uses the prepare label',
)
eq(
  processLiveTitle({ running: 'unknown', detail: 'x' }),
  '正在分析请求 · x',
  'an unknown live category falls back to analysis',
)
eq(processLiveTitle({ running: 'read', detail: 5 }), '正在读取文件', 'a non-string live detail is ignored')
eq(processLiveTitle({ running: 'read', detail: '   ' }), '正在读取文件', 'a blank live detail is ignored')
eq(processLiveTitle({ running: 'read', detail: ' a.txt ' }), '正在读取文件 · a.txt', 'the live detail is trimmed')

eq(
  planTitleChange('', '', 0, 5),
  { title: '', changed: false, waitMs: 0, at: 0 },
  'an empty unchanged title is a no-op',
)
eq(
  planTitleChange('', 'A', 0, 5),
  { title: 'A', changed: true, waitMs: 0, at: 5 },
  'the first title commits at the clock',
)
eq(
  planTitleChange('A', 'B', 1000, 1100, 0),
  { title: 'B', changed: true, waitMs: 0, at: 1100 },
  'a zero hold commits immediately',
)
eq(
  planTitleChange('A', 'B', 1000, 900),
  { title: 'A', changed: false, waitMs: 150, at: 1000 },
  'a negative elapsed time still holds',
)
eq(
  planTitleChange('A', 'B', 1000, NaN),
  { title: 'A', changed: false, waitMs: 150, at: 1000 },
  'an invalid clock holds the title',
)
eq(
  planTitleChange('A', 'B', '1000', '1100', 'x'),
  { title: 'A', changed: false, waitMs: 50, at: 1000 },
  'invalid metric strings fall back to the documented defaults',
)
eq(
  planTitleChange('A', 'A', 1000, 2000),
  { title: 'A', changed: false, waitMs: 0, at: 1000 },
  'an unchanged title keeps its commit time',
)
eq(
  planTitleChange(5, 'B', 0, 0),
  { title: 'B', changed: true, waitMs: 0, at: 0 },
  'a non-string current title is treated as empty',
)
eq(planTitleChange('A', 5, 0, 0).title, 'A', 'a non-string desired title never replaces a title')

eq(formatRunDuration(0), '0秒', 'zero duration is 0秒')
eq(formatRunDuration(59999), '59秒', 'seconds below a minute are not padded')
eq(formatRunDuration(60000), '1分0秒', 'a whole minute keeps the seconds field')
eq(formatRunDuration(3599000), '59分59秒', 'an hour minus one second stays in minutes')
eq(formatRunDuration(3723000), '1小时2分3秒', 'hours, minutes and seconds compose')
eq(formatRunDuration(-5000), '0秒', 'a negative duration clamps to zero')
eq(formatRunDuration(NaN), '', 'a NaN duration has no text')
eq(formatRunDuration(Infinity), '', 'an infinite duration has no text')
eq(formatRunDuration(-Infinity), '', 'a negative infinite duration has no text')
eq(formatRunDuration('not-a-number'), '', 'a non-numeric duration has no text')
eq(runningTailLabel(NaN, 1000), '深度求索中', 'a missing start time omits the duration')
eq(runningTailLabel(-1, 1000), '深度求索中', 'a negative start time omits the duration')
eq(runningTailLabel(1000, 1000), '深度求索中，用时 1秒 ···', 'the live clock never shows less than one second')
eq(runningTailLabel(1000, 61000), '深度求索中，用时 1分0秒 ···', 'the live clock uses the shared duration format')
eq(runningTailLabel(1000, NaN), '深度求索中', 'an invalid clock omits the duration')
eq(runningTailLabel(1000, Infinity), '深度求索中', 'an infinite clock omits the duration')
eq(runningTailLabel(1000, undefined), '深度求索中', 'a missing clock omits the duration')
ok('an invalid clock never renders NaN', !runningTailLabel(1000, NaN).includes('NaN'))

/* ------------------------------------------------------------------ */
/* drafts                                                              */
/* ------------------------------------------------------------------ */

function createMemoryStorage() {
  const data = new Map()
  return {
    get length() {
      return data.size
    },
    key(index) {
      return Array.from(data.keys())[index] === undefined ? null : Array.from(data.keys())[index]
    },
    getItem(key) {
      return data.has(key) ? data.get(key) : null
    },
    setItem(key, value) {
      data.set(key, String(value))
    },
    removeItem(key) {
      data.delete(key)
    },
    _data: data,
  }
}

eq(DRAFT_STORAGE_PREFIX, 'dsh-file-manager.ai-draft.', 'the storage prefix is part of the contract')
eq(DRAFT_VERSION, 1, 'the draft schema version is 1')
eq(MAX_DRAFTS, 100, 'the draft cap is 100')
eq(
  normalizeReferences([
    { path: ' D:\\a.txt ', name: '  ' },
    { path: 'D:\\a.txt', name: 'again' },
    { path: 'D:\\b' },
    { path: 5 },
    { name: 'no path' },
  ]),
  [
    { path: 'D:\\a.txt', name: 'a.txt' },
    { path: 'D:\\b', name: 'b' },
    { path: '5', name: '5' },
  ],
  'references are trimmed, deduped case-insensitively and named',
)
eq(draftKey({ sessionId: 5 }), DRAFT_STORAGE_PREFIX + 'session:5', 'a numeric session id is stringified')
eq(
  draftKey({ sessionId: '  ', folderPath: ' D:\\work ' }),
  '',
  'a blank session without newSessionMode has no persistent key',
)
eq(draftKey({ folderPath: 5 }), '', 'a plain folder without newSessionMode has no persistent key')
eq(
  draftKey({ sessionId: '  ', folderPath: ' D:\\Work\\ ', newSession: true }),
  NEW_SESSION_DRAFT_PREFIX + 'd:\\work',
  'newSessionMode uses a normalized new-session workspace key',
)
eq(
  draftKey({ workspacePath: 'D:/Work/', newSessionMode: true }),
  NEW_SESSION_DRAFT_PREFIX + 'd:\\work',
  'workspacePath normalizes slashes and trailing separators for new-session keys',
)
eq(draftKey({ folderPath: '   ', newSession: true }), '', 'a blank folder path has no key even in newSessionMode')
eq(
  windowDraftKey({ path: 'D:\\work', ai: { sessionId: '  ' } }),
  '',
  'a blank window session without newSessionMode does not persist',
)
eq(
  windowDraftKey({ path: 'D:\\Work\\src', workspacePath: 'D:\\Work', newSessionMode: true, ai: { sessionId: 's1' } }),
  NEW_SESSION_DRAFT_PREFIX + 'd:\\work',
  'newSessionMode overrides a stale unit sessionId and keys by workspacePath',
)
eq(
  mergeDraftReferences([{ path: 'D:\\a.txt', name: 'a.txt' }], [{ path: 'd:\\A.txt' }, { path: 'D:\\b.txt' }]),
  [
    { path: 'D:\\a.txt', name: 'a.txt' },
    { path: 'D:\\b.txt', name: 'b.txt' },
  ],
  'mergeDraftReferences appends new chips and dedupes case-insensitively',
)
eq(
  draftSnapshot({ input: 5, ai: { references: [{ path: 'a' }], sendMode: 'steer' } }),
  { text: '5', references: [{ path: 'a', name: 'a' }], sendMode: 'steer' },
  'a non-string input is stringified in the snapshot',
)
eq(
  draftSnapshot(
    { input: 'old', ai: { references: [{ path: 'a' }], sendMode: 'steer' } },
    { text: 'new', references: [], sendMode: 'weird' },
  ),
  { text: 'new', references: [], sendMode: 'queue' },
  'snapshot overrides win and an unknown send mode falls back to queue',
)
eq(draftSnapshot(null), { text: '', references: [], sendMode: 'queue' }, 'a missing window has an empty snapshot')
eq(normalizeDraft('x'), null, 'a non-object draft is rejected')
eq(isBlankDraft(null), true, 'a null draft is blank')
eq(
  isBlankDraft({ text: '', references: [{ path: '  ' }] }),
  true,
  'blank reference paths do not make a draft non-blank',
)
ok(
  'the send mode is ignored when matching a sent draft',
  sameDraft({ text: 'x', sendMode: 'steer' }, { text: 'x', sendMode: 'queue' }),
)
ok('a null saved draft never matches', !sameDraft(null, { text: 'x' }))
ok(
  'reference paths compare case-insensitively as a set',
  sameDraft(
    { text: '', references: [{ path: 'D:\\A' }, { path: 'D:\\b' }] },
    { text: '', references: [{ path: 'd:\\a' }, { path: 'D:\\B' }] },
  ),
)

const storage = createMemoryStorage()
const drafts = createDrafts({ storage })
ok('a reachable storage reports enabled', drafts.enabled === true)
const key = draftKey({ sessionId: 's1' })
ok(
  'a draft round-trips',
  drafts.save(key, { text: 'hello', references: [{ path: 'D:\\a' }], sendMode: 'steer' }) === true,
)
eq(
  drafts.load(key),
  { text: 'hello', references: [{ path: 'D:\\a', name: 'a' }], sendMode: 'steer' },
  'load restores the normalized draft',
)
ok('saving a blank draft clears the entry', drafts.save(key, { text: ' ' }) === true)
eq(drafts.load(key), null, 'a cleared draft is gone')
eq(drafts.save('', { text: 'x' }), false, 'an empty storage key is refused')
eq(drafts.save(key, null), false, 'an invalid draft is refused')
ok('a blank draft with no storage refuses to write', createDrafts({ storage: null }).save(key, { text: ' ' }) === false)

const versioned = createMemoryStorage()
versioned.setItem(key, JSON.stringify({ version: '1', text: 'string version' }))
eq(createDrafts({ storage: versioned }).load(key).text, 'string version', 'a numeric-string version is accepted')
versioned.setItem(key, JSON.stringify({ text: 'no version' }))
eq(createDrafts({ storage: versioned }).load(key).text, 'no version', 'a missing version is accepted')
versioned.setItem(key, JSON.stringify({ version: 0, text: 'old' }))
eq(createDrafts({ storage: versioned }).load(key), null, 'an older version is ignored')
versioned.setItem(key, '5')
eq(createDrafts({ storage: versioned }).load(key), null, 'a non-object stored value is ignored')
versioned.setItem(key, JSON.stringify({ version: 1, text: '', references: [{ path: '  ' }] }))
eq(createDrafts({ storage: versioned }).load(key), null, 'a blank stored draft is ignored')

const pruning = createMemoryStorage()
const pruningDrafts = createDrafts({ storage: pruning, maxEntries: 2 })
pruning.setItem(DRAFT_STORAGE_PREFIX + 'session:a', JSON.stringify({ version: 1, text: 'a', updatedAt: 1 }))
pruning.setItem(DRAFT_STORAGE_PREFIX + 'session:b', JSON.stringify({ version: 1, text: 'b', updatedAt: 3 }))
pruning.setItem(DRAFT_STORAGE_PREFIX + 'session:c', JSON.stringify({ version: 1, text: 'c', updatedAt: 2 }))
pruning.setItem('unrelated', 'keep me')
eq(pruningDrafts.prune(), 1, 'prune removes exactly the overflow entry')
ok(
  'prune keeps the newest entries',
  pruning.getItem(DRAFT_STORAGE_PREFIX + 'session:b') !== null &&
    pruning.getItem(DRAFT_STORAGE_PREFIX + 'session:c') !== null,
)
eq(pruning.getItem(DRAFT_STORAGE_PREFIX + 'session:a'), null, 'prune removes the oldest entry')
eq(pruning.getItem('unrelated'), 'keep me', 'prune never touches non-draft keys')

const corrupt = createMemoryStorage()
const corruptDrafts = createDrafts({ storage: corrupt, maxEntries: 1 })
corrupt.setItem(DRAFT_STORAGE_PREFIX + 'bad', '{')
corrupt.setItem(DRAFT_STORAGE_PREFIX + 'good', JSON.stringify({ version: 1, text: 'good', updatedAt: 5 }))
eq(corruptDrafts.prune(), 1, 'prune treats a corrupt entry as the oldest')
eq(corrupt.getItem(DRAFT_STORAGE_PREFIX + 'bad'), null, 'the corrupt entry is pruned first')
ok('prune keeps the valid entry', corrupt.getItem(DRAFT_STORAGE_PREFIX + 'good') !== null)
eq(
  createDrafts({ storage: { getItem() {}, setItem() {}, removeItem() {} } }).prune(),
  0,
  'a storage without length/key cannot be pruned',
)
eq(
  createDrafts({
    storage: {
      length: 1,
      key() {
        return DRAFT_STORAGE_PREFIX + 'x'
      },
      getItem() {
        throw new Error('read failed')
      },
      removeItem() {},
    },
  }).prune(),
  0,
  'a storage read failure inside prune is swallowed',
)
eq(createDrafts().enabled, false, 'Node without localStorage runs with a disabled store')

const legacyStorage = createMemoryStorage()
legacyStorage.setItem(LEGACY_FOLDER_DRAFT_PREFIX + 'D:\\old1', JSON.stringify({ version: 1, text: 'old1' }))
legacyStorage.setItem(LEGACY_FOLDER_DRAFT_PREFIX + 'D:\\old2', JSON.stringify({ version: 1, text: 'old2' }))
legacyStorage.setItem(DRAFT_STORAGE_PREFIX + 'session:s1', JSON.stringify({ version: 1, text: 'keep-session' }))
legacyStorage.setItem(NEW_SESSION_DRAFT_PREFIX + 'd:\\work', JSON.stringify({ version: 1, text: 'keep-new' }))
legacyStorage.setItem('unrelated', 'keep')
const legacyDrafts = createDrafts({ storage: legacyStorage })
eq(legacyDrafts.clearLegacyFolderDrafts(), 2, 'clearLegacyFolderDrafts removes all legacy folder:* keys')
eq(legacyStorage.getItem(LEGACY_FOLDER_DRAFT_PREFIX + 'D:\\old1'), null, 'legacy folder key 1 removed')
eq(legacyStorage.getItem(LEGACY_FOLDER_DRAFT_PREFIX + 'D:\\old2'), null, 'legacy folder key 2 removed')
ok('session draft survives legacy folder cleanup', legacyDrafts.load(DRAFT_STORAGE_PREFIX + 'session:s1') !== null)
ok(
  'new-session draft survives legacy folder cleanup',
  legacyDrafts.load(NEW_SESSION_DRAFT_PREFIX + 'd:\\work') !== null,
)
eq(legacyStorage.getItem('unrelated'), 'keep', 'unrelated localStorage keys survive legacy cleanup')
eq(
  createDrafts({
    storage: {
      get length() {
        throw new Error('denied')
      },
      key() {
        return null
      },
      removeItem() {},
    },
  }).clearLegacyFolderDrafts(),
  0,
  'clearLegacyFolderDrafts swallows hostile storage errors',
)

/* ------------------------------------------------------------------ */
/* mentions                                                            */
/* ------------------------------------------------------------------ */

eq(MENTION_LIMIT, 8, 'the mention menu size is exported')
eq(mentionTokenAt('@', 1), { start: 0, end: 1, query: '', key: '0:' }, 'a bare @ is an empty-query token')
eq(mentionTokenAt('@x', 1).query, '', 'a caret right after @ is still an empty query')
eq(mentionTokenAt('@"', 1), null, 'the opening quote is not a trigger')
eq(mentionTokenAt('@x', NaN).end, 2, 'a non-numeric caret clamps to the text length')
eq(mentionTokenAt('@x', 1.9).end, 1, 'a fractional caret is truncated')
eq(mentionTokenAt(123, 2), null, 'a non-string text is stringified and searched')
eq(mentionTokenAt('name@example.com', 16), null, 'an email mention is not a token')
eq(mentionTokenAt('a\t@src', 7).query, 'src', 'a tab boundary starts the token')
eq(mentionTokenAt('@foo\t', 5), null, 'a tab after the caret closes the token')

eq(
  normalizeMentionEntries([
    { path: ' D:\\a ', name: '  ' },
    { path: 'D:\\B', isDir: true },
    { path: 'D:\\c', isDirectory: true },
    { path: 'D:\\d', isDir: 'true' },
    { path: 5 },
    { name: 'no path' },
  ]),
  [
    { path: 'D:\\a', name: 'a', dir: false },
    { path: 'D:\\B', name: 'B', dir: true },
    { path: 'D:\\c', name: 'c', dir: true },
    { path: 'D:\\d', name: 'd', dir: false },
    { path: '5', name: '5', dir: false },
  ],
  'mention entries normalize paths, names and every dir alias',
)
eq(mentionRank(null, 'x'), -1, 'a null entry never matches a non-empty query')
eq(mentionRank(null, ''), 0, 'an empty query ranks everything equally')
eq(mentionRank({ name: 'src', path: 'D:\\work\\src' }, 'SRC'), 0, 'ranking is case-insensitive')

const mentionEntries = Array.from({ length: 520 }, (_, index) => ({ name: 'file' + index, path: 'D:\\f' + index }))
eq(mentionCandidates(mentionEntries, '', { limit: 0 }).length, 1, 'a zero limit clamps to one candidate')
eq(mentionCandidates(mentionEntries, '', { limit: -3 }).length, 1, 'a negative limit clamps to one candidate')
eq(mentionCandidates(mentionEntries, '', { limit: 2.9 }).length, 2, 'a fractional limit is floored')
eq(mentionCandidates(mentionEntries, '', { limit: 999 }).length, 500, 'a huge limit clamps to the internal maximum')
eq(mentionCandidates(mentionEntries, '', { limit: 'x' }).length, 8, 'a non-numeric limit falls back to the menu size')
eq(
  mentionCandidates(
    [
      { name: 'alpha', path: 'D:\\alpha', dir: false },
      { name: 'alpha', path: 'D:\\alpha-dir', dir: true },
    ],
    'alpha',
  ).map((entry) => entry.dir),
  [true, false],
  'folders win same-rank ties',
)

eq(
  insertMention('', null, 'D:\\a'),
  { text: '@"D:\\a" ', caret: 8, mention: '@"D:\\a"' },
  'a missing token appends the mention',
)
eq(
  insertMention('a @x', { start: 2, end: 1 }, 'D:\\a').text,
  'a @"D:\\a" @x',
  'a reversed token span clamps the end to the start',
)
eq(insertMention('@', { start: 0, end: 1 }, 5).text, '@"5" ', 'a numeric path is stringified')
eq(insertMention('@x\t', { start: 0, end: 2 }, 'p').text, '@"p"\t', 'existing whitespace after the caret is kept')
eq(insertMention(null, null, ''), { text: '', caret: 0, mention: '' }, 'an empty path leaves an empty text alone')

eq(moveMentionIndex(0, 3, -1), 2, 'negative movement wraps')
eq(moveMentionIndex(-1, 3, 1), 0, 'a negative index wraps to the first row')
eq(moveMentionIndex(NaN, 3, 1), 1, 'a non-numeric index starts at zero')
eq(moveMentionIndex(1.9, 3, 1.9), 2, 'fractional index/step values are truncated')

eq(mentionKeyAction(null, null), { handled: false, action: 'none', index: -1 }, 'a missing state consumes nothing')
eq(
  mentionKeyAction('Enter', { open: true, count: -1, index: 0 }),
  { handled: false, action: 'none', index: -1 },
  'a negative count consumes nothing',
)
eq(
  mentionKeyAction('Enter', { open: true, count: 3, index: NaN }),
  { handled: true, action: 'accept', index: 0 },
  'a non-numeric index accepts the first row',
)
eq(mentionKeyAction('Escape', { open: true, count: 3, index: -2 }).index, 0, 'a negative index is clamped')
eq(
  mentionKeyAction('enter', { open: true, count: 3, index: 0 }),
  { handled: false, action: 'none', index: 0 },
  'key names are case-sensitive',
)

const mentionState = normalizeMentionState({ open: 'true', index: '2', path: 5, query: null, dismissed: 0 })
eq(
  mentionState,
  { open: false, start: 0, end: 0, query: '', index: 2, path: '5', dismissed: '0' },
  'mention state fields normalize to serialisable values',
)
eq(normalizeMentionState({ start: -2, end: '3.9' }).end, 3.9, 'mention spans keep numeric-string values')
eq(sameMentionState(null, null), true, 'two missing states are equal')
eq(sameMentionState(undefined, null), false, 'undefined and null states differ')
eq(
  sameMentionState({ open: true, query: 'a' }, { open: true, query: 'a', dismissed: '' }),
  true,
  'a partial state equals its normalized form',
)

/* ------------------------------------------------------------------ */
/* commands                                                            */
/* ------------------------------------------------------------------ */

eq(SLASH_LIMIT, 8, 'the palette size is exported')
eq(SLASH_RETRY_MS, 5000, 'the catalog retry delay is exported')
eq(slashTokenAt(null, 0), null, 'a missing text has no token')
eq(slashTokenAt(123, 2), null, 'a non-string text is stringified and searched')
eq(slashTokenAt('/plan', NaN).query, 'plan', 'a non-numeric caret clamps to the text length')
eq(
  slashTokenAt('x\t/pl', 5),
  { start: 2, end: 5, query: 'pl', key: '2:pl', leading: false },
  'a tab boundary starts the token',
)
eq(slashTokenAt('x . /pl', 6).start, 4, 'punctuation before the slash is a boundary')
eq(
  slashTokenAt('/a/b', 4),
  { start: 0, end: 4, query: 'a/b', key: '0:a/b', leading: true },
  'a slash inside the query is kept',
)
eq(slashTokenAt('/x ', 3), null, 'a whitespace after the caret closes the palette')
eq(slashTokenAt('/x', 1.9).end, 1, 'a fractional caret is truncated')

const skills = normalizeSkillList([
  { name: ' beta ', description: ' B ', whenToUse: ' W ', path: ' P ', modelInvocable: false },
  { name: 'alpha' },
  { name: 'beta' },
  { name: 'a/b' },
  { name: 'a b' },
  { name: 'a\\b' },
  { name: '' },
  null,
])
eq(
  skills.map((skill) => skill.name),
  ['alpha', 'beta'],
  'skill names are unique, valid and sorted',
)
eq(
  skills[1],
  { name: 'beta', description: 'B', whenToUse: 'W', path: 'P', modelInvocable: false },
  'skill metadata is trimmed and kept',
)

const commandCatalog = normalizeCommandList([
  { name: ' plan ', description: ' Plan ', definitionId: ' def ', input: { hint: ' hint ', attachments: true } },
  { name: 'compact' },
  { name: 'Plan' },
  { name: '9plan' },
  { name: 'plan!' },
  { name: 'compact', description: 'dupe' },
  { name: 'hintless', input: { attachments: true } },
  null,
])
eq(
  commandCatalog.map((command) => command.name),
  ['compact', 'hintless', 'plan'],
  'command names are unique, valid and sorted',
)
eq(
  commandCatalog[2],
  { name: 'plan', description: 'Plan', definitionId: 'def', input: { hint: 'hint', attachments: true } },
  'command metadata is trimmed and kept',
)
eq(commandCatalog[1], { name: 'hintless', description: '' }, 'attachments without a hint are dropped')
eq(normalizeSlashCatalog(null), { skills: [], commands: [] }, 'a missing catalog normalizes to empty lists')
eq(
  normalizeSlashCatalog({ skills: [{ name: 'a' }], commands: [{ name: 'b' }], extra: 1 }),
  { skills: [{ name: 'a', description: '', modelInvocable: true }], commands: [{ name: 'b', description: '' }] },
  'unknown catalog fields are dropped',
)

eq(slashRank(null, 'x'), -1, 'a null row never matches')
eq(slashRank({ name: 'plan', description: '' }, 'PLAN'), 0, 'ranking is case-insensitive')

const slashCatalog = {
  commands: [
    { name: 'alpha', description: 'first command' },
    { name: 'plan', description: 'switch', input: { hint: '[off]' } },
    { name: 'help', description: 'shown inline' },
  ],
  skills: [
    { name: 'alpha', description: 'first skill' },
    { name: 'update-os', description: 'upgrade' },
  ],
}
eq(
  slashCandidates(slashCatalog, null).map((row) => row.id),
  ['command:plan', 'skill:alpha', 'skill:update-os'],
  'a non-leading empty token hides argument-free commands',
)
eq(
  slashCandidates(slashCatalog, { leading: true, query: '' }).map((row) => row.id),
  ['command:alpha', 'command:help', 'command:plan', 'skill:alpha', 'skill:update-os'],
  'a leading empty token shows commands then skills',
)
eq(
  slashCandidates(slashCatalog, { leading: true, query: 'alpha' }, { limit: 1 }).length,
  1,
  'the candidate limit is enforced',
)
eq(
  slashCandidates(slashCatalog, { leading: true, query: 'alpha' })[0].kind,
  'command',
  'same-rank commands sort before skills',
)
eq(
  slashCandidates(slashCatalog, { leading: true, query: 'upgrade' }).map((row) => row.id),
  ['skill:update-os'],
  'description matches are ranked',
)
eq(slashCandidates(null, { leading: true, query: '' }), [], 'a missing catalog yields no candidates')

eq(insertSlash('', null, 'plan'), { text: '/plan ', caret: 6, token: '/plan' }, 'a missing token appends the command')
eq(
  insertSlash('x /p tail', { start: 2, end: 4 }, 'plan'),
  { text: 'x /plan tail', caret: 7, token: '/plan' },
  'insertion replaces the token and keeps the suffix',
)
eq(
  insertSlash('/x\t', { start: 0, end: 2 }, 'plan').text,
  '/plan\t',
  'existing whitespace after the caret is not duplicated',
)
eq(
  insertSlash('/x', { start: 0, end: 99 }, ' plan '),
  { text: '/plan ', caret: 6, token: '/plan' },
  'the name is trimmed and the span clamped',
)
eq(consumeSlashSpan('use /x now', { start: 4, end: 6 }), { text: 'use  now', caret: 4 }, 'consuming a span removes it')
eq(consumeSlashSpan('abc', { start: 2, end: 0 }), { text: 'abc', caret: 2 }, 'a reversed span consumes nothing')
eq(consumeSlashSpan(null, null), { text: '', caret: 0 }, 'a missing span is a no-op')

eq(slashAcceptPlan(null), null, 'a missing row has no plan')
eq(slashAcceptPlan({ name: '' }), null, 'a row without a name has no plan')
eq(
  slashAcceptPlan({ kind: 'command', name: 'compact', executable: true }),
  { action: 'execute', name: 'compact', line: '/compact' },
  'an executable command runs',
)
eq(
  slashAcceptPlan({ kind: 'command', name: 'plan', executable: 'true' }),
  { action: 'insert', name: 'plan', text: '/plan ' },
  'only strict executable=true runs',
)
eq(
  slashAcceptPlan({ kind: 'skill', name: 'update-os', executable: true }),
  { action: 'insert', name: 'update-os', text: '/update-os ' },
  'a skill is always inserted',
)

eq(moveSlashIndex(-1, 3, 1), 0, 'a negative index wraps to the first row')
eq(moveSlashIndex(NaN, 3, 1), 1, 'a non-numeric index starts at zero')
eq(slashKeyAction(null, null), { handled: false, action: 'none', index: -1 }, 'a missing palette consumes nothing')
eq(
  slashKeyAction('Enter', { open: true, count: 3, index: NaN }),
  { handled: true, action: 'accept', index: 0 },
  'a non-numeric index accepts the first row',
)
eq(
  slashKeyAction('ArrowDown', { open: true, count: 3, index: -5 }).index,
  1,
  'a negative index is clamped before moving',
)
eq(
  slashKeyAction('enter', { open: true, count: 3, index: 0 }),
  { handled: false, action: 'none', index: 0 },
  'key names are case-sensitive',
)

const lineCatalog = {
  commands: [{ name: 'plan', description: 'plan', input: { hint: '[off]', attachments: true } }, { name: 'compact' }],
}
eq(commandLineAt(null, lineCatalog), null, 'a missing line is not a command')
eq(commandLineAt('  /compact  ', lineCatalog).bare, true, 'a trimmed argument-free line is bare')
eq(commandLineAt('/plan\toff', lineCatalog).bare, false, 'a tab-separated argument is not bare')
eq(commandLineAt('/plan\t', lineCatalog).bare, true, 'trailing whitespace does not count as an argument')
eq(commandLineAt('/Plan', lineCatalog), null, 'command names are lowercase')
eq(commandLineAt('/9plan', lineCatalog), null, 'a command name may not start with a digit')
eq(commandLineAt('/planning', lineCatalog), null, 'a longer name is not a command')
eq(commandLineAt('/nope', lineCatalog), null, 'an unknown command is not a command line')
eq(commandLineAt('/compact', null), null, 'a missing catalog resolves nothing')
eq(commandLineAt('/plan off', lineCatalog).line, '/plan off', 'the full line is preserved')
eq(commandLineAt('/plan off', lineCatalog).hint, '[off]', 'the hint is exposed')
eq(commandLineAt('/plan off', lineCatalog).attachments, true, 'the attachment capability is exposed')
eq(commandLineAt('/compact', lineCatalog).attachments, false, 'a command without input has no attachments')

eq(
  normalizeCatalogResult({ ok: false }),
  {
    ok: false,
    supported: true,
    blocked: false,
    reason: 'host-rejected',
    error: 'Host 拒绝了请求',
    sessionId: '',
    skills: [],
    commands: [],
    skillsBlocked: false,
    commandsBlocked: false,
    errors: [],
  },
  'an unacknowledged catalog is an explicit failure',
)
eq(
  normalizeCatalogResult({ ok: false, blocked: true, reason: 'no' }).supported,
  false,
  'a blocked catalog is unsupported',
)
eq(
  normalizeCatalogResult({ ok: false, skillsBlocked: true }).skillsBlocked,
  true,
  'a failure keeps the per-side blocked flags',
)
const admittedCatalog = normalizeCatalogResult({
  ok: true,
  sessionId: 'other',
  skills: [{ name: 'a' }],
  commands: [{ name: 'b' }],
  skillsBlocked: true,
  commandsBlocked: 'true',
  errors: [null, { message: 'x' }, 'y'],
})
eq(admittedCatalog.sessionId, 'other', 'an admitted catalog prefers its own session id')
eq(admittedCatalog.ok, true, 'an admitted catalog is ok')
eq(admittedCatalog.skills.length, 1, 'an admitted catalog normalizes skills')
eq(admittedCatalog.commands.length, 1, 'an admitted catalog normalizes commands')
eq(
  [admittedCatalog.skillsBlocked, admittedCatalog.commandsBlocked],
  [true, false],
  'blocked flags require strict booleans',
)
eq(admittedCatalog.errors, [{ message: 'x' }], 'only object errors are kept')

eq(normalizeExecuteResult({ ok: false }).accepted, false, 'a failed execute is not accepted')
eq(normalizeExecuteResult({ ok: false, blocked: true }).supported, false, 'a blocked execute is unsupported')
eq(normalizeExecuteResult({ ok: true }).reason, 'host-not-acknowledged', 'an unacknowledged execute is never success')
eq(
  normalizeExecuteResult({ ok: true, accepted: true }),
  {
    ok: true,
    supported: true,
    blocked: false,
    accepted: true,
    reason: '',
    error: '',
    sessionId: '',
    name: '',
    commandId: null,
    result: { kind: 'error', text: '' },
  },
  'an accepted execute without a result is an explicit error result',
)
eq(
  normalizeExecuteResult({
    ok: true,
    accepted: true,
    sessionId: 's',
    name: ' plan ',
    commandId: 'c1',
    result: { kind: 'success', text: 'done' },
  }),
  {
    ok: true,
    supported: true,
    blocked: false,
    accepted: true,
    reason: '',
    error: '',
    sessionId: 's',
    name: 'plan',
    commandId: 'c1',
    result: { kind: 'success', text: 'done' },
  },
  'a confirmed execution keeps its normalized fields',
)
eq(
  normalizeExecuteResult({ ok: true, accepted: true, result: { kind: 'weird', text: 5 } }).result,
  { kind: 'error', text: '5' },
  'an unknown handler result kind is an error',
)

const slashState = normalizeSlashState({
  open: 'true',
  start: -2,
  end: '3.9',
  query: null,
  index: '2',
  leading: 'true',
  dismissed: 0,
  sessionId: 5,
})
eq(
  slashState,
  { open: false, start: -2, end: 3.9, query: '', index: 2, leading: false, dismissed: '0', sessionId: '5' },
  'slash state fields normalize to serialisable values',
)
eq(
  normalizeSlashState(null),
  { open: false, start: 0, end: 0, query: '', index: 0, leading: false, dismissed: '', sessionId: '' },
  'a missing slash state is the closed shape',
)
eq(sameSlashState(null, null), true, 'two missing palette states are equal')
eq(sameSlashState(undefined, null), false, 'undefined and null palette states differ')
eq(
  sameSlashState({ open: true, sessionId: 's' }, { open: true, sessionId: 's', leading: false }),
  true,
  'a partial palette state equals its normalized form',
)
eq(
  sameSlashState({ open: true, sessionId: 's' }, { open: true, sessionId: 's', leading: true }),
  false,
  'a leading difference makes palette states differ',
)

console.log('\nai pure modules unit: ' + checks + ' checks passed')
