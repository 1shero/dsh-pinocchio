/**
 * Deterministic `briefing v1` Spec Guard for M9.8 Prism:
 * - Extracts JSON objects from model output (tolerating Markdown fences/chatter)
 * - Enforces hard limits on counts and string lengths
 * - Item-level self-healing (drops malformed items/groups without failing siblings)
 * - Anti-hallucination path validation against scanned real relative paths
 */

export const PRISM_SPEC_LIMITS = Object.freeze({
  schemaVersion: 1,
  maxHeadlineChars: 80,
  maxStageLabelChars: 12,
  maxSections: 4,
  maxItemsPerSection: 6,
  maxItemTextChars: 120,
  maxEvidencePathsPerItem: 4,
  maxTimelineAnnotationChars: 60,
  maxFileGroups: 4,
  maxFilesPerGroup: 10,
  maxFileRoleChars: 56,
})

const VALID_ARCHETYPES = new Set(['project', 'collection', 'general', 'custom'])
const VALID_BUCKET_KEYS = ['today', 'week', 'month', 'earlier']

function clipString(value, maxChars) {
  const clean = String(value == null ? '' : value)
    .replace(/\s+/g, ' ')
    .trim()
  if (!clean) return ''
  if (clean.length <= maxChars) return clean
  return clean.slice(0, Math.max(1, maxChars - 1)) + '…'
}

function normalizeRelPathLookup(validRelPaths) {
  const map = new Map()
  if (!validRelPaths) return map
  for (const rel of validRelPaths) {
    const clean = String(rel == null ? '' : rel)
      .trim()
      .replace(/\\/g, '/')
      .replace(/\/+/g, '/')
      .replace(/^\/+|\/+$/g, '')
    if (!clean) continue
    map.set(clean.toLowerCase(), clean)
  }
  return map
}

function normalizeCandidatePath(raw) {
  return String(raw == null ? '' : raw)
    .trim()
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/')
    .replace(/^\.\//, '')
    .replace(/^\/+|\/+$/g, '')
}

function repairJsonSyntax(rawStr) {
  const s = String(rawStr == null ? '' : rawStr)
  let out = ''
  let inString = false
  let escaped = false

  // Pass 1: escape raw control characters inside strings; strip // and /* */ comments outside strings.
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i]
    if (inString) {
      if (escaped) {
        out += ch
        escaped = false
        continue
      }
      if (ch === '\\') {
        out += ch
        escaped = true
        continue
      }
      if (ch === '"') {
        out += ch
        inString = false
        continue
      }
      if (ch === '\n') {
        out += '\\n'
        continue
      }
      if (ch === '\r') {
        out += '\\r'
        continue
      }
      if (ch === '\t') {
        out += '\\t'
        continue
      }
      if (ch.charCodeAt(0) < 0x20) {
        out += ' '
        continue
      }
      out += ch
      continue
    }

    if (ch === '"') {
      out += ch
      inString = true
      continue
    }
    if (ch === '/' && s[i + 1] === '/') {
      while (i < s.length && s[i] !== '\n') i += 1
      if (i < s.length && s[i] === '\n') out += '\n'
      continue
    }
    if (ch === '/' && s[i + 1] === '*') {
      i += 2
      while (i < s.length && !(s[i] === '*' && s[i + 1] === '/')) i += 1
      i += 1
      continue
    }
    out += ch
  }

  // Pass 2: remove trailing commas before `}` or `]` outside strings.
  let cleaned = ''
  inString = false
  escaped = false
  for (let i = 0; i < out.length; i += 1) {
    const ch = out[i]
    if (inString) {
      cleaned += ch
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      cleaned += ch
      inString = true
      continue
    }
    if (ch === ',') {
      let k = i + 1
      while (k < out.length && /\s/.test(out[k])) k += 1
      if (out[k] === '}' || out[k] === ']') {
        continue
      }
    }
    cleaned += ch
  }
  return cleaned
}

function repairTruncatedJson(rawStr) {
  const src = String(rawStr == null ? '' : rawStr).trim()
  if (!src.startsWith('{')) return null
  const stack = []
  let inString = false
  let escaped = false
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
    } else if (ch === '{' || ch === '[') {
      stack.push(ch)
    } else if (ch === '}') {
      if (stack.length > 0 && stack[stack.length - 1] === '{') stack.pop()
      else return null
    } else if (ch === ']') {
      if (stack.length > 0 && stack[stack.length - 1] === '[') stack.pop()
      else return null
    }
  }
  if (stack.length === 0 && !inString) return null

  let patched = src
  if (inString) {
    if (escaped) patched = patched.slice(0, -1)
    patched += '"'
  }
  patched = patched.replace(/,\s*(?:"[^"]*"\s*:\s*)?$/, '')
  patched = patched.replace(/:\s*$/, ': null')
  patched = patched.replace(/,\s*$/, '')
  while (stack.length > 0) {
    const open = stack.pop()
    patched += open === '{' ? '}' : ']'
  }
  try {
    const parsed = JSON.parse(repairJsonSyntax(patched))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
  } catch {
    return null
  }
  return null
}

function scoreBriefingObject(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return -1
  const keys = Object.keys(obj)
  if (keys.length === 0) return -1
  let score = keys.length > 0 ? 1 : 0
  if (typeof obj.headline === 'string' && obj.headline.trim()) score += 10
  if (Array.isArray(obj.sections)) score += 10
  if (obj.schemaVersion !== undefined) score += 5
  if (typeof obj.stageLabel === 'string') score += 3
  if (Array.isArray(obj.fileGroups)) score += 3
  if (obj.timelineAnnotations && typeof obj.timelineAnnotations === 'object') score += 3
  return score
}

/**
 * Extract the outermost JSON object from raw LLM text (supporting ```json fences,
 * leading/trailing prose with stray `{...}`, minor syntax errors, and truncated JSON).
 * Returns `null` if no valid JSON object is found.
 */
export function extractJsonObjectFromModelText(rawText, options = {}) {
  if (rawText && typeof rawText === 'object' && !Array.isArray(rawText)) {
    return rawText
  }
  const text = String(rawText == null ? '' : rawText).trim()
  if (!text) return null
  const scorer = options && typeof options.scorer === 'function' ? options.scorer : scoreBriefingObject

  const candidates = []
  const seenCandidates = new Set()
  const pushCandidate = (val) => {
    const c = String(val || '').trim()
    if (!c || seenCandidates.has(c)) return
    seenCandidates.add(c)
    candidates.push(c)
  }

  for (const m of text.matchAll(/```json\s*([\s\S]*?)```/gi)) {
    if (m[1]) pushCandidate(m[1])
  }
  for (const m of text.matchAll(/```\s*([\s\S]*?)```/g)) {
    if (m[1]) pushCandidate(m[1])
  }
  const unclosedJson = /```json\s*([\s\S]+)$/i.exec(text)
  if (unclosedJson && unclosedJson[1]) pushCandidate(unclosedJson[1])
  pushCandidate(text)

  let best = null
  let bestScore = -1
  const consider = (obj) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return
    const sc = scorer(obj)
    if (sc < 0) return
    if (!best || sc > bestScore) {
      best = obj
      bestScore = sc
    }
  }

  for (const candidate of candidates) {
    try {
      consider(JSON.parse(candidate))
    } catch {
      /* continue */
    }
    try {
      consider(JSON.parse(repairJsonSyntax(candidate)))
    } catch {
      /* continue */
    }

    let searchFrom = 0
    while (searchFrom < candidate.length) {
      const start = candidate.indexOf('{', searchFrom)
      if (start < 0) break
      let depth = 0
      let inString = false
      let escaped = false
      let matchedEnd = -1
      for (let i = start; i < candidate.length; i += 1) {
        const ch = candidate[i]
        if (inString) {
          if (escaped) escaped = false
          else if (ch === '\\') escaped = true
          else if (ch === '"') inString = false
          continue
        }
        if (ch === '"') {
          inString = true
        } else if (ch === '{') {
          depth += 1
        } else if (ch === '}') {
          depth -= 1
          if (depth === 0) {
            matchedEnd = i
            break
          }
        }
      }
      if (matchedEnd > start) {
        const slice = candidate.slice(start, matchedEnd + 1)
        let parsed = null
        try {
          parsed = JSON.parse(slice)
        } catch {
          try {
            parsed = JSON.parse(repairJsonSyntax(slice))
          } catch {
            parsed = null
          }
        }
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          consider(parsed)
        }
      } else if (depth > 0) {
        consider(repairTruncatedJson(candidate.slice(start)))
      }
      searchFrom = start + 1
    }
  }
  return best
}

/**
 * Deterministically repair, bound, and verify one `briefing v1` payload against
 * scanned filesystem paths and configured preset columns.
 */
export function validateAndRepairBriefingSpec(rawInput, options = {}) {
  const warnings = []
  const strippedPaths = []
  let droppedItems = 0

  const parsed = extractJsonObjectFromModelText(rawInput)
  if (!parsed || Object.keys(parsed).length === 0) {
    return {
      ok: false,
      spec: null,
      warnings: ['模型输出不包含可解析的 JSON 对象'],
      droppedItems: 0,
      strippedPaths: [],
    }
  }

  const validMap = normalizeRelPathLookup(options.validRelPaths)
  const presetColumns = Array.isArray(options.presetColumns) ? options.presetColumns : []
  const fallbackArchetype = VALID_ARCHETYPES.has(options.archetype) ? options.archetype : 'general'
  const rawArchetype = typeof parsed.archetype === 'string' ? parsed.archetype.trim().toLowerCase() : ''
  const archetype = VALID_ARCHETYPES.has(rawArchetype) ? rawArchetype : fallbackArchetype

  const headline = clipString(parsed.headline, PRISM_SPEC_LIMITS.maxHeadlineChars)
  const stageLabel = clipString(parsed.stageLabel, PRISM_SPEC_LIMITS.maxStageLabelChars) || '已分析'

  const verifyPath = (rawPath) => {
    const clean = normalizeCandidatePath(rawPath)
    if (!clean) return null
    const matched = validMap.get(clean.toLowerCase())
    if (!matched) {
      strippedPaths.push(clean)
      return null
    }
    return matched
  }

  const rawSections = Array.isArray(parsed.sections) ? parsed.sections : []
  const targetSectionCount =
    presetColumns.length > 0
      ? Math.min(PRISM_SPEC_LIMITS.maxSections, Math.max(presetColumns.length, rawSections.length))
      : Math.min(PRISM_SPEC_LIMITS.maxSections, rawSections.length)

  const sections = []
  for (let i = 0; i < targetSectionCount; i += 1) {
    const rawSec = rawSections[i] && typeof rawSections[i] === 'object' ? rawSections[i] : null
    const presetCol = presetColumns[i] && typeof presetColumns[i] === 'object' ? presetColumns[i] : null
    if (!rawSec && !presetCol) continue

    const title = clipString((presetCol && presetCol.title) || (rawSec && rawSec.title), 48)
    if (!title) {
      droppedItems += 1
      continue
    }
    const focusNote = clipString((presetCol && presetCol.focusNote) || (rawSec && rawSec.focusNote), 60)
    const key = (rawSec && typeof rawSec.key === 'string' && rawSec.key.trim()) || `section_${sections.length + 1}`

    const rawItems = rawSec && Array.isArray(rawSec.items) ? rawSec.items : []
    const items = []
    for (const rawItem of rawItems) {
      if (items.length >= PRISM_SPEC_LIMITS.maxItemsPerSection) {
        droppedItems += 1
        continue
      }
      if (!rawItem || typeof rawItem !== 'object') {
        droppedItems += 1
        continue
      }
      const text = clipString(rawItem.text, PRISM_SPEC_LIMITS.maxItemTextChars)
      if (!text) {
        droppedItems += 1
        continue
      }
      const evidencePaths = []
      const seenEv = new Set()
      const rawEvidence = Array.isArray(rawItem.evidencePaths) ? rawItem.evidencePaths : []
      for (const candidate of rawEvidence) {
        if (evidencePaths.length >= PRISM_SPEC_LIMITS.maxEvidencePathsPerItem) break
        const verified = verifyPath(candidate)
        if (verified && !seenEv.has(verified)) {
          seenEv.add(verified)
          evidencePaths.push(verified)
        }
      }
      items.push({ text, evidencePaths })
    }

    sections.push({ key, title, focusNote, items })
  }

  const timelineAnnotations = {}
  const reusedTl =
    options.semanticOnly === true &&
    options.reusedTimelineAnnotations &&
    typeof options.reusedTimelineAnnotations === 'object'
      ? options.reusedTimelineAnnotations
      : null
  const tlSource =
    reusedTl && Object.keys(reusedTl).length > 0
      ? reusedTl
      : parsed.timelineAnnotations && typeof parsed.timelineAnnotations === 'object'
        ? parsed.timelineAnnotations
        : null
  if (tlSource) {
    for (const bucketKey of VALID_BUCKET_KEYS) {
      const note = clipString(tlSource[bucketKey], PRISM_SPEC_LIMITS.maxTimelineAnnotationChars)
      if (note) timelineAnnotations[bucketKey] = note
    }
  }

  const reusedGroupsRaw =
    options.semanticOnly === true && Array.isArray(options.reusedFileGroups) && options.reusedFileGroups.length > 0
      ? options.reusedFileGroups
      : null
  const rawGroups = reusedGroupsRaw || (Array.isArray(parsed.fileGroups) ? parsed.fileGroups : [])
  const fileGroups = []
  for (const rawGroup of rawGroups) {
    if (fileGroups.length >= PRISM_SPEC_LIMITS.maxFileGroups) break
    if (!rawGroup || typeof rawGroup !== 'object') {
      droppedItems += 1
      continue
    }
    const title = clipString(rawGroup.title, 48)
    const rawFiles = Array.isArray(rawGroup.files) ? rawGroup.files : []
    const files = []
    const seenFiles = new Set()
    for (const entry of rawFiles) {
      if (files.length >= PRISM_SPEC_LIMITS.maxFilesPerGroup) break
      if (!entry || typeof entry !== 'object') {
        droppedItems += 1
        continue
      }
      const verified = verifyPath(entry.path)
      if (!verified || seenFiles.has(verified)) {
        if (!verified) droppedItems += 1
        continue
      }
      seenFiles.add(verified)
      const role = clipString(entry.role, PRISM_SPEC_LIMITS.maxFileRoleChars) || '相关文件'
      files.push({ path: verified, role })
    }
    if (files.length === 0) {
      warnings.push(`文件导览分组「${title || '未命名'}」校验后无真实路径，已剔除`)
      continue
    }
    fileGroups.push({ title: title || '核心文件', files })
  }

  const hasMeaningfulContent = Boolean(headline) || sections.some((s) => s.items.length > 0) || fileGroups.length > 0
  if (!hasMeaningfulContent) {
    return {
      ok: false,
      spec: null,
      warnings: warnings.concat(['模型输出校验后缺少有效简报内容']),
      droppedItems,
      strippedPaths,
    }
  }

  if (strippedPaths.length > 0) {
    warnings.push(`已剔除 ${strippedPaths.length} 条不存在的幻觉路径`)
  }
  if (droppedItems > 0) {
    warnings.push(`已跳过 ${droppedItems} 条畸形或超限条目`)
  }

  return {
    ok: true,
    spec: {
      schemaVersion: PRISM_SPEC_LIMITS.schemaVersion,
      archetype,
      headline: headline || '目录结构与近期动态概览',
      stageLabel,
      sections,
      timelineAnnotations,
      fileGroups,
    },
    warnings,
    droppedItems,
    strippedPaths,
  }
}
