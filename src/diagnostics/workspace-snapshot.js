// Structured, versioned READ MODEL of the workspace / window / panel / unit tree.
//
// This is the stable seam used by Node contract tests and Playwright:
//   window.__FM_TEST__.workspaceSnapshot({ measure?: boolean })
//
// It is derived ENTIRELY from the canonical `state.panelState` plus window chrome
// and optional DOM measurement — there is no legacy projection and no fallback
// shape. `measure: false` produces pure state numbers (`widthSource: 'state'`);
// the default measures the painted panels/units and reports `widthSource: 'dom'`.
import { AI_MAX_CONCURRENT_UNITS } from '../core/settings-schema.js'

export const SNAPSHOT_SCHEMA = 'fm-workspace-snapshot'
export const SNAPSHOT_VERSION = 2
export const DEFAULT_MAX_AI_UNITS = AI_MAX_CONCURRENT_UNITS.default

function toInt(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) ? Math.round(number) : fallback || 0
}

function text(value) {
  return value === undefined || value === null ? '' : String(value)
}

function rectWidth(node) {
  if (!node) return null
  try {
    const width = node.getBoundingClientRect().width
    return Number.isFinite(width) ? Math.round(width) : null
  } catch (error) {
    return null
  }
}

function sessionSummary(item, state) {
  const sessionId = String((item && item.sessionId) || '')
  const archivedIds = state.archivedIds || []
  const pinnedIds = state.pinnedIds || []
  return {
    sessionId,
    title: String((item && item.title) || ''),
    cwd: String((item && item.cwd) || ''),
    running: Boolean(item && item.running),
    archived: archivedIds.indexOf(sessionId) >= 0,
    pinned: pinnedIds.indexOf(sessionId) >= 0,
    updatedAt: Number(item && item.updatedAt) || 0,
  }
}

/**
 * @param {object} deps
 * @param {() => object} deps.getState
 * @param {() => object} deps.getPanelState `panel-runtime.stateSnapshot()`
 * @param {string} deps.build
 * @param {number} [deps.maxAiUnits]
 * @param {(folder: string, keepId?: string) => object[]} [deps.folderSessions]
 * @param {{measure?: boolean}} [deps.options]
 */
export function collectWorkspaceSnapshot(deps) {
  const source = deps || {}
  const state = (typeof source.getState === 'function' ? source.getState() : null) || {}
  const panelState = typeof source.getPanelState === 'function' ? source.getPanelState() : null
  const build = String(source.build || '')
  const maxAiUnits = toInt(source.maxAiUnits, DEFAULT_MAX_AI_UNITS) || DEFAULT_MAX_AI_UNITS
  const options = source.options && typeof source.options === 'object' ? source.options : {}
  const measure = options.measure !== false && typeof document !== 'undefined'
  const folderSessions = typeof source.folderSessions === 'function' ? source.folderSessions : null
  const windowsById = (panelState && panelState.windows) || {}
  const registry = (panelState && panelState.registry) || {}
  const allWindows = Array.isArray(state.windows) ? state.windows.filter(Boolean) : []
  const focusId = String(state.focusId || '')

  function frameNode(id) {
    if (!measure) return null
    try {
      return document.querySelector('.fm-win[data-win-id="' + String(id).replace(/"/g, '\\"') + '"]')
    } catch (error) {
      return null
    }
  }

  function folderSessionsOf(path, keepId) {
    if (!folderSessions) return []
    try {
      const list = folderSessions(path, keepId)
      return Array.isArray(list) ? list : []
    } catch (error) {
      return []
    }
  }

  function unitWidthShare(unit, panelWidth, panelHidden) {
    if (panelHidden) return 0
    const width = Number(unit.width) || 0
    const total = Number(panelWidth) || 0
    return total > 0 ? width / total : 0
  }

  function panelView(stateWindow, id, win, frame) {
    const panel = stateWindow && stateWindow.panels ? stateWindow.panels[id] : null
    const units = panel && Array.isArray(panel.units) ? panel.units : []
    const hidden = !panel || panel.hidden
    const domNode =
      measure && frame
        ? frame.querySelector(id === 'ai' ? '.fm-ai-panel' : id === 'files' ? '.fm-file-panel' : '.fm-preview')
        : null
    const measuredWidth = hidden ? 0 : rectWidth(domNode)
    const widthSource = hidden ? 'hidden' : measuredWidth === null ? 'state' : 'dom'
    const width = hidden ? 0 : measuredWidth === null ? toInt(panel.width) : measuredWidth
    const ai = id === 'ai' ? state.info && state.info.preview : true
    void ai
    return {
      id,
      hidden,
      width,
      widthSource,
      stateWidth: hidden ? 0 : toInt(panel && panel.width),
      minWidth: hidden ? 0 : toInt(panel && panel.minWidth),
      unitCount: units.length,
      units: units.map((unit) => {
        const isAi = id === 'ai'
        const unitDom =
          measure && frame && isAi
            ? frame.querySelector('.fm-ai[data-panel-win-id="' + String(unit.id).replace(/"/g, '\\"') + '"]')
            : null
        const measuredUnit = measure && isAi && !hidden ? rectWidth(unitDom) : null
        return {
          id: String(unit.id || ''),
          kind: unit.kind,
          sessionId: isAi ? String(unit.sessionId || '') : '',
          title: isAi ? String(unit.title || '') : '',
          active: isAi ? false : undefined,
          hidden: Boolean(unit.hidden || hidden),
          busy: isAi ? Boolean(unit.ai && unit.ai.busy) : undefined,
          loading: isAi ? Boolean(unit.ai && unit.ai.loading) : undefined,
          rows: isAi
            ? unit.ai && unit.ai.conv && Array.isArray(unit.ai.conv.rows)
              ? unit.ai.conv.rows.length
              : 0
            : undefined,
          pending: isAi ? (unit.ai && Array.isArray(unit.ai.pending) ? unit.ai.pending.length : 0) : undefined,
          queued: isAi ? (unit.ai && Array.isArray(unit.ai.queue) ? unit.ai.queue.length : 0) : undefined,
          references: isAi
            ? win.composer && Array.isArray(win.composer.references)
              ? win.composer.references.length
              : 0
            : undefined,
          attachments: isAi
            ? win.composer && Array.isArray(win.composer.attachments)
              ? win.composer.attachments.length
              : 0
            : undefined,
          width: hidden ? 0 : measuredUnit === null ? toInt(unit.width) : measuredUnit,
          widthShare: unitWidthShare(unit, width, hidden),
          minWidth: toInt(unit.minWidth),
          ...(id === 'files'
            ? { path: String(unit.path || win.path || ''), folderPath: String(unit.folderPath || win.path || '') }
            : id === 'preview'
              ? {
                  path: String(unit.path || win.previewPath || ''),
                  name: String(unit.name || ''),
                  previewKind: String(unit.previewKind || ''),
                }
              : {}),
        }
      }),
    }
  }

  function windowView(win) {
    const stateWindow = windowsById[win.id] || null
    const key = stateWindow ? stateWindow.workspaceKey : String(win.path || '').toLowerCase()
    const workspace = registry[key] || null
    const hasWindowActive =
      stateWindow && stateWindow.activeAiSessionId !== null && stateWindow.activeAiSessionId !== undefined
    const activeSessionId = hasWindowActive
      ? String(stateWindow.activeAiSessionId || '')
      : workspace
        ? String(workspace.activeAiSessionId || '')
        : ''
    const frame = frameNode(win.id)
    const panels = {
      ai: panelView(stateWindow, 'ai', win, frame),
      files: panelView(stateWindow, 'files', win, frame),
      preview: panelView(stateWindow, 'preview', win, frame),
    }
    const sessions = folderSessionsOf(win.path, null)
    const allSessions = folderSessionsOf(win.path, activeSessionId || undefined)
    const tabsVisible = Boolean(activeSessionId || sessions.length > 0 || allSessions.length > 0)
    const domTabs = measure && frame ? frame.querySelectorAll('.fm-tabs').length : 0
    const tabCount = allSessions.length
    for (const unit of panels.ai.units) {
      unit.active = Boolean(activeSessionId && unit.sessionId === activeSessionId)
    }
    return {
      id: win.id,
      kind: win.kind || 'folder',
      workspacePath: String((stateWindow && stateWindow.workspacePath) || win.path || ''),
      workspaceKey: key,
      title: win.title || win.path || win.id,
      independent: win.independent === true,
      focused: focusId === win.id,
      geometry: {
        x: toInt(win.x),
        y: toInt(win.y),
        w: toInt(win.w),
        h: toInt(win.h),
      },
      active: { sessionId: activeSessionId },
      tabs: {
        visible: tabsVisible,
        rendered: measure ? domTabs > 0 : tabsVisible,
        activeSessionId,
        count: tabCount,
        archivedCount: (state.archivedIds || []).filter((id) => allSessions.some((item) => item.sessionId === id))
          .length,
        pinnedCount: (state.pinnedIds || []).filter((id) => allSessions.some((item) => item.sessionId === id)).length,
      },
      panels,
      aiSessionId: panels.ai.units.length > 0 ? panels.ai.units[0].sessionId : '',
    }
  }

  const windows = allWindows.map(windowView)
  const workspaces = Object.keys(registry).map((key) => {
    const workspace = registry[key]
    const members = windows.filter((win) => win.workspaceKey === key)
    const sessions = folderSessionsOf(workspace.path, null)
    return {
      path: String(workspace.path || ''),
      key,
      windows: workspace.windows.slice(),
      windowCount: members.length,
      activeAiSessionId: String(workspace.activeAiSessionId || ''),
      visibleAiUnits: workspace.visibleAiUnits,
      maxAiUnits: workspace.maxAiUnits,
      sessionCount: sessions.length,
      sessions: sessions.slice(0, 40).map((item) => sessionSummary(item, state)),
      sendQueue: workspace.sendQueue,
    }
  })

  let aiUnits = 0
  let visibleAiUnits = 0
  let aiPanels = 0
  let tabs = 0
  let renderedTabs = 0
  for (const win of windows) {
    aiUnits += win.panels.ai.units.length
    if (!win.panels.ai.hidden) {
      visibleAiUnits += win.panels.ai.units.length
      if (win.panels.ai.units.length > 0) aiPanels += 1
    }
    if (win.tabs.visible) tabs += 1
    if (win.tabs.rendered) renderedTabs += 1
  }

  return {
    schema: SNAPSHOT_SCHEMA,
    version: SNAPSHOT_VERSION,
    at: Date.now(),
    build,
    measured: measure,
    focusId,
    limits: {
      maxAiUnits,
      unitMinWidth:
        source.unitMinWidth && typeof source.unitMinWidth === 'object'
          ? source.unitMinWidth
          : { ai: 320, files: 280, preview: 260 },
      unitSplitter: 5,
      panelSplitter: 4,
    },
    workspaces,
    windows,
    totals: {
      workspaces: workspaces.length,
      windows: windows.length,
      aiUnits,
      visibleAiUnits,
      aiPanels,
      tabs,
      renderedTabs,
    },
  }
}
