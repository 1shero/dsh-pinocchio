/**
 * Question card matrix smoke test — run with
 * `node test/question-matrix.smoke.mjs`.
 *
 * The card is exported as a factory from `src/ai/unit-view.js` and mounted here
 * with a minimal React hook stub. Every assertion below runs the real
 * component: real option/input click handlers, the real draft reducers from
 * `src/ai/interactive.js`, and the exact outcome the card hands to its
 * `respond` function (the native pending carrier's `answer()` in the panel).
 *
 * Covered matrix:
 * - single-select replace/clear, multi-select toggle-on/toggle-off/order,
 *   custom text, blank custom text, empty selection, custom-only questions,
 *   multiple questions in one card and independent drafts;
 * - `next`/always-allow UI options are intentionally absent from approval and
 *   question cards; intent labels remain preserved;
 * - the submitting, failed and retried states: failed cards keep the draft,
 *   stay mounted and can be answered again.
 *
 * No browser, Playwright, Host or GUI is used.
 */
import { strict as assert } from 'node:assert'
import { createInteractiveCard } from '../src/ai/unit-view.js'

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

/* --------------------------------------------------------------------- */
/* Minimal renderer: h() and the only React hook the card uses.           */
/* --------------------------------------------------------------------- */

const h = (type, props, ...children) => ({
  type,
  props: props || {},
  children: children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false),
})

function createHookRuntime() {
  const slots = []
  let cursor = 0
  let dirty = false
  return {
    React: {
      useState(initial) {
        const position = cursor
        cursor += 1
        if (!(position in slots)) {
          slots[position] = typeof initial === 'function' ? initial() : initial
        }
        return [
          slots[position],
          (next) => {
            const value = typeof next === 'function' ? next(slots[position]) : next
            if (Object.is(value, slots[position])) return
            slots[position] = value
            dirty = true
          },
        ]
      },
    },
    begin() {
      cursor = 0
      dirty = false
    },
    get dirty() {
      return dirty
    },
  }
}

/**
 * Mount the real card component. `respond` defaults to a delivered answer and
 * records every call; a custom responder still has its calls recorded first.
 */
function mountCard(entry, options = {}) {
  const runtime = createHookRuntime()
  const tips = []
  const calls = []
  const responder = typeof options.respond === 'function' ? options.respond : () => Promise.resolve({ ok: true })
  const respond = (eventId, outcome) => {
    calls.push({ eventId, outcome })
    return responder(eventId, outcome)
  }
  const Card = createInteractiveCard({
    h,
    React: runtime.React,
    setTip: (text) => tips.push(String(text)),
  })
  const props = { entry, respond: options.noRespond ? undefined : respond }
  let tree
  const render = () => {
    runtime.begin()
    tree = Card(props)
  }
  render()
  return {
    get tree() {
      return tree
    },
    tips,
    calls,
    setEntry(nextEntry) {
      props.entry = nextEntry
      render()
    },
    async flush() {
      // Let the responder promise chain settle, then re-render every pending
      // useState update until the card is stable.
      await Promise.resolve()
      await new Promise((resolve) => setTimeout(resolve, 0))
      let guard = 0
      while (runtime.dirty && guard < 8) {
        render()
        await Promise.resolve()
        guard += 1
      }
    },
  }
}

/* --------------------------------------------------------------------- */
/* Tree helpers                                                          */
/* --------------------------------------------------------------------- */

function walk(node, visit) {
  if (!node || typeof node !== 'object') return
  visit(node)
  for (const child of node.children || []) walk(child, visit)
}

function nodes(tree, predicate) {
  const found = []
  walk(tree, (node) => {
    if (predicate(node)) found.push(node)
  })
  return found
}

function classList(node) {
  return String(node.props.className || '')
    .split(/\s+/)
    .filter(Boolean)
}

function hasClass(node, name) {
  return classList(node).includes(name)
}

function byClass(tree, name) {
  return nodes(tree, (node) => hasClass(node, name))
}

function oneByClass(tree, name) {
  const found = byClass(tree, name)
  if (found.length !== 1) throw new Error('expected one .' + name + ', got ' + found.length)
  return found[0]
}

function textOf(node) {
  if (typeof node === 'string') return node
  if (!node || typeof node !== 'object') return ''
  return (node.children || []).map(textOf).join('')
}

function buttons(tree) {
  return nodes(tree, (node) => node.type === 'button')
}

function buttonByAction(tree, action) {
  const found = buttons(tree).filter((node) => node.props['data-action'] === action)
  if (found.length !== 1) throw new Error('expected one [' + action + '] button, got ' + found.length)
  return found[0]
}

function buttonByDecision(tree, decision) {
  const found = buttons(tree).filter((node) => node.props['data-decision'] === decision)
  if (found.length !== 1) throw new Error('expected one [' + decision + '] decision, got ' + found.length)
  return found[0]
}

function questionItems(tree) {
  return byClass(tree, 'fm-ai-question-item')
}

function itemById(tree, id) {
  const found = questionItems(tree).filter((node) => node.props['data-question-id'] === id)
  if (found.length !== 1) throw new Error('expected one question ' + id + ', got ' + found.length)
  return found[0]
}

function optionButtons(item) {
  const groups = byClass(item, 'fm-ai-card-options')
  if (groups.length === 0) return []
  if (groups.length !== 1) throw new Error('expected one option group, got ' + groups.length)
  return buttons(groups[0])
}

function inputOf(item) {
  return oneByClass(item, 'fm-dialog-input')
}

function click(node) {
  if (!node || node.type !== 'button') throw new Error('click target is not a button')
  if (node.props.disabled) throw new Error('click target is disabled: ' + JSON.stringify(textOf(node)))
  node.props.onClick()
}

function typeInto(input, value) {
  if (!input || input.type !== 'input') throw new Error('type target is not an input')
  if (input.props.disabled) throw new Error('type target is disabled')
  input.props.onChange({ target: { value } })
}

function lastCall(card) {
  return card.calls[card.calls.length - 1]
}

function lastOutcome(card) {
  return lastCall(card).outcome
}

function lastAnswers(card) {
  return lastOutcome(card).value.answers
}

/* --------------------------------------------------------------------- */
/* Fixtures: the normalized entry the native pending card renders          */
/* --------------------------------------------------------------------- */

function questionEntry(questions, options = {}) {
  const request = { questions }
  if (options.intent !== undefined) request.intent = options.intent
  return {
    eventId: options.eventId || 'evt-question',
    kind: 'question',
    status: 'pending',
    title: '提问',
    detail: questions[0] ? String(questions[0].question || '') : '',
    request,
  }
}

function approvalEntry(request = {}) {
  const payload = Object.assign({ toolName: 'pwsh' }, request)
  return {
    eventId: 'evt-approval',
    kind: 'approval',
    status: 'pending',
    title: payload.toolName,
    detail: payload.displayReason || payload.reason || '',
    request: payload,
  }
}

/* --------------------------------------------------------------------- */
/* Single-select: replace, clear, empty selection, custom text            */
/* --------------------------------------------------------------------- */

console.log('single-select')

const single = mountCard(
  questionEntry([
    {
      id: 'q1',
      question: '选择目标目录',
      header: '目录',
      detail: '只会写入这个目录',
      options: [{ label: 'A', description: '方案 A' }, { label: 'B' }],
    },
  ]),
)
let tree = single.tree
let root = oneByClass(tree, 'fm-ai-question')
eq('card root is an interactive question card', classList(root).includes('fm-ai-card'), true)
eq('card exposes its kind', root.props['data-interactive-kind'], 'question')
eq('card is pending', root.props['data-interactive-status'], 'pending')
eq('card is not busy', root.props['aria-busy'], 'false')
eq('card exposes its question count', root.props['data-question-count'], 1)
let item = oneByClass(tree, 'fm-ai-question-item')
eq('question id is exposed', item.props['data-question-id'], 'q1')
eq('question index is exposed', item.props['data-question-index'], 0)
eq('single-select kind is exposed', item.props['data-question-kind'], 'single')
eq('header is the short label', textOf(oneByClass(item, 'fm-ai-question-label')), '目录')
eq('full question text follows the header', textOf(oneByClass(item, 'fm-ai-question-text')), '选择目标目录')
eq('question detail is rendered', textOf(oneByClass(item, 'fm-ai-meta')), '只会写入这个目录')
let options = optionButtons(item)
eq('both options render', options.map(textOf), ['A', 'B'])
eq(
  'option labels are exposed',
  options.map((node) => node.props['data-option-label']),
  ['A', 'B'],
)
eq(
  'options start unpressed',
  options.map((node) => node.props['aria-pressed']),
  ['false', 'false'],
)
eq('option description is exposed as a title', options[0].props.title, '方案 A')
eq('option description is exposed as data', options[0].props['data-option-description'], '方案 A')
ok('option without description has no title', options[1].props.title === undefined)
ok(
  'options start without selected style',
  options.every((node) => node.props.style === undefined),
)
eq('selected count starts at zero', oneByClass(item, 'fm-ai-card-options').props['data-selected-count'], 0)

click(options[0])
await single.flush()
tree = single.tree
item = oneByClass(tree, 'fm-ai-question-item')
options = optionButtons(item)
eq('single-select click presses the option', options[0].props['aria-pressed'], 'true')
eq('single-select click selects the option', options[0].props['data-selected'], 'true')
eq('single-select click marks the active class', classList(options[0]).includes('active'), true)
ok(
  'single-select click applies the selected style',
  options[0].props.style && options[0].props.style.color === 'var(--dsw-alias-brand-primary)',
)
eq('the other option stays unpressed', options[1].props['aria-pressed'], 'false')
eq('the option group counts the selection', oneByClass(item, 'fm-ai-card-options').props['data-selected-count'], 1)
click(buttonByAction(tree, 'submit'))
await single.flush()
eq('submit targets the card event id', lastCall(single).eventId, 'evt-question')
eq('single-select submits the clicked label', lastOutcome(single), {
  kind: 'result',
  value: { answers: [{ id: 'q1', selected: ['A'] }] },
})
eq('a delivered answer produces no tip', single.tips, [])

click(optionButtons(oneByClass(single.tree, 'fm-ai-question-item'))[1])
await single.flush()
eq(
  'single-select replaces the previous label',
  optionButtons(oneByClass(single.tree, 'fm-ai-question-item')).map((node) => node.props['aria-pressed']),
  ['false', 'true'],
)
click(buttonByAction(single.tree, 'submit'))
await single.flush()
eq('the replacement label is the submitted answer', lastAnswers(single), [{ id: 'q1', selected: ['B'] }])

click(optionButtons(oneByClass(single.tree, 'fm-ai-question-item'))[1])
await single.flush()
options = optionButtons(oneByClass(single.tree, 'fm-ai-question-item'))
eq(
  'clicking the active single option clears it',
  options.map((node) => node.props['aria-pressed']),
  ['false', 'false'],
)
click(buttonByAction(single.tree, 'submit'))
await single.flush()
eq('an empty selection is still a legal answer', lastAnswers(single), [{ id: 'q1', selected: [] }])

let input = inputOf(oneByClass(single.tree, 'fm-ai-question-item'))
eq('custom input is bound to the question', input.props['data-question-custom'], 'q1')
eq('custom placeholder says it is optional when options exist', input.props.placeholder, '自定义答案（可选）')
typeInto(input, '  自定义  ')
await single.flush()
eq(
  'custom text stays raw while typing',
  inputOf(oneByClass(single.tree, 'fm-ai-question-item')).props.value,
  '  自定义  ',
)
click(buttonByAction(single.tree, 'submit'))
await single.flush()
eq('custom text is trimmed into the answer', lastAnswers(single), [{ id: 'q1', selected: [], custom: '自定义' }])

typeInto(inputOf(oneByClass(single.tree, 'fm-ai-question-item')), '   ')
await single.flush()
click(buttonByAction(single.tree, 'submit'))
await single.flush()
eq('blank custom text is omitted from the answer', lastAnswers(single), [{ id: 'q1', selected: [] }])
ok('blank custom text leaves no custom key', !Object.hasOwn(lastAnswers(single)[0], 'custom'))

/* --------------------------------------------------------------------- */
/* Multi-select: toggle on/off, order, empty selection                    */
/* --------------------------------------------------------------------- */

console.log('multi-select')

const multi = mountCard(
  questionEntry([
    {
      id: 'tags',
      question: '选择标签',
      multiSelect: true,
      options: [{ label: 'X' }, { label: 'Y' }, { label: 'Z' }],
    },
  ]),
)
const multiItem = oneByClass(multi.tree, 'fm-ai-question-item')
eq('multi-select kind is exposed', multiItem.props['data-question-kind'], 'multi')

click(optionButtons(multiItem)[0])
await multi.flush()
click(optionButtons(oneByClass(multi.tree, 'fm-ai-question-item'))[1])
await multi.flush()
let multiOptions = optionButtons(oneByClass(multi.tree, 'fm-ai-question-item'))
eq(
  'multi-select keeps both labels pressed',
  multiOptions.map((node) => node.props['aria-pressed']),
  ['true', 'true', 'false'],
)
eq(
  'multi-select counts both selected labels',
  oneByClass(oneByClass(multi.tree, 'fm-ai-question-item'), 'fm-ai-card-options').props['data-selected-count'],
  2,
)
click(buttonByAction(multi.tree, 'submit'))
await multi.flush()
eq('multi-select submits labels in click order', lastAnswers(multi), [{ id: 'tags', selected: ['X', 'Y'] }])

click(optionButtons(oneByClass(multi.tree, 'fm-ai-question-item'))[0])
await multi.flush()
click(buttonByAction(multi.tree, 'submit'))
await multi.flush()
eq('clicking a selected multi label toggles it off', lastAnswers(multi), [{ id: 'tags', selected: ['Y'] }])

click(optionButtons(oneByClass(multi.tree, 'fm-ai-question-item'))[1])
await multi.flush()
multiOptions = optionButtons(oneByClass(multi.tree, 'fm-ai-question-item'))
eq(
  'multi-select can return to an empty selection',
  multiOptions.map((node) => node.props['aria-pressed']),
  ['false', 'false', 'false'],
)
click(buttonByAction(multi.tree, 'submit'))
await multi.flush()
eq('an empty multi selection stays selected:[]', lastAnswers(multi), [{ id: 'tags', selected: [] }])

click(optionButtons(oneByClass(multi.tree, 'fm-ai-question-item'))[1])
await multi.flush()
click(optionButtons(oneByClass(multi.tree, 'fm-ai-question-item'))[0])
await multi.flush()
multiOptions = optionButtons(oneByClass(multi.tree, 'fm-ai-question-item'))
ok('re-selected multi options keep their selected style', multiOptions[0].props.style && multiOptions[1].props.style)
click(buttonByAction(multi.tree, 'submit'))
await multi.flush()
eq('multi-select re-selection order is the new click order', lastAnswers(multi), [{ id: 'tags', selected: ['Y', 'X'] }])

/* --------------------------------------------------------------------- */
/* Custom-only question and empty answers                                 */
/* --------------------------------------------------------------------- */

console.log('custom-only and empty')

const customOnly = mountCard(questionEntry([{ id: 'note', question: '补充说明' }]))
const customItem = oneByClass(customOnly.tree, 'fm-ai-question-item')
eq('custom-only question renders no options group', optionButtons(customItem), [])
eq('custom-only placeholder is not optional', inputOf(customItem).props.placeholder, '自定义答案')
click(buttonByAction(customOnly.tree, 'submit'))
await customOnly.flush()
eq('custom-only empty answer submits selected:[]', lastAnswers(customOnly), [{ id: 'note', selected: [] }])
typeInto(inputOf(oneByClass(customOnly.tree, 'fm-ai-question-item')), '  说明  ')
await customOnly.flush()
click(buttonByAction(customOnly.tree, 'submit'))
await customOnly.flush()
eq('custom-only answer trims the text', lastAnswers(customOnly), [{ id: 'note', selected: [], custom: '说明' }])
typeInto(inputOf(oneByClass(customOnly.tree, 'fm-ai-question-item')), '')
await customOnly.flush()
click(buttonByAction(customOnly.tree, 'submit'))
await customOnly.flush()
eq('clearing custom text returns to an empty answer', lastAnswers(customOnly), [{ id: 'note', selected: [] }])

/* --------------------------------------------------------------------- */
/* Multiple questions in one card                                         */
/* --------------------------------------------------------------------- */

console.log('multiple questions')

const multiEntry = questionEntry([
  { id: 'q1', question: '选择目标目录', header: '目录', options: [{ label: 'A' }, { label: 'B' }] },
  { id: 'q2', question: '选择标签', multiSelect: true, options: [{ label: 'X' }, { label: 'Y' }] },
  { id: 'q3', question: '补充说明' },
])
const multiCard = mountCard(multiEntry)
const items = questionItems(multiCard.tree)
eq(
  'every question renders',
  items.map((node) => node.props['data-question-id']),
  ['q1', 'q2', 'q3'],
)
eq(
  'question indexes stay in request order',
  items.map((node) => node.props['data-question-index']),
  [0, 1, 2],
)
eq(
  'each question keeps its own kind',
  items.map((node) => node.props['data-question-kind']),
  ['single', 'multi', 'single'],
)

click(optionButtons(itemById(multiCard.tree, 'q1'))[0])
await multiCard.flush()
click(optionButtons(itemById(multiCard.tree, 'q2'))[0])
await multiCard.flush()
click(optionButtons(itemById(multiCard.tree, 'q2'))[1])
await multiCard.flush()
typeInto(inputOf(itemById(multiCard.tree, 'q2')), '  多选备注  ')
await multiCard.flush()
typeInto(inputOf(itemById(multiCard.tree, 'q3')), '自定义')
await multiCard.flush()
eq(
  'selections and custom text are independent per question',
  optionButtons(itemById(multiCard.tree, 'q1')).map((node) => node.props['aria-pressed']),
  ['true', 'false'],
)
eq(
  'the second question keeps both multi labels',
  optionButtons(itemById(multiCard.tree, 'q2')).map((node) => node.props['aria-pressed']),
  ['true', 'true'],
)
click(buttonByAction(multiCard.tree, 'submit'))
await multiCard.flush()
eq('the multi-question payload follows request order and trims text', lastOutcome(multiCard), {
  kind: 'result',
  value: {
    answers: [
      { id: 'q1', selected: ['A'] },
      { id: 'q2', selected: ['X', 'Y'], custom: '多选备注' },
      { id: 'q3', selected: [], custom: '自定义' },
    ],
  },
})

const emptyMultiCard = mountCard(multiEntry)
click(buttonByAction(emptyMultiCard.tree, 'submit'))
await emptyMultiCard.flush()
eq('an untouched multi-question card submits one empty answer each', lastAnswers(emptyMultiCard), [
  { id: 'q1', selected: [] },
  { id: 'q2', selected: [] },
  { id: 'q3', selected: [] },
])

/* --------------------------------------------------------------------- */
/* Busy, failed and retried states                                        */
/* --------------------------------------------------------------------- */

console.log('busy and failed states')

const baseEntry = questionEntry([
  {
    id: 'q1',
    question: '继续吗？',
    options: [{ label: '是' }, { label: '否' }],
  },
])
const busyEntry = Object.assign({}, baseEntry, { status: 'submitting' })
const busyCard = mountCard(busyEntry)
root = oneByClass(busyCard.tree, 'fm-ai-question')
eq('a submitting card is busy', root.props['aria-busy'], 'true')
eq('a submitting card exposes its status', root.props['data-interactive-status'], 'submitting')
eq('a submitting card shows the sending status', textOf(oneByClass(busyCard.tree, 'fm-ai-meta')), '发送中…')
ok(
  'submitting disables every option',
  optionButtons(oneByClass(busyCard.tree, 'fm-ai-question-item')).every((node) => node.props.disabled === true),
)
ok(
  'submitting disables the custom input',
  inputOf(oneByClass(busyCard.tree, 'fm-ai-question-item')).props.disabled === true,
)
ok('submitting disables submit', buttonByAction(busyCard.tree, 'submit').props.disabled === true)
eq('a disabled submit sends nothing', busyCard.calls.length, 0)

const failedEntry = Object.assign({}, baseEntry, { status: 'failed', error: 'HTTP 502' })
const failedCard = mountCard(failedEntry)
root = oneByClass(failedCard.tree, 'fm-ai-question')
eq('a failed card keeps its event', root.props['data-event-id'], 'evt-question')
eq('a failed card exposes its status', root.props['data-interactive-status'], 'failed')
eq('a failed card shows the error', textOf(oneByClass(failedCard.tree, 'fm-ai-meta')), 'HTTP 502')
eq(
  'a failed card exposes the error for tests',
  oneByClass(failedCard.tree, 'fm-ai-meta').props['data-interactive-error'],
  'HTTP 502',
)
ok(
  'a failed card re-enables its options',
  optionButtons(oneByClass(failedCard.tree, 'fm-ai-question-item')).every((node) => node.props.disabled === false),
)
ok(
  'a failed card re-enables the custom input',
  inputOf(oneByClass(failedCard.tree, 'fm-ai-question-item')).props.disabled === false,
)
ok('a failed card re-enables submit', buttonByAction(failedCard.tree, 'submit').props.disabled === false)

click(optionButtons(oneByClass(failedCard.tree, 'fm-ai-question-item'))[1])
await failedCard.flush()
click(buttonByAction(failedCard.tree, 'submit'))
await failedCard.flush()
eq('a failed card can submit when retried', lastOutcome(failedCard), {
  kind: 'result',
  value: { answers: [{ id: 'q1', selected: ['否'] }] },
})
click(buttonByAction(failedCard.tree, 'submit'))
await failedCard.flush()
eq('a retry response is sent again with the same payload', failedCard.calls.length, 2)
eq('the retry payload is unchanged', lastOutcome(failedCard), failedCard.calls[0].outcome)

const deliveredFailure = mountCard(baseEntry, {
  respond: () => Promise.resolve({ ok: false, reason: '503 busy' }),
})
click(buttonByAction(deliveredFailure.tree, 'submit'))
await deliveredFailure.flush()
eq('a rejected response surfaces its reason', deliveredFailure.tips, ['503 busy'])
ok('the card stays mounted after a rejected response', byClass(deliveredFailure.tree, 'fm-ai-question').length === 1)
click(buttonByAction(deliveredFailure.tree, 'submit'))
await deliveredFailure.flush()
eq('a rejected response stays retryable', deliveredFailure.calls.length, 2)

const thrown = mountCard(baseEntry, {
  respond: () => {
    throw new Error('同步失败')
  },
})
click(buttonByAction(thrown.tree, 'submit'))
await thrown.flush()
eq('a synchronous responder error becomes a tip', thrown.tips, ['同步失败'])
ok('a synchronous responder error keeps the card mounted', byClass(thrown.tree, 'fm-ai-question').length === 1)

const rejected = mountCard(baseEntry, {
  respond: () => Promise.reject(new Error('network down')),
})
click(buttonByAction(rejected.tree, 'submit'))
await rejected.flush()
eq('a rejected responder promise becomes a tip', rejected.tips, ['network down'])

const missing = mountCard(baseEntry, { noRespond: true })
click(buttonByAction(missing.tree, 'submit'))
eq('a missing responder is reported', missing.tips, ['审批/提问通道不可用：没有应答函数'])

/* --------------------------------------------------------------------- */
/* No always-allow and intent preservation                                */
/* --------------------------------------------------------------------- */

console.log('no always-allow / intent')

const approval = mountCard(
  approvalEntry({
    toolName: 'pwsh',
    reason: 'echo hello',
    displayReason: '运行命令？',
  }),
)
root = oneByClass(approval.tree, 'fm-ai-approval')
eq('approval card exposes its kind', root.props['data-interactive-kind'], 'approval')
eq('approval title is the tool name', textOf(oneByClass(approval.tree, 'fm-ai-card-title')), 'pwsh')
eq('approval detail is rendered', textOf(oneByClass(approval.tree, 'fm-ai-pre')), '运行命令？')
const approvalButtons = buttons(approval.tree)
eq('approval offers exactly two decisions', approvalButtons.map(textOf), ['允许本次', '拒绝'])
eq(
  'approval decisions are the Host vocabulary',
  approvalButtons.map((node) => node.props['data-decision']),
  ['allowed-once', 'rejected'],
)
ok(
  'approval offers no always-allow button',
  !approvalButtons.some((node) => /always|总是|始终允许/i.test(textOf(node))),
)
click(buttonByDecision(approval.tree, 'allowed-once'))
await approval.flush()
eq('allow-once sends the real result value', lastOutcome(approval), { kind: 'result', value: 'allowed-once' })
click(buttonByDecision(approval.tree, 'rejected'))
await approval.flush()
eq('reject sends the real result value', lastOutcome(approval), { kind: 'result', value: 'rejected' })

const questionActions = buttons(single.tree).map(textOf)
ok('question card offers no always-allow button', !questionActions.some((text) => /always|总是|始终允许/i.test(text)))
ok(
  'question card keeps only the submit action',
  questionActions.includes('提交回答') && !questionActions.includes('交给其他界面'),
)

const intentCard = mountCard(
  questionEntry(
    [
      {
        id: 'q1',
        question: '继续吗？',
        options: [{ label: '是' }],
      },
    ],
    { intent: '  plan-review  ' },
  ),
)
root = oneByClass(intentCard.tree, 'fm-ai-question')
eq('plan-review intent is preserved', root.props['data-intent'], 'plan-review')
ok('plan-review intent keeps its class', classList(root).includes('fm-ai-intent-plan-review'))
eq('plan-review intent keeps its label', textOf(oneByClass(intentCard.tree, 'fm-ai-card-intent')), '计划确认')

const customIntent = mountCard(
  questionEntry(
    [
      {
        id: 'q1',
        question: '继续吗？',
      },
    ],
    { intent: 'review/plan check' },
  ),
)
root = oneByClass(customIntent.tree, 'fm-ai-question')
eq('unknown intent is preserved as data', root.props['data-intent'], 'review/plan check')
ok('unknown intent class is sanitized', classList(root).includes('fm-ai-intent-review-plan-check'))
eq(
  'unknown intent keeps a readable label',
  textOf(oneByClass(customIntent.tree, 'fm-ai-card-intent')),
  '意图：review/plan check',
)

const plainCard = mountCard(questionEntry([{ id: 'q1', question: '继续吗？' }]))
ok(
  'a card without intent has no intent data',
  oneByClass(plainCard.tree, 'fm-ai-question').props['data-intent'] === undefined,
)
eq('a card without intent renders no intent label', byClass(plainCard.tree, 'fm-ai-card-intent').length, 0)

/* --------------------------------------------------------------------- */
/* A failed card keeps the mounted draft and retries the same answer      */
/* --------------------------------------------------------------------- */

console.log('failed card keeps draft')

const lifecycleEntry = questionEntry(
  [
    {
      id: 'q1',
      question: '继续吗？',
      options: [{ label: '是' }, { label: '否' }],
    },
  ],
  { eventId: 'evt-lifecycle' },
)
const lifecycleCard = mountCard(lifecycleEntry)
click(optionButtons(oneByClass(lifecycleCard.tree, 'fm-ai-question-item'))[0])
await lifecycleCard.flush()
click(buttonByAction(lifecycleCard.tree, 'submit'))
await lifecycleCard.flush()
const cardOutcome = lastOutcome(lifecycleCard)
eq('the card outcome is canonical', cardOutcome, {
  kind: 'result',
  value: { answers: [{ id: 'q1', selected: ['是'] }] },
})

lifecycleCard.setEntry(Object.assign({}, lifecycleEntry, { status: 'failed', error: 'HTTP 503' }))
eq(
  'a failed card keeps the draft of the same mounted card',
  optionButtons(oneByClass(lifecycleCard.tree, 'fm-ai-question-item')).map((node) => node.props['aria-pressed']),
  ['true', 'false'],
)
eq(
  'a failed card shows the failure reason',
  oneByClass(lifecycleCard.tree, 'fm-ai-meta').props['data-interactive-error'],
  'HTTP 503',
)
click(buttonByAction(lifecycleCard.tree, 'submit'))
await lifecycleCard.flush()
eq('a failed card sends the same answer again', lastOutcome(lifecycleCard), cardOutcome)
eq('the retry is a second responder call', lifecycleCard.calls.length, 2)

lifecycleCard.setEntry(Object.assign({}, lifecycleEntry, { status: 'failed', error: 'edit' }))
click(optionButtons(oneByClass(lifecycleCard.tree, 'fm-ai-question-item'))[1])
await lifecycleCard.flush()
click(buttonByAction(lifecycleCard.tree, 'submit'))
await lifecycleCard.flush()
eq('editing a failed card sends the edited answer', lastOutcome(lifecycleCard), {
  kind: 'result',
  value: { answers: [{ id: 'q1', selected: ['否'] }] },
})

console.log('\nquestion matrix smoke: ' + checks + ' checks passed')
