// Optional component: the embedded AI panel. Disabling this entry removes the
// AI control in the window chrome, the session tabs, the composer, and every
// AI context-menu contribution; files/preview remain available.
import { setAiActive } from './ai.js'

export function apply(ctx) {
  setAiActive(true)
  if (ctx && typeof ctx.effect === 'function') {
    ctx.effect(() => () => setAiActive(false))
  }
}
