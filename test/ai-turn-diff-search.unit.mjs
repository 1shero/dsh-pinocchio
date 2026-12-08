// Unit tests for lib/ai-turn-diff.js and lib/ai-turn-search.js (Wave 1).
import assert from 'node:assert/strict'
import { buildUnifiedDiffFromToolCalls, createAiTurnDiffService, normalizeFilePathKey } from '../lib/ai-turn-diff.js'
import {
  AI_TURN_SEARCH_MAX_CHARS,
  AI_TURN_SEARCH_MAX_RESULTS,
  buildSearchDigestPayload,
  createAiTurnSearchService,
  parseTurnSearchJson,
} from '../lib/ai-turn-search.js'
import { DEFAULT_SETTINGS } from '../src/core/settings-schema.js'
import { applyTurnTails } from '../src/ai/native-rows.js'
import { parseUnifiedDiff } from '../src/preview/diff-parser.js'

let passed = 0
const failures = []

async function run(name, fn) {
  try {
    await fn()
    passed += 1
  } catch (error) {
    failures.push(`${name}: ${error && error.stack ? error.stack : String(error)}`)
  }
}

const FAKE_CATALOG = {
  groups: [
    {
      id: 'deepseek',
      models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash', reasoning: { efforts: ['none', 'low'] } }],
    },
  ],
  default: { provider: 'deepseek', model: 'deepseek-flash' },
}

await run('turn diff Tier 1 uses host workspaceChanges patch directly when available', async () => {
  const samplePatch = [
    'diff --git a/src/a.js b/src/a.js',
    '--- a/src/a.js',
    '+++ b/src/a.js',
    '@@ -1,2 +1,2 @@',
    '-const x = 1',
    '+const x = 2',
    ' export default x',
  ].join('\n')
  const svc = createAiTurnDiffService({
    workspaceChanges: () => ({
      async fileDiff(sessionId, seq, filePath) {
        assert.equal(sessionId, 's1')
        assert.equal(seq, 12)
        assert.equal(filePath, 'src/a.js')
        return { unifiedDiff: samplePatch }
      },
    }),
  })
  const res = await svc.getTurnDiff({ sessionId: 's1', seq: 12, turn: 2, filePath: 'src/a.js', cwd: 'D:\\repo' })
  assert.equal(res.ok, true)
  assert.equal(res.available, true)
  assert.equal(res.source, 'host-patch')
  assert.equal(res.unifiedDiff, samplePatch)
})

await run(
  'Review Focus #5: turn diff Tier 2 builds deterministic edit & write hunks across Windows absolute/relative paths',
  async () => {
    assert.equal(normalizeFilePathKey('D:\\repo\\src\\foo.js', 'D:\\repo'), 'src/foo.js')
    assert.equal(normalizeFilePathKey('./src/foo.js', 'D:/repo'), 'src/foo.js')

    const records = [
      {
        seq: 8,
        type: 'assistant/message',
        turn: 2,
        data: {
          message: {
            content: [
              {
                type: 'tool-call',
                name: 'edit',
                arguments: JSON.stringify({
                  path: 'src/foo.js',
                  old_string: 'const a = 1\nconst b = 2',
                  new_string: 'const a = 1\nconst b = 20\nconst c = 30',
                }),
              },
              {
                type: 'tool-call',
                name: 'edit',
                arguments: JSON.stringify({
                  file_path: 'D:\\repo\\src\\foo.js',
                  oldText: 'return false',
                  newText: 'return true',
                }),
              },
              {
                type: 'tool-call',
                name: 'write',
                arguments: JSON.stringify({
                  path: 'src/new.js',
                  content: 'export const ok = true\n',
                }),
              },
            ],
          },
        },
      },
    ]

    const svc = createAiTurnDiffService({
      workspaceChanges: () => null,
      sessionController: () => ({
        async events() {
          return { records }
        },
      }),
    })

    const editRes = await svc.getTurnDiff({
      sessionId: 's1',
      seq: 10,
      turn: 2,
      filePath: 'D:\\repo\\src\\foo.js',
      cwd: 'D:\\repo',
    })
    assert.equal(editRes.ok, true)
    assert.equal(editRes.available, true)
    assert.equal(editRes.source, 'tool-hunks')
    assert.equal(editRes.relPath, 'src/foo.js')
    assert.ok(editRes.unifiedDiff.includes('--- a/src/foo.js'))
    assert.ok(editRes.unifiedDiff.includes('-const b = 2'))
    assert.ok(editRes.unifiedDiff.includes('+const b = 20'))
    assert.ok(editRes.unifiedDiff.includes('-return false'))
    assert.ok(editRes.unifiedDiff.includes('+return true'))

    const writeRes = await svc.getTurnDiff({
      sessionId: 's1',
      seq: 10,
      turn: 2,
      filePath: 'src/new.js',
      cwd: 'D:\\repo',
    })
    assert.equal(writeRes.available, true)
    assert.equal(writeRes.source, 'tool-hunks')
    assert.ok(writeRes.unifiedDiff.includes('--- /dev/null'))
    assert.ok(writeRes.unifiedDiff.includes('+export const ok = true'))

    // Direct pure helper check.
    const pure = buildUnifiedDiffFromToolCalls(
      [{ name: 'edit', arguments: { path: 'a.txt', old_string: 'x', new_string: 'y' } }],
      'a.txt',
      '',
    )
    assert.equal(pure.added, 1)
    assert.equal(pure.removed, 1)
  },
)

await run(
  'turn diff Tier 3 uses read-only git diff fallback and honestly falls back to full file on binary/missing',
  async () => {
    const gitPatch = [
      'diff --git a/bash-out.js b/bash-out.js',
      '--- a/bash-out.js',
      '+++ b/bash-out.js',
      '@@ -1 +1 @@',
      '-old',
      '+new',
    ].join('\n')

    const svc = createAiTurnDiffService({
      workspaceChanges: () => null,
      sessionController: () => ({
        async events() {
          return { records: [] }
        },
      }),
      execGitDiff: async ({ relPath }) => {
        if (relPath === 'bash-out.js') return { ok: true, stdout: gitPatch }
        if (relPath === 'image.png') return { ok: true, stdout: 'Binary files a/image.png and b/image.png differ\n' }
        return { ok: false, stdout: '' }
      },
    })

    const gitRes = await svc.getTurnDiff({ sessionId: 's1', seq: 5, turn: 1, filePath: 'bash-out.js', cwd: 'D:\\repo' })
    assert.equal(gitRes.available, true)
    assert.equal(gitRes.source, 'git-diff')
    assert.equal(gitRes.unifiedDiff, gitPatch)

    const binRes = await svc.getTurnDiff({ sessionId: 's1', seq: 5, turn: 1, filePath: 'image.png', cwd: 'D:\\repo' })
    assert.equal(binRes.ok, true)
    assert.equal(binRes.available, false)
    assert.equal(binRes.fallbackToFile, true)
    assert.equal(binRes.binary, true)

    const noneRes = await svc.getTurnDiff({
      sessionId: 's1',
      seq: 5,
      turn: 1,
      filePath: 'missing.txt',
      cwd: 'D:\\repo',
    })
    assert.equal(noneRes.ok, true)
    assert.equal(noneRes.available, false)
    assert.equal(noneRes.fallbackToFile, true)
    assert.ok(noneRes.reason.length > 0)
  },
)

await run(
  'parseTurnSearchJson tolerates fenced JSON, drops hallucinated turns, dedupes and caps at 5 / 36 chars',
  async () => {
    const valid = new Map([
      [1, 10],
      [3, 30],
      [5, 50],
      [6, 60],
      [7, 70],
      [8, 80],
    ])
    const raw = [
      '```json',
      JSON.stringify({
        matches: [
          {
            turn: 3,
            reason: '这一轮实现了 SQLite 缓存以及非常非常非常长的一段超过三十六个字符的解释说明文字以便测试截断逻辑',
          },
          { turn: 999, reason: '幻觉轮次应当被丢弃' },
          { turn: 3, reason: '重复轮次应当去重' },
          { turn: 1, reason: '初始化配置' },
          { turn: 5, reason: '修复路径' },
          { turn: 6, reason: '补充单测' },
          { turn: 7, reason: '更新样式' },
          { turn: 8, reason: '第六条应被截断' },
        ],
      }),
      '```',
    ].join('\n')
    const parsed = parseTurnSearchJson(raw, valid)
    assert.equal(parsed.length, AI_TURN_SEARCH_MAX_RESULTS)
    assert.deepEqual(
      parsed.map((m) => m.turn),
      [3, 1, 5, 6, 7],
    )
    assert.equal(parsed[0].seq, 30)
    assert.ok(Array.from(parsed[0].reason).length <= 36)
    assert.deepEqual(parseTurnSearchJson('not json at all', valid), [])
  },
)

await run(
  'hybrid search builds rerank payload (1..20 local hits) and 0-hit semantic fallback capped at 24000 chars',
  async () => {
    const turnsDigest = Array.from({ length: 120 }, (_, i) => ({
      turn: i + 1,
      seq: (i + 1) * 10,
      userExcerpt: `问题 ${i + 1}：` + '背景'.repeat(20),
      title22: `结论 ${i + 1}`,
      summary200: `摘要 ${i + 1}：` + '详细内容'.repeat(40),
      changedFiles: i === 105 ? ['lib/ai-turn-diff.js'] : [],
    }))

    const rerank = buildSearchDigestPayload({
      query: 'diff 兜底',
      localCandidateTurns: [106, 110],
      turnsDigest,
    })
    assert.equal(rerank.mode, 'rerank')
    assert.ok(rerank.userText.length <= AI_TURN_SEARCH_MAX_CHARS)
    assert.ok(rerank.userText.includes('lib/ai-turn-diff.js'))

    const fallback = buildSearchDigestPayload({
      query: '如何防止缓存穿透',
      localCandidateTurns: [],
      turnsDigest,
    })
    assert.equal(fallback.mode, 'semantic-fallback')
    assert.ok(fallback.userText.length <= AI_TURN_SEARCH_MAX_CHARS)

    const svc = createAiTurnSearchService({
      llm: {
        async stream() {
          return (async function* () {
            yield {
              type: 'text-delta',
              delta: JSON.stringify({
                matches: [
                  { turn: 106, reason: '实现了三级 diff 兜底方案' },
                  { turn: 9999, reason: '无效幻觉轮次' },
                ],
              }),
            }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      },
      sessionController: () => ({ modelCatalog: async () => FAKE_CATALOG }),
      readSettings: async () => DEFAULT_SETTINGS,
    })

    const res = await svc.search({
      sessionId: 's1',
      query: 'diff 兜底',
      localCandidateTurns: [106],
      turnsDigest,
    })
    assert.equal(res.ok, true)
    assert.equal(res.mode, 'rerank')
    assert.equal(res.matches.length, 1)
    assert.equal(res.matches[0].turn, 106)
    assert.equal(res.matches[0].seq, 1060)
  },
)

await run(
  'ai-turn-diff deduplicates assistant/message tool-call + tool/call pairs by callId and ignores failed edits',
  async () => {
    const events = [
      {
        seq: 10,
        event: {
          type: 'assistant/message',
          seq: 10,
          data: {
            turn: 3,
            message: {
              role: 'assistant',
              content: [
                {
                  type: 'tool-call',
                  id: 'call_edit_1',
                  name: 'edit',
                  arguments: JSON.stringify({
                    path: 'scripts/build-release.mjs',
                    old_string: 'const a = 1\nconst b = 2',
                    new_string: 'const a = 10\nconst b = 20\nconst c = 30',
                  }),
                },
                {
                  type: 'tool-call',
                  id: 'call_edit_failed',
                  name: 'edit',
                  arguments: JSON.stringify({
                    path: 'scripts/build-release.mjs',
                    old_string: 'missing',
                    new_string: 'never applied',
                  }),
                },
              ],
            },
          },
        },
      },
      {
        seq: 11,
        event: {
          type: 'tool/call',
          seq: 11,
          data: {
            turn: 3,
            callId: 'call_edit_1',
            name: 'edit',
            arguments: JSON.stringify({
              path: 'scripts/build-release.mjs',
              old_string: 'const a = 1\nconst b = 2',
              new_string: 'const a = 10\nconst b = 20\nconst c = 30',
            }),
          },
        },
      },
      {
        seq: 12,
        event: {
          type: 'tool/result',
          seq: 12,
          data: { turn: 3, message: { role: 'tool', toolCallId: 'call_edit_1', isError: false, content: [] } },
        },
      },
      {
        seq: 13,
        event: {
          type: 'tool/call',
          seq: 13,
          data: {
            turn: 3,
            callId: 'call_edit_failed',
            name: 'edit',
            arguments: JSON.stringify({
              path: 'scripts/build-release.mjs',
              old_string: 'missing',
              new_string: 'never applied',
            }),
          },
        },
      },
      {
        seq: 14,
        event: {
          type: 'tool/result',
          seq: 14,
          data: { turn: 3, message: { role: 'tool', toolCallId: 'call_edit_failed', isError: true, content: [] } },
        },
      },
    ]
    const svc = createAiTurnDiffService({
      sessionController: { events: async () => ({ records: events }) },
    })
    const res = await svc.getTurnDiff({
      sessionId: 's-dedup',
      seq: 15,
      turn: 3,
      filePath: 'scripts/build-release.mjs',
      cwd: 'D:\\workspace\\dsh-pinocchio',
    })
    assert.equal(res.available, true)
    assert.equal(res.source, 'tool-hunks')
    assert.equal(res.added, 3, 'duplicated assistant/message + tool/call pair must NOT double added count')
    assert.equal(res.removed, 2, 'duplicated assistant/message + tool/call pair must NOT double removed count')
    assert.equal((res.unifiedDiff.match(/^@@ /gm) || []).length, 1, 'must emit exactly one hunk')
    assert.equal(res.unifiedDiff.includes('never applied'), false, 'failed tool call must be excluded')
  },
)

await run('ai-turn-diff supports chapter commit-range manifest and patch via fromCommit..toCommit', async () => {
  const seenCalls = []
  const svc = createAiTurnDiffService({
    extractGitDiff: async (opts) => {
      seenCalls.push(opts)
      if (opts.mode === 'manifest') {
        return {
          ok: true,
          path: `${opts.fromCommit.slice(0, 7)}..${opts.toCommit.slice(0, 7)}`,
          commit: opts.toCommit,
          fromCommit: opts.fromCommit,
          toCommit: opts.toCommit,
          gitRoot: opts.rootPath,
          pathScope: 'repo',
          files: [{ file: 'src/a.js', status: 'M', added: 5, deleted: 2 }],
          totalFileCount: 1,
        }
      }
      return {
        ok: true,
        path: opts.relPath,
        commit: opts.toCommit,
        fromCommit: opts.fromCommit,
        toCommit: opts.toCommit,
        gitRoot: opts.rootPath,
        unifiedDiff: 'diff --git a/src/a.js b/src/a.js\n@@ -1 +1 @@\n-old\n+new\n',
      }
    },
  })
  const manifest = await svc.getTurnDiff({
    cwd: 'D:\\Repo',
    fromCommit: '7a3337c',
    toCommit: '42b5639',
    mode: 'manifest',
  })
  assert.equal(manifest.ok, true)
  assert.equal(manifest.fromCommit, '7a3337c')
  assert.equal(manifest.toCommit, '42b5639')
  assert.equal(manifest.files.length, 1)
  assert.equal(seenCalls[0].commit, '')
  assert.equal(seenCalls[0].fromCommit, '7a3337c')
  assert.equal(seenCalls[0].toCommit, '42b5639')

  const patch = await svc.getTurnDiff({
    cwd: 'D:\\Repo',
    fromCommit: '7a3337c',
    toCommit: '42b5639',
    filePath: 'src/a.js',
    mode: 'patch',
  })
  assert.equal(patch.ok, true)
  assert.equal(patch.available, true)
  assert.equal(patch.fromCommit, '7a3337c')
  assert.equal(patch.toCommit, '42b5639')
  assert.ok(patch.unifiedDiff.includes('+new'))
})

await run(
  'left fallbackChanges and right buildUnifiedDiffFromToolCalls/parseUnifiedDiff report identical +/- counts across LCS interior context, multi-hunk edits, args.edits, aliases and apply_patch',
  async () => {
    const cwd = 'D:\\workspace'
    const changelogArgs = {
      path: 'D:\\workspace\\dsh-pinocchio\\CHANGELOG.md',
      old_string: '## 未发布\n\n旧段落第一行\n共同尾行',
      new_string: '## 0.6.3\n\n新段落第一行\n新段落第二行\n共同尾行',
    }
    const aiDocEdits = [
      { old_string: 'ctx1\nold1', new_string: 'ctx1\nnew1a\nnew1b' },
      { old_string: 'ctx2', new_string: 'ctx2\nnew2a\nnew2b' },
      { old_string: 'old3\nctx3', new_string: 'new3a\nnew3b\nctx3' },
      { old_string: 'ctx4a\nctx4b\nold4', new_string: 'ctx4a\nctx4b\nnew4a\nnew4b' },
      { old_string: 'old5', new_string: 'new5' },
      { old_string: 'old6a\nold6b', new_string: 'new6a\nnew6b\nnew6c' },
    ]
    const patchText = [
      '*** Begin Patch',
      '*** Update File: src/patched.js',
      '@@ -1,2 +1,3 @@',
      ' const keep = 1',
      '-const oldVal = 2',
      '+const newVal = 2',
      '+const extra = 3',
      '*** End Patch',
    ].join('\n')

    const rows = [
      { kind: 'user', key: 'u:1', turn: 1, seq: 1 },
      { kind: 'tool', key: 'call:c1', turn: 1, seq: 2, name: 'edit', status: 'ok', arguments: changelogArgs },
      ...aiDocEdits.map((ed, idx) => ({
        kind: 'tool',
        key: `call:d${idx}`,
        turn: 1,
        seq: 3 + idx,
        name: 'edit_file',
        status: 'ok',
        arguments: { path: 'D:\\workspace\\docs\\wiki\\modules\\ai.md', ...ed },
      })),
      {
        kind: 'tool',
        key: 'call:m1',
        turn: 1,
        seq: 10,
        name: 'edit',
        status: 'ok',
        arguments: {
          path: 'src/multi.js',
          edits: [
            { old_string: 'a\nb', new_string: 'a\nb2\nb3' },
            { old_string: 'c\nd', new_string: 'c2\nd' },
          ],
        },
      },
      {
        kind: 'tool',
        key: 'call:p1',
        turn: 1,
        seq: 11,
        name: 'apply_patch',
        status: 'ok',
        arguments: { patch: patchText },
      },
      { kind: 'assistant', key: 'a:1', turn: 1, seq: 12, blocks: [{ type: 'text', text: 'done' }] },
    ]

    const { rows: withTails } = applyTurnTails(rows)
    const tail = withTails.find((r) => r && r.kind === 'turn-tail')
    assert.ok(tail && tail.fallbackChanges, 'turn-tail has fallbackChanges')

    const toolCalls = rows.filter((r) => r.kind === 'tool')
    const byPath = new Map(tail.fallbackChanges.files.map((f) => [f.path, f]))

    const cases = [
      { path: 'D:\\workspace\\dsh-pinocchio\\CHANGELOG.md', added: 3, removed: 2 },
      { path: 'D:\\workspace\\docs\\wiki\\modules\\ai.md', added: 12, removed: 6 },
      { path: 'src/multi.js', added: 3, removed: 2 },
      { path: 'src/patched.js', added: 2, removed: 1 },
    ]

    for (const c of cases) {
      const left = byPath.get(c.path)
      assert.ok(left, `left fallbackChanges contains ${c.path}`)
      assert.equal(left.added, c.added, `left added matches expected for ${c.path}`)
      assert.equal(left.deleted, c.removed, `left deleted matches expected for ${c.path}`)

      const right = buildUnifiedDiffFromToolCalls(toolCalls, c.path, cwd)
      assert.ok(right, `right buildUnifiedDiffFromToolCalls returns diff for ${c.path}`)
      assert.equal(right.added, left.added, `right added equals left added for ${c.path}`)
      assert.equal(right.removed, left.deleted, `right removed equals left deleted for ${c.path}`)

      const parsed = parseUnifiedDiff(right.unifiedDiff, c.path)
      assert.equal(parsed.length, 1, `parseUnifiedDiff parses single file card for ${c.path}`)
      assert.equal(parsed[0].added, left.added, `parsed added equals left added for ${c.path}`)
      assert.equal(parsed[0].removed, left.deleted, `parsed removed equals left deleted for ${c.path}`)
    }

    // Verify unchanged interior blank line in CHANGELOG.md renders as context, not -/+
    const changelogDiff = buildUnifiedDiffFromToolCalls(toolCalls, cases[0].path, cwd)
    assert.ok(changelogDiff.unifiedDiff.includes('\n \n'), 'interior blank line is preserved as context line')
    assert.ok(!changelogDiff.unifiedDiff.includes('\n-\n'), 'interior blank line is not emitted as deletion')
    assert.ok(!changelogDiff.unifiedDiff.includes('\n+\n'), 'interior blank line is not emitted as addition')
  },
)

if (failures.length > 0) {
  console.error(`ai-turn-diff-search unit: ${failures.length} failed`)
  for (const failure of failures) console.error('  FAIL ' + failure)
  process.exit(1)
}
console.log(`ai-turn-diff-search unit: ${passed} checks passed`)
