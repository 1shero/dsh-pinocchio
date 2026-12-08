// Optional component: M9.8 Prism multi-spectrum folder briefing view.
// Disabling this entry hides the toolbar Prism button and disables Prism Host RPCs;
// traditional file views, AI panel, preview panel and Toaster stay untouched.
import { setPrismActive } from './prism.js'

export function apply(ctx) {
  setPrismActive(true)
  if (ctx && typeof ctx.effect === 'function') {
    ctx.effect(() => () => setPrismActive(false))
  }
}
