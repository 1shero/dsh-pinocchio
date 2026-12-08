/**
 * Question card variants smoke test — run with
 * `node test/interactive-variants.smoke.mjs`.
 *
 * Covers, without a browser, Playwright, or a live Host:
 * - single-select, multi-select, custom text, empty selection/text, multiple
 *   questions, duplicate question ids and missing option values;
 * - the pure draft transitions and the exact answer batch `InteractiveCard`
 *   submits (`src/ai/unit-view.js` calls these same functions, so no React
 *   renderer is needed here);
 * - canonical `{kind:'result', value:{answers:[{id,selected,custom?}]}}` and
 *   `{kind:'next'}` outcomes, including the refusal of always-allow and of
 *   malformed results (no fabricated success).
 *
 * The AI panel answers via the native pending carrier, so question/approval
 * frame normalization and the old `$events` reducer no longer exist here.
 *
 * No frontend or GUI test is executed by this file.
 */
import { strict as assert } from 'node:assert'
import {
  ALWAYS_ALLOW_REASON,
  buildQuestionAnswers,
  createQuestionDraft,
  legacyAnswerBatch,
  normalizeAnswers,
  questionCardOutcome,
  questionOutcome,
  setQuestionCustom,
  toggleQuestionOption,
} from '../src/ai/interactive.js'

let checks = 0

function ok(label, value) {
  checks += 1
  if (!value) throw new Error('FAILED: ' + label)
  console.log('  ok  ' + label)
}

function eq(label, actual, expected) {
  checks += 1
  try {
    assert.deepEqual(actual, expected)
  } catch (error) {
    throw new Error(
      'FAILED: ' + label + '\n  actual:   ' + JSON.stringify(actual) + '\n  expected: ' + JSON.stringify(expected),
    )
  }
  console.log('  ok  ' + label)
}

function same(label, actual, expected) {
  checks += 1
  if (actual !== expected) throw new Error('FAILED: ' + label + '（对象身份应保持不变）')
  console.log('  ok  ' + label)
}

function invalid(label, result, code) {
  checks += 1
  if (!result || result.ok !== false || result.status !== 'invalid' || result.code !== code) {
    throw new Error('FAILED: ' + label + '\n  actual:   ' + JSON.stringify(result) + '\n  expected: invalid ' + code)
  }
  console.log('  ok  ' + label)
}

function blocked(label, result, code) {
  checks += 1
  if (!result || result.ok !== false || result.status !== 'blocked' || result.code !== code) {
    throw new Error('FAILED: ' + label + '\n  actual:   ' + JSON.stringify(result) + '\n  expected: blocked ' + code)
  }
  console.log('  ok  ' + label)
}

/* --------------------------------------------------------------------- */
/* Fixtures: the normalized question list a native pending carrier holds  */
/* --------------------------------------------------------------------- */

const QUESTION_FIXTURE = [
  {
    id: 'q1',
    question: '选择目标目录',
    header: '目录',
    detail: '只会写入这个目录',
    options: [{ label: 'A', description: '方案 A' }, { label: 'B' }],
  },
  {
    id: 'q2',
    question: '选择标签',
    options: [{ label: 'X' }, { label: 'Y' }],
    multiSelect: true,
  },
  { id: 'q3', question: '补充说明' },
]
const questions = QUESTION_FIXTURE

/* --------------------------------------------------------------------- */
/* Draft transitions (the exact pure functions InteractiveCard calls)     */
/* --------------------------------------------------------------------- */

console.log('draft transitions')

const q1 = questions[0]
const q2 = questions[1]
const q3 = questions[2]
const draft = createQuestionDraft(questions)
eq('draft starts empty for every question', draft, {
  q1: { selected: [], custom: '' },
  q2: { selected: [], custom: '' },
  q3: { selected: [], custom: '' },
})
eq('draft also accepts the request object', createQuestionDraft({ questions }), draft)
eq('draft of a non-list is empty', createQuestionDraft(null), {})

const singleA = toggleQuestionOption(draft, q1, 'A')
eq('single-select records the clicked label', singleA.q1, { selected: ['A'], custom: '' })
eq('the source draft is never mutated', draft.q1, { selected: [], custom: '' })
eq('single-select replaces the previous label', toggleQuestionOption(singleA, q1, 'B').q1, {
  selected: ['B'],
  custom: '',
})
eq('single-select click on the active label clears it', toggleQuestionOption(singleA, q1, 'A').q1, {
  selected: [],
  custom: '',
})
same('an unknown option label is ignored', toggleQuestionOption(draft, q1, 'Z'), draft)
same('a blank option label is ignored', toggleQuestionOption(draft, q1, '   '), draft)
same('a label for a question without options is ignored', toggleQuestionOption(draft, q3, 'A'), draft)
const emptyDraftObject = {}
same(
  'a draft without the question id is not extended',
  toggleQuestionOption(emptyDraftObject, q1, 'A'),
  emptyDraftObject,
)

let multiDraft = toggleQuestionOption(draft, q2, 'X')
multiDraft = toggleQuestionOption(multiDraft, q2, 'Y')
eq('multi-select keeps click order', multiDraft.q2, { selected: ['X', 'Y'], custom: '' })
multiDraft = toggleQuestionOption(multiDraft, q2, 'X')
eq('multi-select toggles one label off', multiDraft.q2, { selected: ['Y'], custom: '' })
multiDraft = toggleQuestionOption(multiDraft, q2, 'Y')
eq('multi-select can return to an empty selection', multiDraft.q2, { selected: [], custom: '' })

const withCustom = setQuestionCustom(draft, 'q3', '  说明  ')
eq('custom text stays raw while typing', withCustom.q3, { selected: [], custom: '  说明  ' })
same('unchanged custom text keeps the same draft object', setQuestionCustom(withCustom, 'q3', '  说明  '), withCustom)
same('custom text for an unknown question is ignored', setQuestionCustom(draft, 'ghost', 'x'), draft)
const combinedDraft = setQuestionCustom(singleA, 'q1', '补充')
eq('custom text can accompany a single selection', combinedDraft.q1, {
  selected: ['A'],
  custom: '补充',
})
eq('the draft stays plain JSON', JSON.parse(JSON.stringify(combinedDraft)), combinedDraft)

const prototypeDraft = createQuestionDraft([{ id: '__proto__', question: '原型 id' }])
ok('a prototype-like question id stays an own key', Object.hasOwn(prototypeDraft, '__proto__'))
same(
  'a prototype-like question id does not change the prototype',
  Object.getPrototypeOf(prototypeDraft),
  Object.prototype,
)

/* --------------------------------------------------------------------- */
/* Canonical answer batch and card outcome                                */
/* --------------------------------------------------------------------- */

console.log('answer batches and outcomes')

const emptyDraft = createQuestionDraft(questions)
const emptyBuilt = buildQuestionAnswers(questions, emptyDraft)
eq('empty selection and empty text produce one empty answer per question', emptyBuilt, {
  ok: true,
  answers: [
    { id: 'q1', selected: [] },
    { id: 'q2', selected: [] },
    { id: 'q3', selected: [] },
  ],
})
const emptyOutcome = questionCardOutcome(questions, emptyDraft)
eq('an empty card outcome is still a canonical result', emptyOutcome, {
  ok: true,
  outcome: { kind: 'result', value: { answers: emptyBuilt.answers } },
})

let fullDraft = createQuestionDraft(questions)
fullDraft = toggleQuestionOption(fullDraft, q1, 'B')
fullDraft = toggleQuestionOption(fullDraft, q2, 'X')
fullDraft = toggleQuestionOption(fullDraft, q2, 'Y')
fullDraft = setQuestionCustom(fullDraft, 'q2', '  补充  ')
fullDraft = setQuestionCustom(fullDraft, 'q3', '  自定义  ')
const fullOutcome = questionCardOutcome(questions, fullDraft)
eq('the full card outcome uses labels, trims text and keeps question order', fullOutcome, {
  ok: true,
  outcome: {
    kind: 'result',
    value: {
      answers: [
        { id: 'q1', selected: ['B'] },
        { id: 'q2', selected: ['X', 'Y'], custom: '补充' },
        { id: 'q3', selected: [], custom: '自定义' },
      ],
    },
  },
})

const customOnlyDraft = setQuestionCustom(createQuestionDraft([q3]), 'q3', '答案')
eq('custom-only answers carry selected:[] and custom', questionCardOutcome([q3], customOnlyDraft), {
  ok: true,
  outcome: {
    kind: 'result',
    value: { answers: [{ id: 'q3', selected: [], custom: '答案' }] },
  },
})

const blankCustomDraft = setQuestionCustom(createQuestionDraft([q3]), 'q3', '   ')
const blankCustomOutcome = questionCardOutcome([q3], blankCustomDraft)
eq('blank custom text is omitted from the outcome', blankCustomOutcome, {
  ok: true,
  outcome: { kind: 'result', value: { answers: [{ id: 'q3', selected: [] }] } },
})
ok('omitted custom text leaves no custom key', !Object.hasOwn(blankCustomOutcome.outcome.value.answers[0], 'custom'))

const reversedDraft = {
  q3: { selected: [], custom: '尾' },
  q1: { selected: ['A'], custom: '' },
  q2: { selected: ['Y'], custom: '' },
}
eq(
  'answer order follows the questions, not the draft keys',
  buildQuestionAnswers(questions, reversedDraft).answers.map((answer) => answer.id),
  ['q1', 'q2', 'q3'],
)

invalid(
  'a selection for a missing option value is refused',
  buildQuestionAnswers([q1], { q1: { selected: ['Z'], custom: '' } }),
  'UNKNOWN_OPTION_VALUE',
)
invalid(
  'a single-select question refuses two selections',
  buildQuestionAnswers([q1], { q1: { selected: ['A', 'B'], custom: '' } }),
  'SINGLE_SELECT_CONFLICT',
)
invalid(
  'a duplicated selection is refused',
  buildQuestionAnswers([q1], { q1: { selected: ['A', 'A'], custom: '' } }),
  'DUPLICATE_SELECTION',
)
invalid(
  'a blank selection is refused',
  buildQuestionAnswers([q1], { q1: { selected: ['  '], custom: '' } }),
  'BAD_SELECTION',
)
invalid(
  'a non-string selection is refused',
  buildQuestionAnswers([q1], { q1: { selected: [1], custom: '' } }),
  'BAD_SELECTION',
)
invalid(
  'a non-array selection is refused',
  buildQuestionAnswers([q1], { q1: { selected: 'A', custom: '' } }),
  'BAD_SELECTION',
)
invalid(
  'a non-string custom value is refused',
  buildQuestionAnswers([q1], { q1: { selected: [], custom: 3 } }),
  'BAD_CUSTOM_TEXT',
)
invalid(
  'the builder refuses duplicated question ids',
  buildQuestionAnswers([q1, q1], createQuestionDraft([q1])),
  'DUPLICATE_QUESTION_ID',
)
invalid('the builder refuses no questions', buildQuestionAnswers([], {}), 'NO_QUESTIONS')
invalid(
  'a selection on a question without options is refused',
  buildQuestionAnswers([q3], { q3: { selected: ['A'], custom: '' } }),
  'UNKNOWN_OPTION_VALUE',
)

/* --------------------------------------------------------------------- */
/* Wire answer normalization and question outcomes                        */
/* --------------------------------------------------------------------- */

console.log('answers and question outcomes')

eq(
  'an empty selection with blank custom normalizes to selected:[]',
  normalizeAnswers([{ id: 'q1', selected: [], custom: '' }]),
  { ok: true, answers: [{ id: 'q1', selected: [] }] },
)
eq('labels and custom text are trimmed', normalizeAnswers([{ id: 'q1', selected: [' A '], custom: '  备注  ' }]), {
  ok: true,
  answers: [{ id: 'q1', selected: ['A'], custom: '备注' }],
})
invalid('an empty answer list is refused', normalizeAnswers([]), 'BAD_ANSWERS')
invalid(
  'duplicate answer ids are refused',
  normalizeAnswers([
    { id: 'q1', selected: [] },
    { id: ' q1 ', selected: [] },
  ]),
  'BAD_ANSWERS',
)
invalid('a blank selected label is refused', normalizeAnswers([{ id: 'q1', selected: ['  '] }]), 'BAD_ANSWERS')
invalid('a duplicated selected label is refused', normalizeAnswers([{ id: 'q1', selected: ['A', 'A'] }]), 'BAD_ANSWERS')
invalid('an unknown answer field is refused', normalizeAnswers([{ id: 'q1', selected: [], extra: 1 }]), 'BAD_ANSWERS')
invalid(
  'a non-string custom value is refused',
  normalizeAnswers([{ id: 'q1', selected: [], custom: 3 }]),
  'BAD_ANSWERS',
)

const answerBatch = {
  answers: [
    { id: 'q1', selected: ['A'] },
    { id: 'q2', selected: [], custom: '备注内容' },
  ],
}
eq('a question batch maps to the exact result outcome', questionOutcome(answerBatch), {
  ok: true,
  outcome: { kind: 'result', value: answerBatch },
})
eq('a bare answers array is accepted', questionOutcome(answerBatch.answers), {
  ok: true,
  outcome: { kind: 'result', value: answerBatch },
})
const nextOutcome = questionOutcome('next')
eq('next delegates to the next answerer', nextOutcome, { ok: true, outcome: { kind: 'next' } })
ok('the next outcome carries no answers', !Object.hasOwn(nextOutcome.outcome, 'value'))
eq('the next outcome object form is accepted', questionOutcome({ kind: 'next' }), {
  ok: true,
  outcome: { kind: 'next' },
})
eq('a canonical card outcome round-trips through questionOutcome', questionOutcome(fullOutcome.outcome), fullOutcome)

invalid('a result without answers is refused', questionOutcome({ kind: 'result', value: {} }), 'BAD_QUESTION_RESULT')
invalid(
  'a result with extra value keys is refused',
  questionOutcome({ kind: 'result', value: { answers: answerBatch.answers, note: 'x' } }),
  'BAD_QUESTION_RESULT',
)
invalid(
  'an approval value cannot become a question result',
  questionOutcome({ kind: 'result', value: 'allowed-once' }),
  'BAD_QUESTION_RESULT',
)
invalid(
  'a malformed nested answer is refused',
  questionOutcome({ kind: 'result', value: { answers: [{ id: 'q1' }] } }),
  'BAD_ANSWERS',
)
invalid(
  'an empty nested answer list is refused',
  questionOutcome({ kind: 'result', value: { answers: [] } }),
  'BAD_ANSWERS',
)
blocked(
  'always-allow is blocked, not mapped to a result',
  questionOutcome({ kind: 'result', value: 'always-allow' }),
  'ALWAYS_ALLOW_UNSUPPORTED',
)
eq(
  'the always-allow reason is the shared explanation',
  questionOutcome({ kind: 'result', value: 'always-allow' }).reason,
  ALWAYS_ALLOW_REASON,
)
blocked(
  'a nested always-allow object value is blocked',
  questionOutcome({ kind: 'result', value: { decision: 'always-allow' } }),
  'ALWAYS_ALLOW_UNSUPPORTED',
)
ok(
  'custom text "always" is not mistaken for always-allow',
  questionOutcome({
    kind: 'result',
    value: { answers: [{ id: 'q1', selected: [], custom: 'always' }] },
  }).ok === true,
)
invalid('an unknown outcome kind is refused', questionOutcome({ kind: 'allowed-once' }), 'INVALID_OUTCOME_KIND')
invalid('an empty answer batch cannot fake success', questionOutcome({ answers: [] }), 'BAD_ANSWERS')

/* --------------------------------------------------------------------- */
/* Legacy answer payload reshape (legacyAnswerBatch)                      */
/* --------------------------------------------------------------------- */

console.log('legacy answer batches')

const legacyArray = [{ id: 'q1', selected: ['A'] }]
same('an answers array passes through unchanged', legacyAnswerBatch(legacyArray), legacyArray)
const legacyBatch = { answers: legacyArray }
same('a canonical {answers} batch exposes the inner array', legacyAnswerBatch(legacyBatch), legacyArray)
eq(
  'a legacy question -> labels map is reshaped',
  [
    { id: 'q1', selected: ['A'] },
    { id: 'q2', selected: ['B'] },
  ],
  legacyAnswerBatch({ q1: ['A'], q2: 'B' }),
)
eq('a scalar legacy value is wrapped as a single label', [{ id: 'q1', selected: ['2'] }], legacyAnswerBatch({ q1: 2 }))
eq('a missing payload reshapes to an empty list', [], legacyAnswerBatch(null))
eq('an undefined payload reshapes to an empty list', [], legacyAnswerBatch(undefined))
eq('an empty object reshapes to an empty list', [], legacyAnswerBatch({}))
eq('a scalar payload reshapes to an empty list', [], legacyAnswerBatch('q1=A'))
eq(
  'a legacy map normalizes into the canonical batch',
  {
    ok: true,
    answers: [
      { id: 'q1', selected: ['A'] },
      { id: 'q2', selected: ['B'] },
    ],
  },
  normalizeAnswers(legacyAnswerBatch({ q1: ['A'], q2: 'B' })),
)
invalid(
  'a legacy map with a blank label is still refused',
  normalizeAnswers(legacyAnswerBatch({ q1: '  ' })),
  'BAD_ANSWERS',
)

console.log('\ninteractive variants smoke: ' + checks + ' checks passed')
