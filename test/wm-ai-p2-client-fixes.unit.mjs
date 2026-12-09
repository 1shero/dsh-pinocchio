/**
 * Stage 3 (P2 + AI-C9) Workspace Manager & AI Panel Client regression tests.
 *
 * Run with: `node test/wm-ai-p2-client-fixes.unit.mjs`
 */
import assert from 'node:assert/strict'
import fsp from 'node:fs/promises'
import path from 'node:path'

import { createRowCache } from '../src/ai/row-cache.js'
import { createSessionTransferClient } from '../src/ai/session-transfer-client.js'
import { createLedSpriteCache } from '../src/supervisor/led-sprite-cache.js'
import { computeHorizontalCardWindow } from '../src/supervisor/workspace-preview-model.js'
import { SUPERVISOR_CSS } from '../src/ui/styles-supervisor.js'

const ROOT = process.cwd()

async function testWmClientP2Fixes() {
  // 1. computeHorizontalCardWindow clamps stale scrollLeft so cards never vanish
  const win = computeHorizontalCardWindow({
    count: 5,
    scrollLeft: 99999,
    viewportWidth: 600,
    cardWidth: 260,
    gap: 10,
    threshold: 3,
    overscan: 1,
  })
  assert.ok(win.startIndex <= win.endIndex, 'startIndex must not exceed endIndex')
  assert.ok(win.startIndex < 5 && win.endIndex === 5, 'tail card must remain visible after scrollLeft overshoot')

  // 2. led-sprite-cache clears canvas backing bitmap after toDataURL
  const createdCanvases = []
  const cache = createLedSpriteCache({
    dpr: 1,
    doc: {
      createElement(tag) {
        if (tag !== 'canvas') return null
        const canvas = {
          width: 0,
          height: 0,
          getContext() {
            return new Proxy(
              {},
              {
                get(_target, prop) {
                  if (prop === 'createLinearGradient' || prop === 'createRadialGradient') {
                    return () => ({ addColorStop() {} })
                  }
                  return () => {}
                },
              },
            )
          },
          toDataURL() {
            return 'data:image/png;base64,iVBORw0KGgo='
          },
        }
        createdCanvases.push(canvas)
        return canvas
      },
    },
  })
  const sprite = cache.get({ theme: 'dark', appearance: 'glass', width: 22, height: 10 })
  assert.ok(sprite && sprite.url)
  assert.equal(createdCanvases[0].width, 0)
  assert.equal(createdCanvases[0].height, 0)

  // 3. WM-C9 view/panel/chat/style guards
  const wmViewSrc = await fsp.readFile(path.join(ROOT, 'src/supervisor/workspace-manager-view.js'), 'utf8')
  assert.ok(wmViewSrc.includes('pointercancel') && wmViewSrc.includes("window.addEventListener('blur', cleanup"))
  assert.ok(wmViewSrc.includes('resizeCleanupRef'))

  const panelSrc = await fsp.readFile(path.join(ROOT, 'src/supervisor/workspace-supervisor-panel.js'), 'utf8')
  assert.ok(panelSrc.includes('new WeakMap()'))

  const chatSrc = await fsp.readFile(path.join(ROOT, 'src/supervisor/workspace-supervisor-chat.js'), 'utf8')
  assert.ok(chatSrc.includes('chatStateSeqRef.current === startSeq'))

  assert.ok(SUPERVISOR_CSS.includes('.fm-orphan-patrol-backdrop{position:fixed;inset:0;z-index:9900;'))
  console.log('  ok  WM-C9 client P2 fixes verified')
}

async function testAiClientC9Fixes() {
  // 1. row-cache invalidates when tool.error mutates in place
  const rc = createRowCache()
  const toolRow = {
    kind: 'tool',
    key: 't1',
    name: 'read_file',
    arguments: '{}',
    result: '',
    error: '',
    status: 'running',
  }
  const list = [toolRow]
  const rev1 = rc.observe({ sessionId: 's1', rows: list, pending: [], busy: true, activeTurn: 1 })
  toolRow.error = 'ENOENT'
  const rev2 = rc.observe({ sessionId: 's1', rows: list, pending: [], busy: true, activeTurn: 1 })
  assert.notEqual(rev2, rev1)

  // 2. session-transfer-client stops polling immediately when disposed
  let statusCalls = 0
  const client = createSessionTransferClient({
    getState: () => ({ fileOps: [] }),
    patch: () => {},
    rpc: async (action) => {
      if (action === 'sessionMoveStart') {
        return { ok: true, job: { jobId: 'job-1', kind: 'sessionMove', status: 'running', total: 2, completed: 0 } }
      }
      if (action === 'sessionMoveStatus') {
        statusCalls += 1
        return { jobId: 'job-1', kind: 'sessionMove', status: 'running', total: 2, completed: 1 }
      }
      return { ok: true }
    },
  })
  const movePromise = client.moveSessions({ sessionIds: ['s1'], toPath: 'D:/Target' })
  setTimeout(() => client.dispose(), 15)
  await movePromise
  assert.equal(statusCalls, 0)

  // 3. Targeted AI-C9 source contract checks
  const unitViewSrc = await fsp.readFile(path.join(ROOT, 'src/ai/unit-view.js'), 'utf8')
  const keydownIdx = unitViewSrc.indexOf('const onPanelKeyDown = (event) => {')
  const keydownBody = unitViewSrc.slice(keydownIdx, keydownIdx + 1200)
  assert.ok(keydownBody.indexOf("if (key === 'Escape')") < keydownBody.indexOf('if (!bookmarkDrawerEnabled) return'))
  assert.ok(unitViewSrc.includes('() => () => cancelSmoothGlide(false)'))

  const composerBarSrc = await fsp.readFile(path.join(ROOT, 'src/ai/composer-bar.js'), 'utf8')
  assert.ok(
    composerBarSrc.includes('attachmentFailed = true') && composerBarSrc.includes('else if (!attachmentFailed)'),
  )

  const pollingSrc = await fsp.readFile(path.join(ROOT, 'src/ai/polling.js'), 'utf8')
  assert.ok(pollingSrc.includes('if (directStreams.get(sessionId) !== entry) return'))

  const disclosureSrc = await fsp.readFile(path.join(ROOT, 'src/ai/disclosure.js'), 'utf8')
  assert.ok(disclosureSrc.includes('if (openRef.current !== next)'))

  const rowsViewSrc = await fsp.readFile(path.join(ROOT, 'src/ai/rows-view.js'), 'utf8')
  assert.ok(rowsViewSrc.includes('onChangedMetaRef.current = props.onChangedMeta'))
  assert.ok(rowsViewSrc.includes("if (event && event.key === 'Escape')"))

  const ledgerSrc = await fsp.readFile(path.join(ROOT, 'src/ai/usage-ledger-modal.js'), 'utf8')
  assert.ok(ledgerSrc.includes('if (res && res.ok === false)'))

  const timelineSrc = await fsp.readFile(path.join(ROOT, 'src/ai/timeline-view.js'), 'utf8')
  assert.ok(timelineSrc.includes('const nextStack = undoStackRef.current.concat([snapshot])'))

  console.log('  ok  AI-C9 client fixes verified')
}

await testWmClientP2Fixes()
await testAiClientC9Fixes()
console.log('wm-ai-p2-client-fixes.unit: all checks passed')
