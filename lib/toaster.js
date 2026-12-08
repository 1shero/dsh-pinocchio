// Optional toaster & file-dock component state.
//
// The file manager shell stays functional when disabled; this flag is flipped
// by the optional `dsh-pinocchio/toaster` component entry. When the
// entry is absent/disabled the file panel hides the right Toaster/Dock rail
// and Host RPCs return `{ ok: false, disabled: true }`.
let toasterEnabled = false

export function setToasterActive(value) {
  toasterEnabled = Boolean(value)
}

export function toasterActive() {
  return toasterEnabled
}
