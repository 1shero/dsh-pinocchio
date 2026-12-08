/**
 * Display formatting for the workspace supervisor.
 * Re-exported from `src/core/workspace-props.js` so lightweight core context menus
 * stay decoupled from the lazy `workspace-manager` chunk.
 */
export {
  EMPTY_METRIC,
  formatMetricCount,
  formatMetricTokens,
  formatDurationMs,
  formatTimeSpanMs,
  formatMetricByKey,
  formatRelativeTime,
  formatFullTime,
  statusLabel,
  formatCountLabel,
} from '../core/workspace-props.js'
