// Slim eager CSS assembler bundled in client.js.
// Domain CSS lives in `./styles/*`; Light Mode CSS (`theme-light`) and non-initial
// heavy overlay CSS (`ui-overlays`) are served via on-demand lazy chunks.
import { TOKENS_CSS } from './styles/tokens.js'
import { FILES_GRID_BASE_CSS, FILES_BODY_CSS, FILES_FINDER_CSS } from './styles/files.js'
import { WINDOWS_CHROME_CSS, WINDOWS_LAYOUT_CSS, WINDOWS_GRIPS_CSS } from './styles/windows.js'
import { PREVIEW_CSS, PREVIEW_SUMMARY_CSS } from './styles/preview-trash.js'
import { AI_CSS, PRISM_EAGER_CSS } from './styles/ai.js'
import { MENUS_CSS, DIALOGS_CSS, TOAST_CSS, DROP_CSS } from './styles/dialogs-menus.js'
import { DESKTOP_BASE_CSS } from './styles/desktop.js'
import { MOTION_CSS } from './styles/motion.js'

export const CORE_SHARED_CSS = [
  FILES_GRID_BASE_CSS,
  WINDOWS_CHROME_CSS,
  FILES_BODY_CSS,
  WINDOWS_LAYOUT_CSS,
  PREVIEW_CSS,
  AI_CSS,
  WINDOWS_GRIPS_CSS,
  MENUS_CSS,
  FILES_FINDER_CSS,
  PREVIEW_SUMMARY_CSS,
  DIALOGS_CSS,
  PRISM_EAGER_CSS,
  MOTION_CSS,
].join('\n')

export const DESKTOP_CSS = [TOKENS_CSS, DESKTOP_BASE_CSS].join('\n')

export { TOAST_CSS, DROP_CSS }
