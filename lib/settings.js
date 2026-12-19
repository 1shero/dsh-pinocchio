/**
 * User settings, stored as JSON next to the plugin log.
 *
 * The schema and its sanitising rules live in `src/core/settings-schema.js` so
 * the Host and the browser UI share one set of defaults. This module only owns
 * the disk I/O: a missing/corrupt file yields defaults, a write is atomic, and
 * `saveSettings` merges a partial patch instead of replacing every section.
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { sanitizeSettings, mergeSettingsPatch } from '../src/core/settings-schema.js'

export {
  AI_MAX_CONCURRENT_UNITS,
  AI_PREVIEW_MAX_LIVE_STREAMS,
  AI_SUMMARY_MAX_TOKENS,
  DEFAULT_CARD_SUMMARY_PROMPT,
  DEFAULT_SETTINGS,
  SETTINGS_SECTIONS,
  WALLPAPER_DIM,
  WALLPAPER_PRESET_COUNT,
  clampAiMaxConcurrentUnits,
  clampAiSummaryMaxTokens,
  clampPreviewMaxLiveStreams,
  clampWallpaperDim,
  clampWallpaperPreset,
  isWorkspacePermanentlyExcluded,
  matchesHiddenTitleKeyword,
  mergeSettingsPatch,
  sanitizeScheduleSettings,
  sanitizeSettings,
  sanitizeWallpaperId,
  sanitizeWallpaperSetting,
} from '../src/core/settings-schema.js'

export const SETTINGS_FILE = 'settings.json'

// Serialise read-merge-write cycles in this process so two concurrent RPC
// patches (e.g. theme + AI units) cannot overwrite each other's section.
let writeChain = Promise.resolve()

/** Read settings; a missing or corrupt file yields defaults instead of failing. */
export async function readSettings(directory) {
  const file = path.join(directory, SETTINGS_FILE)
  try {
    const raw = await fs.readFile(file, 'utf8')
    return sanitizeSettings(JSON.parse(raw))
  } catch (error) {
    return sanitizeSettings(null)
  }
}

/** Write settings atomically so a crash mid-write cannot corrupt the file. */
export async function writeSettings(directory, input) {
  const settings = sanitizeSettings(input)
  const file = path.join(directory, SETTINGS_FILE)
  const temp = file + '.tmp'
  await fs.mkdir(directory, { recursive: true })
  await fs.writeFile(temp, JSON.stringify(settings, null, 2) + '\n', 'utf8')
  await fs.rename(temp, file)
  return settings
}

/**
 * Atomically patch settings: read the sanitised current file, merge only the
 * sections/fields present in `input`, then write the merged result.
 *
 * This is what the Host `saveSettings` action calls, so a client that only
 * changes `theme` never resets `preview`, `cache` or `ai` (and vice versa).
 */
export function saveSettings(directory, input) {
  const run = writeChain.then(async () => {
    const current = await readSettings(directory)
    return writeSettings(directory, mergeSettingsPatch(current, input))
  })
  // A failed patch must not poison the chain for later saves.
  writeChain = run.catch(() => {})
  return run
}
