// Unit tests for Wave 1.5 cross-turn chapter cumulative diff & fallback in lib/ai-turn-diff.js.
import assert from 'node:assert/strict'
import { createAiTurnDiffService } from '../lib/ai-turn-diff.js'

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

function makeAssistantToolRecord(seq, turn, toolCalls) {
  return {
    seq,
    turn,
    type: 'assistant/message',
    data: {
      turn,
      message: {
        role: 'assistant',
        content: toolCalls.map((tc) => ({
          type: 'tool-call',
          name: tc.name,
          arguments: JSON.stringify(tc.args),
        })),
      },
    },
  }
}

await run('cross-turn write + multiple edits produces lossless chapter-cumulative net diff', async () => {
  const records = [
    makeAssistantToolRecord(20, 2, [{ name: 'write', args: { path: 'src/a.js', content: 'line1\nline2\nline3\n' } }]),
    makeAssistantToolRecord(40, 4, [
      { name: 'edit', args: { path: 'src/a.js', old_string: 'line2', new_string: 'line2-mid' } },
    ]),
    makeAssistantToolRecord(60, 6, [
      { name: 'edit', args: { path: 'src/a.js', old_string: 'line2-mid', new_string: 'line2-final' } },
    ]),
  ]
  const svc = createAiTurnDiffService({
    sessionController: {
      async events() {
        return { records }
      },
    },
  })
  const res = await svc.getTurnDiff({
    sessionId: 's1',
    startSeq: 20,
    endSeq: 60,
    turns: [2, 3, 4, 5, 6],
    filePath: 'src/a.js',
    cwd: 'D:/repo',
  })
  assert.equal(res.ok, true)
  assert.equal(res.available, true)
  assert.equal(res.scope, 'chapter-cumulative')
  assert.deepEqual(res.touchedTurns, [2, 4, 6])
  // Net diff reflects final state (line2-final), not intermediate line2-mid!
  assert.ok(res.unifiedDiff.includes('+line2-final'))
  assert.ok(!res.unifiedDiff.includes('+line2-mid'))
})

await run('cross-turn chained edits without initial write replay from earliest baseline losslessly', async () => {
  const records = [
    makeAssistantToolRecord(10, 1, [
      {
        name: 'edit',
        args: { path: 'src/b.js', old_string: 'const a = 1\nconst b = 2', new_string: 'const a = 10\nconst b = 2' },
      },
    ]),
    makeAssistantToolRecord(30, 3, [
      {
        name: 'edit',
        args: { path: 'src/b.js', old_string: 'const a = 10\nconst b = 2', new_string: 'const a = 10\nconst b = 20' },
      },
    ]),
  ]
  const svc = createAiTurnDiffService({
    sessionController: {
      async events() {
        return { records }
      },
    },
  })
  const res = await svc.getTurnDiff({
    sessionId: 's1',
    startSeq: 10,
    endSeq: 30,
    turns: [1, 2, 3],
    filePath: 'src/b.js',
    cwd: 'D:/repo',
  })
  assert.equal(res.available, true)
  assert.equal(res.scope, 'chapter-cumulative')
  assert.deepEqual(res.touchedTurns, [1, 3])
  assert.ok(res.unifiedDiff.includes('-const a = 1'))
  assert.ok(res.unifiedDiff.includes('-const b = 2'))
  assert.ok(res.unifiedDiff.includes('+const a = 10'))
  assert.ok(res.unifiedDiff.includes('+const b = 20'))
})

await run('shell external mutation falls back to git diff or latest-turn-fallback with touchedTurns', async () => {
  const records = [
    makeAssistantToolRecord(10, 1, [
      { name: 'edit', args: { path: 'scripts/gen.sh', old_string: 'echo v1', new_string: 'echo v2' } },
    ]),
    makeAssistantToolRecord(20, 2, [{ name: 'bash', args: { command: 'sed -i s/v2/v3/ scripts/gen.sh' } }]),
    makeAssistantToolRecord(30, 3, [
      { name: 'edit', args: { path: 'scripts/gen.sh', old_string: 'echo v3', new_string: 'echo v4' } },
    ]),
  ]

  // Case A: git diff succeeds -> chapter-cumulative
  const svcGit = createAiTurnDiffService({
    sessionController: {
      async events() {
        return { records }
      },
    },
    execGitDiff: async () => ({
      ok: true,
      stdout:
        'diff --git a/scripts/gen.sh b/scripts/gen.sh\n--- a/scripts/gen.sh\n+++ b/scripts/gen.sh\n@@ -1 +1 @@\n-echo v1\n+echo v4\n',
    }),
  })
  const resGit = await svcGit.getTurnDiff({
    sessionId: 's1',
    startSeq: 10,
    endSeq: 30,
    turns: [1, 2, 3],
    filePath: 'scripts/gen.sh',
    cwd: 'D:/repo',
  })
  assert.equal(resGit.available, true)
  assert.equal(resGit.scope, 'chapter-cumulative')
  assert.deepEqual(resGit.touchedTurns, [1, 2, 3])

  // Case B: git diff unavailable -> graceful fallback to latest touching turn (#3) with latest-turn-fallback!
  const svcFb = createAiTurnDiffService({
    sessionController: {
      async events() {
        return { records }
      },
    },
    execGitDiff: async () => ({ ok: false, stdout: '' }),
  })
  const resFb = await svcFb.getTurnDiff({
    sessionId: 's1',
    startSeq: 10,
    endSeq: 30,
    turns: [1, 2, 3],
    filePath: 'scripts/gen.sh',
    cwd: 'D:/repo',
  })
  assert.equal(resFb.available, true)
  assert.equal(resFb.scope, 'latest-turn-fallback')
  assert.deepEqual(resFb.touchedTurns, [1, 2, 3])
  assert.ok(resFb.unifiedDiff.includes('+echo v4'))
})

if (failures.length > 0) {
  console.error(`ai-phase-diff.unit.mjs FAILED (${passed} passed, ${failures.length} failed):`)
  for (const f of failures) console.error(' -', f)
  process.exit(1)
}
console.log(`ai-phase-diff.unit.mjs PASS (${passed} cases)`)
