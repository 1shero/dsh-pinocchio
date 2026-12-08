// Shared CSS custom properties for motion curves and macOS native no-pill bright-wallpaper contrast.
const DARK_PH_PALETTE = [
  ['design', '#da8fff', '191,90,242', '#bf5af2', '.16', '.42', '.12'],
  ['implement', '#64b5ff', '10,132,255', '#0a84ff', '.16', '.42', '.12'],
  ['debug', '#ffb340', '255,159,10', '#ff9f0a', '.15', '.42', '.11'],
  ['polish', '#5de282', '48,209,88', '#30d158', '.15', '.40', '.10'],
  ['research', '#70d7ff', '100,210,255', '#64d2ff', '.15', '.40', '.11'],
  ['discuss', '#ff6482', '255,55,95', '#ff375f', '.15', '.40', '.10'],
]
  .map(
    ([k, fg, rgb, bar, bgA, bdA, capA]) =>
      `--fm-ph-${k}-fg:${fg};--fm-ph-${k}-bg:rgba(${rgb},${bgA});--fm-ph-${k}-bd:rgba(${rgb},${bdA});--fm-ph-${k}-bar:${bar};--fm-ph-${k}-cap:rgba(${rgb},${capA})`,
  )
  .join(';')

export const TOKENS_CSS = [
  `.fm-root{--fm-ease-spring:cubic-bezier(.22,1,.36,1);--fm-ease-macos:cubic-bezier(.32,.72,0,1);--fm-ease-pop:cubic-bezier(.2,.9,.3,1);${DARK_PH_PALETTE};--fm-ph-frame-specular:rgba(255,255,255,.11);--fm-ph-surface:rgba(255,255,255,.04);--fm-ph-hover:rgba(255,255,255,.09);--fm-ph-turn-bg:rgba(255,255,255,.04);--fm-ph-recap-bg:rgba(255,255,255,.042);--fm-ph-recap-hover:rgba(255,255,255,.088);--fm-ph-card-bd:rgba(255,255,255,.12);--fm-ph-hairline:rgba(255,255,255,.09);--fm-ph-ord-bg:rgba(255,255,255,.08);--fm-ph-ord-fg:rgba(235,235,245,.74);--fm-ph-card-shadow:0 8px 22px -10px rgba(0,0,0,.48);--fm-ph-seam-ink:rgba(255,255,255,.16)}`,
  '.fm-root[data-fm-theme="glass"]{--fm-ph-frame-specular:rgba(255,255,255,.18);--fm-ph-surface:rgba(255,255,255,.052);--fm-ph-card-bd:rgba(255,255,255,.15)}',
  // Override DSH host global `corner-shape: squircle` so windows, glass ::before layers,
  // menus, dialogs, body-mounted drag ghosts and 999px pill controls all render with true circular arcs.
  '.fm-root,.fm-root *,.fm-root *::before,.fm-root *::after,.fm-tab-drag-ghost,.fm-tab-drag-ghost *,.fm-tab-ghost,.fm-tab-ghost *,.fm-drag-ghost,.fm-drag-ghost *{corner-shape:round !important}',
  // macOS native bright-wallpaper desktop text legibility: NO pill background (`background:transparent`),
  // pure adaptive foreground ink + multi-layer text-shadow for both Light & Dark appearances.
  '.fm-root[data-fm-bright-wall="1"] .fm-grid .fm-item:not(.sel) .fm-name,.fm-root[data-fm-bright-wall="1"] .fm-stack-item .fm-name{background:transparent}',
  '.fm-root[data-fm-appearance="dark"][data-fm-bright-wall="1"] .fm-grid .fm-item:not(.sel) .fm-name,.fm-root[data-fm-appearance="dark"][data-fm-bright-wall="1"] .fm-stack-item .fm-name{color:#ffffff;text-shadow:0 1px 2px rgba(0,0,0,.92),0 0 6px rgba(0,0,0,.65),0 2px 10px rgba(0,0,0,.45)}',
  '.fm-root[data-fm-appearance="dark"][data-fm-bright-wall="1"] .fm-topbar::before{background:rgba(16,20,30,.72)}',
  '.fm-root[data-fm-appearance="dark"][data-fm-bright-wall="1"] .fm-drive{background:rgba(16,20,30,.72);border-color:rgba(255,255,255,.26)}',
  '.fm-root[data-fm-appearance="dark"][data-fm-bright-wall="1"] .fm-grid .fm-item:hover .fm-icon-box{background:rgba(15,19,28,.28);border-color:rgba(255,255,255,.24)}',
  '.fm-root[data-fm-appearance="dark"][data-fm-bright-wall="1"] .fm-grid .fm-item.sel .fm-icon-box{background:rgba(15,19,28,.42);border-color:rgba(255,255,255,.4)}',
  '.fm-root[data-fm-appearance="dark"][data-fm-bright-wall="1"] .fm-stack-open-head{background:rgba(15,19,28,.56);border-color:rgba(255,255,255,.44);color:#ffffff}',
].join('\n')
