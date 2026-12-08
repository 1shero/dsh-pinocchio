// Compatibility barrel re-exporting all split CSS modules for tests.
// Production client.js imports ONLY `./styles-core.js`; subsystem, overlay and
// Light Mode CSS load on demand with their lazy chunks.
import { CORE_SHARED_CSS, DESKTOP_CSS as CORE_DESKTOP_CSS, TOAST_CSS, DROP_CSS } from './styles-core.js'
import { OVERLAYS_CSS } from './styles-overlays.js'
import { LIGHT_THEME_CSS } from './styles-light.js'
import { PRISM_CSS } from './styles-prism.js'
import { TOASTER_CSS } from './styles-toaster.js'
import { SUPERVISOR_CSS } from './styles-supervisor.js'

export const SHARED_CSS = [CORE_SHARED_CSS, PRISM_CSS].join('\n')
export const DESKTOP_CSS = [CORE_DESKTOP_CSS, OVERLAYS_CSS, SUPERVISOR_CSS, TOASTER_CSS].join('\n')
export {
  CORE_SHARED_CSS,
  CORE_DESKTOP_CSS,
  OVERLAYS_CSS,
  LIGHT_THEME_CSS,
  PRISM_CSS,
  TOASTER_CSS,
  SUPERVISOR_CSS,
  TOAST_CSS,
  DROP_CSS,
}
