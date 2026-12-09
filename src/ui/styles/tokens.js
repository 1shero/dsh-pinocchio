// Shared CSS custom properties for motion curves, macOS native form controls, and bright-wallpaper contrast.
const DARK_POPUP_CHEV =
  'url("data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 viewBox=%270 0 12 12%27 fill=%27none%27 stroke=%27%23e5e5ea%27 stroke-width=%271.5%27 stroke-linecap=%27round%27 stroke-linejoin=%27round%27%3E%3Cpath d=%27M3.5 4.5 6 2 8.5 4.5M3.5 7.5 6 10 8.5 7.5%27/%3E%3C/svg%3E")'
const CHECK_WHITE =
  'url("data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 viewBox=%270 0 12 12%27 fill=%27none%27 stroke=%27%23ffffff%27 stroke-width=%272%27 stroke-linecap=%27round%27 stroke-linejoin=%27round%27%3E%3Cpath d=%27M2.5 6.2 5 8.7 9.5 3.5%27/%3E%3C/svg%3E")'
const MINUS_WHITE =
  'url("data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 viewBox=%270 0 12 12%27 fill=%27none%27 stroke=%27%23ffffff%27 stroke-width=%272%27 stroke-linecap=%27round%27%3E%3Cpath d=%27M2.8 6h6.4%27/%3E%3C/svg%3E")'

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
  `.fm-root{color-scheme:dark;--fm-accent:#0a84ff;--fm-accent-hover:#3898ff;--fm-green:#30d158;--fm-red:#ff453a;--fm-amber:#ff9f0a;--fm-focus-ring:rgba(10,132,255,.78);--fm-ink-1:#f5f5f7;--fm-ink-2:#aeaeb2;--fm-ink-3:#8e8e93;--fm-sb-w:5px;--fm-sb-w-hover:7px;--fm-sb-thumb:rgba(255,255,255,.24);--fm-sb-thumb-hover:rgba(255,255,255,.44);--fm-sb-ring:none;--dsh-scrollbar-width:var(--fm-sb-w);--dsh-scrollbar-thumb:var(--fm-sb-thumb);--dsh-scrollbar-thumb-hover:var(--fm-sb-thumb-hover);--fm-ease-spring:cubic-bezier(.22,1,.36,1);--fm-ease-macos:cubic-bezier(.32,.72,0,1);--fm-ease-pop:cubic-bezier(.2,.9,.3,1);${DARK_PH_PALETTE};--fm-ph-frame-specular:rgba(255,255,255,.11);--fm-ph-surface:rgba(255,255,255,.04);--fm-ph-hover:rgba(255,255,255,.09);--fm-ph-turn-bg:rgba(255,255,255,.04);--fm-ph-recap-bg:rgba(255,255,255,.042);--fm-ph-recap-hover:rgba(255,255,255,.088);--fm-ph-card-bd:rgba(255,255,255,.12);--fm-ph-hairline:rgba(255,255,255,.09);--fm-ph-ord-bg:rgba(255,255,255,.08);--fm-ph-ord-fg:rgba(235,235,245,.74);--fm-ph-card-shadow:0 8px 22px -10px rgba(0,0,0,.48);--fm-ph-seam-ink:rgba(255,255,255,.16)}`,
  '.fm-root[data-fm-theme="glass"]{--fm-sb-ring:0 0 0 0.5px rgba(0,0,0,.32);--fm-ph-frame-specular:rgba(255,255,255,.18);--fm-ph-surface:rgba(255,255,255,.052);--fm-ph-card-bd:rgba(255,255,255,.15)}',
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
  // Unified macOS Pop-Up <select>, Checkbox, Radio, Slider & Color Swatch controls (Dark default).
  // Use `.fm-root select` (0,1,1) + !important background layout so single-class rules can never tile or distort the chevron.
  `.fm-root select{appearance:none;-webkit-appearance:none;box-sizing:border-box;min-block-size:0;padding-right:26px!important;border-radius:7px;background-image:${DARK_POPUP_CHEV};background-repeat:no-repeat!important;background-position:right 8px center!important;background-size:11px 11px!important;cursor:default;color-scheme:dark;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;transition:background-color 120ms ease,border-color 120ms ease,box-shadow 120ms ease}`,
  '.fm-root select option,.fm-root select optgroup{background-color:#23252d;color:#f5f5f7}',
  '.fm-root select:hover:not(:disabled){border-color:rgba(255,255,255,.3)}',
  '.fm-root select:focus{border-color:var(--fm-accent,#0a84ff);box-shadow:0 0 0 2.5px rgba(10,132,255,.26);outline:none}',
  '.fm-root select:disabled{opacity:.48;cursor:default}',
  // Chromium 135+ native customizable <select>: unified macOS 12px rounded frosted popup menu + Apple Blue hover & checkmark.
  '@supports (appearance: base-select){' +
    '.fm-root select,.fm-root select::picker(select){appearance:base-select}' +
    '.fm-root select{align-items:center;line-height:1.3}' +
    '.fm-root select::picker-icon{display:none}' +
    '.fm-root select::picker(select){box-sizing:border-box;border-radius:12px;corner-shape:round!important;padding:4px;margin-block:4px;border:1px solid rgba(255,255,255,.22);background:rgba(28,30,38,.95);backdrop-filter:blur(30px) saturate(190%);-webkit-backdrop-filter:blur(30px) saturate(190%);box-shadow:0 16px 40px rgba(0,0,0,.58),inset 0 1px 0 rgba(255,255,255,.18);color:#f2f2f7;min-width:anchor-size(width);max-height:min(320px,52vh);overflow-y:auto;font-size:12px;line-height:1.35}' +
    '.fm-root select:open::picker(select){animation:fm-pop-bloom 140ms var(--fm-ease-pop,cubic-bezier(.2,.9,.3,1)) backwards}' +
    '.fm-root[data-fm-theme="glass"] select::picker(select){background:linear-gradient(145deg,rgba(255,255,255,.11) 0%,rgba(255,255,255,.03) 55%,rgba(255,255,255,.06) 100%),rgba(34,38,52,.72);border-color:rgba(255,255,255,.26);box-shadow:0 18px 46px rgba(0,0,0,.48),inset 0 1px 0 rgba(255,255,255,.26)}' +
    '.fm-root select option{display:flex;align-items:center;gap:6px;padding:5px 10px 5px 8px;border-radius:6px;corner-shape:round!important;background-color:transparent;color:#e5e5ea;cursor:default;white-space:nowrap}' +
    '.fm-root select option:hover,.fm-root select option:focus-visible{background-color:#0a84ff;color:#ffffff;outline:none}' +
    '.fm-root select option:checked{font-weight:500}' +
    '.fm-root select option::checkmark{content:"\\2713";font-size:11px;width:13px;flex:0 0 13px;text-align:center;color:#0a84ff}' +
    '.fm-root select option:hover::checkmark,.fm-root select option:focus-visible::checkmark{color:#ffffff}' +
    '}',
  ':where(.fm-root) input[type="checkbox"]{appearance:none;-webkit-appearance:none;flex:0 0 auto;width:14px;height:14px;margin:0;padding:0;border-radius:4px;border:1px solid rgba(255,255,255,.28);background-color:rgba(255,255,255,.07);display:inline-grid;place-content:center;vertical-align:middle;cursor:default;transition:background-color 120ms ease,border-color 120ms ease,box-shadow 120ms ease,transform 90ms ease}',
  ':where(.fm-root) input[type="checkbox"]:hover:not(:disabled){border-color:rgba(255,255,255,.46);background-color:rgba(255,255,255,.12)}',
  ':where(.fm-root) input[type="checkbox"]:active:not(:disabled){transform:scale(.92)}',
  ':where(.fm-root) input[type="checkbox"]:checked,:where(.fm-root) input[type="checkbox"]:indeterminate{background-color:var(--fm-accent,#0a84ff);border-color:var(--fm-accent,#0a84ff);background-repeat:no-repeat;background-position:center;background-size:10px 10px}',
  `:where(.fm-root) input[type="checkbox"]:checked{background-image:${CHECK_WHITE}}`,
  `:where(.fm-root) input[type="checkbox"]:indeterminate{background-image:${MINUS_WHITE}}`,
  ':where(.fm-root) input[type="checkbox"]:disabled{opacity:.42;cursor:default}',
  ':where(.fm-root) input[type="radio"]{appearance:none;-webkit-appearance:none;flex:0 0 auto;width:14px;height:14px;margin:0;padding:0;border-radius:50%;border:1px solid rgba(255,255,255,.28);background-color:rgba(255,255,255,.07);display:inline-grid;place-content:center;vertical-align:middle;cursor:default;transition:background-color 120ms ease,border-color 120ms ease,box-shadow 120ms ease,transform 90ms ease}',
  ':where(.fm-root) input[type="radio"]:hover:not(:disabled){border-color:rgba(255,255,255,.46);background-color:rgba(255,255,255,.12)}',
  ':where(.fm-root) input[type="radio"]:active:not(:disabled){transform:scale(.92)}',
  ':where(.fm-root) input[type="radio"]:checked{border-color:var(--fm-accent,#0a84ff);background-color:var(--fm-accent,#0a84ff);background-image:radial-gradient(circle,#ffffff 0%,#ffffff 34%,transparent 40%)}',
  ':where(.fm-root) input[type="radio"]:disabled{opacity:.42;cursor:default}',
  ':where(.fm-root) input[type="range"]{appearance:none;-webkit-appearance:none;background:transparent;height:16px;padding:0;cursor:default}',
  ':where(.fm-root) input[type="range"]::-webkit-slider-runnable-track{height:4px;border-radius:999px;background:rgba(255,255,255,.2)}',
  ':where(.fm-root) input[type="range"]::-webkit-slider-thumb{-webkit-appearance:none;appearance:none;width:14px;height:14px;border-radius:50%;background:#ffffff;border:0.5px solid rgba(0,0,0,.22);box-shadow:0 1px 3px rgba(0,0,0,.42),0 0 0 0.5px rgba(255,255,255,.25);margin-top:-5px;transition:transform 110ms var(--fm-ease-spring,cubic-bezier(.22,1,.36,1)),box-shadow 110ms ease}',
  ':where(.fm-root) input[type="range"]:hover:not(:disabled)::-webkit-slider-thumb{transform:scale(1.06)}',
  ':where(.fm-root) input[type="range"]:active:not(:disabled)::-webkit-slider-thumb{transform:scale(1.12);box-shadow:0 1px 4px rgba(0,0,0,.5),0 0 0 3px rgba(10,132,255,.28)}',
  ':where(.fm-root) input[type="color"]{appearance:none;-webkit-appearance:none;border-radius:6px;overflow:hidden;border:1px solid rgba(255,255,255,.22);background:transparent;padding:0;cursor:default}',
  ':where(.fm-root) input[type="color"]::-webkit-color-swatch-wrapper{padding:0}',
  ':where(.fm-root) input[type="color"]::-webkit-color-swatch{border:0;border-radius:5px}',
  // Global 5px arrow-free macOS scrollbars fallback (used by native <textarea>/<select> and before overlay mount).
  ':where(.fm-root) ::-webkit-scrollbar{width:5px;height:5px}',
  ':where(.fm-root) ::-webkit-scrollbar-track,:where(.fm-root) ::-webkit-scrollbar-corner{background:transparent}',
  ':where(.fm-root) ::-webkit-scrollbar-button{display:none}',
  ':where(.fm-root) ::-webkit-scrollbar-thumb{background:var(--fm-sb-thumb,rgba(255,255,255,.24));border-radius:999px}',
  ':where(.fm-root) ::-webkit-scrollbar-thumb:hover{background:var(--fm-sb-thumb-hover,rgba(255,255,255,.44))}',
  // Zero-width macOS Overlay Scrollbar system: suppress native scrollbars on all non-native-input scroll containers
  // once the overlay scrollbar controller mounts (`data-fm-overlay-scroll="1"`), keeping 0px layout gutter.
  '.fm-root[data-fm-overlay-scroll="1"] :not(textarea):not(select){scrollbar-width:none}',
  '.fm-root[data-fm-overlay-scroll="1"] :not(textarea):not(select)::-webkit-scrollbar{width:0;height:0}',
  '.fm-osb-host{display:contents}',
  '.fm-osb-slot{position:fixed;pointer-events:none;overflow:hidden;box-sizing:border-box}',
  '.fm-osb-slot[data-gazette-paper="light"]{--fm-sb-thumb:rgba(44,36,24,.22);--fm-sb-thumb-hover:rgba(44,36,24,.40);--fm-sb-ring:none}',
  '.fm-osb-slot[data-gazette-paper="dark"]{--fm-sb-thumb:rgba(255,255,255,.24);--fm-sb-thumb-hover:rgba(255,255,255,.44);--fm-sb-ring:none}',
  '.fm-osb-thumb{position:absolute;box-sizing:border-box;display:flex;pointer-events:none;opacity:0;cursor:default;touch-action:none;user-select:none;-webkit-user-select:none;transition:opacity 240ms ease;will-change:transform,opacity}',
  '.fm-osb-thumb.is-visible{opacity:1;pointer-events:auto;transition:opacity 130ms ease}',
  '.fm-osb-thumb.is-v{top:0;right:0;width:13px;padding:0 2px 0 4px;justify-content:flex-end;align-items:stretch}',
  '.fm-osb-thumb.is-h{left:0;bottom:0;height:13px;padding:4px 0 2px 0;align-items:flex-end;justify-content:stretch}',
  '.fm-osb-pill{display:block;border-radius:999px;background:var(--fm-sb-thumb,rgba(255,255,255,.24));box-shadow:var(--fm-sb-ring,none);pointer-events:none;transition:width 140ms var(--fm-ease-spring,cubic-bezier(.22,1,.36,1)),height 140ms var(--fm-ease-spring,cubic-bezier(.22,1,.36,1)),background-color 140ms ease}',
  '.fm-osb-thumb.is-v .fm-osb-pill{width:var(--fm-sb-w,5px);height:100%}',
  '.fm-osb-thumb.is-h .fm-osb-pill{height:var(--fm-sb-w,5px);width:100%}',
  '.fm-osb-thumb.is-v:hover .fm-osb-pill,.fm-osb-thumb.is-v.is-hot .fm-osb-pill,.fm-osb-thumb.is-v.is-dragging .fm-osb-pill{width:var(--fm-sb-w-hover,7px);background:var(--fm-sb-thumb-hover,rgba(255,255,255,.44))}',
  '.fm-osb-thumb.is-h:hover .fm-osb-pill,.fm-osb-thumb.is-h.is-hot .fm-osb-pill,.fm-osb-thumb.is-h.is-dragging .fm-osb-pill{height:var(--fm-sb-w-hover,7px);background:var(--fm-sb-thumb-hover,rgba(255,255,255,.44))}',
  // Global macOS Apple Blue :focus-visible keyboard ring for discrete controls (excludes text inputs/textareas so seamless embedded fields like `.fm-cmd-input` never get an inner blue rectangle).
  ':where(.fm-root) :where(button,a,select,summary,[tabindex],input[type="checkbox"],input[type="radio"],input[type="range"],input[type="color"]):focus-visible{outline:2px solid var(--fm-focus-ring,rgba(10,132,255,.78));outline-offset:1px}',
].join('\n')
