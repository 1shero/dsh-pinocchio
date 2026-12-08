// Optional component: Mainline B1 Upstream Evidence Board（「溯流 · 证据墙」）.
// Disabling this entry hides all upstream selection bars, context-menu items,
// preview toolbar triggers, board floats and diagnostics modals, and disables
// all `upstream*` Host RPCs without affecting files, preview, AI, Toaster or Prism.
import { setUpstreamActive } from './upstream.js'

export function apply(ctx) {
  setUpstreamActive(true)
  if (ctx && typeof ctx.effect === 'function') {
    ctx.effect(() => () => setUpstreamActive(false))
  }
}
