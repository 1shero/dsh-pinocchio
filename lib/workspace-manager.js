// Optional workspace-manager component state.
//
// The file manager shell is always present; this flag is flipped by the
// optional `dsh-pinocchio/workspace-manager` component entry. When
// the entry is absent/disabled the client hides the desktop entry and never
// mounts the manager, so the normal desktop/windows/AI/preview stay untouched.
let workspaceManagerEnabled = false

export function setWorkspaceManagerActive(value) {
  workspaceManagerEnabled = Boolean(value)
}

export function workspaceManagerActive() {
  return workspaceManagerEnabled
}
