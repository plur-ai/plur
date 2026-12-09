import type { ExtensionActivity } from './extensions/types.js'
import type { CoInjectionEvent } from './history.js'

export interface ReceiptInput {
  /** Engram IDs in the user's own store (personal + team, excluding packs). */
  ownEngramIds: string[]
  /** Engram IDs available from installed packs. */
  packEngramIds: string[]
  /** All co_injection events, any order. */
  events: CoInjectionEvent[]
  /** Injected for determinism in tests; the "present" for windowing and skew. */
  now: Date
  /** Restrict to the last N days. Omit / 0 / NaN → all recorded history. */
  days?: number
  /** Remote/team ID prefixes (e.g. `ENG-DF-`) counted as `external` so team engrams are never reported as retired. */
  externalIdPrefixes?: string[]
  /** Optional local id → statement map for sanitized top-entry snippets (remote-store statements are never added). */
  statements?: Record<string, string>
}

export interface ReceiptTopEntry {
  id: string
  count: number
  retired: boolean
  /** Short snippet of the engram's statement, when the caller supplies a lookup. */
  statement?: string
}

export interface Receipt {
  window: {
    /** Earliest and latest retrieval actually counted (in-window), YYYY-MM-DD. */
    from: string
    to: string
    /** The requested lookback in days, or null for all-time. */
    requested_days: number | null
    /** True when a days filter narrowed the counts below all recorded history. */
    windowed: boolean
    sessions: number
  }
  stored: { own: number; pack: number; total: number }
  retrieved: {
    engrams: number
    activation_rate: number
    retrievals: number
    /** Distinct (engram, session) pairs over local stored engrams (`taught_pairs + pack_pairs`). */
    engram_session_pairs: number
    taught_pairs: number
    pack_pairs: number
  }
  /** Reuse over engrams that are BOTH retrieved and still stored. */
  reuse: { median: number; mean: number; max: number; top: ReceiptTopEntry[] }
  dormant: {
    never_retrieved: number
    /** Retrieved, not in the local store, not from a known team store → genuinely gone. */
    unavailable_but_retrieved: number
  }
  /** Retrieved engrams that belong to a team store this local receipt excludes. */
  external_retrieved: number
  sources: Record<string, number>
  coverage: {
    source: 'co_injection' | 'none'
    /** Earliest logged retrieval date (all-time) so windowed counts are never misread as lifetime, or null. */
    complete_from: string | null
    session_id_coverage: number
  }
  /** Events dropped for a timestamp after `now` (clock skew). */
  skipped_future: number
  /** What each extension did, as counts; for one session when the receipt was asked for one. Absent when none did anything. */
  extensions?: Record<string, ExtensionActivity>
}

const DAY_MS = 86_400_000
const SNIPPET_MAX = 71

// Strict ISO-8601 (`toISOString()` shape); avoids lenient `Date.parse` accepting control chars.
const ISO_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/

// Recognized injection sources; unknown values coerce to `'unknown'` so hostile keys never enter `sources`.
const KNOWN_SOURCES = new Set<string>(['session_start', 'inject', 'hook', 'unknown'])

// Strip C0/C1 control and Unicode format chars (keeping ZWJ/ZWNJ) to block terminal/MCP spoofing from untrusted packs.
// eslint-disable-next-line no-control-regex
const HOSTILE_CHARS = /[\p{Cc}\p{Cf}]/gu
const KEEP_FORMAT = new Set(['\u200c', '\u200d']) // ZWNJ, ZWJ

/** Replace hostile control/format chars with a space, keeping ZWJ/ZWNJ. */
function stripHostile(text: string): string {
  return text.replace(HOSTILE_CHARS, ch => (KEEP_FORMAT.has(ch) ? ch : ' '))
}

/** Sanitize any receipt display string (statement or id) against control/format-char spoofing. */
function sanitizeDisplay(text: string): string {
  return stripHostile(text).replace(/\s+/g, ' ').trim()
}

/** Control-char-free single-line snippet truncated by code points (never mid-surrogate). */
function sanitizeSnippet(text: string): string {
  const clean = sanitizeDisplay(text)
  const cp = Array.from(clean)
  return cp.length > SNIPPET_MAX ? cp.slice(0, SNIPPET_MAX).join('') + '…' : clean
}

function median(sortedAsc: number[]): number {
  if (sortedAsc.length === 0) return 0
  const mid = Math.floor(sortedAsc.length / 2)
  return sortedAsc.length % 2 === 0
    ? (sortedAsc[mid - 1] + sortedAsc[mid]) / 2
    : sortedAsc[mid]
}

/** Locale-independent ascending string compare (localeCompare is ICU-dependent). */
function cmpId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/** Build a memory receipt from counted `co_injection` events only (no estimates or counterfactuals). */
export function computeReceipt(input: ReceiptInput): Receipt {
  const { ownEngramIds, packEngramIds, events, now } = input
  const nowMs = now.getTime()

  const own = new Set(ownEngramIds)
  // Partition: an id in both own and pack counts as own, so own + pack === total.
  const packOnly = new Set([...packEngramIds].filter(id => !own.has(id)))
  const stored = new Set([...own, ...packOnly])

  // Drop non-ISO-8601 and future (clock-skewed) events; co_injection timestamps are always `toISOString()`.
  let skippedFuture = 0
  const sane = events.filter(e => {
    if (typeof e.timestamp !== 'string' || !ISO_TS.test(e.timestamp)) return false
    const t = Date.parse(e.timestamp)
    if (Number.isNaN(t)) return false
    if (t > nowMs) { skippedFuture++; return false }
    return true
  })

  // All-time coverage floor: earliest logged retrieval regardless of window.
  let earliestAll: string | null = null
  for (const e of sane) {
    if (earliestAll === null || e.timestamp < earliestAll) earliestAll = e.timestamp
  }

  const days = Number.isFinite(input.days) && (input.days ?? 0) > 0 ? input.days! : null
  const cutoff = days === null ? null : nowMs - days * DAY_MS
  const inWindow = cutoff === null ? sane : sane.filter(e => Date.parse(e.timestamp) >= cutoff)

  const retrievalCount = new Map<string, number>()
  const engramSessions = new Map<string, Set<string>>()
  const sessions = new Set<string>()
  const sources: Record<string, number> = {}
  let withSessionId = 0
  let earliestWin: string | null = null
  let latestWin: string | null = null

  for (const [i, e] of inWindow.entries()) {
    const rawSrc = e.data.source ?? 'unknown'
    const src = KNOWN_SOURCES.has(rawSrc) ? rawSrc : 'unknown'
    sources[src] = (sources[src] ?? 0) + 1

    // Events without a session_id count as distinct anonymous sessions (`session_id_coverage` reports coverage).
    const sid = e.data.session_id ?? `__anon_${i}__`
    if (e.data.session_id) withSessionId++
    sessions.add(sid)

    if (earliestWin === null || e.timestamp < earliestWin) earliestWin = e.timestamp
    if (latestWin === null || e.timestamp > latestWin) latestWin = e.timestamp

    for (const id of e.data.ids) {
      retrievalCount.set(id, (retrievalCount.get(id) ?? 0) + 1)
      let s = engramSessions.get(id)
      if (!s) { s = new Set(); engramSessions.set(id, s) }
      s.add(sid)
    }
  }

  const externalPrefixes = input.externalIdPrefixes ?? []
  const isExternal = (id: string) => externalPrefixes.some(p => id.startsWith(p))

  const retrievedIds = [...retrievalCount.keys()]
  const liveRetrieved = retrievedIds.filter(id => stored.has(id))
  const externalRetrieved = retrievedIds.filter(id => !stored.has(id) && isExternal(id))
  const trulyGone = retrievedIds.filter(id => !stored.has(id) && !isExternal(id))
  const liveCounts = liveRetrieved.map(id => retrievalCount.get(id)!).sort((a, b) => a - b)

  // Split (engram, session) pairs by provenance so the headline can name what
  // the user TAUGHT without silently folding in installed-pack memories.
  const pairsFor = (id: string) => engramSessions.get(id)?.size ?? 0
  const taughtPairs = liveRetrieved.filter(id => own.has(id)).reduce((n, id) => n + pairsFor(id), 0)
  const packPairs = liveRetrieved.filter(id => packOnly.has(id)).reduce((n, id) => n + pairsFor(id), 0)

  // Top spans stored + retired engrams (excluding external); reuse stats are stored-only so `max` is always an upper bound on live entries.
  const snippet = (id: string): string | undefined => {
    const raw = input.statements?.[id]
    return raw === undefined ? undefined : sanitizeSnippet(raw)
  }
  const top: ReceiptTopEntry[] = [...retrievalCount.entries()]
    .filter(([id]) => !isExternal(id) || stored.has(id))
    .sort((a, b) => b[1] - a[1] || cmpId(a[0], b[0]))
    .slice(0, 10)
    .map(([id, count]) => {
      const entry: ReceiptTopEntry = { id: sanitizeDisplay(id), count, retired: !stored.has(id) }
      const s = snippet(id)
      if (s) entry.statement = s
      return entry
    })

  const toDate = (iso: string | null) => (iso ? iso.slice(0, 10) : null)

  return {
    window: {
      from: toDate(earliestWin) ?? '',
      to: toDate(latestWin) ?? '',
      requested_days: days,
      windowed: days !== null,
      sessions: sessions.size,
    },
    stored: { own: own.size, pack: packOnly.size, total: stored.size },
    retrieved: {
      engrams: liveRetrieved.length,
      activation_rate: stored.size > 0 ? liveRetrieved.length / stored.size : 0,
      retrievals: inWindow.length,
      // Local pairs only, so this equals taught + pack. Retired/external pairs
      // are reported via unavailable_but_retrieved / external_retrieved.
      engram_session_pairs: taughtPairs + packPairs,
      taught_pairs: taughtPairs,
      pack_pairs: packPairs,
    },
    reuse: {
      median: median(liveCounts),
      mean: liveCounts.length > 0 ? liveCounts.reduce((a, b) => a + b, 0) / liveCounts.length : 0,
      max: liveCounts.length > 0 ? liveCounts[liveCounts.length - 1] : 0,
      top,
    },
    dormant: {
      never_retrieved: [...stored].filter(id => !retrievalCount.has(id)).length,
      unavailable_but_retrieved: trulyGone.length,
    },
    external_retrieved: externalRetrieved.length,
    sources,
    coverage: {
      source: inWindow.length > 0 ? 'co_injection' : 'none',
      complete_from: toDate(earliestAll),
      session_id_coverage: inWindow.length > 0 ? withSessionId / inWindow.length : 0,
    },
    skipped_future: skippedFuture,
  }
}
