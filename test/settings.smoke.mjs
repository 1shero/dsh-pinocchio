// Settings schema is pure, so its rules are tested without disk I/O; the
// read/write/merge paths use a throwaway temp directory.
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  AI_MAX_CONCURRENT_UNITS,
  AI_PREVIEW_MAX_LIVE_STREAMS,
  AI_SUMMARY_MAX_TOKENS,
  DEFAULT_SETTINGS,
  SETTINGS_FILE,
  WALLPAPER_PRESET_COUNT,
  mergeSettingsPatch,
  readSettings,
  saveSettings,
  sanitizeSettings,
  writeSettings,
} from '../lib/settings.js'

let passed = 0
const failures = []
function check(name, condition, detail) {
  if (condition) {
    passed += 1
    return
  }
  failures.push(name + (detail === undefined ? '' : ' ' + JSON.stringify(detail)))
}

function eq(name, actual, expected) {
  check(name, JSON.stringify(actual) === JSON.stringify(expected), { actual, expected })
}

/* --------------------------------------------------------------------- */
/* Defaults and boundaries                                               */
/* --------------------------------------------------------------------- */

{
  const value = sanitizeSettings(null)
  eq('default theme', value.theme, DEFAULT_SETTINGS.theme)
  eq('default manager background', value.theme.managerBackground, '#151517')
  eq('default preview', value.preview, { rawPdf: false })
  eq('default cache', value.cache, { dir: '' })
  eq('default ai units', value.ai, DEFAULT_SETTINGS.ai)
  eq('default ai units constant', AI_MAX_CONCURRENT_UNITS, { min: 1, max: 8, default: 4 })
  eq('default ai summary maxTokens constant', AI_SUMMARY_MAX_TOKENS, { min: 100, max: 4000, default: 400 })
  eq('default ai previewMaxLiveStreams constant', AI_PREVIEW_MAX_LIVE_STREAMS, { min: 1, max: 32, default: 10 })
  eq('default wallpaper', value.wallpaper, DEFAULT_SETTINGS.wallpaper)
  eq('default schedule', value.schedule, DEFAULT_SETTINGS.schedule)
  eq('default shape', Object.keys(value).sort(), ['ai', 'cache', 'preview', 'schedule', 'theme', 'wallpaper'])
  eq('default theme shape', Object.keys(value.theme).length, 5)
}

{
  eq(
    'wallpaper preset clamps high',
    sanitizeSettings({ wallpaper: { preset: 9 } }).wallpaper.preset,
    WALLPAPER_PRESET_COUNT - 1,
  )
  eq('wallpaper preset clamps low', sanitizeSettings({ wallpaper: { preset: -3 } }).wallpaper.preset, 0)
  eq('wallpaper dim clamps high', sanitizeSettings({ wallpaper: { dim: 90 } }).wallpaper.dim, 60)
  eq('wallpaper dim clamps low', sanitizeSettings({ wallpaper: { dim: -5 } }).wallpaper.dim, 0)
  eq(
    'wallpaper custom requires valid customId',
    sanitizeSettings({ wallpaper: { kind: 'custom', customId: '../evil' } }).wallpaper,
    { kind: 'preset', preset: 0, customId: '', dim: 0 },
  )
  eq(
    'wallpaper keeps valid custom selection',
    sanitizeSettings({ wallpaper: { kind: 'custom', preset: 1, customId: 'wp-abc_123', dim: 25 } }).wallpaper,
    { kind: 'custom', preset: 1, customId: 'wp-abc_123', dim: 25 },
  )
}

{
  eq(
    'manager background accepts short hex',
    sanitizeSettings({ theme: { managerBackground: '#ABC' } }).theme.managerBackground,
    '#abc',
  )
  eq(
    'manager background accepts long hex',
    sanitizeSettings({ theme: { managerBackground: '#11223344' } }).theme.managerBackground,
    '#11223344',
  )
  for (const invalid of ['red', 'rgba(0,0,0,.5)', '', '#12345', '#gggggg', 12, null]) {
    eq(
      'manager background rejects ' + JSON.stringify(invalid),
      sanitizeSettings({ theme: { managerBackground: invalid } }).theme.managerBackground,
      '#151517',
    )
  }
}

{
  const low = sanitizeSettings({ ai: { maxConcurrentUnits: 1 } })
  const high = sanitizeSettings({ ai: { maxConcurrentUnits: 8 } })
  eq('lower bound is kept', low.ai.maxConcurrentUnits, 1)
  eq('upper bound is kept', high.ai.maxConcurrentUnits, 8)
  eq('below the range clamps up', sanitizeSettings({ ai: { maxConcurrentUnits: 0 } }).ai.maxConcurrentUnits, 1)
  eq('above the range clamps down', sanitizeSettings({ ai: { maxConcurrentUnits: 9 } }).ai.maxConcurrentUnits, 8)
  eq('a rounding value rounds', sanitizeSettings({ ai: { maxConcurrentUnits: 4.6 } }).ai.maxConcurrentUnits, 5)
  eq('a string is not a user decision', sanitizeSettings({ ai: { maxConcurrentUnits: '6' } }).ai.maxConcurrentUnits, 4)
  eq('NaN falls back', sanitizeSettings({ ai: { maxConcurrentUnits: Number.NaN } }).ai.maxConcurrentUnits, 4)
  eq(
    'a nested garbage value falls back',
    sanitizeSettings({ ai: { maxConcurrentUnits: { value: 6 } } }).ai.maxConcurrentUnits,
    4,
  )
}

{
  const value = sanitizeSettings({
    theme: {
      textSize: '14px',
      lineHeight: '24px',
      codeSize: '12px',
      codeLineHeight: '18px',
      managerBackground: '#223344',
    },
    preview: { rawPdf: true },
    cache: { dir: 'D:/cache' },
    ai: {
      maxConcurrentUnits: 6,
      summaryEnabled: false,
      summaryModel: 'deepseek::deepseek-flash',
      summaryEffort: 'low',
      summaryMaxTokens: 600,
      summaryPrompt: '自定义提示词',
      phaseModel: 'deepseek::deepseek-reasoner',
      previewMaxLiveStreams: 16,
      showInternalWorkspaces: true,
      panelCompactDefault: false,
      panelAutoPrecompress: false,
      panelPhaseChaptersEnabled: false,
      panelTimelineBookmarkDrawer: false,
      panelAiSearchEnabled: false,
      panelFoldLongUserMessages: false,
      panelCompressLongUserMessages: true,
      panelDoubleClickCompact: false,
    },
    wallpaper: {
      kind: 'custom',
      preset: 2,
      customId: 'wp-123',
      dim: 35,
    },
    schedule: {
      hiddenWorkspaceIds: ['ws-1'],
      hiddenPathPrefixes: ['D:/Archive'],
      hiddenTitleKeywords: ['试运行'],
      hideInternalByDefault: false,
    },
  })
  eq('keeps every supported setting', value, {
    theme: {
      textSize: '14px',
      lineHeight: '24px',
      codeSize: '12px',
      codeLineHeight: '18px',
      managerBackground: '#223344',
    },
    preview: { rawPdf: true },
    cache: { dir: 'D:/cache' },
    ai: {
      maxConcurrentUnits: 6,
      summaryEnabled: false,
      summaryModel: 'deepseek::deepseek-flash',
      summaryEffort: 'low',
      summaryMaxTokens: 600,
      summaryPrompt: '自定义提示词',
      phaseModel: 'deepseek::deepseek-reasoner',
      previewMaxLiveStreams: 16,
      showInternalWorkspaces: true,
      panelCompactDefault: false,
      panelAutoPrecompress: false,
      panelPhaseChaptersEnabled: false,
      panelTimelineBookmarkDrawer: false,
      panelAiSearchEnabled: false,
      panelFoldLongUserMessages: false,
      panelCompressLongUserMessages: true,
      panelDoubleClickCompact: false,
    },
    wallpaper: {
      kind: 'custom',
      preset: 2,
      customId: 'wp-123',
      dim: 35,
    },
    schedule: {
      hiddenWorkspaceIds: ['ws-1'],
      hiddenPathPrefixes: ['D:/Archive'],
      hiddenTitleKeywords: ['试运行'],
      hideInternalByDefault: false,
    },
  })
  eq(
    'previewMaxLiveStreams clamps low',
    sanitizeSettings({ ai: { previewMaxLiveStreams: 0 } }).ai.previewMaxLiveStreams,
    AI_PREVIEW_MAX_LIVE_STREAMS.min,
  )
  eq(
    'previewMaxLiveStreams clamps high',
    sanitizeSettings({ ai: { previewMaxLiveStreams: 99 } }).ai.previewMaxLiveStreams,
    AI_PREVIEW_MAX_LIVE_STREAMS.max,
  )
  eq(
    'previewMaxLiveStreams non-number falls back',
    sanitizeSettings({ ai: { previewMaxLiveStreams: '15' } }).ai.previewMaxLiveStreams,
    AI_PREVIEW_MAX_LIVE_STREAMS.default,
  )
  eq(
    'summaryMaxTokens clamps low',
    sanitizeSettings({ ai: { summaryMaxTokens: 50 } }).ai.summaryMaxTokens,
    AI_SUMMARY_MAX_TOKENS.min,
  )
  eq(
    'summaryMaxTokens clamps high',
    sanitizeSettings({ ai: { summaryMaxTokens: 99999 } }).ai.summaryMaxTokens,
    AI_SUMMARY_MAX_TOKENS.max,
  )
  eq(
    'summaryMaxTokens non-number falls back',
    sanitizeSettings({ ai: { summaryMaxTokens: '800' } }).ai.summaryMaxTokens,
    AI_SUMMARY_MAX_TOKENS.default,
  )
}

{
  const value = sanitizeSettings({ theme: { textSize: 'huge' }, extra: { evil: true }, ai: { evil: 1 } })
  check('invalid theme size falls back', value.theme.textSize === DEFAULT_SETTINGS.theme.textSize, value)
  check('unknown top-level section dropped', value.extra === undefined, value)
  check('unknown ai field dropped', value.ai.evil === undefined, value)
}

/* --------------------------------------------------------------------- */
/* Partial merge (pure)                                                  */
/* --------------------------------------------------------------------- */

{
  const current = sanitizeSettings({
    theme: { textSize: '14px', lineHeight: '24px', managerBackground: '#223344' },
    preview: { rawPdf: true },
    cache: { dir: 'D:/cache' },
    ai: { maxConcurrentUnits: 6 },
  })
  const themePatch = mergeSettingsPatch(current, { theme: { textSize: '15px' } })
  eq('a theme field patch keeps the other theme fields', themePatch.theme, {
    textSize: '15px',
    lineHeight: '24px',
    codeSize: '13px',
    codeLineHeight: '20px',
    managerBackground: '#223344',
  })
  eq('a theme patch keeps preview', themePatch.preview, { rawPdf: true })
  eq('a theme patch keeps cache', themePatch.cache, { dir: 'D:/cache' })
  eq('a theme patch keeps ai', themePatch.ai, current.ai)

  const aiPatch = mergeSettingsPatch(current, { ai: { maxConcurrentUnits: 8 } })
  eq('an ai patch keeps theme', aiPatch.theme, current.theme)
  eq('an ai patch keeps preview', aiPatch.preview, current.preview)
  eq('an ai patch keeps cache', aiPatch.cache, current.cache)
  eq('an ai partial patch keeps summary defaults', aiPatch.ai.summaryMaxTokens, AI_SUMMARY_MAX_TOKENS.default)

  const invalidSection = mergeSettingsPatch(current, { preview: 'yes', ai: { maxConcurrentUnits: 2, evil: 1 } })
  eq('a non-object section leaves the current one', invalidSection.preview, { rawPdf: true })
  eq('only known sub-fields are merged', invalidSection.ai, Object.assign({}, current.ai, { maxConcurrentUnits: 2 }))

  const unknownOnly = mergeSettingsPatch(current, { other: { x: 1 } })
  eq('an unknown-only patch changes nothing', unknownOnly, current)
}

/* --------------------------------------------------------------------- */
/* readSettings: missing / corrupt file                                  */
/* --------------------------------------------------------------------- */

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'fm-settings-'))
try {
  const missing = await readSettings(path.join(root, 'missing'))
  eq('a missing file yields defaults', missing, sanitizeSettings(null))

  const corruptDir = path.join(root, 'corrupt')
  await fs.mkdir(corruptDir, { recursive: true })
  await fs.writeFile(path.join(corruptDir, SETTINGS_FILE), '{ not json', 'utf8')
  eq('a corrupt file yields defaults', await readSettings(corruptDir), sanitizeSettings(null))

  // Unknown/invalid JSON fields are cleaned on read too.
  const dirtyDir = path.join(root, 'dirty')
  await fs.mkdir(dirtyDir, { recursive: true })
  await fs.writeFile(
    path.join(dirtyDir, SETTINGS_FILE),
    JSON.stringify({
      theme: { textSize: 'nope' },
      ai: { maxConcurrentUnits: 99, extra: true },
      unknown: { keep: false },
    }),
    'utf8',
  )
  const cleaned = await readSettings(dirtyDir)
  eq('invalid values are cleaned on read', cleaned.theme.textSize, DEFAULT_SETTINGS.theme.textSize)
  eq('out-of-range units clamp on read', cleaned.ai.maxConcurrentUnits, 8)
  eq('unknown fields are dropped on read', cleaned.unknown, undefined)

  /* ------------------------------------------------------------------- */
  /* write/read round trip                                              */
  /* ------------------------------------------------------------------- */

  const roundDir = path.join(root, 'round')
  const written = await writeSettings(roundDir, {
    theme: { textSize: '15px', lineHeight: '26px', codeSize: '12px', codeLineHeight: '17px' },
    preview: { rawPdf: true },
    cache: { dir: 'D:/cache-round' },
    ai: { maxConcurrentUnits: 7 },
  })
  const readBack = await readSettings(roundDir)
  eq('readSettings returns the written settings', readBack, written)
  eq('round trip keeps ai units', readBack.ai.maxConcurrentUnits, 7)
  eq('round trip keeps rawPdf', readBack.preview.rawPdf, true)
  eq('round trip keeps cache dir', readBack.cache.dir, 'D:/cache-round')
  check('settings file exists', (await fs.readFile(path.join(roundDir, SETTINGS_FILE), 'utf8')).length > 0)

  /* ------------------------------------------------------------------- */
  /* Partial save over the disk                                         */
  /* ------------------------------------------------------------------- */

  await saveSettings(roundDir, { theme: { textSize: '16px' } })
  const afterTheme = await readSettings(roundDir)
  eq('theme-only save updates the theme field', afterTheme.theme.textSize, '16px')
  eq('theme-only save keeps the other theme fields', afterTheme.theme.lineHeight, '26px')
  eq('theme-only save keeps preview', afterTheme.preview.rawPdf, true)
  eq('theme-only save keeps cache', afterTheme.cache.dir, 'D:/cache-round')
  eq('theme-only save keeps ai', afterTheme.ai.maxConcurrentUnits, 7)

  await saveSettings(roundDir, { theme: { managerBackground: '#0a0b0c' } })
  const afterManager = await readSettings(roundDir)
  eq('manager-background-only save lands', afterManager.theme.managerBackground, '#0a0b0c')
  eq('manager-background save keeps the other theme fields', afterManager.theme.textSize, '16px')
  eq('manager-background save keeps preview', afterManager.preview.rawPdf, true)

  await saveSettings(roundDir, { ai: { maxConcurrentUnits: 5 } })
  const afterAi = await readSettings(roundDir)
  eq('ai-only save updates ai', afterAi.ai.maxConcurrentUnits, 5)
  eq('ai-only save keeps theme', afterAi.theme.textSize, '16px')
  eq('ai-only save keeps preview', afterAi.preview.rawPdf, true)
  eq('ai-only save keeps cache', afterAi.cache.dir, 'D:/cache-round')

  // An illegal field value is still sanitised instead of being persisted.
  await saveSettings(roundDir, { preview: { rawPdf: 'yes' }, ai: { maxConcurrentUnits: 100 } })
  const afterInvalid = await readSettings(roundDir)
  eq('invalid rawPdf falls back to false', afterInvalid.preview.rawPdf, false)
  eq('invalid units clamp instead of persisting', afterInvalid.ai.maxConcurrentUnits, 8)
  eq('invalid save keeps theme', afterInvalid.theme.textSize, '16px')

  // A save with an empty patch must not reset anything.
  await saveSettings(roundDir, {})
  eq('an empty patch changes nothing', await readSettings(roundDir), afterInvalid)

  // Concurrent patches are serialised: both sections land.
  await Promise.all([
    saveSettings(roundDir, { theme: { codeSize: '11px' } }),
    saveSettings(roundDir, { cache: { dir: 'D:/cache-parallel' } }),
    saveSettings(roundDir, { ai: { maxConcurrentUnits: 2 } }),
  ])
  const afterParallel = await readSettings(roundDir)
  eq('a parallel theme patch lands', afterParallel.theme.codeSize, '11px')
  eq('a parallel cache patch lands', afterParallel.cache.dir, 'D:/cache-parallel')
  eq('a parallel ai patch lands', afterParallel.ai.maxConcurrentUnits, 2)
  eq('parallel patches keep the earlier theme edits', afterParallel.theme.textSize, '16px')

  // Full replacement through writeSettings stays available for explicit resets.
  await writeSettings(roundDir, { theme: { textSize: '13px' } })
  const reset = await readSettings(roundDir)
  eq('writeSettings replaces the file', reset.theme.textSize, '13px')
  eq('writeSettings fills unsent sections with defaults', reset.ai.maxConcurrentUnits, 4)
  eq('writeSettings fills rawPdf with the default', reset.preview.rawPdf, false)

  /* ------------------------------------------------------------------- */
  /* AI panel Wave 1-2 settings fields                                   */
  /* ------------------------------------------------------------------- */

  eq('default panelCompactDefault is true', DEFAULT_SETTINGS.ai.panelCompactDefault, true)
  eq('default panelAutoPrecompress is true', DEFAULT_SETTINGS.ai.panelAutoPrecompress, true)
  eq('default panelPhaseChaptersEnabled is true', DEFAULT_SETTINGS.ai.panelPhaseChaptersEnabled, true)
  eq('default panelTimelineBookmarkDrawer is true', DEFAULT_SETTINGS.ai.panelTimelineBookmarkDrawer, true)
  eq('default panelFoldLongUserMessages is true', DEFAULT_SETTINGS.ai.panelFoldLongUserMessages, true)
  eq('default panelCompressLongUserMessages is false', DEFAULT_SETTINGS.ai.panelCompressLongUserMessages, false)

  const panelSanitized = sanitizeSettings({
    ai: {
      panelCompactDefault: false,
      panelAutoPrecompress: false,
      panelPhaseChaptersEnabled: false,
      panelTimelineBookmarkDrawer: false,
      panelAiSearchEnabled: false,
      panelFoldLongUserMessages: false,
      panelCompressLongUserMessages: true,
    },
  })
  eq('panelCompactDefault false survives', panelSanitized.ai.panelCompactDefault, false)
  eq('panelAutoPrecompress false survives', panelSanitized.ai.panelAutoPrecompress, false)
  eq('panelPhaseChaptersEnabled false survives', panelSanitized.ai.panelPhaseChaptersEnabled, false)
  eq('panelFoldLongUserMessages false survives', panelSanitized.ai.panelFoldLongUserMessages, false)
  eq('panelCompressLongUserMessages true survives', panelSanitized.ai.panelCompressLongUserMessages, true)

  const panelPatched = sanitizeSettings(
    mergeSettingsPatch(sanitizeSettings({}), {
      ai: { panelCompactDefault: false, panelPhaseChaptersEnabled: false },
    }),
  )
  eq('mergeSettingsPatch updates panelCompactDefault', panelPatched.ai.panelCompactDefault, false)
  eq('mergeSettingsPatch updates panelPhaseChaptersEnabled', panelPatched.ai.panelPhaseChaptersEnabled, false)
  eq('mergeSettingsPatch preserves panelAutoPrecompress', panelPatched.ai.panelAutoPrecompress, true)
} finally {
  await fs.rm(root, { recursive: true, force: true })
}

if (failures.length > 0) {
  console.error('settings smoke: ' + failures.length + ' failed')
  for (const failure of failures) console.error('  FAIL ' + failure)
  process.exit(1)
}
console.log('settings smoke: ' + passed + ' checks passed')
