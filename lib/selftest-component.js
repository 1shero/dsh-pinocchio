// Optional component: enables the scripted UI self-test.
//
// It is a separate Cordis component so the plugin manager can toggle it on its
// own. Nothing here touches files: the fixtures used by the suite live in a temp
// directory and are removed afterwards.
let active = false

/** Whether the self-test component is mounted. */
export function selftestActive() {
  return active
}

export function apply() {
  active = true
}
