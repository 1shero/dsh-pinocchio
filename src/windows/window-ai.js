/**
 * Resolve the AI + composer view for a window or a session unit.
 *
 * Canonical state lives in `state.panelState`; the session fields come from the
 * active unit (`windowView().activeUnit`), while composer-only fields live on
 * `window.composer`. This selector composes them for read-only consumers and
 * never writes back. The `value.ai` fallback exists only for standalone service
 * tests that build window-shaped fixtures with a merged AI object.
 *
 * @param {{activeUnit?: {ai?: object, sessionId?: string}|null, ai?: object,
 *   composer?: object, path?: string}|null|undefined} value
 * @returns {object}
 */
export function aiOfWindow(value) {
  if (!value) return {}
  const unit = value.activeUnit || null
  const unitAi =
    unit && unit.ai && typeof unit.ai === 'object' ? unit.ai : value.ai && typeof value.ai === 'object' ? value.ai : {}
  const composer = value.composer && typeof value.composer === 'object' ? value.composer : {}
  const view = Object.assign({}, unitAi, composer)
  if (unit) {
    if (unit.sessionId) view.sessionId = unit.sessionId
    if (value.path !== undefined) view.folderPath = value.path
  }
  return view
}
