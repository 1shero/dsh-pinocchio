// Optional Prism (multi-spectrum folder briefing) component switch.
//
// When `dsh-pinocchio/prism` is absent or disabled in cordis.patch.yml,
// the file panel hides the toolbar Prism toggle, skips WASM SQLite loading, and
// Host `prism*` RPCs return `{ ok: false, disabled: true }`.
let prismEnabled = false

export function setPrismActive(value) {
  prismEnabled = Boolean(value)
}

export function prismActive() {
  return prismEnabled
}
