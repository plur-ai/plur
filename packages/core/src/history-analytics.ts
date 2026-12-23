import * as fs from 'fs'
import { join } from 'path'
import { createHash } from 'crypto'
import { extensionNameProblem } from './extensions/names.js'
import type { ExtensionActivity } from './extensions/types.js'
import { listHistoryMonths, readHistory } from './history-read.js'
import type { HistoryEvent } from './history-core.js'

/**
 * Injection provenance, cross-process dedup, co-injection analytics, and
 * extension-activity summaries (split from history.ts).
 */

const _PROC_SALT = (process.pid % 1296).toString(36).padStart(2, '0')
let _injSeq = 0

// --- Injection provenance ---
// Feeds the co-fire edge pipeline and temporal-replay self-labeling:
//   co_injection      — one per inject/session-start with >=1 engram; engram_id
//                       is the INJ-... id; data holds ids only, never statements.
//   injection_outcome — one per positive/negative feedback on an injected
//                       engram, linked by { injection_id, signal }. "Ignored"
//                       is the absence of an outcome; none is ever synthesised.

/**
 * Generate a globally-unique injection ID for co_injection events.
 * Cross-process uniqueness via PID salt; intra-process via monotonic counter.
 * Format: INJ-<ts>-<2-char-pid-salt><4-char-counter>
 */
export function generateInjectionId(): string {
  return `INJ-${Date.now()}-${_PROC_SALT}${(_injSeq++).toString(36).padStart(4, '0')}`
}

/**
 * What each extension did, added up from the `extension_activity` events: in
 * the last `days`, or in one session. Undefined when there is nothing to say.
 * Names and numbers only, each checked, so a crafted line adds no text.
 */
export function readExtensionActivity(root: string, opts: { now: Date; days?: number; session_id?: string }): Record<string, ExtensionActivity> | undefined {
  const since = opts.days && opts.days > 0 ? opts.now.getTime() - opts.days * 86_400_000 : -Infinity
  const totals = new Map<string, ExtensionActivity>()
  for (const month of listHistoryMonths(root)) {
    for (const event of readHistory(root, month)) {
      if (event.event !== 'extension_activity' || !(Date.parse(event.timestamp) >= since)) continue
      if (opts.session_id !== undefined && event.data.session_id !== opts.session_id) continue
      const name = event.data.extension_id
      if (extensionNameProblem(name) !== null) continue
      let t = totals.get(name as string)
      if (!t) totals.set(name as string, t = { refused: 0, held: 0, sent_for_review: 0, withheld: 0, added: 0, reordered: 0, failed: 0, saved: 0, changed: 0, ran: 0 })
      for (const key of Object.keys(t) as Array<keyof ExtensionActivity>) {
        const n = event.data[key]
        if (typeof n === 'number' && Number.isSafeInteger(n) && n > 0) t[key] += n
      }
    }
  }
  return totals.size ? Object.fromEntries([...totals].sort(([a], [b]) => a < b ? -1 : 1)) : undefined
}

/** Does this look like an id {@link generateInjectionId} made? */
export function isInjectionId(id: string): boolean {
  return /^INJ-[A-Za-z0-9-]{1,64}$/.test(id)
}

/**
 * The memories an injection or a recorded recall gave, by its id; null when
 * the recent history does not name it (a recall outside a session leaves no
 * record).
 */
export function injectionMemories(root: string, injectionId: string, now: Date, maxMonths = 2): string[] | null {
  const allowed = new Set(Array.from({ length: maxMonths }, (_, i) =>
    new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1)).toISOString().slice(0, 7)))
  for (const month of listHistoryMonths(root).filter(m => allowed.has(m)).reverse()) {
    for (const event of readHistory(root, month)) {
      const named = event.event === 'co_injection' ? event.engram_id : event.event === 'recall_returned' ? event.data.injection_id : undefined
      if (named === injectionId) return Array.isArray(event.data.ids) ? event.data.ids.filter((x): x is string => typeof x === 'string') : []
    }
  }
  return null
}

/**
 * Compact, stable hash of the injection query context. Case- and
 * whitespace-insensitive so retries of the same task hash identically.
 */
export function computeQueryHash(task: string): string {
  const normalized = task.toLowerCase().replace(/\s+/g, ' ').trim()
  return createHash('sha256').update(normalized).digest('hex').slice(0, 16)
}

/**
 * Cross-process dedup for co_injection events, checked against the shared
 * history file (hook processes cannot see each other's memory).
 * Key: query_hash + sorted engram ids + source + session. Window: 5 seconds,
 * reading only the tail of the current (and previous) month file.
 */
export function isRecentDuplicateInjection(
  root: string,
  queryHash: string,
  engramIds: string[],
  windowMs = 5_000,
  source?: string,
  sessionId?: string,
  now: number = Date.now(),
): boolean {

  /**
   * Read the tail of one month file.
   *
   * The window is sized for the WHOLE log, not for co_injection events alone:
   * the file interleaves every event type, and injections with many long ids
   * can be large. 64 KB is a heuristic, not a guarantee.
   */
  const TAIL_BYTES = 65_536
  const readTail = (filePath: string): string | null => {
    try {
      if (!fs.existsSync(filePath)) return null
      const stat = fs.statSync(filePath)
      if (stat.size === 0) return null
      if (stat.size <= TAIL_BYTES) return fs.readFileSync(filePath, 'utf8')
      const buf = Buffer.alloc(TAIL_BYTES)
      const fd = fs.openSync(filePath, 'r')
      try {
        fs.readSync(fd, buf, 0, TAIL_BYTES, stat.size - TAIL_BYTES)
      } finally {
        fs.closeSync(fd)
      }
      const text = buf.toString('utf8')
      // Drop the first partial line — the window began mid-record.
      const firstNewline = text.indexOf('\n')
      return firstNewline >= 0 ? text.slice(firstNewline + 1) : text
    } catch {
      return null // unreadable → not a duplicate (fail-open)
    }
  }

  // Both the current month and the previous one, when the window straddles the
  // rollover: a duplicate pair across midnight on the 1st lands in two files.
  const monthOf = (t: number): string => new Date(t).toISOString().slice(0, 7)
  const months = [...new Set([monthOf(now - windowMs), monthOf(now)])]
  const tails = months
    .map(m => readTail(join(root, 'history', `${m}.jsonl`)))
    .filter((t): t is string => t !== null)
  if (tails.length === 0) return false
  const tail = tails.join('\n')

  const sortedIds = [...engramIds].sort().join(',')
  const lines = tail.split('\n').filter(l => l.trim().length > 0)

  for (const line of lines) {
    let ev: HistoryEvent
    try { ev = JSON.parse(line) as HistoryEvent } catch { continue }
    if (ev.event !== 'co_injection') continue

    // A malformed timestamp yields NaN, and `now - NaN > windowMs` is FALSE,
    // so without this check the event would count as inside the window forever
    // and could suppress real records. This function may let a duplicate
    // through; it must not drop a real record. A future timestamp (clock skew)
    // is likewise unusable.
    const evTime = new Date(ev.timestamp).getTime()
    if (!Number.isFinite(evTime)) continue
    const age = now - evTime
    if (age < 0 || age > windowMs) continue

    const evHash = ev.data.query_hash as string | undefined
    if (evHash !== queryHash) continue

    const evIds = ev.data.ids as string[] | undefined
    if (!Array.isArray(evIds)) continue
    if ([...evIds].sort().join(',') !== sortedIds) continue
    // Normalise BOTH sides: the write path defaults source to 'inject', so an
    // absent caller source must compare as 'inject' too, not skip the check.
    const evSource = (ev.data.source as string | undefined) ?? 'inject'
    if (evSource !== (source ?? 'inject')) continue
    // Session is part of the key: the duplicate being suppressed is ONE
    // session's hooks firing twice from separate processes. Two different
    // sessions injecting the same engrams are two real injections, and
    // `plur receipt` counts each as engram-session evidence.
    const evSession = ev.data.session_id as string | undefined
    if (evSession !== sessionId) continue
    return true
  }

  return false
}

/**
 * Find the most recent co_injection event that included the given engram.
 * Scans the newest `maxMonths` history files only (bounded read) — feedback
 * on injections older than that is not attributable to a specific injection.
 * Returns null when no recent co_injection contains the engram.
 */
export function findLatestInjectionFor(
  root: string,
  engramId: string,
  maxMonths = 2,
  now: Date = new Date(),
): { injection_id: string; timestamp: string } | null {
  // Time-based window: the maxMonths calendar months ending at the current
  // month. A sparse store's newest files can be arbitrarily old — linking
  // feedback to an injection from years ago would be a false label.
  const allowed = new Set<string>()
  for (let i = 0; i < maxMonths; i++) {
    const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1))
    allowed.add(d.toISOString().slice(0, 7))
  }
  const months = listHistoryMonths(root).filter(m => allowed.has(m)).reverse()
  for (const month of months) {
    let latest: HistoryEvent | null = null
    for (const event of readHistory(root, month)) {
      if (event.event !== 'co_injection') continue
      const ids = event.data.ids
      if (!Array.isArray(ids) || !ids.includes(engramId)) continue
      if (!latest || event.timestamp > latest.timestamp) latest = event
    }
    if (latest) return { injection_id: latest.engram_id, timestamp: latest.timestamp }
  }
  return null
}

/**
 * Which surface asked for an injection. `'recall'` is deliberately absent:
 * plur_recall / plur_recall_hybrid do not route through _formatInjection and
 * therefore emit no co_injection event at all.
 */
export type InjectionSource = 'session_start' | 'inject' | 'hook' | 'unknown'

const INJECTION_SOURCES: ReadonlySet<string> = new Set([
  'session_start', 'inject', 'hook', 'unknown',
])

// Strict ISO-8601 as produced by Date.prototype.toISOString (the only shape a
// co_injection timestamp legitimately takes). Used instead of a bare Date.parse
// check, which accepts control characters inside a date and returns non-NaN.
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/

/**
 * Payload of a `co_injection` event. `tokens_used` and `source` are absent on
 * older events, so both are optional and every reader must tolerate their
 * absence.
 */
export interface CoInjectionData {
  ids: string[]
  query_hash: string
  tokens_used?: number
  source?: InjectionSource
  scope?: string
  session_id?: string
  /** True when the injection counter was skipped for lack of time before the bookkeeping deadline. */
  counter_skipped?: boolean
}

export interface CoInjectionEvent {
  injection_id: string
  timestamp: string
  data: CoInjectionData
}

export interface CoInjectionReadResult {
  events: CoInjectionEvent[]
  /**
   * Count of co_injection events that were unusable or had to be cleaned:
   * a malformed payload (no ids array / no query_hash / unparseable timestamp),
   * dropped entirely, OR a kept event that had non-string ids stripped out.
   * Corrupt-JSON lines are dropped upstream in readHistory and are NOT counted
   * here. A diagnostic signal only — not currently surfaced in the receipt.
   */
  skipped: number
}

/**
 * Read every co_injection event across all history months, oldest first.
 *
 * Defensive by design: this feeds a read-only report that must degrade to
 * "no data" rather than throw. Unknown `source` values are coerced to
 * 'unknown' so they can never become arbitrary keys in a caller's tally, and
 * non-string ids are dropped so they can never reach a renderer.
 */
export function readCoInjections(root: string, months?: string[]): CoInjectionReadResult {
  const events: CoInjectionEvent[] = []
  let skipped = 0
  const wanted = months ? new Set(months) : null

  for (const month of listHistoryMonths(root)) {
    if (wanted && !wanted.has(month)) continue
    for (const event of readHistory(root, month)) {
      if (event.event !== 'co_injection') continue
      const raw = event.data as Partial<CoInjectionData>
      if (!Array.isArray(raw.ids) || typeof raw.query_hash !== 'string') { skipped++; continue }
      // Strict ISO-8601 only. Date.parse is lenient (accepts control chars in a
      // date, returns non-NaN); the timestamp is later sliced into the rendered
      // window dates, so a crafted line must not pass. co_injection timestamps
      // are always toISOString().
      if (typeof event.timestamp !== 'string' || !ISO_TIMESTAMP.test(event.timestamp)) { skipped++; continue }

      const ids = raw.ids.filter((id): id is string => typeof id === 'string' && id.length > 0)
      if (ids.length !== raw.ids.length) skipped++

      const data: CoInjectionData = { ids, query_hash: raw.query_hash }
      if (typeof raw.tokens_used === 'number' && Number.isFinite(raw.tokens_used)) {
        data.tokens_used = raw.tokens_used
      }
      if (raw.source !== undefined) {
        data.source = INJECTION_SOURCES.has(raw.source) ? raw.source : 'unknown'
      }
      if (typeof raw.scope === 'string') data.scope = raw.scope
      if (typeof raw.session_id === 'string') data.session_id = raw.session_id
      if (raw.counter_skipped === true) data.counter_skipped = true

      events.push({ injection_id: event.engram_id, timestamp: event.timestamp, data })
    }
  }
  events.sort((a, b) => a.timestamp.localeCompare(b.timestamp))
  return { events, skipped }
}

export interface InjectionEventCounts {
  co_injection: number
  injection_outcome: number
  outcome_positive: number
  outcome_negative: number
}

/**
 * Count injection-provenance events across all history months. Feeds the
 * volume gate in plur_status — training on injection outcomes is gated on
 * having enough labels.
 */
export function countInjectionEvents(root: string): InjectionEventCounts {
  const counts: InjectionEventCounts = {
    co_injection: 0,
    injection_outcome: 0,
    outcome_positive: 0,
    outcome_negative: 0,
  }
  for (const month of listHistoryMonths(root)) {
    for (const event of readHistory(root, month)) {
      if (event.event === 'co_injection') {
        counts.co_injection++
      } else if (event.event === 'injection_outcome') {
        counts.injection_outcome++
        if (event.data.signal === 'positive') counts.outcome_positive++
        else if (event.data.signal === 'negative') counts.outcome_negative++
      }
    }
  }
  return counts
}
