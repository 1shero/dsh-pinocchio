// Unit tests for Gazette ("专属报道") client UI:
// - Task 6: SVG infographics, GazettePitchModal sign-off desk (3x3 enums, full-read tree caps,
//           trackedPins, >4 supplement auto-split, 0-increment reprint) & client RPC + 32-entry LRU cache
import { strict as assert } from 'node:assert'

import { createStore } from '../src/ui/store.js'
import { createPrismClient } from '../src/prism/client.js'
import { createPrismCanvas } from '../src/prism/canvas.js'
import { createPrismProgressModal } from '../src/prism/progress-modal.js'
import { renderGazetteInfographic } from '../src/prism/lenses/gazette-infographics.js'
import { createGazettePitchModal } from '../src/prism/lenses/gazette-pitch-modal.js'
import { createGazetteClientLens } from '../src/prism/lenses/gazette.js'
import { GAZETTE_ARC_OPTIONS, GAZETTE_VOICE_OPTIONS, normalizeClientGazetteVoice } from '../src/prism/state.js'
import {
  createGazetteCodeBlock,
  isDropCapEligible,
  isLeadAccentEligible,
  normalizeStoryBlocks,
  renderEquationBlock,
  renderInlineRichText,
} from '../src/prism/lenses/gazette-rich.js'
import { buildSandboxWidgetSrcDoc, createGazetteSandboxWidget } from '../src/prism/lenses/gazette-widget.js'
import { createPreviewPanel } from '../src/preview/panel.js'
import { SHARED_CSS } from '../src/ui/styles.js'
import { buildSingleStoryWriterPrompt } from '../lib/prism-lenses/gazette-styles.js'

let checks = 0
function ok(label, cond) {
  checks += 1
  assert.ok(cond, label)
}
function eq(actual, expected, label) {
  checks += 1
  assert.deepEqual(actual, expected, label)
}

function createReactStub() {
  const stateMap = new Map()
  let activeKey = 'root'
  let slot = 0
  function h(type, props, ...children) {
    const flat = []
    const push = (item) => {
      if (item === null || item === undefined || item === false || item === true) return
      if (Array.isArray(item)) item.forEach(push)
      else flat.push(item)
    }
    children.forEach(push)
    return { type, props: props || {}, children: flat }
  }
  const React = {
    createElement: h,
    Fragment: 'fragment',
    useState(init) {
      const list = stateMap.get(activeKey) || []
      const idx = slot++
      if (idx >= list.length) list[idx] = typeof init === 'function' ? init() : init
      stateMap.set(activeKey, list)
      return [
        list[idx],
        (next) => {
          list[idx] = typeof next === 'function' ? next(list[idx]) : next
        },
      ]
    },
    useRef(init) {
      const list = stateMap.get(activeKey) || []
      const idx = slot++
      if (idx >= list.length) list[idx] = { current: init }
      stateMap.set(activeKey, list)
      return list[idx]
    },
    useEffect(fn) {
      if (typeof fn === 'function') fn()
    },
    useLayoutEffect() {},
    useMemo(fn) {
      return fn()
    },
  }
  function render(Component, props, key = 'root') {
    activeKey = key
    slot = 0
    const expand = (node) => {
      if (!node || typeof node !== 'object') return node
      if (Array.isArray(node)) return node.map(expand)
      if (typeof node.type === 'function') {
        const out = node.type(Object.assign({}, node.props, { children: node.children }))
        return expand(out)
      }
      return {
        type: node.type,
        props: node.props || {},
        children: (node.children || []).map(expand),
      }
    }
    return expand(h(Component, props))
  }
  function findNodes(node, pred, acc = []) {
    if (!node || typeof node !== 'object') return acc
    if (Array.isArray(node)) {
      node.forEach((n) => findNodes(n, pred, acc))
      return acc
    }
    if (pred(node)) acc.push(node)
    if (Array.isArray(node.children)) node.children.forEach((c) => findNodes(c, pred, acc))
    return acc
  }
  function textOf(node) {
    if (node == null || typeof node === 'boolean') return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(textOf).join('')
    return (node.children || []).map(textOf).join('')
  }
  return { React, h, render, findNodes, textOf }
}

const ui = createReactStub()

// 1. Deterministic SVG infographics & code-excerpt fallback
{
  const commitSvg = renderGazetteInfographic(ui.h, {
    chartKind: 'commit-pulse',
    git: {
      present: true,
      commits: [
        { hash: 'aaa111', date: '2026-12-01', added: 120, removed: 30 },
        { hash: 'bbb222', date: '2026-11-30', added: 40, removed: 10 },
      ],
    },
    caption: '近期提交节奏',
  })
  ok('commit-pulse renders deterministic <svg>', ui.findNodes(commitSvg, (n) => n.type === 'svg').length === 1)
  ok('commit-pulse includes caption text', ui.textOf(commitSvg).includes('近期提交节奏'))

  const emptyCommitSvg = renderGazetteInfographic(ui.h, { chartKind: 'commit-pulse', git: null })
  ok(
    'commit-pulse does not throw and renders <svg> on empty repo',
    ui.findNodes(emptyCommitSvg, (n) => n.type === 'svg').length === 1,
  )

  const diffSvg = renderGazetteInfographic(ui.h, {
    chartKind: 'diff-balance',
    git: {
      present: true,
      commits: [{ hash: 'aaa111', added: 240, removed: 80 }],
      workingChanges: [{ relPath: 'src/a.js', added: 10, removed: 5 }],
    },
  })
  ok(
    'diff-balance renders <svg> with +/- counts',
    ui.findNodes(diffSvg, (n) => n.type === 'svg').length === 1 && ui.textOf(diffSvg).includes('+250'),
  )

  const mixSvg = renderGazetteInfographic(ui.h, {
    chartKind: 'category-mix',
    spectrum: [
      { key: 'code', label: '代码', count: 12, color: '#60a5fa' },
      { key: 'doc', label: '文档', count: 5, color: '#34d399' },
    ],
  })
  ok(
    'category-mix renders <svg> and category legend',
    ui.findNodes(mixSvg, (n) => n.type === 'svg').length === 1 && ui.textOf(mixSvg).includes('代码'),
  )

  const longCode = Array.from({ length: 15 }, (_, i) => `const line${i + 1} = ${i + 1}`).join('\n')
  const codeFig = renderGazetteInfographic(ui.h, {
    chartKind: 'code-excerpt',
    codeExcerpt: longCode,
    path: 'src/core.js',
    caption: '核心实现节选',
  })
  const preNode = ui.findNodes(codeFig, (n) => n.type === 'pre')[0]
  ok('code-excerpt renders <pre> capped at 10 lines', Boolean(preNode && ui.textOf(preNode).split('\n').length <= 10))
}

// 2. GazettePitchModal: 3x3 selectors, topic editing, file tree caps, pins, >4 supplement split & 0-increment state
{
  let publishedPayload = null
  let reprintCall = null
  const pitchTree = {
    type: 'dir',
    name: 'repo',
    relPath: '',
    children: [
      {
        type: 'file',
        name: 'engine.js',
        relPath: 'src/engine.js',
        tier: 1,
        readable: true,
        sizeBytes: 8000,
      },
      {
        type: 'file',
        name: 'huge.log',
        relPath: 'logs/huge.log',
        tier: 1,
        readable: true,
        sizeBytes: 200 * 1024, // > 128 KB
      },
      {
        type: 'file',
        name: 'paper.pdf',
        relPath: 'docs/paper.pdf',
        tier: 2,
        readable: true,
        sizeBytes: 2 * 1024 * 1024, // <= 15 MB
      },
      {
        type: 'file',
        name: 'giant.pdf',
        relPath: 'docs/giant.pdf',
        tier: 2,
        readable: true,
        sizeBytes: 18 * 1024 * 1024, // > 15 MB
      },
      {
        type: 'file',
        name: 'archive.zip',
        relPath: 'dist/archive.zip',
        tier: 4,
        readable: false,
        sizeBytes: 50000,
      },
    ],
  }
  const pitchData = {
    ok: true,
    mastheadTitle: '《Repo 周报》',
    editorial: {
      mastheadTitle: '《Repo 周报》',
      narrativeStance: 'independent',
      toneStyle: 'accessible',
      trackedPaths: ['docs/paper.pdf'],
    },
    topics: [
      {
        id: 't1',
        title: '核心引擎升级',
        angle: '解析调度器改造',
        narrativeStance: 'independent',
        filePaths: ['src/engine.js'],
        commitHashes: [],
      },
      {
        id: 't2',
        title: '论文架构剖析',
        angle: '解读实验数据',
        narrativeStance: 'commentary',
        filePaths: ['docs/paper.pdf'],
        commitHashes: [],
      },
      {
        id: 't3',
        title: '测试矩阵扩充',
        angle: '端到端验证',
        narrativeStance: 'independent',
        filePaths: ['src/engine.js'],
        commitHashes: [],
      },
      {
        id: 't4',
        title: '发布路线梳理',
        angle: '里程碑回顾',
        narrativeStance: 'communicative',
        filePaths: ['src/engine.js'],
        commitHashes: [],
      },
    ],
    tree: pitchTree,
    fileEligibilityMap: {
      'src/engine.js': { eligible: true, reason: 'ok', tier: 1, sizeBytes: 8000 },
      'logs/huge.log': { eligible: false, reason: 'tier1-over-128kb', tier: 1, sizeBytes: 200 * 1024 },
      'docs/paper.pdf': { eligible: true, reason: 'ok', tier: 2, sizeBytes: 2 * 1024 * 1024 },
      'docs/giant.pdf': { eligible: false, reason: 'tier2-over-15mb', tier: 2, sizeBytes: 18 * 1024 * 1024 },
      'dist/archive.zip': { eligible: false, reason: 'unsupported-tier4', tier: 4, sizeBytes: 50000 },
    },
  }

  let modalState = {
    open: true,
    loading: false,
    submitting: false,
    noFreshMaterial: false,
    winId: 'w1',
    path: 'D:\\Repo',
    data: pitchData,
    error: '',
  }

  const pitchMod = createGazettePitchModal({
    h: ui.h,
    React: ui.React,
    getState: () => ({ prismPitch: modalState }),
    prismClient: {
      closeGazettePitch: () => {
        modalState = Object.assign({}, modalState, { open: false })
      },
      confirmGazettePublish: async (winId, payload) => {
        publishedPayload = { winId, payload }
      },
      startGazettePitch: async (winId, opts) => {
        reprintCall = { winId, opts }
      },
    },
  })

  let tree = ui.render(pitchMod.GazettePitchModal, {}, 'pitch-main')
  const toneSelect = ui.findNodes(tree, (n) => n.type === 'select' && n.props['data-gazette-tone'] === '1')[0]
  const stanceSelect = ui.findNodes(tree, (n) => n.type === 'select' && n.props['data-gazette-stance'] === '1')[0]
  ok(
    'GazettePitchModal renders issue-wide toneStyle & default narrativeStance selects',
    Boolean(toneSelect && stanceSelect),
  )
  eq(toneSelect.props.value, 'auto', 'legacy accessible toneStyle normalizes to auto voiceStyle')
  eq(stanceSelect.props.value, 'independent', 'narrativeStance defaults to independent')

  // Verify file eligibility caps in right-hand file tree
  const cbEngine = ui.findNodes(
    tree,
    (n) => n.type === 'input' && n.props['data-gazette-file-check'] === 'src/engine.js',
  )[0]
  const cbHugeText = ui.findNodes(
    tree,
    (n) => n.type === 'input' && n.props['data-gazette-file-check'] === 'logs/huge.log',
  )[0]
  const cbPaperPdf = ui.findNodes(
    tree,
    (n) => n.type === 'input' && n.props['data-gazette-file-check'] === 'docs/paper.pdf',
  )[0]
  const cbGiantPdf = ui.findNodes(
    tree,
    (n) => n.type === 'input' && n.props['data-gazette-file-check'] === 'docs/giant.pdf',
  )[0]
  const cbZip = ui.findNodes(
    tree,
    (n) => n.type === 'input' && n.props['data-gazette-file-check'] === 'dist/archive.zip',
  )[0]
  eq(Boolean(cbEngine && cbEngine.props.disabled), false, 'eligible Tier 1 file <=128KB is selectable')
  eq(Boolean(cbHugeText && cbHugeText.props.disabled), true, 'Tier 1 file >128KB is disabled in pitch tree')
  eq(Boolean(cbPaperPdf && cbPaperPdf.props.disabled), false, 'eligible Tier 2 PDF <=15MB is selectable')
  eq(Boolean(cbGiantPdf && cbGiantPdf.props.disabled), true, 'Tier 2 PDF >15MB is disabled in pitch tree')
  eq(Boolean(cbZip && cbZip.props.disabled), true, 'Tier 4 archive is disabled in pitch tree')

  // Toggle pin on src/engine.js & edit tone + topic title + per-topic narrativeArc + allowInteractiveWidgets
  toneSelect.props.onChange({ target: { value: 'economist' } })
  const arcSelect1 = ui.findNodes(tree, (n) => n.type === 'select' && n.props['data-gazette-topic-arc'] === 't1')[0]
  ok('GazettePitchModal renders per-topic narrativeArc selector', Boolean(arcSelect1))
  if (arcSelect1) arcSelect1.props.onChange({ target: { value: 'diagnostic' } })
  const widgetCheck = ui.findNodes(tree, (n) => n.type === 'input' && n.props['data-gazette-allow-widgets'] === '1')[0]
  ok('GazettePitchModal renders allowInteractiveWidgets toggle', Boolean(widgetCheck))
  if (widgetCheck) widgetCheck.props.onChange({ target: { checked: true } })
  const titleInput1 = ui.findNodes(tree, (n) => n.type === 'input' && n.props['data-gazette-topic-title'] === 't1')[0]
  titleInput1.props.onChange({ target: { value: '引擎调度器深度重构' } })
  const pinEngine = ui.findNodes(
    tree,
    (n) => n.type === 'button' && n.props['data-gazette-track-toggle'] === 'src/engine.js',
  )[0]
  pinEngine.props.onClick({ stopPropagation() {} })
  // Also bind docs/paper.pdf to active topic t1
  cbPaperPdf.props.onChange()
  tree = ui.render(pitchMod.GazettePitchModal, {}, 'pitch-main')

  // With 4 topics and <=32k tokens, primary CTA is normal sign-off (not supplement split)
  const ctaBefore5 = ui.findNodes(
    tree,
    (n) => n.type === 'button' && n.props['data-gazette-action'] === 'confirm-publish',
  )[0]
  ok('4 topics shows regular sign-off CTA', ui.textOf(ctaBefore5).includes('签发定稿'))
  eq(
    ui.findNodes(tree, (n) => n.props && n.props['data-gazette-supplement-banner'] === '1').length,
    0,
    'no supplement banner at 4 topics',
  )

  // Add a 5th topic -> triggers supplement warning & switches CTA to splitSupplements:true
  const addTopicBtn = ui.findNodes(
    tree,
    (n) => n.type === 'button' && n.props['data-gazette-action'] === 'add-topic',
  )[0]
  addTopicBtn.props.onClick()
  tree = ui.render(pitchMod.GazettePitchModal, {}, 'pitch-main')
  ok(
    'adding 5th topic renders supplement warning banner',
    ui.findNodes(tree, (n) => n.props && n.props['data-gazette-supplement-banner'] === '1').length === 1,
  )
  const ctaAfter5 = ui.findNodes(
    tree,
    (n) => n.type === 'button' && n.props['data-gazette-action'] === 'confirm-publish',
  )[0]
  ok('5th topic switches CTA to 正刊 + 增刊', ui.textOf(ctaAfter5).includes('增刊'))
  await ctaAfter5.props.onClick()
  ok(
    'confirmGazettePublish invoked with splitSupplements:true and 5 approvedTopics',
    Boolean(
      publishedPayload &&
      publishedPayload.payload.splitSupplements === true &&
      publishedPayload.payload.approvedTopics.length === 5,
    ),
  )
  eq(publishedPayload.payload.toneStyle, 'economist', 'edited voiceStyle forwarded to confirmGazettePublish')
  eq(
    publishedPayload.payload.allowInteractiveWidgets,
    true,
    'allowInteractiveWidgets forwarded to confirmGazettePublish',
  )
  eq(
    publishedPayload.payload.approvedTopics[0].narrativeArc,
    'diagnostic',
    'per-topic narrativeArc forwarded to confirmGazettePublish',
  )
  eq(publishedPayload.payload.approvedTopics[0].title, '引擎调度器深度重构', 'edited topic title forwarded')
  ok(
    'toggled trackedPaths includes both docs/paper.pdf and src/engine.js',
    publishedPayload.payload.trackedPaths.includes('docs/paper.pdf') &&
      publishedPayload.payload.trackedPaths.includes('src/engine.js'),
  )
  ok(
    'toggled file docs/paper.pdf added to topic t1 filePaths',
    publishedPayload.payload.approvedTopics[0].filePaths.includes('docs/paper.pdf'),
  )

  // 0-increment noFreshMaterial view
  modalState = {
    open: true,
    loading: false,
    submitting: false,
    noFreshMaterial: true,
    winId: 'w1',
    path: 'D:\\Repo',
    data: {
      ok: false,
      errorCode: 'no-fresh-material',
      error: '自上期出刊以来暂无新改动素材',
      editorial: pitchData.editorial,
      tree: pitchTree,
      fileEligibilityMap: pitchData.fileEligibilityMap,
      topics: [],
    },
    error: '自上期出刊以来暂无新改动素材',
  }
  const zeroTree = ui.render(pitchMod.GazettePitchModal, {}, 'pitch-zero')
  const reprintBtn = ui.findNodes(
    zeroTree,
    (n) => n.type === 'button' && n.props['data-gazette-action'] === 'reprint-current',
  )[0]
  ok('noFreshMaterial renders 重排当前期 action button', Boolean(reprintBtn))
  await reprintBtn.props.onClick()
  eq(
    reprintCall,
    { winId: 'w1', opts: { path: 'D:\\Repo', reprintCurrent: true } },
    'reprint button calls startGazettePitch with reprintCurrent:true',
  )
}

// 3. Store initial prismPitch slice + createPrismClient Gazette RPCs & 32-entry figure LRU
{
  const store = createStore({ React: ui.React })
  ok(
    'createStore initializes prismPitch slice with open:false',
    Boolean(store.getState().prismPitch && store.getState().prismPitch.open === false),
  )

  const rpcCalls = []
  let figureRpcCount = 0
  let state = {
    info: { prism: true },
    windows: [{ id: 'w1', path: 'D:\\Repo', prismOpen: true, prismLens: 'gazette' }],
    prism: {
      configuredPathKeys: ['d:/repo'],
      appliedLensesByPathKey: { 'd:/repo': ['briefing'] },
      autoEnterPathKeys: [],
      autoEnterDisabledPathKeys: [],
      byWindow: {},
      presets: [],
      globalSettings: { modelSpec: '', lensModels: {} },
      history: [],
      usageLogs: [],
      diagnostics: null,
    },
    prismPitch: { open: false, loading: false, submitting: false, winId: '', path: '', data: null, error: '' },
    prismSettings: null,
    prismPreflight: null,
    prismProgress: null,
  }

  let pitchModeResponse = {
    ok: true,
    lensId: 'gazette',
    stage: 'pitch',
    mastheadTitle: '《Repo 报》',
    topics: [{ id: 't1', title: '新进展', angle: '核心变化', filePaths: ['a.js'] }],
    editorial: {
      mastheadTitle: '《Repo 报》',
      narrativeStance: 'independent',
      toneStyle: 'accessible',
      trackedPaths: [],
    },
    tree: { type: 'dir', name: 'Repo', relPath: '', children: [] },
    fileEligibilityMap: {},
  }

  const client = createPrismClient({
    getState: () => state,
    patch: (next) => {
      state = Object.assign({}, state, next)
    },
    patchWindow: (winId, next) => {
      state = Object.assign({}, state, {
        windows: state.windows.map((w) => (w.id === winId ? Object.assign({}, w, next) : w)),
      })
    },
    windowById: (winId) => state.windows.find((w) => w.id === winId) || null,
    rpc: async (action, payload) => {
      rpcCalls.push({ action, payload })
      if (action === 'prismGenerate' && payload.lensId === 'gazette' && payload.mode === 'pitch') {
        return pitchModeResponse
      }
      if (
        action === 'prismGenerate' &&
        payload.lensId === 'gazette' &&
        (payload.mode === 'publish' || payload.mode === 'fast-publish')
      ) {
        return {
          ok: true,
          lensId: 'gazette',
          stage: 'publish',
          issues: [{ id: 'iss-1', issueNo: 1, issueLabel: 'NO.01' }],
          currentIssue: { id: 'iss-1', issueNo: 1, issueLabel: 'NO.01' },
          issuesList: [{ id: 'iss-1', issueNo: 1, issueLabel: 'NO.01' }],
          appliedLensesByPathKey: { 'd:/repo': ['briefing', 'gazette'] },
        }
      }
      if (action === 'prismConfig' && payload.op === 'renderFigure') {
        figureRpcCount += 1
        return { ok: true, dataUrl: `data:image/png;base64,FIG_${figureRpcCount}`, page: payload.page || 1, pages: 5 }
      }
      if (action === 'prismConfig' && payload.op === 'selectGazetteIssue') {
        return {
          ok: true,
          issue: { id: payload.issueId, issueLabel: 'NO.01' },
          issuesList: [{ id: payload.issueId, issueLabel: 'NO.01' }],
        }
      }
      if (action === 'prismConfig' && payload.op === 'saveGazetteEditorial') {
        return { ok: true, editorialConfig: Object.assign({ mastheadTitle: '《新刊名》' }, payload.editorial) }
      }
      if (action === 'prismConfig' && payload.op === 'resetLens') {
        return { ok: true, appliedLensesByPathKey: { 'd:/repo': ['briefing'] } }
      }
      if (action === 'prismState') {
        return {
          ok: true,
          rootPath: 'D:\\Repo',
          pathKey: 'd:/repo',
          config: { presetId: 'auto' },
          gazette: {
            currentIssue: { id: 'iss-1', issueLabel: 'NO.01' },
            issuesList: [{ id: 'iss-1', issueLabel: 'NO.01' }],
          },
          appliedLensesByPathKey: { 'd:/repo': ['briefing', 'gazette'] },
        }
      }
      return { ok: true }
    },
    progressDoneHoldMs: 0,
  })

  // Pitch -> opens prismPitch with topics
  await client.startGazettePitch('w1')
  ok(
    'startGazettePitch opens prismPitch with data',
    Boolean(state.prismPitch.open && state.prismPitch.data.topics.length === 1),
  )

  // Pitch 0-increment -> opens prismPitch with noFreshMaterial:true
  pitchModeResponse = {
    ok: false,
    errorCode: 'no-fresh-material',
    error: '暂无新素材',
    tree: null,
    fileEligibilityMap: {},
  }
  await client.startGazettePitch('w1')
  eq(state.prismPitch.noFreshMaterial, true, 'no-fresh-material opens pitch modal with noFreshMaterial=true')

  // Confirm publish -> saves trackedPaths + runs prismGenerate publish + closes pitch modal
  await client.confirmGazettePublish('w1', {
    path: 'D:\\Repo',
    mastheadTitle: '《Repo 报》',
    narrativeStance: 'independent',
    toneStyle: 'accessible',
    approvedTopics: [{ id: 't1', title: '新进展', filePaths: ['a.js'] }],
    trackedPaths: ['docs'],
    splitSupplements: false,
  })
  eq(state.prismPitch.open, false, 'confirmGazettePublish closes prismPitch modal on success')
  ok(
    'confirmGazettePublish persists trackedPaths and calls prismGenerate publish',
    rpcCalls.some((c) => c.action === 'prismConfig' && c.payload.op === 'saveGazetteEditorial') &&
      rpcCalls.some(
        (c) => c.action === 'prismGenerate' && c.payload.lensId === 'gazette' && c.payload.mode === 'publish',
      ),
  )

  // Fast publish
  await client.fastPublishGazette('w1')
  ok(
    'fastPublishGazette calls prismGenerate mode=fast-publish',
    rpcCalls.some(
      (c) => c.action === 'prismGenerate' && c.payload.lensId === 'gazette' && c.payload.mode === 'fast-publish',
    ),
  )

  // Select issue & save editorial & resetLensState
  await client.selectGazetteIssue('w1', 'D:\\Repo', 'iss-1')
  ok(
    'selectGazetteIssue invokes prismConfig op=selectGazetteIssue',
    rpcCalls.some((c) => c.action === 'prismConfig' && c.payload.op === 'selectGazetteIssue'),
  )

  await client.saveGazetteEditorial('w1', 'D:\\Repo', { mastheadTitle: '《改名报》' })
  ok(
    'saveGazetteEditorial invokes prismConfig op=saveGazetteEditorial',
    rpcCalls.some((c) => c.action === 'prismConfig' && c.payload.op === 'saveGazetteEditorial'),
  )

  await client.resetLensState('w1', 'D:\\Repo', 'gazette')
  ok(
    'resetLensState invokes prismConfig op=resetLens with lensId=gazette',
    rpcCalls.some((c) => c.action === 'prismConfig' && c.payload.op === 'resetLens' && c.payload.lensId === 'gazette'),
  )

  // openFolderInLens sets prismOpen:true & prismLens:'gazette'
  await client.openFolderInLens('D:\\Repo', 'gazette', { win: state.windows[0] })
  eq(state.windows[0].prismLens, 'gazette', 'openFolderInLens activates target lensId')

  // loadGazetteFigure LRU cache (max 32 entries)
  const f1a = await client.loadGazetteFigure({ path: 'D:\\Repo', relPath: 'a.pdf', page: 2 })
  const f1b = await client.loadGazetteFigure({ path: 'D:\\Repo', relPath: 'a.pdf', page: 2 })
  eq(figureRpcCount, 1, 'second identical loadGazetteFigure hits LRU cache without extra RPC')
  eq(f1a.dataUrl, f1b.dataUrl, 'cached figure returns identical dataUrl')
  for (let i = 1; i <= 33; i += 1) {
    await client.loadGazetteFigure({ path: 'D:\\Repo', relPath: `doc-${i}.pdf`, page: 1 })
  }
  const beforeEvictedRefetch = figureRpcCount
  await client.loadGazetteFigure({ path: 'D:\\Repo', relPath: 'a.pdf', page: 2 })
  eq(figureRpcCount, beforeEvictedRefetch + 1, 'oldest figure evicted after 32-entry LRU capacity exceeded')
}

// 4. Task 7: Broadsheet GazetteLensView, adaptive columns, editable masthead, GazetteSettingsPane & glass CSS contract
{
  let startPitchCalls = 0
  let fastPublishCalls = 0
  let selectedIssueArgs = null
  let savedEditorialArgs = null
  let previewedPath = ''
  let gitDiffArgs = null
  let figureLoadArgs = []

  const stubClient = {
    startGazettePitch: async () => {
      startPitchCalls += 1
    },
    fastPublishGazette: async () => {
      fastPublishCalls += 1
    },
    selectGazetteIssue: async (wId, p, issueId) => {
      selectedIssueArgs = { wId, p, issueId }
    },
    saveGazetteEditorial: async (wId, p, patch) => {
      savedEditorialArgs = { wId, p, patch }
    },
    saveGlobalSettings: async () => {},
    openGitDiff: async (wId, rootPath, opts) => {
      gitDiffArgs = { wId, rootPath, opts }
    },
    loadGazetteFigure: async (args) => {
      figureLoadArgs.push(args)
      return { ok: true, dataUrl: 'data:image/png;base64,PAGE3', page: args.page || 1, pages: 8 }
    },
    openSettings: () => {},
    openPreflight: () => {},
  }

  let canvasData = {
    rootPath: 'D:\\NewsRepo',
    pathKey: 'd:/newsrepo',
    stats: { totalFiles: 24, totalDirs: 4, totalBytes: 88000 },
    spectrum: [{ key: 'code', label: '代码', count: 16, color: '#60a5fa' }],
    git: {
      present: true,
      branch: 'main',
      commits: [
        {
          hash: 'deadbeef1234',
          shortHash: 'deadbee',
          subject: 'feat: core',
          added: 120,
          removed: 20,
          date: '2026-12-01',
        },
      ],
      workingChanges: [],
    },
    config: { presetId: 'auto' },
    gazette: {
      hasInitializedGazette: false,
      editorialConfig: {
        mastheadTitle: '',
        narrativeStance: 'independent',
        toneStyle: 'accessible',
        wishlist: [],
        blocklist: [],
        trackedPaths: [],
      },
      currentIssue: null,
      issuesList: [],
      hasFreshMaterial: true,
      freshFileCount: 10,
      freshCommitCount: 2,
    },
  }

  const canvasMod = createPrismCanvas({
    h: ui.h,
    React: ui.React,
    getState: () => ({
      prism: {
        byWindow: { w1: { loading: false, generating: false, data: canvasData } },
        globalSettings: { modelSpec: '', gazetteGlobalBlocklist: [] },
      },
    }),
    prismClient: stubClient,
    onPreviewFile: (_wId, fullPath) => {
      previewedPath = fullPath
    },
  })

  // 4a. Unissued configured folder renders in-canvas 创刊待发行 card
  const onboardTree = ui.render(
    canvasMod.PrismCanvas,
    { win: { id: 'w1', path: 'D:\\NewsRepo', prismOpen: true, prismLens: 'gazette' } },
    'gazette-onboard',
  )
  ok(
    'GazetteLensView renders in-canvas 创刊待发行 onboarding card when currentIssue is null',
    ui.findNodes(onboardTree, (n) => n.props && n.props['data-gazette-onboarding'] === '1').length === 1,
  )
  const pitchBtn = ui.findNodes(
    onboardTree,
    (n) => n.type === 'button' && n.props['data-gazette-action'] === 'start-pitch',
  )[0]
  const fastBtn = ui.findNodes(
    onboardTree,
    (n) => n.type === 'button' && n.props['data-gazette-action'] === 'fast-publish',
  )[0]
  ok('Onboarding card has 创刊采编第 1 期 and 免审直出 actions', Boolean(pitchBtn && fastBtn))
  await pitchBtn.props.onClick()
  await fastBtn.props.onClick()
  eq(startPitchCalls, 1, 'clicking 创刊采编 calls startGazettePitch')
  eq(fastPublishCalls, 1, 'clicking 免审直出 calls fastPublishGazette')

  // 4b. Populated broadsheet issue: Masthead, issue/supplement dropdown, 7:3 hero, adaptive columns, evidence/diff chips, figures
  const makeIssue = (colsCount) => ({
    id: 'iss-2',
    issueNo: 2,
    supplementIndex: 0,
    issueLabel: 'NO.02',
    narrativeStance: 'independent',
    toneStyle: 'accessible',
    createdAt: Date.UTC(2026, 11, 1),
    payload: {
      schemaVersion: 1,
      lensId: 'gazette',
      mastheadTitle: '《DSH 工程纪事》',
      editionSummary: '聚焦调度器重写与论文实验落地',
      leadStory: {
        kicker: '深度特稿',
        headline: '新引擎如何重构调度延迟',
        deck: '三个关键补丁让吞吐量翻倍',
        narrativeStance: 'independent',
        paragraphs: ['第一段详述背景与核心架构改造。', '第二段引用基准数据与关键证据。'],
        pullQuote: '把不可见的锁竞争变成显式的帧预算。',
        figures: [
          { kind: 'doc-page', path: 'docs/report.pdf', page: 3, caption: '图 1：第 3 页延迟分布' },
          { kind: 'infographic', chartKind: 'commit-pulse', caption: '图 2：近期提交脉冲' },
        ],
        evidencePaths: ['src/engine.js'],
        evidenceCommits: ['deadbeef1234'],
      },
      columns: Array.from({ length: colsCount }, (_, idx) => ({
        kicker: `专栏 ${idx + 1}`,
        headline: `副刊报道 ${idx + 1}`,
        narrativeStance: 'commentary',
        paragraphs: [`专栏 ${idx + 1} 正文内容。`],
        figures: [],
        evidencePaths: ['src/engine.js'],
        evidenceCommits: [],
      })),
      briefs: [
        { title: '测试提速', text: '单测总时长下降 30%。', evidencePaths: ['src/engine.js'], evidenceCommits: [] },
        { title: '文档更新', text: '补充多透镜架构说明。', evidencePaths: [], evidenceCommits: [] },
      ],
    },
  })

  canvasData = Object.assign({}, canvasData, {
    gazette: {
      hasInitializedGazette: true,
      editorialConfig: {
        mastheadTitle: '《DSH 工程纪事》',
        narrativeStance: 'independent',
        toneStyle: 'accessible',
        wishlist: [{ id: 'w1', topic: '追踪性能回归', persistent: false, targetPaths: [] }],
        blocklist: ['依赖版本升级'],
        trackedPaths: ['docs/report.pdf'],
      },
      currentIssue: makeIssue(2),
      issuesList: [
        { id: 'iss-2', issueNo: 2, supplementIndex: 0, issueLabel: 'NO.02' },
        { id: 'iss-2s', issueNo: 2, supplementIndex: 1, issueLabel: 'NO.02 · 增刊' },
      ],
      hasFreshMaterial: true,
      freshFileCount: 4,
      freshCommitCount: 1,
    },
  })

  const issue2Tree = ui.render(
    canvasMod.PrismCanvas,
    { win: { id: 'w1', path: 'D:\\NewsRepo', prismOpen: true, prismLens: 'gazette' } },
    'gazette-issue-2cols',
  )
  const issue2Text = ui.textOf(issue2Tree)
  ok(
    'Broadsheet renders mastheadTitle, leadStory headline, pullQuote & briefs',
    issue2Text.includes('《DSH 工程纪事》') &&
      issue2Text.includes('新引擎如何重构调度延迟') &&
      issue2Text.includes('把不可见的锁竞争变成显式的帧预算') &&
      issue2Text.includes('测试提速'),
  )
  ok(
    'Broadsheet renders 7:3 hero and 2-column feature layout (is-cols-2)',
    ui.findNodes(issue2Tree, (n) => String(n.props.className || '').includes('gazette-hero')).length === 1 &&
      ui.findNodes(issue2Tree, (n) => String(n.props.className || '').includes('gazette-columns is-cols-2')).length ===
        1,
  )
  ok(
    'doc-page figure invokes loadGazetteFigure with arbitrary page=3',
    figureLoadArgs.some((a) => a.relPath === 'docs/report.pdf' && a.page === 3),
  )

  // Issue selector switches to supplement
  const issueSel = ui.findNodes(
    issue2Tree,
    (n) => n.type === 'select' && n.props['data-gazette-issue-select'] === '1',
  )[0]
  ok(
    'Issue selector lists both NO.02 and NO.02 · 增刊',
    Boolean(issueSel && ui.textOf(issueSel).includes('NO.02 · 增刊')),
  )
  issueSel.props.onChange({ target: { value: 'iss-2s' } })
  eq(
    selectedIssueArgs,
    { wId: 'w1', p: 'D:\\NewsRepo', issueId: 'iss-2s' },
    'changing issue dropdown calls selectGazetteIssue',
  )

  // Clicking evidence file chip & commit chip
  const fileChip = ui.findNodes(
    issue2Tree,
    (n) => n.type === 'button' && n.props['data-gazette-evidence-file'] === 'src/engine.js',
  )[0]
  fileChip.props.onClick()
  eq(previewedPath, 'D:\\NewsRepo\\src\\engine.js', 'clicking evidence file chip opens preview')

  const commitChip = ui.findNodes(
    issue2Tree,
    (n) => n.type === 'button' && n.props['data-gazette-evidence-commit'] === 'deadbeef1234',
  )[0]
  commitChip.props.onClick()
  eq(
    gitDiffArgs,
    { wId: 'w1', rootPath: 'D:\\NewsRepo', opts: { commit: 'deadbeef1234' } },
    'clicking commit chip triggers prismGitDiff',
  )

  // 3-column and 0-column adaptive layouts
  canvasData = Object.assign({}, canvasData, {
    gazette: Object.assign({}, canvasData.gazette, { currentIssue: makeIssue(3) }),
  })
  const issue3Tree = ui.render(
    canvasMod.PrismCanvas,
    { win: { id: 'w1', path: 'D:\\NewsRepo', prismOpen: true, prismLens: 'gazette' } },
    'gazette-issue-3cols',
  )
  eq(
    ui.findNodes(issue3Tree, (n) => String(n.props.className || '').includes('gazette-columns is-cols-3')).length,
    1,
    '3 columns renders is-cols-3 grid',
  )

  canvasData = Object.assign({}, canvasData, {
    gazette: Object.assign({}, canvasData.gazette, { currentIssue: makeIssue(0) }),
  })
  const issue0Tree = ui.render(
    canvasMod.PrismCanvas,
    { win: { id: 'w1', path: 'D:\\NewsRepo', prismOpen: true, prismLens: 'gazette' } },
    'gazette-issue-0cols',
  )
  eq(
    ui.findNodes(issue0Tree, (n) => String(n.props.className || '').includes('gazette-columns')).length,
    0,
    '0 columns omits sub-column grid for single-story special layout',
  )

  // 4c. GazetteSettingsPane edits & saves editorial config
  const gazetteLens = createGazetteClientLens({
    h: ui.h,
    React: ui.React,
    getState: () => ({}),
    prismClient: stubClient,
  })
  const SettingsPane = () =>
    gazetteLens.renderSettingsPane({
      h: ui.h,
      React: ui.React,
      modal: {
        winId: 'w1',
        path: 'D:\\NewsRepo',
        gazetteEditorial: {
          mastheadTitle: '《DSH 工程纪事》',
          narrativeStance: 'independent',
          toneStyle: 'accessible',
          wishlist: [{ id: 'w1', topic: '架构复盘', persistent: false, targetPaths: [] }],
          blocklist: ['杂项'],
          trackedPaths: ['docs/report.pdf'],
        },
      },
      hasFolderContext: true,
      globalSettings: { gazetteGlobalBlocklist: [] },
      prismClient: stubClient,
      winState: {},
    })
  let paneTree = ui.render(SettingsPane, {}, 'gazette-settings-pane')
  const mhInput = ui.findNodes(paneTree, (n) => n.type === 'input' && n.props['data-gazette-set-masthead'] === '1')[0]
  mhInput.props.onChange({ target: { value: '《深海工程周报》' } })
  paneTree = ui.render(SettingsPane, {}, 'gazette-settings-pane')
  const saveEdBtn = ui.findNodes(
    paneTree,
    (n) => n.type === 'button' && n.props['data-gazette-action'] === 'save-editorial',
  )[0]
  await saveEdBtn.props.onClick()
  eq(
    savedEditorialArgs && savedEditorialArgs.patch.mastheadTitle,
    '《深海工程周报》',
    'GazetteSettingsPane saves edited mastheadTitle via saveGazetteEditorial',
  )

  // 4d. Glass-theme CSS contract: zero backdrop-filter & zero content-visibility:auto inside .gazette-*
  ok(
    'SHARED_CSS defines broadsheet .gazette-sheet and .prism-pitch-modal styles',
    SHARED_CSS.includes('.gazette-sheet') && SHARED_CSS.includes('.prism-pitch-modal'),
  )
  const gazetteCssLines = SHARED_CSS.split('\n').filter((line) => line.includes('.gazette-'))
  ok(
    'zero backdrop-filter inside .gazette-* rules',
    gazetteCssLines.every((l) => !l.includes('backdrop-filter')),
  )
  ok(
    'zero content-visibility:auto inside .gazette-* rules',
    gazetteCssLines.every((l) => !l.includes('content-visibility')),
  )
}

// 5. Code-review regression guards (Critical #1, Critical #2, Important #1, #2, #5)
{
  // Critical #1 & Important #2: unconfigured gazette entry skips briefing preflight; refreshOnOpen skips briefing while in gazette
  const regRpcCalls = []
  let regState = {
    info: { prism: true },
    windows: [
      { id: 'w-fresh', path: 'D:\\FreshDir', prismOpen: false, prismLens: 'briefing' },
      { id: 'w-briefed', path: 'D:\\BriefedDir', prismOpen: true, prismLens: 'gazette' },
    ],
    prism: {
      configuredPathKeys: ['d:/briefeddir'],
      appliedLensesByPathKey: { 'd:/briefeddir': ['briefing'] },
      autoEnterPathKeys: [],
      autoEnterDisabledPathKeys: [],
      byWindow: {},
      presets: [],
      globalSettings: { modelSpec: '', refreshOnOpen: true, autoEnterPrism: false },
      history: [],
      usageLogs: [],
      diagnostics: null,
    },
    prismPitch: {
      open: false,
      loading: false,
      submitting: false,
      noFreshMaterial: false,
      winId: '',
      path: '',
      data: null,
      error: '',
    },
    prismPreflight: null,
    prismSettings: null,
    prismProgress: null,
  }
  const regClient = createPrismClient({
    getState: () => regState,
    patch: (next) => {
      regState = Object.assign({}, regState, next)
    },
    patchWindow: (winId, next) => {
      regState = Object.assign({}, regState, {
        windows: regState.windows.map((w) => (w.id === winId ? Object.assign({}, w, next) : w)),
      })
    },
    windowById: (winId) => regState.windows.find((w) => w.id === winId) || null,
    rpc: async (action, payload) => {
      regRpcCalls.push({ action, payload })
      if (action === 'prismState' && payload.path === 'D:\\FreshDir') {
        return {
          ok: true,
          rootPath: 'D:\\FreshDir',
          pathKey: 'd:/freshdir',
          config: null,
          cachedBriefing: null,
          gazette: { hasInitializedGazette: false, currentIssue: null, issuesList: [] },
        }
      }
      if (action === 'prismState' && payload.path === 'D:\\BriefedDir') {
        return {
          ok: true,
          rootPath: 'D:\\BriefedDir',
          pathKey: 'd:/briefeddir',
          config: { presetId: 'auto', refreshOnOpen: true },
          hasChanges: true,
          cachedBriefing: { payload: { headline: '旧简报', sections: [] } },
          globalSettings: { modelSpec: '', refreshOnOpen: true, autoEnterPrism: false },
          gazette: { hasInitializedGazette: false, currentIssue: null, issuesList: [] },
        }
      }
      return { ok: true }
    },
    progressDoneHoldMs: 0,
  })

  await regClient.openFolderInLens('D:\\FreshDir', 'gazette', { win: regState.windows[0] })
  eq(
    regState.prismPreflight,
    null,
    'openFolderInLens(gazette) on unconfigured folder does NOT hijack into briefing PreflightModal',
  )
  eq(regState.windows[0].prismLens, 'gazette', 'window stays on gazette lens for in-canvas 创刊待发行 onboarding')

  await regClient.loadState('w-briefed', 'D:\\BriefedDir', { triggerOpen: true })
  eq(
    regRpcCalls.some((c) => c.action === 'prismGenerate'),
    false,
    'loadState(triggerOpen:true) does NOT trigger briefing generation while active lens is gazette',
  )

  // Important #1: GazettePitchModal + confirmGazettePublish preserve reprintCurrent:true
  let reprintPublishArgs = null
  const reprintModalState = {
    open: true,
    loading: false,
    submitting: false,
    noFreshMaterial: false,
    reprintCurrent: true,
    winId: 'w-fresh',
    path: 'D:\\FreshDir',
    data: {
      ok: true,
      reprintCurrent: true,
      mastheadTitle: '《重排报》',
      editorial: {
        mastheadTitle: '《重排报》',
        narrativeStance: 'independent',
        toneStyle: 'accessible',
        trackedPaths: [],
      },
      topics: [{ id: 't1', title: '重排头条', angle: '新角度', filePaths: [] }],
      tree: { type: 'dir', name: 'FreshDir', relPath: '', children: [] },
      fileEligibilityMap: {},
    },
    error: '',
  }
  const reprintPitchMod = createGazettePitchModal({
    h: ui.h,
    React: ui.React,
    getState: () => ({ prismPitch: reprintModalState }),
    prismClient: {
      closeGazettePitch: () => {},
      confirmGazettePublish: async (wId, payload) => {
        reprintPublishArgs = { wId, payload }
      },
    },
  })
  const reprintTree = ui.render(reprintPitchMod.GazettePitchModal, {}, 'pitch-reprint-flag')
  await ui
    .findNodes(reprintTree, (n) => n.type === 'button' && n.props['data-gazette-action'] === 'confirm-publish')[0]
    .props.onClick()
  eq(
    reprintPublishArgs && reprintPublishArgs.payload.reprintCurrent,
    true,
    'GazettePitchModal forwards reprintCurrent:true to confirmGazettePublish',
  )

  // Critical #2: GazetteSettingsPaneComponent ignores mismatched winState.data & resyncs when modal finishes async load
  let asyncModal = { winId: 'wA', path: 'D:\\FolderB', loading: true, gazetteEditorial: null }
  const staleWinState = {
    data: {
      rootPath: 'D:\\FolderA',
      gazette: {
        editorialConfig: {
          mastheadTitle: '《A 目录机密刊名》',
          narrativeStance: 'commentary',
          toneStyle: 'professional',
          wishlist: [],
          blocklist: ['A'],
          trackedPaths: [],
        },
      },
    },
  }
  const syncLens = createGazetteClientLens({
    h: ui.h,
    React: ui.React,
    getState: () => ({}),
    prismClient: { saveGazetteEditorial: async () => {} },
  })
  const AsyncSettingsPane = () =>
    syncLens.renderSettingsPane({
      h: ui.h,
      React: ui.React,
      modal: asyncModal,
      hasFolderContext: true,
      globalSettings: { gazetteGlobalBlocklist: [] },
      winState: staleWinState,
      prismClient: { saveGazetteEditorial: async () => {} },
    })
  const loadingPaneTree = ui.render(AsyncSettingsPane, {}, 'gazette-async-sync')
  const loadingMasthead = ui.findNodes(
    loadingPaneTree,
    (n) => n.type === 'input' && n.props['data-gazette-set-masthead'] === '1',
  )[0]
  eq(
    loadingMasthead.props.value,
    '',
    'GazetteSettingsPane ignores mismatched Folder A winState.data while loading Folder B',
  )

  asyncModal = {
    winId: 'wA',
    path: 'D:\\FolderB',
    loading: false,
    gazetteEditorial: {
      mastheadTitle: '《B 目录正确刊名》',
      narrativeStance: 'independent',
      toneStyle: 'accessible',
      wishlist: [],
      blocklist: ['B-block'],
      trackedPaths: [],
      updatedAt: 9999,
    },
  }
  ui.render(AsyncSettingsPane, {}, 'gazette-async-sync')
  const readyPaneTree = ui.render(AsyncSettingsPane, {}, 'gazette-async-sync')
  const readyMasthead = ui.findNodes(
    readyPaneTree,
    (n) => n.type === 'input' && n.props['data-gazette-set-masthead'] === '1',
  )[0]
  eq(
    readyMasthead.props.value,
    '《B 目录正确刊名》',
    'GazetteSettingsPane resyncs mastheadTitle when async modal.gazetteEditorial arrives',
  )

  // Important #5: GazetteLensView displays generateError banner and optional onboarding extraTopicTip input
  let tipForwarded = null
  const errCanvas = createPrismCanvas({
    h: ui.h,
    React: ui.React,
    getState: () => ({
      prism: {
        byWindow: {
          wErr: {
            loading: false,
            generating: false,
            generateError: '模型配额已耗尽',
            data: {
              rootPath: 'D:\\ErrRepo',
              pathKey: 'd:/errrepo',
              stats: { totalFiles: 5 },
              gazette: { hasInitializedGazette: false, currentIssue: null, issuesList: [] },
            },
          },
        },
        globalSettings: { modelSpec: '' },
      },
    }),
    prismClient: {
      startGazettePitch: async (wId, opts) => {
        tipForwarded = { wId, opts }
      },
      fastPublishGazette: async () => {},
      openSettings: () => {},
    },
  })
  let errTree = ui.render(
    errCanvas.PrismCanvas,
    { win: { id: 'wErr', path: 'D:\\ErrRepo', prismOpen: true, prismLens: 'gazette' } },
    'gazette-err-and-tip',
  )
  ok(
    'GazetteLensView renders generateError banner when generation fails',
    ui.findNodes(errTree, (n) => n.props && n.props['data-gazette-error-banner'] === '1').length === 1 &&
      ui.textOf(errTree).includes('模型配额已耗尽'),
  )
  const tipInput = ui.findNodes(errTree, (n) => n.type === 'input' && n.props['data-gazette-onboard-tip'] === '1')[0]
  ok('Onboarding card renders optional extraTopicTip input', Boolean(tipInput))
  if (tipInput) {
    tipInput.props.onChange({ target: { value: '聚焦安全审计修复' } })
    errTree = ui.render(
      errCanvas.PrismCanvas,
      { win: { id: 'wErr', path: 'D:\\ErrRepo', prismOpen: true, prismLens: 'gazette' } },
      'gazette-err-and-tip',
    )
    await ui
      .findNodes(errTree, (n) => n.type === 'button' && n.props['data-gazette-action'] === 'start-pitch')[0]
      .props.onClick()
  }
  eq(
    tipForwarded && tipForwarded.opts && tipForwarded.opts.extraTopicTip,
    '聚焦安全审计修复',
    'Onboarding extraTopicTip is forwarded to startGazettePitch',
  )
}

// 5. Task 3: Client rich rendering primitives (shared KaTeX MathML, smart drop-cap, v1 block normalizer, Shiki code block, sandbox widget)
{
  eq(GAZETTE_VOICE_OPTIONS.length, 8, '8 client gazette voice options defined (auto + 7 archetypes)')
  eq(GAZETTE_ARC_OPTIONS.length, 6, '6 client gazette narrative arc options defined')
  eq(normalizeClientGazetteVoice('professional'), 'economist', 'client maps legacy professional -> economist')
  eq(normalizeClientGazetteVoice('accessible'), 'auto', 'client maps legacy accessible -> auto')
  eq(normalizeClientGazetteVoice('relaxed'), 'feature', 'client maps legacy relaxed -> feature')

  // Smart drop-cap & CJK lead-in guard (Q1: ASCII letters get drop-cap; CJK gets crisp lead-in bar; digits/quotes get neither)
  eq(isDropCapEligible('2026 年 12 月'), false, 'leading digit 2026 must NOT trigger drop-cap')
  eq(isDropCapEligible('“引用开篇”'), false, 'leading quote must NOT trigger drop-cap')
  eq(isDropCapEligible('「中文引号」'), false, 'leading CJK bracket must NOT trigger drop-cap')
  eq(isDropCapEligible('一位主编点击发行'), false, 'leading CJK 一 must NOT trigger Western drop-cap')
  eq(isDropCapEligible('当调度器遇上锁'), false, 'leading CJK character must NOT trigger Western drop-cap')
  eq(isDropCapEligible('When packets drop'), true, 'leading ASCII letter triggers drop-cap')
  eq(isLeadAccentEligible('一位主编点击发行'), true, 'leading CJK character triggers refined .is-lead-opening bar')
  eq(isLeadAccentEligible('2026 年 12 月'), false, 'leading digit does NOT trigger .is-lead-opening')
  eq(isLeadAccentEligible('「中文引号」'), false, 'leading quote does NOT trigger .is-lead-opening')

  // Inline rich text: **bold**, *italic*, `code`, $inlineTex$ (shared MathML), [^1] clickable citation
  let clickedCite = 0
  const richNodes = renderInlineRichText(
    ui.h,
    '这是 **关键结论** 与 `PrismCore` 和 $E = mc^2$ 还有引用[^1]与 *斜体*。',
    {
      onCiteClick: (n) => {
        clickedCite = n
      },
    },
  )
  const richWrap = ui.h('p', null, richNodes)
  ok('inline rich text renders <strong>', ui.findNodes(richWrap, (n) => n.type === 'strong').length === 1)
  ok('inline rich text renders <em>', ui.findNodes(richWrap, (n) => n.type === 'em').length === 1)
  ok('inline rich text renders inline <code>', ui.findNodes(richWrap, (n) => n.type === 'code').length === 1)
  const mathSpan = ui.findNodes(richWrap, (n) => n.props && n.props['data-fm-math'] === 'inline')[0]
  ok(
    'inline rich text renders MathML via shared katex helper',
    Boolean(mathSpan && mathSpan.props.dangerouslySetInnerHTML.__html.includes('<math')),
  )
  const citeBtn = ui.findNodes(richWrap, (n) => n.type === 'button' && n.props['data-gazette-cite'] === '1')[0]
  ok('inline rich text renders clickable citation button [^1]', Boolean(citeBtn))
  citeBtn.props.onClick({ stopPropagation() {} })
  eq(clickedCite, 1, 'clicking [^1] invokes onCiteClick(1)')

  // Display equation block
  const eqNode = renderEquationBlock(ui.h, { tex: '\\frac{a}{b}', caption: '分式' })
  const eqHtml = JSON.stringify(eqNode)
  ok('renderEquationBlock renders display MathML <math', eqHtml.includes('<math') && eqHtml.includes('分式'))
  const badEqNode = renderEquationBlock(ui.h, { tex: '\\broken{', caption: '容错' })
  ok('renderEquationBlock tolerates malformed TeX without throwing', Boolean(badEqNode))

  // Lossless v1 -> v2 story block normalization
  const v1Story = {
    paragraphs: ['第一段', '第二段', '第三段'],
    figures: [
      { kind: 'image', path: 'a.png', caption: '图一' },
      { kind: 'infographic', chartKind: 'category-mix', caption: '图二' },
    ],
    pullQuote: '金句',
  }
  const normalizedBlocks = normalizeStoryBlocks(v1Story)
  eq(normalizedBlocks[0].type, 'figure', 'v1 normalizer puts first figure first')
  ok(
    'v1 normalizer preserves all paragraphs, both figures and pullQuote',
    normalizedBlocks.filter((b) => b.type === 'paragraph').length === 3 &&
      normalizedBlocks.filter((b) => b.type === 'figure').length === 2 &&
      normalizedBlocks.filter((b) => b.type === 'pullquote').length === 1,
  )

  // Shiki code block passes paperLight themeOverride to highlighter
  const highlightCalls = []
  const GazetteCodeBlock = createGazetteCodeBlock({
    h: ui.h,
    React: ui.React,
    highlighter: {
      async highlightCode(code, lang, themeOverride) {
        highlightCalls.push({ code, lang, themeOverride })
        return '<pre class="shiki"><code>highlighted</code></pre>'
      },
    },
    copyText: async () => true,
    onPreviewFile: () => {},
  })
  const codeLightTree = ui.render(
    GazetteCodeBlock,
    { path: 'src/a.js', lang: 'js', snippet: 'const x = 1\nconst y = 2', highlightLines: [2], paperLight: true },
    'code-light',
  )
  ok(
    'GazetteCodeBlock renders code wrapper',
    ui.findNodes(codeLightTree, (n) => n.props && n.props.className && n.props.className.includes('gazette-code-block'))
      .length === 1,
  )
  eq(
    highlightCalls[0] && highlightCalls[0].themeOverride,
    'github-light',
    'paperLight selects github-light Shiki theme',
  )

  // Offline sandboxed HTML widget (Review Focus #2)
  const srcDocDark = buildSandboxWidgetSrcDoc({
    html: '<div id="x">hi</div>',
    title: '演示',
    nonce: 'n-123',
    paperLight: false,
    accentColor: '#58c4dd',
  })
  const srcDocLight = buildSandboxWidgetSrcDoc({
    html: '<div id="x">hi</div>',
    title: '演示',
    nonce: 'n-123',
    paperLight: true,
    accentColor: '#e3120b',
  })
  ok(
    'sandbox srcDoc enforces strict offline CSP default-src none',
    srcDocDark.includes("default-src 'none'") && srcDocDark.includes("script-src 'unsafe-inline'"),
  )
  ok(
    'sandbox srcDoc injects dark & light theme CSS tokens',
    srcDocDark.includes('--gz-bg:') && srcDocLight.includes('#ffffff'),
  )

  const GazetteSandboxWidget = createGazetteSandboxWidget({ h: ui.h, React: ui.React })
  const widgetTree = ui.render(
    GazetteSandboxWidget,
    {
      title: '互动演示',
      caption: '拖动滑块',
      html: '<div>ok</div>',
      height: 260,
      paperLight: false,
      accentColor: '#58c4dd',
    },
    'widget-1',
  )
  const iframe = ui.findNodes(widgetTree, (n) => n.type === 'iframe')[0]
  ok('GazetteSandboxWidget renders sandboxed <iframe>', Boolean(iframe))
  eq(
    iframe.props.sandbox,
    'allow-scripts',
    'iframe sandbox strictly allows ONLY allow-scripts (never allow-same-origin)',
  )
}

// 6. Task 4: Story-scoped diff-balance & 5 new editorial vector diagram primitives (Review Focus #3)
{
  const scopedDiff = renderGazetteInfographic(ui.h, {
    chartKind: 'diff-balance',
    storyCommitHashes: ['aaa111'],
    git: {
      present: true,
      commits: [
        { hash: 'aaa1119999', shortHash: 'aaa1119', added: 120, removed: 30 },
        { hash: 'zzz9990000', shortHash: 'zzz9990', added: 300000, removed: 100000 },
      ],
      workingChanges: [{ relPath: 'noise.txt', added: 5000, removed: 2000 }],
    },
    caption: '本篇提交净增删',
  })
  const scopedText = ui.textOf(scopedDiff)
  ok(
    'story-scoped diff-balance sums ONLY evidenceCommits (+120 / -30) and ignores unrelated 300k repo history',
    scopedText.includes('+120') && scopedText.includes('-30') && !scopedText.includes('300'),
  )

  const flowFig = renderGazetteInfographic(ui.h, {
    chartKind: 'concept-flow',
    nodes: [
      { id: 'a', label: '输入事件' },
      { id: 'b', label: '状态分发', accent: true },
      { id: 'c', label: '视图重绘' },
    ],
    edges: [
      { from: 'a', to: 'b', label: 'dispatch' },
      { from: 'b', to: 'c' },
    ],
    caption: '核心单向数据流',
  })
  ok(
    'concept-flow renders HTML .gazette-flow-board with arrow <svg>, all node labels and edge label',
    ui.findNodes(flowFig, (n) => n.props && n.props.className && n.props.className.includes('gazette-flow-board'))
      .length === 1 &&
      ui.findNodes(flowFig, (n) => n.type === 'svg').length >= 1 &&
      ui.textOf(flowFig).includes('状态分发') &&
      ui.textOf(flowFig).includes('dispatch'),
  )
  const emptyEdgeFlow = renderGazetteInfographic(ui.h, {
    chartKind: 'concept-flow',
    nodes: [
      { id: 'x', label: '步骤一' },
      { id: 'y', label: '步骤二' },
    ],
    edges: [],
  })
  ok(
    'concept-flow handles empty edges without throwing',
    ui.findNodes(emptyEdgeFlow, (n) => n.type === 'svg').length >= 1,
  )

  const baFig = renderGazetteInfographic(ui.h, {
    chartKind: 'before-after',
    beforeTitle: '改造前：单把大锁',
    beforeItems: ['全局串行排队', '尾延迟飙升'],
    afterTitle: '改造后：分段无阻塞',
    afterItems: ['按槽并发写入', 'P99 稳定'],
    deltaSummary: 'P99 尾延迟降低 73%',
    caption: '锁架构前后对照',
  })
  ok(
    'before-after renders .gazette-before-after with both columns and deltaSummary',
    ui.findNodes(baFig, (n) => n.props && n.props.className && n.props.className.includes('gazette-before-after'))
      .length === 1 &&
      ui.textOf(baFig).includes('改造前：单把大锁') &&
      ui.textOf(baFig).includes('改造后：分段无阻塞') &&
      ui.textOf(baFig).includes('73%'),
  )

  const tlFig = renderGazetteInfographic(ui.h, {
    chartKind: 'evolution-timeline',
    events: [
      { step: 'V1', title: '单透镜原型', detail: '内嵌于画布' },
      { step: 'V2', title: '一核多镜', detail: '独立光谱插件' },
      { step: 'V3', title: '七大文风', detail: '专属排版与沙盒' },
    ],
    caption: '演进三部曲',
  })
  ok(
    'evolution-timeline renders milestone steps and titles',
    ui.findNodes(tlFig, (n) => n.props && n.props['data-gazette-chart'] === 'evolution-timeline').length === 1 &&
      ui.textOf(tlFig).includes('一核多镜') &&
      ui.textOf(tlFig).includes('V3'),
  )

  const statFig = renderGazetteInfographic(ui.h, {
    chartKind: 'stat-strip',
    stats: [
      { label: 'P99 延迟', value: '13 ms', delta: '-73%', tone: 'positive' },
      { label: '吞吐倍数', value: '4.2x', delta: '+320%', tone: 'accent' },
    ],
    caption: '核心性能指标',
  })
  ok(
    'stat-strip renders .gazette-stat-strip KPI cards with values & deltas',
    ui.findNodes(statFig, (n) => n.props && n.props.className && n.props.className.includes('gazette-stat-strip'))
      .length === 1 &&
      ui.textOf(statFig).includes('13 ms') &&
      ui.textOf(statFig).includes('-73%'),
  )

  const econFig = renderGazetteInfographic(ui.h, {
    chartKind: 'economist-chart',
    tag: 'LATENCY',
    title: '不同方案 P99 耗时',
    unit: 'ms',
    items: [
      { label: '全局锁', value: 48, highlight: false },
      { label: '分段队列', value: 13, highlight: true },
    ],
    caption: '数值越低越优',
  })
  const econJson = JSON.stringify(econFig)
  ok(
    'economist-chart renders .gazette-econ-chart with signature #E3120B red highlight & gridlines',
    econJson.includes('gazette-econ-chart') &&
      econJson.includes('#E3120B') &&
      ui.textOf(econFig).includes('LATENCY') &&
      ui.textOf(econFig).includes('分段队列'),
  )
}

// 7. Task 5: 7 tailored publication layouts, paper-light toggle, quick reprint-with-voice, filename-only chips & v1 compat (Review Focus #4 & #5)
{
  const voicePitchCalls = []
  const previewCalls = []
  const makeVoiceTree = (voiceStyle, customIssue, key) => {
    const lens = createGazetteClientLens({
      h: ui.h,
      React: ui.React,
      prismClient: {
        startGazettePitch: async (wId, opts) => {
          voicePitchCalls.push({ wId, opts })
        },
        fastPublishGazette: async () => {},
        selectGazetteIssue: async () => {},
        saveGazetteEditorial: async () => {},
        openSettings: () => {},
        openGitDiff: () => {},
        loadGazetteFigure: async () => ({ ok: false }),
      },
      onPreviewFile: (wId, fullPath) => {
        previewCalls.push({ wId, fullPath })
      },
    })
    const issue = customIssue || {
      id: `gz-${voiceStyle}`,
      issueLabel: 'NO.05',
      createdAt: 1733000000000,
      narrativeStance: 'independent',
      toneStyle: voiceStyle,
      payload: {
        schemaVersion: 2,
        lensId: 'gazette',
        voiceStyle,
        mastheadTitle: `《${voiceStyle} 专刊》`,
        editionSummary: '测试导读摘要',
        leadStory: {
          kicker: '系统架构',
          headline: '当调度器遇上分段队列',
          deck: '核心突破导读 Standfirst',
          punchline: '把写锁拆到分段队列，尾延迟直降 73%',
          punchlineHighlights: ['分段队列', '73%'],
          narrativeStance: 'independent',
          blocks: [
            { type: 'paragraph', text: '这是一段以汉字开头并带引用[^1]的正文。' },
            {
              type: 'callout',
              variant: voiceStyle === '3b1b' ? 'ponder' : 'in-brief',
              title: voiceStyle === '3b1b' ? '停下来想想' : 'In Brief',
              text: '要点提示',
              items: ['结论一'],
            },
            { type: 'equation', tex: 'E = mc^2', caption: '核心公式' },
          ],
          references: [{ index: 1, path: 'src/engine.js', label: '引擎调度核心' }],
          evidencePaths: ['src/engine.js'],
          evidenceCommits: ['aaa111'],
        },
        columns: [
          {
            kicker: '延伸展板',
            headline: '第二展板主题',
            punchline: '副展板核心断言',
            punchlineHighlights: ['核心断言'],
            blocks: [{ type: 'paragraph', text: '第二篇内容。' }],
            evidencePaths: ['docs/spec.md'],
            evidenceCommits: [],
          },
        ],
        briefs: [{ title: '快讯标题', text: '快讯内容', evidencePaths: ['src/engine.js'], evidenceCommits: [] }],
      },
    }
    const View = (p) => lens.renderCanvas(p)
    const props = {
      win: { id: 'w-v2', path: 'D:\\Repo', prismOpen: true, prismLens: 'gazette' },
      winState: { loading: false, generating: false },
      currentPath: 'D:\\Repo',
      data: {
        rootPath: 'D:\\Repo',
        stats: { totalFiles: 20 },
        spectrum: [{ key: 'code', label: '代码', count: 16, color: '#38bdf8' }],
        git: {
          present: true,
          branch: 'main',
          commits: [{ hash: 'aaa111', shortHash: 'aaa111', added: 50, removed: 10 }],
        },
        gazette: {
          hasInitializedGazette: true,
          editorialConfig: { mastheadTitle: '', narrativeStance: 'independent', toneStyle: voiceStyle },
          currentIssue: issue,
          issuesList: [issue],
          freshFileCount: 2,
        },
      },
    }
    return { View, props, tree: ui.render(View, props, key) }
  }

  for (const v of ['feature', 'economist', 'sciam', '3b1b', 'engblog', 'nature', 'poster']) {
    const { tree } = makeVoiceTree(v, null, `layout-${v}`)
    const sheet = ui.findNodes(tree, (n) => n.props && n.props['data-gazette-layout'] === v)[0]
    ok(`voice ${v} stamps data-gazette-layout="${v}"`, Boolean(sheet))
  }

  // Poster: Hero Punchline + keyword <mark> + multi-topic board tabs + ZERO news briefs
  const posterOut = makeVoiceTree('poster', null, 'check-poster')
  ok(
    'poster renders Hero Punchline with highlighted <mark> keywords',
    ui.findNodes(posterOut.tree, (n) => n.props && n.props['data-gazette-poster-punchline'] === '1').length === 1 &&
      ui.findNodes(posterOut.tree, (n) => n.type === 'mark').length >= 1,
  )
  eq(
    ui.findNodes(posterOut.tree, (n) => n.props && n.props['data-gazette-poster-tab'] !== undefined).length,
    2,
    'poster renders board tabs for multi-topic issue',
  )
  eq(
    ui.findNodes(posterOut.tree, (n) => n.props && n.props.className && n.props.className.includes('gazette-briefs'))
      .length,
    0,
    'poster hides news briefs',
  )

  // 3b1b: Pause & Ponder callout + ZERO news briefs
  const b1bOut = makeVoiceTree('3b1b', null, 'check-3b1b')
  ok(
    '3b1b renders Pause & Ponder callout',
    ui.findNodes(b1bOut.tree, (n) => n.props && n.props['data-gazette-callout'] === 'ponder').length === 1,
  )
  eq(
    ui.findNodes(b1bOut.tree, (n) => n.props && n.props.className && n.props.className.includes('gazette-briefs'))
      .length,
    0,
    '3b1b hides news briefs',
  )

  // Nature: Standfirst, In Brief, clickable [^1], numbered bottom references
  const natureOut = makeVoiceTree('nature', null, 'check-nature')
  ok(
    'nature renders bold Standfirst & In Brief & numbered references',
    ui.findNodes(natureOut.tree, (n) => n.props && n.props['data-gazette-standfirst'] === '1').length === 1 &&
      ui.findNodes(natureOut.tree, (n) => n.props && n.props['data-gazette-callout'] === 'in-brief').length === 1 &&
      ui.findNodes(natureOut.tree, (n) => n.props && n.props['data-gazette-references'] === '1').length === 1,
  )
  const natureCite = ui.findNodes(natureOut.tree, (n) => n.type === 'button' && n.props['data-gazette-cite'] === '1')[0]
  ok('nature renders clickable [^1] citation', Boolean(natureCite))
  natureCite.props.onClick({ stopPropagation() {} })
  ok(
    'clicking [^1] in nature opens referenced local file preview',
    previewCalls.some((c) => c.fullPath.endsWith('engine.js')),
  )

  // Economist: signature red-tag top rules
  const econOut = makeVoiceTree('economist', null, 'check-economist')
  ok(
    'economist renders signature red-tag markers',
    ui.findNodes(econOut.tree, (n) => n.props && n.props['data-gazette-econ-tag'] === '1').length >= 1,
  )

  // Dual surface paper-light toggle + quick reprint-with-voice + filename-only evidence chips (Review Focus #5)
  const featOut = makeVoiceTree('feature', null, 'check-paper-reprint')
  const sheetBefore = ui.findNodes(featOut.tree, (n) => n.props && n.props['data-gazette-paper'])[0]
  eq(sheetBefore && sheetBefore.props['data-gazette-paper'], 'dark', 'sheet starts in dark surface mode')
  const paperBtn = ui.findNodes(
    featOut.tree,
    (n) => n.type === 'button' && n.props['data-gazette-action'] === 'toggle-paper-mode',
  )[0]
  ok('masthead renders paper-light/dark toggle button', Boolean(paperBtn))
  paperBtn.props.onClick()
  const treeAfterPaper = ui.render(featOut.View, featOut.props, 'check-paper-reprint')
  const sheetAfter = ui.findNodes(treeAfterPaper, (n) => n.props && n.props['data-gazette-paper'])[0]
  eq(
    sheetAfter && sheetAfter.props['data-gazette-paper'],
    'light',
    'clicking paper toggle switches data-gazette-paper to light',
  )

  const reprintSelect = ui.findNodes(
    treeAfterPaper,
    (n) => n.type === 'select' && n.props['data-gazette-reprint-voice'] === '1',
  )[0]
  ok('masthead renders quick reprint-with-voice select', Boolean(reprintSelect))
  reprintSelect.props.onChange({ target: { value: '3b1b' } })
  eq(
    voicePitchCalls[voicePitchCalls.length - 1],
    { wId: 'w-v2', opts: { path: 'D:\\Repo', reprintCurrent: true, toneStyle: '3b1b' } },
    'selecting a new voice invokes startGazettePitch with reprintCurrent:true & toneStyle',
  )

  // Filename-only evidence chip with full relative path in title
  const evChip = ui.findNodes(
    treeAfterPaper,
    (n) => n.type === 'button' && n.props['data-gazette-evidence-file'] === 'src/engine.js',
  )[0]
  ok(
    'evidence file chip displays filename-only (engine.js) and keeps full path in title',
    Boolean(
      evChip &&
      ui.textOf(evChip).includes('engine.js') &&
      !ui.textOf(evChip).includes('src/engine.js') &&
      String(evChip.props.title).includes('src/engine.js'),
    ),
  )

  // Legacy schemaVersion: 1 issue renders cleanly and NEVER applies drop-cap to leading digit 2026
  const legacyV1Issue = {
    id: 'gz-legacy-1',
    issueLabel: 'NO.01',
    createdAt: 1733000000000,
    narrativeStance: 'independent',
    toneStyle: 'accessible',
    payload: {
      schemaVersion: 1,
      lensId: 'gazette',
      mastheadTitle: '《旧版 V1 刊》',
      editionSummary: '旧版兼容测试',
      leadStory: {
        kicker: '旧闻',
        headline: '旧版存档兼容性验证',
        deck: '旧版导语',
        paragraphs: ['2026 年 12 月 1 日，旧版段落以数字开头。', '第二段内容。'],
        pullQuote: '旧版金句',
        figures: [],
        evidencePaths: ['src/engine.js'],
        evidenceCommits: [],
      },
      columns: [],
      briefs: [],
    },
  }
  const legacyOut = makeVoiceTree('feature', legacyV1Issue, 'check-legacy-v1')
  eq(
    ui.findNodes(legacyOut.tree, (n) => n.props && n.props.className && n.props.className.includes('is-dropcap'))
      .length,
    0,
    'legacy v1 paragraph starting with digit 2026 must NOT receive .is-dropcap',
  )
}

// 8. Task 6: 7-archetype dual-surface CSS & shared MathML CSS contract (zero backdrop-filter / content-visibility inside .gazette-*)
{
  for (const layout of ['feature', 'economist', 'sciam', '3b1b', 'engblog', 'nature', 'poster']) {
    ok(
      `SHARED_CSS defines [data-gazette-layout="${layout}"] skin`,
      SHARED_CSS.includes(`[data-gazette-layout="${layout}"]`),
    )
  }
  ok(
    'SHARED_CSS defines paper-light mode [data-gazette-paper="light"]',
    SHARED_CSS.includes('[data-gazette-paper="light"]'),
  )
  for (const cls of [
    '.gazette-callout',
    '.gazette-equation',
    '.gazette-code-block',
    '.gazette-widget-frame',
    '.gazette-before-after',
    '.gazette-stat-strip',
    '.gazette-econ-chart',
    '.gazette-poster-board',
    '.fm-math-inline',
    '.fm-math-block',
  ]) {
    ok(`SHARED_CSS defines ${cls}`, SHARED_CSS.includes(cls))
  }
  const gazetteLines = SHARED_CSS.split('\n').filter(
    (line) => line.includes('.gazette-') || line.includes('data-gazette-'),
  )
  ok(
    'every .gazette-* CSS rule in SHARED_CSS has ZERO backdrop-filter and ZERO content-visibility',
    gazetteLines.length > 0 &&
      gazetteLines.every((line) => !line.includes('backdrop-filter') && !line.includes('content-visibility')),
  )
}

// 9. Whole-branch review TDD regressions (Critical #1 + Important #2, #3, #5, #6, #7)
{
  // Critical #1: Paper-light overrides for masthead .prism-action-btn, .prism-action-btn.primary, .gazette-col-deck & poster labels
  ok(
    'SHARED_CSS styles .prism-action-btn inside [data-gazette-paper="light"] for high legibility',
    SHARED_CSS.includes('.gazette-sheet[data-gazette-paper="light"] .prism-action-btn') &&
      SHARED_CSS.includes('.gazette-sheet[data-gazette-paper="light"] .prism-action-btn.primary') &&
      SHARED_CSS.includes('.gazette-sheet[data-gazette-paper="light"] .gazette-col-deck') &&
      SHARED_CSS.includes('.gazette-sheet[data-gazette-paper="light"] .gazette-poster-kicker'),
  )

  // Important #2: GazetteCodeBlock invokes highlightLines (preserving Shiki color + themeOverride) when highlightLines is non-empty
  const hlLineCalls = []
  const GazetteCodeWithLines = createGazetteCodeBlock({
    h: ui.h,
    React: ui.React,
    highlighter: {
      async highlightCode() {
        return '<pre>code</pre>'
      },
      async highlightLines(code, lang, themeOverride) {
        hlLineCalls.push({ code, lang, themeOverride })
        return ['<span style="color:#d73a49">const</span> x = 1', '<span style="color:#d73a49">const</span> y = 2']
      },
    },
    copyText: async () => true,
    onPreviewFile: () => {},
  })
  ui.render(
    GazetteCodeWithLines,
    { path: 'src/a.js', lang: 'js', snippet: 'const x = 1\nconst y = 2', highlightLines: [2], paperLight: true },
    'code-hl-lines',
  )
  await Promise.resolve()
  const hlTreeAfter = ui.render(
    GazetteCodeWithLines,
    { path: 'src/a.js', lang: 'js', snippet: 'const x = 1\nconst y = 2', highlightLines: [2], paperLight: true },
    'code-hl-lines',
  )
  ok('GazetteCodeBlock calls highlighter.highlightLines when highlightLines is non-empty', hlLineCalls.length >= 1)
  eq(hlLineCalls[0].themeOverride, 'github-light', 'highlightLines receives paperLight themeOverride')
  ok(
    'GazetteCodeBlock renders Shiki line HTML alongside .is-highlighted row',
    JSON.stringify(hlTreeAfter).includes('color:#d73a49') &&
      ui.findNodes(hlTreeAfter, (n) => n.props && n.props.className && n.props.className.includes('is-highlighted'))
        .length === 1,
  )

  // Important #3: buildSandboxWidgetSrcDoc installs window.onerror in <head> BEFORE untrusted #gz-widget-root HTML
  const orderedDoc = buildSandboxWidgetSrcDoc({
    html: '<script>throw new Error("boom")</script><!--',
    title: 'trap',
    nonce: 'n-order',
    paperLight: false,
    accentColor: '#58c4dd',
  })
  ok(
    'window.onerror trap is installed BEFORE #gz-widget-root untrusted HTML',
    orderedDoc.indexOf('window.onerror') > 0 &&
      orderedDoc.indexOf('window.onerror') < orderedDoc.indexOf('gz-widget-root'),
  )

  // Important #5: Gazette inline rich text handles **bold $E=mc^2$** and $a * b$ and $c * d$ without breaking math
  const boldMathNodes = renderInlineRichText(ui.h, '重点 **公式 $E=mc^2$** 与 $a * b$ 和 $c * d$。')
  const boldMathWrap = ui.h('p', null, boldMathNodes)
  const boldMathFlat = JSON.stringify(boldMathWrap)
  ok(
    'Gazette inline rich text renders MathML inside **bold $E=mc^2$**',
    ui.findNodes(boldMathWrap, (n) => n.type === 'strong').length === 1 &&
      ui.findNodes(boldMathWrap, (n) => n.props && n.props['data-fm-math'] === 'inline').length === 3,
  )
  ok(
    'Gazette inline rich text does NOT tear apart $a * b$ and $c * d$ into <em>',
    !boldMathFlat.includes('"type":"em"'),
  )

  // Important #6: gazette-issue-select displays voiceStyle label so reprinted editions are distinguishable
  const lensForSelect = createGazetteClientLens({
    h: ui.h,
    React: ui.React,
    prismClient: { openSettings: () => {} },
  })
  const issueA = {
    id: 'iss-a',
    issueLabel: 'NO.01',
    createdAt: 1733000000000,
    toneStyle: 'feature',
    payload: {
      schemaVersion: 2,
      voiceStyle: 'feature',
      leadStory: { headline: 'A', blocks: [{ type: 'paragraph', text: 'A' }] },
      columns: [],
      briefs: [],
    },
  }
  const issueB = {
    id: 'iss-b',
    issueLabel: 'NO.01',
    createdAt: 1733000010000,
    toneStyle: '3b1b',
  }
  const selectTree = ui.render(
    (p) => lensForSelect.renderCanvas(p),
    {
      win: { id: 'w-sel', path: 'D:\\Repo', prismOpen: true, prismLens: 'gazette' },
      winState: {},
      currentPath: 'D:\\Repo',
      data: {
        rootPath: 'D:\\Repo',
        stats: { totalFiles: 1 },
        gazette: {
          hasInitializedGazette: true,
          editorialConfig: { toneStyle: 'feature' },
          currentIssue: issueA,
          issuesList: [issueA, issueB],
        },
      },
    },
    'issue-select-voice',
  )
  const issueSelectEl = ui.findNodes(
    selectTree,
    (n) => n.type === 'select' && n.props['data-gazette-issue-select'] === '1',
  )[0]
  ok(
    'gazette-issue-select options include voice labels to distinguish reprinted editions',
    Boolean(
      issueSelectEl && ui.textOf(issueSelectEl).includes('深度特写') && ui.textOf(issueSelectEl).includes('直觉课'),
    ),
  )

  // Important #7: commit-pulse stays strictly story-scoped even for 1 linked commit (never leaks 10 unrelated repo commits)
  const tenCommits = Array.from({ length: 10 }, (_, i) => ({
    hash: `commit${i}00000`,
    shortHash: `commit${i}`,
    added: 10 + i,
    removed: 2,
  }))
  const oneCommitPulse = renderGazetteInfographic(ui.h, {
    chartKind: 'commit-pulse',
    storyCommitHashes: ['commit0'],
    git: { present: true, commits: tenCommits },
  })
  eq(
    ui.findNodes(oneCommitPulse, (n) => n.type === 'rect').length,
    1,
    'commit-pulse with 1 linked story commit renders ONLY 1 scoped bar (not all 10 repo commits)',
  )
  const missingCommitPulse = renderGazetteInfographic(ui.h, {
    chartKind: 'commit-pulse',
    storyCommitHashes: ['deadbeef99'],
    git: { present: true, commits: tenCommits },
  })
  eq(
    ui.findNodes(missingCommitPulse, (n) => n.type === 'rect').length,
    0,
    'commit-pulse with unmatched storyCommitHashes does NOT fall back to unrelated repo commits',
  )
}

// 10. Task B: HTML/CSS concept-flow auto-vertical for >=4 nodes/long text, non-stretching SVG charts w/ clipping & nested bold+code fix
{
  const fourLongFlow = renderGazetteInfographic(ui.h, {
    chartKind: 'concept-flow',
    nodes: [
      { id: '1', label: '扫描与去重', sub: '指纹三元组 + commit SHA' },
      { id: '2', label: '信号计分', sub: '文件 + min(8,提交) + 点名×2' },
      { id: '3', label: '篇数上限', sub: '0 / 1 / 1..3 / 1..4', accent: true },
      { id: '4', label: '零增量闸门', sub: '0 次模型调用' },
    ],
    edges: [
      { from: '1', to: '2', label: '仅剩新鲜素材' },
      { from: '2', to: '3', label: '按体量收窄' },
      { from: '3', to: '4', label: '三者皆空则归零' },
    ],
    caption: '四道判定链路',
  })
  eq(
    fourLongFlow.props['data-gazette-flow-dir'],
    'vertical',
    '4-node flow with long sub-labels switches to vertical HTML card chain to prevent overflow/collision',
  )
  eq(
    ui.findNodes(
      fourLongFlow,
      (n) => n.props && n.props.className && String(n.props.className).split(/\s+/).includes('gazette-flow-node'),
    ).length,
    4,
    'HTML concept-flow renders 4 distinct .gazette-flow-node cards',
  )
  eq(
    ui.findNodes(
      fourLongFlow,
      (n) => n.props && n.props.className && n.props.className.includes('gazette-flow-edge-label'),
    ).length,
    3,
    'HTML concept-flow renders all 3 edge labels as dedicated badges (zero border collision)',
  )

  // Economist chart truncates long labels cleanly + attaches <title> tooltip + caps SVG 1:1 maxWidth
  const longLabelEcon = renderGazetteInfographic(ui.h, {
    chartKind: 'economist-chart',
    tag: 'PERF',
    title: '超长标签裁剪与防拉伸验证',
    unit: 'ms',
    items: [
      { label: '这是一个非常非常长的中文指标名称用来测试自动裁剪不会溢出边界', value: 88, highlight: true },
      { label: '基线版本', value: 42 },
    ],
  })
  const econSvg = ui.findNodes(longLabelEcon, (n) => n.type === 'svg')[0]
  ok(
    'economist-chart locks SVG maxWidth to avoid 1.5x text blow-up',
    Boolean(econSvg && econSvg.props.style && econSvg.props.style.maxWidth),
  )
  ok(
    'economist-chart clips long label with ellipsis while keeping full label in <title>',
    ui.textOf(longLabelEcon).includes('…') &&
      ui.findNodes(longLabelEcon, (n) => n.type === 'title' && ui.textOf(n).includes('不会溢出边界')).length >= 1,
  )

  // Image 1 bug regression: nested inline code inside **bold** must render <code> instead of literal backticks
  const boldCodeNodes = renderInlineRichText(
    ui.h,
    'Client 侧用 `allow-scripts` 但**绝不加 `allow-same-origin`** 的沙盒',
  )
  const boldCodeWrap = ui.h('p', null, boldCodeNodes)
  const strongEl = ui.findNodes(boldCodeWrap, (n) => n.type === 'strong')[0]
  ok(
    'nested inline code inside **bold** renders <code> cleanly without literal backticks',
    Boolean(strongEl) &&
      ui.findNodes(strongEl, (n) => n.type === 'code' && ui.textOf(n) === 'allow-same-origin').length === 1 &&
      !ui.textOf(strongEl).includes('`'),
  )
}

// 11. Task C: Client region forwarding + LRU key isolation, shape-aware alternating float wrap, poster exclusion & click-to-zoom ImageLightbox
{
  const figRpcCalls = []
  const store = createStore({ React: ui.React })
  store.patch({ info: { prism: true } })
  const client = createPrismClient({
    getState: store.getState,
    patch: store.patch,
    patchWindow: () => {},
    windowById: () => null,
    rpc: async (action, body) => {
      figRpcCalls.push({ action, body })
      return {
        ok: true,
        mime: 'image/png',
        dataUrl: `data:image/png;base64,${body.region || 'full'}`,
        page: body.page || 1,
        pages: 10,
        width: body.region === 'top' ? 1200 : 720,
        height: body.region === 'top' ? 540 : 1020,
        region: body.region || 'full',
      }
    },
  })
  const fullRes = await client.loadGazetteFigure({ path: 'D:\\Repo', relPath: 'paper.pdf', page: 8, region: 'full' })
  const topRes = await client.loadGazetteFigure({ path: 'D:\\Repo', relPath: 'paper.pdf', page: 8, region: 'top' })
  const topResCached = await client.loadGazetteFigure({
    path: 'D:\\Repo',
    relPath: 'paper.pdf',
    page: 8,
    region: 'top',
  })
  eq(figRpcCalls.length, 2, 'loadGazetteFigure caches by (path, relPath, page, region) so full and top do not collide')
  eq(figRpcCalls[1].body.region, 'top', 'loadGazetteFigure forwards region to prismConfig renderFigure RPC')
  eq(fullRes.dataUrl, 'data:image/png;base64,full', 'full region returns full dataUrl')
  eq(topRes.dataUrl, 'data:image/png;base64,top', 'top region returns top dataUrl')
  eq(topResCached.dataUrl, 'data:image/png;base64,top', 'repeat top region hits LRU cache')

  // Shape-aware alternating float wrap + click-to-zoom Lightbox + open-source button
  const figLoadCalls = []
  const openSourceCalls = []
  const lightboxPropsSeen = []
  const FakeImageLightbox = (p) => {
    lightboxPropsSeen.push(p)
    return ui.h('div', { className: 'native-image-lightbox', 'data-native-lightbox': '1' }, p.alt)
  }

  const makeFloatLens = (withNativeLightbox) =>
    createGazetteClientLens({
      h: ui.h,
      React: ui.React,
      uiPrimitives: withNativeLightbox ? { ImageLightbox: FakeImageLightbox } : null,
      prismClient: {
        loadGazetteFigure: async (args) => {
          figLoadCalls.push(args)
          if (args.relPath === 'wide.png') {
            return { ok: true, dataUrl: 'data:image/png;base64,WIDE', width: 1200, height: 600, region: 'full' }
          }
          return {
            ok: true,
            dataUrl: `data:image/png;base64,DOC_${args.page}`,
            page: args.page || 1,
            pages: 12,
            width: 720,
            height: 1020,
            region: args.region || 'full',
          }
        },
        openSettings: () => {},
        openGitDiff: () => {},
      },
      onPreviewFile: (wId, fullPath) => {
        openSourceCalls.push({ wId, fullPath })
      },
    })

  const longProseA1 =
    '紧跟在竖版文档页之后的第一段正文需要具备真实报道的篇幅长度，以便文字在插图左侧顺滑换行并完整平衡插图高度。编辑部在核验原始实验页时，逐项对照了每张表里的梯度峰值、显存占用、单步算力开销与吞吐波动，并确认双随机投影在四流并行配置下没有引入任何额外通信瓶颈。'
  const longProseA2 =
    '紧接着展开第二段正文，进一步说明这套流形约束在两万步长程训练中的稳定性表现，以及它在单流退化情形下如何精确还原为标准恒等映射，同时核对实验附录中的消融对照组、热身阶段曲线与学习率退火记录，确保图文两栏在底部区域自然齐平而不留任何刺眼空白。'
  const longProseB1 =
    '紧跟在竖向流程图之后的第三段正文同样给出完整的机制拆解：先经由源指纹三元组筛出真正变动过的新鲜素材，再按文件体量、近期提交数与编辑点名选题加权计算动态信号分值，从而精确决定本期究竟应排出一篇、两篇还是四篇深度报道，彻底杜绝无米之炊的强行凑数。'
  const longProseB2 =
    '当三项输入信号全部归零时，零增量闸门会在宿主代码层直接截断发刊流程，既不发起多余的模型调用，也不为了凑出报纸版面去重复改写旧闻；只有当编辑主动在定稿台点名关注某份旧文档，或者磁盘上有新的文件改动入账时，闸门才会重新放行进入本期选题池。'
  const floatStoryBlocks = [
    { type: 'figure', kind: 'doc-page', path: 'paper.pdf', page: 8, region: 'full', caption: '第 8 页竖版原文' },
    { type: 'paragraph', text: longProseA1 },
    { type: 'paragraph', text: longProseA2 },
    { type: 'figure', kind: 'image', path: 'wide.png', caption: '宽幅横图不应浮动' },
    { type: 'paragraph', text: '横幅宽图之后的第二段正文。' },
    {
      type: 'figure',
      kind: 'concept-flow',
      nodes: [
        { id: '1', label: '扫描与去重', sub: '指纹三元组 + commit SHA' },
        { id: '2', label: '信号计分', sub: '文件 + min(8,提交) + 点名×2' },
        { id: '3', label: '篇数上限', sub: '0 / 1 / 1..3 / 1..4', accent: true },
        { id: '4', label: '零增量闸门', sub: '0 次模型调用' },
      ],
      edges: [
        { from: '1', to: '2', label: '仅剩新鲜素材' },
        { from: '2', to: '3', label: '按体量收窄' },
        { from: '3', to: '4', label: '三者皆空则归零' },
      ],
      caption: '竖向流程图应交替浮动到左侧',
    },
    { type: 'paragraph', text: longProseB1 },
    { type: 'paragraph', text: longProseB2 },
    {
      type: 'figure',
      kind: 'doc-page',
      path: 'paper.pdf',
      page: 9,
      region: 'full',
      caption: '文末配图无后续段落不浮动',
    },
  ]

  const buildFloatProps = (voiceStyle) => ({
    win: { id: 'w-float', path: 'D:\\Repo', prismOpen: true, prismLens: 'gazette' },
    winState: { loading: false, generating: false },
    currentPath: 'D:\\Repo',
    data: {
      rootPath: 'D:\\Repo',
      stats: { totalFiles: 10 },
      spectrum: [],
      git: { present: false, commits: [] },
      gazette: {
        hasInitializedGazette: true,
        editorialConfig: { mastheadTitle: '', narrativeStance: 'independent', toneStyle: voiceStyle },
        currentIssue: {
          id: `iss-float-${voiceStyle}`,
          issueLabel: 'NO.09',
          createdAt: 1733000000000,
          narrativeStance: 'independent',
          toneStyle: voiceStyle,
          payload: {
            schemaVersion: 2,
            lensId: 'gazette',
            voiceStyle,
            mastheadTitle: '《环绕排版测试》',
            leadStory: {
              kicker: '视觉排布',
              headline: '插图按形态自动环绕',
              deck: '测试竖图、横图、竖向流程图与文末图的浮动规则',
              punchline: '海报模式下禁止浮动环绕',
              blocks: floatStoryBlocks,
              evidencePaths: ['paper.pdf'],
              evidenceCommits: [],
            },
            columns: [],
            briefs: [],
          },
        },
        issuesList: [],
        freshFileCount: 0,
      },
    },
  })

  const nativeLens = makeFloatLens(true)
  const nativeView = (p) => nativeLens.renderCanvas(p)
  const floatProps = buildFloatProps('sciam')
  ui.render(nativeView, floatProps, 'float-sciam')
  await Promise.resolve()
  const floatTree = ui.render(nativeView, floatProps, 'float-sciam')

  const doc8Fig = ui.findNodes(
    floatTree,
    (n) => n.type === 'figure' && n.props['data-gazette-figure-path'] === 'paper.pdf' && ui.textOf(n).includes('P.8'),
  )[0]
  const wideFig = ui.findNodes(
    floatTree,
    (n) => n.type === 'figure' && n.props['data-gazette-figure-path'] === 'wide.png',
  )[0]
  const flowFloatFig = ui.findNodes(
    floatTree,
    (n) => n.type === 'figure' && n.props['data-gazette-chart'] === 'concept-flow',
  )[0]
  const tailDoc9Fig = ui.findNodes(
    floatTree,
    (n) => n.type === 'figure' && n.props['data-gazette-figure-path'] === 'paper.pdf' && ui.textOf(n).includes('P.9'),
  )[0]

  ok(
    'portrait doc-page followed by prose receives is-float-right',
    Boolean(
      doc8Fig &&
      String(doc8Fig.props.className).includes('is-float-right') &&
      doc8Fig.props['data-gazette-float'] === 'right',
    ),
  )
  ok(
    'wide landscape image receives is-block-wide (never floated)',
    Boolean(
      wideFig &&
      String(wideFig.props.className).includes('is-block-wide') &&
      wideFig.props['data-gazette-float'] === 'none',
    ),
  )
  ok(
    'vertical concept-flow followed by prose alternates to is-float-left',
    Boolean(
      flowFloatFig &&
      String(flowFloatFig.props.className).includes('is-float-left') &&
      flowFloatFig.props['data-gazette-float'] === 'left',
    ),
  )
  ok(
    'tail portrait doc-page with no following paragraph stays is-block-wide',
    Boolean(
      tailDoc9Fig &&
      String(tailDoc9Fig.props.className).includes('is-block-wide') &&
      tailDoc9Fig.props['data-gazette-float'] === 'none',
    ),
  )

  // Click-to-zoom ImageLightbox (native uiPrimitives) + open-source button
  const zoomBtn = ui.findNodes(doc8Fig, (n) => n.type === 'button' && n.props['data-gazette-figure-zoom'] === '1')[0]
  ok('loaded photo/PDF figure renders clickable zoom button', Boolean(zoomBtn))
  zoomBtn.props.onClick({ stopPropagation() {} })
  const zoomedTree = ui.render(nativeView, floatProps, 'float-sciam')
  ok(
    'clicking figure zoom button opens uiPrimitives.ImageLightbox with dataUrl',
    ui.findNodes(zoomedTree, (n) => n.props && n.props['data-native-lightbox'] === '1').length === 1 &&
      lightboxPropsSeen.some((p) => p.src === 'data:image/png;base64,DOC_8'),
  )

  const openSourceBtn = ui.findNodes(
    doc8Fig,
    (n) => n.type === 'button' && n.props['data-gazette-open-source'] === '1',
  )[0]
  ok('photo/PDF figure caption includes clickable open-source button', Boolean(openSourceBtn))
  openSourceBtn.props.onClick({ stopPropagation() {} })
  ok(
    'clicking open-source button previews original local file via onPreviewFile',
    openSourceCalls.some((c) => c.wId === 'w-float' && c.fullPath.endsWith('paper.pdf')),
  )

  // Fallback lightbox when uiPrimitives is absent
  const fallbackLens = makeFloatLens(false)
  const fallbackView = (p) => fallbackLens.renderCanvas(p)
  ui.render(fallbackView, floatProps, 'float-fallback')
  await Promise.resolve()
  const fbTree1 = ui.render(fallbackView, floatProps, 'float-fallback')
  const fbZoomBtn = ui.findNodes(fbTree1, (n) => n.type === 'button' && n.props['data-gazette-figure-zoom'] === '1')[0]
  fbZoomBtn.props.onClick({ stopPropagation() {} })
  const fbTree2 = ui.render(fallbackView, floatProps, 'float-fallback')
  ok(
    'when uiPrimitives is absent, clicking zoom opens fallback .gazette-lightbox-backdrop dialog',
    ui.findNodes(
      fbTree2,
      (n) => n.props && n.props.className && String(n.props.className).includes('gazette-lightbox-backdrop'),
    ).length === 1,
  )

  // Poster mode NEVER floats any figure
  const posterFloatProps = buildFloatProps('poster')
  ui.render(nativeView, posterFloatProps, 'float-poster')
  await Promise.resolve()
  const posterFloatTree = ui.render(nativeView, posterFloatProps, 'float-poster')
  eq(
    ui.findNodes(
      posterFloatTree,
      (n) =>
        n.type === 'figure' &&
        (String(n.props.className || '').includes('is-float-right') ||
          String(n.props.className || '').includes('is-float-left')),
    ).length,
    0,
    'poster layout disables figure floating completely',
  )
}

// 12. Task D: Float-wrap flow-root, HTML concept-flow cards, zero-gray-bar zoom frames & Lightbox CSS contract
{
  ok(
    'SHARED_CSS uses display:flow-root on .gazette-story-body so floated figures genuinely wrap prose',
    SHARED_CSS.includes('.gazette-story-body{display:flow-root'),
  )
  for (const selector of [
    '.gazette-figure.is-float-right',
    '.gazette-figure.is-float-left',
    '.gazette-figure.is-block-wide',
    '.gazette-flow-board',
    '.gazette-flow-node',
    '.gazette-flow-edge-label',
    '.gazette-figure-img-btn',
    '.gazette-figure-open-btn',
    '.gazette-lightbox-backdrop',
    '.gazette-sheet[data-gazette-paper="light"] .gazette-flow-node',
    '.gazette-sheet[data-gazette-paper="light"] .gazette-figure-open-btn',
  ]) {
    ok(`SHARED_CSS defines ${selector}`, SHARED_CSS.includes(selector))
  }
}

// 13. V2.1 pro-review TDD regressions (Critical #1/#2 + Important #3/#4/#5/#6 + Nits)
{
  // Critical #1 & #2: onOpenImageLightbox routes fallback clicks to top-level DialogHost (outside .fm-win stacking context),
  // and inline standalone fallback registers Escape keydown dismissal cleanly.
  const hostLightboxCalls = []
  const lensWithHostLightbox = createGazetteClientLens({
    h: ui.h,
    React: ui.React,
    uiPrimitives: null,
    onOpenImageLightbox: (payload) => hostLightboxCalls.push(payload),
    prismClient: {
      loadGazetteFigure: async () => ({
        ok: true,
        dataUrl: 'data:image/png;base64,HOST_LB',
        page: 2,
        width: 700,
        height: 1000,
      }),
      openSettings: () => {},
      openGitDiff: () => {},
    },
  })
  const lbProps = {
    win: { id: 'w-lb', path: 'D:\\RepoA', prismOpen: true, prismLens: 'gazette' },
    winState: { loading: false, generating: false },
    currentPath: 'D:\\RepoA',
    data: {
      rootPath: 'D:\\RepoA',
      stats: { totalFiles: 2 },
      gazette: {
        hasInitializedGazette: true,
        editorialConfig: { toneStyle: 'sciam' },
        currentIssue: {
          id: 'iss-lb',
          issueLabel: 'NO.01',
          toneStyle: 'sciam',
          payload: {
            schemaVersion: 2,
            voiceStyle: 'sciam',
            leadStory: {
              headline: '灯箱回归验证',
              blocks: [
                { type: 'figure', kind: 'doc-page', path: 'a.pdf', page: 2, caption: '图注 A' },
                { type: 'paragraph', text: '紧随其后的正文段落。' },
              ],
            },
            columns: [],
            briefs: [],
          },
        },
        issuesList: [],
      },
    },
  }
  const lbView = (p) => lensWithHostLightbox.renderCanvas(p)
  ui.render(lbView, lbProps, 'rev-host-lb')
  await Promise.resolve()
  const lbTree = ui.render(lbView, lbProps, 'rev-host-lb')
  const lbZoomBtn = ui.findNodes(lbTree, (n) => n.type === 'button' && n.props['data-gazette-figure-zoom'] === '1')[0]
  ok('host-lightbox mode renders clickable figure zoom button', Boolean(lbZoomBtn))
  lbZoomBtn.props.onClick({ stopPropagation() {} })
  eq(
    hostLightboxCalls.length,
    1,
    'without uiPrimitives, clicking zoom delegates to top-level onOpenImageLightbox (outside .fm-win stacking context)',
  )
  eq(hostLightboxCalls[0].src, 'data:image/png;base64,HOST_LB', 'onOpenImageLightbox receives figure dataUrl')

  // Important #3: clear:both on floated figures prevents two-side prose pinch & @container unfloats narrow story panes
  ok(
    'floated figures use clear:both to prevent opposite-side prose pinch',
    SHARED_CSS.includes(
      '.gazette-figure.is-float-right{float:right;width:clamp(220px,42%,340px);margin:4px 0 14px 22px;clear:both}',
    ) &&
      SHARED_CSS.includes(
        '.gazette-figure.is-float-left{float:left;width:clamp(220px,42%,340px);margin:4px 22px 14px 0;clear:both}',
      ),
  )
  ok(
    'SHARED_CSS uses @container query on .gazette-story-body to unfloat figures inside narrow docked windows',
    SHARED_CSS.includes('container-type:inline-size') && SHARED_CSS.includes('@container gazette-story'),
  )

  // Important #4: GazetteFigure recovers cleanly after React StrictMode setup -> cleanup -> setup with same loadKey
  const strictCleanups = []
  let strictFetchCount = 0
  const strictState = []
  let strictSlot = 0
  const strictReact = {
    createElement: ui.h,
    Fragment: 'fragment',
    useState(init) {
      const idx = strictSlot++
      if (idx >= strictState.length) strictState[idx] = typeof init === 'function' ? init() : init
      return [
        strictState[idx],
        (next) => (strictState[idx] = typeof next === 'function' ? next(strictState[idx]) : next),
      ]
    },
    useRef(init) {
      const idx = strictSlot++
      if (idx >= strictState.length) strictState[idx] = { current: init }
      return strictState[idx]
    },
    useEffect(fn) {
      const c = fn()
      if (typeof c === 'function') strictCleanups.push(c)
    },
  }
  const strictLens = createGazetteClientLens({
    h: ui.h,
    React: strictReact,
    prismClient: {
      loadGazetteFigure: async () => {
        strictFetchCount += 1
        return {
          ok: true,
          dataUrl: `data:image/png;base64,STRICT_${strictFetchCount}`,
          page: 1,
          width: 700,
          height: 1000,
        }
      },
      openSettings: () => {},
      openGitDiff: () => {},
    },
  })
  const renderStrict = () => {
    strictSlot = 0
    const expand = (node) => {
      if (!node || typeof node !== 'object') return node
      if (Array.isArray(node)) return node.map(expand)
      if (typeof node.type === 'function')
        return expand(node.type(Object.assign({}, node.props, { children: node.children })))
      return { type: node.type, props: node.props || {}, children: (node.children || []).map(expand) }
    }
    return expand(strictLens.renderCanvas(lbProps))
  }
  renderStrict()
  // Simulate React StrictMode cleanup before first promise resolves, then second mount with same loadKey
  while (strictCleanups.length > 0) strictCleanups.pop()()
  renderStrict()
  await Promise.resolve()
  const strictTree = renderStrict()
  ok(
    'GazetteFigure reloads and renders <img> after StrictMode cleanup -> remount with identical loadKey',
    strictFetchCount === 2 &&
      ui.findNodes(strictTree, (n) => n.type === 'img' && n.props.src === 'data:image/png;base64,STRICT_2').length ===
        1,
  )

  // Important #5: Nested *italic* inside **bold** and **bold** inside *italic* render without corrupting tags
  const boldItalicWrap = ui.h(
    'p',
    null,
    renderInlineRichText(ui.h, '核心 **粗体里的 *斜体* 收尾** 以及 *斜体里的 **粗体** 词*。'),
  )
  const biStrong = ui.findNodes(boldItalicWrap, (n) => n.type === 'strong')[0]
  ok(
    'renderInlineRichText nests <em> inside <strong> for **bold *italic* end**',
    Boolean(biStrong) &&
      ui.findNodes(biStrong, (n) => n.type === 'em' && ui.textOf(n) === '斜体').length === 1 &&
      ui.textOf(biStrong) === '粗体里的 斜体 收尾',
  )
  const topEm = (boldItalicWrap.children || []).find((n) => n && n.type === 'em')
  ok(
    'renderInlineRichText nests <strong> inside <em> for *italic **bold** end*',
    Boolean(topEm) && ui.findNodes(topEm, (n) => n.type === 'strong' && ui.textOf(n) === '粗体').length === 1,
  )

  // Important #6: Paper-Light high-contrast overrides for .gazette-page-tag, .gazette-stat-delta, .gazette-ba-delta & callout titles
  for (const lightSel of [
    '.gazette-sheet[data-gazette-paper="light"] .gazette-page-tag',
    '.gazette-sheet[data-gazette-paper="light"] .gazette-code-head',
    '.gazette-sheet[data-gazette-paper="light"] .gazette-stat-delta',
    '.gazette-sheet[data-gazette-paper="light"] .gazette-econ-chart-unit',
    '.gazette-sheet[data-gazette-paper="light"] .gazette-callout.is-mechanism .gazette-callout-title',
    '.gazette-sheet[data-gazette-paper="light"] .gazette-callout.is-in-brief .gazette-callout-title',
  ]) {
    ok(`SHARED_CSS defines Paper-Light contrast rule for ${lightSel}`, SHARED_CSS.includes(lightSel))
  }

  // Nit: skip edge in concept-flow stays in extraEdges instead of hijacking sequential connector
  const skipFlow = renderGazetteInfographic(ui.h, {
    chartKind: 'concept-flow',
    nodes: [
      { id: 'a', label: 'A' },
      { id: 'b', label: 'B' },
      { id: 'c', label: 'C' },
    ],
    edges: [
      { from: 'a', to: 'c', label: '旁路直达' },
      { from: 'b', to: 'c', label: '主链' },
    ],
  })
  ok(
    'concept-flow keeps non-adjacent skip edge in .gazette-flow-extra-edges instead of misassigning onto a->b',
    ui.findNodes(
      skipFlow,
      (n) => n.props && n.props.className === 'gazette-flow-extra-edges' && ui.textOf(n).includes('旁路直达'),
    ).length === 1,
  )
}

// 14. V2.2 Task 2 (Q2): 5-6 node dual-row grid flow + 220-char consecutive prose float guard
{
  const sixNodeFlow = renderGazetteInfographic(ui.h, {
    chartKind: 'concept-flow',
    direction: 'vertical',
    nodes: [
      { id: '1', label: '目录扫描与去重', sub: '文件三元组 + commit SHA' },
      { id: '2', label: '选题侦察', sub: '1600 token 短 JSON' },
      { id: '3', label: '编辑部核准', sub: '配额与文件绑定' },
      { id: '4', label: '全文撰稿', sub: '8192 token' },
      { id: '5', label: 'Spec 校验与净洗', sub: '路径/配图/卡片', accent: true },
      { id: '6', label: '存档出刊', sub: '记录已报来源' },
    ],
    edges: [
      { from: '1', to: '2', label: '新鲜素材' },
      { from: '2', to: '3', label: '选题列表' },
      { from: '3', to: '4', label: '读取全文' },
      { from: '4', to: '5', label: 'JSON 输出' },
      { from: '5', to: '6', label: '校验通过' },
    ],
    caption: '6 节点出刊链路自动双行横排',
  })
  eq(
    sixNodeFlow.props['data-gazette-flow-dir'],
    'grid',
    '5-6 node concept-flow switches to full-width dual-row grid to prevent tall skyscraper voids',
  )
  eq(
    ui.findNodes(sixNodeFlow, (n) => n.props && n.props.className === 'gazette-flow-row').length,
    2,
    '6-node grid flow renders 2 horizontal .gazette-flow-row strips (3 + 3)',
  )
  ok(
    '6-node grid flow renders 01..06 step badges and row-bridge label 读取全文',
    ui.findNodes(sixNodeFlow, (n) => n.props && n.props.className === 'gazette-flow-step-num').length === 6 &&
      ui.findNodes(
        sixNodeFlow,
        (n) => n.props && n.props.className === 'gazette-flow-row-bridge' && ui.textOf(n).includes('读取全文'),
      ).length === 1,
  )

  const fiveNodeFlow = renderGazetteInfographic(ui.h, {
    chartKind: 'concept-flow',
    nodes: [
      { id: 'a', label: '步骤一' },
      { id: 'b', label: '步骤二' },
      { id: 'c', label: '步骤三' },
      { id: 'd', label: '步骤四' },
      { id: 'e', label: '步骤五' },
    ],
  })
  eq(fiveNodeFlow.props['data-gazette-flow-dir'], 'grid', '5-node concept-flow also uses dual-row grid')
  eq(
    ui.findNodes(fiveNodeFlow, (n) => n.props && n.props.className === 'gazette-flow-step-num').length,
    5,
    '5-node grid flow renders 5 numbered step pills',
  )

  // Prose-budget float guard: short paragraph (<220 chars) after 4-node flow MUST NOT float; 2 consecutive paragraphs (>=220 chars) DO float; 6-node grid NEVER floats
  const budgetLens = createGazetteClientLens({
    h: ui.h,
    React: ui.React,
    prismClient: { openSettings: () => {}, openGitDiff: () => {}, loadGazetteFigure: async () => ({ ok: false }) },
  })
  const budgetTree = ui.render(
    (p) => budgetLens.renderCanvas(p),
    {
      win: { id: 'w-budget', path: 'D:\\Repo', prismOpen: true, prismLens: 'gazette' },
      winState: {},
      currentPath: 'D:\\Repo',
      data: {
        rootPath: 'D:\\Repo',
        stats: { totalFiles: 6 },
        gazette: {
          hasInitializedGazette: true,
          editorialConfig: { toneStyle: 'feature' },
          currentIssue: {
            id: 'iss-budget',
            issueLabel: 'NO.10',
            toneStyle: 'feature',
            payload: {
              schemaVersion: 2,
              voiceStyle: 'feature',
              leadStory: {
                headline: '正文篇幅门槛与六节点防空洞测试',
                blocks: [
                  {
                    type: 'figure',
                    kind: 'concept-flow',
                    nodes: [
                      { id: 's1', label: '短段一', sub: '超长副标题强制竖排卡片' },
                      { id: 's2', label: '短段二', sub: '超长副标题强制竖排卡片' },
                      { id: 's3', label: '短段三', sub: '超长副标题强制竖排卡片' },
                      { id: 's4', label: '短段四', sub: '超长副标题强制竖排卡片' },
                    ],
                    caption: '后续仅短段不应侧浮',
                  },
                  {
                    type: 'paragraph',
                    text: '这一段只有五十来个字，如果右侧挂一张四节点高卡片，左侧下方会留下大片难看的空白空洞。',
                  },
                  { type: 'subhead', text: '进入长段章节' },
                  {
                    type: 'figure',
                    kind: 'concept-flow',
                    nodes: [
                      { id: 'l1', label: '长段一', sub: '超长副标题强制竖排卡片' },
                      { id: 'l2', label: '长段二', sub: '超长副标题强制竖排卡片' },
                      { id: 'l3', label: '长段三', sub: '超长副标题强制竖排卡片' },
                      { id: 'l4', label: '长段四', sub: '超长副标题强制竖排卡片' },
                    ],
                    caption: '后续两段够长应该侧浮',
                  },
                  {
                    type: 'paragraph',
                    text: '第一段紧随其后，详细展开架构拆分后的边界契约、单测回归半径、模块依赖方向与日常协作成本，提供充足的连续阅读内容让文字自然填充插图一侧，同时交代团队在连续三轮评审里如何收敛跨层接口、清理重复适配逻辑、压降改动波及面并守住零循环依赖。',
                  },
                  {
                    type: 'paragraph',
                    text: '第二段顺势接上，给出改造上线前后三个月的真实编译耗时对比、单次构建产物增量、跨模块缺陷收敛曲线与一线维护者的日常反馈，两段连续正文累计达到充足篇幅，足以与紧凑竖向卡片在视觉高度上取得自然平衡，彻底消除左侧留白空洞并让读者顺滑读完。',
                  },
                  { type: 'subhead', text: '六节点全链条' },
                  {
                    type: 'figure',
                    kind: 'concept-flow',
                    nodes: [
                      { id: 'g1', label: '一' },
                      { id: 'g2', label: '二' },
                      { id: 'g3', label: '三' },
                      { id: 'g4', label: '四' },
                      { id: 'g5', label: '五' },
                      { id: 'g6', label: '六' },
                    ],
                    caption: '六节点网格永不侧浮',
                  },
                  {
                    type: 'paragraph',
                    text:
                      '即便六节点流程图后面紧跟着超过两百五十字的完整双段长文，它也应当以通栏双行网格水平铺开，而不是变成五百像素高的瘦长竖条压塌版面。' +
                      '这样读者自左向右扫描完两行六个步骤即可顺滑进入正文阅读，整页版式紧凑齐整，完全不会出现左侧半屏大空洞。',
                  },
                ],
              },
              columns: [],
              briefs: [],
            },
          },
          issuesList: [],
        },
      },
    },
    'float-prose-budget',
  )
  const budgetFigs = ui.findNodes(
    budgetTree,
    (n) => n.type === 'figure' && n.props['data-gazette-chart'] === 'concept-flow',
  )
  eq(
    budgetFigs[0].props['data-gazette-float'],
    'none',
    '4-node flow followed by <220 chars before subhead stays full-width (no void)',
  )
  eq(
    budgetFigs[1].props['data-gazette-float'],
    'right',
    '4-node flow followed by 2 consecutive paragraphs (>=220 chars) floats right',
  )
  eq(budgetFigs[2].props['data-gazette-float'], 'none', '6-node grid flow NEVER floats even before long prose')
  eq(budgetFigs[2].props['data-gazette-flow-dir'], 'grid', '6-node flow renders as dual-row grid')
}

// 15. V2.2 Task 3 (Q1 + Q4 + Screenshots 1-3 CSS fixes): CJK lead-in vs ASCII drop-cap, flush width, left-aligned prose, subhead rhythm & inline-code convergence
{
  const typoLens = createGazetteClientLens({
    h: ui.h,
    React: ui.React,
    prismClient: { openSettings: () => {}, openGitDiff: () => {}, loadGazetteFigure: async () => ({ ok: false }) },
  })
  const makeTypoTree = (firstPara, key) =>
    ui.render(
      (p) => typoLens.renderCanvas(p),
      {
        win: { id: `w-${key}`, path: 'D:\\Repo', prismOpen: true, prismLens: 'gazette' },
        winState: {},
        currentPath: 'D:\\Repo',
        data: {
          rootPath: 'D:\\Repo',
          stats: { totalFiles: 3 },
          gazette: {
            hasInitializedGazette: true,
            editorialConfig: { toneStyle: 'feature' },
            currentIssue: {
              id: `iss-${key}`,
              issueLabel: 'NO.11',
              toneStyle: 'feature',
              payload: {
                schemaVersion: 2,
                voiceStyle: 'feature',
                leadStory: {
                  headline: '中文开篇排版验证',
                  blocks: [{ type: 'paragraph', text: firstPara }],
                },
                columns: [],
                briefs: [],
              },
            },
            issuesList: [],
          },
        },
      },
      key,
    )

  const zhLeadTree = makeTypoTree('一位主编点击发行新一期。', 'typo-zh')
  eq(
    ui.findNodes(zhLeadTree, (n) => n.props && String(n.props.className || '').includes('is-dropcap')).length,
    0,
    'Chinese lead paragraph starting with 一 must NOT receive .is-dropcap',
  )
  eq(
    ui.findNodes(zhLeadTree, (n) => n.props && String(n.props.className || '').includes('is-lead-opening')).length,
    1,
    'Chinese lead paragraph receives clean .is-lead-opening accent bar',
  )

  const enLeadTree = makeTypoTree('When packets drop across the border router.', 'typo-en')
  eq(
    ui.findNodes(enLeadTree, (n) => n.props && String(n.props.className || '').includes('is-dropcap')).length,
    1,
    'English lead paragraph still receives classic .is-dropcap',
  )

  ok(
    'feature layout removes mismatched max-width:74ch on .gazette-story-body so body aligns flush with deck',
    !SHARED_CSS.includes(
      '.gazette-sheet[data-gazette-layout="feature"] .gazette-lead .gazette-story-body{max-width:74ch}',
    ),
  )
  ok(
    '.gazette-para uses crisp text-align:left with line-break:strict (eliminating justify word-gap rivers)',
    SHARED_CSS.includes('.gazette-para{') &&
      !SHARED_CSS.split('\n').some((l) => l.includes('.gazette-para{') && l.includes('text-align:justify')) &&
      SHARED_CSS.split('\n').some(
        (l) => l.includes('.gazette-para{') && l.includes('text-align:left') && l.includes('line-break:strict'),
      ),
  )
  ok(
    '.gazette-inline-code converges to .84em with horizontal margin and soft anywhere wrapping',
    SHARED_CSS.split('\n').some(
      (l) =>
        l.includes('.gazette-inline-code{') &&
        l.includes('font-size:.84em') &&
        l.includes('margin:0 2px') &&
        l.includes('overflow-wrap:anywhere'),
    ),
  )
  for (const sel of [
    '.gazette-para.is-lead-opening',
    '.gazette-subhead:first-child',
    '.gazette-flow-board.is-grid',
    '.gazette-flow-row',
    '.gazette-flow-row-bridge',
    '.gazette-flow-step-num',
    '.gazette-sheet[data-gazette-paper="light"] .gazette-para.is-lead-opening',
    '.gazette-sheet[data-gazette-paper="light"] .gazette-flow-step-num',
    '.gazette-sheet[data-gazette-paper="light"] .gazette-subhead',
  ]) {
    ok(`SHARED_CSS defines V2.2 typography/grid rule ${sel}`, SHARED_CSS.includes(sel))
  }

  // V2.2 pro-review regressions (Important #1, #2 + Nits #3, #5)
  // Important #1: Narrow @container & multi-column grid flows switch .gazette-flow-row to vertical column + rotate horizontal arrow 90deg
  ok(
    'narrow @container stacks .gazette-flow-row vertically and rotates horizontal arrows 90deg',
    SHARED_CSS.includes('@container gazette-story (max-width:560px)') &&
      SHARED_CSS.includes('.gazette-flow-row{flex-direction:column;align-items:stretch') &&
      SHARED_CSS.includes('transform:rotate(90deg)'),
  )
  // Important #2: Prose float budget measures visual width (stripping LaTeX/Markdown), so 230 raw English chars or LaTeX-inflated short Chinese does NOT float
  const visualBudgetTree = ui.render(
    (p) => typoLens.renderCanvas(p),
    {
      win: { id: 'w-vbud', path: 'D:\\Repo', prismOpen: true, prismLens: 'gazette' },
      winState: {},
      currentPath: 'D:\\Repo',
      data: {
        rootPath: 'D:\\Repo',
        stats: { totalFiles: 2 },
        gazette: {
          hasInitializedGazette: true,
          editorialConfig: { toneStyle: 'sciam' },
          currentIssue: {
            id: 'iss-vbud',
            issueLabel: 'NO.12',
            toneStyle: 'sciam',
            payload: {
              schemaVersion: 2,
              voiceStyle: 'sciam',
              leadStory: {
                headline: '视觉列宽防空洞验证',
                blocks: [
                  {
                    type: 'figure',
                    kind: 'concept-flow',
                    nodes: [
                      { id: '1', label: 'A', sub: '超长副标题保证竖排' },
                      { id: '2', label: 'B', sub: '超长副标题保证竖排' },
                      { id: '3', label: 'C', sub: '超长副标题保证竖排' },
                      { id: '4', label: 'D', sub: '超长副标题保证竖排' },
                    ],
                    caption: '短英文 240 字符不应侧浮',
                  },
                  {
                    type: 'paragraph',
                    text: 'This short English paragraph has roughly two hundred forty ASCII characters, which renders as only four brief lines beside a tall vertical card and would leave a large empty gap on the left side if floated.',
                  },
                  { type: 'subhead', text: '公式通胀短段' },
                  {
                    type: 'figure',
                    kind: 'concept-flow',
                    nodes: [
                      { id: '1', label: 'A', sub: '超长副标题保证竖排' },
                      { id: '2', label: 'B', sub: '超长副标题保证竖排' },
                      { id: '3', label: 'C', sub: '超长副标题保证竖排' },
                      { id: '4', label: 'D', sub: '超长副标题保证竖排' },
                    ],
                    caption: 'LaTeX 源码膨胀短段不应侧浮',
                  },
                  {
                    type: 'paragraph',
                    text: '核心公式为 $\\mathcal{L}_{\\text{total}}(\\theta) = \\sum_{i=1}^{N} \\left\\| \\mathcal{P}_{\\mathcal{M}}(\\mathcal{H}^{\\text{res}}_i) - I \\right\\|_F^2 + \\lambda \\operatorname{KL}(p \\| q)$，这一短句虽然原始字符很长，但渲染只有三行。',
                  },
                ],
              },
              columns: [],
              briefs: [],
            },
          },
          issuesList: [],
        },
      },
    },
    'visual-budget',
  )
  const vbudFigs = ui.findNodes(
    visualBudgetTree,
    (n) => n.type === 'figure' && n.props['data-gazette-chart'] === 'concept-flow',
  )
  eq(
    vbudFigs[0].props['data-gazette-float'],
    'none',
    'short 240-char English paragraph (~240 visual cols < 440) must NOT float beside tall 4-node card',
  )
  eq(
    vbudFigs[1].props['data-gazette-float'],
    'none',
    'short Chinese paragraph inflated by raw LaTeX syntax must NOT float beside tall 4-node card',
  )

  // Nit #3: Leading bold Chinese opening (**凌晨两点**，...) still triggers .is-lead-opening
  eq(
    isLeadAccentEligible('**凌晨两点**，监控面板跳了一下。'),
    true,
    'isLeadAccentEligible accepts Chinese lead paragraph starting with bold emphasis',
  )
  // Nit #5: 3b1b appendix column headline matches sans-serif voice
  ok(
    '3b1b skin styles .gazette-col-headline with sans-serif to match lead headline & subheads',
    SHARED_CSS.includes('.gazette-sheet[data-gazette-layout="3b1b"] .gazette-col-headline'),
  )
}

// 9. Gazette V3 Non-Blocking Background UX, Notifications, Stop Button, Central Question, Editorial Notes & Settings
{
  const ui = createReactStub()
  const v3RpcCalls = []
  const v3Notices = []
  let resolvePitchRpc = null
  let resolvePublishRpc = null

  let v3State = {
    info: { prism: true },
    windows: [{ id: 'w-v3', path: 'D:\\NewsroomProj', prismOpen: true, prismLens: 'gazette' }],
    prism: {
      configuredPathKeys: [],
      appliedLensesByPathKey: {},
      autoEnterPathKeys: [],
      autoEnterDisabledPathKeys: [],
      byWindow: {},
      presets: [],
      globalSettings: { modelSpec: '', refreshOnOpen: false, autoEnterPrism: false },
      history: [],
      usageLogs: [],
      diagnostics: null,
    },
    prismPitch: {
      open: false,
      loading: false,
      submitting: false,
      noFreshMaterial: false,
      winId: '',
      path: '',
      data: null,
      error: '',
    },
    prismProgress: null,
    prismPreflight: null,
    prismSettings: null,
  }

  const v3Client = createPrismClient({
    getState: () => v3State,
    patch: (next) => {
      v3State = Object.assign({}, v3State, next)
    },
    patchWindow: (winId, next) => {
      v3State = Object.assign({}, v3State, {
        windows: v3State.windows.map((w) => (w.id === winId ? Object.assign({}, w, next) : w)),
      })
    },
    windowById: (winId) => v3State.windows.find((w) => w.id === winId) || null,
    onGazetteNotify: (notice) => {
      v3Notices.push(notice)
    },
    rpc: async (action, payload) => {
      v3RpcCalls.push({ action, payload })
      if (action === 'prismGenerate' && payload.mode === 'pitch') {
        return new Promise((resolve) => {
          resolvePitchRpc = resolve
        })
      }
      if (action === 'prismGenerate' && payload.mode === 'publish') {
        return new Promise((resolve) => {
          resolvePublishRpc = resolve
        })
      }
      if (action === 'prismConfig' && payload.op === 'cancelGenerate') {
        return { ok: true, cancelled: true }
      }
      if (action === 'prismState') {
        return {
          ok: true,
          rootPath: payload.path,
          pathKey: payload.path.replace(/\\/g, '/').toLowerCase(),
          gazette: { hasInitializedGazette: true, currentIssue: null, issuesList: [] },
        }
      }
      return { ok: true }
    },
    progressDoneHoldMs: 0,
  })

  // 9a. startGazettePitch runs non-blocking (prismPitch stays closed while loading; prismProgress opens with cancellable:true)
  const pitchPromise = v3Client.startGazettePitch('w-v3', { path: 'D:\\NewsroomProj' })
  eq(v3State.prismPitch.open, false, 'V3 startGazettePitch does NOT lock screen with modal while scouting')
  ok(
    'V3 startGazettePitch opens non-blocking top-right prismProgress with cancellable=true',
    Boolean(v3State.prismProgress && v3State.prismProgress.open && v3State.prismProgress.cancellable === true),
  )

  // User navigates away to another directory while scouting is still in-flight!
  v3State.windows[0].path = 'D:\\OtherFolder'
  resolvePitchRpc({
    ok: true,
    stage: 'pitch',
    mastheadTitle: '《深读日报》',
    topics: [{ id: 't1', title: '选题一', centralQuestion: '核心问题？', filePaths: ['src/a.js'] }],
    tree: { type: 'dir', name: 'NewsroomProj', relPath: '', children: [] },
    fileEligibilityMap: {},
  })
  await pitchPromise
  eq(v3State.prismPitch.open, false, 'completed pitch does NOT hijack screen when user navigated to another folder')
  eq(v3Notices.length, 1, 'completed background pitch fires clickable onGazetteNotify notification')
  eq(v3Notices[0].kind, 'gazette-pitch-ready', 'pitch notification kind is gazette-pitch-ready')
  ok('pitch notification carries clickable onClick handler', typeof v3Notices[0].onClick === 'function')
  // Clicking the notification opens the Pitch Sign-Off modal!
  v3Notices[0].onClick()
  eq(v3State.prismPitch.open, true, 'clicking pitch notification opens GazettePitchModal with ready data')

  // 9b. confirmGazettePublish closes GazettePitchModal IMMEDIATELY on submit & supports cancelGazetteGenerate
  v3State.windows[0].path = 'D:\\NewsroomProj'
  const pubPromise = v3Client.confirmGazettePublish('w-v3', {
    path: 'D:\\NewsroomProj',
    mastheadTitle: '《深读日报》',
    approvedTopics: [{ id: 't1', title: '选题一', centralQuestion: '核心问题？', filePaths: ['src/a.js'] }],
  })
  eq(
    v3State.prismPitch.open,
    false,
    'V3 confirmGazettePublish closes GazettePitchModal immediately on submit (zero screen lock)',
  )
  ok(
    'V3 confirmGazettePublish runs non-blocking in prismProgress with cancellable=true',
    Boolean(v3State.prismProgress && v3State.prismProgress.open && v3State.prismProgress.cancellable === true),
  )

  // Test cancelGazetteGenerate RPC
  const cancelRes = await v3Client.cancelGazetteGenerate('w-v3', 'D:\\NewsroomProj')
  eq(cancelRes && cancelRes.ok, true, 'cancelGazetteGenerate returns ok:true')
  ok(
    'cancelGazetteGenerate dispatches prismConfig op:cancelGenerate with lensId:gazette',
    v3RpcCalls.some(
      (c) => c.action === 'prismConfig' && c.payload.op === 'cancelGenerate' && c.payload.lensId === 'gazette',
    ),
  )

  // Resolve publish as ok to verify completion notification
  resolvePublishRpc({
    ok: true,
    stage: 'publish',
    issues: [
      {
        id: 'iss-v3-1',
        issueLabel: 'NO.01',
        payload: { mastheadTitle: '《深读日报》', leadStory: { headline: '队列硬上限实录' } },
      },
    ],
  })
  await pubPromise
  ok(
    'completed publish fires clickable gazette-published notification',
    v3Notices.some((n) => n.kind === 'gazette-published' && typeof n.onClick === 'function'),
  )
  v3Client.dispose()

  // 9c. PrismProgressModal renders Gazette storyStatuses pills & clickable Stop button
  let stopClickedPath = ''
  const progMod = createPrismProgressModal({
    h: ui.h,
    React: ui.React,
    getState: () => ({
      prismProgress: {
        open: true,
        minimized: false,
        status: 'running',
        lensId: 'gazette',
        winId: 'w-v3',
        path: 'D:\\NewsroomProj',
        startedAt: Date.now() - 5000,
        percent: 62,
        stage: 'reviewing',
        stageLabel: '🧐 主编终审 · 头版头条',
        activeAction: '第 1/2 轮可读性与去 AI 味终审…',
        cancellable: true,
        cancelling: false,
        storyStatuses: [
          {
            id: 's1',
            slotLabel: '头版头条',
            title: '调度队列上限',
            roleLabel: '🧐 主编终审',
            round: 1,
            status: 'running',
          },
          { id: 's2', slotLabel: '专栏 1', title: '指标采集基线', roleLabel: '✓ 成稿', round: 1, status: 'done' },
        ],
        files: [],
      },
    }),
    prismClient: {
      cancelGazetteGenerate: (wId, p) => {
        stopClickedPath = `${wId}|${p}`
      },
    },
  })
  const progTree = ui.render(progMod.PrismProgressModal, {}, 'v3-prog-modal')
  const progText = ui.textOf(progTree)
  ok(
    'PrismProgressModal renders per-story newsroom status pills',
    progText.includes('头版头条') && progText.includes('主编终审') && progText.includes('成稿'),
  )
  const stopBtn = ui.findNodes(
    progTree,
    (n) => n.type === 'button' && n.props['data-prism-action'] === 'cancel-generate',
  )[0]
  ok('PrismProgressModal renders clickable Stop button (data-prism-action=cancel-generate)', Boolean(stopBtn))
  stopBtn.props.onClick({ stopPropagation: () => {} })
  eq(stopClickedPath, 'w-v3|D:\\NewsroomProj', 'clicking Stop invokes prismClient.cancelGazetteGenerate')

  // 9d. GazettePitchModal renders editable centralQuestion input and forwards it on confirm
  let v3PitchSubmit = null
  const cqModal = createGazettePitchModal({
    h: ui.h,
    React: ui.React,
    getState: () => ({
      prismPitch: {
        open: true,
        loading: false,
        submitting: false,
        noFreshMaterial: false,
        winId: 'w-v3',
        path: 'D:\\NewsroomProj',
        data: {
          mastheadTitle: '《深读日报》',
          editorial: { narrativeStance: 'independent', toneStyle: 'engblog', trackedPaths: [] },
          topics: [
            {
              id: 'cq-1',
              title: '调度队列为何钉死 128',
              angle: '剖析反压',
              centralQuestion: '为什么选 128 而不是动态扩容？',
              coherenceScope: '只写队列反压',
              filePaths: ['src/scheduler.js'],
            },
          ],
          tree: { type: 'dir', name: 'NewsroomProj', relPath: '', children: [] },
          fileEligibilityMap: {},
        },
        error: '',
      },
    }),
    prismClient: {
      closeGazettePitch: () => {},
      confirmGazettePublish: async (wId, payload) => {
        v3PitchSubmit = { wId, payload }
      },
    },
  })
  let cqTree = ui.render(cqModal.GazettePitchModal, {}, 'v3-cq-pitch')
  const cqInput = ui.findNodes(
    cqTree,
    (n) => n.type === 'input' && n.props['data-gazette-topic-question'] === 'cq-1',
  )[0]
  ok('GazettePitchModal renders centralQuestion input per topic', Boolean(cqInput))
  eq(cqInput.props.value, '为什么选 128 而不是动态扩容？', 'centralQuestion input seeded from pitch topic')
  cqInput.props.onChange({ target: { value: '128 硬上限如何避免 OOM？' } })
  cqTree = ui.render(cqModal.GazettePitchModal, {}, 'v3-cq-pitch')
  await ui
    .findNodes(cqTree, (n) => n.type === 'button' && n.props['data-gazette-action'] === 'confirm-publish')[0]
    .props.onClick()
  eq(
    v3PitchSubmit && v3PitchSubmit.payload.approvedTopics[0].centralQuestion,
    '128 硬上限如何避免 OOM？',
    'GazettePitchModal forwards edited centralQuestion on confirm',
  )
  eq(
    v3PitchSubmit && v3PitchSubmit.payload.approvedTopics[0].coherenceScope,
    '只写队列反压',
    'GazettePitchModal preserves coherenceScope on confirm',
  )

  // 9e. GazetteLensView renders collapsible <details data-gazette-editorial-notes="1"> drawer
  let notesSavedPayload = null
  const v3Lens = createGazetteClientLens({
    h: ui.h,
    React: ui.React,
    getState: () => ({}),
    prismClient: {
      saveGazetteEditorial: async (_w, _p, patchObj) => {
        notesSavedPayload = patchObj
      },
    },
  })
  const notesTree = ui.render(
    (p) => v3Lens.renderCanvas(p),
    {
      win: { id: 'w-v3', path: 'D:\\NewsroomProj', prismOpen: true, prismLens: 'gazette' },
      winState: {},
      currentPath: 'D:\\NewsroomProj',
      data: {
        rootPath: 'D:\\NewsroomProj',
        stats: { totalFiles: 4 },
        gazette: {
          hasInitializedGazette: true,
          editorialConfig: { toneStyle: 'engblog', editorialDepth: 'deep', customEditorialNotes: '' },
          currentIssue: {
            id: 'iss-notes',
            issueLabel: 'NO.01',
            toneStyle: 'engblog',
            payload: {
              schemaVersion: 2,
              voiceStyle: 'engblog',
              leadStory: {
                headline: '钉死 128 的工程取舍',
                blocks: [{ type: 'paragraph', text: '正文第一段。' }],
                evidencePaths: ['src/scheduler.js'],
                editorialNotes: {
                  centralQuestion: '为什么队列上限钉死在 128？',
                  coreTension: '内存确定性与短时弹性之间的权衡',
                  investigatedSources: ['src/scheduler.js', 'README.md'],
                  rounds: 2,
                  verdict: 'approve',
                  revisionSummary: '第 2 轮补齐上游退避证据后过审。',
                  revisionHistory: ['第 1 轮打回精修：补入上游退避证据', '第 2 轮终审通过：达到发刊标准'],
                },
              },
              columns: [],
              briefs: [],
            },
          },
          issuesList: [],
        },
      },
    },
    'v3-notes-canvas',
  )
  const notesDrawer = ui.findNodes(
    notesTree,
    (n) => n.type === 'details' && n.props['data-gazette-editorial-notes'] === '1',
  )[0]
  ok('GazetteLensView renders collapsible <details data-gazette-editorial-notes="1">', Boolean(notesDrawer))
  const notesText = ui.textOf(notesDrawer)
  ok(
    'editorial notes drawer displays centralQuestion, rounds, revisionSummary & investigatedSources',
    notesText.includes('采访底稿与主编审稿手记') &&
      notesText.includes('为什么队列上限钉死在 128？') &&
      notesText.includes('2 轮') &&
      notesText.includes('第 2 轮补齐上游退避证据后过审') &&
      notesText.includes('scheduler.js'),
  )

  // 9f. GazetteSettingsPane renders editorialDepth & customEditorialNotes and saves them
  const V3SettingsPane = () =>
    v3Lens.renderSettingsPane({
      h: ui.h,
      React: ui.React,
      modal: {
        winId: 'w-v3',
        path: 'D:\\NewsroomProj',
        gazetteEditorial: {
          mastheadTitle: '《深读日报》',
          narrativeStance: 'independent',
          toneStyle: 'engblog',
          editorialDepth: 'deep',
          customEditorialNotes: '初始偏好',
          wishlist: [],
          blocklist: [],
          trackedPaths: [],
        },
      },
      hasFolderContext: true,
      globalSettings: { gazetteGlobalBlocklist: [] },
      prismClient: {
        saveGazetteEditorial: async (_w, _p, patchObj) => {
          notesSavedPayload = patchObj
        },
      },
      winState: {},
    })
  let setTree = ui.render(V3SettingsPane, {}, 'v3-settings-pane')
  const depthSel = ui.findNodes(setTree, (n) => n.type === 'select' && n.props['data-gazette-set-depth'] === '1')[0]
  const notesTa = ui.findNodes(
    setTree,
    (n) => n.type === 'textarea' && n.props['data-gazette-set-custom-notes'] === '1',
  )[0]
  ok('GazetteSettingsPane renders editorialDepth select & customEditorialNotes textarea', Boolean(depthSel && notesTa))
  depthSel.props.onChange({ target: { value: 'fast' } })
  notesTa.props.onChange({ target: { value: '多讲底层边界与真实代价' } })
  setTree = ui.render(V3SettingsPane, {}, 'v3-settings-pane')
  await ui
    .findNodes(setTree, (n) => n.type === 'button' && n.props['data-gazette-action'] === 'save-editorial')[0]
    .props.onClick()
  eq(notesSavedPayload && notesSavedPayload.editorialDepth, 'fast', 'GazetteSettingsPane saves editorialDepth')
  eq(
    notesSavedPayload && notesSavedPayload.customEditorialNotes,
    '多讲底层边界与真实代价',
    'GazetteSettingsPane saves customEditorialNotes',
  )

  // 9g. V3 CSS contract & zero backdrop-filter / content-visibility on .gazette-*
  for (const sel of [
    '.prism-progress-stop',
    '.prism-progress-stories',
    '.gazette-editorial-notes',
    '.gazette-sheet[data-gazette-paper="light"] .gazette-editorial-notes',
  ]) {
    ok(`SHARED_CSS defines V3 rule ${sel}`, SHARED_CSS.includes(sel))
  }
  const v3GzCssLines = SHARED_CSS.split('\n').filter((line) => line.includes('.gazette-'))
  ok(
    'V3 preserves zero backdrop-filter inside .gazette-* rules',
    v3GzCssLines.every((l) => !l.includes('backdrop-filter')),
  )
  ok(
    'V3 preserves zero content-visibility inside .gazette-* rules',
    v3GzCssLines.every((l) => !l.includes('content-visibility')),
  )

  // 9h. V3 pro-review regressions (Critical #2, #3; Important #7, #9; Nit #4, #5)
  // Critical #2: editorialNotes blocks traversal sources & routes commit SHA to openGitDiff
  let notesPreviewCalls = []
  let notesDiffCalls = []
  const secNotesLens = createGazetteClientLens({
    h: ui.h,
    React: ui.React,
    getState: () => ({}),
    onPreviewFile: (_w, p) => notesPreviewCalls.push(p),
    prismClient: {
      openGitDiff: (_w, root, opts) => notesDiffCalls.push({ root, opts }),
    },
  })
  const secNotesTree = ui.render(
    (p) => secNotesLens.renderCanvas(p),
    {
      win: { id: 'w-sec', path: 'D:\\SecProj', prismOpen: true, prismLens: 'gazette' },
      winState: {},
      currentPath: 'D:\\SecProj',
      data: {
        rootPath: 'D:\\SecProj',
        stats: { totalFiles: 2 },
        gazette: {
          hasInitializedGazette: true,
          editorialConfig: { toneStyle: 'engblog' },
          currentIssue: {
            id: 'iss-sec',
            issueLabel: 'NO.01',
            toneStyle: 'engblog',
            payload: {
              schemaVersion: 2,
              voiceStyle: 'engblog',
              leadStory: {
                headline: '安全抽屉检验',
                blocks: [{ type: 'paragraph', text: '正文。' }],
                evidencePaths: ['src/ok.js'],
                editorialNotes: {
                  centralQuestion: '安全边界？',
                  investigatedSources: ['src/ok.js', '../../outside.txt', 'deadbeef1234', 'v2.1.0'],
                  rounds: 1,
                  verdict: 'approve',
                  revisionSummary: '通过',
                },
              },
              columns: [],
              briefs: [],
            },
          },
          issuesList: [],
        },
      },
    },
    'v3-sec-notes',
  )
  const secDrawer = ui.findNodes(
    secNotesTree,
    (n) => n.type === 'details' && n.props['data-gazette-editorial-notes'] === '1',
  )[0]
  const drawerButtons = ui.findNodes(secDrawer, (n) => n.type === 'button')
  ok(
    'editorialNotes drawer does NOT render clickable preview button for ../../outside.txt or v2.1.0',
    drawerButtons.every((b) => !ui.textOf(b).includes('outside.txt') && !ui.textOf(b).includes('v2.1.0')),
  )
  const shaBtn = drawerButtons.find((b) => ui.textOf(b).includes('deadbee'))
  ok('editorialNotes drawer renders clickable commit button for SHA deadbeef1234', Boolean(shaBtn))
  shaBtn.props.onClick()
  eq(notesDiffCalls.length, 1, 'clicking SHA in editorialNotes calls prismClient.openGitDiff')
  eq(notesDiffCalls[0].opts.commit, 'deadbeef1234', 'openGitDiff receives exact commit SHA')

  // Critical #3 + Important #7 + Important #9: runToken isolation, already-running preservation, cancelling reset, clearWindowState & resetLensState
  let raceState = {
    info: { prism: true },
    windows: [{ id: 'w-race', path: 'D:\\ProjA', prismOpen: true, prismLens: 'gazette' }],
    prism: {
      configuredPathKeys: [],
      appliedLensesByPathKey: {},
      autoEnterPathKeys: [],
      autoEnterDisabledPathKeys: [],
      byWindow: {},
      presets: [],
      globalSettings: {},
      history: [],
      usageLogs: [],
      diagnostics: null,
    },
    prismPitch: {
      open: false,
      loading: false,
      submitting: false,
      noFreshMaterial: false,
      winId: '',
      path: '',
      data: null,
      error: '',
    },
    prismProgress: null,
    prismPreflight: null,
    prismSettings: {
      open: true,
      path: 'D:\\ProjA',
      gazetteEditorial: { editorialDepth: 'fast', customEditorialNotes: 'old' },
    },
  }
  let resolveA = null
  let resolveB = null
  const raceClient = createPrismClient({
    getState: () => raceState,
    patch: (next) => {
      raceState = Object.assign({}, raceState, next)
    },
    patchWindow: (winId, next) => {
      raceState = Object.assign({}, raceState, {
        windows: raceState.windows.map((w) => (w.id === winId ? Object.assign({}, w, next) : w)),
      })
    },
    windowById: (winId) => raceState.windows.find((w) => w.id === winId) || null,
    rpc: async (action, payload) => {
      if (action === 'prismGenerate' && payload.path === 'D:\\ProjA') {
        if (resolveA) return { ok: false, errorCode: 'already-running', error: '正在采编中' }
        return new Promise((r) => {
          resolveA = r
        })
      }
      if (action === 'prismGenerate' && payload.path === 'D:\\ProjB') {
        return new Promise((r) => {
          resolveB = r
        })
      }
      if (action === 'prismConfig' && payload.op === 'cancelGenerate') {
        return { ok: true, cancelled: false }
      }
      if (action === 'prismConfig' && payload.op === 'resetLens') {
        return { ok: true, configuredPathKeys: [], appliedLensesByPathKey: {} }
      }
      return { ok: true }
    },
    progressDoneHoldMs: 0,
  })

  const jobA = raceClient.startGazettePitch('w-race', { path: 'D:\\ProjA' })
  // Duplicate trigger returning already-running must NOT wipe active prismProgress!
  const dupA = await raceClient.startGazettePitch('w-race', { path: 'D:\\ProjA' })
  eq(dupA && dupA.errorCode, 'already-running', 'duplicate pitch reports already-running')
  ok(
    'already-running duplicate trigger does NOT wipe active prismProgress of running job A',
    Boolean(raceState.prismProgress && raceState.prismProgress.open && raceState.prismProgress.path === 'D:\\ProjA'),
  )

  // cancelGenerate returning cancelled:false resets cancelling back to false
  await raceClient.cancelGazetteGenerate('w-race', 'D:\\ProjA')
  eq(
    raceState.prismProgress && raceState.prismProgress.cancelling,
    false,
    'cancelGazetteGenerate resets cancelling=false when host reports cancelled:false',
  )

  // Navigate same window to ProjB and start Job B -> Job A finishing must NOT wipe Job B's progress!
  raceState.windows[0].path = 'D:\\ProjB'
  const jobB = raceClient.startGazettePitch('w-race', { path: 'D:\\ProjB' })
  resolveA({ ok: true, stage: 'pitch', topics: [{ id: 'a1', title: 'A', filePaths: [] }] })
  await jobA
  ok(
    'Job A finishing does NOT clobber Job B prismProgress in the same window (runToken isolation)',
    Boolean(raceState.prismProgress && raceState.prismProgress.open && raceState.prismProgress.path === 'D:\\ProjB'),
  )

  // clearWindowState keeps minimized Gazette progress inside global Notification Center drawer,
  // while un-minimizing non-gazette (briefing) progress so it isn't stranded when window closes.
  raceState.prismProgress = Object.assign({}, raceState.prismProgress, { minimized: true })
  raceClient.clearWindowState('w-race')
  eq(
    raceState.prismProgress && raceState.prismProgress.minimized,
    true,
    'clearWindowState keeps minimized Gazette progress tucked in global Notification Center drawer',
  )
  raceState.prismProgress = Object.assign({}, raceState.prismProgress, { lensId: 'briefing', minimized: true })
  raceClient.clearWindowState('w-race')
  eq(
    raceState.prismProgress && raceState.prismProgress.minimized,
    false,
    'clearWindowState un-minimizes non-gazette briefing progress so background task remains visible',
  )
  resolveB({ ok: false, errorCode: 'cancelled', error: 'stopped' })
  await jobB

  // Important #9: resetLensState('gazette') clears open prismSettings.gazetteEditorial
  await raceClient.resetLensState('w-race', 'D:\\ProjA', 'gazette')
  eq(
    raceState.prismSettings && raceState.prismSettings.gazetteEditorial,
    null,
    'resetLensState(gazette) clears stale prismSettings.gazetteEditorial',
  )
  raceClient.dispose()
}

// 10. Gazette V4 UI: 0-Token Commit Scope Selector, real code line numbers + 查看 Diff,
//     inline [[diff:...]] pills, 8-item sidebar briefs, Fact-Checker drawer & PreviewPanel hunk highlight
{
  // 10a. 0-Token Commit Scope Selector inside GazettePitchModal
  let scopePitchCall = null
  const scopeCommits = [
    {
      hash: 'ccc3333000000',
      shortHash: 'ccc3333',
      date: '2026-12-01',
      author: 'dev',
      subject: 'fix: exact routes',
      added: 48,
      removed: 17,
      files: 3,
    },
    {
      hash: 'bbb2222000000',
      shortHash: 'bbb2222',
      date: '2026-12-01',
      author: 'dev',
      subject: 'fix: pro review',
      added: 120,
      removed: 40,
      files: 8,
    },
    {
      hash: 'aaa1111000000',
      shortHash: 'aaa1111',
      date: '2026-11-30',
      author: 'dev',
      subject: 'feat: lazy chunks',
      added: 400,
      removed: 100,
      files: 14,
    },
  ]
  const scopeModalState = {
    open: true,
    phase: 'select-scope',
    loading: false,
    submitting: false,
    winId: 'w-v4',
    path: 'D:\\workspace',
    gitBranch: 'feat/prism-gazette',
    freshCommits: scopeCommits,
    defaultOptions: { path: 'D:\\workspace' },
  }
  const scopePitchMod = createGazettePitchModal({
    h: ui.h,
    React: ui.React,
    getState: () => ({ prismPitch: scopeModalState }),
    prismClient: {
      closeGazettePitch: () => {},
      startGazettePitch: async (winId, opts) => {
        scopePitchCall = { winId, opts }
      },
      confirmGazettePublish: async () => {},
    },
  })
  let scopeTree = ui.render(scopePitchMod.GazettePitchModal, {}, 'v4-scope-picker')
  ok(
    '0-Token Commit Scope Selector renders dialog',
    ui.findNodes(scopeTree, (n) => n.props && n.props['data-gazette-scope-picker'] === '1').length === 1,
  )
  const firstChk = ui.findNodes(
    scopeTree,
    (n) => n.props && n.props['data-gazette-commit-check'] === 'ccc3333000000',
  )[0]
  const secondChk = ui.findNodes(
    scopeTree,
    (n) => n.props && n.props['data-gazette-commit-check'] === 'bbb2222000000',
  )[0]
  eq(Boolean(firstChk && firstChk.props.checked), true, 'newest 1 commit is pre-checked by default')
  eq(Boolean(secondChk && secondChk.props.checked), false, 'older commits are unchecked by default')

  // Shift-click 3rd commit selects contiguous range [0..2]
  const thirdRow = ui.findNodes(scopeTree, (n) => n.props && n.props['data-gazette-commit-row'] === 'aaa1111000000')[0]
  thirdRow.props.onClick({ shiftKey: true })
  scopeTree = ui.render(scopePitchMod.GazettePitchModal, {}, 'v4-scope-picker')
  const confirmScopeBtn = ui.findNodes(
    scopeTree,
    (n) => n.props && n.props['data-gazette-action'] === 'confirm-scope',
  )[0]
  confirmScopeBtn.props.onClick()
  eq(scopePitchCall && scopePitchCall.opts.selectionMode, 'commits', 'scope confirm forwards selectionMode=commits')
  eq(
    scopePitchCall && scopePitchCall.opts.selectedCommits,
    ['ccc3333000000', 'bbb2222000000', 'aaa1111000000'],
    'Shift-click selects contiguous range of commits',
  )

  // Switch to folder mode and confirm
  const folderTab = ui.findNodes(scopeTree, (n) => n.props && n.props['data-gazette-scope-mode'] === 'folder')[0]
  folderTab.props.onClick()
  scopeTree = ui.render(scopePitchMod.GazettePitchModal, {}, 'v4-scope-picker')
  const confirmFolderBtn = ui.findNodes(
    scopeTree,
    (n) => n.props && n.props['data-gazette-action'] === 'confirm-scope',
  )[0]
  confirmFolderBtn.props.onClick()
  eq(scopePitchCall && scopePitchCall.opts.selectionMode, 'folder', 'mode switch forwards selectionMode=folder')
  eq(scopePitchCall && scopePitchCall.opts.selectedCommits, [], 'folder mode sends empty selectedCommits')

  // 10b. GazetteCodeBlock real line numbers, ✓ 原文校验 badge & ⎇ 查看 Diff trigger
  let capturedCodeDiff = null
  const V4CodeBlock = createGazetteCodeBlock({ h: ui.h, React: ui.React })
  const codeTree = ui.render(
    V4CodeBlock,
    {
      path: 'lib/http-routes.js',
      commit: 'e264b9d',
      startLine: 285,
      endLine: 287,
      verifiedSource: true,
      lang: 'js',
      snippet: 'const a = 1\nconst b = 2\nconst c = 3',
      highlightLines: [286],
      caption: 'exact 路由注册',
      onOpenDiff: (opts) => {
        capturedCodeDiff = opts
      },
    },
    'v4-code-blk',
  )
  const lineNodes = ui.findNodes(codeTree, (n) => n.props && n.props['data-gazette-ln'])
  eq(
    lineNodes.map((n) => n.props['data-gazette-ln']),
    ['285', '286', '287'],
    'GazetteCodeBlock renders real 1-based absolute line numbers (285..287)',
  )
  ok(
    'GazetteCodeBlock renders ✓ 原文校验 badge when verifiedSource=true',
    ui.findNodes(codeTree, (n) => n.props && n.props['data-gazette-verified-badge'] === '1').length === 1,
  )
  const codeDiffBtn = ui.findNodes(
    codeTree,
    (n) => n.props && n.props['data-gazette-code-diff'] === 'lib/http-routes.js',
  )[0]
  ok('GazetteCodeBlock renders ⎇ 查看 Diff button', Boolean(codeDiffBtn))
  codeDiffBtn.props.onClick({ stopPropagation() {} })
  eq(capturedCodeDiff && capturedCodeDiff.relPath, 'lib/http-routes.js', '查看 Diff passes relPath')
  eq(capturedCodeDiff && capturedCodeDiff.startLine, 285, '查看 Diff passes startLine=285')
  eq(capturedCodeDiff && capturedCodeDiff.endLine, 287, '查看 Diff passes endLine=287')

  // 10c. renderInlineRichText parses [[diff:path@sha#L10-L25|label]] pills safely
  let capturedInlineDiff = null
  const richNodes = renderInlineRichText(
    ui.h,
    '在 [[diff:lib/http-routes.js@e264b9d#L285-L300|五条 exact 路由]] 处修复后，*延迟* 归零。',
    {
      onOpenDiff: (opts) => {
        capturedInlineDiff = opts
      },
    },
  )
  const inlineDiffBtn = ui.findNodes(
    { type: 'p', props: {}, children: richNodes },
    (n) => n.props && n.props['data-gazette-inline-diff'] === 'lib/http-routes.js',
  )[0]
  ok('renderInlineRichText renders clickable inline diff pill', Boolean(inlineDiffBtn))
  inlineDiffBtn.props.onClick({ stopPropagation() {} })
  eq(capturedInlineDiff && capturedInlineDiff.commit, 'e264b9d', 'inline diff pill passes commit SHA')
  eq(capturedInlineDiff && capturedInlineDiff.startLine, 285, 'inline diff pill passes startLine=285')
  eq(capturedInlineDiff && capturedInlineDiff.endLine, 300, 'inline diff pill passes endLine=300')

  // 10d. GazetteLensView renders up to 8 sidebar briefs, single-file Diff mini buttons, Fact-Checker drawer & launches scope picker
  let openedScopeArgs = null
  let openedDiffArgs = null
  const v4Lens = createGazetteClientLens({
    h: ui.h,
    React: ui.React,
    prismClient: {
      openGazetteScopePicker: (winId, opts) => {
        openedScopeArgs = { winId, opts }
      },
      openGitDiff: (winId, rootPath, opts) => {
        openedDiffArgs = { winId, rootPath, opts }
      },
      startGazettePitch: () => {},
      fastPublishGazette: () => {},
      openSettings: () => {},
    },
    onPreviewFile: () => {},
  })
  const eightBriefs = Array.from({ length: 8 }, (_, i) => ({
    title: `侧栏快讯 ${i + 1}`,
    text: `简述第 ${i + 1} 项微调。`,
    evidencePaths: [`src/f${i + 1}.js`],
    evidenceCommits: ['e264b9d'],
  }))
  const V4Canvas = (p) => v4Lens.renderCanvas(p)
  const v4CanvasTree = ui.render(
    V4Canvas,
    {
      win: { id: 'w-v4', path: 'D:\\workspace' },
      winState: { generating: false },
      currentPath: 'D:\\workspace',
      data: {
        rootPath: 'D:\\workspace',
        stats: { totalFiles: 20, totalDirs: 4 },
        git: { present: true, branch: 'feat/prism-gazette', commits: scopeCommits },
        gazette: {
          isGitRepo: true,
          gitBranch: 'feat/prism-gazette',
          freshCommits: scopeCommits,
          editorialConfig: { mastheadTitle: '《DSH 工程纪事》', narrativeStance: 'independent', toneStyle: 'engblog' },
          issuesList: [],
          currentIssue: {
            id: 'gz-v4',
            issueLabel: 'NO.04',
            narrativeStance: 'independent',
            toneStyle: 'engblog',
            payload: {
              schemaVersion: 2,
              voiceStyle: 'engblog',
              selectionMode: 'commits',
              selectedCommits: ['e264b9d'],
              mastheadTitle: '《DSH 工程纪事》',
              leadStory: {
                kicker: '工程深潜',
                headline: '五条 exact 路由修复 404',
                blocks: [{ type: 'paragraph', text: '测试正文。' }],
                evidencePaths: ['lib/http-routes.js'],
                evidenceCommits: ['e264b9d'],
                editorialNotes: {
                  centralQuestion: '为什么改 exact？',
                  rounds: 2,
                  verdict: 'approve',
                  revisionSummary: '双轨终审通过',
                },
                factCheckNotes: {
                  verdict: 'approve',
                  summary: '独立事实核查官确认数值与源码一致。',
                  rounds: 2,
                  resolvedBlockers: ['R1: 整秒 → 毫秒'],
                  checkedClaims: [{ claim: '5 条 exact 路由', status: 'verified', source: 'lib/http-routes.js:L285' }],
                },
              },
              columns: [],
              briefs: eightBriefs,
            },
          },
        },
      },
    },
    'v4-canvas',
  )
  const briefItems = ui.findNodes(v4CanvasTree, (n) => n.props && n.props.className === 'gazette-brief-item')
  eq(briefItems.length, 8, 'GazetteLensView renders all 8 sidebar briefs (not sliced to 3)')
  const factBox = ui.findNodes(v4CanvasTree, (n) => n.props && n.props['data-gazette-factcheck-notes'] === '1')[0]
  ok(
    'GazetteLensView renders independent Fact-Checker audit section inside editorial drawer',
    Boolean(factBox && ui.textOf(factBox).includes('独立事实核查结论') && ui.textOf(factBox).includes('整秒 → 毫秒')),
  )
  const evDiffBtn = ui.findNodes(
    v4CanvasTree,
    (n) => n.props && n.props['data-gazette-evidence-file-diff'] === 'lib/http-routes.js',
  )[0]
  ok('Evidence bar renders paired single-file Diff mini button', Boolean(evDiffBtn))
  evDiffBtn.props.onClick({ stopPropagation() {} })
  eq(
    openedDiffArgs && openedDiffArgs.opts && openedDiffArgs.opts.relPath,
    'lib/http-routes.js',
    'Evidence bar Diff mini button opens single-file diff for lib/http-routes.js',
  )
  const startPitchBtn = ui.findNodes(
    v4CanvasTree,
    (n) => n.props && n.props['data-gazette-action'] === 'start-pitch',
  )[0]
  startPitchBtn.props.onClick()
  ok(
    'Clicking 采编新一期 on Git repo with freshCommits opens 0-Token Commit Scope Selector',
    Boolean(openedScopeArgs && openedScopeArgs.opts.freshCommits.length === 3),
  )

  // 10e. PreviewPanel highlights target line range past line 30 (auto-expanding hunk + collapsed folds)
  const manyDiffLines = ['diff --git a/lib/http-routes.js b/lib/http-routes.js', '@@ -1,40 +1,41 @@']
  for (let i = 1; i <= 34; i += 1) manyDiffLines.push(` context line ${i}`)
  manyDiffLines.push('+const targetLine = 35')
  manyDiffLines.push('+const targetLine2 = 36')
  for (let i = 37; i <= 40; i += 1) manyDiffLines.push(` tail line ${i}`)
  const { PreviewPanel } = createPreviewPanel({
    h: ui.h,
    React: ui.React,
    getState: () => ({ info: { preview: true } }),
    patchWindow: () => {},
  })
  const previewTree = ui.render(
    PreviewPanel,
    {
      win: {
        id: 'w-v4',
        previewOn: true,
        previewDiffData: {
          mode: 'diff',
          path: 'lib/http-routes.js',
          relPath: 'lib/http-routes.js',
          commit: 'e264b9d',
          targetStartLine: 35,
          targetEndLine: 36,
          targetLabel: '目标修复行',
          unifiedDiff: manyDiffLines.join('\n'),
        },
      },
    },
    'v4-preview-diff',
  )
  const targetRows = ui.findNodes(previewTree, (n) => n.props && n.props['data-diff-target'] === '1')
  eq(targetRows.length, 2, 'PreviewPanel auto-expands hunk/folds and marks both target lines with data-diff-target="1"')
  ok('PreviewPanel renders target line range badge in diff toolbar', ui.textOf(previewTree).includes('定位 L35–L36'))
}

// 11. Async Gazette Polling, Progressive Per-Story Notifications, Auto-Reattach,
//     No-Close Progress Modal with Rich Per-Story Rows, and Real-Slot Pending Cards in GazetteLensView
{
  // 11a. PrismProgressModal: NO close button for Gazette (running OR done), ONLY minimize + stop + chevron;
  //      default-visible per-story rows show slot, title, role, round & 4-stage micro progress!
  let progState = {
    prismProgress: {
      open: true,
      minimized: false,
      status: 'running',
      lensId: 'gazette',
      mode: 'publish',
      cancellable: true,
      winId: 'w-prog',
      path: 'D:\\AsyncProj',
      startedAt: Date.now() - 8000,
      percent: 58,
      stage: 'reviewing',
      stageLabel: '并行采编 第 1 期（已成稿 1/2 · 1 篇进行中）',
      activeAction: '头版头条 · 第 1/2 轮独立事实核查官与终审主编并行审计…',
      storyStatuses: [
        {
          id: 's-lead',
          slot: 'lead',
          slotLabel: '头版头条',
          title: '路由架构重构',
          stage: 'reviewing',
          roleLabel: '🔍 事实核查 & 主编终审',
          round: 1,
          maxRounds: 2,
          percent: 72,
          startedAt: Date.now() - 8000,
          status: 'running',
          detail: '第 1/2 轮并行审计',
        },
        {
          id: 's-col1',
          slot: 'column-1',
          slotLabel: '专栏 1',
          title: '缓存失效边界',
          headline: '缓存失效边界实录',
          stage: 'done',
          roleLabel: '✓ 成稿',
          round: 1,
          maxRounds: 2,
          percent: 100,
          startedAt: Date.now() - 8000,
          finishedAt: Date.now() - 2000,
          status: 'done',
          detail: '缓存失效边界实录',
        },
      ],
      files: [],
    },
  }
  const progMod = createPrismProgressModal({
    h: ui.h,
    React: ui.React,
    getState: () => progState,
    prismClient: {
      minimizeProgress: () => {},
      dismissProgress: () => {},
      cancelGazetteGenerate: () => {},
    },
  })
  const runningTree = ui.render(progMod.PrismProgressModal, {}, 'v5-prog-running')
  eq(
    ui.findNodes(runningTree, (n) => n.props && n.props['data-prism-action'] === 'dismiss-progress').length,
    0,
    'Gazette running progress modal has ZERO close (dismiss-progress) button',
  )
  eq(
    ui.findNodes(runningTree, (n) => n.props && n.props['data-prism-action'] === 'minimize-progress').length,
    1,
    'Gazette running progress modal keeps minimize button',
  )
  eq(
    ui.findNodes(runningTree, (n) => n.props && n.props['data-prism-action'] === 'cancel-generate').length,
    1,
    'Gazette running progress modal keeps explicit stop button',
  )
  const storyRows = ui.findNodes(runningTree, (n) => n.props && n.props['data-prism-story-row'])
  eq(storyRows.length, 2, 'Gazette progress modal renders detailed per-story rows by default')
  const runningTxt = ui.textOf(runningTree)
  ok(
    'Per-story rows display title, round R1/2, 4-stage micro labels and detail text',
    runningTxt.includes('路由架构重构') &&
      runningTxt.includes('R1/2') &&
      runningTxt.includes('采风') &&
      runningTxt.includes('撰稿') &&
      runningTxt.includes('终审') &&
      runningTxt.includes('成稿') &&
      runningTxt.includes('缓存失效边界实录'),
  )
  // Even when status='done', Gazette progress card MUST NOT render a close button
  progState = { prismProgress: Object.assign({}, progState.prismProgress, { status: 'done', stage: 'done' }) }
  const doneGazetteTree = ui.render(progMod.PrismProgressModal, {}, 'v5-prog-done-gz')
  eq(
    ui.findNodes(doneGazetteTree, (n) => n.props && n.props['data-prism-action'] === 'dismiss-progress').length,
    0,
    'Gazette done progress modal STILL renders ZERO close button',
  )
  // Briefing done progress card still renders dismiss-progress close button
  progState = {
    prismProgress: {
      open: true,
      minimized: false,
      status: 'done',
      stage: 'done',
      lensId: 'briefing',
      stageLabel: '简报已完成',
      storyStatuses: [],
      files: [],
    },
  }
  const doneBriefingTree = ui.render(progMod.PrismProgressModal, {}, 'v5-prog-done-br')
  eq(
    ui.findNodes(doneBriefingTree, (n) => n.props && n.props['data-prism-action'] === 'dismiss-progress').length,
    1,
    'Briefing done progress modal retains dismiss-progress close button',
  )

  // 11b. Async client polling: accepts runId, tolerates transient poll error, reloads & emits 5s per-story toast,
  //      emits 12s persistInCenter=true toast on issue completion, and auto-reattaches via loadState!
  let asyncUiState = {
    info: { prism: true },
    windows: [{ id: 'w-async', path: 'D:\\AsyncClientRepo', prismOpen: true, prismLens: 'gazette' }],
    prism: { byWindow: {} },
    prismPitch: { open: false },
    prismProgress: null,
  }
  const asyncNotifs = []
  let pollStep = 0
  let stateReloadCount = 0
  let reattachPollCount = 0
  const asyncClient = createPrismClient({
    getState: () => asyncUiState,
    patch: (next) => {
      asyncUiState = Object.assign({}, asyncUiState, next)
    },
    patchWindow: () => {},
    windowById: (id) => asyncUiState.windows.find((w) => w.id === id) || null,
    gazettePollMs: 15,
    onGazetteNotify: (n) => asyncNotifs.push(n),
    rpc: async (action, body) => {
      if (action === 'prismGenerate' && body.async === true) {
        return {
          ok: true,
          accepted: true,
          async: true,
          runId: 'run-async-1',
          progress: { runId: 'run-async-1', mode: 'publish', percent: 15, stage: 'reporting', storyStatuses: [] },
        }
      }
      if (action === 'prismConfig' && body.op === 'generateStatus' && body.runId === 'run-async-1') {
        pollStep += 1
        if (pollStep === 1) throw new Error('transient-blip')
        if (pollStep === 2) {
          return {
            ok: true,
            active: true,
            status: 'running',
            runId: 'run-async-1',
            progress: {
              runId: 'run-async-1',
              mode: 'publish',
              percent: 62,
              stage: 'reviewing',
              partialRevision: 1,
              partialIssueId: 'gz-async-1',
              completedStoryCount: 1,
              totalStoryCount: 2,
              completedStoryEvents: [
                {
                  seq: 1,
                  slot: 'column-1',
                  slotLabel: '专栏 1',
                  title: '专栏初题',
                  headline: '先出稿的专栏报道',
                  issueId: 'gz-async-1',
                  issueLabel: '第 1 期',
                  completedCount: 1,
                  totalCount: 2,
                  at: Date.now(),
                },
              ],
              storyStatuses: [],
            },
          }
        }
        return {
          ok: true,
          active: false,
          status: 'done',
          runId: 'run-async-1',
          result: {
            ok: true,
            stage: 'publish',
            issues: [
              {
                id: 'gz-async-1',
                issueLabel: '第 1 期',
                payload: {
                  mastheadTitle: '《异步测试报》',
                  leadStory: { headline: '最终头条定稿' },
                  columns: [{ headline: '先出稿的专栏报道' }],
                },
              },
            ],
          },
        }
      }
      if (action === 'prismState') {
        stateReloadCount += 1
        if (body.path === 'D:\\ReattachRepo') {
          return {
            ok: true,
            rootPath: 'D:\\ReattachRepo',
            gazette: {
              activeRun: {
                runId: 'run-reattach-1',
                mode: 'publish',
                percent: 45,
                stage: 'writing',
                stageLabel: '并行采编 第 2 期（已成稿 0/2）',
                completedStoryEvents: [],
                storyStatuses: [],
              },
            },
          }
        }
        return { ok: true, rootPath: body.path, gazette: { activeRun: null } }
      }
      if (action === 'prismConfig' && body.op === 'generateStatus' && body.runId === 'run-reattach-1') {
        reattachPollCount += 1
        return {
          ok: true,
          active: false,
          status: 'done',
          runId: 'run-reattach-1',
          result: {
            ok: true,
            stage: 'publish',
            issues: [
              {
                id: 'gz-re-1',
                issueLabel: '第 2 期',
                payload: { mastheadTitle: '《重连专刊》', leadStory: { headline: '重连成功' } },
              },
            ],
          },
        }
      }
      return { ok: true }
    },
  })

  const pubAccept = await asyncClient.confirmGazettePublish('w-async', {
    path: 'D:\\AsyncClientRepo',
    approvedTopics: [{ id: 't1', title: '头条', filePaths: [] }],
  })
  eq(pubAccept && pubAccept.accepted, true, 'confirmGazettePublish uses async acceptance immediately')
  ok(
    'prismProgress stays open with runId while async poller runs',
    Boolean(
      asyncUiState.prismProgress &&
      asyncUiState.prismProgress.open &&
      asyncUiState.prismProgress.runId === 'run-async-1',
    ),
  )
  // Wait for poller to survive transient error -> emit story toast -> finish full issue
  for (let i = 0; i < 60 && asyncUiState.prismProgress; i += 1) {
    await new Promise((r) => setTimeout(r, 15))
  }
  eq(asyncUiState.prismProgress, null, 'prismProgress clears cleanly after async job finishes')
  ok('Client reloaded Gazette state on partial story completion and final completion', stateReloadCount >= 2)
  const storyToast = asyncNotifs.find((n) => n.kind === 'gazette-story-done')
  const issueToast = asyncNotifs.find((n) => n.kind === 'gazette-published')
  ok(
    'Per-story completion emits 5s lightweight clickable toast without persisting in Notification Center',
    Boolean(
      storyToast &&
      storyToast.autoDismissMs === 5000 &&
      storyToast.persistInCenter === false &&
      storyToast.detailText.includes('先出稿的专栏报道') &&
      Boolean(storyToast.replaceKey),
    ),
  )
  ok(
    'Whole-issue completion emits 12s clickable toast with persistInCenter:true for Notification Center drawer',
    Boolean(
      issueToast &&
      issueToast.autoDismissMs === 12000 &&
      issueToast.persistInCenter === true &&
      issueToast.issueId === 'gz-async-1',
    ),
  )

  // Auto-reattach when reopening a folder with an in-flight Host activeRun
  asyncUiState.windows[0].path = 'D:\\ReattachRepo'
  await asyncClient.loadState('w-async', 'D:\\ReattachRepo')
  ok(
    'loadState auto-reattaches prismProgress when Host reports gazette.activeRun',
    Boolean(asyncUiState.prismProgress && asyncUiState.prismProgress.runId === 'run-reattach-1'),
  )
  for (let i = 0; i < 60 && asyncUiState.prismProgress; i += 1) {
    await new Promise((r) => setTimeout(r, 15))
  }
  ok(
    'Auto-reattached poller polls generateStatus(runId) to completion',
    reattachPollCount >= 1 && asyncUiState.prismProgress === null,
  )
  asyncClient.dispose()

  // 11c. GazetteLensView renders real-slot pending placeholder in Lead slot while finished Column 1 is readable!
  const pendingLens = createGazetteClientLens({
    h: ui.h,
    React: ui.React,
    prismClient: {
      openGitDiff: () => {},
      openGazetteScopePicker: () => {},
      startGazettePitch: () => {},
      fastPublishGazette: () => {},
      openSettings: () => {},
    },
    onPreviewFile: () => {},
  })
  const PartialCanvas = (p) => pendingLens.renderCanvas(p)
  const partialViewTree = ui.render(
    PartialCanvas,
    {
      win: { id: 'w-partial', path: 'D:\\PartialRepo' },
      winState: { generating: true },
      currentPath: 'D:\\PartialRepo',
      data: {
        rootPath: 'D:\\PartialRepo',
        gazette: {
          hasInitializedGazette: true,
          currentIssue: {
            id: 'gz-part-1',
            issueLabel: '第 1 期',
            toneStyle: 'engblog',
            payload: {
              schemaVersion: 2,
              voiceStyle: 'engblog',
              mastheadTitle: '《连载专刊》',
              inProgress: true,
              completedStoryCount: 1,
              totalStoryCount: 2,
              leadStory: {
                pending: true,
                kicker: '头版头条 · 采编中',
                headline: '正在撰写的头条专题',
                deck: '核心冲突挖掘中',
                pendingRoleLabel: '🔍 事实核查 & 主编终审',
                pendingRound: 1,
                pendingDetail: '正在交叉核验代码行号与 Diff',
                blocks: [],
              },
              columns: [
                {
                  kicker: '专栏 #1',
                  headline: '已出稿的可读专栏',
                  blocks: [{ type: 'paragraph', text: '这是已经出稿、可立刻阅读的真实专栏正文。' }],
                  evidencePaths: ['src/col.js'],
                },
              ],
              briefs: [],
            },
          },
        },
      },
    },
    'v5-partial-canvas',
  )
  eq(
    ui.findNodes(partialViewTree, (n) => n.props && n.props['data-gazette-in-progress'] === '1').length,
    1,
    'GazetteLensView renders live serializing pill when payload.inProgress is true',
  )
  const pendingSlots = ui.findNodes(partialViewTree, (n) => n.props && n.props['data-gazette-pending-story'] === '1')
  eq(pendingSlots.length, 1, 'GazetteLensView renders pending placeholder card in Lead slot')
  eq(
    pendingSlots[0].props['data-gazette-pending-slot'],
    'lead',
    'Pending card keeps true Lead slot without swapping Column into Lead',
  )
  const partialTxt = ui.textOf(partialViewTree)
  ok(
    'Finished Column #1 renders full readable body right alongside pending Lead slot',
    partialTxt.includes('已出稿的可读专栏') &&
      partialTxt.includes('这是已经出稿、可立刻阅读的真实专栏正文。') &&
      partialTxt.includes('正在交叉核验代码行号与 Diff'),
  )
}

// 12. Gazette Commit Scope Picker on-demand +20 commit loading & checked-selection preservation
{
  const scopeRpcCalls = []
  let scopeState = {
    info: { prism: true },
    windows: [{ id: 'w-scope', kind: 'folder', path: 'D:\\ScopeRepo', prismOpen: true, prismLens: 'gazette' }],
    prism: {
      configuredPathKeys: ['d:/scoperepo'],
      appliedLensesByPathKey: { 'd:/scoperepo': ['gazette'] },
      presets: [],
      byWindow: {
        'w-scope': {
          loading: false,
          data: {
            ok: true,
            rootPath: 'D:\\ScopeRepo',
            git: {
              present: true,
              branch: 'feat/scope',
              loadedCommitCount: 20,
              hasMoreCommits: true,
              commits: [
                { hash: 'c1', shortHash: 'c1', subject: 'feat: first commit', added: 20, removed: 5, files: 2 },
                { hash: 'c2', shortHash: 'c2', subject: 'fix: second commit', added: 8, removed: 2, files: 1 },
              ],
            },
            timelineBuckets: { today: [], week: [], month: [], earlier: [] },
            gazette: {
              hasInitializedGazette: true,
              gitBranch: 'feat/scope',
              loadedCommitCount: 20,
              hasMoreCommits: true,
              freshCommits: [
                { hash: 'c1', shortHash: 'c1', subject: 'feat: first commit', added: 20, removed: 5, files: 2 },
                { hash: 'c2', shortHash: 'c2', subject: 'fix: second commit', added: 8, removed: 2, files: 1 },
              ],
            },
          },
        },
      },
    },
    prismPitch: null,
  }
  const scopeClient = createPrismClient({
    getState: () => scopeState,
    patch: (next) => {
      scopeState = Object.assign({}, scopeState, next)
    },
    patchWindow: () => {},
    windowById: (id) => scopeState.windows.find((w) => w.id === id) || null,
    rpc: async (action, body) => {
      scopeRpcCalls.push({ action, body })
      if (action === 'prismConfig' && body.op === 'loadMoreGitCommits') {
        return {
          ok: true,
          pathKey: 'd:/scoperepo',
          commits: [
            { hash: 'c3', shortHash: 'c3', subject: 'refactor: older commit', added: 40, removed: 10, files: 4 },
          ],
          freshCommits: [
            { hash: 'c3', shortHash: 'c3', subject: 'refactor: older commit', added: 40, removed: 10, files: 4 },
          ],
          timelineBuckets: { today: [], week: [], month: [], earlier: [] },
          loadedCommitCount: 40,
          hasMoreCommits: false,
        }
      }
      return { ok: true }
    },
  })

  scopeClient.openGazetteScopePicker('w-scope', { path: 'D:\\ScopeRepo' })
  eq(scopeState.prismPitch.hasMoreCommits, true, 'openGazetteScopePicker carries hasMoreCommits:true')
  eq(scopeState.prismPitch.loadedCommitCount, 20, 'openGazetteScopePicker carries loadedCommitCount:20')

  const scopeModalMod = createGazettePitchModal({
    h: ui.h,
    React: ui.React,
    getState: () => scopeState,
    prismClient: scopeClient,
  })
  const scopeTree1 = ui.render(scopeModalMod.GazettePitchModal, {}, 'gazette-scope-load-more')
  const loadMoreScopeBtn = ui.findNodes(
    scopeTree1,
    (n) => n.type === 'button' && n.props['data-gazette-action'] === 'load-more-commits',
  )[0]
  ok('Gazette scope picker renders load-more-commits button when hasMoreCommits is true', Boolean(loadMoreScopeBtn))

  // Check commit c2 in addition to default-selected c1 before clicking load-more
  const rowC2 = ui.findNodes(scopeTree1, (n) => n.props && n.props['data-gazette-commit-row'] === 'c2')[0]
  rowC2.props.onClick({})
  const scopeTreeChecked = ui.render(scopeModalMod.GazettePitchModal, {}, 'gazette-scope-load-more')
  ok(
    'user selection includes both c1 and c2 before loading more commits',
    ui.textOf(scopeTreeChecked).includes('已选 2/2 条'),
  )

  const loadMoreBtn2 = ui.findNodes(
    scopeTreeChecked,
    (n) => n.type === 'button' && n.props['data-gazette-action'] === 'load-more-commits',
  )[0]
  await loadMoreBtn2.props.onClick()
  eq(scopeRpcCalls.length, 1, 'clicking load-more-commits sends loadMoreGitCommits RPC')
  eq(scopeRpcCalls[0].body.skip, 20, 'scope picker passes loadedCommitCount:20 as skip')
  eq(scopeState.prismPitch.freshCommits.length, 3, 'appends older freshCommit c3 into modal.freshCommits')
  eq(scopeState.prismPitch.hasMoreCommits, false, 'updates modal.hasMoreCommits to false on last page')

  const scopeTreeAfter = ui.render(scopeModalMod.GazettePitchModal, {}, 'gazette-scope-load-more')
  const afterTxt = ui.textOf(scopeTreeAfter)
  ok(
    'loading more commits renders new commit c3 while PRESERVING user selection (c1 & c2 stay checked)',
    afterTxt.includes('refactor: older commit') && afterTxt.includes('已选 2/3 条'),
  )
  eq(
    ui.findNodes(scopeTreeAfter, (n) => n.type === 'button' && n.props['data-gazette-action'] === 'load-more-commits')
      .length,
    0,
    'hides load-more-commits button once hasMoreCommits becomes false',
  )
  scopeClient.dispose()
}

// 17. Editorial 4-Theme Auto-Following, Scheme 1/3 Voice Mapping & Single-Border Highlighted Code Guard
{
  const edUi = createReactStub()
  let hostAppearance = 'light'
  const edLens = createGazetteClientLens({
    h: edUi.h,
    React: edUi.React,
    getState: () => ({ effectiveAppearance: hostAppearance }),
    prismClient: {
      openSettings: () => {},
      openGitDiff: () => {},
      startGazettePitch: () => {},
      fastPublishGazette: () => {},
      selectGazetteIssue: () => {},
      saveGazetteEditorial: () => {},
    },
  })

  const makeEdProps = (voiceStyle) => ({
    win: { id: 'w-ed-gz', path: 'D:\\EdRepo', prismOpen: true, prismLens: 'gazette' },
    winState: { loading: false, generating: false },
    currentPath: 'D:\\EdRepo',
    data: {
      rootPath: 'D:\\EdRepo',
      stats: { totalFiles: 64, totalDirs: 6 },
      spectrum: [],
      git: { present: true, branch: 'main', commits: [] },
      gazette: {
        hasInitializedGazette: true,
        editorialConfig: { toneStyle: voiceStyle },
        issuesList: [{ id: 'ed-iss-1', issueLabel: 'NO.04', toneStyle: voiceStyle, createdAt: 1733550000000 }],
        currentIssue: {
          id: 'ed-iss-1',
          issueLabel: 'NO.04',
          toneStyle: voiceStyle,
          createdAt: 1733550000000,
          payload: {
            schemaVersion: 2,
            voiceStyle,
            mastheadTitle: 'DSH 工程纪事',
            editionSummary: '无框跨页与四主题色阶验证',
            leadStory: {
              kicker: '封面专题',
              headline: '无框纸面与色块秩序：一页看清杂志排版',
              deck: '测试导语',
              blocks: [
                { type: 'paragraph', text: '测试开篇段落内容。' },
                { type: 'pullquote', text: '好的视觉秩序应当让人先看清内容。', attribution: '编辑部手记' },
              ],
              evidencePaths: ['src/prism/lenses/gazette.js'],
              evidenceCommits: [],
            },
            columns: [
              {
                kicker: '观察一',
                headline: '错位双开口线框',
                deck: '副栏一导语',
                blocks: [{ type: 'paragraph', text: '副栏一正文。' }],
                evidencePaths: [],
                evidenceCommits: [],
              },
              {
                kicker: '观察二',
                headline: '告别霓虹撞色：四支莫兰迪穿越亮暗',
                deck: '副栏二导语',
                blocks: [{ type: 'paragraph', text: '副栏二正文。' }],
                evidencePaths: [],
                evidenceCommits: [],
              },
            ],
            briefs: [
              { title: '浅色主题收口', text: '四主题亮暗自动跟随。', evidencePaths: ['src/ui/styles-prism.js'] },
            ],
          },
        },
      },
    },
  })

  const EdView = (p) => edLens.renderCanvas(p)
  const lightFeatureTree = edUi.render(EdView, makeEdProps('feature'), 'ed-light-follow')
  const lightSheet = edUi.findNodes(lightFeatureTree, (n) => n.props && n.props['data-gazette-paper'])[0]
  eq(
    lightSheet && lightSheet.props['data-gazette-paper'],
    'light',
    'Gazette automatically follows host effectiveAppearance="light" on initial render',
  )
  eq(
    lightSheet && lightSheet.props['data-gazette-paper-override'],
    'auto',
    'Gazette initial paper override state is auto',
  )
  const hasClass = (n, cls) =>
    String((n && n.props && n.props.className) || '')
      .split(/\s+/)
      .includes(cls)
  ok(
    'Gazette renders detached .gazette-utility-bar, .gazette-corner-stamp, and feature masthead .prism-hl-ribbon',
    edUi.findNodes(lightFeatureTree, (n) => hasClass(n, 'gazette-utility-bar')).length === 1 &&
      edUi.findNodes(lightFeatureTree, (n) => hasClass(n, 'gazette-corner-stamp')).length === 1 &&
      edUi.findNodes(lightFeatureTree, (n) => hasClass(n, 'prism-hl-ribbon')).length === 1,
  )
  ok(
    'Feature voice maps Scheme 1: Motif 4 lead headline + alternating tinted secondary columns (sage/mauve) with Motif 1 & Motif 2',
    edUi.findNodes(lightFeatureTree, (n) => String(n.props.className || '').includes('gazette-column is-tone-sage'))
      .length === 1 &&
      edUi.findNodes(lightFeatureTree, (n) => String(n.props.className || '').includes('gazette-column is-tone-mauve'))
        .length === 1 &&
      edUi.findNodes(lightFeatureTree, (n) => String(n.props.className || '').includes('prism-m1-lockup')).length >=
        1 &&
      edUi.findNodes(lightFeatureTree, (n) => String(n.props.className || '').includes('prism-m2-lockup')).length >= 1,
  )
  ok(
    'Pullquote renders delicate double-arc SVG accents (.gazette-pq-arc)',
    edUi.findNodes(lightFeatureTree, (n) => String(n.props.className || '').includes('gazette-pq-arc')).length === 2,
  )

  // Clicking toggle under light desktop switches to explicit dark override, clicking again returns to auto light
  const lightToggleBtn = edUi.findNodes(
    lightFeatureTree,
    (n) => n.type === 'button' && n.props['data-gazette-action'] === 'toggle-paper-mode',
  )[0]
  lightToggleBtn.props.onClick()
  const darkOverrideTree = edUi.render(EdView, makeEdProps('feature'), 'ed-light-follow')
  const darkOverrideSheet = edUi.findNodes(darkOverrideTree, (n) => n.props && n.props['data-gazette-paper'])[0]
  eq(
    darkOverrideSheet && darkOverrideSheet.props['data-gazette-paper'],
    'dark',
    'clicking toggle under light desktop switches Gazette to dark paper override',
  )
  eq(
    darkOverrideSheet && darkOverrideSheet.props['data-gazette-paper-override'],
    'dark',
    'manual dark override records data-gazette-paper-override="dark"',
  )
  const darkToggleBtn = edUi.findNodes(
    darkOverrideTree,
    (n) => n.type === 'button' && n.props['data-gazette-action'] === 'toggle-paper-mode',
  )[0]
  darkToggleBtn.props.onClick()
  const backAutoTree = edUi.render(EdView, makeEdProps('feature'), 'ed-light-follow')
  const backAutoSheet = edUi.findNodes(backAutoTree, (n) => n.props && n.props['data-gazette-paper'])[0]
  eq(
    backAutoSheet && backAutoSheet.props['data-gazette-paper'],
    'light',
    'clicking toggle a second time returns to light mode',
  )
  eq(
    backAutoSheet && backAutoSheet.props['data-gazette-paper-override'],
    'auto',
    'returning to host mode clears override back to auto',
  )

  // EngBlog maps Scheme 3: bare ink masthead (no ribbon), Motif 2 waist-overlap hero + tinted Morandi secondary columns
  const engTree = edUi.render(EdView, makeEdProps('engblog'), 'ed-engblog-scheme3')
  eq(
    edUi.findNodes(engTree, (n) => String(n.props.className || '').includes('prism-hl-ribbon')).length,
    0,
    'EngBlog keeps crisp pure-ink masthead without highlighter ribbon',
  )
  ok(
    'EngBlog renders Scheme 3 waist-overlap hero (.prism-m2-lockup.is-hero) and alternating tinted Morandi secondary columns (sage/mauve)',
    edUi.findNodes(engTree, (n) => String(n.props.className || '').includes('prism-m2-lockup is-hero')).length === 1 &&
      edUi.findNodes(engTree, (n) => String(n.props.className || '').includes('gazette-column is-tone-sage')).length ===
        1 &&
      edUi.findNodes(engTree, (n) => String(n.props.className || '').includes('gazette-column is-tone-mauve'))
        .length === 1 &&
      edUi.findNodes(engTree, (n) => String(n.props.className || '').includes('prism-m1-lockup')).length >= 1 &&
      edUi.findNodes(engTree, (n) => String(n.props.className || '').includes('prism-m2-lockup')).length >= 2,
  )

  // Regression guard: Gazette paper sheet must grow with content (flex:1 0 auto) & scroll host stays transparent
  // so glass/paper-mode toggling never splits or truncates below the first viewport height
  ok(
    'Gazette scroll container is transparent and .gazette-sheet uses flex:1 0 auto to prevent 100vh viewport seam',
    SHARED_CSS.includes('.gazette-scroll{padding:0;gap:0;background:transparent}') &&
      SHARED_CSS.includes('.gazette-sheet{flex:1 0 auto;width:100%;min-height:100%'),
  )

  // Dual-track inline emphasis (**accent bold** + ==ink bold with themed underline==)
  const underNodes = renderInlineRichText(
    edUi.h,
    '受理只是把失败挪位，==真正的账要在 `executeRun` 收尾阶段算==，并保留 **幂等状态**。',
  )
  const underTree = { type: 'div', props: {}, children: underNodes }
  const underMarks = edUi.findNodes(underTree, (n) => n.type === 'mark' && n.props.className === 'gazette-inline-under')
  const strongTags = edUi.findNodes(
    underTree,
    (n) => n.type === 'strong' && n.props.className === 'gazette-inline-strong',
  )
  ok(
    'renderInlineRichText renders ==phrase== as <mark class="gazette-inline-under"> with nested code & **accent bold**',
    underMarks.length === 1 &&
      edUi.findNodes(underMarks[0], (n) => n.type === 'code' && edUi.textOf(n) === 'executeRun').length === 1 &&
      strongTags.length === 1 &&
      edUi.textOf(strongTags[0]) === '幂等状态',
  )
  const codeCompareNodes = renderInlineRichText(edUi.h, '当条件为 x == 1 且 y == 2 或 a === b 时不应误触发下划线')
  ok(
    'renderInlineRichText does not false-trigger ==...== on spaced code equality operators',
    edUi.findNodes({ type: 'div', props: {}, children: codeCompareNodes }, (n) => n.type === 'mark').length === 0,
  )
  eq(isLeadAccentEligible('==中文开篇强调== 继续叙述'), true, 'isLeadAccentEligible strips leading == marker')
  ok(
    'SHARED_CSS styles dual-track .gazette-inline-strong (voice color) and .gazette-inline-under (themed underline)',
    SHARED_CSS.includes('.gazette-inline-strong{font-weight:700;color:var(--ed-voice-em') &&
      SHARED_CSS.includes(
        '.gazette-inline-under{font-weight:700;color:var(--ed-ink-1);background:transparent;border-bottom:1.8px solid var(--ed-voice-under',
      ),
  )

  // Subhead 2-char colon split + delimiter-less Callout automatic semantic badge fallback
  const subCalloutProps = makeEdProps('engblog')
  subCalloutProps.data.gazette.currentIssue.payload.leadStory.blocks = [
    { type: 'subhead', text: '受理：毫秒级返回 runId，执行脱离响应' },
    {
      type: 'callout',
      variant: 'tradeoff',
      title: '为什么不能只把超时调大',
      text: '拉长超时只能推迟失败，无法跨刷新恢复状态。',
    },
  ]
  const subCalloutTree = edUi.render(EdView, subCalloutProps, 'ed-subhead-callout')
  const renderedSubhead = edUi.findNodes(subCalloutTree, (n) => n.props['data-gazette-block'] === 'subhead')[0]
  const renderedCallout = edUi.findNodes(subCalloutTree, (n) => n.props['data-gazette-block'] === 'callout')[0]
  eq(
    edUi.textOf(edUi.findNodes(renderedSubhead, (n) => n.props.className === 'prism-m4-block')[0]),
    '受理',
    '2-char colon subhead extracts compact Motif 4 block instead of over-long comma prefix',
  )
  eq(
    edUi.textOf(edUi.findNodes(renderedSubhead, (n) => n.props.className === 'prism-m4-tail')[0]),
    '毫秒级返回 runId，执行脱离响应',
    '2-char colon subhead places remainder on thick underline tail',
  )
  eq(
    edUi.textOf(edUi.findNodes(renderedCallout, (n) => n.props.className === 'prism-m4-block')[0]),
    '设计取舍',
    'delimiter-less callout title auto-pairs semantic variant badge as Motif 4 block',
  )
  eq(
    edUi.textOf(edUi.findNodes(renderedCallout, (n) => n.props.className === 'prism-m4-tail')[0]),
    '为什么不能只把超时调大',
    'delimiter-less callout title renders on Motif 4 underlined tail',
  )
  const writerPrompt = buildSingleStoryWriterPrompt({ voiceId: 'engblog' })
  ok(
    'Gazette writer prompt guides ==underline== emphasis and 2-part subhead rhythm',
    writerPrompt.includes('==关键判断句==') && writerPrompt.includes('2~10字短锚词'),
  )

  // Regression guard: highlighted code line MUST NOT add a duplicate left border stripe
  const codeLineRule = SHARED_CSS.split('\n').find((l) => l.startsWith('.gazette-code-line{')) || ''
  const codeHlRule = SHARED_CSS.split('\n').find((l) => l.startsWith('.gazette-code-line.is-highlighted{')) || ''
  ok(
    'highlighted code lines omit duplicate border-left stripe (outer .gazette-code-block already carries the single left accent bar)',
    codeLineRule.length > 0 &&
      !codeLineRule.includes('border-left') &&
      codeHlRule.length > 0 &&
      !codeHlRule.includes('border-left') &&
      SHARED_CSS.includes('.gazette-code-line.is-highlighted .gazette-code-ln{'),
  )
  ok(
    '3b1b solid cyan blocks use theme-adaptive --ed-3b1b-ink (#FFFFFF in light, #0B1220 in dark)',
    SHARED_CSS.includes('--ed-3b1b-ink:#FFFFFF') && SHARED_CSS.includes('--ed-3b1b-ink:#0B1220'),
  )
}

console.log(`prism-gazette-ui unit: ${checks} checks passed`)
