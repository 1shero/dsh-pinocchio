// Unit tests for Prism optional component switch, cache/internal-workspace helpers,
// and WASM SQLite dual-store (persistent prism.db + disposable prism-cache.db).
import { strict as assert } from 'node:assert'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { prismCacheDir } from '../lib/cache.js'
import {
  INTERNAL_WORKSPACE_SPEC,
  internalPrismRunDir,
  isAnyInternalPath,
  isAnyPrismRunPath,
} from '../lib/internal-workspaces.js'
import { apply as applyPrismComponent } from '../lib/prism-component.js'
import { prismActive, setPrismActive } from '../lib/prism.js'
import { BUILTIN_PRISM_PRESETS, createPrismStore, normalizePrismPathKey } from '../lib/prism-store.js'

let checks = 0
function ok(label, cond) {
  checks += 1
  assert.ok(cond, label)
}
function eq(actual, expected, label) {
  checks += 1
  assert.deepEqual(actual, expected, label)
}

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fm-prism-store-'))
const prevEnvCacheDir = process.env.FM_CACHE_DIR
process.env.FM_CACHE_DIR = path.join(tmpRoot, 'cache')

try {
  // 1. Optional component lifecycle & internal workspace registration
  setPrismActive(false)
  eq(prismActive(), false, 'prism starts inactive when reset')
  const disposers = []
  applyPrismComponent({
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') disposers.push(cleanup)
    },
  })
  eq(prismActive(), true, 'apply(ctx) activates prism flag')
  for (const fn of disposers) fn()
  eq(prismActive(), false, 'effect cleanup deactivates prism flag')

  ok('INTERNAL_WORKSPACE_SPEC defines prism', Boolean(INTERNAL_WORKSPACE_SPEC.prism))
  const sampleDataDir = path.join(tmpRoot, 'data-dir')
  const runDir = internalPrismRunDir(sampleDataDir, 'run-123')
  ok(
    'internalPrismRunDir points under internal-workspace/prism/runs',
    runDir.includes(path.join('prism', 'runs', 'run-123')),
  )
  ok('isAnyPrismRunPath detects runDir', isAnyPrismRunPath(runDir, sampleDataDir))
  ok('isAnyInternalPath includes prism runDir', isAnyInternalPath(runDir, sampleDataDir))
  const cacheDirPath = await prismCacheDir()
  ok('prismCacheDir resolves under cache/prism', cacheDirPath.endsWith(path.join('cache', 'prism')))

  // 2. Path key normalization
  eq(normalizePrismPathKey('\\\\?\\D:\\Proj\\\\Sub\\'), 'd:/proj/sub', 'normalizes Windows slashes and case')
  eq(normalizePrismPathKey('D:\\'), 'd:/', 'preserves drive root trailing slash')

  // 3. Dual-store initialization, lazy loading, builtin presets, zero user-dir pollution
  const dataDir = path.join(tmpRoot, 'app-data')
  const cacheDir = path.join(tmpRoot, 'app-cache', 'prism')
  const userFolder = path.join(tmpRoot, 'user-proj')
  const userSubFolder = path.join(userFolder, 'docs')
  await fsp.mkdir(userSubFolder, { recursive: true })
  await fsp.writeFile(path.join(userFolder, 'README.md'), '# Proj', 'utf8')

  let loaderCalls = 0
  const store = createPrismStore({
    dataDir,
    getCacheDir: async () => cacheDir,
    sqlLoader: async () => {
      loaderCalls += 1
      const mod = await import('sql.js')
      return mod.default || mod
    },
  })

  // Lazy load: sqlLoader not called until first operation
  eq(loaderCalls, 0, 'store does not load WASM SQLite on construction')

  const presets = await store.listPresets()
  eq(loaderCalls, 1, 'store initializes WASM SQLite lazily on first query')
  ok('persistent prism.db exists under <dataDir>/prism', fs.existsSync(path.join(dataDir, 'prism', 'prism.db')))
  ok('cache prism-cache.db exists under <cacheDir>', fs.existsSync(path.join(cacheDir, 'prism-cache.db')))
  eq(fs.readdirSync(userFolder).sort(), ['README.md', 'docs'], 'zero hidden files written to user folder')

  const builtinIds = presets.map((p) => p.id).sort()
  eq(builtinIds, ['collection', 'general', 'project'], 'seeds 3 builtin presets')
  eq(BUILTIN_PRISM_PRESETS.length, 3, 'BUILTIN_PRISM_PRESETS exports 3 presets')
  for (const preset of presets) {
    ok(`preset ${preset.id} has 2..4 columns`, preset.columns.length >= 2 && preset.columns.length <= 4)
    for (const col of preset.columns) {
      ok(
        `preset ${preset.id} column has title and concise focusNote (<= 14 chars)`,
        typeof col.title === 'string' &&
          typeof col.focusNote === 'string' &&
          col.focusNote.length >= 4 &&
          col.focusNote.length <= 14,
      )
    }
  }

  // Custom preset CRUD
  await store.savePreset({
    id: 'custom-arch',
    name: '架构审阅',
    columns: [
      { title: '模块边界', focusNote: '重点关注导出接口与职责划分' },
      { title: '风险债项', focusNote: '列出未决待办与耦合隐患' },
    ],
  })
  const afterCustom = await store.listPresets()
  ok(
    'custom preset saved',
    afterCustom.some((p) => p.id === 'custom-arch' && p.isBuiltin === false),
  )
  await store.deletePreset('custom-arch')
  const afterDelete = await store.listPresets()
  ok('custom preset deleted', !afterDelete.some((p) => p.id === 'custom-arch'))

  // 4. Folder configs, briefings, and strict NULL token preservation
  await store.saveFolderConfig(userFolder, {
    excludedPaths: ['dist'],
    anchorPaths: ['README.md'],
    includeGit: true,
    recentSampleCount: 5,
    autoRefresh: false,
    cooldownSec: 180,
    presetId: 'project',
    modelSpec: 'deepseek::deepseek-chat',
  })
  await store.saveFolderConfig(userSubFolder, {
    excludedPaths: [],
    anchorPaths: [],
    includeGit: false,
    recentSampleCount: 3,
    autoRefresh: true,
    cooldownSec: 60,
    presetId: 'collection',
  })
  const cfg = await store.getFolderConfig(userFolder)
  eq(cfg.pathKey, normalizePrismPathKey(userFolder), 'folder config binds exact normalized pathKey')
  eq(cfg.excludedPaths, ['dist'], 'excludedPaths persisted')
  eq(cfg.anchorPaths, ['README.md'], 'anchorPaths persisted')
  eq(cfg.presetId, 'project', 'presetId persisted')

  await store.saveCachedBriefing(userFolder, {
    fingerprint: 'fp-1',
    schemaVersion: 1,
    archetype: 'project',
    presetId: 'project',
    channel: 'llm.stream',
    model: 'deepseek-chat',
    payload: { schemaVersion: 1, headline: 'Root brief', stageLabel: '推进中', sections: [], fileGroups: [] },
  })
  await store.saveCachedBriefing(userSubFolder, {
    fingerprint: 'fp-2',
    schemaVersion: 1,
    archetype: 'collection',
    presetId: 'collection',
    channel: 'llm.stream',
    model: 'deepseek-chat',
    payload: { schemaVersion: 1, headline: 'Docs brief', stageLabel: '归档中', sections: [], fileGroups: [] },
  })

  await store.appendTokenUsage({
    path: userFolder,
    channel: 'llm.stream',
    provider: 'deepseek',
    model: 'deepseek-chat',
    uncachedInputTokens: null,
    cacheReadTokens: null,
    outputTokens: null,
    totalTokens: null,
    durationMs: 420,
    status: 'ok',
    errorCode: null,
  })
  await store.appendTokenUsage({
    path: userSubFolder,
    channel: 'agent-readonly',
    provider: 'deepseek',
    model: 'deepseek-chat',
    uncachedInputTokens: 1200,
    cacheReadTokens: 300,
    outputTokens: 250,
    totalTokens: 1750,
    durationMs: 1800,
    status: 'ok',
    errorCode: null,
  })

  const logsBeforeMove = await store.listTokenUsage({ limit: 10 })
  eq(logsBeforeMove.length, 2, 'two usage logs stored')
  const nullLog = logsBeforeMove.find((row) => row.channel === 'llm.stream')
  eq(nullLog.uncachedInputTokens, null, 'missing uncachedInputTokens stays strictly null')
  eq(nullLog.cacheReadTokens, null, 'missing cacheReadTokens stays strictly null')
  eq(nullLog.outputTokens, null, 'missing outputTokens stays strictly null')
  eq(nullLog.totalTokens, null, 'missing totalTokens stays strictly null')

  const realLog = logsBeforeMove.find((row) => row.channel === 'agent-readonly')
  eq(realLog.totalTokens, 1750, 'real totalTokens preserved')

  // 4b. Two-layer base/semantic cache & getDiagnosticsInfo
  await store.saveCachedBase(userFolder, {
    fingerprint: 'fp-root-1',
    selectionHash: 'sel-1',
    timelineAnnotations: { today: '今天改动了入口文件' },
    fileGroups: [{ title: '入口', files: [{ path: 'README.md', role: '项目说明' }] }],
  })
  await store.saveCachedSemantic(userFolder, {
    presetKey: 'project:abc',
    fingerprint: 'fp-root-1',
    selectionHash: 'sel-1',
    schemaVersion: 1,
    archetype: 'project',
    presetId: 'project',
    channel: 'llm.stream',
    model: 'deepseek-chat',
    headline: 'Root semantic project',
    stageLabel: '推进中',
    sections: [{ key: 's1', title: '成果', items: [] }],
  })
  const diagInfo = await store.getDiagnosticsInfo()
  eq(diagInfo.ok, true, 'getDiagnosticsInfo succeeds using ensureReady')
  eq(diagInfo.baseCacheCount, 1, 'reports 1 baseCacheCount')
  eq(diagInfo.semanticCacheCount, 1, 'reports 1 semanticCacheCount')

  // 5. Relocate paths migrates exact folder + descendants across configs, briefings, base/semantic caches, and usage logs
  const movedUserFolder = path.join(tmpRoot, 'user-proj-renamed')
  const movedSubFolder = path.join(movedUserFolder, 'docs')
  const relocateRes = await store.relocatePaths([{ from: userFolder, to: movedUserFolder }])
  ok('relocatePaths reports updates', relocateRes.updated >= 2)
  eq(await store.getFolderConfig(userFolder), null, 'old root config removed after relocate')
  ok('new root config migrated', Boolean(await store.getFolderConfig(movedUserFolder)))
  ok('new descendant config migrated', Boolean(await store.getFolderConfig(movedSubFolder)))
  const movedBriefing = await store.getCachedBriefing(movedUserFolder)
  eq(movedBriefing && movedBriefing.payload && movedBriefing.payload.headline, 'Root brief', 'root briefing migrated')
  const movedBase = await store.getCachedBase(movedUserFolder)
  eq(movedBase && movedBase.fileGroups && movedBase.fileGroups[0].files[0].path, 'README.md', 'base cache migrated')
  const movedSemantic = await store.getCachedSemantic(movedUserFolder, 'project:abc')
  eq(movedSemantic && movedSemantic.headline, 'Root semantic project', 'semantic cache migrated')
  const movedSubBriefing = await store.getCachedBriefing(movedSubFolder)
  eq(
    movedSubBriefing && movedSubBriefing.payload && movedSubBriefing.payload.headline,
    'Docs brief',
    'descendant briefing migrated',
  )
  const logsAfterMove = await store.listTokenUsage({ path: movedSubFolder })
  eq(logsAfterMove.length, 1, 'descendant token usage log path_key migrated')
  await store.close()

  // 6. Fail-Closed corrupt prism-cache.db rebuilds cleanly without touching prism.db
  await fsp.writeFile(path.join(cacheDir, 'prism-cache.db'), Buffer.from('corrupt-sqlite-bytes-!@#$', 'utf8'))
  const storeAfterCorrupt = createPrismStore({
    dataDir,
    getCacheDir: async () => cacheDir,
  })
  const recoveredBrief = await storeAfterCorrupt.getCachedBriefing(movedUserFolder)
  eq(recoveredBrief, null, 'corrupt cache db resets cleanly to empty cache')
  const intactConfig = await storeAfterCorrupt.getFolderConfig(movedUserFolder)
  ok(
    'persistent prism.db config survives corrupt cache db rebuild',
    Boolean(intactConfig && intactConfig.presetId === 'project'),
  )
  const intactLogs = await storeAfterCorrupt.listTokenUsage({ limit: 10 })
  eq(intactLogs.length, 2, 'persistent token_usage_logs survive corrupt cache db rebuild')
  await storeAfterCorrupt.close()

  // 7. Inline customColumns, migration on legacy schema, global settings & prism_history top-10
  const store2 = createPrismStore({
    dataDir,
    getCacheDir: async () => cacheDir,
  })
  await store2.saveFolderConfig(movedUserFolder, {
    presetId: 'custom-inline',
    customColumns: [
      { title: '模块清单', focusNote: '列出主要代码与入口' },
      { title: '交付状态', focusNote: '标明完成与未完项' },
    ],
  })
  const cfgWithInline = await store2.getFolderConfig(movedUserFolder)
  eq(cfgWithInline.presetId, 'custom-inline', 'custom-inline presetId persisted')
  eq(cfgWithInline.customColumns.length, 2, 'inline customColumns persisted on folder_configs')
  eq(cfgWithInline.customColumns[0].title, '模块清单', 'inline column title preserved')

  await store2.saveFolderConfig(movedUserFolder, { presetId: 'project', customColumns: [] })
  const cfgClearedInline = await store2.getFolderConfig(movedUserFolder)
  eq(cfgClearedInline.customColumns, [], 'passing empty customColumns clears inline columns')

  eq((await store2.getGlobalSettings()).modelSpec, '', 'globalSettings starts empty')
  await store2.saveGlobalSettings({ modelSpec: 'deepseek::deepseek-reasoner@high' })
  eq(
    (await store2.getGlobalSettings()).modelSpec,
    'deepseek::deepseek-reasoner@high',
    'globalSettings persists modelSpec with thinking effort',
  )

  let hTick = 1000
  const histDataDir = path.join(tmpRoot, 'hist-data')
  const histCacheDir = path.join(tmpRoot, 'hist-cache')
  const histStore = createPrismStore({
    dataDir: histDataDir,
    getCacheDir: async () => histCacheDir,
    now: () => ++hTick,
  })
  const histDirs = []
  for (let i = 1; i <= 12; i += 1) {
    const p = path.join(tmpRoot, `hist-proj-${i}`)
    histDirs.push(p)
    await histStore.recordPrismHistory(p)
  }
  const top10 = await histStore.listPrismHistory(10)
  eq(top10.length, 10, 'listPrismHistory returns at most 10 entries')
  eq(top10[0].pathKey, normalizePrismPathKey(histDirs[11]), 'listPrismHistory orders newest opened directory first')
  await histStore.recordPrismHistory(histDirs[2])
  const bumpedTop = await histStore.listPrismHistory(10)
  eq(
    bumpedTop[0].pathKey,
    normalizePrismPathKey(histDirs[2]),
    're-opening an existing directory moves it to #1 in history',
  )
  await histStore.removePrismHistory(histDirs[2])
  const afterRemove = await histStore.listPrismHistory(10)
  ok(
    'removePrismHistory removes target path',
    !afterRemove.some((row) => row.pathKey === normalizePrismPathKey(histDirs[2])),
  )
  const renamedHistFrom = histDirs[11]
  const renamedHistTo = path.join(tmpRoot, 'hist-proj-12-moved')
  await histStore.relocatePaths([{ from: renamedHistFrom, to: renamedHistTo }])
  const afterRelocateHist = await histStore.listPrismHistory(10)
  ok(
    'relocatePaths updates prism_history entries',
    afterRelocateHist.some((row) => row.pathKey === normalizePrismPathKey(renamedHistTo)),
  )
  await histStore.clearPrismHistory()
  eq((await histStore.listPrismHistory(10)).length, 0, 'clearPrismHistory empties history')
  await histStore.close()

  // Legacy schema migration: pre-existing prism.db without custom_columns_json column upgrades cleanly
  const legacyDataDir = path.join(tmpRoot, 'legacy-data')
  await fsp.mkdir(path.join(legacyDataDir, 'prism'), { recursive: true })
  const sqlMod = await import('sql.js')
  const initSql = sqlMod.default || sqlMod
  const SQL = await initSql()
  const legacyDb = new SQL.Database()
  legacyDb.run(`
    CREATE TABLE folder_configs (
      path_key TEXT PRIMARY KEY,
      raw_path TEXT NOT NULL,
      excluded_paths_json TEXT NOT NULL DEFAULT '[]',
      anchor_paths_json TEXT NOT NULL DEFAULT '[]',
      include_git INTEGER NOT NULL DEFAULT 1,
      recent_sample_count INTEGER NOT NULL DEFAULT 5,
      auto_refresh INTEGER NOT NULL DEFAULT 0,
      cooldown_sec INTEGER NOT NULL DEFAULT 180,
      preset_id TEXT NOT NULL DEFAULT 'auto',
      model_spec TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL
    );
    INSERT INTO folder_configs (path_key, raw_path, updated_at) VALUES ('d:/legacy', 'D:\\legacy', 1);
    CREATE TABLE semantic_presets (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      columns_json TEXT NOT NULL,
      is_builtin INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );
    INSERT INTO semantic_presets (id, name, columns_json, is_builtin, updated_at) VALUES
      ('project', '项目推进', '[{"title":"✅ 已达成 / 现有成果","focusNote":"聚焦已经落地的功能模块、定稿文档与可运行产出"},{"title":"🔥 近期推进 / 核心变动","focusNote":"提炼最近修改文件与 Git 提交反映的主要工作重心"},{"title":"🧭 待办路线 / 下一步","focusNote":"从路线图、TODO 与近期上下文中归纳下一步待推进事项"}]', 1, 1),
      ('general', '通用归档', '[{"title":"自定义栏1","focusNote":"用户手动改过的侧重点说明"},{"title":"自定义栏2","focusNote":"必须保留用户修改"}]', 1, 1);
  `)
  await fsp.writeFile(path.join(legacyDataDir, 'prism', 'prism.db'), Buffer.from(legacyDb.export()))
  legacyDb.close()
  const migratedStore = createPrismStore({
    dataDir: legacyDataDir,
    getCacheDir: async () => path.join(tmpRoot, 'legacy-cache'),
  })
  const migratedCfg = await migratedStore.getFolderConfig('D:\\legacy')
  eq(migratedCfg && migratedCfg.rawPath, 'D:\\legacy', 'legacy folder_configs row survives schema upgrade')
  eq(migratedCfg && migratedCfg.customColumns, [], 'migrated legacy row defaults customColumns to []')
  const migratedPresets = await migratedStore.listPresets()
  const migratedProject = migratedPresets.find((p) => p.id === 'project')
  const migratedGeneral = migratedPresets.find((p) => p.id === 'general')
  eq(
    migratedProject && migratedProject.columns[0].focusNote,
    '已落地模块与交付产出',
    'unmodified legacy verbose builtin focusNotes migrate to concise same-line notes',
  )
  eq(
    migratedGeneral && migratedGeneral.columns[0].focusNote,
    '用户手动改过的侧重点说明',
    'user-customized builtin preset focusNotes are preserved during migration',
  )
  await migratedStore.close()
  await store2.close()

  // New settings defaults (refreshOnOpen / autoEnterPrism) & listAutoEnterPathKeys resolution
  const autoDataDir = path.join(tmpRoot, 'auto-enter-data')
  const autoCacheDir = path.join(tmpRoot, 'auto-enter-cache')
  const autoStore = createPrismStore({
    dataDir: autoDataDir,
    getCacheDir: async () => autoCacheDir,
  })
  const initGlobal = await autoStore.getGlobalSettings()
  eq(initGlobal.refreshOnOpen, false, 'globalSettings.refreshOnOpen defaults to false')
  eq(initGlobal.autoEnterPrism, false, 'globalSettings.autoEnterPrism defaults to false')

  const folderA = path.join(tmpRoot, 'auto-a')
  const folderB = path.join(tmpRoot, 'auto-b')
  const folderC = path.join(tmpRoot, 'auto-c')
  await autoStore.saveFolderConfig(folderA, { presetId: 'auto', autoEnterPrism: true })
  await autoStore.saveFolderConfig(folderB, { presetId: 'auto' })
  await autoStore.saveCachedBriefing(folderC, {
    fingerprint: 'snap-auto-c',
    schemaVersion: 1,
    archetype: 'project',
    presetId: 'auto',
    channel: 'llm.stream',
    model: 'deepseek-chat',
    payload: { schemaVersion: 1, headline: 'Briefing C', stageLabel: '推进中', sections: [], fileGroups: [] },
  })
  const cfgA = await autoStore.getFolderConfig(folderA)
  const cfgB = await autoStore.getFolderConfig(folderB)
  eq(cfgA.refreshOnOpen, null, 'folderConfig.refreshOnOpen defaults to null (inherit global)')
  eq(cfgA.autoEnterPrism, true, 'folderConfig.autoEnterPrism persists explicit true')
  eq(cfgB.autoEnterPrism, null, 'folderConfig.autoEnterPrism defaults to null (inherit global)')

  const keysWhenGlobalOff = await autoStore.listAutoEnterPathKeys()
  eq(
    keysWhenGlobalOff,
    [normalizePrismPathKey(folderA)],
    'listAutoEnterPathKeys includes only explicit true folders when global autoEnterPrism is false',
  )

  await autoStore.saveFolderConfig(folderB, { presetId: 'auto', autoEnterPrism: false })
  await autoStore.saveGlobalSettings({
    modelSpec: 'deepseek::deepseek-reasoner@high',
    refreshOnOpen: true,
    autoEnterPrism: true,
  })
  const savedGlobal = await autoStore.getGlobalSettings()
  eq(savedGlobal.refreshOnOpen, true, 'globalSettings.refreshOnOpen persists true')
  eq(savedGlobal.autoEnterPrism, true, 'globalSettings.autoEnterPrism persists true')

  const keysWhenGlobalOn = await autoStore.listAutoEnterPathKeys()
  ok(
    'listAutoEnterPathKeys includes explicit true folder when global autoEnterPrism is true',
    keysWhenGlobalOn.includes(normalizePrismPathKey(folderA)),
  )
  ok(
    'listAutoEnterPathKeys includes folder_briefings entry inheriting global autoEnterPrism',
    keysWhenGlobalOn.includes(normalizePrismPathKey(folderC)),
  )
  ok(
    'listAutoEnterPathKeys excludes explicit autoEnterPrism:false opt-out folder even when global is true',
    !keysWhenGlobalOn.includes(normalizePrismPathKey(folderB)),
  )
  eq(
    await autoStore.listAutoEnterDisabledPathKeys(),
    [normalizePrismPathKey(folderB)],
    'listAutoEnterDisabledPathKeys returns explicit autoEnterPrism:false path keys',
  )
  await autoStore.saveFolderConfig(folderB, { autoEnterPrism: null, refreshOnOpen: null })
  const cfgBReset = await autoStore.getFolderConfig(folderB)
  eq(cfgBReset.autoEnterPrism, null, 'saving autoEnterPrism:null resets override back to inherit (null)')
  eq(cfgBReset.refreshOnOpen, null, 'saving refreshOnOpen:null resets override back to inherit (null)')
  eq(await autoStore.listAutoEnterDisabledPathKeys(), [], 'listAutoEnterDisabledPathKeys clears reset folder')
  ok(
    'listAutoEnterPathKeys includes folder again after resetting override to null while global is true',
    (await autoStore.listAutoEnterPathKeys()).includes(normalizePrismPathKey(folderB)),
  )

  // 8. listAppliedLensesByPathKey & resetFolderState (clears folder state & caches while preserving token_usage_logs)
  const appliedMap = await autoStore.listAppliedLensesByPathKey()
  eq(
    appliedMap[normalizePrismPathKey(folderA)],
    ['briefing'],
    'listAppliedLensesByPathKey maps folder_configs entry to briefing lens',
  )
  eq(
    appliedMap[normalizePrismPathKey(folderC)],
    ['briefing'],
    'listAppliedLensesByPathKey maps folder_briefings entry to briefing lens',
  )

  await autoStore.recordPrismHistory(folderA)
  await autoStore.recordPrismHistory(folderB)
  await autoStore.saveCachedBriefing(folderA, {
    fingerprint: 'fp-reset-a',
    schemaVersion: 1,
    archetype: 'project',
    presetId: 'auto',
    channel: 'llm.stream',
    model: 'deepseek-chat',
    payload: { schemaVersion: 1, headline: 'Reset Target', stageLabel: '推进中', sections: [], fileGroups: [] },
  })
  await autoStore.saveCachedBase(folderA, {
    baseFingerprint: 'bfp-reset-a',
    schemaVersion: 1,
    channel: 'llm.stream',
    model: 'deepseek-chat',
    archetype: 'project',
    fileGroups: [],
    timelineAnnotations: {},
  })
  await autoStore.saveCachedSemantic(folderA, {
    presetId: 'auto',
    semanticFingerprint: 'sfp-reset-a',
    baseFingerprint: 'bfp-reset-a',
    schemaVersion: 1,
    channel: 'llm.stream',
    model: 'deepseek-chat',
    headline: 'Reset Semantic',
    stageLabel: '推进中',
    sections: [],
  })
  await autoStore.appendTokenUsage({
    path: folderA,
    channel: 'llm.stream',
    model: 'deepseek-chat',
    inputTokens: 1200,
    outputTokens: 320,
    status: 'ok',
  })

  const resetInfo = await autoStore.resetFolderState(folderA)
  eq(resetInfo.ok, true, 'resetFolderState returns ok:true')
  eq(await autoStore.getFolderConfig(folderA), null, 'resetFolderState deletes folder_configs row')
  eq(await autoStore.getCachedBriefing(folderA), null, 'resetFolderState deletes folder_briefings cache')
  eq(await autoStore.getCachedBase(folderA), null, 'resetFolderState deletes folder_base_cache')
  eq(await autoStore.getCachedSemantic(folderA, 'auto'), null, 'resetFolderState deletes folder_semantic_cache')
  ok(
    'resetFolderState deletes prism_history entry for target folder while keeping sibling history',
    !(await autoStore.listPrismHistory(10)).some((r) => r.pathKey === normalizePrismPathKey(folderA)) &&
      (await autoStore.listPrismHistory(10)).some((r) => r.pathKey === normalizePrismPathKey(folderB)),
  )
  const appliedAfterReset = await autoStore.listAppliedLensesByPathKey()
  eq(
    appliedAfterReset[normalizePrismPathKey(folderA)],
    undefined,
    'resetFolderState removes folder from listAppliedLensesByPathKey',
  )
  eq(
    appliedAfterReset[normalizePrismPathKey(folderB)],
    ['briefing'],
    'resetFolderState preserves sibling folder in listAppliedLensesByPathKey',
  )
  const preservedUsage = await autoStore.listTokenUsage({ path: folderA })
  eq(preservedUsage.length, 1, 'resetFolderState preserves token_usage_logs audit ledger')

  await autoStore.close()

  // 9. Multi-lens schema migration (legacy token_usage_logs without lens_id & folder_configs without lens_models_json)
  const legacyV2DataDir = path.join(tmpRoot, 'legacy-v2-data')
  await fsp.mkdir(path.join(legacyV2DataDir, 'prism'), { recursive: true })
  const legacyV2Db = new SQL.Database()
  legacyV2Db.run(`
    CREATE TABLE folder_configs (
      path_key TEXT PRIMARY KEY,
      raw_path TEXT NOT NULL,
      excluded_paths_json TEXT NOT NULL DEFAULT '[]',
      anchor_paths_json TEXT NOT NULL DEFAULT '[]',
      include_git INTEGER NOT NULL DEFAULT 1,
      recent_sample_count INTEGER NOT NULL DEFAULT 5,
      auto_refresh INTEGER NOT NULL DEFAULT 0,
      cooldown_sec INTEGER NOT NULL DEFAULT 180,
      preset_id TEXT NOT NULL DEFAULT 'auto',
      model_spec TEXT NOT NULL DEFAULT '',
      custom_columns_json TEXT NOT NULL DEFAULT '[]',
      refresh_on_open INTEGER DEFAULT NULL,
      auto_enter_prism INTEGER DEFAULT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE token_usage_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      created_at INTEGER NOT NULL,
      path_key TEXT NOT NULL,
      raw_path TEXT NOT NULL,
      channel TEXT NOT NULL,
      provider TEXT,
      model TEXT,
      uncached_input_tokens INTEGER,
      cache_read_tokens INTEGER,
      output_tokens INTEGER,
      total_tokens INTEGER,
      duration_ms INTEGER,
      status TEXT NOT NULL,
      error_code TEXT
    );
    INSERT INTO folder_configs (path_key, raw_path, updated_at) VALUES ('d:/v2-proj', 'D:\\v2-proj', 10);
    INSERT INTO token_usage_logs (created_at, path_key, raw_path, channel, status) VALUES (10, 'd:/v2-proj', 'D:\\v2-proj', 'llm.stream', 'ok');
  `)
  await fsp.writeFile(path.join(legacyV2DataDir, 'prism', 'prism.db'), Buffer.from(legacyV2Db.export()))
  legacyV2Db.close()

  let gzTick = 5000
  const gzStore = createPrismStore({
    dataDir: legacyV2DataDir,
    getCacheDir: async () => path.join(tmpRoot, 'legacy-v2-cache'),
    now: () => ++gzTick,
  })
  const v2Cfg = await gzStore.getFolderConfig('D:\\v2-proj')
  eq(v2Cfg.lensModels, {}, 'migrated folder_configs defaults lensModels to {}')
  eq(v2Cfg.activeLensId, 'briefing', 'migrated folder_configs defaults activeLensId to briefing')
  const v2Logs = await gzStore.listTokenUsage({ limit: 10 })
  eq(v2Logs[0].lensId, 'briefing', 'migrated token_usage_logs defaults lensId to briefing')

  // 10. Multi-lens config, global gazette blocklist, editorial config & wishlist/rolling-10/dedup
  await gzStore.saveGlobalSettings({
    modelSpec: 'deepseek::deepseek-chat',
    lensModels: { gazette: 'deepseek::deepseek-reasoner@high' },
    gazetteGlobalBlocklist: ['依赖版本升级', '代码格式化'],
  })
  const gSettings = await gzStore.getGlobalSettings()
  eq(gSettings.lensModels, { gazette: 'deepseek::deepseek-reasoner@high' }, 'globalSettings persists lensModels')
  eq(gSettings.gazetteGlobalBlocklist, ['依赖版本升级', '代码格式化'], 'globalSettings persists gazetteGlobalBlocklist')

  const labRoot = path.join(tmpRoot, 'lab-root')
  const labChild = path.join(labRoot, 'paper-exp')
  await gzStore.saveFolderConfig(labRoot, {
    lensModels: { briefing: 'deepseek::deepseek-chat', gazette: 'deepseek::deepseek-reasoner@medium' },
    activeLensId: 'gazette',
  })
  const labCfg = await gzStore.getFolderConfig(labRoot)
  eq(labCfg.lensModels.gazette, 'deepseek::deepseek-reasoner@medium', 'folder lensModels persisted')
  eq(labCfg.activeLensId, 'gazette', 'folder activeLensId persisted')

  await gzStore.saveGazetteEditorialConfig(labRoot, {
    mastheadTitle: '《实验室观察报》',
    narrativeStance: 'commentary',
    toneStyle: 'professional',
    autoPublish: false,
    wishlist: [
      { id: 'w-once', topic: '写一期关于新渲染管线的深度报道', persistent: false, targetPaths: ['src/render.js'] },
      { id: 'w-keep', topic: '持续关注性能回退修复', persistent: true, targetPaths: [] },
    ],
    blocklist: ['例行文档拼写修改'],
    trackedPaths: ['CHANGELOG.md', 'experiments/'],
  })
  const edCfg = await gzStore.getGazetteEditorialConfig(labRoot)
  eq(edCfg.mastheadTitle, '《实验室观察报》', 'gazette mastheadTitle persisted')
  eq(edCfg.narrativeStance, 'commentary', 'gazette narrativeStance persisted')
  eq(edCfg.toneStyle, 'professional', 'gazette toneStyle persisted')
  eq(edCfg.wishlist.length, 2, 'gazette wishlist persisted')
  eq(edCfg.trackedPaths, ['CHANGELOG.md', 'experiments'], 'gazette trackedPaths persisted normalized')

  // Save 12 issues (NO.01..NO.11 + NO.02 supplement) -> rolling 10 retained, all 12 reported sources preserved
  for (let i = 1; i <= 11; i += 1) {
    await gzStore.saveGazetteIssue({
      path: labRoot,
      issueNo: i,
      supplementIndex: 0,
      issueLabel: `NO.${String(i).padStart(2, '0')}`,
      fingerprint: `fp-${i}`,
      narrativeStance: 'independent',
      toneStyle: 'accessible',
      channel: 'llm.stream',
      model: 'deepseek-reasoner',
      payload: {
        schemaVersion: 1,
        lensId: 'gazette',
        mastheadTitle: '《实验室观察报》',
        leadStory: { headline: `第${i}期头条` },
      },
      reportedFiles: [{ relPath: `docs/report-${i}.md`, sizeBytes: 1000 + i, mtimeMs: 1700000000000 + i }],
      reportedCommits: [`commit-${i}`],
      consumedWishlistIds: i === 1 ? ['w-once'] : [],
    })
    if (i === 2) {
      await gzStore.saveGazetteIssue({
        path: labRoot,
        issueNo: 2,
        supplementIndex: 1,
        issueLabel: 'NO.02 · 增刊',
        fingerprint: 'fp-2-sup',
        narrativeStance: 'independent',
        toneStyle: 'accessible',
        channel: 'llm.stream',
        model: 'deepseek-reasoner',
        payload: {
          schemaVersion: 1,
          lensId: 'gazette',
          mastheadTitle: '《实验室观察报》',
          leadStory: { headline: '第2期增刊头条' },
        },
        reportedFiles: [{ relPath: 'docs/supplement-2.md', sizeBytes: 2222, mtimeMs: 1700000000222 }],
        reportedCommits: ['commit-2-sup'],
      })
    }
  }
  const issuesAfter12 = await gzStore.listGazetteIssues(labRoot, 20)
  eq(issuesAfter12.length, 10, 'gazette_issues retains rolling latest 10 issues per folder')
  eq(issuesAfter12[0].issueLabel, 'NO.11', 'latest issue is ordered first')
  const latestFull = await gzStore.getGazetteIssue(labRoot)
  eq(
    latestFull && latestFull.payload && latestFull.payload.leadStory.headline,
    '第11期头条',
    'getGazetteIssue returns latest full issue by default',
  )

  const reported = await gzStore.listGazetteReportedSources(labRoot)
  eq(
    Object.keys(reported.files).length,
    12,
    'gazette_reported_sources preserves all 12 reported files even after rolling prune',
  )
  eq(reported.commits.length, 12, 'gazette_reported_sources preserves all 12 reported commits')
  const edAfterConsume = await gzStore.getGazetteEditorialConfig(labRoot)
  eq(
    edAfterConsume.wishlist.map((w) => w.id),
    ['w-keep'],
    'one-shot wishlist item archived on publish while persistent item remains',
  )

  // Child folder gazette issue + dual-lens relocatePaths & resetLensState (Review Focus #4)
  await gzStore.saveGazetteEditorialConfig(labChild, { mastheadTitle: '《子课题速报》' })
  await gzStore.saveGazetteIssue({
    path: labChild,
    issueNo: 1,
    supplementIndex: 0,
    issueLabel: 'NO.01',
    fingerprint: 'fp-child-1',
    narrativeStance: 'independent',
    toneStyle: 'accessible',
    channel: 'llm.stream',
    model: 'deepseek-reasoner',
    payload: {
      schemaVersion: 1,
      lensId: 'gazette',
      mastheadTitle: '《子课题速报》',
      leadStory: { headline: '子目录首刊' },
    },
    reportedFiles: [{ relPath: 'exp.md', sizeBytes: 512, mtimeMs: 1700000009999 }],
    reportedCommits: ['child-c1'],
  })
  await gzStore.saveCachedBriefing(labRoot, {
    fingerprint: 'fp-brief-lab',
    schemaVersion: 1,
    archetype: 'project',
    presetId: 'auto',
    channel: 'llm.stream',
    model: 'deepseek-chat',
    payload: { schemaVersion: 1, headline: 'Lab brief', stageLabel: '推进中', sections: [], fileGroups: [] },
  })
  await gzStore.appendTokenUsage({
    path: labRoot,
    lensId: 'gazette',
    channel: 'llm.stream',
    model: 'deepseek-reasoner',
    totalTokens: 2400,
    status: 'ok',
  })

  const dualApplied = await gzStore.listAppliedLensesByPathKey()
  eq(
    dualApplied[normalizePrismPathKey(labRoot)],
    ['briefing', 'gazette'],
    'dual-lens folder illuminates both briefing & gazette',
  )
  eq(dualApplied[normalizePrismPathKey(labChild)], ['gazette'], 'gazette-only child folder illuminates only gazette')

  const labArchive = path.join(tmpRoot, 'lab-archive')
  const labArchiveChild = path.join(labArchive, 'paper-exp')
  await gzStore.relocatePaths([{ from: labRoot, to: labArchive }])
  ok('relocatePaths migrates root gazette issues', (await gzStore.listGazetteIssues(labArchive)).length === 10)
  ok('relocatePaths migrates child gazette issues', (await gzStore.listGazetteIssues(labArchiveChild)).length === 1)
  ok(
    'relocatePaths migrates child gazette reported sources',
    Boolean((await gzStore.listGazetteReportedSources(labArchiveChild)).files['exp.md']),
  )
  eq(
    (await gzStore.getGazetteEditorialConfig(labArchiveChild)).mastheadTitle,
    '《子课题速报》',
    'relocatePaths migrates child gazette editorial config',
  )

  // Reset only gazette lens on labArchive -> briefing & token logs stay intact, spectrum shrinks to ['briefing']
  const resetGzRes = await gzStore.resetLensState(labArchive, 'gazette')
  eq(resetGzRes.ok, true, 'resetLensState(gazette) returns ok:true')
  eq((await gzStore.listGazetteIssues(labArchive)).length, 0, 'resetLensState(gazette) clears gazette_issues')
  eq(
    Object.keys((await gzStore.listGazetteReportedSources(labArchive)).files).length,
    0,
    'resetLensState(gazette) clears gazette_reported_sources',
  )
  eq(
    await gzStore.getGazetteEditorialConfig(labArchive),
    null,
    'resetLensState(gazette) clears gazette_editorial_configs',
  )
  ok('resetLensState(gazette) keeps briefing cache intact', Boolean(await gzStore.getCachedBriefing(labArchive)))
  eq(
    (await gzStore.listAppliedLensesByPathKey())[normalizePrismPathKey(labArchive)],
    ['briefing'],
    'spectrum shrinks to briefing after resetting gazette',
  )
  const gzUsagePreserved = await gzStore.listTokenUsage({ path: labArchive, lensId: 'gazette' })
  eq(gzUsagePreserved.length, 1, 'resetLensState(gazette) preserves gazette token_usage_logs')

  // Resetting briefing on a briefing-only folder turns off briefing spectrum badge while preserving shared excludedPaths & token_usage_logs
  const briefOnlyDir = path.join(tmpRoot, 'BriefOnly')
  await gzStore.saveFolderConfig(briefOnlyDir, {
    presetId: 'project',
    activeLensId: 'briefing',
    excludedPaths: ['build-out'],
  })
  await gzStore.saveCachedBriefing({
    path: briefOnlyDir,
    fingerprint: 'fp-brief-only',
    presetId: 'project',
    channel: 'llm.stream',
    model: 'deepseek-chat',
    payload: { schemaVersion: 1, headline: '简报', sections: [] },
  })
  await gzStore.appendTokenUsage({
    pathKey: normalizePrismPathKey(briefOnlyDir),
    rawPath: briefOnlyDir,
    lensId: 'briefing',
    channel: 'llm.stream',
    model: 'deepseek-chat',
    totalTokens: 320,
    status: 'ok',
  })
  const resetBriefOnlyRes = await gzStore.resetLensState(briefOnlyDir, 'briefing')
  eq(resetBriefOnlyRes.ok, true, 'resetLensState(briefing) on briefing-only folder returns ok:true')
  eq(
    (await gzStore.listAppliedLensesByPathKey())[normalizePrismPathKey(briefOnlyDir)],
    undefined,
    'resetLensState(briefing) on briefing-only folder turns off briefing spectrum badge',
  )
  eq(
    (await gzStore.getFolderConfig(briefOnlyDir)).excludedPaths,
    ['build-out'],
    'resetLensState(briefing) preserves shared folder excludedPaths',
  )
  eq(
    (await gzStore.listTokenUsage({ path: briefOnlyDir, lensId: 'briefing' })).length,
    1,
    'resetLensState(briefing) preserves briefing token_usage_logs',
  )

  await gzStore.close()

  // 11. Gazette V2 migration: legacy gazette_editorial_configs without allow_interactive_widgets & new voice styles
  const legacyV3DataDir = path.join(tmpRoot, 'legacy-v3-data')
  await fsp.mkdir(path.join(legacyV3DataDir, 'prism'), { recursive: true })
  const legacyV3Db = new SQL.Database()
  legacyV3Db.run(`
    CREATE TABLE gazette_editorial_configs (
      path_key TEXT PRIMARY KEY,
      raw_path TEXT NOT NULL,
      masthead_title TEXT NOT NULL DEFAULT '',
      narrative_stance TEXT NOT NULL DEFAULT 'independent',
      tone_style TEXT NOT NULL DEFAULT 'accessible',
      auto_publish INTEGER NOT NULL DEFAULT 0,
      wishlist_json TEXT NOT NULL DEFAULT '[]',
      blocklist_json TEXT NOT NULL DEFAULT '[]',
      tracked_paths_json TEXT NOT NULL DEFAULT '[]',
      updated_at INTEGER NOT NULL
    );
    INSERT INTO gazette_editorial_configs (path_key, raw_path, masthead_title, narrative_stance, tone_style, updated_at)
    VALUES ('d:/legacy-gazette', 'D:\\legacy-gazette', '《旧刊》', 'independent', 'accessible', 100);
  `)
  await fsp.writeFile(path.join(legacyV3DataDir, 'prism', 'prism.db'), Buffer.from(legacyV3Db.export()))
  legacyV3Db.close()

  const gzV2Store = createPrismStore({
    dataDir: legacyV3DataDir,
    getCacheDir: async () => path.join(tmpRoot, 'legacy-v3-cache'),
    now: () => ++gzTick,
  })
  const migratedEd = await gzV2Store.getGazetteEditorialConfig('D:\\legacy-gazette')
  eq(
    migratedEd.allowInteractiveWidgets,
    null,
    'migrated legacy gazette_editorial_configs defaults allowInteractiveWidgets to null (follow archetype)',
  )

  const v2VoiceDir = path.join(tmpRoot, 'v2-voice-src')
  const v2VoiceDest = path.join(tmpRoot, 'v2-voice-dest')
  await gzV2Store.saveGazetteEditorialConfig(v2VoiceDir, {
    mastheadTitle: '《直觉黑板报》',
    toneStyle: '3b1b',
    allowInteractiveWidgets: true,
  })
  const savedTrue = await gzV2Store.getGazetteEditorialConfig(v2VoiceDir)
  eq(savedTrue.toneStyle, '3b1b', 'new voiceStyle 3b1b persisted in gazette_editorial_configs')
  eq(savedTrue.allowInteractiveWidgets, true, 'allowInteractiveWidgets=true persisted')

  await gzV2Store.saveGazetteEditorialConfig(v2VoiceDir, {
    toneStyle: 'nature',
    allowInteractiveWidgets: false,
  })
  const savedFalse = await gzV2Store.getGazetteEditorialConfig(v2VoiceDir)
  eq(savedFalse.toneStyle, 'nature', 'new voiceStyle nature persisted')
  eq(savedFalse.allowInteractiveWidgets, false, 'allowInteractiveWidgets=false persisted')

  await gzV2Store.relocatePaths([{ from: v2VoiceDir, to: v2VoiceDest }])
  const relocatedEd = await gzV2Store.getGazetteEditorialConfig(v2VoiceDest)
  eq(relocatedEd.toneStyle, 'nature', 'relocatePaths preserves new voiceStyle')
  eq(relocatedEd.allowInteractiveWidgets, false, 'relocatePaths preserves allowInteractiveWidgets=false')

  await gzV2Store.saveGazetteEditorialConfig(v2VoiceDest, { allowInteractiveWidgets: null })
  eq(
    (await gzV2Store.getGazetteEditorialConfig(v2VoiceDest)).allowInteractiveWidgets,
    null,
    'allowInteractiveWidgets resets cleanly back to null',
  )

  // 12. Gazette V3 migration: editorialDepth ('deep' | 'fast', default 'deep') & customEditorialNotes (capped 1000 chars)
  eq(migratedEd.editorialDepth, 'deep', 'migrated legacy gazette_editorial_configs defaults editorialDepth to deep')
  eq(
    migratedEd.customEditorialNotes,
    '',
    'migrated legacy gazette_editorial_configs defaults customEditorialNotes to empty string',
  )
  const longNote = '  请特别关注实证数据与边界条件。' + '字'.repeat(1200)
  await gzV2Store.saveGazetteEditorialConfig(v2VoiceDest, {
    editorialDepth: 'fast',
    customEditorialNotes: longNote,
  })
  const savedV3Ed = await gzV2Store.getGazetteEditorialConfig(v2VoiceDest)
  eq(savedV3Ed.editorialDepth, 'fast', 'editorialDepth=fast persisted in gazette_editorial_configs')
  eq(savedV3Ed.customEditorialNotes.length, 1000, 'customEditorialNotes trimmed and capped at 1000 chars')
  ok(
    'customEditorialNotes preserves leading trimmed text',
    savedV3Ed.customEditorialNotes.startsWith('请特别关注实证数据与边界条件。'),
  )
  await gzV2Store.saveGazetteEditorialConfig(v2VoiceDest, {
    editorialDepth: 'invalid-mode',
  })
  eq(
    (await gzV2Store.getGazetteEditorialConfig(v2VoiceDest)).editorialDepth,
    'fast',
    'invalid editorialDepth falls back to previous persisted value',
  )
  await gzV2Store.saveGazetteEditorialConfig(v2VoiceDest, {
    editorialDepth: 'deep',
    customEditorialNotes: '',
  })
  const resetV3Ed = await gzV2Store.getGazetteEditorialConfig(v2VoiceDest)
  eq(resetV3Ed.editorialDepth, 'deep', 'editorialDepth switches back to deep')
  eq(resetV3Ed.customEditorialNotes, '', 'customEditorialNotes clears to empty string')
  await gzV2Store.close()

  console.log(`prism-store unit: ${checks} checks passed`)
} finally {
  if (prevEnvCacheDir === undefined) delete process.env.FM_CACHE_DIR
  else process.env.FM_CACHE_DIR = prevEnvCacheDir
  fs.rmSync(tmpRoot, { recursive: true, force: true })
}
