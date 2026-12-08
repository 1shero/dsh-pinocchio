/**
 * Persistent UI preferences for the M9.5 AI Supervisor Panel (left column of
 * WorkspaceManager).
 *
 * Pure module: no DOM, no React, no module-level mutable state. Persists into
 * localStorage only and never writes canonical `panelState`.
 */

export const SUPERVISOR_UI_KEY = 'fm.workspace-manager.supervisor-ui.v1'

export const SUPERVISOR_TABS = Object.freeze(['chat', 'briefing', 'pending'])
export const SUPERVISOR_SUBAGENT_FILTERS = Object.freeze(['active', 'all'])
export const SUPERVISOR_CHAT_MODES = Object.freeze(['chat', 'task'])

export const DEFAULT_SUPERVISOR_UI = Object.freeze({
  activeTab: 'briefing',
  subagentFilter: 'all',
  chatMode: 'chat',
})

/** Normalize raw UI preferences, safely falling back for unknown values. */
export function sanitizeSupervisorUi(raw) {
  const source = raw && typeof raw === 'object' ? raw : {}
  return {
    activeTab: SUPERVISOR_TABS.includes(source.activeTab) ? source.activeTab : DEFAULT_SUPERVISOR_UI.activeTab,
    subagentFilter: SUPERVISOR_SUBAGENT_FILTERS.includes(source.subagentFilter)
      ? source.subagentFilter
      : DEFAULT_SUPERVISOR_UI.subagentFilter,
    chatMode: SUPERVISOR_CHAT_MODES.includes(source.chatMode) ? source.chatMode : DEFAULT_SUPERVISOR_UI.chatMode,
  }
}

function defaultStorage() {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage
  } catch {
    return null
  }
}

/** Load persisted supervisor UI preferences from storage, or defaults. */
export function loadSupervisorUi(storage = defaultStorage()) {
  if (!storage || typeof storage.getItem !== 'function') {
    return sanitizeSupervisorUi(DEFAULT_SUPERVISOR_UI)
  }
  try {
    const raw = storage.getItem(SUPERVISOR_UI_KEY)
    if (!raw) return sanitizeSupervisorUi(DEFAULT_SUPERVISOR_UI)
    return sanitizeSupervisorUi(JSON.parse(raw))
  } catch {
    return sanitizeSupervisorUi(DEFAULT_SUPERVISOR_UI)
  }
}

/** Best-effort persistence of supervisor UI preferences. */
export function saveSupervisorUi(storage, ui) {
  const target = storage === undefined ? defaultStorage() : storage
  if (!target || typeof target.setItem !== 'function') return false
  try {
    target.setItem(SUPERVISOR_UI_KEY, JSON.stringify(sanitizeSupervisorUi(ui)))
    return true
  } catch {
    return false
  }
}
