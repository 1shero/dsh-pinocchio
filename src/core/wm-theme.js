/**
 * Pure localStorage theme helpers for Workspace Manager (Layer 0).
 */
export const WORKSPACE_MANAGER_THEME_KEY = 'fm.workspace-manager.theme.v1'
export const WORKSPACE_MANAGER_THEMES = Object.freeze(['glass', 'solid'])
export const DEFAULT_WORKSPACE_MANAGER_THEME = 'solid'

export function sanitizeWorkspaceManagerTheme(value) {
  return value === 'glass' ? 'glass' : DEFAULT_WORKSPACE_MANAGER_THEME
}

export function loadWorkspaceManagerTheme(storage) {
  if (!storage || typeof storage.getItem !== 'function') {
    return DEFAULT_WORKSPACE_MANAGER_THEME
  }
  try {
    return sanitizeWorkspaceManagerTheme(storage.getItem(WORKSPACE_MANAGER_THEME_KEY))
  } catch (error) {
    return DEFAULT_WORKSPACE_MANAGER_THEME
  }
}

export function saveWorkspaceManagerTheme(storage, theme) {
  if (!storage || typeof storage.setItem !== 'function') return false
  try {
    storage.setItem(WORKSPACE_MANAGER_THEME_KEY, sanitizeWorkspaceManagerTheme(theme))
    return true
  } catch (error) {
    return false
  }
}
