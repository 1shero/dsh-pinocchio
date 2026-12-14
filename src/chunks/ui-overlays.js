// Lazy chunk entrypoint: Non-initial heavy overlay CSS, modals, popovers & Recycle Bin (`client-ui-overlays.js`).
export { OVERLAYS_CSS } from '../ui/styles-overlays.js'
export { createAiUsageLedgerModal } from '../ai/usage-ledger-modal.js'
export { createTimelineView } from '../ai/timeline-view.js'
export { createTurnSearchBar } from '../ai/turn-search.js'
export { createPhaseOverlayHost } from '../ai/phase-overlay.js'
export { createPhaseOrganizeModal } from '../ai/phase-organize-modal.js'
export { createSidechatFloatLayer } from '../ai/sidechat-float.js'
export { createSidechatBubble } from '../ai/sidechat-bubble.js'
export { createHeldPopover } from '../ai/held-popover.js'
export { createWallpaperPanel } from '../desktop/wallpaper-panel.js'
export { createControlCenter } from '../desktop/control-center.js'
export { createNotificationCenterDrawer } from '../desktop/notification-center-drawer.js'
export { createBalanceWidget } from '../desktop/balance-widget.js'
export { createTrashBody } from '../ui/trash.js'
export { createBatchRenameDialog } from '../files/batch-rename-modal.js'
export { createPropertiesDialog } from '../files/properties-dialog.js'
export { createUpstreamBoardFloatLayer } from '../upstream/board-float.js'
export { createUpstreamDiagModal } from '../upstream/diag-modal.js'
export {
  buildUpstreamSpanningTree,
  computeBoardLayout,
  estimateCardSize,
  placeNewNodesIncrementally,
} from '../upstream/layout.js'
