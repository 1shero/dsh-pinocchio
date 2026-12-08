/**
 * Conversation reducer smoke test — run with
 * `node test/conversation.smoke.mjs`.
 *
 * The client bundle is a plain browser script, so this harness stubs the
 * module loader, React and fetch, then reaches the pure reducer through the
 * plugin's `__test` export. The frame shapes below are copied from a real
 * session probe (see docs/wiki/architecture.md), not invented.
 */
import { readFileSync } from 'node:fs'
import { strict as assert } from 'node:assert'

let captured = null
globalThis.window = {
  __ModuleLoader__: {
    load(module) {
      captured = module
    },
  },
}
globalThis.location = { origin: 'test://local' }
globalThis.fetch = async () => ({ ok: true, json: async () => ({ ok: true, value: {} }) })
globalThis.localStorage = { getItem: () => null, setItem: () => {} }
globalThis.document = {
  createElement: () => ({ style: {}, setAttribute() {}, appendChild() {} }),
  head: { appendChild() {} },
  querySelector: () => null,
  addEventListener() {},
  removeEventListener() {},
}

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
new Function(source)()
assert.ok(captured && typeof captured.factory === 'function', 'module loader captured the factory')

const reactStub = {
  // Elements carry their type/props so the renderer can be asserted on.
  // Array children are flattened the way React.createElent does.
  createElement: (type, props, ...children) => ({ type, props: props || {}, children: children.flat() }),
  useSyncExternalStore: () => ({}),
  useEffect: () => {},
  useRef: () => ({ current: null }),
  useState: (initial) => [initial, () => {}],
  version: '18.2.0',
}
const plugin = captured.factory((name) => (name === 'react' ? reactStub : {}))
assert.ok(plugin && plugin.__test, 'plugin exposes __test')
const { buildConversation, applyFrame, createConversation, renderMarkdown } = plugin.__test

let checks = 0
function ok(label, value) {
  checks += 1
  if (!value) throw new Error('FAILED: ' + label)
  console.log('  ok  ' + label)
}

const snapshot = {
  type: 'snapshot',
  header: { id: 's1', cwd: 'D:\\workspace' },
  cursor: 12,
  hasMore: false,
  records: [
    // `user/message` carries the message as its own payload (no wrapper).
    {
      type: 'event',
      event: {
        type: 'user/message',
        seq: 1,
        time: 1000,
        data: { role: 'user', id: 'm1', source: { kind: 'user' }, content: [{ type: 'text', text: '看看这个目录' }] },
      },
    },
    { type: 'event', event: { type: 'step/start', seq: 2, time: 1001, data: { turn: 1, step: 1 } } },
    {
      type: 'event',
      event: {
        type: 'tool/call',
        seq: 3,
        time: 1002,
        data: { turn: 1, step: 1, callId: 'c1', name: 'pwsh', arguments: '{"command":"ls"}' },
      },
    },
    {
      type: 'event',
      event: {
        type: 'tool/result',
        seq: 4,
        time: 1003,
        data: {
          turn: 1,
          step: 1,
          message: {
            role: 'tool',
            toolCallId: 'c1',
            isError: false,
            id: 'm2',
            content: [{ type: 'text', text: 'a.txt' }],
          },
        },
      },
    },
    {
      type: 'event',
      event: {
        type: 'assistant/message',
        seq: 5,
        time: 1004,
        data: {
          turn: 1,
          step: 2,
          usage: { inputTokens: 10, outputTokens: 20 },
          message: {
            role: 'assistant',
            id: 'm3',
            content: [
              { type: 'reasoning', text: '想一想' },
              { type: 'text', text: '目录里只有一个文件' },
            ],
          },
        },
      },
    },
    {
      type: 'event',
      event: { type: 'turn/end', seq: 6, time: 1005, data: { turn: 1, reason: { kind: 'completed' } } },
    },
  ],
}

const model = buildConversation('s1', [snapshot])
ok('header is kept', model.header && model.header.id === 's1')
ok('cursor is kept', model.cursor === 12)
ok('rows are produced in order', model.rows.map((row) => row.kind).join(',') === 'user,tool,assistant')
ok('user text is extracted', model.rows[0].text === '看看这个目录')
ok('tool row keeps name and arguments', model.rows[1].name === 'pwsh' && model.rows[1].arguments.includes('ls'))
ok('tool row takes the result and status', model.rows[1].result === 'a.txt' && model.rows[1].status === 'ok')
ok(
  'assistant keeps text and reasoning blocks',
  model.rows[2].blocks.length === 2 &&
    model.rows[2].blocks[0].type === 'reasoning' &&
    model.rows[2].blocks[1].text === '目录里只有一个文件',
)
ok('usage is kept', model.rows[2].usage && model.rows[2].usage.outputTokens === 20)
ok('highest seq tracked', model.seq === 6)

// Live assistant stream accumulates into `live` and clears on end.
const live = createConversation('s1')
applyFrame(live, { type: 'assistant-stream', frame: { type: 'start', attemptId: 'a1', revision: 1, turn: 2, step: 1 } })
applyFrame(live, {
  type: 'assistant-stream',
  frame: { type: 'chunk', attemptId: 'a1', revision: 1, index: 0, chunk: { type: 'text-delta', text: '正在' } },
})
applyFrame(live, {
  type: 'assistant-stream',
  frame: { type: 'chunk', attemptId: 'a1', revision: 1, index: 0, chunk: { type: 'text-delta', text: '整理' } },
})
ok('stream text accumulates', live.live && live.live.text === '正在整理')
applyFrame(live, {
  type: 'assistant-stream',
  frame: { type: 'chunk', attemptId: 'a1', revision: 1, index: 1, chunk: { type: 'reasoning-delta', text: '嗯' } },
})
ok('reasoning deltas stay separate', live.live.text === '正在整理' && live.live.reasoning === '嗯')
applyFrame(live, {
  type: 'assistant-stream',
  frame: {
    type: 'end',
    attemptId: 'a1',
    revision: 1,
    index: 0,
    outcome: { kind: 'committed', eventType: 'assistant/message', seq: 7 },
  },
})
ok('live clears on stream end', live.live === null)

// A follow snapshot opened mid-attempt seeds the live text from
// `assistantStream.activeAttempt` instead of waiting for the next delta.
const seeded = buildConversation('s1', [
  {
    type: 'snapshot',
    header: { id: 's1', cwd: 'D:\\workspace' },
    cursor: 12,
    hasMore: false,
    records: [],
    assistantStream: {
      revision: 4,
      activeAttempt: {
        attemptId: 'a2',
        startedAfterSeq: 12,
        turn: 2,
        step: 1,
        nextIndex: 2,
        stream: [{ type: 'text-chunks', time0: 1, index: 0, dt: [], texts: ['已经生成', '的开头'] }],
      },
    },
  },
])
ok(
  'snapshot seeds the running attempt',
  seeded.live && seeded.live.text === '已经生成的开头' && seeded.live.turn === 2 && seeded.activeTurn === 2,
)
ok('snapshot without a baseline leaves live empty', model.live === null)

// A later event frame appends without rebuilding.
const appended = buildConversation('s1', [snapshot])
const before = appended.rows.length
applyFrame(appended, {
  type: 'event',
  event: {
    type: 'user/message',
    seq: 7,
    time: 2000,
    data: { role: 'user', id: 'm4', source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] },
  },
})
ok(
  'event frames append a row',
  appended.rows.length === before + 1 && appended.rows[appended.rows.length - 1].text === '继续',
)

// A tool result without a prior call still renders somewhere.
const orphan = buildConversation('s1', [
  {
    type: 'event',
    event: {
      type: 'tool/result',
      seq: 9,
      time: 3000,
      data: { message: { role: 'tool', toolCallId: 'c9', isError: true, content: [{ type: 'text', text: '失败' }] } },
    },
  },
])
ok(
  'orphan tool result becomes a tool row',
  orphan.rows.length === 1 && orphan.rows[0].kind === 'tool' && orphan.rows[0].status === 'error',
)

// Turn errors surface as a notice.
const failed = buildConversation('s1', [
  {
    type: 'event',
    event: {
      type: 'turn/end',
      seq: 10,
      time: 4000,
      data: { turn: 3, reason: { kind: 'error', error: { message: '额度不足' } } },
    },
  },
])
ok(
  'turn error becomes a notice',
  failed.rows.length === 1 && failed.rows[0].kind === 'notice' && failed.rows[0].text === '额度不足',
)

// A second snapshot rebuilds instead of duplicating.
const rebuilt = buildConversation('s1', [snapshot])
applyFrame(rebuilt, snapshot)
ok('snapshot resets rows', rebuilt.rows.length === 3)

// Unknown events are ignored.
const noisy = buildConversation('s1', [
  { type: 'event', event: { type: 'job/registered', seq: 11, time: 5000, data: { jobId: 'j1' } } },
  {
    type: 'event',
    event: { type: 'session-log-deepseek/delivery-accepted', seq: 12, time: 5001, data: { throughSeq: 12 } },
  },
  { type: 'event', event: { type: 'step/start', seq: 13, time: 5002, data: { turn: 1, step: 1 } } },
])
ok('unrelated events produce no rows', noisy.rows.length === 0)

// Markdown subset: the reason code blocks and lists actually render.
const md = [
  '# 标题',
  '',
  '普通段落 with **粗体** and `inline`.',
  '',
  '- 第一项',
  '- 第二项',
  '',
  '```js',
  'const a = 1',
  '```',
].join('\n')
const blocks = renderMarkdown(md)
const kinds = blocks.map((block) => block.props.className)
ok('markdown: heading rendered', kinds.includes('fm-ai-h fm-ai-h1'))
ok('markdown: paragraph rendered', kinds.includes('fm-ai-p'))
ok('markdown: list rendered', kinds.includes('fm-ai-list'))
ok('markdown: fenced code rendered', kinds.includes('fm-ai-code-wrap'))
const listBlock = blocks.find((block) => block.props.className === 'fm-ai-list')
ok('markdown: list keeps both items', listBlock.children.length === 2)
const codeBlock = blocks.find((block) => block.props.className === 'fm-ai-code-wrap')
ok('markdown: fenced code keeps its body', String(codeBlock.props.code || '').includes('const a = 1'))
const paraBlock = blocks.find((block) => block.props.className === 'fm-ai-p')
const paraText = JSON.stringify(paraBlock.children)
ok(
  'markdown: bold and inline code become elements',
  paraText.includes('strong') && paraText.includes('fm-ai-inline-code'),
)
ok(
  'markdown: plain text passes through',
  renderMarkdown('只有文字')[0].children.includes('只有文字') ||
    JSON.stringify(renderMarkdown('只有文字')).includes('只有文字'),
)

// GFM extras: tables, task lists, strikethrough.
const table = renderMarkdown(['| 名称 | 大小 |', '| :--- | ---: |', '| a.txt | 1 KB |', '| b.txt | 2 KB |'].join('\n'))
const tableBlock = table.find((block) => block.props.className === 'fm-ai-table-wrap')
ok('markdown: table rendered', Boolean(tableBlock))
ok(
  'markdown: table keeps header and body',
  JSON.stringify(tableBlock).includes('名称') && JSON.stringify(tableBlock).includes('b.txt'),
)

const task = renderMarkdown('- [ ] 未完成\n- [x] 已完成')
const taskList = task.find((block) => block.props.className === 'fm-ai-list')
ok(
  'markdown: task list rendered',
  Boolean(taskList) && JSON.stringify(taskList).includes('☐') && JSON.stringify(taskList).includes('☑'),
)

const strike = renderMarkdown('~~删除线~~')
ok('markdown: strikethrough rendered', JSON.stringify(strike).includes('del'))

console.log('\nconversation reducer smoke: ' + checks + ' checks passed')
