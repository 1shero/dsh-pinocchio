// Unit tests for Wave 1.5 Notification Center 5s countdown card, actions & Alt+X shortcut.
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createNotificationCenter } from '../src/ui/notification-center.js'
import { createFileOpOverlay } from '../src/ui/file-op-toast.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const pkgRoot = path.resolve(here, '..')

let passed = 0
const failures = []

async function run(name, fn) {
  try {
    await fn()
    passed += 1
  } catch (error) {
    failures.push(`${name}: ${error && error.stack ? error.stack : String(error)}`)
  }
}

function makeFakeCenter() {
  let state = { fileOps: [], toasts: [], notifCenterOpen: false }
  let clock = 10000
  const nc = createNotificationCenter({
    getState: () => state,
    patch: (p) => {
      state = Object.assign({}, state, p)
    },
    now: () => clock,
  })
  return {
    nc,
    getState: () => state,
    advance: (ms) => {
      clock += ms
      nc.tick(ms)
    },
  }
}

await run(
  '5s phase countdown supports hover-pause, expire callback, manual cancel & Alt+X triggerShortcut',
  async () => {
    const { nc, getState, advance } = makeFakeCenter()
    try {
      assert.equal(nc.triggerShortcut('Alt+X'), false, 'no active countdown -> triggerShortcut returns false')

      let expired = 0
      let cancelled = 0
      const id1 = nc.showNotice({
        idPrefix: 'phcd',
        kind: 'phaseCountdown',
        status: 'info',
        replaceKey: 'phase-countdown:s1:20',
        autoDismissMs: 5000,
        countdownMs: 5000,
        shortcutKey: 'Alt+X',
        label: '已识别到章节结束（#1–#2），5s 后自动总结',
        detailText: '第 #3 轮开启新话题，倒计时结束后回溯冻结',
        actions: [{ id: 'cancel', label: '取消', shortcutLabel: 'Alt+X', tone: 'cancel' }],
        onExpire: () => {
          expired += 1
        },
        onManualDismiss: () => {
          cancelled += 1
        },
      })

      // Hover pause halts countdown even when 5000ms elapses
      nc.setCardHoverPaused(id1, true)
      advance(5000)
      assert.equal(expired, 0)
      assert.equal(getState().fileOps.length, 1)

      // Unpause -> expires cleanly and invokes onExpire once
      nc.setCardHoverPaused(id1, false)
      advance(5200)
      assert.equal(expired, 1)
      assert.equal(cancelled, 0)

      // Second countdown cancelled via Alt+X triggerShortcut -> invokes onManualDismiss once, 0 onExpire!
      nc.showNotice({
        idPrefix: 'phcd',
        kind: 'phaseCountdown',
        status: 'info',
        replaceKey: 'phase-countdown:s1:30',
        autoDismissMs: 5000,
        countdownMs: 5000,
        shortcutKey: 'Alt+X',
        label: '已识别到章节结束（#3–#4），5s 后自动总结',
        actions: [{ id: 'cancel', label: '取消', shortcutLabel: 'Alt+X', tone: 'cancel' }],
        onExpire: () => {
          expired += 1
        },
        onManualDismiss: () => {
          cancelled += 1
        },
      })
      assert.equal(nc.triggerShortcut('Alt+X'), true)
      assert.equal(cancelled, 1)
      assert.equal(expired, 1)
      assert.equal(nc.triggerShortcut('Alt+X'), false)
    } finally {
      nc.dispose()
    }
  },
)

await run('FileOpOverlay renders phase countdown actions & bar inside .fm-file-ops without Toaster', async () => {
  const h = (type, props, ...children) => ({
    type,
    props: props || {},
    children: children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false),
  })
  const { FileOpOverlay } = createFileOpOverlay({ h })
  const dismissedIds = []
  const tree = FileOpOverlay({
    jobs: [
      {
        jobId: 'phcd-1',
        kind: 'phaseCountdown',
        status: 'info',
        visible: true,
        dismissible: true,
        label: '已识别到章节结束（#22–#25），5s 后自动总结',
        detailText: '悬停暂停',
        countdownMs: 5000,
        shortcutKey: 'Alt+X',
        actions: [{ id: 'cancel', label: '取消', shortcutLabel: 'Alt+X', tone: 'cancel' }],
      },
    ],
    toasts: [],
    onDismiss: (id) => dismissedIds.push(id),
  })
  const json = JSON.stringify(tree)
  assert.ok(json.includes('fm-file-op-countdown'), 'expected countdown progress bar in .fm-file-ops card')
  assert.ok(json.includes('Alt+X'), 'expected Alt+X shortcut label on cancel button')
})

await run('src/app.js handles Alt+X notificationCenter.triggerShortcut BEFORE isTypingTarget', async () => {
  const appSrc = await fsp.readFile(path.join(pkgRoot, 'src', 'app.js'), 'utf8')
  const altIdx = appSrc.indexOf("triggerShortcut('Alt+X')")
  const typingIdx = appSrc.indexOf('if (isTypingTarget(event.target, event)) return')
  assert.ok(altIdx > 0, "expected notificationCenter.triggerShortcut('Alt+X') in src/app.js")
  assert.ok(typingIdx > 0, 'expected isTypingTarget guard in src/app.js')
  assert.ok(
    altIdx < typingIdx,
    'Alt+X shortcut MUST fire before isTypingTarget guard so composer typing is never stolen',
  )
})

if (failures.length > 0) {
  console.error(`ai-phase-countdown.unit.mjs FAILED (${passed} passed, ${failures.length} failed):`)
  for (const f of failures) console.error(' -', f)
  process.exit(1)
}
console.log(`ai-phase-countdown.unit.mjs PASS (${passed} cases)`)
