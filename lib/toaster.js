// Optional toaster & file-dock component state.
//
// The file manager shell stays functional when disabled; this flag is flipped
// by the optional `dsh-pinocchio/toaster` component entry. When the
// entry is absent/disabled the file panel hides the right Toaster/Dock rail
// and Host RPCs return `{ ok: false, disabled: true }`.
let toasterEnabled = false
const toasterActiveListeners = new Set()

export function setToasterActive(value) {
  const next = Boolean(value)
  if (toasterEnabled === next) return
  toasterEnabled = next
  for (const listener of Array.from(toasterActiveListeners)) {
    try {
      listener(toasterEnabled)
    } catch {
      /* isolate listener errors */
    }
  }
}

export function toasterActive() {
  return toasterEnabled
}

export function onToasterActiveChange(listener) {
  if (typeof listener !== 'function') return () => {}
  toasterActiveListeners.add(listener)
  return () => toasterActiveListeners.delete(listener)
}
