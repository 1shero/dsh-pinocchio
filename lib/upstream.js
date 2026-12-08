// Optional Upstream Evidence Board（「溯流 · 证据墙」）component switch.
//
// When `dsh-pinocchio/upstream` is absent or disabled in cordis.patch.yml,
// the Client hides all Upstream entry points, Host skips upstream.db WASM loading,
// and all `upstream*` RPCs return `{ ok: false, disabled: true }`.
let upstreamEnabled = false

export function setUpstreamActive(value) {
  upstreamEnabled = Boolean(value)
}

export function upstreamActive() {
  return upstreamEnabled
}
