/**
 * Pure projection-to-badge normalization for the AI column header.
 *
 * `conv.projections.values` is the only source of truth. A live Host session
 * was probed and publishes these shapes:
 *
 *   title: string
 *   modelSelection: { next?, lastUsed? } -> { provider, model, reasoningEffort? }
 *   permissions: { currentValue }
 *   todos: array | null
 *   plan: { active, pending, tasks? }
 *   goal: string | null
 *
 * Legacy/test-injected values (`title`, `model: { name }`, `permission`,
 * `todos: [...]`, `goal`) keep working because the header test seam injects
 * them directly. Missing, empty, and non-applicable values never produce a
 * badge: the UI must not invent a TODO or goal the Host did not project.
 * This module has no state and never mutates its input.
 */

const TITLE_FIELDS = Object.freeze(['title', 'sessionTitle', 'session/title', 'thread/title'])
const MODEL_FIELDS = Object.freeze(['model', 'session/model'])
const PERMISSION_FIELDS = Object.freeze(['permission', 'permissionPreset', 'session/permission'])
const PERMISSION_OBJECT_FIELDS = Object.freeze([
  'currentValue',
  'current',
  'value',
  'preset',
  'label',
  'title',
  'name',
  'displayName',
])
const MODEL_OBJECT_FIELDS = Object.freeze(['label', 'title', 'name', 'displayName', 'id'])
const HEADLINE_FIELDS = Object.freeze(['title', 'label', 'name', 'displayName'])

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function firstText(source, fields) {
  if (!isRecord(source)) return ''
  for (const field of fields) {
    const found = text(source[field])
    if (found) return found
  }
  return ''
}

/** Title objects are allowed (`session/title` is `{ title }` on the wire). */
function headline(value) {
  const direct = text(value)
  if (direct) return direct
  return firstText(value, HEADLINE_FIELDS)
}

function projectedTitle(values) {
  for (const field of TITLE_FIELDS) {
    const found = headline(values[field])
    if (found) return found
  }
  // `sessionListMetadata` is present in real projection payloads as well.
  return headline(values.sessionListMetadata)
}

/**
 * Model objects carry different shapes:
 *   { name }                                      — test seam
 *   { provider, model, reasoningEffort? }          — modelSelection entry
 *   { label/title/displayName }                    — defensive variants
 * Provider and model are both shown when present; effort is optional.
 */
function modelText(value) {
  const direct = text(value)
  if (direct) return direct
  if (!isRecord(value)) return ''

  const provider = text(value.provider)
  const model = text(value.model)
  let base = ''
  if (provider && model) base = provider + '/' + model
  else if (model) base = model
  else base = firstText(value, MODEL_OBJECT_FIELDS) || provider
  if (!base) return ''

  const effort = text(value.reasoningEffort) || text(value.effort)
  return effort ? base + ' (' + effort + ')' : base
}

function projectedModel(values) {
  const selection = values.modelSelection
  const candidates = []
  if (isRecord(selection)) {
    // The active/next selection wins over the last used one.
    candidates.push(selection.next, selection.lastUsed, selection)
  } else {
    candidates.push(selection)
  }
  candidates.push(values.model, values['session/model'])
  for (const candidate of candidates) {
    const found = modelText(candidate)
    if (found) return found
  }
  return ''
}

function permissionText(value) {
  const direct = text(value)
  if (direct) return direct
  if (!isRecord(value)) return ''
  return firstText(value, PERMISSION_OBJECT_FIELDS)
}

function projectedPermission(values) {
  // Real Host payload: permissions.currentValue. Keep the flat test seam and
  // older aliases as fallbacks.
  const fromPermissions = permissionText(values.permissions)
  if (fromPermissions) return fromPermissions
  for (const field of PERMISSION_FIELDS) {
    const found = permissionText(values[field])
    if (found) return found
  }
  return ''
}

/**
 * TODOs come only from a real task array. `plan` may exist without `tasks`
 * (`active`/`pending` are plan state, not a task list) and `turnOutline` is a
 * separate projection, so neither can fabricate a TODO badge.
 */
function todoEntryHasContent(entry) {
  if (typeof entry === 'string') return entry.trim().length > 0
  if (!isRecord(entry)) return false
  return Object.keys(entry).some((key) => {
    const value = entry[key]
    if (typeof value === 'string') return value.trim().length > 0
    if (Array.isArray(value)) return value.length > 0
    if (isRecord(value)) return Object.keys(value).length > 0
    return typeof value === 'number' || typeof value === 'boolean'
  })
}

function projectedTodos(values) {
  const plan = values.plan
  const candidates = [values.todos, isRecord(plan) ? plan.tasks : null]
  for (const candidate of candidates) {
    if (!Array.isArray(candidate)) continue
    const count = candidate.filter(todoEntryHasContent).length
    if (count > 0) return count
  }
  return 0
}

function projectedGoal(values) {
  // The Host gives a string or null. Objects are not guessed at.
  return text(values.goal) || text(values['session/goal'])
}

function badge(key, title, body) {
  return { key, title, text: body }
}

/**
 * Normalize raw `projections.values` into the header display model.
 *
 * @param {unknown} values raw projection values (may be null/malformed)
 * @returns {{ title: string, model: string, permission: string, todos: number, goal: string, badges: Array<{ key: string, title: string, text: string }> }}
 */
export function normalizeProjectionValues(values) {
  const source = isRecord(values) ? values : {}
  const title = projectedTitle(source)
  const model = projectedModel(source)
  const permission = projectedPermission(source)
  const todos = projectedTodos(source)
  const goal = projectedGoal(source)

  const badges = []
  if (model) badges.push(badge('model', '模型', model))
  if (permission) badges.push(badge('permission', '权限', permission))
  if (todos > 0) badges.push(badge('todos', '待办', 'TODO ' + todos))
  if (goal) badges.push(badge('goal', '目标', goal))

  return { title, model, permission, todos, goal, badges }
}

/**
 * Read `conv.projections.values`, or null when the snapshot has no baseline.
 *
 * @param {unknown} conv conversation state (`conv.projections.values`)
 * @returns {Record<string, unknown> | null}
 */
export function projectionValues(conv) {
  if (!isRecord(conv)) return null
  const projections = conv.projections
  if (!isRecord(projections) || !isRecord(projections.values)) return null
  return projections.values
}

/**
 * Convenience for the column: extract and normalize in one pure call.
 *
 * @param {unknown} conv conversation state
 * @returns the normalized header model from `normalizeProjectionValues`
 */
export function projectionBadges(conv) {
  return normalizeProjectionValues(projectionValues(conv))
}
