/**
 * Native pending mirror card smoke test — run with
 * `node test/native-pending.smoke.mjs`.
 *
 * Playwright S33 exercises the mirror inside the GUI. This file covers the same
 * component without a browser: the real `createNativePendingCard` is mounted
 * with a tiny hook runtime, and every assertion runs its real render path.
 *
 * Covered:
 * - a PendingApproval renders the native title/reason and exactly two actions;
 * - clicking an action calls the carrier's public `answer(decision)` with the
 *   exact value (never an HTTP `$events/result` payload);
 * - the card becomes busy while the carrier promise is pending and a rejected
 *   answer keeps the card retryable with the host reason as a tip;
 * - a PendingQuestion renders its options and submits
 *   `{answers:[{id,selected,custom?}]}` through the same `answer()`.
 *
 * No browser, Playwright, Host or GUI is used.
 */
import { strict as assert } from 'node:assert'
import { createInteractiveCard, createNativePendingCard } from '../src/ai/unit-view.js'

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
/* A tiny hook runtime with per-component-instance slots.                 */
/* --------------------------------------------------------------------- */

function createRuntime() {
  const slots = new Map()
  let instance = 'root'
  let cursor = 0
  let dirty = false
  return {
    React: {
      useState(initial) {
        const key = instance + '#' + cursor
        cursor += 1
        if (!slots.has(key)) slots.set(key, typeof initial === 'function' ? initial() : initial)
        return [
          slots.get(key),
          (next) => {
            const value = typeof next === 'function' ? next(slots.get(key)) : next
            if (Object.is(value, slots.get(key))) return
            slots.set(key, value)
            dirty = true
          },
        ]
      },
    },
    enter(path) {
      instance = path
      cursor = 0
    },
    begin() {
      dirty = false
    },
    get dirty() {
      return dirty
    },
  }
}

const h = (type, props, ...children) => ({
  type,
  props: props || {},
  children: children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false),
})

/**
 * Render function components into a plain element tree. Component instances are
 * keyed by their tree path so two nested components never share hook slots.
 */
function instantiate(node, path, runtime) {
  if (node === null || node === undefined || node === false) return null
  if (Array.isArray(node)) {
    return node.map((child, index) => instantiate(child, path + '.' + index, runtime)).filter((child) => child !== null)
  }
  if (typeof node !== 'object') return node
  if (typeof node.type === 'function') {
    runtime.enter(path)
    return instantiate(node.type(node.props), path + '/c', runtime)
  }
  return {
    type: node.type,
    props: node.props,
    path,
    children: (node.children || [])
      .map((child, index) => instantiate(child, path + '.' + index, runtime))
      .filter((child) => child !== null),
  }
}

function mount(element) {
  const runtime = createRuntime()
  const tips = []
  const InteractiveCard = createInteractiveCard({
    h,
    React: runtime.React,
    setTip: (text) => tips.push(String(text)),
  })
  const NativePendingCard = createNativePendingCard({
    h,
    React: runtime.React,
    InteractiveCard,
  })
  let tree = null
  const render = () => {
    runtime.begin()
    tree = instantiate(h(NativePendingCard, { pending: element.pending }), 'root', runtime)
  }
  render()
  return {
    tips,
    get tree() {
      return tree
    },
    async flush() {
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

function nodes(tree) {
  const out = []
  const walk = (node) => {
    if (!node || typeof node !== 'object') return
    out.push(node)
    for (const child of node.children || []) walk(child)
  }
  walk(tree)
  return out
}

function textOf(node) {
  if (typeof node === 'string') return node
  if (!node || typeof node !== 'object') return ''
  return (node.children || []).map(textOf).join('')
}

function byClass(tree, name) {
  return nodes(tree).filter((node) =>
    String(node.props.className || '')
      .split(/\s+/)
      .includes(name),
  )
}

function oneByClass(tree, name) {
  const found = byClass(tree, name)
  if (found.length !== 1) throw new Error('expected one .' + name + ', got ' + found.length)
  return found[0]
}

function buttons(tree) {
  return nodes(tree).filter((node) => node.type === 'button')
}

function buttonByText(tree, text) {
  const found = buttons(tree).filter((node) => textOf(node) === text)
  if (found.length !== 1) throw new Error('expected one ' + text + ' button, got ' + found.length)
  return found[0]
}

function click(node) {
  if (!node || node.type !== 'button') throw new Error('click target is not a button')
  if (node.props.disabled) throw new Error('click target is disabled: ' + textOf(node))
  node.props.onClick()
}

/* --------------------------------------------------------------------- */
/* PendingApproval: native title/reason + carrier answer()               */
/* --------------------------------------------------------------------- */

console.log('native approval mirror')

const approvals = []
const approvalCard = mount({
  pending: {
    key: 'native-approval:test',
    kind: 'approval',
    sessionId: 'session-native',
    toolName: 'Bash',
    reason: '需要运行测试',
    displayReason: { zh: '运行测试命令', en: 'Run the test command' },
    answerable: true,
    answer(decision) {
      approvals.push(decision)
      return Promise.resolve()
    },
  },
})

eq('the approval mirror renders one card', byClass(approvalCard.tree, 'fm-ai-approval').length, 1)
eq('the card title is the native tool name', textOf(oneByClass(approvalCard.tree, 'fm-ai-card-title')), 'Bash')
eq('the reason prefers the localized displayReason', textOf(oneByClass(approvalCard.tree, 'fm-ai-pre')), '运行测试命令')
eq('approval offers exactly the two native decisions', buttons(approvalCard.tree).map(textOf), ['允许本次', '拒绝'])
eq(
  'the approval uses the native result values',
  buttons(approvalCard.tree).map((node) => node.props['data-decision']),
  ['allowed-once', 'rejected'],
)
ok(
  'no delegate/host-page action is offered',
  !buttons(approvalCard.tree).some((node) => /交给其他界面|去对话页/.test(textOf(node))),
)

click(buttonByText(approvalCard.tree, '允许本次'))
await approvalCard.flush()
eq('allow calls the carrier answer() with allowed-once', approvals, ['allowed-once'])
eq('a submitting mirror card is busy', oneByClass(approvalCard.tree, 'fm-ai-approval').props['aria-busy'], 'true')
eq('a submitting mirror card reports its status', textOf(oneByClass(approvalCard.tree, 'fm-ai-meta')), '发送中…')
ok(
  'a busy mirror card ignores a second click',
  buttons(approvalCard.tree).every((node) => node.props.disabled === true),
)

/* --------------------------------------------------------------------- */
/* Rejected carrier answer: retryable, host reason surfaces as a tip      */
/* --------------------------------------------------------------------- */

console.log('native approval failure')

const failingCard = mount({
  pending: {
    key: 'native-approval:fail',
    kind: 'approval',
    sessionId: 'session-native',
    toolName: 'Bash',
    reason: '需要运行测试',
    answerable: true,
    answer() {
      return Promise.reject(new Error('宿主拒绝了这个答复'))
    },
  },
})
click(buttonByText(failingCard.tree, '允许本次'))
await failingCard.flush()
eq('a rejected carrier answer surfaces the host reason', failingCard.tips, ['宿主拒绝了这个答复'])
eq(
  'a rejected mirror card becomes retryable',
  byClass(failingCard.tree, 'fm-ai-approval')[0].props['data-interactive-status'],
  'failed',
)
ok(
  'a failed mirror card re-enables its decisions',
  buttons(failingCard.tree).every((node) => node.props.disabled === false),
)

/* --------------------------------------------------------------------- */
/* PendingQuestion: options + exact answer batch                         */
/* --------------------------------------------------------------------- */

console.log('native question mirror')

const answers = []
const questionCard = mount({
  pending: {
    key: 'native-question:test',
    kind: 'question',
    sessionId: 'session-native',
    questions: [
      {
        id: 'q1',
        question: '继续吗？',
        options: [{ label: '是' }, { label: '否' }],
      },
    ],
    answerable: true,
    answer(value) {
      answers.push(value)
      return Promise.resolve()
    },
  },
})

eq('the question mirror renders one question card', byClass(questionCard.tree, 'fm-ai-question').length, 1)
eq('the native question title is used', textOf(oneByClass(questionCard.tree, 'fm-ai-card-title')), '宿主提问')
eq('the native question options render', buttons(oneByClass(questionCard.tree, 'fm-ai-card-options')).map(textOf), [
  '是',
  '否',
])

click(buttons(oneByClass(questionCard.tree, 'fm-ai-card-options'))[0])
await questionCard.flush()
click(buttonByText(questionCard.tree, '提交回答'))
await questionCard.flush()
eq('the question answer() receives the canonical batch', answers, [{ answers: [{ id: 'q1', selected: ['是'] }] }])
eq('the question mirror has no fabricated success tip', questionCard.tips, [])

console.log('\nnative pending smoke: ' + checks + ' checks passed')
