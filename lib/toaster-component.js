// Optional component: M9.7 Toaster (batch AI file processor) & File Dock right
// rail inside the files panel. Disabling this entry hides the right rail and
// dock context menu; files, AI and preview panels stay untouched.
import { setToasterActive } from './toaster.js'

export function apply(ctx) {
  setToasterActive(true)
  if (ctx && typeof ctx.effect === 'function') {
    ctx.effect(() => () => setToasterActive(false))
  }
}
