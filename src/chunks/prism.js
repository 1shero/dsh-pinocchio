/**
 * Lazy `prism` UI & CSS chunk (`client-prism.js`).
 * Loaded strictly on-demand when a window enters Prism view or opens any Prism modal.
 */
import { createPrismCanvas } from '../prism/canvas.js'
import { createPrismPreflightModal } from '../prism/preflight-modal.js'
import { createGazettePitchModal } from '../prism/lenses/gazette-pitch-modal.js'
import { createPrismProgressModal } from '../prism/progress-modal.js'
import { createPrismSettingsModal } from '../prism/settings-modal.js'
import { PRISM_CSS } from '../ui/styles-prism.js'

export {
  createPrismCanvas,
  createPrismPreflightModal,
  createGazettePitchModal,
  createPrismProgressModal,
  createPrismSettingsModal,
  PRISM_CSS,
}

export default {
  createPrismCanvas,
  createPrismPreflightModal,
  createGazettePitchModal,
  createPrismProgressModal,
  createPrismSettingsModal,
  PRISM_CSS,
}
