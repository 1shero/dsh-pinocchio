// Declarative panel metadata. Rendering/toggling stays in WindowFrame; adding a
// panel here plus its render/toggle adapter makes it participate in order,
// buttons, splitters and layout without hard-coding it in the frame loop.
//
// Minimum widths belong to panel-state.js (`UNIT_MIN_WIDTH`); this module only
// keeps display metadata, the standalone window width and the context-menu
// contribution. Two earlier minimum-width copies here had no consumers.
export const PANEL_DEFS = Object.freeze([
  {
    id: 'ai',
    titleKey: 'aiPanel',
    icon: () => '🐋',
    standaloneWidth: 760,
    menu: [{ id: 'ask-ai', action: 'ask-ai', label: '问 AI', order: 10 }],
  },
  {
    id: 'files',
    titleKey: 'filesPanel',
    icon: () => '📁',
    standaloneWidth: 760,
    menu: [],
  },
  {
    id: 'preview',
    titleKey: 'previewPanel',
    icon: (visible) => (visible ? '📖' : '📘'),
    standaloneWidth: 760,
    menu: [{ id: 'open-preview', action: 'open-preview', labelKey: 'preview', order: 20 }],
  },
])

/** Window width when this panel is the only panel in a new standalone window. */
export function initialWindowWidth(id, defs = PANEL_DEFS) {
  const def = defs.find((panel) => panel.id === id)
  return def && Number.isFinite(def.standaloneWidth) ? Math.max(320, def.standaloneWidth) : 760
}
