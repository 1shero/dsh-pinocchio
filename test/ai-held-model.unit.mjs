/**
 * Pure domain model, capsule UI, popover positioning, and 4-theme CSS contract tests
 * for Held Messages ("待发消息").
 */
import { strict as assert } from 'node:assert'
import { normalizePathKey } from '../src/core/paths.js'
import {
  classifyHeldItem,
  countHeldBuckets,
  filterAndSortHeldItems,
  hasHeldContent,
  resolveCapsuleState,
  resolveEditExitAction,
  resolveNewItemBinding,
  shouldTriggerTurnEndPulse,
  sortHeldItems,
  validateHeldPayload,
} from '../src/ai/held-model.js'
import { createHeldEntryButton } from '../src/ai/held-entry.js'
import { computeHeldPopoverPosition, createHeldPopover } from '../src/ai/held-popover.js'
import { AI_CSS } from '../src/ui/styles/ai.js'
import { OVERLAYS_CSS } from '../src/ui/styles-overlays.js'
import { LIGHT_THEME_CSS } from '../src/ui/styles-light.js'

let passed = 0
async function test(name, fn) {
  await fn()
  passed += 1
  console.log('  ok  ' + name)
}

function makeCtx(overrides = {}) {
  return {
    activeSessionId: 'sess-1',
    activeSessionTitle: '当前会话A',
    currentWorkspacePath: 'D:\\work\\alpha',
    currentWorkspaceTitle: 'Alpha',
    knownSessionIds: new Set(['sess-1', 'sess-2', 'sess-other-ws']),
    knownWorkspacePaths: new Set([normalizePathKey('D:\\work\\alpha'), normalizePathKey('D:\\work\\beta')]),
    workspaceTitlesByPath: new Map([
      [normalizePathKey('D:\\work\\alpha'), 'Alpha（新名字）'],
      [normalizePathKey('D:\\work\\beta'), 'Beta'],
    ]),
    sessionTitlesById: new Map([
      ['sess-1', '会话A（已重命名）'],
      ['sess-2', '会话B'],
      ['sess-other-ws', 'Beta会话'],
    ]),
    sessionsReady: true,
    workspacesReady: true,
    ...overrides,
  }
}

test('hasHeldContent and validateHeldPayload follow native DSH image limits & allow 0-byte files', () => {
  assert.equal(hasHeldContent({ text: '   ', references: [], attachments: [] }), false)
  assert.equal(hasHeldContent({ text: 'hello' }), true)
  assert.equal(hasHeldContent({ text: '', references: [{ path: 'D:\\a.js' }] }), true)
  assert.equal(hasHeldContent({ text: '', attachments: [{ blobId: 'b1', kind: 'file', size: 0 }] }), true)

  // 0-byte generic file + 25 generic files + 1 valid image passes
  const valid = validateHeldPayload({
    text: '',
    attachments: [
      { blobId: 'zero', kind: 'file', name: 'empty.txt', mediaType: 'text/plain', size: 0 },
      ...Array.from({ length: 25 }, (_, i) => ({
        blobId: `f-${i}`,
        kind: 'file',
        name: `f-${i}.bin`,
        mediaType: 'application/octet-stream',
        size: 120 * 1024 * 1024,
      })),
      { blobId: 'img-1', kind: 'image', name: 'shot.png', mediaType: 'image/png', size: 2048 },
    ],
  })
  assert.equal(valid.ok, true)

  // Oversize image (> 50 MiB default) fails
  const badImg = validateHeldPayload({
    text: '',
    attachments: [{ blobId: 'big', kind: 'image', name: 'big.png', mediaType: 'image/png', size: 51 * 1024 * 1024 }],
  })
  assert.equal(badImg.ok, false)
  assert.equal(badImg.code, 'IMAGE_TOO_LARGE')
})

test('loose-coupling classification: rename stays bound, move/relocate/delete detaches to 独立', () => {
  const ctx = makeCtx()

  // 1. Renamed session + renamed workspace -> still bound in session & workspace, showing LIVE titles
  const renamed = classifyHeldItem(
    {
      id: 'h1',
      sessionId: 'sess-1',
      sessionTitle: '旧会话名',
      workspacePath: 'd:/work/alpha/',
      workspaceTitle: '旧工作区名',
    },
    ctx,
  )
  assert.equal(renamed.isDetached, false)
  assert.equal(renamed.inSession, true)
  assert.equal(renamed.inWorkspace, true)
  assert.equal(renamed.liveSessionTitle, '会话A（已重命名）')
  assert.equal(renamed.liveWsTitle, 'Alpha（新名字）')
  assert.equal(renamed.canReassignToCurrent, false)

  // 2. Sibling session in same workspace -> inWorkspace, canJumpToOriginSession & canReassignToCurrent
  const sibling = classifyHeldItem(
    { id: 'h2', sessionId: 'sess-2', sessionTitle: '会话B', workspacePath: 'D:\\work\\alpha', workspaceTitle: 'Alpha' },
    ctx,
  )
  assert.equal(sibling.isDetached, false)
  assert.equal(sibling.inSession, false)
  assert.equal(sibling.inWorkspace, true)
  assert.equal(sibling.canJumpToOriginSession, true)
  assert.equal(sibling.canReassignToCurrent, true)

  // 3. Workspace relocated/moved/deleted -> automatically detaches to 独立 with provenance label
  const movedWs = classifyHeldItem(
    {
      id: 'h3',
      sessionId: 'sess-1',
      sessionTitle: '旧会话',
      workspacePath: 'D:\\work\\moved-away',
      workspaceTitle: '老项目',
    },
    ctx,
  )
  assert.equal(movedWs.isDetached, true)
  assert.equal(movedWs.detachReason, 'workspace-missing')
  assert.equal(movedWs.inSession, false)
  assert.equal(movedWs.inWorkspace, false)
  assert.ok(movedWs.provenanceLabel.includes('原属：老项目 / 旧会话'))
  assert.equal(movedWs.canReassignToCurrent, true)

  // 4. Session deleted -> detaches to 独立 even if workspace still exists
  const deletedSess = classifyHeldItem(
    {
      id: 'h4',
      sessionId: 'sess-gone',
      sessionTitle: '删掉的会话',
      workspacePath: 'D:\\work\\alpha',
      workspaceTitle: 'Alpha',
    },
    ctx,
  )
  assert.equal(deletedSess.isDetached, true)
  assert.equal(deletedSess.detachReason, 'session-missing')
  assert.ok(deletedSess.provenanceLabel.includes('原属：Alpha / 删掉的会话'))

  // 5. Explicit standalone item (plain folder / created in 独立 tab)
  const standalone = classifyHeldItem({ id: 'h5', sessionId: '', workspacePath: '' }, ctx)
  assert.equal(standalone.isDetached, true)
  assert.equal(standalone.detachReason, 'explicit')
  assert.equal(standalone.provenanceLabel, '独立备忘')
})

test('cold-start guard: sessionsReady=false / workspacesReady=false never falsely detaches items', () => {
  const coldCtx = makeCtx({
    knownSessionIds: new Set(),
    knownWorkspacePaths: new Set(),
    sessionsReady: false,
    workspacesReady: false,
  })
  const item = { id: 'h1', sessionId: 'sess-1', workspacePath: 'D:\\work\\alpha' }
  const meta = classifyHeldItem(item, coldCtx)
  assert.equal(meta.isDetached, false)
  assert.equal(meta.inSession, true)
  assert.equal(meta.inWorkspace, true)
})

test('4-tab filtering & sorting: pinned first, then FIFO (createdAt ASC)', () => {
  const ctx = makeCtx()
  const items = [
    { id: 'a', createdAt: 300, pinned: false, sessionId: 'sess-1', workspacePath: 'D:\\work\\alpha' },
    { id: 'b', createdAt: 100, pinned: false, sessionId: 'sess-1', workspacePath: 'D:\\work\\alpha' },
    { id: 'c', createdAt: 200, pinned: true, sessionId: 'sess-1', workspacePath: 'D:\\work\\alpha' },
    { id: 'd', createdAt: 150, pinned: false, sessionId: 'sess-2', workspacePath: 'D:\\work\\alpha' },
    { id: 'e', createdAt: 120, pinned: false, sessionId: 'sess-other-ws', workspacePath: 'D:\\work\\beta' },
    { id: 'f', createdAt: 180, pinned: false, sessionId: '', workspacePath: '' },
  ]
  const sorted = sortHeldItems(items)
  assert.deepEqual(
    sorted.map((x) => x.id),
    ['c', 'b', 'e', 'd', 'f', 'a'],
  )

  const counts = countHeldBuckets(items, ctx)
  assert.deepEqual(counts, { session: 3, workspace: 4, detached: 1, all: 6 })

  assert.deepEqual(
    filterAndSortHeldItems(items, 'session', ctx).rows.map((r) => r.item.id),
    ['c', 'b', 'a'],
  )
  assert.deepEqual(
    filterAndSortHeldItems(items, 'workspace', ctx).rows.map((r) => r.item.id),
    ['c', 'b', 'd', 'a'],
  )
  assert.deepEqual(
    filterAndSortHeldItems(items, 'detached', ctx).rows.map((r) => r.item.id),
    ['f'],
  )
  assert.equal(filterAndSortHeldItems(items, 'all', ctx).rows.length, 6)
})

test('resolveCapsuleState covers dual mode, independent pinning, archived, new-session & plain folder', () => {
  // Non-empty composer -> save mode, alwaysPinned, pulse suppressed
  const save = resolveCapsuleState({
    isArchived: false,
    composerNonEmpty: true,
    sessionCount: 2,
    workspaceCount: 3,
    detachedCount: 0,
    allCount: 3,
    activeSessionId: 'sess-1',
    currentWorkspacePath: 'D:\\work\\alpha',
    turnEndPulse: true,
  })
  assert.equal(save.mode, 'save')
  assert.equal(save.label, '存入待发')
  assert.equal(save.alwaysPinned, true)
  assert.equal(save.turnEndPulse, false)
  assert.equal(save.badgeCount, 2)

  // Archived session NEVER switches to save mode even if composerNonEmpty
  const archived = resolveCapsuleState({
    isArchived: true,
    composerNonEmpty: true,
    sessionCount: 1,
    activeSessionId: 'sess-1',
    currentWorkspacePath: 'D:\\work\\alpha',
  })
  assert.equal(archived.mode, 'open')
  assert.equal(archived.label, '待发')
  assert.equal(archived.alwaysPinned, true)

  // Empty composer + 0 items -> hover-reveal (alwaysPinned: false)
  const idleEmpty = resolveCapsuleState({
    isArchived: false,
    composerNonEmpty: false,
    sessionCount: 0,
    workspaceCount: 2,
    activeSessionId: 'sess-1',
    currentWorkspacePath: 'D:\\work\\alpha',
  })
  assert.equal(idleEmpty.mode, 'open')
  assert.equal(idleEmpty.alwaysPinned, false)
  assert.equal(idleEmpty.defaultLeftTab, 'session')
  assert.equal(idleEmpty.defaultRightTab, 'workspace')

  // + 新建会话 (no activeSessionId, has workspace) -> opens workspace tab & shows workspace count
  const newSess = resolveCapsuleState({
    composerNonEmpty: false,
    sessionCount: 0,
    workspaceCount: 4,
    detachedCount: 1,
    allCount: 5,
    activeSessionId: '',
    currentWorkspacePath: 'D:\\work\\alpha',
  })
  assert.equal(newSess.defaultLeftTab, 'workspace')
  assert.equal(newSess.badgeCount, 4)

  // Plain non-workspace folder -> opens detached (or all when detached=0 and all>0), right-click opens all
  const plain = resolveCapsuleState({
    composerNonEmpty: false,
    sessionCount: 0,
    workspaceCount: 0,
    detachedCount: 0,
    allCount: 3,
    activeSessionId: '',
    currentWorkspacePath: '',
  })
  assert.equal(plain.defaultLeftTab, 'all')
  assert.equal(plain.defaultRightTab, 'all')
})

test('resolveNewItemBinding respects active tab and plain-folder fallback', () => {
  const ctx = makeCtx()
  assert.deepEqual(resolveNewItemBinding('detached', ctx), {
    sessionId: '',
    sessionTitle: '',
    workspacePath: '',
    workspaceTitle: '',
  })
  assert.deepEqual(resolveNewItemBinding('workspace', ctx), {
    sessionId: '',
    sessionTitle: '',
    workspacePath: 'D:\\work\\alpha',
    workspaceTitle: 'Alpha',
  })
  assert.deepEqual(resolveNewItemBinding('session', ctx), {
    sessionId: 'sess-1',
    sessionTitle: '当前会话A',
    workspacePath: 'D:\\work\\alpha',
    workspaceTitle: 'Alpha',
  })
  assert.deepEqual(resolveNewItemBinding('all', { activeSessionId: '', currentWorkspacePath: '' }), {
    sessionId: '',
    sessionTitle: '',
    workspacePath: '',
    workspaceTitle: '',
  })
})

test('resolveEditExitAction enforces Esc auto-save, cancel-button revert, blank guard & outside-popover close', () => {
  const before = { text: '原内容', references: [], attachments: [] }
  const edited = { text: '修改后', references: [], attachments: [] }
  const blank = { text: '   ', references: [], attachments: [] }

  // Esc auto-saves without closing popover
  assert.deepEqual(resolveEditExitAction(before, edited, 'escape', false), {
    action: 'save',
    closePopover: false,
    notify: '',
  })
  // Click outside card auto-saves without closing popover
  assert.deepEqual(resolveEditExitAction(before, edited, 'outside-card', false), {
    action: 'save',
    closePopover: false,
    notify: '',
  })
  // Click outside popover auto-saves AND closes popover
  assert.deepEqual(resolveEditExitAction(before, edited, 'outside-popover', false), {
    action: 'save',
    closePopover: true,
    notify: '',
  })
  // Explicit Cancel button reverts without saving or closing popover
  assert.deepEqual(resolveEditExitAction(before, edited, 'cancel-button', false), {
    action: 'revert',
    closePopover: false,
    notify: '',
  })
  // Explicit Cancel on new card discards new card
  assert.deepEqual(resolveEditExitAction(blank, edited, 'cancel-button', true), {
    action: 'discard-new',
    closePopover: false,
    notify: '',
  })
  // Editing existing card to blank reverts with notification (never silently deletes!)
  const blankExisting = resolveEditExitAction(before, blank, 'escape', false)
  assert.equal(blankExisting.action, 'revert')
  assert.ok(blankExisting.notify.includes('恢复'))
  // Blank new card silently discards
  const blankNew = resolveEditExitAction(blank, blank, 'escape', true)
  assert.equal(blankNew.action, 'discard-new')
  assert.equal(blankNew.notify, '')
  // Unchanged existing card -> noop
  assert.equal(
    resolveEditExitAction(before, { text: '原内容', references: [], attachments: [] }, 'escape', false).action,
    'noop',
  )
})

test('shouldTriggerTurnEndPulse fires only on matching active session with held items and closed popover', () => {
  assert.equal(
    shouldTriggerTurnEndPulse({
      finishedSessionId: 's1',
      activeSessionId: 's1',
      sessionHeldCount: 1,
      popoverOpen: false,
    }),
    true,
  )
  assert.equal(
    shouldTriggerTurnEndPulse({
      finishedSessionId: 's1',
      activeSessionId: 's1',
      sessionHeldCount: 0,
      popoverOpen: false,
    }),
    false,
  )
  assert.equal(
    shouldTriggerTurnEndPulse({
      finishedSessionId: 's1',
      activeSessionId: 's2',
      sessionHeldCount: 2,
      popoverOpen: false,
    }),
    false,
  )
  assert.equal(
    shouldTriggerTurnEndPulse({
      finishedSessionId: 's1',
      activeSessionId: 's1',
      sessionHeldCount: 2,
      popoverOpen: true,
    }),
    false,
  )
})

test('HeldEntryButton VNode structure, popover bottom-anchoring & 4-theme CSS contracts', () => {
  const h = (type, props, ...children) => ({ type, props: props || {}, children })
  const { HeldEntryButton } = createHeldEntryButton({ h })
  let leftCalled = 0
  let rightCalled = 0
  const node = HeldEntryButton({
    mode: 'save',
    label: '存入待发',
    badgeCount: 3,
    alwaysPinned: true,
    turnEndPulse: false,
    onLeftClick: () => {
      leftCalled += 1
    },
    onRightClick: () => {
      rightCalled += 1
    },
  })
  assert.equal(node.props.className.includes('fm-held-entry-wrap'), true)
  const btn = node.children[0]
  assert.equal(btn.props['data-held-entry'], '1')
  assert.equal(btn.props['data-held-mode'], 'save')
  assert.equal(btn.props.className.includes('is-pinned'), true)
  assert.equal(btn.props.className.includes('is-save-mode'), true)
  btn.props.onClick({ stopPropagation() {} })
  btn.props.onContextMenu({ preventDefault() {}, stopPropagation() {} })
  assert.equal(leftCalled, 1)
  assert.equal(rightCalled, 1)

  // Bottom-anchored above capsule when headroom >= 220; flips below when cramped at top
  const above = computeHeldPopoverPosition({ left: 120, top: 560, height: 26 }, { width: 1280, height: 760 })
  assert.ok(above.bottom !== null && above.top === null)
  const below = computeHeldPopoverPosition({ left: 120, top: 80, height: 26 }, { width: 1280, height: 760 })
  assert.ok(below.top !== null && below.bottom === null)

  // 4-theme CSS coverage & Pitfall checks (no backdrop-filter on scroll cards, flex:0 0 auto + min-height:0)
  assert.ok(
    AI_CSS.includes('.fm-cmd-sidechat-float:where(:has(.fm-held-entry-btn.is-pinned):not([data-menu-open="1"]))'),
    'low-specificity :where pinning allows hover/focus to reveal sibling capsules',
  )
  assert.ok(AI_CSS.includes('.fm-cmd.is-archived .fm-held-entry-btn{cursor:default;opacity:1}'))
  assert.ok(AI_CSS.includes('.fm-root[data-fm-theme="glass"] .fm-held-entry-btn.is-save-mode'))
  assert.ok(AI_CSS.includes('@media (prefers-reduced-motion:reduce)'))
  assert.ok(OVERLAYS_CSS.includes('.fm-held-popover{position:fixed;'))
  assert.ok(OVERLAYS_CSS.includes('corner-shape:round'))
  assert.ok(OVERLAYS_CSS.includes('.fm-root[data-fm-theme="glass"] .fm-held-popover{'))
  assert.ok(
    OVERLAYS_CSS.includes('.fm-held-body{flex:1 1 auto;min-height:0;overflow-y:auto;overscroll-behavior:contain;'),
  )
  assert.ok(OVERLAYS_CSS.includes('.fm-held-card{flex:0 0 auto;'))
  assert.ok(
    !/\.fm-held-card\{[^}]*backdrop-filter/.test(OVERLAYS_CSS),
    'no backdrop-filter on scroll cards (Pitfall #24)',
  )
  assert.ok(LIGHT_THEME_CSS.includes('.fm-held-popover{'))
  assert.ok(LIGHT_THEME_CSS.includes('[data-fm-theme="glass"][data-fm-appearance="light"] .fm-held-popover{'))
  assert.ok(LIGHT_THEME_CSS.includes('.fm-held-floating-undo{'))
})

await test('HeldPopover component wires string ids to onDelete/onReassign, inline edit chip removal & Esc auto-save', async () => {
  const h = (type, props, ...children) => ({
    type,
    props: props || {},
    children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
  })
  const walk = (node, out = []) => {
    if (!node || typeof node !== 'object') return out
    if (Array.isArray(node)) {
      for (const n of node) walk(n, out)
      return out
    }
    out.push(node)
    if (Array.isArray(node.children)) walk(node.children, out)
    return out
  }

  const slots = []
  let cursor = 0
  const effects = []
  const fakeReact = {
    useRef(init) {
      const idx = cursor++
      if (!(idx in slots)) slots[idx] = { current: init }
      return slots[idx]
    },
    useState(init) {
      const idx = cursor++
      if (!(idx in slots)) slots[idx] = typeof init === 'function' ? init() : init
      const setter = (next) => {
        slots[idx] = typeof next === 'function' ? next(slots[idx]) : next
      }
      return [slots[idx], setter]
    },
    useMemo(fn) {
      return fn()
    },
    useCallback(fn) {
      return fn
    },
    useEffect(fn, deps) {
      effects.push({ fn, deps })
    },
  }

  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  const winListeners = new Map()
  const docListeners = new Map()
  globalThis.document = {
    addEventListener(type, fn) {
      docListeners.set(type, fn)
    },
    removeEventListener(type) {
      docListeners.delete(type)
    },
  }
  globalThis.window = {
    innerWidth: 1280,
    innerHeight: 760,
    addEventListener(type, fn) {
      winListeners.set(type, fn)
    },
    removeEventListener(type) {
      winListeners.delete(type)
    },
  }

  try {
    const { HeldPopover } = createHeldPopover({ h, React: fakeReact })
    const deletedIds = []
    const reassignedIds = []
    const updates = []
    let closeCalls = 0
    const item1 = {
      id: 'held-str-1',
      text: '初始文案',
      references: [{ path: 'D:\\work\\alpha\\a.js', name: 'a.js' }],
      attachments: [],
      sessionId: 'sess-2',
      sessionTitle: '会话B',
      workspacePath: 'D:\\work\\alpha',
      workspaceTitle: 'Alpha',
      createdAt: 100,
      pinned: false,
    }
    const baseProps = {
      open: true,
      items: [item1],
      activeTab: 'workspace',
      classificationCtx: makeCtx(),
      onDelete: async (id) => {
        deletedIds.push(id)
        return { ok: true }
      },
      onReassign: async (id) => {
        reassignedIds.push(id)
        return { ok: true }
      },
      onUpdate: async (payload) => {
        updates.push(payload)
        return { ok: true }
      },
      onClose: () => {
        closeCalls += 1
      },
    }
    const render = () => {
      cursor = 0
      effects.length = 0
      const tree = HeldPopover(baseProps)
      for (const eff of effects) eff.fn()
      return walk(tree)
    }

    // 1. Verify onDelete & onReassign receive STRING item.id (never the item object!)
    const nodes1 = render()
    const reassignBtn = nodes1.find((n) => n.props && n.props['data-held-action'] === 'reassign')
    const delBtn = nodes1.find((n) => n.props && n.props['data-held-action'] === 'delete')
    assert.ok(reassignBtn && delBtn, 'reassign and delete buttons render')
    reassignBtn.props.onClick()
    delBtn.props.onClick()
    await new Promise((r) => setTimeout(r, 0))
    assert.deepEqual(reassignedIds, ['held-str-1'])
    assert.deepEqual(deletedIds, ['held-str-1'])

    // 2. Enter inline edit, modify text & remove ref chip (×), then press window-level Esc -> auto-saves!
    const editBtn = nodes1.find((n) => n.props && n.props['data-held-action'] === 'edit')
    editBtn.props.onClick()
    await new Promise((r) => setTimeout(r, 0))
    const editNodes = render()
    const ta = editNodes.find((n) => n.type === 'textarea')
    const chipX = editNodes.find((n) => n.props && n.props.className === 'fm-held-chip-x')
    assert.ok(ta && chipX, 'inline editor renders textarea and removable reference chip')
    ta.props.onChange({ currentTarget: { value: '编辑后文案' } })
    chipX.props.onClick()
    render()

    const keyListener = winListeners.get('keydown')
    assert.equal(typeof keyListener, 'function', 'window Escape capture listener registered')
    keyListener({
      key: 'Escape',
      isComposing: false,
      preventDefault() {},
      stopPropagation() {},
    })
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(updates.length, 1, 'Esc auto-saves modified edit')
    assert.equal(updates[0].id, 'held-str-1')
    assert.equal(updates[0].text, '编辑后文案')
    assert.equal(updates[0].references.length, 0, 'chip removal persisted on Esc auto-save')
    assert.equal(closeCalls, 0, 'first Esc exits edit without closing popover')

    // 3. Explicit Cancel button discards changes without calling onUpdate
    const editBtn2 = render().find((n) => n.props && n.props['data-held-action'] === 'edit')
    editBtn2.props.onClick()
    await new Promise((r) => setTimeout(r, 0))
    render()
      .find((n) => n.type === 'textarea')
      .props.onChange({ currentTarget: { value: '放弃的改动' } })
    const cancelBtn = render().find((n) => n.props && n.props['data-held-edit-cancel'] === '1')
    assert.ok(cancelBtn, 'explicit Cancel button renders inside edit card')
    cancelBtn.props.onClick()
    await new Promise((r) => setTimeout(r, 0))
    assert.equal(updates.length, 1, 'Cancel discards without saving')
  } finally {
    globalThis.document = prevDoc
    globalThis.window = prevWin
  }
})

console.log(`\nai-held-model unit: ${passed} tests passed`)
