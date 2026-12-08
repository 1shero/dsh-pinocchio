// Optional component: top-bar DeepSeek balance query, peak/valley status and
// accounting panel. Disabling this entry hides the top-bar capsule and stops
// background polling and session usage accounting; files, AI and preview stay untouched.
import { setBalanceActive } from './balance.js'

export function apply(ctx) {
  setBalanceActive(true)
  if (ctx && typeof ctx.effect === 'function') {
    ctx.effect(() => () => setBalanceActive(false))
  }
}
