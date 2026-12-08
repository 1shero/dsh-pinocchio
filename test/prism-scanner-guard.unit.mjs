// Unit tests for Prism bounded directory scanner, 4-tier default-deny allowlist,
// canonical exclusion/budget snapshot, read-only Git/Diff extraction, and PrismSpecGuard.
import { strict as assert } from 'node:assert'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import {
  SPECTRUM_META,
  buildGitTimelineItems,
  classifyPrismFile,
  estimateTokenBudget,
  extractCommitFileManifest,
  extractGitDiff,
  fetchGitCommitPage,
  isDriveRootPath,
  isGeneratedOrLockPath,
  parseDiffManifestOutput,
  readSourceLineRange,
  resolveEffectiveSelection,
  scanDirectoryForPrism,
  sniffGitSummary,
  trimUtf8ToByteLimit,
} from '../lib/prism-scanner.js'
import {
  PRISM_SPEC_LIMITS,
  extractJsonObjectFromModelText,
  validateAndRepairBriefingSpec,
} from '../lib/prism-spec-guard.js'

let checks = 0
function ok(label, cond) {
  checks += 1
  assert.ok(cond, label)
}
function eq(actual, expected, label) {
  checks += 1
  assert.deepEqual(actual, expected, label)
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-prism-scan-'))

try {
  // 1. Drive root blocking
  eq(isDriveRootPath('C:\\'), true, 'blocks C:\\')
  eq(isDriveRootPath('D:/'), true, 'blocks D:/')
  eq(isDriveRootPath('/'), true, 'blocks /')
  eq(isDriveRootPath('\\\\server\\share'), true, 'blocks UNC share root')
  eq(isDriveRootPath('D:\\Projects\\app'), false, 'allows normal directory')

  const driveBlocked = await scanDirectoryForPrism('D:\\')
  eq(driveBlocked.ok, false, 'scanDirectoryForPrism rejects drive root')
  eq(driveBlocked.blockedReason, 'drive-root', 'returns drive-root blockedReason')

  // 2. 4-tier default-deny file allowlist
  const t1 = classifyPrismFile('src/app.ts', 2048)
  eq(t1.tier, 1, 'ts is tier 1')
  eq(t1.category, 'code', 'ts stays code category')
  eq(t1.readable, true, 'ts is readable')
  eq(t1.isNoise, false, 'ts is not noise')
  const t1Mts = classifyPrismFile('src/mod.mts', 1024)
  eq(t1Mts.tier, 1, 'mts is tier 1')
  eq(t1Mts.category, 'code', 'mts stays code category')

  const t1Md = classifyPrismFile('README.md', 70 * 1024)
  eq(t1Md.tier, 1, 'md is tier 1')
  eq(t1Md.warnOversize, true, 'tier 1 > 64KB sets warnOversize')

  for (const mediaPath of [
    'media/demo.mp4',
    'media/movie.mkv',
    'audio/song.mp3',
    'audio/lossless.flac',
    'subs/episode.srt',
    'subs/episode.ass',
    'subs/episode.vtt',
    'subs/song.lrc',
  ]) {
    const mRes = classifyPrismFile(mediaPath, 2048)
    eq(mRes.tier, 4, `${mediaPath} classified as tier 4`)
    eq(mRes.category, 'media', `${mediaPath} classified as media category`)
    eq(mRes.readable, false, `${mediaPath} is metadata-only (unreadable)`)
  }
  eq(SPECTRUM_META.media.label, '多媒体', 'SPECTRUM_META defines 多媒体 label')

  const t1Noise = classifyPrismFile('package-lock.json', 4096)
  eq(t1Noise.tier, 1, 'lockfile stays tier 1')
  eq(t1Noise.isNoise, true, 'package-lock.json marked noise')
  eq(classifyPrismFile('dist/bundle.min.js', 5000).isNoise, true, 'minified js marked noise')
  eq(classifyPrismFile('dist/bundle.js.map', 5000).isNoise, true, 'sourcemap marked noise')

  const t2Ok = classifyPrismFile('docs/spec.pdf', 5 * 1024 * 1024)
  eq(t2Ok.tier, 2, 'pdf is tier 2')
  eq(t2Ok.readable, true, 'pdf <= 32MB is readable')
  const t2Big = classifyPrismFile('docs/huge.docx', 33 * 1024 * 1024)
  eq(t2Big.tier, 2, 'huge docx is tier 2')
  eq(t2Big.readable, false, 'docx > 32MB marked unreadable')

  const t3Ok = classifyPrismFile('assets/arch.png', 512 * 1024)
  eq(t3Ok.tier, 3, 'png is tier 3')
  eq(t3Ok.readable, true, 'png <= 10MB is readable')
  const t3Big = classifyPrismFile('assets/raw.jpg', 11 * 1024 * 1024)
  eq(t3Big.readable, false, 'image > 10MB marked unreadable')

  for (const denied of [
    'arch/backup.zip',
    'bin/app.exe',
    'data/local.db',
    'ml/model.safetensors',
    'weird/file.unknownext',
  ]) {
    const res = classifyPrismFile(denied, 1024)
    eq(res.tier, 4, `${denied} classified as tier 4`)
    eq(res.category, 'other', `${denied} classified as other category`)
    eq(res.readable, false, `${denied} is unreadable`)
  }

  // 3. Bounded scan, noise dir exclusion, symlinks, overflow & parent-folder exclusion isolation
  const projDir = path.join(tmpRoot, 'proj')
  await fsp.mkdir(path.join(projDir, 'src'), { recursive: true })
  await fsp.mkdir(path.join(projDir, 'docs'), { recursive: true })
  await fsp.mkdir(path.join(projDir, 'assets'), { recursive: true })
  await fsp.mkdir(path.join(projDir, 'node_modules', 'pkg'), { recursive: true })
  await fsp.mkdir(path.join(projDir, '.git'), { recursive: true })

  await fsp.writeFile(path.join(projDir, 'README.md'), '# Project Overview\nHello world', 'utf8')
  await fsp.writeFile(path.join(projDir, 'docs', 'roadmap.md'), '# Roadmap\n- Ship M9.8', 'utf8')
  await fsp.writeFile(path.join(projDir, 'src', 'index.js'), 'export const x = 1\n', 'utf8')
  await fsp.writeFile(path.join(projDir, 'src', 'report.pdf'), 'fake-pdf', 'utf8')
  await fsp.writeFile(path.join(projDir, 'package-lock.json'), '{}', 'utf8')
  await fsp.writeFile(path.join(projDir, 'video.mp4'), 'binary-media', 'utf8')
  await fsp.writeFile(path.join(projDir, 'track.srt'), '1\n00:00:01,000 --> 00:00:02,000\nhi\n', 'utf8')
  await fsp.writeFile(path.join(projDir, 'node_modules', 'pkg', 'index.js'), 'ignored', 'utf8')
  for (let i = 1; i <= 5; i += 1) {
    await fsp.writeFile(path.join(projDir, 'assets', `pic${i}.png`), `png-${i}`, 'utf8')
  }

  const scan = await scanDirectoryForPrism(projDir, { includeGit: false })
  eq(scan.ok, true, 'scan succeeds')
  ok('noise dir node_modules excluded', !scan.allRelPaths.some((p) => p.includes('node_modules')))
  ok(
    'anchorRelPaths detects README.md and docs/roadmap.md',
    scan.anchorRelPaths.includes('README.md') && scan.anchorRelPaths.includes('docs/roadmap.md'),
  )
  ok('tree root carries fileCount and totalBytes', scan.tree.fileCount > 0 && scan.tree.totalBytes > 0)
  const docsNode = scan.tree.children.find((c) => c.name === 'docs')
  ok(
    'docs folder node carries fileCount and totalBytes',
    Boolean(docsNode && docsNode.fileCount === 1 && docsNode.totalBytes > 0),
  )

  // Overflow check with small maxEntries
  const overflowScan = await scanDirectoryForPrism(projDir, { includeGit: false, maxEntries: 3 })
  eq(overflowScan.ok, true, 'overflow scan still returns partial tree')
  eq(overflowScan.overflow, true, 'overflow flag set when maxEntries exceeded')

  // Review Focus #1: unchecking parent folder 'docs' completely excludes docs/roadmap.md from readFiles & budget
  const selExcludedDocs = resolveEffectiveSelection(scan, {
    excludedPaths: ['docs'],
    recentSampleCount: 10,
  })
  ok(
    'parent folder exclusion removes docs/roadmap.md from readFiles',
    !selExcludedDocs.readFiles.some((f) => f.relPath === 'docs/roadmap.md'),
  )
  ok('Tier 4 video.mp4 never enters readFiles', !selExcludedDocs.readFiles.some((f) => f.relPath === 'video.mp4'))
  ok(
    'noise package-lock.json never enters readFiles',
    !selExcludedDocs.readFiles.some((f) => f.relPath === 'package-lock.json'),
  )
  const selectedImages = selExcludedDocs.readFiles.filter((f) => f.tier === 3)
  ok('Tier 3 images strictly capped at 3', selectedImages.length <= 3)
  eq(selExcludedDocs.hasRichDocs, true, 'detects selected Tier 2 pdf')
  eq(selExcludedDocs.hasImages, true, 'detects selected Tier 3 images')

  const selWithDocs = resolveEffectiveSelection(scan, {
    excludedPaths: [],
    recentSampleCount: 10,
  })
  const budgetWithoutDocs = estimateTokenBudget(selExcludedDocs, null)
  const budgetWithDocs = estimateTokenBudget(selWithDocs, null)
  ok(
    'excluding parent folder reduces estimated content tokens',
    budgetWithoutDocs.contentTokens < budgetWithDocs.contentTokens,
  )

  // 4. Git summary & diff bounds (Review Focus #4)
  const hugeNumstat = Array.from({ length: 240 }, (_, idx) => `10\t2\tsrc/file-${idx}.js`).join('\n')
  const fakeExecGit = async (args) => {
    if (args[0] === 'rev-parse') return { stdout: 'main\nabc1234\n', stderr: '' }
    if (args[0] === 'log') {
      return {
        stdout:
          'abc1234\x1f2026-11-29T10:00:00Z\x1fAlice\x1ffea(prism): init\n 2 files changed, 15 insertions(+), 3 deletions(-)\n',
        stderr: '',
      }
    }
    if (args[0] === 'diff' && args.includes('--numstat')) {
      return { stdout: hugeNumstat, stderr: '' }
    }
    if (args[0] === 'diff') {
      return { stdout: '@@ -1 +1 @@\n-old\n+new\n' + 'x'.repeat(5000), stderr: '' }
    }
    if (args[0] === 'show' && args.some((a) => String(a).startsWith('HEAD:'))) {
      throw new Error('not in HEAD')
    }
    return { stdout: '', stderr: '' }
  }
  const gitSum = await sniffGitSummary(projDir, { includeGit: true, execGit: fakeExecGit, maxDiffFiles: 200 })
  eq(gitSum.present, true, 'git present')
  eq(gitSum.branch, 'main', 'branch parsed')
  eq(gitSum.commits.length, 1, 'commits parsed')
  eq(gitSum.workingTruncated, true, 'marks workingTruncated when > 200 files')
  eq(gitSum.workingChanges.length, 200, 'caps workingChanges at maxDiffFiles')

  const pureAddDiff = await extractGitDiff({
    rootPath: projDir,
    relPath: 'src/index.js',
    execGit: fakeExecGit,
    maxDiffBytes: 256,
  })
  eq(pureAddDiff.ok, true, 'extractGitDiff succeeds')
  eq(pureAddDiff.oldText, null, 'untracked/new file has oldText === null')
  eq(pureAddDiff.isPureAddOrDelete, true, 'pure add sets isPureAddOrDelete')
  eq(pureAddDiff.truncated, true, 'huge diff output truncated with flag')

  // 5. PrismSpecGuard: fenced JSON extraction, anti-hallucination & item-level healing
  const wrappedText =
    '这是模型分析说明：\n```json\n{"schemaVersion":1,"archetype":"project","headline":"测试项目"}\n```\n以上。'
  const extracted = extractJsonObjectFromModelText(wrappedText)
  eq(extracted && extracted.headline, '测试项目', 'extracts JSON from fenced markdown block')

  const validRelPaths = ['README.md', 'docs/roadmap.md', 'src/index.js']
  const presetColumns = [
    { title: '✅ 已达成', focusNote: '关注已交付成果' },
    { title: '🔥 近期推进', focusNote: '关注近期改动' },
  ]
  const dirtySpec = {
    schemaVersion: 1,
    archetype: 'unknown-type',
    headline: 'A'.repeat(150),
    stageLabel: '非常长的阶段标签超过限制',
    sections: [
      {
        key: 'sec1',
        title: 'AI擅自改名',
        items: [
          { text: '正常要点内容', evidencePaths: ['README.md', 'src/hallucinated.js'] },
          { text: '', evidencePaths: ['README.md'] },
          { evidencePaths: ['src/index.js'] },
        ],
      },
      {
        key: 'sec2',
        title: '栏目二',
        items: [{ text: 'B'.repeat(120), evidencePaths: ['docs\\roadmap.md'] }],
      },
    ],
    timelineAnnotations: {
      today: '今日完成测试链路',
      week: '本周推进核心引擎',
      invalidKey: 'should be dropped',
    },
    fileGroups: [
      {
        title: '真实组',
        files: [
          { path: 'README.md', role: '项目入口说明文档'.repeat(10) },
          { path: 'ghost/fake.ts', role: '幻觉文件' },
        ],
      },
      {
        title: '全幻觉空组',
        files: [{ path: 'nonexistent.md', role: '不存在' }],
      },
    ],
  }
  const repaired = validateAndRepairBriefingSpec(dirtySpec, {
    archetype: 'project',
    presetColumns,
    validRelPaths,
  })
  eq(repaired.ok, true, 'PrismSpecGuard repairs dirty spec without failing')
  eq(repaired.spec.archetype, 'project', 'falls back unknown archetype to option')
  ok('headline clipped to maxHeadlineChars', repaired.spec.headline.length <= PRISM_SPEC_LIMITS.maxHeadlineChars)
  ok(
    'stageLabel clipped to maxStageLabelChars',
    repaired.spec.stageLabel.length <= PRISM_SPEC_LIMITS.maxStageLabelChars,
  )
  eq(repaired.spec.sections[0].title, '✅ 已达成', 'aligns section title with presetColumns')
  eq(repaired.spec.sections[0].focusNote, '关注已交付成果', 'attaches preset focusNote')
  eq(repaired.spec.sections[0].items.length, 1, 'drops malformed items while preserving valid sibling')
  eq(repaired.spec.sections[0].items[0].evidencePaths, ['README.md'], 'strips hallucinated evidencePaths')
  eq(repaired.spec.sections[1].items[0].evidencePaths, ['docs/roadmap.md'], 'normalizes slash path to canonical')
  ok('droppedItems counts 2 malformed items', repaired.droppedItems >= 2)
  ok('strippedPaths counts hallucinated paths', repaired.strippedPaths.includes('src/hallucinated.js'))
  eq(repaired.spec.fileGroups.length, 1, 'drops empty fileGroup after stripping hallucinated files')
  eq(repaired.spec.fileGroups[0].files.length, 1, 'keeps only verified real file in fileGroup')
  ok(
    'role clipped to maxFileRoleChars',
    repaired.spec.fileGroups[0].files[0].role.length <= PRISM_SPEC_LIMITS.maxFileRoleChars,
  )
  eq('invalidKey' in repaired.spec.timelineAnnotations, false, 'drops unknown timelineAnnotations key')

  const invalidRes = validateAndRepairBriefingSpec('not json at all', { presetColumns, validRelPaths })
  eq(invalidRes.ok, false, 'non-JSON returns ok:false without throwing')
  eq(invalidRes.spec, null, 'non-JSON returns spec:null')

  // 8. sniffGitSummary separates branch vs headSha, uses --relative, falls back to .git/HEAD, and extractGitDiff handles subfolders
  const fakeRepoRoot = path.join(tmpRoot, 'fake-repo')
  const fakeSubDir = path.join(fakeRepoRoot, 'packages', 'sub')
  await fsp.mkdir(path.join(fakeRepoRoot, '.git'), { recursive: true })
  await fsp.mkdir(fakeSubDir, { recursive: true })
  await fsp.writeFile(path.join(fakeRepoRoot, '.git', 'HEAD'), 'ref: refs/heads/feat/local-clone\n', 'utf8')

  const seenGitArgs = []
  const fakeSha = '0123456789abcdef0123456789abcdef01234567'
  const gitSummary = await sniffGitSummary(fakeSubDir, {
    execGit: async (args) => {
      seenGitArgs.push(args)
      if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return { stdout: 'main\n' }
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') return { stdout: fakeSha + '\n' }
      if (args[0] === 'log') return { stdout: `${fakeSha}\x1f2026-11-29T10:00:00Z\x1fdev\x1ffeat: init\n` }
      if (args[0] === 'diff') return { stdout: '2\t1\tsrc/index.js\n' }
      return { stdout: '' }
    },
  })
  eq(gitSummary.present, true, 'sniffGitSummary detects cloned repo')
  eq(gitSummary.branch, 'main', 'sniffGitSummary reads branch separately from HEAD SHA')
  eq(gitSummary.headSha, fakeSha, 'sniffGitSummary captures full 40-char headSha')
  ok(
    'sniffGitSummary passes --relative to git diff numstat',
    seenGitArgs.some((a) => a[0] === 'diff' && a.includes('--relative')),
  )
  eq(gitSummary.workingChanges[0].relPath, 'src/index.js', 'subfolder numstat retains folder-relative path')

  const fallbackScan = await scanDirectoryForPrism(fakeRepoRoot, {
    includeGit: true,
    execGit: async () => {
      const err = new Error('spawn git ENOENT')
      err.code = 'ENOENT'
      throw err
    },
  })
  eq(fallbackScan.git.present, true, 'pure-Node .git/HEAD fallback recognizes repo when git CLI fails')
  eq(fallbackScan.git.branch, 'feat/local-clone', 'pure-Node .git/HEAD fallback parses ref branch')

  const diffCalls = []
  const subDiff = await extractGitDiff({
    rootPath: fakeSubDir,
    relPath: 'src/index.js',
    execGit: async (args) => {
      diffCalls.push(args)
      if (args[0] === 'rev-parse') return { stdout: fakeRepoRoot + '\n' }
      if (args[0] === 'diff') return { stdout: '@@ -1 +1 @@\n-old\n+new\n' }
      return { stdout: '' }
    },
  })
  eq(subDiff.ok, true, 'extractGitDiff succeeds from subfolder inside cloned repo')
  ok(
    'extractGitDiff resolves repo-relative path for subfolder target',
    diffCalls.some((a) => a.some((arg) => String(arg).includes('packages/sub/src/index.js'))),
  )

  // 9. extractJsonObjectFromModelText recovers JSON despite stray braces, multi-fence chatter, syntax quirks & mild truncation
  const strayBracesInput = [
    '我将先解释契约 {schemaVersion: broken} 然后再给结果：',
    '```',
    'non-json note block',
    '```',
    '```json',
    '{',
    '  "schemaVersion": 1,',
    '  // inline comment',
    '  "archetype": "project",',
    '  "headline": "第一行',
    '第二行稳定总结",',
    '  "stageLabel": "推进中",',
    '  "sections": [',
    '    { "key": "s1", "title": "进展", "items": [{ "text": "完成", "evidencePaths": ["README.md"], }], },',
    '  ],',
    '}',
    '```',
  ].join('\n')
  const recovered = extractJsonObjectFromModelText(strayBracesInput)
  eq(
    Boolean(recovered && recovered.headline),
    true,
    'extractJsonObjectFromModelText recovers JSON after stray braces & syntax quirks',
  )
  eq(recovered.sections[0].items[0].evidencePaths, ['README.md'], 'trailing commas & raw newline repaired cleanly')

  const unclosedTruncated =
    '```json\n{"schemaVersion":1,"archetype":"project","headline":"截断恢复","stageLabel":"进行中","sections":[{"key":"s1","title":"成果","items":[{"text":"验证'
  const repairedTrunc = extractJsonObjectFromModelText(unclosedTruncated)
  eq(
    Boolean(repairedTrunc && repairedTrunc.headline === '截断恢复'),
    true,
    'extractJsonObjectFromModelText closes unclosed markdown fence & truncated JSON',
  )

  // 10. Soft warning at softWarnEntries continues walking remaining directories up to maxEntries (200k default)
  const softWalkRoot = path.join(tmpRoot, 'soft-warn-proj')
  await fsp.mkdir(path.join(softWalkRoot, 'alpha'), { recursive: true })
  await fsp.mkdir(path.join(softWalkRoot, 'zebra'), { recursive: true })
  for (let i = 1; i <= 5; i += 1) {
    await fsp.writeFile(path.join(softWalkRoot, 'alpha', `a${i}.txt`), `a${i}`, 'utf8')
  }
  await fsp.writeFile(path.join(softWalkRoot, 'zebra', 'z-final.txt'), 'zebra-content', 'utf8')
  const softScan = await scanDirectoryForPrism(softWalkRoot, {
    includeGit: false,
    softWarnEntries: 4,
    maxEntries: 100,
  })
  eq(softScan.ok, true, 'soft warning scan succeeds')
  eq(softScan.overflow, true, 'soft warning sets overflow=true past threshold')
  const zebraNode = softScan.tree.children.find((c) => c.name === 'zebra')
  eq(Boolean(zebraNode && zebraNode.fileCount === 1), true, 'soft warning continues scanning remaining folders (zebra)')
  eq(softScan.stats.totalFiles, 6, 'soft warning accumulates totalFiles across all remaining folders')

  // 11. Leaf file folding per directory (> maxLeafFilesPerDir) keeps stats accurate & sets omittedFileCount
  const leafFoldRoot = path.join(tmpRoot, 'leaf-fold-proj')
  await fsp.mkdir(leafFoldRoot, { recursive: true })
  for (let i = 1; i <= 12; i += 1) {
    await fsp.writeFile(path.join(leafFoldRoot, `item-${String(i).padStart(2, '0')}.txt`), `body-${i}`, 'utf8')
  }
  const leafFoldScan = await scanDirectoryForPrism(leafFoldRoot, {
    includeGit: false,
    maxLeafFilesPerDir: 5,
  })
  eq(leafFoldScan.stats.totalFiles, 12, 'leaf folding keeps exact totalFiles in stats')
  eq(leafFoldScan.tree.fileCount, 12, 'leaf folding keeps exact dirNode.fileCount')
  eq(leafFoldScan.tree.children.filter((c) => c.type === 'file').length, 5, 'leaf folding caps mounted UI leaf files')
  eq(leafFoldScan.tree.omittedFileCount, 7, 'leaf folding reports omittedFileCount')
  ok('leaf folding reports omittedFileBytes', leafFoldScan.tree.omittedFileBytes > 0)

  // 12. 100-commit Git timeline pull vs 3-commit token budget cap
  let seenLogLimitArg = ''
  const multiCommits = Array.from({ length: 8 }, (_, idx) => {
    const hash = `000000000000000000000000000000000000000${idx + 1}`.slice(-40)
    return `${hash}\x1f2026-11-2${Math.max(1, 9 - idx)}T10:00:00Z\x1fDev\x1fcommit-${idx + 1}\n 1 file changed, 3 insertions(+)\n`
  }).join('')
  const multiGitSum = await sniffGitSummary(fakeRepoRoot, {
    execGit: async (args) => {
      if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return { stdout: 'main\n' }
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') return { stdout: `${fakeSha}\n` }
      if (args[0] === 'log') {
        const nIdx = args.indexOf('-n')
        seenLogLimitArg = nIdx >= 0 ? args[nIdx + 1] : ''
        return { stdout: multiCommits }
      }
      return { stdout: '' }
    },
  })
  eq(seenLogLimitArg, '100', 'sniffGitSummary requests up to 100 Git commits for timeline')
  eq(multiGitSum.commits.length, 8, 'sniffGitSummary retains all returned timeline commits (>3)')
  const cappedBudget = estimateTokenBudget({ activeFiles: [], readFiles: [] }, multiGitSum)
  eq(cappedBudget.gitTokens, 3 * 120, 'estimateTokenBudget caps Git commit prompt budget at 3 commits')

  // 13. Multimedia spectrum grouping + default-collapsed subdirs + oversize badge removal
  const mediaSpecSeg = scan.spectrum.find((s) => s.category === 'media')
  ok(
    'scan.spectrum groups video + subtitle under media (多媒体)',
    Boolean(mediaSpecSeg && mediaSpecSeg.label === '多媒体' && mediaSpecSeg.count === 2),
  )

  const collapseProj = path.join(tmpRoot, 'collapse-proj')
  await fsp.mkdir(path.join(collapseProj, 'normal-sub'), { recursive: true })
  await fsp.mkdir(path.join(collapseProj, 'huge-sub'), { recursive: true })
  await fsp.writeFile(path.join(collapseProj, 'normal-sub', 'README.md'), '# Small Anchor\n', 'utf8')
  await fsp.writeFile(path.join(collapseProj, 'huge-sub', 'large-notes.md'), 'X'.repeat(70 * 1024), 'utf8')
  const collapseScan = await scanDirectoryForPrism(collapseProj, { includeGit: false })
  const normalSubNode = collapseScan.tree.children.find((c) => c.name === 'normal-sub')
  const hugeSubNode = collapseScan.tree.children.find((c) => c.name === 'huge-sub')
  const hugeFile = hugeSubNode && hugeSubNode.children.find((c) => c.name === 'large-notes.md')
  eq(normalSubNode && normalSubNode.expanded, false, 'normal-sub with small anchor defaults to collapsed')
  eq(hugeSubNode && hugeSubNode.expanded, true, 'huge-sub with selected warnOversize file auto-expands')
  eq(hugeFile && hugeFile.warnOversize, true, 'large-notes.md keeps warnOversize:true')
  ok('roleBadge no longer outputs oversize badge', Boolean(hugeFile && hugeFile.roleBadge !== 'oversize'))

  // 14. Gazette V4 scanner extensions: isGeneratedOrLockPath, extractCommitFileManifest, readSourceLineRange, range extractGitDiff
  eq(isGeneratedOrLockPath('packages/dsh-pinocchio/client.js'), true, 'client.js tagged as generated bundle')
  eq(isGeneratedOrLockPath('packages/dsh-pinocchio/client-prism.js'), true, 'client-prism.js tagged as generated')
  eq(isGeneratedOrLockPath('package-lock.json'), true, 'package-lock.json tagged as lockfile')
  eq(isGeneratedOrLockPath('dist/app.min.js'), true, '*.min.js tagged as generated')
  eq(isGeneratedOrLockPath('lib/http-routes.js'), false, 'lib/http-routes.js is handwritten source')
  eq(isGeneratedOrLockPath('docs/dev/pitfalls.md'), false, 'docs/dev/pitfalls.md is handwritten doc')

  const manifestCalls = []
  const fakeManifestRes = await extractCommitFileManifest({
    rootPath: fakeRepoRoot,
    commits: ['aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'],
    execGit: async (args) => {
      manifestCalls.push(args)
      if (args[0] === 'rev-parse') return { stdout: fakeRepoRoot + '\n' }
      if (args[0] === 'show' && args.includes('--numstat')) {
        const sha = args[args.length - 1]
        if (sha.startsWith('aaaa')) {
          return {
            stdout:
              'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\x1faaaaaaa\x1f2026-12-01\x1fDev\x1ffix: exact routes\x1fExact routes bypass trailing-slash prefix bug.\x1e\n' +
              '42\t12\tlib/http-routes.js\n' +
              '800\t750\tclient-prism.js\n',
          }
        }
        return {
          stdout:
            'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\x1fbbbbbbb\x1f2026-12-01\x1fDev\x1fdocs: add pitfall 33\x1fDocument root cause.\x1e\n' +
            '18\t2\tdocs/dev/pitfalls.md\n',
        }
      }
      if (args[0] === 'show' && args.includes('--name-status')) {
        const sha = args[args.length - 1]
        return {
          stdout: sha.startsWith('aaaa') ? 'M\tlib/http-routes.js\nM\tclient-prism.js\n' : 'M\tdocs/dev/pitfalls.md\n',
        }
      }
      return { stdout: '' }
    },
  })
  eq(fakeManifestRes.ok, true, 'extractCommitFileManifest succeeds across multiple commits')
  eq(fakeManifestRes.commits.length, 2, 'manifest captures both commit metadata & bodies')
  eq(
    fakeManifestRes.handwrittenFiles.map((f) => f.relPath),
    ['lib/http-routes.js', 'docs/dev/pitfalls.md'],
    'manifest separates handwritten source/docs from generated bundles',
  )
  eq(
    fakeManifestRes.generatedFiles.map((f) => f.relPath),
    ['client-prism.js'],
    'manifest places client-prism.js in generatedFiles',
  )

  const lineFileRoot = path.join(tmpRoot, 'line-range-proj')
  await fsp.mkdir(path.join(lineFileRoot, 'lib'), { recursive: true })
  const numberedLines = Array.from({ length: 40 }, (_, i) => `const line_${i + 1} = ${i + 1}`).join('\n')
  await fsp.writeFile(path.join(lineFileRoot, 'lib', 'sample.js'), numberedLines + '\n', 'utf8')
  const diskSlice = await readSourceLineRange({
    rootPath: lineFileRoot,
    relPath: 'lib/sample.js',
    startLine: 10,
    endLine: 13,
  })
  eq(diskSlice.ok, true, 'readSourceLineRange reads verbatim lines from disk')
  eq(diskSlice.startLine, 10, 'readSourceLineRange preserves 1-based startLine')
  eq(diskSlice.endLine, 13, 'readSourceLineRange preserves 1-based endLine')
  eq(
    diskSlice.snippet,
    'const line_10 = 10\nconst line_11 = 11\nconst line_12 = 12\nconst line_13 = 13',
    'readSourceLineRange returns exact verbatim snippet',
  )
  const commitSlice = await readSourceLineRange({
    rootPath: fakeRepoRoot,
    relPath: 'lib/http-routes.js',
    startLine: 2,
    endLine: 3,
    commit: 'e264b9d',
    execGit: async (args) => {
      if (args[0] === 'rev-parse') return { stdout: fakeRepoRoot + '\n' }
      if (args[0] === 'show' && args[1] === 'e264b9d:lib/http-routes.js') {
        return { stdout: 'line1\nconst exact = true\nreturn exact\nline4\n' }
      }
      return { stdout: '' }
    },
  })
  eq(commitSlice.ok, true, 'readSourceLineRange reads verbatim lines from git show <commit>:<path>')
  eq(commitSlice.snippet, 'const exact = true\nreturn exact', 'commit line slice matches exact commit revision')
  const badTravSlice = await readSourceLineRange({
    rootPath: lineFileRoot,
    relPath: '../escape.js',
    startLine: 1,
    endLine: 5,
  })
  eq(badTravSlice.ok, false, 'readSourceLineRange rejects parent traversal path')
  const oobSlice = await readSourceLineRange({
    rootPath: lineFileRoot,
    relPath: 'lib/sample.js',
    startLine: 999,
    endLine: 1005,
  })
  eq(oobSlice.ok, false, 'readSourceLineRange rejects out-of-range startLine')

  const rangeDiffArgs = []
  const rangeDiff = await extractGitDiff({
    rootPath: fakeRepoRoot,
    relPath: 'lib/http-routes.js',
    fromCommit: '1111111',
    toCommit: '2222222',
    execGit: async (args) => {
      rangeDiffArgs.push(args)
      if (args[0] === 'rev-parse') return { stdout: fakeRepoRoot + '\n' }
      if (args[0] === 'diff') return { stdout: '@@ -10,2 +10,3 @@\n-old\n+new\n' }
      return { stdout: '' }
    },
  })
  eq(rangeDiff.ok, true, 'extractGitDiff supports fromCommit..toCommit single-file range')
  ok(
    'range diff invokes git diff <from>^..<to> -- <path>',
    rangeDiffArgs.some((a) => a[0] === 'diff' && a.includes('1111111^..2222222') && a.includes('lib/http-routes.js')),
  )

  // 15. Smart Git depth (maxCommits), (pathKey, headSha) cache hook skip, fetchGitCommitPage (--skip + limit+1), & buildGitTimelineItems
  const makeSyntheticCommits = (count, startIdx = 0) =>
    Array.from({ length: count }, (_, i) => {
      const idx = startIdx + i
      const hash = `100000000000000000000000000000000000${String(idx + 1).padStart(4, '0')}`.slice(-40)
      const iso = new Date(Date.now() - idx * 3600 * 1000).toISOString()
      return `${hash}\x1f${iso}\x1fDev\x1fcommit-${idx + 1}\n 2 files changed, ${idx + 5} insertions(+), 1 deletion(-)\n`
    }).join('')

  let pageLogCalls = 0
  let cacheSavedArg = null
  const customDepthSum = await sniffGitSummary(fakeRepoRoot, {
    maxCommits: 20,
    onCommitsLoaded: (payload) => {
      cacheSavedArg = payload
    },
    execGit: async (args) => {
      if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return { stdout: 'feat/test\n' }
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') return { stdout: `${fakeSha}\n` }
      if (args[0] === 'log') {
        pageLogCalls += 1
        eq(args[args.indexOf('-n') + 1], '20', 'sniffGitSummary honors explicit maxCommits:20')
        return { stdout: makeSyntheticCommits(20, 0) }
      }
      if (args[0] === 'diff') return { stdout: '3\t1\tsrc/app.js\n' }
      return { stdout: '' }
    },
  })
  eq(customDepthSum.commits.length, 20, 'sniffGitSummary returns 20 commits for maxCommits:20')
  eq(customDepthSum.loadedCommitCount, 20, 'sniffGitSummary reports loadedCommitCount:20')
  eq(customDepthSum.hasMoreCommits, true, 'sniffGitSummary marks hasMoreCommits:true when full batch returned')
  eq(customDepthSum.workingChanges.length, 1, 'sniffGitSummary still runs diff --numstat in parallel')
  ok('onCommitsLoaded receives headSha and 20 commits', Boolean(cacheSavedArg && cacheSavedArg.commits.length === 20))

  // Cache hit skips `git log` completely while refreshing working diff
  let logCallsOnHit = 0
  let diffCallsOnHit = 0
  const cachedHitSum = await sniffGitSummary(fakeRepoRoot, {
    maxCommits: 20,
    resolveCachedCommits: ({ headSha, maxCommits }) => {
      if (headSha === fakeSha && maxCommits <= cacheSavedArg.commits.length) {
        return { commits: cacheSavedArg.commits, hasMoreCommits: true }
      }
      return null
    },
    execGit: async (args) => {
      if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return { stdout: 'feat/test\n' }
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') return { stdout: `${fakeSha}\n` }
      if (args[0] === 'log') {
        logCallsOnHit += 1
        return { stdout: '' }
      }
      if (args[0] === 'diff') {
        diffCallsOnHit += 1
        return { stdout: '4\t2\tsrc/app.js\n' }
      }
      return { stdout: '' }
    },
  })
  eq(logCallsOnHit, 0, 'resolveCachedCommits cache hit skips git log completely')
  eq(diffCallsOnHit, 1, 'resolveCachedCommits cache hit still refreshes git diff --numstat')
  eq(cachedHitSum.commits.length, 20, 'cache hit preserves all cached commits')
  eq(cachedHitSum.hasMoreCommits, true, 'cache hit preserves hasMoreCommits flag')

  // fetchGitCommitPage uses --skip and -n limit+1 to compute exact hasMore
  let seenPageArgs = null
  const pagedRes = await fetchGitCommitPage(fakeRepoRoot, {
    skip: 20,
    limit: 20,
    hardCap: 200,
    execGit: async (args) => {
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') return { stdout: `${fakeSha}\n` }
      if (args[0] === 'log') {
        seenPageArgs = args
        return { stdout: makeSyntheticCommits(21, 20) }
      }
      return { stdout: '' }
    },
  })
  eq(pagedRes.ok, true, 'fetchGitCommitPage returns ok:true')
  eq(pagedRes.commits.length, 20, 'fetchGitCommitPage trims 21st probe commit to exact limit')
  eq(pagedRes.hasMore, true, 'fetchGitCommitPage detects hasMore:true from limit+1 probe')
  ok(
    'fetchGitCommitPage passes --skip 20 -n 21 --shortstat',
    Boolean(
      seenPageArgs &&
      seenPageArgs[seenPageArgs.indexOf('--skip') + 1] === '20' &&
      seenPageArgs[seenPageArgs.indexOf('-n') + 1] === '21' &&
      seenPageArgs.includes('--shortstat'),
    ),
  )

  const tailPageRes = await fetchGitCommitPage(fakeRepoRoot, {
    skip: 40,
    limit: 20,
    hardCap: 200,
    execGit: async (args) => {
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') return { stdout: `${fakeSha}\n` }
      if (args[0] === 'log') return { stdout: makeSyntheticCommits(5, 40) }
      return { stdout: '' }
    },
  })
  eq(tailPageRes.commits.length, 5, 'tail page returns remaining 5 commits')
  eq(tailPageRes.hasMore, false, 'tail page sets hasMore:false when fewer than limit+1 returned')

  const capPageRes = await fetchGitCommitPage(fakeRepoRoot, { skip: 200, limit: 20, hardCap: 200 })
  eq(capPageRes.ok, true, 'fetchGitCommitPage succeeds cleanly at hardCap')
  eq(capPageRes.commits.length, 0, 'hardCap returns empty commits array')
  eq(capPageRes.hasMore, false, 'hardCap returns hasMore:false')

  const nowTs = Date.now()
  const gitBuckets = buildGitTimelineItems(
    [
      { hash: 'a1', shortHash: 'a1', date: new Date(nowTs - 60_000).toISOString(), subject: 'today', author: 'Dev' },
      {
        hash: 'a2',
        shortHash: 'a2',
        date: new Date(nowTs - 45 * 86400_000).toISOString(),
        subject: 'older',
        author: 'Dev',
      },
    ],
    nowTs,
  )
  eq(gitBuckets.today.length, 1, 'buildGitTimelineItems places recent commit in today bucket')
  eq(gitBuckets.earlier.length, 1, 'buildGitTimelineItems places >30d commit in earlier bucket')

  // 16. On-demand Diff Manifest mode, streaming truncation safety & handwritten src/*/client.js classification
  eq(
    isGeneratedOrLockPath('packages/dsh-pinocchio/src/prism/client.js'),
    false,
    'src/prism/client.js is handwritten source, NOT a generated bundle',
  )
  eq(
    isGeneratedOrLockPath('src/toaster/client.js'),
    false,
    'src/toaster/client.js is handwritten source, NOT a generated bundle',
  )
  eq(
    isGeneratedOrLockPath('packages/dsh-pinocchio/client.js'),
    true,
    'top-level package client.js remains classified as generated bundle',
  )

  const parsedManifest = parseDiffManifestOutput(
    [
      '900\t800\tpackages/dsh-pinocchio/client.js',
      '24\t6\tpackages/dsh-pinocchio/src/prism/client.js',
      '-\t-\tassets/logo.png',
      '12\t4\tsrc/{old-name.js => new-name.js}',
      '500\t100\tpackage-lock.json',
    ].join('\n'),
    [
      'M\tpackages/dsh-pinocchio/client.js',
      'M\tpackages/dsh-pinocchio/src/prism/client.js',
      'A\tassets/logo.png',
      'R100\tsrc/old-name.js\tsrc/new-name.js',
      'M\tpackage-lock.json',
    ].join('\n'),
  )
  eq(parsedManifest.totalFileCount, 5, 'parseDiffManifestOutput captures all 5 changed files')
  eq(
    parsedManifest.files.map((f) => f.file),
    [
      'packages/dsh-pinocchio/src/prism/client.js',
      'assets/logo.png',
      'src/new-name.js',
      'packages/dsh-pinocchio/client.js',
      'package-lock.json',
    ],
    'parseDiffManifestOutput sorts handwritten files first and generated/lock files to bottom',
  )
  eq(parsedManifest.files[1].binary, true, 'binary numstat line sets binary:true')
  eq(parsedManifest.files[2].status, 'R', 'rename status parsed as R')
  eq(parsedManifest.files[2].oldFile, 'src/old-name.js', 'rename preserves oldFile path')
  eq(parsedManifest.files[3].generated, true, 'bundle client.js flagged generated:true')

  // extractGitDiff mode:'manifest' invokes ONLY numstat + name-status (zero --patch)
  const manifestExecCalls = []
  const manifestDiffRes = await extractGitDiff({
    rootPath: fakeRepoRoot,
    commit: 'abc1234',
    mode: 'manifest',
    execGit: async (args) => {
      manifestExecCalls.push(args)
      if (args[0] === 'rev-parse') return { stdout: fakeRepoRoot + '\n' }
      if (args[0] === 'show' && args.includes('--numstat')) {
        return { stdout: '800\t700\tclient.js\n10\t2\tsrc/app.js\n' }
      }
      if (args[0] === 'show' && args.includes('--name-status')) {
        return { stdout: 'M\tclient.js\nM\tsrc/app.js\n' }
      }
      return { stdout: '' }
    },
  })
  eq(manifestDiffRes.ok, true, 'extractGitDiff mode:manifest succeeds')
  eq(manifestDiffRes.mode, 'manifest', 'returns mode:manifest')
  eq(manifestDiffRes.pathScope, 'repo', 'manifest returns pathScope:repo')
  eq(
    manifestDiffRes.files.map((f) => f.file),
    ['src/app.js', 'client.js'],
    'manifest puts handwritten src/app.js ahead of generated client.js',
  )
  eq(
    manifestExecCalls.some((a) => a.includes('--patch')),
    false,
    'manifest mode never invokes --patch',
  )

  // Single-file commit patch with pathScope:'repo' runs ONLY 1 git show --patch (no redundant oldText/newText pulls)
  const singlePatchCalls = []
  const singlePatchRes = await extractGitDiff({
    rootPath: fakeSubDir,
    relPath: 'docs/wiki/modules/prism.md',
    commit: 'abc1234',
    mode: 'patch',
    pathScope: 'repo',
    execGit: async (args) => {
      singlePatchCalls.push(args)
      if (args[0] === 'rev-parse') return { stdout: fakeRepoRoot + '\n' }
      if (args[0] === 'show' && args.includes('--patch')) {
        return {
          stdout:
            'diff --git a/docs/wiki/modules/prism.md b/docs/wiki/modules/prism.md\nnew file mode 100644\n--- /dev/null\n+++ b/docs/wiki/modules/prism.md\n@@ -0,0 +1,2 @@\n+# Title\n+Body\n',
        }
      }
      return { stdout: '' }
    },
  })
  eq(singlePatchRes.ok, true, 'single-file commit patch succeeds')
  eq(singlePatchRes.isPureAddOrDelete, true, 'detects pure add from unified patch header')
  eq(
    singlePatchCalls.filter((a) => a[0] === 'show').length,
    1,
    'single-file commit diff runs only 1 git show command (skips oldText/newText blobs)',
  )
  ok(
    'pathScope:repo keeps repo-relative path intact even from subfolder rootPath',
    singlePatchCalls.some((a) => a[0] === 'show' && a[a.length - 1] === 'docs/wiki/modules/prism.md'),
  )

  // UTF-8 safe byte trimming never emits U+FFFD replacement characters
  const cjkTrimmed = trimUtf8ToByteLimit('中文测试一行内容\n'.repeat(80), 300)
  eq(cjkTrimmed.truncated, true, 'trimUtf8ToByteLimit marks truncated:true when exceeding cap')
  ok('trimUtf8ToByteLimit stays within byte limit', Buffer.byteLength(cjkTrimmed.text, 'utf8') <= 300)
  ok('trimUtf8ToByteLimit never splits multibyte UTF-8 characters', !cjkTrimmed.text.includes('\uFFFD'))

  console.log(`prism-scanner-guard unit: ${checks} checks passed`)
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true })
}
