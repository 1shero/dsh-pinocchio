import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createAiTurnSummaryStore } from '../lib/ai-turn-summary-store.js'
import { createAiPhaseService, validateAndRepairPhasePlan } from '../lib/ai-phase-service.js'
import { createAiTurnDiffService } from '../lib/ai-turn-diff.js'
import {
  buildEditCommitPlan,
  createPhaseEditDraft,
  mergeDraftAt,
  moveDraftBoundary,
  setDraftTitle,
  splitDraftAfter,
} from '../src/ai/phase-editor.js'
import { createPhaseClient } from '../src/ai/phase-client.js'
import { extractTimelineTurns } from '../src/ai/turn-summary-client.js'
import { decorateRowsWithPhaseChapters } from '../src/ai/rows-view.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = path.resolve(__dirname, '..')

// ---------------------------------------------------------------------------
// Critical #1: Real DSH event protocol (data.content blocks, compact-checkpoint,
// tool/call + tool/result callId correlation, beforeSeq pagination & AbortSignal)
// ---------------------------------------------------------------------------
{
  const tmpDir = fs.mkdtempSync(path.join(PKG_ROOT, '.tmp-phase-rev1-'))
  try {
    const store = createAiTurnSummaryStore({
      baseDir: tmpDir,
      dataDir: tmpDir,
      getSummaryDir: async () => path.join(tmpDir, 'summary'),
    })

    const seenSignals = []
    const seenBeforeSeqs = []
    // Two pages of realistic DSH events:
    // Page 1 (newest, seq 30..60): turn 2 + turn 3
    // Page 2 (older, beforeSeq=30, seq 10..29): turn 1 + a compact-checkpoint that MUST be ignored
    const page1 = {
      hasMore: true,
      records: [
        {
          seq: 30,
          time: 2000,
          event: {
            type: 'user/message',
            seq: 30,
            time: 2000,
            data: { source: { kind: 'user' }, content: [{ type: 'text', text: '实现阶段存储并提交代码' }] },
          },
        },
        {
          seq: 32,
          time: 2010,
          event: {
            type: 'tool/call',
            seq: 32,
            time: 2010,
            data: {
              turn: 2,
              callId: 'c-edit-1',
              name: 'edit',
              arguments: JSON.stringify({ path: 'lib/store.js', old_string: 'a', new_string: 'b' }),
            },
          },
        },
        {
          seq: 33,
          time: 2020,
          event: {
            type: 'tool/result',
            seq: 33,
            time: 2020,
            data: {
              turn: 2,
              message: { role: 'tool', toolCallId: 'c-edit-1', content: [{ type: 'text', text: 'ok' }] },
            },
          },
        },
        {
          seq: 34,
          time: 2030,
          event: {
            type: 'tool/call',
            seq: 34,
            time: 2030,
            data: {
              turn: 2,
              callId: 'c-git-1',
              name: 'bash',
              arguments: JSON.stringify({ command: 'git commit -m "feat: add store"' }),
            },
          },
        },
        {
          seq: 35,
          time: 2040,
          event: {
            type: 'tool/result',
            seq: 35,
            time: 2040,
            data: {
              turn: 2,
              message: {
                role: 'tool',
                toolCallId: 'c-git-1',
                content: [{ type: 'text', text: '[main 1a2b3c4] feat: add store\n 1 file changed' }],
              },
            },
          },
        },
        {
          seq: 36,
          time: 2050,
          event: {
            type: 'assistant/message',
            seq: 36,
            time: 2050,
            data: {
              turn: 2,
              message: { role: 'assistant', content: [{ type: 'text', text: '已完成存储实现并提交。' }] },
            },
          },
        },
        {
          seq: 50,
          time: 3000,
          event: {
            type: 'user/message',
            seq: 50,
            time: 3000,
            data: { source: { kind: 'user' }, content: [{ type: 'text', text: '现在排查样式对比度' }] },
          },
        },
        {
          seq: 55,
          time: 3050,
          event: {
            type: 'assistant/message',
            seq: 55,
            time: 3050,
            data: {
              turn: 3,
              message: { role: 'assistant', content: [{ type: 'text', text: '正在检查亮色玻璃样式。' }] },
            },
          },
        },
      ],
    }
    const page2 = {
      hasMore: false,
      records: [
        {
          seq: 5,
          time: 900,
          event: {
            type: 'user/message',
            seq: 5,
            time: 900,
            data: { source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: 'checkpoint summary' }] },
          },
        },
        {
          seq: 10,
          time: 1000,
          event: {
            type: 'user/message',
            seq: 10,
            time: 1000,
            data: { source: { kind: 'user' }, content: [{ type: 'text', text: '写一份详细设计文档' }] },
          },
        },
        {
          seq: 12,
          time: 1010,
          event: {
            type: 'tool/call',
            seq: 12,
            time: 1010,
            data: {
              turn: 1,
              callId: 'c-write-1',
              name: 'write',
              arguments: JSON.stringify({ path: 'docs/plan.md', content: '# Plan' }),
            },
          },
        },
        {
          seq: 15,
          time: 1050,
          event: {
            type: 'assistant/message',
            seq: 15,
            time: 1050,
            data: {
              turn: 1,
              message: { role: 'assistant', content: [{ type: 'text', text: '设计文档已落盘。' }] },
            },
          },
        },
      ],
    }

    let capturedDigestPrompt = ''
    let agentPoll = 0
    const service = createAiPhaseService({
      store,
      agentPollMs: 8,
      readSettings: async () => ({ ai: { phaseModel: 'deepseek::deepseek-reasoner' } }),
      sessionController: {
        create: async () => {
          agentPoll = 0
          return { sessionId: 'agent-review-1' }
        },
        selectModel: async () => {},
        prompt: async (req) => {
          capturedDigestPrompt = String((req && req.content && req.content[0] && req.content[0].text) || '')
        },
        state: async () => {
          agentPoll += 1
          return { running: agentPoll < 2 }
        },
        events: async (opts, signal) => {
          const sid = opts && opts.address ? opts.address.sessionId : ''
          if (sid === 'agent-review-1') {
            return {
              records: [
                {
                  seq: 1,
                  type: 'assistant/message',
                  data: {
                    message: {
                      role: 'assistant',
                      content: [
                        {
                          type: 'text',
                          text: JSON.stringify({
                            phases: [
                              {
                                startTurn: 1,
                                endTurn: 2,
                                phaseType: 'implement',
                                title18: '设计与存储实现',
                                status: 'done',
                                oneLine36: '完成设计并提交存储实现',
                                recap200: '完成设计文档与存储实现。',
                                rationale: {
                                  cutSummary: '完成设计与存储提交',
                                  confidence: 'high',
                                  clues: [{ turn: 2, kind: 'git_commit', detail: '提交 1a2b3c4' }],
                                },
                              },
                            ],
                          }),
                        },
                      ],
                    },
                  },
                },
              ],
            }
          }
          seenSignals.push(signal)
          seenBeforeSeqs.push(opts.beforeSeq ?? null)
          return opts.beforeSeq ? page2 : page1
        },
      },
    })

    const started = await service.startOrganizeHistory({ sessionId: 's-real-events', scope: 'all' })
    assert.equal(started.ok, true)
    // Wait for async job to finish
    for (let i = 0; i < 40; i += 1) {
      const st = service.getOrganizeStatus('s-real-events')
      if (st && st.status !== 'running') break
      await new Promise((r) => setTimeout(r, 15))
    }

    assert.equal(seenBeforeSeqs.length, 2, 'loadAllSessionTurns must paginate via beforeSeq when hasMore=true')
    assert.equal(seenBeforeSeqs[1], 30)
    assert.ok(seenSignals[0] && typeof seenSignals[0].aborted === 'boolean', 'must forward controller.signal')
    assert.ok(capturedDigestPrompt.includes('写一份详细设计文档'), 'must extract user/message data.content text')
    assert.ok(!capturedDigestPrompt.includes('checkpoint summary'), 'must ignore compact-checkpoint messages')
    assert.ok(capturedDigestPrompt.includes('docs/plan.md'), 'must extract createdFiles from tool/call')
    assert.ok(capturedDigestPrompt.includes('lib/store.js'), 'must extract modifiedFiles from tool/call')
    assert.ok(capturedDigestPrompt.includes('1a2b3c4'), 'must correlate tool/call + tool/result for git commits')
    await store.close()
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

// ---------------------------------------------------------------------------
// Critical #2: extractTimelineTurns exposes commits/createdFiles/modifiedFiles
// & decorateRowsWithPhaseChapters aggregates file +/- stats + commits from turnMetaByTurn
// ---------------------------------------------------------------------------
{
  const derivedRows = [
    { key: 'u1', kind: 'user', turn: 1, seq: 1, text: '新增配置模块', time: 1111 },
    {
      key: 't1',
      kind: 'tool',
      turn: 1,
      name: 'write',
      arguments: JSON.stringify({ path: 'src/new-cfg.js', content: 'export const x = 1' }),
    },
    {
      key: 'a1',
      kind: 'assistant',
      turn: 1,
      seq: 2,
      blocks: [{ type: 'text', text: '已创建 src/new-cfg.js。' }],
      time: 1120,
    },
  ]
  const turnTails = {
    tails: [
      {
        key: 'tail-1',
        turn: 1,
        seq: 2,
        anchorKey: 'a1',
        lastTextAnchorKey: 'a1',
        text: '已创建 src/new-cfg.js。',
        time: 1120,
        fallbackChanges: {
          total: 1,
          added: 10,
          deleted: 2,
          files: [{ path: 'src/new-cfg.js', added: 10, deleted: 2 }],
        },
        commits: [{ sha: 'deadbeef123', shortSha: 'deadbee', subject: 'feat: cfg' }],
      },
    ],
    members: new Set(['a1']),
  }
  const tl = extractTimelineTurns({ derivedRows, turnTails })
  assert.equal(tl.length, 1)
  assert.equal(tl[0].time, 1120)
  assert.deepEqual(
    tl[0].commits.map((c) => c.shortSha),
    ['deadbee'],
  )
  assert.ok(tl[0].createdFiles.includes('src/new-cfg.js'))

  // Collapsed chapter aggregation must pick up per-file added/deleted + commits even when plain rows have no commits/changedFiles
  const turnMetaByTurn = new Map([
    [
      1,
      {
        files: [{ path: 'src/new-cfg.js', display: 'src/new-cfg.js', added: 10, deleted: 2 }],
        commits: [{ sha: 'deadbeef123', shortSha: 'deadbee', subject: 'feat: cfg' }],
      },
    ],
  ])
  const decorated = decorateRowsWithPhaseChapters({
    rows: [
      { key: 'u1', kind: 'user', turn: 1, seq: 1, text: 'hi' },
      { key: 'a1', kind: 'assistant', turn: 1, seq: 2, blocks: [{ type: 'text', text: 'ok' }] },
    ],
    phases: [
      {
        phaseId: 'ph-1',
        phaseType: 'implement',
        title18: '配置',
        oneLine36: '新增配置',
        startTurn: 1,
        endTurn: 1,
        startSeq: 1,
        endSeq: 2,
        loaded: true,
      },
    ],
    collapsedPhaseIds: new Set(['ph-1']),
    phaseChaptersEnabled: true,
    changedMetaByTurn: turnMetaByTurn,
  })
  assert.equal(decorated[0].kind, 'phase-collapsed')
  assert.equal(decorated[0].recap200, '新增配置', 'Minor #9: must fall back to ph.oneLine36 (not ph.oneLine)')
  assert.equal(decorated[0].changedFiles[0].added, 10)
  assert.equal(decorated[0].changedFiles[0].deleted, 2)
  assert.equal(decorated[0].commits.length, 1)
  assert.equal(decorated[0].commits[0].shortSha, 'deadbee')
}

// ---------------------------------------------------------------------------
// Critical #4: Range diff captures first-turn tool calls with evSeq < startSeq,
// preserves literal $$ / $1 / $', paginates beforeSeq, and refuses unbounded git diff
// when a later turn outside the chapter touched the same file.
// ---------------------------------------------------------------------------
{
  const pagesCalled = []
  const diffSvc = createAiTurnDiffService({
    sessionController: {
      events: async (opts) => {
        pagesCalled.push(opts.beforeSeq ?? null)
        if (!opts.beforeSeq) {
          // Newer page: turn 2 edit + turn 3 later edit outside chapter
          return {
            hasMore: true,
            records: [
              {
                seq: 22,
                event: {
                  type: 'tool/call',
                  seq: 22,
                  data: {
                    turn: 2,
                    name: 'edit',
                    arguments: JSON.stringify({
                      path: 'src/price.js',
                      old_string: 'const price = "$100"',
                      new_string: 'const price = "$$100 and $1 and $\'"',
                    }),
                  },
                },
              },
              {
                seq: 25,
                event: {
                  type: 'assistant/message',
                  seq: 25,
                  data: { turn: 2, message: { role: 'assistant', content: [] } },
                },
              },
            ],
          }
        }
        // Older page: turn 1 write happens at seq 12, BEFORE turn 1's endSeq (startSeq=15)!
        return {
          hasMore: false,
          records: [
            {
              seq: 12,
              event: {
                type: 'tool/call',
                seq: 12,
                data: {
                  turn: 1,
                  name: 'write',
                  arguments: JSON.stringify({ path: 'src/price.js', content: 'const price = "$100"\n' }),
                },
              },
            },
            {
              seq: 15,
              event: {
                type: 'assistant/message',
                seq: 15,
                data: { turn: 1, message: { role: 'assistant', content: [] } },
              },
            },
          ],
        }
      },
    },
  })

  const res = await diffSvc.getTurnDiff({
    sessionId: 's-diff-1',
    startSeq: 15, // turn 1 assistant end seq — turn 1 write is at seq 12 (< 15)!
    endSeq: 25,
    turns: [1, 2],
    filePath: 'src/price.js',
    cwd: 'd:/workspace',
  })
  assert.equal(pagesCalled.length, 2, 'range diff must paginate via beforeSeq')
  assert.equal(res.available, true)
  assert.equal(res.scope, 'chapter-cumulative')
  assert.deepEqual(res.touchedTurns, [1, 2], 'must include turn 1 tool call even though seq 12 < startSeq 15')
  assert.ok(
    res.unifiedDiff.includes('const price = "$$100 and $1 and $\'"'),
    "replayCumulativeToolDiff must preserve literal $$ / $1 / $' without String.replace corruption",
  )

  // Unbounded workspace git diff leak guard: if a later turn (turn 3 > max chapter turn 2) also mutated the file,
  // and Priority 1 replay fails (shell mutation), do NOT return unbounded workspace git diff as chapter-cumulative!
  let gitDiffCalled = false
  const diffSvcLeak = createAiTurnDiffService({
    execGitDiff: async () => {
      gitDiffCalled = true
      return { ok: true, stdout: 'diff --git a/src/a.js b/src/a.js\n@@ -1 +1 @@\n-old\n+later-turn-leak' }
    },
    sessionController: {
      events: async () => ({
        hasMore: false,
        records: [
          {
            seq: 12,
            event: {
              type: 'tool/call',
              seq: 12,
              data: {
                turn: 1,
                name: 'edit',
                arguments: JSON.stringify({ path: 'src/a.js', old_string: 'v0', new_string: 'v1' }),
              },
            },
          },
          {
            seq: 14,
            event: {
              type: 'tool/call',
              seq: 14,
              data: { turn: 1, name: 'bash', arguments: JSON.stringify({ command: 'sed -i s/a/b/ src/a.js' }) },
            },
          },
          {
            seq: 30,
            event: {
              type: 'tool/call',
              seq: 30,
              data: {
                turn: 3,
                name: 'edit',
                arguments: JSON.stringify({ path: 'src/a.js', old_string: 'v1', new_string: 'v3' }),
              },
            },
          },
        ],
      }),
    },
  })
  const leakRes = await diffSvcLeak.getTurnDiff({
    sessionId: 's-diff-leak',
    startSeq: 15,
    endSeq: 20,
    turns: [1, 2],
    filePath: 'src/a.js',
    cwd: 'd:/workspace',
  })
  assert.equal(
    gitDiffCalled,
    false,
    'must not call unbounded workspace git diff when later turns also modified the file',
  )
  assert.equal(leakRes.scope, 'latest-turn-fallback')
}

// ---------------------------------------------------------------------------
// Important #5 (v2): phase-client emits error notice & clears organizeJob on poll exhaustion
// ---------------------------------------------------------------------------
{
  let emits = 0
  const notices = []
  const client = createPhaseClient({
    pollIntervalMs: 10,
    maxPollErrors: 2,
    rpc: async (action) => {
      if (action === 'aiPhaseOrganizeHistory') {
        return { ok: true, job: { sessionId: 's-exp', status: 'running', stage: 'thinking' } }
      }
      if (action === 'aiPhaseOrganizeStatus') throw new Error('network down')
      return { ok: true }
    },
    notificationCenter: {
      showNotice: (opts) => {
        notices.push(opts)
        return 'n1'
      },
    },
  })
  client.subscribe(() => {
    emits += 1
  })
  await client.startIncrementalCheck('s-exp')
  const emitsBefore = emits
  for (let i = 0; i < 40; i += 1) {
    if (!client.getSessionState('s-exp').organizeJob) break
    await new Promise((r) => setTimeout(r, 15))
  }
  assert.equal(client.getSessionState('s-exp').organizeJob, null)
  assert.ok(emits > emitsBefore, 'poll exhaustion must emit so UI clears running state')
  assert.equal(notices.length, 1)
  assert.equal(notices[0].status, 'error')
  client.dispose()
}

// ---------------------------------------------------------------------------
// Important #6 & Minor #9: phase-editor protects inherited:true chapters & clamps 18-char manual titles
// ---------------------------------------------------------------------------
{
  const inheritedPhases = [
    {
      phaseId: 'inh-1',
      startTurn: 1,
      endTurn: 4,
      startSeq: 1,
      endSeq: 40,
      loaded: true,
      inherited: true,
      title18: '父会话章1',
    },
    {
      phaseId: 'own-2',
      startTurn: 5,
      endTurn: 8,
      startSeq: 50,
      endSeq: 80,
      loaded: true,
      inherited: false,
      title18: '子会话章2',
    },
  ]
  const draft = createPhaseEditDraft(inheritedPhases)
  assert.equal(splitDraftAfter(draft, 2), null, 'splitDraftAfter must refuse inherited:true chapter')
  assert.equal(mergeDraftAt(draft, 0), null, 'mergeDraftAt must refuse merging with inherited:true chapter')
  assert.equal(moveDraftBoundary(draft, 0, 3), null, 'moveDraftBoundary must refuse moving inherited:true boundary')

  const longTitle = '一二三四五六七八九十十一十二十三十四十五十六十七十八十九二十'
  const titled = setDraftTitle(draft, 'own-2', longTitle)
  const plan = buildEditCommitPlan(titled)
  const ownPhase = plan.phases.find((p) => p.phaseId === 'own-2')
  assert.ok(Array.from(ownPhase.title18).length <= 18, 'manual title must be clamped to <= 18 Unicode chars')
}

// ---------------------------------------------------------------------------
// Important #7: validateAndRepairPhasePlan enforces lockedCutTurns & preserves open tail
// ---------------------------------------------------------------------------
{
  const turns = [1, 2, 3, 4, 5].map((t) => ({ turn: t, seq: t * 10, fullText: `turn ${t}` }))
  // Model returns a single span 1..5 crossing locked cuts [2, 4] and illegally closing maxTurn 5
  const repaired = validateAndRepairPhasePlan({
    rawPhases: [{ startTurn: 1, endTurn: 5, phaseType: 'implement', title18: '大合集' }],
    turns,
    lockedCutTurns: [2, 4],
  })
  assert.equal(repaired.phases.length, 2, 'must split across lockedCutTurns=[2,4] and leave turn 5 as open tail')
  assert.equal(repaired.phases[0].startTurn, 1)
  assert.equal(repaired.phases[0].endTurn, 2)
  assert.equal(repaired.phases[0].boundaryLocked, true)
  assert.equal(repaired.phases[1].startTurn, 3)
  assert.equal(repaired.phases[1].endTurn, 4)
  assert.equal(repaired.phases[1].boundaryLocked, true)

  // Single locked cut [2]: preserves 1..2 and leaves 3..5 as open tail without fabricating an artificial cut at 4
  const repairedSingleLock = validateAndRepairPhasePlan({
    rawPhases: [{ startTurn: 1, endTurn: 5, phaseType: 'implement', title18: '大合集' }],
    turns,
    lockedCutTurns: [2],
  })
  assert.equal(repairedSingleLock.phases.length, 1)
  assert.equal(repairedSingleLock.phases[0].startTurn, 1)
  assert.equal(repairedSingleLock.phases[0].endTurn, 2)
  assert.equal(repairedSingleLock.phases[0].boundaryLocked, true)
}

// ---------------------------------------------------------------------------
// Important #8 + #3 + #5 + #7 + #10 + #11: Static wiring assertions on Client files
// ---------------------------------------------------------------------------
{
  const aiCss = fs.readFileSync(path.join(PKG_ROOT, 'src/ui/styles/ai.js'), 'utf8')
  assert.ok(
    aiCss.includes('.fm-ai-vitem.is-phase-header+.fm-ai-vitem.is-phase-body') && aiCss.includes('margin-top:-4px'),
    'Important #8: styles/ai.js must bridge 4px flow gap between adjacent chapter vitems',
  )

  const appSrc = fs.readFileSync(path.join(PKG_ROOT, 'src/app.js'), 'utf8')
  assert.ok(
    appSrc.includes('PhaseIncrementalButton') && appSrc.includes('LazyTimelineView'),
    'v2: app.js must wire composer PhaseIncrementalButton and lazy TimelineView chunk',
  )

  const unitSrc = fs.readFileSync(path.join(PKG_ROOT, 'src/ai/unit-view.js'), 'utf8')
  assert.ok(
    unitSrc.includes('return Promise.resolve(effectiveLoadEarlier('),
    'Critical #3: requestEarlier must return Promise so ensureChapterLoaded can await pagination',
  )
  assert.ok(
    unitSrc.includes('loadedMinSeqRef'),
    'Critical #3: onLoadEarlierChapter must read live loadedMinSeqRef instead of stale closure',
  )
  const offsetMatches = unitSrc.match(/rowOffsetByKey\(\{\s*rows:\s*derivedRows/g) || []
  assert.equal(
    offsetMatches.length,
    0,
    'Important #7: all rowOffsetByKey calls must use decoratedFlowRows, not derivedRows',
  )

  const panelSrc = fs.readFileSync(path.join(PKG_ROOT, 'src/preview/panel.js'), 'utf8')
  const bannerCalls = panelSrc.match(/renderPhaseDiffBanner\(\)/g) || []
  assert.ok(
    bannerCalls.length >= 3,
    'Minor #11: preview/panel.js must render phase diff banner in all 3 diff render branches',
  )
}

console.log('ai-phase-review-fixes.unit.mjs PASS (all review regressions verified)')
