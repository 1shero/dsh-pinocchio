// Optional balance-widget component state.
//
// The file manager shell stays functional when disabled; this flag is flipped
// by the optional `dsh-pinocchio/balance` component entry. When the
// entry is absent/disabled the top-bar hides the balance entry and the Host
// skips background balance polling and session usage accounting.
let balanceEnabled = false

export function setBalanceActive(value) {
  balanceEnabled = Boolean(value)
}

export function balanceActive() {
  return balanceEnabled
}
