// Optional component: the pluggable workspace manager. Disabling this entry
// removes the desktop entry (right of the trash) and the manager shell with its
// `pinocchio.workspace-manager` content slot; windows, files, AI and preview
// are unaffected.
import { setWorkspaceManagerActive } from './workspace-manager.js'

export function apply(ctx) {
  setWorkspaceManagerActive(true)
  if (ctx && typeof ctx.effect === 'function') {
    ctx.effect(() => () => setWorkspaceManagerActive(false))
  }
}
