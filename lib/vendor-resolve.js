/**
 * Resolves runtime WASM packages (`sql.js` and `@hyzyla/pdfium`) with fallback
 * from standard Node/ESM package resolution to `<pkgRoot>/vendor/` for offline
 * release bundles where `pnpm add` strips nested `node_modules/`.
 *
 * Pure helpers with zero module-level mutable state.
 */
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_VENDOR_DIR = path.resolve(here, '..', 'vendor')

function isModuleNotFound(error) {
  const code = error && error.code
  return code === 'ERR_MODULE_NOT_FOUND' || code === 'MODULE_NOT_FOUND'
}

function defaultResolve(specifier) {
  const req = createRequire(import.meta.url)
  return req.resolve(specifier)
}

function defaultImport(specifier) {
  return import(specifier)
}

function extractSqlInitializer(mod) {
  if (typeof mod === 'function') return mod
  if (mod && typeof mod.default === 'function') return mod.default
  return null
}

function extractPdfiumLibrary(mod) {
  return (mod && (mod.PDFiumLibrary || (mod.default && mod.default.PDFiumLibrary))) || null
}

async function importWithVendorFallback(specifier, resolveFallbackPath, extract, options = {}) {
  const importFn = typeof options.importFn === 'function' ? options.importFn : defaultImport
  const vendorDir = options.vendorDir || DEFAULT_VENDOR_DIR
  try {
    return extract(await importFn(specifier))
  } catch (error) {
    if (!isModuleNotFound(error)) throw error
    const vendorEntry = resolveFallbackPath(vendorDir)
    if (!vendorEntry || !fs.existsSync(vendorEntry)) throw error
    return extract(await importFn(pathToFileURL(vendorEntry).href))
  }
}

function resolveVendorPdfiumEntry(vendorDir) {
  const pkgDir = path.join(vendorDir, '@hyzyla', 'pdfium')
  const pkgJsonPath = path.join(pkgDir, 'package.json')
  const candidates = []
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8'))
    const rootExport = pkg && pkg.exports && pkg.exports['.']
    if (typeof rootExport === 'string') {
      candidates.push(rootExport)
    } else if (rootExport && typeof rootExport === 'object') {
      const imp = rootExport.import
      if (typeof imp === 'string') candidates.push(imp)
      else if (imp && typeof imp.node === 'string') candidates.push(imp.node)
      else if (imp && typeof imp.default === 'string') candidates.push(imp.default)
      if (typeof rootExport.default === 'string') candidates.push(rootExport.default)
    }
    if (typeof pkg.module === 'string') candidates.push(pkg.module)
    if (typeof pkg.main === 'string') candidates.push(pkg.main)
  } catch {
    // Fall back to known dist entry filenames when package.json is absent.
  }
  candidates.push('dist/index.esm.node.js', 'dist/index.esm.js')

  for (const rel of candidates) {
    const abs = path.resolve(pkgDir, rel)
    if (fs.existsSync(abs)) return abs
  }
  return ''
}

/**
 * Locate the directory containing `sql-wasm.wasm`.
 * Prefers standard Node resolution and falls back to `<pkgRoot>/vendor/sql.js/dist`.
 */
export function resolveSqlWasmDir(options = {}) {
  const resolveFn = typeof options.resolveFn === 'function' ? options.resolveFn : defaultResolve
  const vendorDir = options.vendorDir || DEFAULT_VENDOR_DIR
  try {
    return path.dirname(resolveFn('sql.js/dist/sql-wasm.wasm'))
  } catch (error) {
    if (!isModuleNotFound(error)) throw error
  }
  const vendorWasm = path.join(vendorDir, 'sql.js', 'dist', 'sql-wasm.wasm')
  return fs.existsSync(vendorWasm) ? path.dirname(vendorWasm) : ''
}

/**
 * Load the `sql.js` initializer function.
 * Prefers standard ESM `import('sql.js')` and falls back to `<pkgRoot>/vendor/sql.js/dist/sql-wasm.js`.
 */
export async function loadSqlJs(options = {}) {
  return importWithVendorFallback(
    'sql.js',
    (vendorDir) => path.join(vendorDir, 'sql.js', 'dist', 'sql-wasm.js'),
    extractSqlInitializer,
    options,
  )
}

/**
 * Load `PDFiumLibrary` from `@hyzyla/pdfium`.
 * Prefers standard ESM `import('@hyzyla/pdfium')` and falls back to `<pkgRoot>/vendor/@hyzyla/pdfium`.
 */
export async function loadPdfium(options = {}) {
  return importWithVendorFallback('@hyzyla/pdfium', resolveVendorPdfiumEntry, extractPdfiumLibrary, options)
}
