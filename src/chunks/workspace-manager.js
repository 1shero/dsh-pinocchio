/**
 * Lazy `workspace-manager` UI & CSS chunk (`client-workspace-manager.js`).
 * Loaded strictly on-demand when the user opens the Workspace Manager overlay.
 */
import { createWorkspaceManager } from '../supervisor/workspace-manager.js'
import { SUPERVISOR_CSS } from '../ui/styles-supervisor.js'

export { createWorkspaceManager, SUPERVISOR_CSS }

export default { createWorkspaceManager, SUPERVISOR_CSS }
