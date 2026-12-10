// Unified macOS monochrome linear SVG chrome icon builders (Layer 1).
// Pure functions only: zero DOM access, zero module-level mutable state.

const EXT_CATEGORY = Object.freeze({
  png: 'images',
  jpg: 'images',
  jpeg: 'images',
  gif: 'images',
  webp: 'images',
  svg: 'images',
  bmp: 'images',
  ico: 'images',
  avif: 'images',
  heic: 'images',
  tif: 'images',
  tiff: 'images',
  pdf: 'documents',
  doc: 'documents',
  docx: 'documents',
  xls: 'documents',
  xlsx: 'documents',
  ppt: 'documents',
  pptx: 'documents',
  txt: 'documents',
  md: 'documents',
  rtf: 'documents',
  csv: 'documents',
  epub: 'documents',
  js: 'code',
  mjs: 'code',
  cjs: 'code',
  ts: 'code',
  tsx: 'code',
  jsx: 'code',
  py: 'code',
  go: 'code',
  rs: 'code',
  java: 'code',
  c: 'code',
  cpp: 'code',
  h: 'code',
  cs: 'code',
  rb: 'code',
  php: 'code',
  sh: 'code',
  ps1: 'code',
  json: 'code',
  yml: 'code',
  yaml: 'code',
  toml: 'code',
  xml: 'code',
  html: 'code',
  css: 'code',
  scss: 'code',
  sql: 'code',
  mp4: 'media',
  mkv: 'media',
  mov: 'media',
  avi: 'media',
  webm: 'media',
  mp3: 'media',
  wav: 'media',
  flac: 'media',
  m4a: 'media',
  ogg: 'media',
  aac: 'media',
  zip: 'archives',
  rar: 'archives',
  '7z': 'archives',
  tar: 'archives',
  gz: 'archives',
  tgz: 'archives',
  bz2: 'archives',
  xz: 'archives',
})

function svgBase(size, extra) {
  return Object.assign(
    {
      width: size,
      height: size,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.85,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
      style: { flex: '0 0 auto', display: 'inline-block' },
    },
    extra || null,
  )
}

/** Classify a filename into a lightweight icon category. */
export function fileCategoryForName(name) {
  const text = String(name || '')
  const dot = text.lastIndexOf('.')
  if (dot <= 0 || dot === text.length - 1) return 'other'
  const ext = text.slice(dot + 1).toLowerCase()
  return EXT_CATEGORY[ext] || 'other'
}

/** Official DeepSeek / DSH whale logo mark (monochrome currentColor, viewBox 0 0 24 24). */
const DSH_WHALE_PATH =
  'M23.748 4.482c-.254-.124-.364.113-.512.234-.051.039-.094.09-.137.136-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.156-.708-.311-.955-.65-.172-.241-.219-.51-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.093.172.187.129.323-.082.28-.18.552-.266.833-.055.179-.137.217-.329.14a5.526 5.526 0 01-1.736-1.18c-.857-.828-1.631-1.742-2.597-2.458a11.365 11.365 0 00-.689-.471c-.985-.957.13-1.743.388-1.836.27-.098.093-.432-.779-.428-.872.004-1.67.295-2.687.684a3.055 3.055 0 01-.465.137 9.597 9.597 0 00-2.883-.102c-1.885.21-3.39 1.102-4.497 2.623C.082 8.606-.231 10.684.152 12.85c.403 2.284 1.569 4.175 3.36 5.653 1.858 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.133-.284 4.994-1.86.47.234.962.327 1.78.397.63.059 1.236-.03 1.705-.128.735-.156.684-.837.419-.961-2.155-1.004-1.682-.595-2.113-.926 1.096-1.296 2.746-2.642 3.392-7.003.05-.347.007-.565 0-.845-.004-.17.035-.237.23-.256a4.173 4.173 0 001.545-.475c1.396-.763 1.96-2.015 2.093-3.517.02-.23-.004-.467-.247-.588zM11.581 18c-2.089-1.642-3.102-2.183-3.52-2.16-.392.024-.321.471-.235.763.09.288.207.486.371.739.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.167-1.361-.802-2.5-1.86-3.301-3.307-.774-1.393-1.224-2.887-1.298-4.482-.02-.386.093-.522.477-.592a4.696 4.696 0 011.529-.039c2.132.312 3.946 1.265 5.468 2.774.868.86 1.525 1.887 2.202 2.891.72 1.066 1.494 2.082 2.48 2.914.348.292.625.514.891.677-.802.09-2.14.11-3.054-.614zm1-6.44a.306.306 0 01.415-.287.302.302 0 01.2.288.306.306 0 01-.31.307.303.303 0 01-.304-.308zm3.11 1.596c-.2.081-.399.151-.59.16a1.245 1.245 0 01-.798-.254c-.274-.23-.47-.358-.552-.758a1.73 1.73 0 01.016-.588c.07-.327-.008-.537-.239-.727-.187-.156-.426-.199-.688-.199a.559.559 0 01-.254-.078c-.11-.054-.2-.19-.114-.358.028-.054.16-.186.192-.21.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.391.451.462.576.685.914.176.265.336.537.445.848.067.195-.019.354-.25.452z'

export function brandLogoSvg(h, opts = {}) {
  const size = opts.size || 17
  return h(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 24 24',
      fill: 'currentColor',
      fillRule: 'evenodd',
      'aria-hidden': 'true',
      className: 'fm-chrome-svg fm-dsh-whale-svg',
      style: { flex: '0 0 auto', display: 'inline-block' },
    },
    h('path', { d: DSH_WHALE_PATH }),
  )
}

/** Empty vs full monochrome linear Trash icon — explicitly NO count badge. */
export function trashSvg(h, opts = {}) {
  const full = Boolean(opts && opts.full)
  const size = (opts && opts.size) || 14
  return h(
    'svg',
    svgBase(size, {
      className: 'fm-chrome-svg fm-trash-svg',
      'data-fm-trash-state': full ? 'full' : 'empty',
    }),
    h('polyline', { points: '3 6 5 6 21 6' }),
    h('path', { d: 'M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2' }),
    h('path', { d: 'M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6' }),
    full ? h('path', { d: 'M9 11l1.2 6M15 11l-1.2 6M12 10v7' }) : null,
  )
}

export function driveSvg(h, opts = {}) {
  const size = (opts && opts.size) || 14
  return h(
    'svg',
    svgBase(size, { className: 'fm-chrome-svg' }),
    h('rect', { x: 3, y: 6, width: 18, height: 12, rx: 2.5 }),
    h('circle', { cx: 7.5, cy: 12, r: 1.1, fill: 'currentColor', stroke: 'none' }),
    h('line', { x1: 12, y1: 12, x2: 17, y2: 12 }),
  )
}

export function networkDriveSvg(h, opts = {}) {
  const size = (opts && opts.size) || 14
  return h(
    'svg',
    svgBase(size, { className: 'fm-chrome-svg' }),
    h('rect', { x: 3, y: 4, width: 18, height: 10, rx: 2.2 }),
    h('circle', { cx: 7.2, cy: 9, r: 1.05, fill: 'currentColor', stroke: 'none' }),
    h('line', { x1: 12, y1: 14, x2: 12, y2: 19 }),
    h('line', { x1: 4, y1: 19, x2: 20, y2: 19 }),
    h('circle', { cx: 12, cy: 19, r: 1.6, fill: 'currentColor', stroke: 'none' }),
  )
}

export function removableDriveSvg(h, opts = {}) {
  const size = (opts && opts.size) || 14
  return h(
    'svg',
    svgBase(size, { className: 'fm-chrome-svg' }),
    h('rect', { x: 6, y: 3, width: 12, height: 18, rx: 2.2 }),
    h('line', { x1: 10, y1: 7.5, x2: 10, y2: 10.5 }),
    h('line', { x1: 14, y1: 7.5, x2: 14, y2: 10.5 }),
    h('line', { x1: 9, y1: 16, x2: 15, y2: 16 }),
  )
}

export function folderMiniSvg(h, opts = {}) {
  const size = (opts && opts.size) || 13
  const accent = Boolean(opts && opts.accent)
  return h(
    'svg',
    svgBase(size, {
      className: 'fm-chrome-svg',
      stroke: accent ? '#58a6ff' : 'currentColor',
    }),
    h('path', {
      d: 'M3 6.5A1.5 1.5 0 0 1 4.5 5h4.2l1.6 2h7.2A1.5 1.5 0 0 1 19 8.5v9A1.5 1.5 0 0 1 17.5 19h-13A1.5 1.5 0 0 1 3 17.5z',
    }),
  )
}

export function controlCenterSvg(h, opts = {}) {
  const size = (opts && opts.size) || 14
  return h(
    'svg',
    svgBase(size, { className: 'fm-chrome-svg' }),
    h('rect', { x: 2.5, y: 4.5, width: 19, height: 6.2, rx: 3.1 }),
    h('circle', { cx: 15.6, cy: 7.6, r: 1.6, fill: 'currentColor', stroke: 'none' }),
    h('rect', { x: 2.5, y: 13.3, width: 19, height: 6.2, rx: 3.1 }),
    h('circle', { cx: 8.4, cy: 16.4, r: 1.6, fill: 'currentColor', stroke: 'none' }),
  )
}

export function workspaceManagerSvg(h, opts = {}) {
  const size = (opts && opts.size) || 13
  return h(
    'svg',
    svgBase(size, { className: 'fm-chrome-svg' }),
    h('rect', { x: 3, y: 4, width: 7, height: 7, rx: 1.6 }),
    h('rect', { x: 14, y: 4, width: 7, height: 7, rx: 1.6 }),
    h('rect', { x: 3, y: 13, width: 18, height: 7, rx: 1.6 }),
  )
}

export function windowMinimizeSvg(h, opts = {}) {
  const size = (opts && opts.size) || 12
  return h(
    'svg',
    svgBase(size, { className: 'fm-chrome-svg', strokeWidth: 2 }),
    h('line', { x1: 5, y1: 12, x2: 19, y2: 12 }),
  )
}

export function windowMaximizeSvg(h, opts = {}) {
  const size = (opts && opts.size) || 11
  return h(
    'svg',
    svgBase(size, { className: 'fm-chrome-svg', strokeWidth: 2 }),
    h('rect', { x: 4, y: 4, width: 16, height: 16, rx: 2 }),
  )
}

export function windowRestoreSvg(h, opts = {}) {
  const size = (opts && opts.size) || 11
  return h(
    'svg',
    svgBase(size, { className: 'fm-chrome-svg', strokeWidth: 1.9 }),
    h('rect', { x: 4, y: 7, width: 13, height: 13, rx: 2 }),
    h('path', { d: 'M8 7V5a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-2' }),
  )
}

export function windowCloseSvg(h, opts = {}) {
  const size = (opts && opts.size) || 12
  return h(
    'svg',
    svgBase(size, { className: 'fm-chrome-svg', strokeWidth: 2 }),
    h('line', { x1: 17, y1: 7, x2: 7, y2: 17 }),
    h('line', { x1: 7, y1: 7, x2: 17, y2: 17 }),
  )
}

export function exitDesktopSvg(h, opts = {}) {
  const size = (opts && opts.size) || 13
  return h(
    'svg',
    svgBase(size, { className: 'fm-chrome-svg', strokeWidth: 2 }),
    h('path', { d: 'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4' }),
    h('polyline', { points: '16 17 21 12 16 7' }),
    h('line', { x1: 21, y1: 12, x2: 9, y2: 12 }),
  )
}

export function chatMiniSvg(h, opts = {}) {
  const size = (opts && opts.size) || 14
  return h(
    'svg',
    svgBase(size, { className: 'fm-chrome-svg' }),
    h('path', { d: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z' }),
  )
}

export function fileTypeMiniSvg(h, category = 'other', size = 15) {
  const props = svgBase(size, { className: 'fm-chrome-svg', strokeWidth: 1.75 })
  if (category === 'images') {
    return h(
      'svg',
      props,
      h('rect', { x: 3, y: 3, width: 18, height: 18, rx: 3 }),
      h('circle', { cx: 8.5, cy: 8.5, r: 1.5 }),
      h('path', { d: 'M21 15l-5-5L5 21' }),
    )
  }
  if (category === 'code') {
    return h('svg', props, h('polyline', { points: '16 18 22 12 16 6' }), h('polyline', { points: '8 6 2 12 8 18' }))
  }
  if (category === 'media') {
    return h(
      'svg',
      props,
      h('rect', { x: 3, y: 4, width: 18, height: 16, rx: 2.5 }),
      h('polygon', { points: '10 9 16 12 10 15 10 9', fill: 'currentColor', stroke: 'none' }),
    )
  }
  if (category === 'archives') {
    return h(
      'svg',
      props,
      h('path', { d: 'M21 8v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8' }),
      h('path', { d: 'M1 3h22v5H1z' }),
      h('path', { d: 'M10 12h4' }),
    )
  }
  return h(
    'svg',
    props,
    h('path', { d: 'M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z' }),
    h('polyline', { points: '14 2 14 8 20 8' }),
    h('line', { x1: 8, y1: 13, x2: 16, y2: 13 }),
    h('line', { x1: 8, y1: 17, x2: 13, y2: 17 }),
  )
}

export function stackChevronSvg(h, opts = {}) {
  const size = (opts && opts.size) || 14
  return h(
    'svg',
    svgBase(size, { className: 'fm-chrome-svg', strokeWidth: 2 }),
    h('polyline', { points: '15 18 9 12 15 6' }),
  )
}

function trafficSvgBase(extra) {
  return Object.assign(
    {
      width: 7,
      height: 7,
      viewBox: '0 0 10 10',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.75,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
      className: 'fm-tl-glyph',
    },
    extra || null,
  )
}

/** macOS top-left red traffic-light close glyph (×). */
export function trafficCloseSvg(h) {
  return h('svg', trafficSvgBase(), h('path', { d: 'M2.3 2.3l5.4 5.4M7.7 2.3l-5.4 5.4' }))
}

/** macOS top-left yellow traffic-light minimize glyph (−). */
export function trafficMinimizeSvg(h) {
  return h('svg', trafficSvgBase(), h('line', { x1: 2, y1: 5, x2: 8, y2: 5 }))
}

/** macOS top-left green traffic-light maximize / restore glyph. */
export function trafficMaximizeSvg(h, restored = false) {
  if (restored) {
    return h(
      'svg',
      trafficSvgBase({ strokeWidth: 1.55 }),
      h('polyline', { points: '5.6 1.8 5.6 4.4 8.2 4.4' }),
      h('polyline', { points: '4.4 8.2 4.4 5.6 1.8 5.6' }),
    )
  }
  return h(
    'svg',
    trafficSvgBase({ strokeWidth: 1.55 }),
    h('polyline', { points: '2.2 5.4 2.2 2.2 5.4 2.2' }),
    h('polyline', { points: '7.8 4.6 7.8 7.8 4.6 7.8' }),
    h('line', { x1: 2.4, y1: 2.4, x2: 7.6, y2: 7.6 }),
  )
}

/** Monochrome sparkle icon for the collapsed narrow-width AI model/effort/permission button. */
export function aiModelCompactSvg(h, opts = {}) {
  const size = (opts && opts.size) || 13
  return h(
    'svg',
    svgBase(size, { className: 'fm-chrome-svg fm-head-model-svg', strokeWidth: 1.85 }),
    h('path', { d: 'M12 3l1.9 4.6L18.5 9.5l-4.6 1.9L12 16l-1.9-4.6L5.5 9.5l4.6-1.9z' }),
    h('path', { d: 'M5.2 16.8l.8 1.9 1.9.8-1.9.8-.8 1.9-.8-1.9-1.9-.8 1.9-.8z' }),
  )
}

/** Monochrome 12px info-circle `(i)` icon shared by phase chapter headers, timeline & rationale overlay. */
export function infoCircleSvg(h, size = 12) {
  return h(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: 1.45,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
    },
    h('circle', { cx: 8, cy: 8, r: 6 }),
    h('path', { d: 'M8 7.3v3.5M8 5.1h.01' }),
  )
}

/** Monochrome SF-style list view icon (replaces crude Unicode ☰). */
export function listViewSvg(h, opts = {}) {
  const size = (opts && opts.size) || 12
  return h(
    'svg',
    svgBase(size, { className: 'fm-chrome-svg', strokeWidth: 1.9 }),
    h('line', { x1: 8, y1: 6, x2: 20, y2: 6 }),
    h('line', { x1: 8, y1: 12, x2: 20, y2: 12 }),
    h('line', { x1: 8, y1: 18, x2: 20, y2: 18 }),
    h('circle', { cx: 4, cy: 6, r: 1, fill: 'currentColor', stroke: 'none' }),
    h('circle', { cx: 4, cy: 12, r: 1, fill: 'currentColor', stroke: 'none' }),
    h('circle', { cx: 4, cy: 18, r: 1, fill: 'currentColor', stroke: 'none' }),
  )
}

/** Monochrome SF-style 2x2 grid / layout arrange icon (replaces crude Unicode ⊞). */
export function gridViewSvg(h, opts = {}) {
  const size = (opts && opts.size) || 12
  return h(
    'svg',
    svgBase(size, { className: 'fm-chrome-svg', strokeWidth: 1.85 }),
    h('rect', { x: 3.5, y: 3.5, width: 6.5, height: 6.5, rx: 1.4 }),
    h('rect', { x: 14, y: 3.5, width: 6.5, height: 6.5, rx: 1.4 }),
    h('rect', { x: 3.5, y: 14, width: 6.5, height: 6.5, rx: 1.4 }),
    h('rect', { x: 14, y: 14, width: 6.5, height: 6.5, rx: 1.4 }),
  )
}

/** Monochrome SF-style settings gear icon (replaces color emoji ⚙️). */
export function settingsGearSvg(h, opts = {}) {
  const size = (opts && opts.size) || 14
  return h(
    'svg',
    svgBase(size, { className: 'fm-chrome-svg', strokeWidth: 1.75 }),
    h('circle', { cx: 12, cy: 12, r: 3.2 }),
    h('path', {
      d: 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.08a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.08a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z',
    }),
  )
}

/** Monochrome SF-style editorial newspaper icon (replaces color emoji 🗞️). */
export function newspaperSvg(h, opts = {}) {
  const size = (opts && opts.size) || 14
  return h(
    'svg',
    svgBase(size, { className: 'fm-chrome-svg', strokeWidth: 1.75 }),
    h('path', {
      d: 'M4 5.5A1.5 1.5 0 0 1 5.5 4h11A1.5 1.5 0 0 1 18 5.5V19a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 4 19z',
    }),
    h('path', { d: 'M18 8h2a1 1 0 0 1 1 1v9.5a2 2 0 0 1-2 2h-2.5' }),
    h('line', { x1: 7.5, y1: 8.5, x2: 14.5, y2: 8.5 }),
    h('line', { x1: 7.5, y1: 12.5, x2: 14.5, y2: 12.5 }),
    h('line', { x1: 7.5, y1: 16.5, x2: 12, y2: 16.5 }),
  )
}

/** Monochrome SF-style evidence graph / DAG icon (replaces color emoji 🕸️). */
export function graphBoardSvg(h, opts = {}) {
  const size = (opts && opts.size) || 12
  return h(
    'svg',
    svgBase(size, { className: 'fm-chrome-svg', strokeWidth: 1.85 }),
    h('circle', { cx: 5.5, cy: 7, r: 2.3 }),
    h('circle', { cx: 5.5, cy: 17, r: 2.3 }),
    h('circle', { cx: 18.5, cy: 12, r: 2.5 }),
    h('path', { d: 'M7.8 7.8L16 11.1M7.8 16.2L16 12.9' }),
  )
}

/** Monochrome SF-style single focus card icon (replaces color emoji 📄). */
export function focusCardSvg(h, opts = {}) {
  const size = (opts && opts.size) || 12
  return h(
    'svg',
    svgBase(size, { className: 'fm-chrome-svg', strokeWidth: 1.85 }),
    h('rect', { x: 4, y: 3.5, width: 16, height: 17, rx: 2.2 }),
    h('line', { x1: 8, y1: 8.5, x2: 16, y2: 8.5 }),
    h('line', { x1: 8, y1: 12.5, x2: 16, y2: 12.5 }),
    h('line', { x1: 8, y1: 16.5, x2: 13, y2: 16.5 }),
  )
}

/** Monochrome SF-style audit flag icon (replaces color emoji 🚩). */
export function flagAuditSvg(h, opts = {}) {
  const size = (opts && opts.size) || 12
  return h(
    'svg',
    svgBase(size, { className: 'fm-chrome-svg', strokeWidth: 1.85 }),
    h('path', { d: 'M5 21V4' }),
    h('path', { d: 'M5 5h11.5l-2.2 4 2.2 4H5' }),
  )
}

/** Monochrome SF-style paperclip / source attachment icon (replaces color emoji 📎). */
export function paperclipSvg(h, opts = {}) {
  const size = (opts && opts.size) || 12
  return h(
    'svg',
    svgBase(size, { className: 'fm-chrome-svg', strokeWidth: 1.85 }),
    h('path', {
      d: 'M21.44 11.05l-8.49 8.49a5.5 5.5 0 0 1-7.78-7.78l8.49-8.49a3.5 3.5 0 0 1 4.95 4.95l-8.49 8.49a1.5 1.5 0 0 1-2.12-2.12l7.78-7.78',
    }),
  )
}

/** Monochrome SF-style history clock icon (replaces color emoji 📚). */
export function historyClockSvg(h, opts = {}) {
  const size = (opts && opts.size) || 12
  return h(
    'svg',
    svgBase(size, { className: 'fm-chrome-svg', strokeWidth: 1.85 }),
    h('path', { d: 'M3 12a9 9 0 1 0 3-6.7L3 8' }),
    h('polyline', { points: '3 3.5 3 8 7.5 8' }),
    h('polyline', { points: '12 7.5 12 12 15 13.8' }),
  )
}

/** Monochrome SF-style diagnostics pulse icon (replaces color emoji 🩺). */
export function diagnosticsPulseSvg(h, opts = {}) {
  const size = (opts && opts.size) || 12
  return h(
    'svg',
    svgBase(size, { className: 'fm-chrome-svg', strokeWidth: 1.85 }),
    h('polyline', { points: '2.5 12 6.5 12 9.5 5.5 14 18.5 17 12 21.5 12' }),
  )
}

/** Monochrome star icon for Origin evidence wall cards. */
export function originStarSvg(h, opts = {}) {
  const size = (opts && opts.size) || 13
  return h(
    'svg',
    svgBase(size, { className: 'fm-chrome-svg', strokeWidth: 1.85 }),
    h('polygon', {
      points: '12 2.6 14.9 8.5 21.4 9.4 16.7 14 17.8 20.5 12 17.4 6.2 20.5 7.3 14 2.6 9.4 9.1 8.5 12 2.6',
      fill: 'currentColor',
      stroke: 'none',
    }),
  )
}

/** Monochrome document icon for verified Local Evidence cards. */
export function evidenceDocSvg(h, opts = {}) {
  const size = (opts && opts.size) || 13
  return h(
    'svg',
    svgBase(size, { className: 'fm-chrome-svg', strokeWidth: 1.85 }),
    h('path', { d: 'M14 2.8H6.5A2 2 0 0 0 4.5 4.8v14.4a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2V8.3z' }),
    h('polyline', { points: '14 2.8 14 8.3 19.5 8.3' }),
    h('line', { x1: 8.5, y1: 12.6, x2: 15.5, y2: 12.6 }),
    h('line', { x1: 8.5, y1: 16.4, x2: 13.2, y2: 16.4 }),
  )
}

/** Monochrome stacked layers icon for Prerequisite Concept cards. */
export function conceptLayersSvg(h, opts = {}) {
  const size = (opts && opts.size) || 13
  return h(
    'svg',
    svgBase(size, { className: 'fm-chrome-svg', strokeWidth: 1.85 }),
    h('polygon', { points: '12 3.2 21 7.8 12 12.4 3 7.8 12 3.2' }),
    h('polyline', { points: '3 12.4 12 17 21 12.4' }),
    h('polyline', { points: '3 16.8 12 21.4 21 16.8' }),
  )
}

/** Monochrome classical pillar / foundation icon for Assumption cards. */
export function assumptionPillarSvg(h, opts = {}) {
  const size = (opts && opts.size) || 13
  return h(
    'svg',
    svgBase(size, { className: 'fm-chrome-svg', strokeWidth: 1.85 }),
    h('polygon', { points: '12 3 3 7.5 21 7.5 12 3' }),
    h('line', { x1: 6.2, y1: 10.5, x2: 6.2, y2: 17.5 }),
    h('line', { x1: 12, y1: 10.5, x2: 12, y2: 17.5 }),
    h('line', { x1: 17.8, y1: 10.5, x2: 17.8, y2: 17.5 }),
    h('line', { x1: 3, y1: 20.5, x2: 21, y2: 20.5 }),
  )
}

/** Monochrome globe icon for Context / Background cards. */
export function contextGlobeSvg(h, opts = {}) {
  const size = (opts && opts.size) || 13
  return h(
    'svg',
    svgBase(size, { className: 'fm-chrome-svg', strokeWidth: 1.85 }),
    h('circle', { cx: 12, cy: 12, r: 9 }),
    h('line', { x1: 3, y1: 12, x2: 21, y2: 12 }),
    h('path', { d: 'M12 3a13.5 13.5 0 0 1 3.6 9 13.5 13.5 0 0 1-3.6 9 13.5 13.5 0 0 1-3.6-9A13.5 13.5 0 0 1 12 3z' }),
  )
}

/** Monochrome warning triangle icon for Audit Redline cards. */
export function auditTriangleSvg(h, opts = {}) {
  const size = (opts && opts.size) || 13
  return h(
    'svg',
    svgBase(size, { className: 'fm-chrome-svg', strokeWidth: 1.85 }),
    h('path', { d: 'M10.3 3.9L2.2 18a1.9 1.9 0 0 0 1.7 2.8h16.2a1.9 1.9 0 0 0 1.7-2.8L13.7 3.9a1.9 1.9 0 0 0-3.4 0z' }),
    h('line', { x1: 12, y1: 9.5, x2: 12, y2: 13.8 }),
    h('circle', { cx: 12, cy: 17, r: 0.9, fill: 'currentColor', stroke: 'none' }),
  )
}

/** Monochrome fit-to-view corner brackets icon for canvas HUD. */
export function fitViewSvg(h, opts = {}) {
  const size = (opts && opts.size) || 12
  return h(
    'svg',
    svgBase(size, { className: 'fm-chrome-svg', strokeWidth: 1.9 }),
    h('path', { d: 'M3.5 9V5.2A1.7 1.7 0 0 1 5.2 3.5H9' }),
    h('path', { d: 'M15 3.5h3.8a1.7 1.7 0 0 1 1.7 1.7V9' }),
    h('path', { d: 'M20.5 15v3.8a1.7 1.7 0 0 1-1.7 1.7H15' }),
    h('path', { d: 'M9 20.5H5.2a1.7 1.7 0 0 1-1.7-1.7V15' }),
  )
}

/** Monochrome dashed marquee selection rectangle icon for canvas HUD. */
export function marqueeSelectSvg(h, opts = {}) {
  const size = (opts && opts.size) || 12
  return h(
    'svg',
    svgBase(size, { className: 'fm-chrome-svg', strokeWidth: 1.9 }),
    h('rect', { x: 4, y: 4, width: 16, height: 16, rx: 2, strokeDasharray: '3.2 2.8' }),
  )
}

/** Monochrome grab / hand pan cursor icon for canvas HUD. */
export function handPanSvg(h, opts = {}) {
  const size = (opts && opts.size) || 12
  return h(
    'svg',
    svgBase(size, { className: 'fm-chrome-svg', strokeWidth: 1.85 }),
    h('path', { d: 'M18 11V6.5a1.5 1.5 0 0 0-3 0V10' }),
    h('path', { d: 'M15 10V4.8a1.5 1.5 0 0 0-3 0V10' }),
    h('path', { d: 'M12 10V5.8a1.5 1.5 0 0 0-3 0V13' }),
    h('path', {
      d: 'M9 12.2l-1.8-1.4a1.4 1.4 0 0 0-2 2l3.4 4.8A5 5 0 0 0 12.8 20H15a5 5 0 0 0 5-5v-4a1.5 1.5 0 0 0-3 0',
    }),
  )
}

/** Monochrome minimap window frame icon for canvas HUD / collapsed minimap toggle. */
export function minimapSvg(h, opts = {}) {
  const size = (opts && opts.size) || 12
  return h(
    'svg',
    svgBase(size, { className: 'fm-chrome-svg', strokeWidth: 1.85 }),
    h('rect', { x: 3, y: 4, width: 18, height: 16, rx: 2.2 }),
    h('rect', { x: 11.5, y: 11, width: 6.5, height: 5.5, rx: 1 }),
  )
}
