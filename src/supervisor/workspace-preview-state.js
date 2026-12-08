/**
 * Persistent UI preferences and vertical split arithmetic for the M9.4
 * workspace preview panel (right column of WorkspaceManager).
 *
 * Pure module: no DOM, no React, no module-level mutable state. Everything
 * persists into localStorage and never touches canonical `panelState`.
 */

export const PREVIEW_SPLIT_KEY = 'fm.workspace-manager.preview-split.v1'
export const PREVIEW_UI_KEY = 'fm.workspace-manager.preview-ui.v1'

export const PREVIEW_DEFAULT_RATIO = 0.6
export const PREVIEW_MIN_RATIO = 0.15
export const PREVIEW_MAX_RATIO = 0.85
export const PREVIEW_MIN_PANE_HEIGHT = 120
export const PREVIEW_SPLITTER_HEIGHT = 6

export const PREVIEW_UPPER_TABS = Object.freeze(['sessions', 'files'])
export const PREVIEW_FILE_VIEWS = Object.freeze(['grid', 'list'])
export const PREVIEW_SUBAGENT_VIEWS = Object.freeze(['wide', 'names', 'dense'])

export const PREVIEW_LED_SIZE = Object.freeze({ min: 6, max: 24, default: 12 })
export const PREVIEW_AUTO_SUMMARY_LIMIT = 500

export const DEFAULT_PREVIEW_SPLIT = Object.freeze({
  ratio: PREVIEW_DEFAULT_RATIO,
  upperVisible: true,
  lowerVisible: true,
})

export const DEFAULT_PREVIEW_UI = Object.freeze({
  upperTab: 'sessions',
  fileView: 'grid',
  subagentView: 'names',
  ledSize: PREVIEW_LED_SIZE.default,
  autoSummaryWorkspaces: Object.freeze([]),
})

function clampRatio(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return PREVIEW_DEFAULT_RATIO
  const clamped = Math.max(PREVIEW_MIN_RATIO, Math.min(PREVIEW_MAX_RATIO, number))
  return Math.round(clamped * 1000) / 1000
}

export function clampLedSize(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return PREVIEW_LED_SIZE.default
  return Math.max(PREVIEW_LED_SIZE.min, Math.min(PREVIEW_LED_SIZE.max, Math.round(number)))
}

function normalizeWorkspaceIdList(input) {
  const out = []
  const seen = new Set()
  for (const raw of Array.isArray(input) ? input : []) {
    const id = String(raw == null ? '' : raw).trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    out.push(id)
  }
  if (out.length > PREVIEW_AUTO_SUMMARY_LIMIT) {
    return out.slice(out.length - PREVIEW_AUTO_SUMMARY_LIMIT)
  }
  return out
}

/**
 * Sanitize split state. At least one of upper/lower always remains visible so
 * the preview column can never collapse into an empty void.
 */
export function sanitizePreviewSplit(value) {
  const source = value && typeof value === 'object' ? value : {}
  let upperVisible = source.upperVisible !== false
  let lowerVisible = source.lowerVisible !== false
  if (!upperVisible && !lowerVisible) {
    upperVisible = true
    lowerVisible = true
  }
  return {
    ratio: clampRatio(source.ratio),
    upperVisible,
    lowerVisible,
  }
}

/**
 * Toggle visibility of either the upper or lower pane with mutually-exclusive
 * floor: hiding the only visible pane automatically reveals its sibling.
 */
export function togglePreviewPane(current, pane) {
  const state = sanitizePreviewSplit(current)
  if (pane === 'upper') {
    if (state.upperVisible && !state.lowerVisible) {
      return { ratio: state.ratio, upperVisible: false, lowerVisible: true }
    }
    return sanitizePreviewSplit({
      ratio: state.ratio,
      upperVisible: !state.upperVisible,
      lowerVisible: state.lowerVisible,
    })
  }
  if (pane === 'lower') {
    if (state.lowerVisible && !state.upperVisible) {
      return { ratio: state.ratio, upperVisible: true, lowerVisible: false }
    }
    return sanitizePreviewSplit({
      ratio: state.ratio,
      upperVisible: state.upperVisible,
      lowerVisible: !state.lowerVisible,
    })
  }
  return state
}

/**
 * Compute pixel heights for the upper and lower panes given total container
 * height and split state. Returns `{ upper, lower, showSplitter }`.
 */
export function previewPaneHeights(totalHeight, splitState) {
  const state = sanitizePreviewSplit(splitState)
  const height = Math.max(0, Math.floor(Number(totalHeight) || 0))
  if (!state.upperVisible) {
    return { upper: 0, lower: height, showSplitter: false }
  }
  if (!state.lowerVisible) {
    return { upper: height, lower: 0, showSplitter: false }
  }
  const available = Math.max(0, height - PREVIEW_SPLITTER_HEIGHT)
  if (available <= 0) {
    return { upper: 0, lower: 0, showSplitter: true }
  }
  const minPane = Math.min(PREVIEW_MIN_PANE_HEIGHT, Math.floor(available / 2))
  const desiredUpper = Math.round(available * state.ratio)
  const upper = Math.max(minPane, Math.min(available - minPane, desiredUpper))
  const lower = Math.max(0, available - upper)
  return { upper, lower, showSplitter: true }
}

/**
 * Compute the next normalized split ratio after dragging the horizontal
 * splitter by `deltaY` pixels from `startUpper`.
 */
export function dragPreviewSplit(startUpper, totalHeight, deltaY) {
  const height = Math.max(0, Math.floor(Number(totalHeight) || 0))
  const available = Math.max(1, height - PREVIEW_SPLITTER_HEIGHT)
  const minPane = Math.min(PREVIEW_MIN_PANE_HEIGHT, Math.floor(available / 2))
  const nextUpper = Math.max(minPane, Math.min(available - minPane, (Number(startUpper) || 0) + (Number(deltaY) || 0)))
  return clampRatio(nextUpper / available)
}

export function loadPreviewSplit(storage) {
  if (!storage || typeof storage.getItem !== 'function') return sanitizePreviewSplit(null)
  try {
    const raw = storage.getItem(PREVIEW_SPLIT_KEY)
    if (!raw) return sanitizePreviewSplit(null)
    return sanitizePreviewSplit(JSON.parse(raw))
  } catch {
    return sanitizePreviewSplit(null)
  }
}

export function savePreviewSplit(storage, state) {
  const clean = sanitizePreviewSplit(state)
  if (!storage || typeof storage.setItem !== 'function') return false
  try {
    storage.setItem(PREVIEW_SPLIT_KEY, JSON.stringify(clean))
    return true
  } catch {
    return false
  }
}

export function sanitizePreviewUi(value) {
  const source = value && typeof value === 'object' ? value : {}
  const upperTab = PREVIEW_UPPER_TABS.includes(source.upperTab) ? source.upperTab : DEFAULT_PREVIEW_UI.upperTab
  const fileView = PREVIEW_FILE_VIEWS.includes(source.fileView) ? source.fileView : DEFAULT_PREVIEW_UI.fileView
  const subagentView = PREVIEW_SUBAGENT_VIEWS.includes(source.subagentView)
    ? source.subagentView
    : DEFAULT_PREVIEW_UI.subagentView
  return {
    upperTab,
    fileView,
    subagentView,
    ledSize: clampLedSize(source.ledSize),
    autoSummaryWorkspaces: normalizeWorkspaceIdList(source.autoSummaryWorkspaces),
  }
}

export function loadPreviewUi(storage) {
  if (!storage || typeof storage.getItem !== 'function') return sanitizePreviewUi(null)
  try {
    const raw = storage.getItem(PREVIEW_UI_KEY)
    if (!raw) return sanitizePreviewUi(null)
    return sanitizePreviewUi(JSON.parse(raw))
  } catch {
    return sanitizePreviewUi(null)
  }
}

export function savePreviewUi(storage, state) {
  const clean = sanitizePreviewUi(state)
  if (!storage || typeof storage.setItem !== 'function') return false
  try {
    storage.setItem(PREVIEW_UI_KEY, JSON.stringify(clean))
    return true
  } catch {
    return false
  }
}

/** Whether workspace-level automatic session summary is turned ON for this workspace in preview. */
export function isPreviewAutoSummaryEnabled(autoSummaryWorkspaces, workspaceId) {
  const id = String(workspaceId == null ? '' : workspaceId).trim()
  if (!id || !Array.isArray(autoSummaryWorkspaces)) return false
  return autoSummaryWorkspaces.includes(id)
}

/** Toggle workspace-level automatic session summary for one workspace (default OFF). */
export function togglePreviewAutoSummary(autoSummaryWorkspaces, workspaceId) {
  const id = String(workspaceId == null ? '' : workspaceId).trim()
  const current = normalizeWorkspaceIdList(autoSummaryWorkspaces)
  if (!id) return current
  if (current.includes(id)) return current.filter((item) => item !== id)
  return normalizeWorkspaceIdList(current.concat([id]))
}
