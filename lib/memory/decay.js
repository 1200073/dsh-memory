/**
 * Ebbinghaus-style memory decay for dsh-memory.
 *
 * Each memory is assigned to one of four stages from its *retention*:
 *
 *   R = 2 ^ (-ageDays / halfLifeDays)
 *   halfLifeDays = min(maxHalfLifeDays, baseHalfLifeDays * mentionGrowth ^ mentions)
 *   ageDays = (now - max(file birthtime, lastMentionAt)) / one day
 *
 * A new, unrehearsed memory fades fast; each explicit mention makes its
 * half-life grow (by `mentionGrowth`), so repeatedly recalled memories survive
 * much longer. The stages are:
 *
 *   - long     pinned, or >= longTermMentions and still above `fadeBelow`;
 *   - sensory  above `fadeBelow`, younger than `sensoryHours`, not yet long;
 *   - short    above `fadeBelow`, older than `sensoryHours`, not yet long;
 *   - faded    below `fadeBelow` (even a long-term memory can fade if never
 *              recalled again — use `pinned: true` to exempt one forever).
 *
 * Only the per-step context view is decayed and the context is gist-only:
 *   - content (non-index) files are never auto-injected; they stay on disk and
 *     are reached with memory_read;
 *   - sensory/short/long entries keep their original index line (title +
 *     summary + link);
 *   - faded entries become a plain *fuzzy title* bullet: the title (minus its
 *     leading priority stars) is kept, while summary and link are omitted.
 *
 * A faded title is a cue, not a dead end: `memory search` finds the on-disk
 * index line and now reports the link's resolved archive path, after which
 * `memory read` can open the full file. Reading it back is another mention and
 * can revive it on the next render. On-disk files and MEMORY.md are never
 * rewritten here.
 *
 * Usage counts live next to the other machine-level memory state in
 * $DSH_HOME/memory-decay.json. They are deliberately outside the memory roots,
 * so this state never gets injected or indexed as memory.
 *
 * @module @dsh-external/dsh-memory/decay
 */

import fs from 'node:fs'
import path from 'node:path'
import { resolveDshHome } from '../core/paths.js'

export const DECAY_STATE_BASENAME = 'memory-decay.json'
export const DECAY_STATE_VERSION = 2
export const DECAY_DEFAULTS = Object.freeze({
  baseHalfLifeDays: 1,
  mentionGrowth: 2.5,
  maxHalfLifeDays: 3650,
  fadeBelow: 0.35,
  sensoryHours: 48,
  longTermMentions: 3,
})
export const FADED_INDEX_NOTE =
  '> 无链接条目为淡忘档，仅留模糊标题；要找回全文，用 memory 的 search 搜标题关键词。'

const DAY_MS = 24 * 60 * 60 * 1000

/** Absolute state-file path; it lives at the DSH home level, not inside a memory root. */
export function decayStatePath() {
  return path.join(resolveDshHome(), DECAY_STATE_BASENAME)
}

/** Windows paths are case-insensitive; keys are stored lower-case so roots/tools agree. */
export function decayKey(filePath) {
  const absolute = path.resolve(String(filePath))
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute
}

/**
 * Fill a partial/legacy policy with defaults, accepting only numbers that make
 * sense for the curve. Keeps hand-edited state files from turning decay into
 * NaN, a zero half-life or an always-faded/never-faded inversion.
 */
export function normalizeDecayPolicy(raw) {
  const out = { ...DECAY_DEFAULTS }
  if (raw === null || typeof raw !== 'object') return out
  for (const key of ['baseHalfLifeDays', 'mentionGrowth', 'maxHalfLifeDays']) {
    const value = Number(raw[key])
    if (Number.isFinite(value) && value > 0) out[key] = value
  }
  if (out.mentionGrowth < 1) out.mentionGrowth = 1
  if (out.maxHalfLifeDays < out.baseHalfLifeDays) out.maxHalfLifeDays = out.baseHalfLifeDays
  const threshold = Number(raw.fadeBelow)
  if (Number.isFinite(threshold) && threshold > 0 && threshold < 1) out.fadeBelow = threshold
  const sensory = Number(raw.sensoryHours)
  if (Number.isFinite(sensory) && sensory >= 0) out.sensoryHours = sensory
  const longMentions = Number(raw.longTermMentions)
  if (Number.isFinite(longMentions) && longMentions >= 1) out.longTermMentions = Math.floor(longMentions)
  return out
}

export function emptyDecayState(now = Date.now()) {
  return {
    version: DECAY_STATE_VERSION,
    updatedAt: new Date(now).toISOString(),
    policy: { ...DECAY_DEFAULTS },
    records: {},
  }
}

/**
 * Read the small state file. Missing file is a valid fresh state; malformed JSON
 * throws so callers can choose a safe fallback (consumption falls back to the
 * untouched memory view instead of accidentally ageing everything out).
 *
 * Version-1 state files are accepted in place: their records are kept and the
 * policy is normalized to the v2 curve defaults (old recentDays/longTermMentions
 * cannot describe a curve, so they are ignored).
 */
export function loadDecayState() {
  const p = decayStatePath()
  if (!fs.existsSync(p)) return emptyDecayState()
  const parsed = JSON.parse(fs.readFileSync(p, 'utf8'))
  const records = parsed && typeof parsed.records === 'object' && parsed.records !== null ? parsed.records : {}
  return {
    ...parsed,
    version: DECAY_STATE_VERSION,
    policy: normalizeDecayPolicy(parsed ? parsed.policy : undefined),
    records,
  }
}

export function writeDecayState(state) {
  const p = decayStatePath()
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, JSON.stringify(state, null, 2), 'utf8')
}

/**
 * Count one mention for each file path. A mention is an explicit
 * memory_read / memory_write / memory_edit of the file (the host `memory` tool
 * calls this after success) or a hit returned by memory_search.
 * Returns how many records were touched; never throws for an individual write.
 */
export function recordMemoryMentions(filePaths, when = Date.now()) {
  const unique = [...new Set((filePaths || []).filter((p) => typeof p === 'string' && p.length > 0).map(decayKey))]
  if (unique.length === 0) return 0
  const state = loadDecayState()
  for (const key of unique) {
    const old = state.records[key]
    const rec = old && typeof old === 'object' ? old : { mentions: 0, lastMentionAt: 0 }
    rec.mentions = (Number(rec.mentions) || 0) + 1
    rec.lastMentionAt = Math.max(Number(rec.lastMentionAt) || 0, when)
    state.records[key] = rec
  }
  state.updatedAt = new Date(when).toISOString()
  writeDecayState(state)
  return unique.length
}

/**
 * Compute one memory's Ebbinghaus retention and stage.
 *
 * `ageDays` starts from the later of the file's birthtime and its last explicit
 * mention. mtime is deliberately ignored: the consolidation pass rewrites old
 * notes, which is maintenance, not a recall. A missing/unreadable file returns
 * `stage: 'unknown'` and is kept as-is by the index compactor (never hide the
 * only pointer we have).
 *
 * @returns {{stage:'long'|'sensory'|'short'|'faded'|'unknown', retention:number|null, halfLifeDays:number|null, ageDays:number|null, mentions:number, pinned:boolean}}
 */
export function memoryRetention(filePath, state, now = Date.now(), formedAtMs) {
  const policy = normalizeDecayPolicy(state && state.policy)
  const rec = state && state.records ? state.records[decayKey(filePath)] : undefined
  const mentions = rec && Number.isFinite(Number(rec.mentions)) ? Math.max(0, Number(rec.mentions)) : 0
  const pinned = rec?.pinned === true

  let formed = Number(formedAtMs)
  if (!(Number.isFinite(formed) && formed > 0)) {
    try {
      const st = fs.statSync(filePath)
      formed = st.birthtimeMs || st.ctimeMs
    } catch {
      return { stage: 'unknown', retention: null, halfLifeDays: null, ageDays: null, mentions, pinned }
    }
  }

  const lastActivity = Math.max(Number(formed) || 0, rec ? Number(rec.lastMentionAt) || 0 : 0)
  const ageDays = Math.max(0, (now - lastActivity) / DAY_MS)
  const grown = policy.baseHalfLifeDays * Math.pow(policy.mentionGrowth, Math.min(mentions, 40))
  const halfLifeDays = Math.min(policy.maxHalfLifeDays, Number.isFinite(grown) ? grown : policy.maxHalfLifeDays)
  const retention = Math.pow(2, -ageDays / halfLifeDays)

  let stage
  if (pinned) stage = 'long'
  else if (retention < policy.fadeBelow) stage = 'faded'
  else if (mentions >= policy.longTermMentions) stage = 'long'
  else if (ageDays * 24 <= policy.sensoryHours) stage = 'sensory'
  else stage = 'short'
  return { stage, retention, halfLifeDays, ageDays, mentions, pinned }
}

/**
 * Classify one memory file into its current stage. Kept as the small public
 * entry point the index compactor and read-only audits use.
 *
 * @returns {'long'|'sensory'|'short'|'faded'|'unknown'}
 */
export function classifyMemoryImportance(filePath, state, now = Date.now(), formedAtMs) {
  return memoryRetention(filePath, state, now, formedAtMs).stage
}

/**
 * The fuzzy title kept for a faded memory: the human title without leading
 * priority stars and redundant whitespace. No path, link or summary survives.
 */
export function fuzzyTitle(title) {
  const clean = String(title ?? '')
    .replace(/^[\s★☆]+/u, '')
    .replace(/\s+/g, ' ')
    .trim()
  return clean || '（无标题）'
}

/**
 * Rewrite a MEMORY.md index *for the rendered context only*.
 *   - non-faded entries keep their original line (title + summary + link);
 *   - faded entries become a plain bullet with only the fuzzy title;
 *   - non-link lines and external links are left alone.
 * The on-disk MEMORY.md is not touched.
 */
export function compactIndexByDecay(text, indexPath, state, now = Date.now()) {
  const lines = String(text).split('\n')
  const baseDir = path.dirname(indexPath)
  const linkLine = /^(\s*[-*+]\s+)\[([^\]]+)\]\(([^)]+)\)(.*)$/
  const out = lines.map((line) => {
    const cr = line.endsWith('\r') ? '\r' : ''
    const bare = cr ? line.slice(0, -1) : line
    const m = linkLine.exec(bare)
    if (!m) return line
    let target = m[3].trim()
    if (target.startsWith('<') && target.endsWith('>')) target = target.slice(1, -1)
    if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('#')) return line
    let local = target.split('#')[0].split('?')[0]
    try { local = decodeURIComponent(local) } catch { /* keep original */ }
    if (!local.toLowerCase().endsWith('.md')) return line
    const abs = path.resolve(baseDir, local)
    let cls
    try { cls = classifyMemoryImportance(abs, state, now) } catch { return line }
    if (cls !== 'faded') return line
    return `${m[1]}${fuzzyTitle(m[2])}${cr}`
  })
  return out.join('\n')
}

/** Add the one-line explanation of faded title cues after the index heading. */
function addFadedNote(text) {
  if (text.includes(FADED_INDEX_NOTE)) return text
  const lines = text.split('\n')
  const heading = lines.findIndex((line) => /^#\s/.test(line))
  if (heading >= 0) {
    lines.splice(heading + 1, 0, '', FADED_INDEX_NOTE)
    return lines.join('\n')
  }
  return `${FADED_INDEX_NOTE}\n\n${text}`
}

/**
 * Produce the decayed, gist-only view passed to renderMemoryContext.
 * - Roots that contain a loaded `MEMORY.md` are "index-style": their index is
 *   compacted according to each entry's Ebbinghaus stage, and the other root
 *   files are gist-only detail bodies that stay on disk (read via memory_read).
 * - A root without `MEMORY.md` keeps the legacy behaviour: none of its files
 *   are dropped or decayed, so ordinary memory stores are not broken by the
 *   index-style optimisation.
 * - Explicitly listed custom `consumption.files` are always kept verbatim.
 * - On-disk files and MEMORY.md stay untouched.
 */
export function applyMemoryDecay(readable, state, now = Date.now(), options = {}) {
  if (!Array.isArray(readable)) return readable
  const norm = (p) => {
    const resolved = path.resolve(String(p))
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved
  }
  const indexDirs = new Set()
  for (const file of readable) {
    if (path.basename(file.path) === 'MEMORY.md') indexDirs.add(norm(path.dirname(file.path)))
  }
  const preserve = new Set((options.preservePaths ?? []).map(norm))
  const out = []
  for (const file of readable) {
    const absolute = norm(file.path)
    if (preserve.has(absolute)) {
      out.push(file)
      continue
    }
    // Not an index-style root: leave it to the legacy renderer untouched.
    if (!indexDirs.has(norm(path.dirname(file.path)))) {
      out.push(file)
      continue
    }
    if (path.basename(file.path) === 'MEMORY.md') {
      const compacted = compactIndexByDecay(file.text, file.path, state, now)
      const text = compacted === file.text ? compacted : addFadedNote(compacted)
      // The reader's file.hash was taken from the full on-disk text. Drop it on
      // a changed view so memoryDelta() re-hashes the shortened text (otherwise
      // a first delta would report only removed detail files and no index edit).
      out.push({ ...file, text, hash: text === file.text ? file.hash : undefined })
      continue
    }
    // Inside an index-style root, full text is the notebook page, not the
    // working-memory gist. Recall it through memory_read.
    continue
  }
  return out
}
