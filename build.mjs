// Bundles src/ (ESM modules) into the main client.js plus any lazy chunks
// served by `/api/pinocchio/bundle/<name>.js`.
//
// Usage:
//   node build.mjs            → writes client.next.js + client-<name>.next.js (non-destructive)
//   node build.mjs --promote  → also replaces client.js + client-<name>.js

import { build } from 'esbuild'
import { writeFile } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const entry = resolve(here, 'src/index.js')
const outFile = resolve(here, 'client.next.js')
const current = resolve(here, 'client.js')
const promote = process.argv.includes('--promote')
const pkgName = JSON.parse(readFileSync(resolve(here, 'package.json'), 'utf8')).name
// The release build passes its own id so both copies can register separately.
const pluginId = process.env.FM_PLUGIN_ID || pkgName
const minify = process.env.FM_MINIFY !== '0'

// Lazy chunk entrypoints built alongside `client.js`.
export const CHUNK_SPECS = [
  { name: 'shiki', entry: 'src/chunks/shiki.js', isEngine: true },
  { name: 'katex', entry: 'src/chunks/katex.js', isEngine: true },
  { name: 'prism', entry: 'src/chunks/prism.js', isEngine: false },
  { name: 'toaster', entry: 'src/chunks/toaster.js', isEngine: false },
  { name: 'workspace-manager', entry: 'src/chunks/workspace-manager.js', isEngine: false },
  { name: 'theme-light', entry: 'src/chunks/theme-light.js', isEngine: false },
  { name: 'ui-overlays', entry: 'src/chunks/ui-overlays.js', isEngine: false },
]

if (!existsSync(entry)) {
  console.error(`[build] missing entry: ${entry}`)
  process.exit(1)
}

/**
 * Redirect Node-only synchronous runtime shims (shiki / katex) to their
 * browser chunk-loader shims ONLY when building the main `client.js` bundle.
 */
function browserRuntimeShimPlugin() {
  const shims = new Map([
    [resolve(here, 'src/markdown/shiki-runtime.js'), resolve(here, 'src/markdown/shiki-runtime.browser.js')],
    [resolve(here, 'src/markdown/katex-runtime.js'), resolve(here, 'src/markdown/katex-runtime.browser.js')],
  ])
  return {
    name: 'fm-browser-runtime-shims',
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /(?:shiki|katex)-runtime\.js$/ }, (args) => {
        const resolved = resolve(args.resolveDir, args.path)
        const target = shims.get(resolved)
        if (target && existsSync(target)) {
          return { path: target }
        }
        return null
      })
    },
  }
}

const mainResult = await build({
  entryPoints: [entry],
  bundle: true,
  write: false,
  format: 'iife',
  globalName: '__fmModule',
  platform: 'browser',
  target: 'es2020',
  // The loader hands `require` to the factory; host modules stay external so
  // the bundle calls that require instead of inlining React.
  external: ['react', 'react-dom'],
  plugins: [browserRuntimeShimPlugin()],
  legalComments: 'none',
  minify,
  logLevel: 'warning',
})

const bundled = mainResult.outputFiles[0].text

// Everything lives inside the loader factory, so `require` (the factory
// parameter) is lexically visible to the bundled code — no eval needed.
const mainLines = [
  'window.__ModuleLoader__.load({',
  `  id: ${JSON.stringify(pluginId)},`,
  '  factory: function (require) {',
  bundled,
  '    const mod = __fmModule && (__fmModule.default || __fmModule)',
  "    if (mod && typeof mod.__factory === 'function') return mod.__factory(require)",
  '    return mod',
  '  },',
  '})',
  '',
]

const mainOutput = mainLines.join('\n')
await writeFile(outFile, mainOutput, 'utf8')
console.log(`[build] wrote ${outFile} (${(mainOutput.length / 1024).toFixed(1)} KB)`)

if (promote) {
  await writeFile(current, mainOutput, 'utf8')
  console.log('[build] promoted to client.js')
}

for (const spec of CHUNK_SPECS) {
  const chunkEntry = resolve(here, spec.entry)
  if (!existsSync(chunkEntry)) {
    console.error(`[build] missing chunk entry: ${chunkEntry}`)
    process.exit(1)
  }
  const chunkResult = await build({
    entryPoints: [chunkEntry],
    bundle: true,
    write: false,
    format: 'iife',
    globalName: '__fmChunkMod',
    platform: 'browser',
    target: 'es2020',
    external: ['react', 'react-dom'],
    plugins: spec.isEngine ? [] : [browserRuntimeShimPlugin()],
    legalComments: 'none',
    minify,
    logLevel: 'warning',
  })
  const chunkBundled = chunkResult.outputFiles[0].text
  const chunkOutput = [
    ';(function () {',
    '  var g = globalThis',
    '  g.__fmChunks__ = g.__fmChunks__ || {}',
    `  g.__fmChunks__[${JSON.stringify(spec.name)}] = function (require) {`,
    chunkBundled,
    '    return __fmChunkMod && (__fmChunkMod.default || __fmChunkMod)',
    '  }',
    '})()',
    '',
  ].join('\n')

  const nextChunkFile = resolve(here, `client-${spec.name}.next.js`)
  const liveChunkFile = resolve(here, `client-${spec.name}.js`)
  await writeFile(nextChunkFile, chunkOutput, 'utf8')
  console.log(`[build] wrote ${nextChunkFile} (${(chunkOutput.length / 1024).toFixed(1)} KB)`)
  if (promote) {
    await writeFile(liveChunkFile, chunkOutput, 'utf8')
    console.log(`[build] promoted to client-${spec.name}.js`)
  }
}

if (!promote) {
  console.log('[build] client.js untouched — rerun with --promote to replace it')
}
