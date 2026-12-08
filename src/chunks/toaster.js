/**
 * Lazy `toaster` UI & CSS chunk (`client-toaster.js`).
 * Loaded strictly on-demand when a file window renders ToasterRail, a file drag activates
 * ToasterWheel, or the user opens Toaster popover/manager/wizard.
 */
import { createToasterRail } from '../toaster/rail.js'
import { createToasterPopover } from '../toaster/popover.js'
import { createToasterManager } from '../toaster/manager.js'
import { createToasterWizard } from '../toaster/wizard.js'
import { createToasterWheel } from '../toaster/wheel.js'
import { TOASTER_CSS } from '../ui/styles-toaster.js'

export {
  createToasterRail,
  createToasterPopover,
  createToasterManager,
  createToasterWizard,
  createToasterWheel,
  TOASTER_CSS,
}

export default {
  createToasterRail,
  createToasterPopover,
  createToasterManager,
  createToasterWizard,
  createToasterWheel,
  TOASTER_CSS,
}
