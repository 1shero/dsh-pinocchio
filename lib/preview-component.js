// Optional component: the file preview pane. Toggling it off removes the ▤ button
// and makes the host refuse preview requests, leaving the window layout untouched.
import { setPreviewActive } from './preview.js'

export function apply(ctx) {
  setPreviewActive(true)
  if (ctx && typeof ctx.effect === 'function') {
    ctx.effect(() => () => setPreviewActive(false))
  }
}
