/**
 * Client core module unit tests — run with `node test/core-modules.unit.mjs`.
 *
 * These import `src/` directly and cover the pure/state logic that the existing
 * smoke suites reach only indirectly (core.smoke tests `lib/core.js`, not
 * `src/core`):
 *
 *   core/errors, core/format, core/i18n, core/paths, core/settings-schema
 *   nav-history, window-geometry, ui/store, core/debug, core/bridge
 *
 * No browser, network, real clock or randomness is involved: `fetch` is a local
 * stub, and modules that schedule work run under a deterministic fake clock.
 */
import { inspect, isDeepStrictEqual } from 'node:util'
import { FmError, fmError, scopedError, guard, guardAsync } from '../src/core/errors.js'
import { formatBytes, formatTokens, isMarkdownName, lineCount, previewLanguage, rowTime } from '../src/core/format.js'
import { createLocalizedText, createTranslator } from '../src/core/i18n.js'
import { baseName, dirName, isPathUnder, samePath } from '../src/core/paths.js'
import {
  AI_MAX_CONCURRENT_UNITS,
  DEFAULT_SETTINGS,
  SETTINGS_SECTIONS,
  clampAiMaxConcurrentUnits,
  isWorkspacePermanentlyExcluded,
  matchesHiddenTitleKeyword,
  mergeSettingsPatch,
  sanitizeManagerBackground,
  sanitizeScheduleSettings,
  sanitizeSettings,
} from '../src/core/settings-schema.js'
import { canStep, pushHistory, stepIndex } from '../src/nav-history.js'
import { maximizeBounds, restoreBounds } from '../src/window-geometry.js'
import { createStore } from '../src/ui/store.js'
import { createDebugRecorder, describeTarget, summarize } from '../src/core/debug.js'
import { createBridge } from '../src/core/bridge.js'

/* --------------------------------------------------------------------- */
/* Harness                                                               */
/* --------------------------------------------------------------------- */

let checks = 0
let scope = 'general'
const failures = []
const perModule = new Map()

function group(name) {
  scope = name
  console.log('\n— ' + name + ' —')
}

function ok(label, value, detail) {
  checks += 1
  perModule.set(scope, (perModule.get(scope) || 0) + 1)
  if (value) {
    console.log('  ok  ' + label)
    return
  }
  const suffix = detail === undefined ? '' : ' — ' + inspect(detail, { depth: 4, breakLength: 120 })
  failures.push('[' + scope + '] ' + label + suffix)
  console.log('  FAIL ' + label + suffix)
}

function eq(label, actual, expected) {
  const same = isDeepStrictEqual(actual, expected)
  ok(label, same, same ? undefined : { actual, expected })
}

/** Deterministic setTimeout/clearTimeout/Date.now replacement. */
function createFakeTimers() {
  const originalSetTimeout = globalThis.setTimeout
  const originalClearTimeout = globalThis.clearTimeout
  const originalNow = Date.now
  const scheduled = new Map()
  let nextId = 0
  let now = 0

  globalThis.setTimeout = (callback, delay = 0) => {
    nextId += 1
    scheduled.set(nextId, { callback, at: now + Math.max(0, Number(delay) || 0) })
    return nextId
  }
  globalThis.clearTimeout = (id) => {
    scheduled.delete(id)
  }
  Date.now = () => now

  return {
    now: () => now,
    pending: () => scheduled.size,
    advance(ms) {
      now += ms
      for (;;) {
        const due = Array.from(scheduled.entries())
          .filter(([, timer]) => timer.at <= now)
          .sort((left, right) => left[1].at - right[1].at)
        if (due.length === 0) return
        const [id, timer] = due[0]
        scheduled.delete(id)
        timer.callback()
      }
    },
    restore() {
      globalThis.setTimeout = originalSetTimeout
      globalThis.clearTimeout = originalClearTimeout
      Date.now = originalNow
    },
  }
}

function createDeferred() {
  let resolve
  const promise = new Promise((settle) => {
    resolve = settle
  })
  return { promise, resolve }
}

const nextTurn = () => new Promise((resolve) => setImmediate(resolve))

async function failureOf(fn) {
  try {
    await fn()
  } catch (error) {
    return error
  }
  return null
}

/* --------------------------------------------------------------------- */
/* core/errors                                                           */
/* --------------------------------------------------------------------- */

group('core/errors')
{
  const root = new Error('root cause')
  const error = new FmError('files', 'boom', { cause: root })
  ok('FmError is an Error', error instanceof Error)
  eq('FmError names its scope in the message', error.message, '[files] boom')
  eq('FmError exposes the scope', error.scope, 'files')
  ok('FmError keeps the cause', error.cause === root)

  eq('fmError defaults the message to failed', fmError('preview').message, '[preview] failed')
  eq('fmError stringifies the message', fmError('preview', 500).message, '[preview] 500')
  ok('fmError returns an FmError', fmError('preview', 'x') instanceof FmError)
  ok('fmError keeps the cause', fmError('preview', 'x', root).cause === root)

  const scoped = scopedError('bridge', 'HTTP 500', root)
  eq('scopedError keeps the user-facing message', scoped.message, 'HTTP 500')
  eq('scopedError attaches the scope', scoped.scope, 'bridge')
  ok('scopedError keeps the cause', scoped.cause === root)
  ok('scopedError is not wrapped as an FmError', !(scoped instanceof FmError))
  eq('scopedError defaults the message to failed', scopedError('bridge').message, 'failed')
  ok('scopedError leaves an undefined cause absent', !('cause' in scopedError('bridge')))
  eq('scopedError keeps an explicit null cause', scopedError('bridge', 'x', null).cause, null)
}

{
  let reported = null
  const fallback = guard(
    'files',
    () => {
      throw new Error('disk')
    },
    'fallback',
    (error) => {
      reported = error
    },
  )
  eq('guard returns the fallback', fallback, 'fallback')
  ok('guard reports an FmError', reported instanceof FmError)
  eq('guard scopes the error', reported.scope, 'files')
  eq('guard wraps the message', reported.message, '[files] disk')
  ok('guard keeps the thrown error as the cause', reported.cause && reported.cause.message === 'disk')
}

{
  const custom = fmError('ai', 'already scoped')
  let reported = null
  guard(
    'files',
    () => {
      throw custom
    },
    null,
    (error) => {
      reported = error
    },
  )
  ok('guard does not re-wrap an FmError', reported === custom)
}

{
  let reported = null
  guard(
    'files',
    () => {
      throw 'oops'
    },
    0,
    (error) => {
      reported = error
    },
  )
  eq('guard stringifies a non-Error throw', reported.message, '[files] oops')
  ok('guard keeps the non-Error cause', reported.cause === 'oops')
}

eq(
  'guard returns a successful value',
  guard('files', () => 42, 0),
  42,
)
eq(
  'guard still returns the fallback when the reporter throws',
  guard(
    'files',
    () => {
      throw new Error('disk')
    },
    'fallback',
    () => {
      throw new Error('reporter failed')
    },
  ),
  'fallback',
)

{
  const originalWarn = console.warn
  const warnings = []
  console.warn = (message) => warnings.push(message)
  try {
    eq(
      'guard without onError returns the fallback',
      guard(
        'preview',
        () => {
          throw new Error('pdf')
        },
        0,
      ),
      0,
    )
  } finally {
    console.warn = originalWarn
  }
  eq('guard warns with the scoped message', warnings, ['[preview] pdf'])
}

eq('guardAsync returns a resolved value', await guardAsync('ai', async () => 7, 0), 7)

{
  let reported = null
  const fallback = await guardAsync(
    'ai',
    async () => {
      throw new Error('poll')
    },
    'fallback',
    (error) => {
      reported = error
    },
  )
  eq('guardAsync returns the fallback on rejection', fallback, 'fallback')
  ok('guardAsync reports an FmError', reported instanceof FmError)
  eq('guardAsync scopes the rejection', reported.scope, 'ai')
  eq('guardAsync wraps the rejection message', reported.message, '[ai] poll')
}

{
  const custom = fmError('ai', 'already scoped')
  let reported = null
  await guardAsync(
    'ai',
    async () => {
      throw custom
    },
    null,
    (error) => {
      reported = error
    },
  )
  ok('guardAsync does not re-wrap an FmError', reported === custom)
}

{
  let reported = null
  await guardAsync(
    'ai',
    async () => {
      throw 'down'
    },
    0,
    (error) => {
      reported = error
    },
  )
  eq('guardAsync stringifies a non-Error rejection', reported.message, '[ai] down')
}

eq(
  'guardAsync survives a throwing reporter',
  await guardAsync(
    'ai',
    async () => {
      throw new Error('poll')
    },
    'fallback',
    () => {
      throw new Error('reporter failed')
    },
  ),
  'fallback',
)

{
  const originalWarn = console.warn
  const warnings = []
  console.warn = (message) => warnings.push(message)
  try {
    eq(
      'guardAsync without onError returns the fallback',
      await guardAsync(
        'preview',
        async () => {
          throw new Error('bad')
        },
        false,
      ),
      false,
    )
  } finally {
    console.warn = originalWarn
  }
  eq('guardAsync warns with the scoped message', warnings, ['[preview] bad'])
}

/* --------------------------------------------------------------------- */
/* core/format                                                           */
/* --------------------------------------------------------------------- */

group('core/format')
eq('previewLanguage maps js', previewLanguage('src/app.js'), 'javascript')
eq('previewLanguage maps mjs', previewLanguage('a.mjs'), 'javascript')
eq('previewLanguage maps cjs', previewLanguage('a.cjs'), 'javascript')
eq('previewLanguage maps ts', previewLanguage('a.ts'), 'typescript')
eq('previewLanguage lowercases the extension', previewLanguage('A.TS'), 'typescript')
eq('previewLanguage handles Windows paths', previewLanguage('D:\\src\\Main.JSX'), 'jsx')
eq('previewLanguage handles POSIX paths', previewLanguage('/tmp/a.py'), 'python')
eq('previewLanguage maps svg to xml', previewLanguage('icon.svg'), 'xml')
eq('previewLanguage maps yml to yaml', previewLanguage('a.yml'), 'yaml')
eq('previewLanguage rejects a dotfile', previewLanguage('.gitignore'), '')
eq('previewLanguage rejects an unknown extension', previewLanguage('a.xyz'), '')
eq('previewLanguage rejects a missing extension', previewLanguage('README'), '')
eq('previewLanguage rejects null', previewLanguage(null), '')
eq('previewLanguage uses the last extension only', previewLanguage('archive.tar.gz'), '')

ok('isMarkdownName accepts md', isMarkdownName('a.md'))
ok('isMarkdownName accepts markdown', isMarkdownName('a.markdown'))
ok('isMarkdownName is case-insensitive', isMarkdownName('A.MD'))
ok('isMarkdownName rejects mdx', !isMarkdownName('a.mdx'))
ok('isMarkdownName rejects a trailing suffix', !isMarkdownName('a.md.txt'))
ok('isMarkdownName rejects a bare name', !isMarkdownName('readme'))
ok('isMarkdownName rejects null', !isMarkdownName(null))

eq('formatBytes zero', formatBytes(0), '0 B')
eq('formatBytes missing value', formatBytes(undefined), '0 B')
eq('formatBytes non-numeric', formatBytes('nope'), '0 B')
eq('formatBytes keeps sub-KB bytes', formatBytes(1023), '1023 B')
eq('formatBytes rolls over at 1024', formatBytes(1024), '1 KB')
eq('formatBytes rounds KB', formatBytes(1536), '2 KB')
eq('formatBytes rolls over at 1 MiB', formatBytes(1024 * 1024), '1 MB')
eq('formatBytes keeps one decimal for MB', formatBytes(1.54 * 1024 * 1024), '1.5 MB')
// Rounding to the unit boundary must not print the value in the old unit.
eq('formatBytes rolls over when KB rounds to 1024', formatBytes(1024 * 1024 - 1), '1 MB')
eq('formatBytes keeps the largest whole KB', formatBytes(1023 * 1024), '1023 KB')
eq('formatBytes rolls over one byte past 1 MiB', formatBytes(1024 * 1024 + 1), '1 MB')
eq('formatBytes rolls a rounded 2 MiB boundary', formatBytes(2 * 1024 * 1024 - 1), '2 MB')
eq('formatBytes drops a meaningless MB decimal', formatBytes(3 * 1024 * 1024), '3 MB')

eq('formatTokens hides zero', formatTokens(0), '')
eq('formatTokens hides missing', formatTokens(undefined), '')
eq('formatTokens hides non-numeric', formatTokens('nope'), '')
eq('formatTokens keeps small counts', formatTokens(42), '42 tok')
eq('formatTokens rolls over at 1000', formatTokens(1000), '1k tok')
eq('formatTokens rounds k down', formatTokens(1499), '1k tok')
eq('formatTokens rounds k up', formatTokens(1500), '2k tok')
eq('formatTokens keeps the largest whole k label', formatTokens(999499), '999k tok')
eq('formatTokens keeps one decimal for millions', formatTokens(1500000), '1.5M tok')
// Rounding to the unit boundary must not print the value in the old unit.
eq('formatTokens rolls over when k rounds to 1000', formatTokens(999999), '1.0M tok')
eq('formatTokens rolls over at one million', formatTokens(1000000), '1.0M tok')
eq('formatTokens drops decimals at ten million', formatTokens(10000000), '10M tok')
eq('formatTokens rolls over when millions round to ten', formatTokens(9999999), '10M tok')
eq('formatTokens keeps a negative count', formatTokens(-5), '-5 tok')

const localMorning = new Date(2020, 0, 2, 3, 4, 5)
eq('rowTime pads hours and minutes', rowTime({ time: localMorning }), '03:04')
eq('rowTime pads midnight', rowTime({ time: new Date(2020, 0, 2, 0, 0) }), '00:00')
eq('rowTime accepts an ISO string', rowTime({ time: localMorning.toISOString() }), '03:04')
eq('rowTime tolerates a missing row', rowTime(null), '')
eq('rowTime tolerates a missing time', rowTime({}), '')
eq('rowTime rejects an invalid stamp', rowTime({ time: 'not-a-date' }), '')
eq('rowTime treats zero as missing', rowTime({ time: 0 }), '')

eq('lineCount counts an empty string', lineCount(''), 0)
eq('lineCount counts non-strings as zero', lineCount(5), 0)
eq('lineCount counts one line', lineCount('alpha'), 1)
eq('lineCount counts a trailing newline', lineCount('alpha\n'), 2)
eq('lineCount counts multiple lines', lineCount('alpha\nbeta\ngamma'), 3)

/* --------------------------------------------------------------------- */
/* core/i18n                                                             */
/* --------------------------------------------------------------------- */

group('core/i18n')
{
  const defaultTranslator = createTranslator()
  eq('translator defaults to English', defaultTranslator('open'), 'Desktop')
  eq('translator falls back to the key', defaultTranslator('missing-key'), 'missing-key')
  eq('translator tolerates a missing key', defaultTranslator(undefined), '')

  const zhTranslator = createTranslator({ getLocaleId: () => 'zh-CN' })
  eq('translator selects the zh dictionary', zhTranslator('open'), '桌面')
  eq(
    'translator recognizes a zh prefix regardless of case',
    createTranslator({ getLocaleId: () => 'ZH' })('open'),
    '桌面',
  )
  eq(
    'translator falls back to English for unknown locales',
    createTranslator({ getLocaleId: () => 'fr' })('open'),
    'Desktop',
  )

  const boundTranslator = createTranslator({
    getLocaleId: () => 'zh',
    getBound: () => (key) => (key === 'open' ? 'bound Desktop' : ''),
  })
  eq('a bound translator wins over the local dictionary', boundTranslator('open'), 'bound Desktop')
  eq('an empty bound translation falls through', boundTranslator('close'), '关闭')

  const sameKeyTranslator = createTranslator({
    getLocaleId: () => 'zh',
    getBound: () => (key) => key,
  })
  eq('an identity bound translation falls through', sameKeyTranslator('open'), '桌面')

  const throwingTranslator = createTranslator({
    getLocaleId: () => {
      throw new Error('locale failed')
    },
    getBound: () => {
      throw new Error('bound failed')
    },
  })
  eq('a throwing getter falls back to English', throwingTranslator('open'), 'Desktop')
  eq('a throwing locale still returns the key', throwingTranslator('missing-key'), 'missing-key')
}

{
  let locale = 'zh-CN'
  const localizedText = createLocalizedText(() => locale)
  eq('localizedText passes strings through', localizedText('plain'), 'plain')
  eq('localizedText prefers the exact locale', localizedText({ 'zh-CN': '简中', zh: '中', en: 'EN' }), '简中')
  eq('localizedText falls back to the language', localizedText({ zh: '中', en: 'EN' }), '中')
  eq('localizedText falls back to English', localizedText({ en: 'EN' }), 'EN')
  eq('localizedText skips empty values', localizedText({ zh: '', en: 'EN' }), 'EN')

  locale = 'fr'
  eq('localizedText prefers zh for an unknown locale', localizedText({ zh: '中', en: 'EN' }), '中')
  eq('localizedText falls back to en for an unknown locale', localizedText({ en: 'EN' }), 'EN')
  eq(
    'localizedText uses the first string value as a last resort',
    localizedText({ custom: 'custom text' }),
    'custom text',
  )
  eq('localizedText returns empty when no value is a string', localizedText({ a: 1, b: 2 }), '')

  locale = 'en'
  eq('localizedText reads the locale lazily', localizedText({ zh: '中', en: 'EN' }), 'EN')
  eq('localizedText rejects non-string primitives', localizedText(42), undefined)
  eq('localizedText rejects null', localizedText(null), undefined)
  eq('localizedText rejects booleans', localizedText(false), undefined)

  const throwingLocale = createLocalizedText(() => {
    throw new Error('locale failed')
  })
  eq('localizedText survives a throwing locale getter', throwingLocale({ zh: '中', en: 'EN' }), '中')
}

/* --------------------------------------------------------------------- */
/* core/paths                                                            */
/* --------------------------------------------------------------------- */

group('core/paths')
eq('baseName returns the last segment', baseName('C:\\Users\\Ada\\notes.txt'), 'notes.txt')
eq('baseName keeps a drive root', baseName('C:\\'), 'C:\\')
eq('baseName keeps a bare drive', baseName('D:'), 'D:\\')
eq('baseName handles forward slashes', baseName('C:/Users/Ada'), 'Ada')
eq('baseName ignores a trailing separator', baseName('/usr/local/'), 'local')
eq('baseName handles a bare name', baseName('notes.txt'), 'notes.txt')
eq('baseName rejects an empty path', baseName(''), '')
eq('baseName rejects null', baseName(null), '')

eq('dirName returns the parent', dirName('C:\\Users\\Ada\\notes.txt'), 'C:\\Users\\Ada')
eq('dirName keeps a drive root', dirName('C:\\notes.txt'), 'C:\\')
eq('dirName keeps a drive root with a separator', dirName('C:\\'), 'C:\\')
eq('dirName handles forward slashes', dirName('C:/Users/Ada'), 'C:/Users')
eq('dirName drops a trailing separator before taking the parent', dirName('C:\\Users\\'), 'C:\\')
eq('dirName drops repeated trailing separators', dirName('C:\\Users\\\\'), 'C:\\')
eq('dirName keeps the parent of a trailing-slash path', dirName('C:/Users/Ada/'), 'C:/Users')
eq('dirName keeps a separator-only root', dirName('/'), '/')
eq('dirName keeps a bare name', dirName('notes.txt'), 'notes.txt')
eq('dirName rejects an empty path', dirName(''), '')

ok('samePath ignores case', samePath('D:\\Work', 'd:\\work'))
ok('samePath ignores a trailing separator', samePath('D:\\Work\\', 'D:\\Work'))
ok('samePath rejects different paths', !samePath('D:\\Work', 'D:\\Work2'))
ok('samePath rejects a missing operand', !samePath(null, 'D:\\Work'))
ok('samePath rejects an undefined operand', !samePath(undefined, 'D:\\Work'))
ok('samePath rejects an empty operand', !samePath('', 'D:\\Work'))
ok('samePath normalizes mixed separators', samePath('D:\\Work', 'D:/work'))
ok('samePath normalizes mixed case and separators', samePath('D:/Work/', 'd:\\work'))
ok('samePath collapses repeated separators', samePath('D:\\\\Work', 'D:/work'))
ok('samePath treats a root and its bare drive as equal', samePath('C:\\', 'c:'))
ok('samePath compares a root with either separator', samePath('C:\\', 'C:/'))
ok('samePath rejects different roots', !samePath('C:\\', 'D:\\'))

ok('isPathUnder accepts the root itself', isPathUnder('C:\\', 'C:\\'))
ok('isPathUnder accepts a child of the drive root', isPathUnder('C:\\', 'C:\\Users'))
ok('isPathUnder accepts the exact path', isPathUnder('D:\\Work', 'D:\\Work'))
ok('isPathUnder accepts a trailing separator', isPathUnder('D:\\Work', 'D:\\Work\\'))
ok('isPathUnder accepts a descendant', isPathUnder('D:\\Work', 'D:\\Work\\Specs\\a.md'))
ok('isPathUnder ignores case', isPathUnder('D:\\Work', 'd:\\work\\specs'))
ok('isPathUnder normalizes mixed separators', isPathUnder('D:/Work/', 'd:\\work\\specs'))
ok('isPathUnder rejects a sibling prefix', !isPathUnder('D:\\Work', 'D:\\Work2'))
ok('isPathUnder rejects a sibling prefix with a separator', !isPathUnder('D:\\Work', 'D:\\Work2\\Specs'))
ok('isPathUnder rejects the parent as a child', !isPathUnder('D:\\Work\\Specs', 'D:\\Work'))
ok('isPathUnder rejects a different drive', !isPathUnder('D:\\Work', 'E:\\Work'))
ok('isPathUnder rejects an empty parent', !isPathUnder('', 'D:\\Work'))
ok('isPathUnder rejects an empty child', !isPathUnder('D:\\Work', ''))
ok('isPathUnder rejects null operands', !isPathUnder(null, undefined))

/* --------------------------------------------------------------------- */
/* core/settings-schema                                                  */
/* --------------------------------------------------------------------- */

group('core/settings-schema')
eq('settings sections stay in order', SETTINGS_SECTIONS, ['theme', 'preview', 'cache', 'ai', 'wallpaper', 'schedule'])
ok('the AI ceiling constant is frozen', Object.isFrozen(AI_MAX_CONCURRENT_UNITS))
ok(
  'the AI ceiling range is 1..8 default 4',
  AI_MAX_CONCURRENT_UNITS.min === 1 && AI_MAX_CONCURRENT_UNITS.max === 8 && AI_MAX_CONCURRENT_UNITS.default === 4,
)

eq('managerBackground trims and lowercases', sanitizeManagerBackground(' #AABBCC '), '#aabbcc')
eq('managerBackground accepts short alpha hex', sanitizeManagerBackground('#ABCD'), '#abcd')
eq('managerBackground rejects five digits', sanitizeManagerBackground('#abcde'), '')
eq('managerBackground rejects seven digits', sanitizeManagerBackground('#abcdefg'), '')
eq('managerBackground rejects a named color', sanitizeManagerBackground('red'), '')
eq('managerBackground rejects a function color', sanitizeManagerBackground('rgba(0,0,0,.5)'), '')
eq('managerBackground rejects a number', sanitizeManagerBackground(42), '')
eq('managerBackground rejects null', sanitizeManagerBackground(null), '')

eq('clamp accepts the lower bound', clampAiMaxConcurrentUnits(1), 1)
eq('clamp accepts the upper bound', clampAiMaxConcurrentUnits(8), 8)
eq('clamp raises a negative value', clampAiMaxConcurrentUnits(-3), 1)
eq('clamp lowers a large finite value', clampAiMaxConcurrentUnits(99), 8)
eq('clamp rounds a half up', clampAiMaxConcurrentUnits(1.5), 2)
eq('clamp rounds to the upper bound', clampAiMaxConcurrentUnits(7.5), 8)
eq('clamp falls back for Infinity', clampAiMaxConcurrentUnits(Infinity), AI_MAX_CONCURRENT_UNITS.default)
eq('clamp falls back for -Infinity', clampAiMaxConcurrentUnits(-Infinity), AI_MAX_CONCURRENT_UNITS.default)
eq('clamp falls back for a numeric string', clampAiMaxConcurrentUnits('6'), AI_MAX_CONCURRENT_UNITS.default)
eq('clamp falls back for a boolean', clampAiMaxConcurrentUnits(true), AI_MAX_CONCURRENT_UNITS.default)
eq('clamp falls back for null', clampAiMaxConcurrentUnits(null), AI_MAX_CONCURRENT_UNITS.default)

{
  const first = sanitizeSettings(null)
  const second = sanitizeSettings(null)
  ok('sanitizeSettings returns fresh sections', first !== second && first.theme !== second.theme)
  first.theme.textSize = '99px'
  eq('mutating one result leaves the other intact', second.theme.textSize, DEFAULT_SETTINGS.theme.textSize)
}

{
  const sizes = sanitizeSettings({
    theme: { textSize: ' 1.5rem ', lineHeight: '18em', codeSize: '0px', codeLineHeight: '12PX' },
  })
  eq('theme sizes accept decimals, rem and trim', sizes.theme.textSize, '1.5rem')
  eq('theme sizes accept em', sizes.theme.lineHeight, '18em')
  eq('theme sizes accept zero', sizes.theme.codeSize, '0px')
  eq('theme size units are case-sensitive', sizes.theme.codeLineHeight, DEFAULT_SETTINGS.theme.codeLineHeight)
  eq('theme sizes reject a negative value', sanitizeSettings({ theme: { textSize: '-2px' } }).theme.textSize, '13px')
  eq('theme sizes reject a unitless number', sanitizeSettings({ theme: { textSize: 14 } }).theme.textSize, '13px')
}

{
  const longDirectory = 'D:/cache/' + 'x'.repeat(600)
  const settings = sanitizeSettings({ cache: { dir: longDirectory } })
  eq('cache.dir is capped at 500 characters', settings.cache.dir.length, 500)
  eq('cache.dir keeps the prefix', settings.cache.dir, longDirectory.slice(0, 500))
  eq('cache.dir rejects a non-string', sanitizeSettings({ cache: { dir: 42 } }).cache.dir, '')
}

eq('rawPdf only accepts the boolean true', sanitizeSettings({ preview: { rawPdf: 1 } }).preview.rawPdf, false)
eq('rawPdf keeps boolean true', sanitizeSettings({ preview: { rawPdf: true } }).preview.rawPdf, true)
eq('rawPdf rejects the string true', sanitizeSettings({ preview: { rawPdf: 'true' } }).preview.rawPdf, false)
eq(
  'managerBackground is sanitized through the schema',
  sanitizeSettings({ theme: { managerBackground: ' #AABBCC ' } }).theme.managerBackground,
  '#aabbcc',
)

eq(
  'mergeSettingsPatch fills every section for an empty base',
  mergeSettingsPatch(null, { theme: { textSize: '14px' } }),
  {
    theme: { textSize: '14px' },
    preview: {},
    cache: {},
    ai: {},
    wallpaper: {},
    schedule: {},
  },
)
eq(
  'mergeSettingsPatch drops unknown current fields',
  mergeSettingsPatch(
    {
      theme: { textSize: '14px', unknown: 'x' },
      preview: { rawPdf: true, extra: 1 },
      ai: { maxConcurrentUnits: 6, extra: 2 },
    },
    {},
  ),
  {
    theme: { textSize: '14px' },
    preview: { rawPdf: true },
    cache: {},
    ai: { maxConcurrentUnits: 6 },
    wallpaper: {},
    schedule: {},
  },
)

{
  const sched = sanitizeScheduleSettings({
    hiddenWorkspaceIds: [' ws-1 ', '', 'ws-1', 'ws-2'],
    hiddenPathPrefixes: [' D:\\Temp\\ ', 'd:/temp', '/var/tmp/'],
    hiddenTitleKeywords: [' Heartbeat ', 'heartbeat', 'cron-bot'],
    hideInternalByDefault: false,
  })
  eq('schedule settings dedupe workspace ids', sched.hiddenWorkspaceIds, ['ws-1', 'ws-2'])
  eq('schedule settings dedupe path prefixes', sched.hiddenPathPrefixes, ['D:\\Temp\\', '/var/tmp/'])
  eq('schedule settings dedupe title keywords', sched.hiddenTitleKeywords, ['Heartbeat', 'cron-bot'])
  eq('schedule settings preserve hideInternalByDefault=false', sched.hideInternalByDefault, false)
  ok(
    'isWorkspacePermanentlyExcluded matches workspace id',
    isWorkspacePermanentlyExcluded({ id: 'ws-2', path: 'D:\\Safe' }, sched).excluded,
  )
  ok(
    'isWorkspacePermanentlyExcluded matches path prefix',
    isWorkspacePermanentlyExcluded({ id: 'ws-9', path: 'D:\\Temp\\sub\\repo' }, sched).excluded,
  )
  ok(
    'isWorkspacePermanentlyExcluded ignores sibling prefix',
    !isWorkspacePermanentlyExcluded({ id: 'ws-9', path: 'D:\\Temp2\\repo' }, sched).excluded,
  )
  ok('matchesHiddenTitleKeyword matches case-insensitively', matchesHiddenTitleKeyword(['Daily HEARTBEAT Ping'], sched))
  ok(
    'matchesHiddenTitleKeyword returns false when unmatched',
    !matchesHiddenTitleKeyword(['Feature Implementation'], sched),
  )
}
eq(
  'mergeSettingsPatch ignores an array section',
  mergeSettingsPatch({ preview: { rawPdf: true } }, { preview: [] }).preview,
  { rawPdf: true },
)
eq(
  'mergeSettingsPatch ignores a null section',
  mergeSettingsPatch({ preview: { rawPdf: true } }, { preview: null }).preview,
  { rawPdf: true },
)
eq(
  'mergeSettingsPatch only copies own fields',
  mergeSettingsPatch({ theme: { textSize: '13px' } }, { theme: Object.create({ textSize: '99px' }) }).theme.textSize,
  '13px',
)

{
  const current = { theme: { textSize: '14px' }, ai: { maxConcurrentUnits: 6 } }
  const patch = { theme: { lineHeight: '24px' } }
  mergeSettingsPatch(current, patch)
  eq('mergeSettingsPatch does not mutate current', current, {
    theme: { textSize: '14px' },
    ai: { maxConcurrentUnits: 6 },
  })
  eq('mergeSettingsPatch does not mutate the patch', patch, { theme: { lineHeight: '24px' } })
}

/* --------------------------------------------------------------------- */
/* nav-history                                                           */
/* --------------------------------------------------------------------- */

group('nav-history')
{
  const history = ['C:\\A', 'C:\\B']
  const state = pushHistory(history, 1, 'C:\\C')
  eq('pushHistory appends at the tip', state, { history: ['C:\\A', 'C:\\B', 'C:\\C'], index: 2 })
  eq('pushHistory does not mutate the input', history, ['C:\\A', 'C:\\B'])
  ok('pushHistory returns a fresh history array', state.history !== history)
}

eq('pushHistory treats a negative index as the tip', pushHistory(['C:\\A'], -1, 'C:\\B'), {
  history: ['C:\\A', 'C:\\B'],
  index: 1,
})
eq('pushHistory treats an out-of-range index as the tip', pushHistory(['C:\\A', 'C:\\B'], 99, 'C:\\C'), {
  history: ['C:\\A', 'C:\\B', 'C:\\C'],
  index: 2,
})
eq('pushHistory starts an empty history at zero', pushHistory([], 0, 'C:\\A'), { history: ['C:\\A'], index: 0 })

eq('navigating to the current mid entry drops forward entries', pushHistory(['C:\\A', 'C:\\B', 'C:\\C'], 1, 'C:\\B'), {
  history: ['C:\\A', 'C:\\B'],
  index: 1,
})
eq('re-pushing the tip does not duplicate it', pushHistory(['C:\\A', 'C:\\B'], 1, 'C:\\B'), {
  history: ['C:\\A', 'C:\\B'],
  index: 1,
})

eq('stepIndex reports an impossible back move', stepIndex(['C:\\A'], 0, -1), -1)
eq('stepIndex reports an impossible forward move', stepIndex(['C:\\A'], 0, 1), -1)
eq('stepIndex defaults a missing index to the tip', stepIndex(['C:\\A', 'C:\\B'], undefined, -1), 0)
eq('stepIndex cannot move forward from the default tip', stepIndex(['C:\\A', 'C:\\B'], undefined, 1), -1)
eq('stepIndex rejects a move in an empty history', stepIndex([], undefined, 1), -1)
eq('stepIndex tolerates a non-array history', stepIndex('not-a-history', 0, 1), -1)
// Current contract: delta 0 resolves to the current entry, so canStep(…, 0) is true.
eq('stepIndex resolves delta zero to the current entry', stepIndex(['C:\\A', 'C:\\B'], 1, 0), 1)

ok('canStep enables back in the middle', canStep(['C:\\A', 'C:\\B'], 1, -1))
ok('canStep disables back at the start', !canStep(['C:\\A', 'C:\\B'], 0, -1))
ok('canStep enables forward before the tip', canStep(['C:\\A', 'C:\\B'], 0, 1))
ok('canStep disables forward at the tip', !canStep(['C:\\A', 'C:\\B'], 1, 1))
ok('canStep reports delta zero as reachable', canStep(['C:\\A'], 0, 0))

/* --------------------------------------------------------------------- */
/* window-geometry                                                       */
/* --------------------------------------------------------------------- */

group('window-geometry')
eq('maximizeBounds insets a normal canvas', maximizeBounds(1200, 800), { x: 8, y: 8, w: 1184, h: 784 })
eq('maximizeBounds honours the exact minimum canvas', maximizeBounds(336, 256), { x: 8, y: 8, w: 320, h: 240 })
eq('maximizeBounds clamps one pixel below the minimum', maximizeBounds(335, 255), { x: 8, y: 8, w: 320, h: 240 })
eq('maximizeBounds clamps a zero canvas', maximizeBounds(0, 0), { x: 8, y: 8, w: 320, h: 240 })
eq('maximizeBounds clamps a negative canvas', maximizeBounds(-100, -100), { x: 8, y: 8, w: 320, h: 240 })
eq('maximizeBounds falls back for NaN', maximizeBounds(NaN, NaN), { x: 8, y: 8, w: 320, h: 240 })
eq('maximizeBounds falls back for Infinity', maximizeBounds(Infinity, Infinity), { x: 8, y: 8, w: 320, h: 240 })
eq('maximizeBounds insets a large canvas', maximizeBounds(1600, 900), { x: 8, y: 8, w: 1584, h: 884 })

{
  const current = { x: 10, y: 20, w: 800, h: 600 }
  eq('restoreBounds keeps current values for a partial record', restoreBounds({ x: 100 }, current), {
    x: 100,
    y: 20,
    w: 800,
    h: 600,
  })
  eq('restoreBounds falls back for an empty record', restoreBounds({}, current), current)
  eq('restoreBounds falls back for null', restoreBounds(null, current), current)
  eq('restoreBounds ignores non-number fields', restoreBounds({ x: '100', w: null }, current), current)
  eq('restoreBounds drops unknown fields', restoreBounds({ x: 1, y: 2, w: 3, h: 4, extra: 5 }, current), {
    x: 1,
    y: 2,
    w: 3,
    h: 4,
  })
  const restored = restoreBounds(null, current)
  restored.x = 999
  eq('restoreBounds returns a copy of current', current.x, 10)
}

/* --------------------------------------------------------------------- */
/* ui/store                                                              */
/* --------------------------------------------------------------------- */

group('ui/store')
const storeTimers = createFakeTimers()
try {
  const reactCalls = []
  const React = {
    useSyncExternalStore(subscribe, getState) {
      reactCalls.push({ subscribe, getState })
      return getState()
    },
  }

  const store = createStore({ React })
  const initial = store.getState()
  eq('store starts inactive', initial.active, false)
  eq('store starts focused on the desktop', initial.focusId, 'desktop')
  eq('store starts without windows', initial.windows, [])
  eq('store starts without panel state', initial.panelState, null)
  eq('store starts with default settings', initial.settings, {
    preview: { rawPdf: false },
    ai: {
      maxConcurrentUnits: 4,
      summaryEnabled: true,
      summaryModel: '',
      summaryEffort: '',
      summaryMaxTokens: 400,
      summaryPrompt: '',
      phaseModel: '',
      panelCompactDefault: true,
      panelAutoPrecompress: true,
      panelPhaseChaptersEnabled: true,
      panelAiSearchEnabled: true,
      panelFoldLongUserMessages: true,
      panelCompressLongUserMessages: false,
      panelDoubleClickCompact: true,
    },
    wallpaper: {
      kind: 'preset',
      preset: 0,
      customId: '',
      dim: 0,
    },
  })
  ok('getState returns the live snapshot', store.getState() === initial)

  let first = 0
  let second = 0
  const unsubscribeFirst = store.subscribe(() => {
    first += 1
  })
  store.subscribe(() => {
    second += 1
  })
  const beforePatch = store.getState()
  store.patch({ loading: true })
  eq('patch notifies every listener', [first, second], [1, 1])
  ok('patch installs a new snapshot', store.getState() !== beforePatch)
  eq('patch merges rather than replaces', store.getState().focusId, 'desktop')
  eq('the previous snapshot is untouched', beforePatch.loading, false)

  let observed = null
  const unsubscribeObserver = store.subscribe(() => {
    observed = store.getState().active
  })
  store.patch({ active: true })
  eq('listeners observe the patched state', observed, true)
  unsubscribeObserver()

  store.subscribe(() => {
    throw new Error('listener failed')
  })
  store.patch({ active: false })
  eq('a throwing listener does not block the others', [first, second], [3, 3])

  eq('unsubscribe returns true', unsubscribeFirst(), true)
  eq('unsubscribe is idempotent', unsubscribeFirst(), false)
  store.patch({ loading: false })
  eq('an unsubscribed listener is not notified', [first, second], [3, 4])

  const used = store.useStore()
  eq('useStore returns the current snapshot', used, store.getState())
  eq('useStore installs one React subscription', reactCalls.length, 1)
  ok(
    'useStore passes the store subscribe/getState pair to React',
    reactCalls[0].subscribe === store.subscribe && reactCalls[0].getState === store.getState,
  )

  let afterDispose = 0
  store.subscribe(() => {
    afterDispose += 1
  })
  store.dispose()
  store.patch({ loading: true })
  eq('dispose clears the listeners', afterDispose, 0)

  const tips = createStore({ React })
  tips.setTip('Copied')
  eq('setTip sets the tip', tips.getState().tip, 'Copied')
  eq(
    'setTip mirrors a toast',
    tips.getState().toasts.map((toast) => toast.text),
    ['Copied'],
  )
  eq('the toast uses the injected clock', tips.getState().toasts[0].at, storeTimers.now())
  storeTimers.advance(3000)
  eq('a toast expires after three seconds', tips.getState().toasts, [])
  eq('the tip survives the toast', tips.getState().tip, 'Copied')
  storeTimers.advance(600)
  eq('the tip expires after 3.6 seconds', tips.getState().tip, null)

  tips.setTip('')
  eq('an empty tip does not create a toast', tips.getState().toasts, [])
  eq('an empty tip is stored immediately', tips.getState().tip, '')
  storeTimers.advance(3600)
  eq('an empty tip still clears after 3.6 seconds', tips.getState().tip, null)

  tips.setTip('first')
  storeTimers.advance(2000)
  tips.setTip('second')
  storeTimers.advance(3599)
  eq('a second tip restarts the 3.6 second timer', tips.getState().tip, 'second')
  storeTimers.advance(1)
  eq('the restarted timer clears the tip', tips.getState().tip, null)

  for (let index = 1; index <= 5; index += 1) tips.pushToast('toast-' + index)
  eq(
    'toast history keeps the newest four',
    tips.getState().toasts.map((toast) => toast.text),
    ['toast-2', 'toast-3', 'toast-4', 'toast-5'],
  )
  storeTimers.advance(3000)
  eq('every toast expires', tips.getState().toasts, [])

  const disposable = createStore({ React })
  let disposableNotifications = 0
  disposable.subscribe(() => {
    disposableNotifications += 1
  })
  disposable.setTip('sticky')
  eq('a tip schedules a clear and a toast timer', storeTimers.pending(), 2)
  disposable.dispose()
  storeTimers.advance(4000)
  eq('dispose cancels the pending tip timer', disposable.getState().tip, 'sticky')
  // setTip patches twice: once for the tip and once for the mirrored toast.
  eq('dispose leaves only the setTip notifications', disposableNotifications, 2)
  disposable.patch({ tip: 'after dispose' })
  eq('patch after dispose does not notify', disposableNotifications, 2)
} finally {
  storeTimers.restore()
}

/* --------------------------------------------------------------------- */
/* core/debug                                                            */
/* --------------------------------------------------------------------- */

group('core/debug')
eq('describeTarget reports a missing node', describeTarget(null), 'none')
eq(
  'describeTarget reports the tag and classes',
  describeTarget({ tagName: 'DIV', className: 'fm-item selected' }),
  'div.fm-item.selected',
)
eq('describeTarget omits an empty class', describeTarget({ tagName: 'BUTTON', className: '' }), 'button')
eq('describeTarget ignores a non-string class', describeTarget({ tagName: 'SVG', className: { baseVal: 'x' } }), 'svg')

eq('summarize keeps null', summarize(null), null)
eq('summarize keeps undefined as null', summarize(undefined), null)
eq('summarize keeps a primitive', summarize('plain'), 'plain')
eq('summarize counts an array', summarize([1, 2, 3]), { count: 3 })
eq('summarize reports paths and entry counts', summarize({ path: 'D:\\work', entries: [1, 2] }), {
  path: 'D:\\work',
  entries: 2,
})
eq('summarize falls back to the root key', summarize({ root: 'D:\\root', entries: [] }), {
  path: 'D:\\root',
  entries: 0,
})
eq('summarize reports done and failed counts', summarize({ done: [1], failed: [2, 3] }), { done: 1, failed: 2 })
eq('summarize defaults a missing failed list', summarize({ done: [] }), { done: 0, failed: 0 })
eq('summarize reports frame state', summarize({ frames: [1], cursor: 2, finished: 1, reset: 0 }), {
  frames: 1,
  cursor: 2,
  finished: true,
  reset: false,
})
{
  const manyKeys = {}
  for (let index = 0; index < 10; index += 1) manyKeys['key' + index] = index
  eq('summarize caps the key list at eight', summarize(manyKeys).keys.length, 8)
}

const debugTimers = createFakeTimers()
try {
  let enabled = false
  const batches = []
  const recorder = createDebugRecorder({
    isEnabled: () => enabled,
    send: (events) => {
      batches.push(events)
      return Promise.resolve()
    },
  })

  recorder.log('ignored', { a: 1 })
  eq('a disabled recorder schedules nothing', debugTimers.pending(), 0)
  recorder.flush()
  eq('a disabled recorder sends nothing', batches.length, 0)

  enabled = true
  recorder.log('one', { a: 1 })
  recorder.log('two')
  eq('the first enabled event schedules one flush', debugTimers.pending(), 1)
  debugTimers.advance(499)
  eq('the debug batch waits 500ms', batches.length, 0)
  debugTimers.advance(1)
  eq('the debug batch flushes once', batches.length, 1)
  eq(
    'the batch keeps both events in order',
    batches[0].map((event) => event.event),
    ['one', 'two'],
  )
  eq('log stamps the fake clock', [batches[0][0].t, batches[0][1].t], [0, 0])
  eq('log merges the custom fields', batches[0][0].a, 1)
  await nextTurn()

  for (let index = 0; index < 401; index += 1) recorder.log('event-' + index)
  recorder.flush()
  eq('the debug queue caps at 200 events', batches[1].length, 200)
  eq('the cap keeps the newest events', [batches[1][0].event, batches[1][199].event], ['event-201', 'event-400'])

  const deferred = createDeferred()
  const busyBatches = []
  const busyRecorder = createDebugRecorder({
    isEnabled: () => true,
    send: (events) => {
      busyBatches.push(events)
      return deferred.promise
    },
  })
  busyRecorder.log('a')
  busyRecorder.flush()
  eq('the first flush calls send', busyBatches.length, 1)
  busyRecorder.log('b')
  busyRecorder.flush()
  eq('a flush while busy is ignored', busyBatches.length, 1)
  deferred.resolve()
  await nextTurn()
  debugTimers.advance(500)
  eq('the queued event flushes after the first send settles', busyBatches.length, 2)
  eq(
    'the deferred batch carries the queued event',
    busyBatches[1].map((event) => event.event),
    ['b'],
  )

  let rejectCalls = 0
  const rejectingRecorder = createDebugRecorder({
    isEnabled: () => true,
    send: () => {
      rejectCalls += 1
      return Promise.reject(new Error('rejected'))
    },
  })
  rejectingRecorder.log('x')
  rejectingRecorder.flush()
  await nextTurn()
  rejectingRecorder.log('y')
  rejectingRecorder.flush()
  eq('a rejected send releases the busy flag', rejectCalls, 2)

  let throwingCalls = 0
  const throwingRecorder = createDebugRecorder({
    isEnabled: () => true,
    send: () => {
      throwingCalls += 1
      throw new Error('synchronous failure')
    },
  })
  throwingRecorder.log('x')
  throwingRecorder.flush()
  throwingRecorder.log('y')
  throwingRecorder.flush()
  eq('a synchronous send failure releases the busy flag', throwingCalls, 2)

  const throwingGate = createDebugRecorder({
    isEnabled: () => {
      throw new Error('gate failed')
    },
    send: () => {
      throw new Error('must not send')
    },
  })
  let gateSafe = true
  try {
    throwingGate.log('x')
    throwingGate.flush()
  } catch (error) {
    gateSafe = false
  }
  ok('a throwing enabled gate does not break logging', gateSafe)

  let disposedCalls = 0
  const disposedRecorder = createDebugRecorder({
    isEnabled: () => true,
    send: () => {
      disposedCalls += 1
      return Promise.resolve()
    },
  })
  disposedRecorder.log('x')
  disposedRecorder.dispose()
  debugTimers.advance(1000)
  eq('dispose cancels a queued batch', disposedCalls, 0)
  ok(
    'the recorder exposes the pure helpers',
    recorder.describeTarget === describeTarget && recorder.summarize === summarize,
  )
} finally {
  debugTimers.restore()
}

/* --------------------------------------------------------------------- */
/* core/bridge                                                           */
/* --------------------------------------------------------------------- */

group('core/bridge')

function httpResponse(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return data
    },
  }
}

const originalFetch = globalThis.fetch
const fetchCalls = []
let respond = async () => httpResponse({ ok: true, value: null })
globalThis.fetch = async (url, options) => {
  fetchCalls.push({ url, options })
  return respond(url, options)
}

try {
  const bridge = createBridge({ endpoint: 'http://test.local/rpc' })
  respond = async () => httpResponse({ ok: true, value: { entries: [] } })
  eq('rpc returns the envelope value', await bridge.rpc('list', { path: 'D:\\work' }), { entries: [] })
  eq('rpc posts to the configured endpoint', fetchCalls[0].url, 'http://test.local/rpc')
  eq(
    'rpc uses POST with same-origin credentials',
    [fetchCalls[0].options.method, fetchCalls[0].options.credentials],
    ['POST', 'same-origin'],
  )
  eq('rpc sends a JSON content type', fetchCalls[0].options.headers['content-type'], 'application/json')
  eq('rpc wraps the action and payload', JSON.parse(fetchCalls[0].options.body), {
    action: 'list',
    payload: { path: 'D:\\work' },
  })

  fetchCalls.length = 0
  await bridge.rpc('ping')
  eq('an undefined payload is sent as null', JSON.parse(fetchCalls[0].options.body), { action: 'ping', payload: null })

  respond = async () => httpResponse({ ok: true }, 500)
  const httpError = await failureOf(() => bridge.rpc('list', {}))
  eq('an HTTP failure rejects with the status', httpError.message, 'HTTP 500')
  eq('an HTTP failure keeps the raw scope', httpError.scope, 'bridge.rpcRaw')

  respond = async () => httpResponse({ ok: false, error: 'bad path' })
  const envelopeError = await failureOf(() => bridge.rpc('list', {}))
  eq('an envelope failure keeps the host message', envelopeError.message, 'bad path')
  eq('an envelope failure keeps the raw scope', envelopeError.scope, 'bridge.rpcRaw')

  respond = async () => httpResponse(null)
  const missingEnvelope = await failureOf(() => bridge.rpc('list', {}))
  eq('a missing envelope uses the generic message', missingEnvelope.message, '未知错误')

  respond = async () => {
    throw new Error('socket closed')
  }
  const transportError = await failureOf(() => bridge.rpc('list', {}))
  eq('a transport failure keeps its message', transportError.message, 'socket closed')
  eq('rpc scopes a transport failure by action', transportError.scope, 'bridge.rpc:list')

  const logged = []
  const summarized = []
  bridge.attachDebug({
    log(event, fields) {
      logged.push({ event, fields })
    },
    summarize(value) {
      summarized.push(value)
      return 'summary'
    },
  })
  respond = async () => httpResponse({ ok: true, value: { x: 1 } })
  await bridge.rpc('list', { path: 'D:\\' })
  eq(
    'a normal RPC logs call and success',
    logged.map((entry) => entry.event),
    ['rpc-call', 'rpc-ok'],
  )
  eq('the call log records the action', logged[0].fields.action, 'list')
  eq('the call log summarizes the payload', logged[0].fields.payload, 'summary')
  eq('the success log summarizes the result', logged[1].fields.result, 'summary')
  ok(
    'the success log records a non-negative duration',
    typeof logged[1].fields.ms === 'number' && logged[1].fields.ms >= 0,
  )
  eq('payload and result are both summarized', summarized.length, 2)

  logged.length = 0
  await bridge.rpc('debug', {})
  await bridge.rpc('report', {})
  eq('quiet actions never log call or success', logged, [])

  logged.length = 0
  respond = async () => {
    throw new Error('closed')
  }
  await failureOf(() => bridge.rpc('list', {}))
  eq(
    'a failed RPC logs call then failure',
    logged.map((entry) => entry.event),
    ['rpc-call', 'rpc-fail'],
  )
  eq('the failure log records the action', logged[1].fields.action, 'list')
  eq('the failure log records the error', logged[1].fields.error, 'closed')

  bridge.attachDebug({
    log() {
      throw new Error('logger broke')
    },
    summarize() {
      return null
    },
  })
  respond = async () => httpResponse({ ok: true, value: 'ok' })
  eq('a throwing debug logger does not break the RPC', await bridge.rpc('list', {}), 'ok')

  logged.length = 0
  bridge.attachDebug({
    log(event) {
      logged.push(event)
    },
    summarize() {
      return null
    },
  })
  respond = async () => httpResponse({ ok: true, value: 7 })
  eq('rpcRaw returns the value directly', await bridge.rpcRaw('list', 1), 7)
  eq('rpcRaw never logs', logged, [])

  bridge.attachDebug(null)
  fetchCalls.length = 0
  respond = async () => httpResponse({ ok: true, value: null })
  bridge.trace('ui-click', { target: 'file' })
  await nextTurn()
  eq('trace reports a breadcrumb', JSON.parse(fetchCalls[0].options.body).payload, {
    kind: 'ui-click',
    target: 'file',
  })

  respond = async () => {
    throw new Error('offline')
  }
  let traceSafe = true
  try {
    bridge.trace('ui-click')
    await nextTurn()
  } catch (error) {
    traceSafe = false
  }
  ok('a failed trace never reaches the caller', traceSafe)
} finally {
  globalThis.fetch = originalFetch
}

/* --------------------------------------------------------------------- */
/* Summary                                                               */
/* --------------------------------------------------------------------- */

const breakdown = Array.from(perModule.entries())
  .map(([name, count]) => name + '=' + count)
  .join(' ')

if (failures.length > 0) {
  console.error('\ncore modules unit: ' + failures.length + ' failed / ' + checks + ' checks (' + breakdown + ')')
  for (const failure of failures) console.error('  FAIL ' + failure)
  process.exit(1)
}

console.log('\ncore modules unit: ' + checks + ' checks passed (' + breakdown + ')')
