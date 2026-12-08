// Optional AI-panel component state.
//
// The file manager itself is always present; this flag is flipped by the
// optional `dsh-pinocchio/ai` component entry. When the entry is
// absent/disabled the client hides every AI affordance and leaves the window as
// a file/preview manager.
let aiEnabled = false

export function setAiActive(value) {
  aiEnabled = Boolean(value)
}

export function aiActive() {
  return aiEnabled
}
