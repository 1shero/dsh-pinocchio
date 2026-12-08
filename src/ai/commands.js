// Slash-command and skill palette: pure parsing, catalog normalization,
// ranking and the keyboard contract, plus the adapter that talks to the real
// Host until the verify step says otherwise.
//
// Verified Host contract (see docs/wiki/ai-parallel/wave7/host-skills-commands.md):
// - `sessionSkillCatalog.list({ sessionId })` lists the user-invocable skills
//   of one Session composition without activating a cold Agent; the Host's
//   `dsh-tool-skill` pre-step recognises a leading `/name` in the submitted
//   prompt and injects the rendered skill body. A palette pick therefore only
//   inserts text — it never claims to "execute" a skill.
// - `commands.list(agent)` returns the session's command descriptors and
//   `commands.execute(agent, line, [], signal)` runs one synchronously against
//   the Agent. A name shared by a command and a skill resolves to the command,
//   exactly like the DSH web client.
//
// Everything here is pure except `createSlashAdapter`, which owns no state and
// only calls the two RPCs the Host half exposes. When the Host half is absent
// or older the adapter reports `blocked` and never invents an endpoint.

/** Default candidate limit for compact callers; the interactive palette uses `SLASH_MENU_LIMIT`. */
export const SLASH_LIMIT = 8
/** Interactive scrollable palette cap so every Host command and skill stays reachable. */
export const SLASH_MENU_LIMIT = 200
export const MAX_SLASH_LIMIT = 500

/** A failed catalog fetch is retried after this many milliseconds. */
export const SLASH_RETRY_MS = 5000

/** Host command names: the registry's own grammar, without the leading slash. */
const COMMAND_NAME = /^[a-z][a-z0-9_-]*$/u
/** Skill names are kebab-case in practice; reject anything that cannot be a token. */
const SKILL_NAME = /^[^\s/\\]+$/u
/** The Host's `parseCommand` grammar, anchored to a complete line. */
const COMMAND_LINE = /^\/([a-z][a-z0-9_-]*)(?=$|[\t\n\r ])/u

const WORD_CHAR = /[\p{L}\p{N}_]/u
const WHITESPACE = /\s/u

function clampCaret(value, length) {
  const number = Number(value)
  if (!Number.isFinite(number)) return length
  return Math.max(0, Math.min(length, Math.trunc(number)))
}

function textCompare(a, b) {
  const left = String(a || '').toLowerCase()
  const right = String(b || '').toLowerCase()
  if (left < right) return -1
  if (left > right) return 1
  return 0
}

function asString(value) {
  return value === undefined || value === null ? '' : String(value)
}

/** Trimmed description that can never leak an object into the menu. */
function descriptionOf(value) {
  return asString(value).trim()
}

/* --------------------------------------------------------------------- */
/* token parsing                                                        */
/* --------------------------------------------------------------------- */

/**
 * Word-boundary rule for a `/` trigger, matching the Host input machine:
 * start-of-draft, after whitespace or after punctuation. Two carve-outs keep
 * slashes inside URLs dead: `//` and a scheme separator `:/`.
 */
function boundaryOk(source, index) {
  if (index === 0) return true
  const previous = source.charAt(index - 1)
  if (WHITESPACE.test(previous)) return true
  if (WORD_CHAR.test(previous)) return false
  if (previous === '/') return false
  if (previous === ':' && index >= 2 && !WHITESPACE.test(source.charAt(index - 2))) return false
  return true
}

/**
 * The `/` token the caret is editing, or null.
 *
 * The scan walks left from the caret to the nearest whitespace, skipping
 * slashes that fail the word-boundary rule (so a URL path never opens the
 * palette). `leading` is true when the token is the first non-whitespace
 * text: argument-free Host commands are only offered there.
 *
 * @returns {{start: number, end: number, query: string, key: string, leading: boolean}|null}
 */
export function slashTokenAt(text, caret) {
  const source = asString(text)
  const position = clampCaret(caret === undefined ? source.length : caret, source.length)
  if (position === 0) return null
  for (let index = position - 1; index >= 0; index -= 1) {
    const char = source.charAt(index)
    if (WHITESPACE.test(char)) return null
    if (char !== '/') continue
    if (!boundaryOk(source, index)) continue
    const query = source.slice(index + 1, position)
    return {
      start: index,
      end: position,
      query,
      key: index + ':' + query,
      leading: source.search(/\S/u) === index,
    }
  }
  return null
}

/* --------------------------------------------------------------------- */
/* catalog normalization                                                */
/* --------------------------------------------------------------------- */

/** Normalize the skill entries of `sessionSkillCatalog.list`. */
export function normalizeSkillList(value) {
  const list = Array.isArray(value) ? value : []
  const seen = new Set()
  const out = []
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue
    const name = asString(raw.name).trim()
    if (!name || !SKILL_NAME.test(name) || seen.has(name)) continue
    seen.add(name)
    const skill = { name, description: descriptionOf(raw.description) }
    const whenToUse = descriptionOf(raw.whenToUse)
    if (whenToUse) skill.whenToUse = whenToUse
    const path = asString(raw.path).trim()
    if (path) skill.path = path
    skill.modelInvocable = raw.modelInvocable !== false
    out.push(skill)
  }
  out.sort((a, b) => textCompare(a.name, b.name))
  return out
}

/** Normalize the command descriptors of `commands.list`. */
export function normalizeCommandList(value) {
  const list = Array.isArray(value) ? value : []
  const seen = new Set()
  const out = []
  for (const raw of list) {
    if (!raw || typeof raw !== 'object') continue
    const name = asString(raw.name).trim()
    if (!COMMAND_NAME.test(name) || seen.has(name)) continue
    seen.add(name)
    const command = { name, description: descriptionOf(raw.description) }
    const definitionId = asString(raw.definitionId).trim()
    if (definitionId) command.definitionId = definitionId
    if (raw.input && typeof raw.input === 'object') {
      const hint = descriptionOf(raw.input.hint)
      if (hint) {
        command.input = { hint }
        if (raw.input.attachments === true) command.input.attachments = true
      }
    }
    out.push(command)
  }
  out.sort((a, b) => textCompare(a.name, b.name))
  return out
}

/**
 * Normalize one catalog payload (`{skills, commands}`) to the menu's own shape.
 * Unknown fields are dropped; malformed rows never reach the palette.
 */
export function normalizeSlashCatalog(value) {
  const source = value && typeof value === 'object' ? value : {}
  return {
    skills: normalizeSkillList(source.skills),
    commands: normalizeCommandList(source.commands),
  }
}

/* --------------------------------------------------------------------- */
/* candidates                                                           */
/* --------------------------------------------------------------------- */

function commandCandidate(command) {
  return {
    id: 'command:' + command.name,
    kind: 'command',
    name: command.name,
    description: command.description,
    hint: command.input && command.input.hint ? command.input.hint : '',
    attachments: Boolean(command.input && command.input.attachments === true),
    executable: !(command.input && command.input.hint),
    insertText: '/' + command.name + ' ',
  }
}

function skillCandidate(skill) {
  return {
    id: 'skill:' + skill.name,
    kind: 'skill',
    name: skill.name,
    description: skill.description,
    hint: '',
    attachments: false,
    executable: false,
    modelInvocable: skill.modelInvocable !== false,
    insertText: '/' + skill.name + ' ',
  }
}

function normalizeLimit(options) {
  const raw = options && options.limit !== undefined ? Number(options.limit) : SLASH_LIMIT
  if (!Number.isFinite(raw)) return SLASH_LIMIT
  return Math.max(1, Math.min(MAX_SLASH_LIMIT, Math.trunc(raw)))
}

/**
 * Ranking bucket for one candidate, lower is better.
 * 0 exact name, 1 name prefix, 2 name substring, 3 description substring,
 * -1 no match.
 */
export function slashRank(item, query) {
  const needle = asString(query).toLowerCase()
  if (!needle) return 0
  const name = asString(item && item.name).toLowerCase()
  if (name === needle) return 0
  if (name.startsWith(needle)) return 1
  if (name.includes(needle)) return 2
  if (
    asString(item && item.description)
      .toLowerCase()
      .includes(needle)
  )
    return 3
  return -1
}

/**
 * Visible palette rows for the current token: argument-free commands only at
 * the leading position, an empty query in catalog order (commands then
 * skills), and a typed query ranked by exact/prefix/substring/description.
 */
export function slashCandidates(catalog, token, options) {
  const source = catalog && typeof catalog === 'object' ? catalog : {}
  const hit = token || { leading: false, query: '' }
  const limit = normalizeLimit(options)
  const rows = []
  for (const command of normalizeCommandList(source.commands)) rows.push(commandCandidate(command))
  for (const skill of normalizeSkillList(source.skills)) rows.push(skillCandidate(skill))
  // The Host rule: argument-free commands only appear while the token leads
  // the draft; commands that advertise an input hint may be picked inline.
  const visible = rows.filter((row) => hit.leading === true || row.kind !== 'command' || Boolean(row.hint))
  const query = asString(hit.query).toLowerCase()
  if (!query) return visible.slice(0, limit)
  const matches = []
  for (const row of visible) {
    const rank = slashRank(row, query)
    if (rank >= 0) matches.push({ row, rank })
  }
  matches.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank
    if (a.row.kind !== b.row.kind) return a.row.kind === 'command' ? -1 : 1
    return textCompare(a.row.name, b.row.name)
  })
  return matches.slice(0, limit).map((match) => match.row)
}

/* --------------------------------------------------------------------- */
/* insertion / execution decisions                                      */
/* --------------------------------------------------------------------- */

/**
 * Replace the `/query` token before the caret with `/name ` (one separating
 * space unless the text after the caret already starts with whitespace).
 */
export function insertSlash(text, token, name) {
  const source = asString(text)
  const start = clampCaret(token && token.start, source.length)
  const rawEnd = token && token.end !== undefined ? token.end : start
  const end = Math.max(start, clampCaret(rawEnd, source.length))
  const commandName = asString(name).trim()
  if (!commandName) return { text: source, caret: end, token: '' }
  const tokenText = '/' + commandName
  const suffix = source.slice(end)
  const gap = /^\s/u.test(suffix) ? '' : ' '
  return {
    text: source.slice(0, start) + tokenText + gap + suffix,
    caret: start + tokenText.length + gap.length,
    token: tokenText,
  }
}

/** Remove one token span (the command consumed it) and return the new caret. */
export function consumeSlashSpan(text, span) {
  const source = asString(text)
  const start = clampCaret(span && span.start, source.length)
  const rawEnd = span && span.end !== undefined ? span.end : start
  const end = Math.max(start, clampCaret(rawEnd, source.length))
  return { text: source.slice(0, start) + source.slice(end), caret: start }
}

/**
 * What a picked row does. Only an argument-free Host command executes; a
 * command with an input hint becomes a claim (`/name `) and a skill is plain
 * prompt text the Host resolves on send.
 */
export function slashAcceptPlan(item) {
  if (!item || typeof item !== 'object') return null
  const name = asString(item.name).trim()
  if (!name) return null
  if (item.kind === 'command' && item.executable === true) {
    return { action: 'execute', name, line: '/' + name }
  }
  return { action: 'insert', name, text: '/' + name + ' ' }
}

/** Wrap-around index for ArrowUp/ArrowDown over a non-empty palette. */
export function moveSlashIndex(index, count, delta) {
  const total = Math.max(0, Math.trunc(Number(count) || 0))
  if (total === 0) return -1
  const current = Number.isFinite(Number(index)) ? Math.trunc(Number(index)) : 0
  const step = Number.isFinite(Number(delta)) ? Math.trunc(Number(delta)) : 0
  return (((current + step) % total) + total) % total
}

/**
 * Keyboard contract of the open palette. Only the keys the palette consumes
 * are handled, so Enter still sends the prompt while it is closed.
 */
export function slashKeyAction(key, state) {
  const palette = state || {}
  const count = Math.max(0, Math.trunc(Number(palette.count) || 0))
  if (palette.open !== true || count === 0) return { handled: false, action: 'none', index: -1 }
  const raw = Number(palette.index)
  const index = Math.min(Math.max(0, Number.isFinite(raw) ? Math.trunc(raw) : 0), count - 1)
  if (key === 'Escape') return { handled: true, action: 'close', index }
  if (key === 'ArrowDown') return { handled: true, action: 'move', index: moveSlashIndex(index, count, 1) }
  if (key === 'ArrowUp') return { handled: true, action: 'move', index: moveSlashIndex(index, count, -1) }
  if (key === 'Enter' || key === 'Tab') return { handled: true, action: 'accept', index }
  return { handled: false, action: 'none', index }
}

/**
 * A complete typed line that names one known Host command, or null.
 *
 * Mirrors the DSH enter decision: a bare argument-taking command is claimed
 * (the caller inserts `/name `), an argued line of an argument-free command is
 * ordinary prose, and everything else runs through `commands.execute`.
 *
 * @returns {{name: string, line: string, bare: boolean, hint: string,
 *   attachments: boolean, item: object}|null}
 */
export function commandLineAt(text, catalog) {
  const line = asString(text).trim()
  const match = COMMAND_LINE.exec(line)
  if (!match) return null
  const commands = catalog && Array.isArray(catalog.commands) ? catalog.commands : []
  const name = match[1]
  const normalized = normalizeCommandList(commands).find((command) => command.name === name)
  if (!normalized) return null
  const rawInput = line.slice(match[0].length)
  const hint = normalized.input && normalized.input.hint ? normalized.input.hint : ''
  return {
    name: normalized.name,
    line,
    bare: rawInput.trim() === '',
    hint,
    attachments: Boolean(normalized.input && normalized.input.attachments === true),
    item: normalized,
  }
}

/* --------------------------------------------------------------------- */
/* per-window menu state                                                */
/* --------------------------------------------------------------------- */

/** Default shape of the per-window palette state (all fields serialisable). */
export function normalizeSlashState(value) {
  const state = value && typeof value === 'object' ? value : {}
  return {
    open: state.open === true,
    start: Number(state.start) || 0,
    end: Number(state.end) || 0,
    query: asString(state.query),
    index: Number(state.index) || 0,
    leading: state.leading === true,
    dismissed: asString(state.dismissed),
    sessionId: asString(state.sessionId),
  }
}

/** Whether two menu states would render identically (avoids a store patch). */
export function sameSlashState(left, right) {
  if (left === right) return true
  if (!left || !right) return false
  const a = normalizeSlashState(left)
  const b = normalizeSlashState(right)
  return (
    a.open === b.open &&
    a.start === b.start &&
    a.end === b.end &&
    a.query === b.query &&
    a.index === b.index &&
    a.leading === b.leading &&
    a.dismissed === b.dismissed &&
    a.sessionId === b.sessionId
  )
}

/* --------------------------------------------------------------------- */
/* Host adapter                                                         */
/* --------------------------------------------------------------------- */

function capability(value) {
  if (typeof value === 'function') {
    try {
      return value() === true
    } catch (error) {
      return false
    }
  }
  return value === true
}

function failure(source, fallback) {
  const value = source && typeof source === 'object' ? source : {}
  return {
    ok: false,
    supported: value.blocked !== true,
    blocked: value.blocked === true,
    reason: asString(value.reason) || fallback,
    error: asString(value.error) || asString(value.reason) || 'Host 拒绝了请求',
  }
}

/**
 * Normalize one `aiSlashCatalog` reply. A blocked Host stays blocked; an
 * admitted reply without the acknowledgement shape is an explicit failure so
 * the palette never fabricates a catalog.
 */
export function normalizeCatalogResult(value, sessionId) {
  const source = value && typeof value === 'object' ? value : {}
  const id = asString(sessionId)
  if (source.ok !== true) {
    const result = failure(source, 'host-rejected')
    return Object.assign(result, {
      sessionId: id,
      skills: [],
      commands: [],
      skillsBlocked: source.blocked === true || source.skillsBlocked === true,
      commandsBlocked: source.blocked === true || source.commandsBlocked === true,
      errors: [],
    })
  }
  const catalog = normalizeSlashCatalog(source)
  return {
    ok: true,
    supported: true,
    blocked: false,
    reason: '',
    error: '',
    sessionId: asString(source.sessionId) || id,
    skills: catalog.skills,
    commands: catalog.commands,
    skillsBlocked: source.skillsBlocked === true,
    commandsBlocked: source.commandsBlocked === true,
    errors: Array.isArray(source.errors) ? source.errors.filter((item) => item && typeof item === 'object') : [],
  }
}

/**
 * Normalize one `aiSlashExecute` reply. `ok` means the Host admitted and
 * settled the command; `result.kind` carries the handler's own outcome. An
 * unacknowledged reply is never success (nothing was confirmed).
 */
export function normalizeExecuteResult(value, sessionId) {
  const source = value && typeof value === 'object' ? value : {}
  const id = asString(sessionId)
  if (source.ok !== true) {
    return Object.assign(failure(source, 'host-rejected'), { sessionId: id, accepted: false })
  }
  if (source.accepted !== true) {
    return {
      ok: false,
      supported: true,
      blocked: false,
      accepted: false,
      reason: 'host-not-acknowledged',
      error: 'Host 未确认命令执行',
      sessionId: id,
    }
  }
  const result = source.result && typeof source.result === 'object' ? source.result : {}
  return {
    ok: true,
    supported: true,
    blocked: false,
    accepted: true,
    reason: '',
    error: '',
    sessionId: asString(source.sessionId) || id,
    name: asString(source.name).trim(),
    commandId: asString(source.commandId) || null,
    result: {
      kind: result.kind === 'success' ? 'success' : 'error',
      text: asString(result.text),
    },
  }
}

/**
 * Bridge to the Host half.
 *
 * `skills` and `commands` are capabilities, not protocol guesses: each is a
 * boolean or a live predicate. When neither is true the adapter reports
 * `blocked` and never issues an RPC an older Host does not implement.
 */
export function createSlashAdapter(options) {
  const config = options || {}
  const rpc = typeof config.rpc === 'function' ? config.rpc : null
  const skillsEnabled = () => capability(config.skills)
  const commandsEnabled = () => capability(config.commands)
  const supported = () => Boolean(rpc) && (skillsEnabled() || commandsEnabled())
  const blocked = (message, extra) =>
    Object.assign(
      {
        ok: false,
        supported: false,
        blocked: true,
        reason: 'host-action-unavailable',
        error: message,
        skills: [],
        commands: [],
        skillsBlocked: true,
        commandsBlocked: true,
        accepted: false,
      },
      extra || {},
    )

  async function catalog(sessionId) {
    const id = asString(sessionId).trim()
    if (!supported()) return blocked('宿主没有开放技能或命令目录')
    if (!id) {
      return {
        ok: false,
        supported: true,
        blocked: false,
        reason: 'no-session',
        error: '还没有会话，无法读取技能与命令',
        sessionId: '',
        skills: [],
        commands: [],
        skillsBlocked: false,
        commandsBlocked: false,
      }
    }
    try {
      const value = await rpc('aiSlashCatalog', { sessionId: id })
      return normalizeCatalogResult(value, id)
    } catch (error) {
      return {
        ok: false,
        supported: true,
        blocked: false,
        reason: 'rpc-failed',
        error: asString((error && error.message) || error),
        sessionId: id,
        skills: [],
        commands: [],
        skillsBlocked: false,
        commandsBlocked: false,
      }
    }
  }

  async function execute(sessionId, line) {
    const id = asString(sessionId).trim()
    const commandLine = asString(line).trim()
    if (!rpc || !commandsEnabled()) return blocked('宿主没有开放命令执行')
    if (!id) {
      return { ok: false, supported: true, blocked: false, reason: 'no-session', error: '还没有会话', sessionId: '' }
    }
    if (!COMMAND_LINE.test(commandLine)) {
      return {
        ok: false,
        supported: true,
        blocked: false,
        reason: 'bad-line',
        error: '不是合法的斜杠命令',
        sessionId: id,
      }
    }
    try {
      const value = await rpc('aiSlashExecute', { sessionId: id, line: commandLine })
      return normalizeExecuteResult(value, id)
    } catch (error) {
      return {
        ok: false,
        supported: true,
        blocked: false,
        reason: 'rpc-failed',
        error: asString((error && error.message) || error),
        sessionId: id,
      }
    }
  }

  return {
    get supported() {
      return supported()
    },
    get skillsEnabled() {
      return skillsEnabled()
    },
    get commandsEnabled() {
      return commandsEnabled()
    },
    catalog,
    execute,
  }
}
