// Pure answer/draft helpers for the approval and question card.
//
// The AI panel renders the native PendingApproval / PendingQuestion carrier
// (see unit-view.js and app.js), so this module performs no I/O and reads no
// clock: it only turns a card interaction into the exact value the native
// carrier's `answer()` (and the continued-question Host RPC) expects.
//
// Vocabulary verified against the shipped Host packages:
//
// - `outcome.kind` is exactly `result | next | rejected`;
// - an approval result value is `allowed-once` or `rejected`; `next` delegates
//   to the next answerer;
// - a question result value is `{answers:[{id,selected,custom?}]}`; `selected`
//   holds option labels, an empty selection stays `[]`, and blank custom text
//   is omitted. Duplicated question ids are refused because the batch is keyed
//   by id and could not be answered unambiguously.
//
// `always-allow` does not exist in the Host vocabulary. It is rejected here
// instead of being turned into a fabricated successful approval.

/** The complete Host `outcome.kind` vocabulary. */
export const OUTCOME_KINDS = Object.freeze(['result', 'next', 'rejected'])

/** Decisions a live approval card may send; `next` delegates, it is not a grant. */
export const APPROVAL_DECISIONS = Object.freeze(['allowed-once', 'rejected', 'next'])

/** The only approval result values the Host accepts as a decision. */
export const APPROVAL_RESULTS = Object.freeze(['allowed-once', 'rejected', 'cancelled', 'unavailable'])

/** Human-readable reason reused by the UI and blocked results. */
export const ALWAYS_ALLOW_REASON =
  'Host 只提供 allowed-once，没有 always-allow；本桥不伪造批准，需要时请连续点“允许本次”。'

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : ''
}

function optionalString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : ''
}

/** A legacy map value is one option label (string/number/boolean) or a list. */
function isLegacyAnswerScalar(value) {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
}

function ownKeysAre(value, allowed) {
  return Reflect.ownKeys(value).every((key) => allowed.indexOf(key) >= 0)
}

function invalid(code, reason) {
  return { ok: false, status: 'invalid', code, reason }
}

function blocked(code, reason) {
  return { ok: false, status: 'blocked', code, reason }
}

function normalizeSelected(value) {
  if (!Array.isArray(value)) return { ok: false, reason: 'answers.selected 必须是字符串数组' }
  const selected = []
  const seen = new Set()
  for (const item of value) {
    if (typeof item !== 'string') return { ok: false, reason: 'answers.selected 必须是字符串数组' }
    // Option labels are normalized with trim(), so a padded or blank value can
    // never match an offered option and must not be sent as a real selection.
    const label = item.trim()
    if (!label) return { ok: false, reason: 'answers.selected 不能包含空选项值' }
    if (seen.has(label)) return { ok: false, reason: 'answers.selected 不能重复：' + label }
    seen.add(label)
    selected.push(label)
  }
  return { ok: true, selected }
}

function isAlwaysAllowValue(value) {
  if (typeof value === 'string') {
    const decision = value
      .trim()
      .toLowerCase()
      .replace(/[_\s-]+/g, '-')
    return (
      decision === 'always-allow' ||
      decision === 'allowed-always' ||
      decision === 'allow-always' ||
      decision === 'alwaysallow' ||
      decision === 'allowedalways' ||
      decision === 'always'
    )
  }
  return false
}

/**
 * Refuse an always-allow decision without scanning unrelated question text.
 * Approval cards send a bare result value; a hand-built result may wrap the
 * decision in `{decision}` / `{outcome}`.
 */
function isAlwaysAllowOutcomeValue(value) {
  if (isAlwaysAllowValue(value)) return true
  if (!isRecord(value)) return false
  for (const key of ['decision', 'outcome', 'kind', 'result']) {
    const candidate = value[key]
    if (isAlwaysAllowValue(candidate)) return true
    if (isRecord(candidate) && isAlwaysAllowValue(candidate.kind)) return true
  }
  return false
}

function cloneJson(value) {
  try {
    return JSON.parse(JSON.stringify(value))
  } catch (error) {
    return value
  }
}

/**
 * Validate one wire outcome. Only `result`, `next`, and `rejected` are legal.
 * A `result` must carry a value; `always-allow` is refused as blocked.
 *
 * @param {unknown} value outcome object
 * @returns normalized outcome or an explicit invalid/blocked result
 */
export function normalizeOutcome(value) {
  if (!isRecord(value)) return invalid('INVALID_OUTCOME', 'outcome 必须是对象')
  const kind = nonEmptyString(value.kind)
  if (OUTCOME_KINDS.indexOf(kind) < 0) {
    return invalid('INVALID_OUTCOME_KIND', 'outcome.kind 必须是 ' + OUTCOME_KINDS.join(' / '))
  }
  if (kind === 'next') {
    if (!ownKeysAre(value, ['kind'])) return invalid('INVALID_OUTCOME', 'next 只能包含 kind')
    return { ok: true, outcome: { kind: 'next' } }
  }
  if (kind === 'result') {
    if (!ownKeysAre(value, ['kind', 'value']) || !Object.hasOwn(value, 'value')) {
      return invalid('INVALID_OUTCOME', 'result 必须包含 value，且只能包含 kind/value')
    }
    // An own key is not enough: `{ kind:'result', value: undefined }` would
    // otherwise produce a successful outcome carrying no value at all. A JSON
    // `null` stays legal because the Host accepts it as a real result value.
    if (value.value === undefined) {
      return invalid('INVALID_OUTCOME', 'result.value 不能是 undefined')
    }
    if (isAlwaysAllowOutcomeValue(value.value)) {
      return blocked('ALWAYS_ALLOW_UNSUPPORTED', ALWAYS_ALLOW_REASON)
    }
    return { ok: true, outcome: { kind: 'result', value: cloneJson(value.value) } }
  }
  // kind === 'rejected'
  if (!ownKeysAre(value, ['kind', 'error'])) return invalid('INVALID_OUTCOME', 'rejected 必须包含 error')
  const error = normalizeRejection(value.error)
  if (!error.ok) return error
  return { ok: true, outcome: { kind: 'rejected', error: error.error } }
}

function normalizeRejection(value) {
  if (!isRecord(value)) return invalid('INVALID_REJECTION', 'rejected.error 必须是对象')
  if (!ownKeysAre(value, ['name', 'message', 'code', 'details'])) {
    return invalid('INVALID_REJECTION', 'rejected.error 含未知字段')
  }
  const name = nonEmptyString(value.name) || 'Error'
  const message = nonEmptyString(value.message)
  if (!message) return invalid('INVALID_REJECTION', 'rejected.error.message 必填')
  const error = { name, message }
  const code = optionalString(value.code)
  if (code) error.code = code
  if (Object.hasOwn(value, 'details')) {
    if (!isRecord(value.details) && !Array.isArray(value.details)) {
      return invalid('INVALID_REJECTION', 'rejected.error.details 必须是 JSON 数据')
    }
    error.details = cloneJson(value.details)
  }
  return { ok: true, error }
}

/**
 * Map an approval card decision to the exact Host result outcome.
 *
 * `allowed-once` and `rejected` are result values, not outcome kinds. `next`
 * hands the request to the next answerer without claiming a decision.
 *
 * @param {unknown} decision `allowed-once` | `rejected` | `next`
 * @returns normalized outcome or explicit blocked/invalid result
 */
export function approvalOutcome(decision) {
  if (isRecord(decision)) {
    const normalized = normalizeOutcome(decision)
    if (!normalized.ok) return normalized
    if (normalized.outcome.kind === 'next') return normalized
    if (
      normalized.outcome.kind === 'result' &&
      (normalized.outcome.value === 'allowed-once' || normalized.outcome.value === 'rejected')
    ) {
      return normalized
    }
    return invalid(
      'INVALID_APPROVAL_DECISION',
      '审批决定必须是 ' + APPROVAL_DECISIONS.join(' / ') + '；收到 ' + JSON.stringify(decision),
    )
  }
  const value = nonEmptyString(decision)
  if (value === 'next' || value === 'delegate') {
    return { ok: true, outcome: { kind: 'next' } }
  }
  if (value === 'allowed-once' || value === 'rejected') {
    return { ok: true, outcome: { kind: 'result', value } }
  }
  if (isAlwaysAllowValue(value)) return blocked('ALWAYS_ALLOW_UNSUPPORTED', ALWAYS_ALLOW_REASON)
  return invalid(
    'INVALID_APPROVAL_DECISION',
    '审批决定必须是 ' + APPROVAL_DECISIONS.join(' / ') + '；收到 ' + JSON.stringify(decision),
  )
}

/**
 * Reshape a legacy answer payload into the answers array `normalizeAnswers`
 * validates.
 *
 * Historical callers and a `question` row rendered from the session log may
 * hand over an already-normalized array, a canonical `{answers}` batch, or the
 * old `{questionId: labels}` map. This function only reshapes: a missing or
 * unknown payload becomes `[]` and is refused by the normalizer instead of being
 * fabricated into a successful answer.
 *
 * An object that owns the `answers` key is always read as the canonical batch,
 * never as a question-id map: `{ answers: 'x' }` is malformed and becomes `[]`
 * instead of a fabricated question whose id is the literal key `answers`.
 * Legacy map values must be a label list or one scalar label; any other value
 * (`null`, objects, functions) refuses the whole payload, because
 * `String(value)` would turn it into a fake selection.
 *
 * @param {unknown} answers answer callback payload
 * @returns {Array<object>} answers array (possibly empty)
 */
export function legacyAnswerBatch(answers) {
  if (Array.isArray(answers)) return answers
  if (!isRecord(answers)) return []
  if (Object.hasOwn(answers, 'answers')) {
    return Array.isArray(answers.answers) ? answers.answers : []
  }
  const batch = []
  for (const id of Object.keys(answers)) {
    const value = answers[id]
    if (Array.isArray(value)) {
      batch.push({ id, selected: value })
      continue
    }
    if (isLegacyAnswerScalar(value)) {
      batch.push({ id, selected: [String(value)] })
      continue
    }
    return []
  }
  return batch
}

/**
 * Normalize one question answer batch.
 *
 * `selected` holds the option labels, exactly as the Host schema defines
 * (`AskUserQuestionAnswerItem`). Empty selection is legal; empty custom text is
 * omitted so `custom?` only appears for real free text.
 *
 * @param {unknown} input `{answers:[...]}` or the answers array
 * @returns `{ok:true,answers}` or an invalid result
 */
export function normalizeAnswers(input) {
  const list = isRecord(input) && Array.isArray(input.answers) ? input.answers : input
  if (!Array.isArray(list) || list.length === 0) {
    return invalid('BAD_ANSWERS', 'answers 必须是非空数组')
  }
  const answers = []
  const seen = new Set()
  for (const item of list) {
    if (!isRecord(item)) return invalid('BAD_ANSWERS', 'answers 每一项必须是对象')
    if (!ownKeysAre(item, ['id', 'selected', 'custom'])) {
      return invalid('BAD_ANSWERS', 'answers 每一项含未知字段')
    }
    const id = nonEmptyString(item.id)
    if (!id) return invalid('BAD_ANSWERS', 'answers.id 必填')
    if (seen.has(id)) return invalid('BAD_ANSWERS', 'answers.id 不能重复：' + id)
    const selected = normalizeSelected(item.selected)
    if (!selected.ok) return invalid('BAD_ANSWERS', selected.reason)
    if (Object.hasOwn(item, 'custom') && typeof item.custom !== 'string') {
      return invalid('BAD_ANSWERS', 'answers.custom 必须是字符串')
    }
    const answer = { id, selected: selected.selected }
    const custom = typeof item.custom === 'string' ? item.custom.trim() : ''
    if (custom) answer.custom = custom
    answers.push(answer)
    seen.add(id)
  }
  return { ok: true, answers }
}

/**
 * Map a question card answer batch to the exact Host result outcome.
 *
 * An outcome-shaped input is re-validated: `result.value` must be the canonical
 * `{answers:[...]}` batch, so a hand-built or malformed result cannot pretend to
 * be a delivered answer. `next` delegates without claiming a decision.
 *
 * @param {unknown} input `{answers:[...]}`, an answers array, an outcome, or `next`
 * @returns normalized outcome or explicit invalid/blocked result
 */
export function questionOutcome(input) {
  if (input === 'next') return { ok: true, outcome: { kind: 'next' } }
  if (isRecord(input) && nonEmptyString(input.kind)) {
    const normalized = normalizeOutcome(input)
    if (!normalized.ok) return normalized
    if (normalized.outcome.kind !== 'result') return normalized
    const value = normalized.outcome.value
    if (!isRecord(value) || !Object.hasOwn(value, 'answers')) {
      return invalid('BAD_QUESTION_RESULT', '提问 result.value 必须包含 answers')
    }
    if (!ownKeysAre(value, ['answers'])) {
      return invalid('BAD_QUESTION_RESULT', '提问 result.value 只能包含 answers')
    }
    const answers = normalizeAnswers(value.answers)
    if (!answers.ok) return answers
    return { ok: true, outcome: { kind: 'result', value: { answers: answers.answers } } }
  }
  const answers = normalizeAnswers(input)
  if (!answers.ok) return answers
  return { ok: true, outcome: { kind: 'result', value: { answers: answers.answers } } }
}

function draftEntry(draft, id) {
  const entry = isRecord(draft) && Object.hasOwn(draft, id) && isRecord(draft[id]) ? draft[id] : null
  return {
    selected: entry && Array.isArray(entry.selected) ? entry.selected.slice() : [],
    custom: entry && typeof entry.custom === 'string' ? entry.custom : '',
  }
}

function questionOptionLabels(question) {
  const labels = []
  for (const option of Array.isArray(question.options) ? question.options : []) {
    const label = isRecord(option)
      ? nonEmptyString(option.label) || nonEmptyString(option.value)
      : nonEmptyString(option)
    if (label && labels.indexOf(label) < 0) labels.push(label)
  }
  return labels
}

/**
 * Build the empty draft for one question card. The draft is keyed by question
 * id: `{ [id]: { selected: [], custom: '' } }`. Duplicated ids are skipped here
 * because the request normalizer refuses them before a card can be rendered.
 *
 * @param {unknown} input normalized questions array or `{questions}`
 * @returns plain JSON draft object
 */
export function createQuestionDraft(input) {
  const questions = Array.isArray(input)
    ? input
    : isRecord(input) && Array.isArray(input.questions)
      ? input.questions
      : []
  const draft = {}
  for (const question of questions) {
    if (!isRecord(question)) continue
    const id = nonEmptyString(question.id)
    if (!id || Object.hasOwn(draft, id)) continue
    // defineProperty keeps a literal `__proto__` id as data instead of invoking
    // the prototype setter; the draft must always stay a plain JSON object.
    Object.defineProperty(draft, id, {
      value: { selected: [], custom: '' },
      enumerable: true,
      configurable: true,
      writable: true,
    })
  }
  return draft
}

/**
 * Pure single/multi-select transition for one option button.
 *
 * - multi-select toggles the label in place (selection order is preserved);
 * - single-select replaces the current label, and clicking the active label
 *   clears it so an empty selection stays reachable;
 * - a label that is not one of the question's rendered options is ignored, so a
 *   missing or dropped option value can never become a fake selection.
 *
 * @param {unknown} draft current question draft
 * @param {unknown} question normalized question
 * @param {unknown} label clicked option label
 * @returns next draft (the same object when the click changes nothing)
 */
export function toggleQuestionOption(draft, question, label) {
  const base = isRecord(draft) ? draft : {}
  if (!isRecord(question)) return base
  const id = nonEmptyString(question.id)
  const wanted = nonEmptyString(label)
  if (!id || !wanted) return base
  if (!isRecord(draft) || !Object.hasOwn(draft, id)) return base
  if (questionOptionLabels(question).indexOf(wanted) < 0) return base
  const current = draftEntry(base, id)
  let selected
  if (question.multiSelect === true) {
    selected =
      current.selected.indexOf(wanted) >= 0
        ? current.selected.filter((item) => item !== wanted)
        : current.selected.concat([wanted])
  } else {
    selected = current.selected.length === 1 && current.selected[0] === wanted ? [] : [wanted]
  }
  return { ...base, [id]: { selected, custom: current.custom } }
}

/**
 * Pure custom-text transition. The raw text is kept while typing; the answer
 * builder trims it and omits blank text.
 *
 * @param {unknown} draft current question draft
 * @param {unknown} questionId question id
 * @param {unknown} text input value
 * @returns next draft (the same object when the value is unchanged)
 */
export function setQuestionCustom(draft, questionId, text) {
  const base = isRecord(draft) ? draft : {}
  const id = nonEmptyString(questionId)
  if (!id) return base
  if (!isRecord(draft) || !Object.hasOwn(draft, id)) return base
  const current = draftEntry(base, id)
  const custom = typeof text === 'string' ? text : text === undefined || text === null ? '' : String(text)
  if (current.custom === custom) return base
  return { ...base, [id]: { selected: current.selected, custom } }
}

/**
 * Build the canonical answer batch the card submits.
 *
 * Empty selection is a real answer (`selected: []`) and empty/blank custom text
 * is omitted. Every question must be answered exactly once; selections must be
 * actual option labels, and a single-select question accepts at most one. This
 * is the exact data handed to `questionOutcome`, so the card cannot submit a
 * batch that differs from the Host contract.
 *
 * @param {unknown} questions normalized questions
 * @param {unknown} draft card draft
 * @returns `{ok:true,answers}` or an explicit invalid result
 */
export function buildQuestionAnswers(questions, draft) {
  if (!Array.isArray(questions) || questions.length === 0) {
    return invalid('NO_QUESTIONS', '没有可回答的问题')
  }
  const seen = new Set()
  const answers = []
  for (let index = 0; index < questions.length; index += 1) {
    const question = questions[index]
    if (!isRecord(question)) return invalid('BAD_QUESTION', 'questions[' + index + '] 必须是对象')
    const id = nonEmptyString(question.id)
    if (!id) return invalid('BAD_QUESTION', 'questions[' + index + '].id 必填')
    if (seen.has(id)) return invalid('DUPLICATE_QUESTION_ID', '问题 id 不能重复：' + id)
    seen.add(id)
    const rawEntry = isRecord(draft) && Object.hasOwn(draft, id) && isRecord(draft[id]) ? draft[id] : null
    if (rawEntry && Object.hasOwn(rawEntry, 'selected') && !Array.isArray(rawEntry.selected)) {
      return invalid('BAD_SELECTION', id + ' 的 selected 必须是字符串数组')
    }
    if (rawEntry && Object.hasOwn(rawEntry, 'custom') && typeof rawEntry.custom !== 'string') {
      return invalid('BAD_CUSTOM_TEXT', id + ' 的 custom 必须是字符串')
    }
    const current = draftEntry(draft, id)
    const optionLabels = questionOptionLabels(question)
    const selected = []
    const seenLabels = new Set()
    for (const raw of current.selected) {
      if (typeof raw !== 'string') return invalid('BAD_SELECTION', id + ' 的 selected 必须是字符串数组')
      const label = raw.trim()
      if (!label) return invalid('BAD_SELECTION', id + ' 的 selected 不能为空')
      if (seenLabels.has(label)) return invalid('DUPLICATE_SELECTION', id + ' 的 selected 重复：' + label)
      if (optionLabels.indexOf(label) < 0) {
        return invalid('UNKNOWN_OPTION_VALUE', id + ' 的选项不存在：' + label)
      }
      seenLabels.add(label)
      selected.push(label)
    }
    if (question.multiSelect !== true && selected.length > 1) {
      return invalid('SINGLE_SELECT_CONFLICT', id + ' 是单选，只能有一个 selected')
    }
    const answer = { id, selected }
    const custom = current.custom.trim()
    if (custom) answer.custom = custom
    answers.push(answer)
  }
  return { ok: true, answers }
}

/**
 * Map the current card draft to the exact Host outcome.
 *
 * The card calls this and then `respond`; an invalid result is surfaced as a
 * tip, never converted into a result outcome.
 *
 * @param {unknown} questions normalized questions
 * @param {unknown} draft card draft
 * @returns normalized outcome or explicit invalid result
 */
export function questionCardOutcome(questions, draft) {
  const built = buildQuestionAnswers(questions, draft)
  if (!built.ok) return built
  return questionOutcome({ answers: built.answers })
}
