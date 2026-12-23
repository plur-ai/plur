import * as fs from 'fs'
import { join } from 'path'
import type { HistoryEvent } from './history-core.js'

/**
 * Read history events from a specific month's JSONL file.
 * Returns empty array if file doesn't exist.
 */
export function readHistory(root: string, yearMonth: string): HistoryEvent[] {
  const filePath = join(root, 'history', `${yearMonth}.jsonl`)
  if (!fs.existsSync(filePath)) return []

  const content = fs.readFileSync(filePath, 'utf8')
  const lines = content.split('\n').filter(l => l.trim().length > 0)
  const events: HistoryEvent[] = []
  for (const line of lines) {
    try {
      events.push(JSON.parse(line) as HistoryEvent)
    } catch {
      // Skip malformed lines
    }
  }
  return events
}

/**
 * Ids this store has ever MINTED with one of `prefixes`, from the append-only
 * log, so `generateEngramId` never reuses an id freed by `compact()` (shared
 * ids would merge history, backups, edges and remote rows).
 * Under-reporting is safe (it only lowers the floor). Reads only the current
 * month and never throws; an unreadable log degrades to corpus-only allocation.
 */
export function mintedIdsWithPrefix(root: string, yearMonth: string, prefixes: string[]): string[] {
  try {
    const out: string[] = []
    for (const ev of readHistory(root, yearMonth)) {
      if (ev.event !== 'engram_created') continue
      const id = ev.engram_id
      if (typeof id === 'string' && prefixes.some(p => id.startsWith(p))) out.push(id)
    }
    return out
  } catch {
    return []
  }
}

/**
 * How many events carry no hash although an earlier event in the log does.
 * - Chaining PLUR always writes a hash, so these come from an older PLUR
 *   writing to the same store, or from an edit that deleted the hashes.
 * - A line that will not parse is skipped: `plur verify` refuses on it itself.
 */
export function countUnchainedAfterChain(root: string): number {
  let chained = false
  let count = 0
  for (const month of listHistoryMonths(root)) {
    let text: string
    try { text = fs.readFileSync(join(root, 'history', `${month}.jsonl`), 'utf8') } catch { continue }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      let ev: { hash?: unknown } | null
      try { ev = JSON.parse(line) } catch { continue }
      if (ev === null || typeof ev !== 'object') continue
      if (ev.hash === undefined) { if (chained) count++ } else chained = true
    }
  }
  return count
}

/** List all available history months (YYYY-MM format). */
export function listHistoryMonths(root: string): string[] {
  const historyDir = join(root, 'history')
  if (!fs.existsSync(historyDir)) return []
  return fs.readdirSync(historyDir)
    .filter(f => f.endsWith('.jsonl'))
    .map(f => f.replace('.jsonl', ''))
    .sort()
}

/**
 * Read all history events for a specific engram, across all months.
 * Returns events sorted chronologically.
 */
export function readHistoryForEngram(root: string, engramId: string | ReadonlySet<string>): HistoryEvent[] {
  const wanted = typeof engramId === 'string' ? new Set([engramId]) : engramId
  const months = listHistoryMonths(root)
  const events: HistoryEvent[] = []
  for (const month of months) {
    const monthEvents = readHistory(root, month)
    for (const event of monthEvents) {
      if (wanted.has(event.engram_id)) {
        events.push(event)
      }
    }
  }
  return events
}

/**
 * Event fields that hold a memory's words (or a failure report about them).
 * Since 0.25 only a failure report and an evolved procedure write any; the
 * others are in older logs, which stay as they are.
 */
const HISTORY_TEXT_FIELDS = ['statement', 'new_statement', 'old_statement', 'incoming_preview', 'failure_context'] as const

/** Other memories an event's text can quote: the replacement, and the other side of a contradiction. */
export function historyQuotes(event: HistoryEvent): string[] {
  return [event.data?.superseded_by, event.data?.engram_b].filter((id): id is string => typeof id === 'string')
}

/**
 * Events as they may be shown: the words of a forgotten memory are left out and
 * the event says so (`text_withheld`). What happened, when and why stays. A
 * near-duplicate event quotes a memory it does not name, so its text is left
 * out in every case. The log on disk is unchanged; the hash on a shortened
 * event is the stored event's.
 */
export function withoutForgottenText(events: readonly HistoryEvent[], forgotten: ReadonlySet<string>): HistoryEvent[] {
  return events.map(event => {
    const own = forgotten.has(event.engram_id)
    const quoted = historyQuotes(event).some(id => forgotten.has(id))
    const drop = new Set<string>(own ? HISTORY_TEXT_FIELDS : [])
    if (quoted) drop.add('new_statement')
    if (event.event === 'dedup_near_duplicate') drop.add('statement')
    // The judge's reason can quote either side.
    if (event.event === 'contradiction_detected' && (own || quoted)) drop.add('reason')
    const kept = Object.entries(event.data ?? {}).filter(([k]) => !drop.has(k))
    if (kept.length === Object.keys(event.data ?? {}).length) return event
    return { ...event, data: { ...Object.fromEntries(kept), text_withheld: true } }
  })
}

/**
 * Every `engram_rekeyed` rename already in the log, as `from\0to` keys — ONE
 * pass over all months, for any number of renames. Lines that cannot be a
 * rekey are skipped before JSON.parse.
 */
export function readRekeyedPairs(root: string): Set<string> {
  const out = new Set<string>()
  const historyDir = join(root, 'history')
  for (const month of listHistoryMonths(root)) {
    let content: string
    try { content = fs.readFileSync(join(historyDir, `${month}.jsonl`), 'utf8') } catch { continue }
    if (!content.includes('engram_rekeyed')) continue
    for (const line of content.split('\n')) {
      if (!line.includes('engram_rekeyed')) continue
      try {
        const ev = JSON.parse(line) as HistoryEvent
        const from = (ev.data as { from?: unknown } | undefined)?.from
        if (ev.event === 'engram_rekeyed' && typeof from === 'string') out.add(`${from}\0${ev.engram_id}`)
      } catch { /* malformed line: skip, as readHistory does */ }
    }
  }
  return out
}
