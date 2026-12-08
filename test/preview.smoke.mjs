// Preview classification is pure, so the rules are tested without a DOM.
import { readFileSync } from 'node:fs'
import { mkdtemp, open, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  classifyPreview,
  extensionOf,
  textReadLimit,
  IMAGE_LIMIT,
  OFFICE_LIMIT,
  PDF_LIMIT,
  TEXT_LIMIT,
} from '../lib/preview.js'
import { officeError, officeToPdf, renderOfficePreview } from '../lib/office.js'
import { createPreviewPanel } from '../src/preview/panel.js'
import { parseMarkdown } from '../src/markdown/pipeline.js'
import { renderTree } from '../src/markdown/render.js'

let passed = 0
const failures = []
function check(name, condition, detail) {
  if (condition) {
    passed += 1
    return
  }
  failures.push(name + (detail === undefined ? '' : ' — ' + JSON.stringify(detail)))
}

check('ext-basic', extensionOf('a/b/notes.md') === 'md', extensionOf('a/b/notes.md'))
check('ext-none', extensionOf('README') === '', extensionOf('README'))
check('ext-dotfile', extensionOf('.gitignore') === '', extensionOf('.gitignore'))
check('ext-upper', extensionOf('PICTURE.PNG') === 'png')

check('text-md', classifyPreview({ name: 'notes.md', size: 1024 }).kind === 'text')
check('text-code', classifyPreview({ name: 'main.rs', size: 2048 }).kind === 'text')
check('text-noext', classifyPreview({ name: 'README', size: 10 }).kind === 'text')
check('image', classifyPreview({ name: 'photo.jpg', size: 4096 }).kind === 'image')
check('image-svg', classifyPreview({ name: 'icon.svg', size: 512 }).kind === 'image')
check('unsupported', classifyPreview({ name: 'app.exe', size: 1024 }).kind === 'unsupported')
check('dir', classifyPreview({ dir: true, name: 'src' }).kind === 'dir')
check('pdf-pending', classifyPreview({ name: 'doc.pdf', size: 1024 }).kind === 'pdf')
check('office-docx', classifyPreview({ name: 'a.docx', size: 1024 }).kind === 'office')
check('office-pptx', classifyPreview({ name: 'b.pptx', size: 1024 }).kind === 'office')
check('office-xlsx', classifyPreview({ name: 'c.xlsx', size: 1024 }).kind === 'office')
check('office-legacy-doc', classifyPreview({ name: 'd.doc', size: 1024 }).kind === 'office')
check('office-too-big', classifyPreview({ name: 'e.docx', size: 65 * 1024 * 1024 }).kind === 'unsupported')

check('image-too-big', classifyPreview({ name: 'huge.png', size: 65 * 1024 * 1024 }).kind === 'unsupported')
check('pdf-too-big-still-pdf', classifyPreview({ name: 'huge.pdf', size: 65 * 1024 * 1024 }).kind === 'pdf')
check('pdf-too-big-note', (classifyPreview({ name: 'huge.pdf', size: 65 * 1024 * 1024 }).reason || '').length > 0)

// Boundaries sit exactly on the exported limits, so the pane, the thumbnailer and
// the Office converter cannot advertise different ceilings. A file of exactly the
// limit is still previewable; one byte more is refused by its own branch.
check('office-at-limit', classifyPreview({ name: 'big.docx', size: OFFICE_LIMIT }).kind === 'office')
{
  const over = classifyPreview({ name: 'big.docx', size: OFFICE_LIMIT + 1 })
  check('office-over-limit', over.kind === 'unsupported', over)
  check('office-over-limit-note', /64MB/.test(over.reason || ''), over)
}
check('image-at-limit', classifyPreview({ name: 'big.png', size: IMAGE_LIMIT }).kind === 'image')
{
  const over = classifyPreview({ name: 'big.png', size: IMAGE_LIMIT + 1 })
  check('image-over-limit', over.kind === 'unsupported', over)
  check('image-over-limit-note', /64MB/.test(over.reason || ''), over)
}
{
  const at = classifyPreview({ name: 'big.pdf', size: PDF_LIMIT })
  check('pdf-at-limit', at.kind === 'pdf' && !at.oversized && !at.reason, at)
  const over = classifyPreview({ name: 'big.pdf', size: PDF_LIMIT + 1 })
  check('pdf-over-limit-flag', over.kind === 'pdf' && over.oversized === true, over)
  check('pdf-over-limit-note', (over.reason || '').length > 0, over)
}

// Single source of truth: lib/preview.js owns the byte limits. The two consumers
// must import them; a copied 64MB literal would silently fork the size policy and
// no runtime input can prove its absence, so the modules are read directly.
const officeSource = readFileSync(new URL('../lib/office.js', import.meta.url), 'utf8')
const thumbsSource = readFileSync(new URL('../lib/thumbs.js', import.meta.url), 'utf8')
check('office-limit-imported', /import\s*\{[^}]*\bOFFICE_LIMIT\b[^}]*\}\s*from\s*'\.\/preview\.js'/.test(officeSource))
check('office-limit-not-copied', !/64\s*\*\s*1024\s*\*\s*1024/.test(officeSource))
check('image-limit-imported', /import\s*\{[^}]*\bIMAGE_LIMIT\b[^}]*\}\s*from\s*'\.\/preview\.js'/.test(thumbsSource))
check('image-limit-not-copied', !/64\s*\*\s*1024\s*\*\s*1024/.test(thumbsSource))

// The Office converter must refuse at the same boundary the pane advertises. The
// size guard runs before the engine loads, so a sparse file one byte over the
// limit is answered without LibreOffice (and without writing the scratch copy).
{
  const work = await mkdtemp(path.join(os.tmpdir(), 'fm-preview-limit-'))
  try {
    const file = path.join(work, 'oversized.docx')
    const handle = await open(file, 'w')
    await handle.truncate(OFFICE_LIMIT + 1)
    await handle.close()

    const verdict = classifyPreview({ name: 'oversized.docx', size: OFFICE_LIMIT + 1 })
    const converted = await officeToPdf(file)
    check(
      'office refuses the same size as the pane',
      verdict.kind === 'unsupported' && converted.ok === false && /64MB/.test(converted.reason || ''),
      { verdict, converted },
    )
    const rendered = await renderOfficePreview(file)
    check(
      'office pane refuses the same size as the pane',
      rendered === null && /64MB/.test(officeError() || ''),
      officeError(),
    )
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}

{
  const big = classifyPreview({ name: 'big.log', size: TEXT_LIMIT + 1 })
  check('text-over-limit-still-text', big.kind === 'text', big)
  check('text-over-limit-note', typeof big.reason === 'string' && big.reason.length > 0, big)
}

check('read-limit-small', textReadLimit(100) === 100)
check('read-limit-clamped', textReadLimit(TEXT_LIMIT * 2) === TEXT_LIMIT)

// PreviewPanel in-preview Markdown link navigation + floating top-left nav pill
{
  const h = (type, props, ...children) => ({
    type,
    props: props || {},
    children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
  })
  const findNode = (tree, pred) => {
    if (!tree || typeof tree !== 'object') return null
    if (pred(tree)) return tree
    for (const child of Array.isArray(tree.children) ? tree.children : []) {
      const hit = findNode(child, pred)
      if (hit) return hit
    }
    return null
  }
  const createStubReact = () => {
    const slots = []
    let cursor = 0
    return {
      reset() {
        cursor = 0
      },
      useState(init) {
        const idx = cursor++
        if (!(idx in slots)) slots[idx] = typeof init === 'function' ? init() : init
        return [
          slots[idx],
          (v) => {
            slots[idx] = typeof v === 'function' ? v(slots[idx]) : v
          },
        ]
      },
      useRef(init) {
        const idx = cursor++
        if (!(idx in slots)) slots[idx] = { current: init === undefined ? null : init }
        return slots[idx]
      },
    }
  }
  const stubReact = createStubReact()
  const previewCalls = []
  const stepCalls = []
  const previewPanel = createPreviewPanel({
    h,
    React: stubReact,
    getState: () => ({ info: { preview: true }, settings: { preview: { rawPdf: false } } }),
    previewActions: {
      togglePdfViewer: async () => {},
      toggleRawPdfDefault: async () => {},
      toggleOfficeViewer: async () => {},
    },
    markdownProvider: {
      renderMarkdown: (text, opts) => renderTree(parseMarkdown(text), h, opts || {}),
      renderCode: () => null,
    },
    patchWindow: () => {},
    onPreviewFile: (winId, targetPath) => {
      previewCalls.push({ winId, targetPath })
    },
    onStepHistory: (winId, delta) => {
      stepCalls.push({ winId, delta })
    },
  })

  // 1) Single-entry history: nav pill is NOT rendered; clicking relative link resolves against preview file dir
  stubReact.reset()
  const singleTree = {
    children: previewPanel.PreviewPanel({
      win: {
        id: 'w1',
        path: 'D:\\workspace',
        previewOn: true,
        previewPath: 'D:\\workspace\\docs\\wiki\\Home.md',
        previewHistory: ['D:\\workspace\\docs\\wiki\\Home.md'],
        previewHistoryIndex: 0,
        previewData: {
          kind: 'text',
          name: 'Home.md',
          text: '查看 [踩坑](../dev/pitfalls.md) 与 [外链](https://example.com)',
        },
      },
    }),
  }
  check(
    'nav-pill-hidden-when-no-history',
    !findNode(singleTree, (n) => n.props && n.props.className === 'fm-preview-nav-float'),
  )
  const relLink = findNode(singleTree, (n) => n.type === 'a' && n.props['data-file-path'] === '../dev/pitfalls.md')
  check('preview-md-renders-local-file-link', Boolean(relLink))
  let prevented = false
  relLink.props.onClick({
    preventDefault() {
      prevented = true
    },
  })
  check('preview-md-link-prevents-default', prevented === true)
  check(
    'preview-md-link-resolves-relative-to-preview-file-dir',
    previewCalls.length === 1 &&
      previewCalls[0].winId === 'w1' &&
      previewCalls[0].targetPath === 'D:\\workspace\\docs\\dev\\pitfalls.md',
    previewCalls,
  )

  // 2) Only back available: renders ONLY back button (no forward button, no divider) with filename tooltip
  const backReact = createStubReact()
  const backPanel = createPreviewPanel({
    h,
    React: backReact,
    getState: () => ({ info: { preview: true }, settings: { preview: { rawPdf: false } } }),
    previewActions: {
      togglePdfViewer: async () => {},
      toggleRawPdfDefault: async () => {},
      toggleOfficeViewer: async () => {},
    },
    markdownProvider: { renderMarkdown: () => [], renderCode: () => null },
    patchWindow: () => {},
    onPreviewFile: () => {},
    onStepHistory: (winId, delta) => stepCalls.push({ winId, delta }),
  })
  const backWin = {
    id: 'w1',
    path: 'D:\\workspace',
    previewOn: true,
    previewPath: 'D:\\workspace\\docs\\dev\\pitfalls.md',
    previewHistory: ['D:\\workspace\\docs\\wiki\\Home.md', 'D:\\workspace\\docs\\dev\\pitfalls.md'],
    previewHistoryIndex: 1,
    previewData: null,
    previewError: '目录不支持预览',
  }
  backReact.reset()
  const backTree = { children: backPanel.PreviewPanel({ win: backWin }) }
  const navFloat = findNode(backTree, (n) => n.props && n.props.className === 'fm-preview-nav-float')
  const backBtn = findNode(backTree, (n) => n.props && n.props['data-preview-nav'] === 'back')
  const fwdBtnMissing = findNode(backTree, (n) => n.props && n.props['data-preview-nav'] === 'forward')
  check('nav-pill-starts-invisible-until-near', Boolean(navFloat) && navFloat.props['data-visible'] === '0')
  check(
    'nav-pill-renders-only-back-when-at-tip',
    Boolean(backBtn) && !fwdBtnMissing && backBtn.props.title === '返回：Home.md',
  )

  // Moving pointer into 120x56 top-left proximity zone reveals pill; moving away hides it
  const stageNode = findNode(backTree, (n) => n.props && n.props.className === 'fm-preview-stage')
  stageNode.props.onPointerMove({
    clientX: 40,
    clientY: 20,
    currentTarget: { getBoundingClientRect: () => ({ left: 0, top: 0 }) },
  })
  backReact.reset()
  const visibleTree = { children: backPanel.PreviewPanel({ win: backWin }) }
  check(
    'nav-pill-visible-when-pointer-near-top-left',
    findNode(visibleTree, (n) => n.props && n.props.className === 'fm-preview-nav-float').props['data-visible'] === '1',
  )
  findNode(visibleTree, (n) => n.props && n.props.className === 'fm-preview-stage').props.onPointerMove({
    clientX: 220,
    clientY: 160,
    currentTarget: { getBoundingClientRect: () => ({ left: 0, top: 0 }) },
  })
  backReact.reset()
  const hiddenAgain = { children: backPanel.PreviewPanel({ win: backWin }) }
  check(
    'nav-pill-hides-when-pointer-leaves-hotspot',
    findNode(hiddenAgain, (n) => n.props && n.props.className === 'fm-preview-nav-float').props['data-visible'] === '0',
  )

  // 3) Mid-history: renders both back & forward with tooltips and invokes onStepHistory
  backReact.reset()
  const midTree = {
    children: backPanel.PreviewPanel({
      win: {
        id: 'w1',
        path: 'D:\\workspace',
        previewOn: true,
        previewPath: 'D:\\workspace\\B.md',
        previewHistory: ['D:\\workspace\\A.md', 'D:\\workspace\\B.md', 'D:\\workspace\\C.md'],
        previewHistoryIndex: 1,
        previewData: { kind: 'text', name: 'B.md', text: 'hello' },
      },
    }),
  }
  const midBack = findNode(midTree, (n) => n.props && n.props['data-preview-nav'] === 'back')
  const midFwd = findNode(midTree, (n) => n.props && n.props['data-preview-nav'] === 'forward')
  check(
    'nav-pill-renders-both-arrows-with-tooltips',
    Boolean(midBack) && Boolean(midFwd) && midBack.props.title === '返回：A.md' && midFwd.props.title === '前进：C.md',
  )
  midBack.props.onClick({ stopPropagation() {} })
  midFwd.props.onClick({ stopPropagation() {} })
  check(
    'nav-pill-clicks-step-history-back-and-forward',
    stepCalls.length === 2 && stepCalls[0].delta === -1 && stepCalls[1].delta === 1,
    stepCalls,
  )

  // 4) With onLocateInFiles wired: locate button appears in the middle slot even with single-entry history
  const locateReact = createStubReact()
  const locateCalls = []
  const locatePanel = createPreviewPanel({
    h,
    React: locateReact,
    getState: () => ({ info: { preview: true }, settings: { preview: { rawPdf: false } } }),
    previewActions: {
      togglePdfViewer: async () => {},
      toggleRawPdfDefault: async () => {},
      toggleOfficeViewer: async () => {},
    },
    markdownProvider: { renderMarkdown: () => [], renderCode: () => null },
    patchWindow: () => {},
    onStepHistory: (winId, delta) => stepCalls.push({ winId, delta }),
    onLocateInFiles: (winId, targetPath) => locateCalls.push({ winId, targetPath }),
  })
  locateReact.reset()
  const locateMidTree = {
    children: locatePanel.PreviewPanel({
      win: {
        id: 'w1',
        path: 'D:\\workspace',
        previewOn: true,
        previewPath: 'D:\\workspace\\B.md',
        previewHistory: ['D:\\workspace\\A.md', 'D:\\workspace\\B.md', 'D:\\workspace\\C.md'],
        previewHistoryIndex: 1,
        previewData: { kind: 'text', name: 'B.md', text: 'hello' },
      },
    }),
  }
  const pillNode = findNode(locateMidTree, (n) => n.props && n.props.className === 'fm-preview-nav-pill')
  const pillBtns = (pillNode ? pillNode.children : []).filter((n) => n && n.type === 'button')
  check(
    'nav-pill-locate-placed-between-back-and-forward',
    pillBtns.length === 3 &&
      pillBtns[0].props['data-preview-nav'] === 'back' &&
      pillBtns[1].props['data-preview-nav'] === 'locate' &&
      pillBtns[2].props['data-preview-nav'] === 'forward',
    pillBtns.map((b) => b && b.props && b.props['data-preview-nav']),
  )
  pillBtns[1].props.onClick({ stopPropagation() {} })
  check(
    'nav-pill-locate-invokes-callback',
    locateCalls.length === 1 && locateCalls[0].winId === 'w1' && locateCalls[0].targetPath === 'D:\\workspace\\B.md',
    locateCalls,
  )
}

if (failures.length > 0) {
  console.error('preview smoke: ' + failures.length + ' failed')
  for (const failure of failures) console.error('  FAIL ' + failure)
  process.exit(1)
}
console.log('preview smoke: ' + passed + ' checks passed')
