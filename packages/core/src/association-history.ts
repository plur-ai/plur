import { listHistoryMonths, readHistory } from './history-read.js'

/**
 * How co-access links developed, read back from the `associations_changed`
 * events a recall leaves. Ids and strengths only.
 * Links that changed before these events existed have no earlier points: their
 * first point carries the strength they had before it in `was`.
 */

/** One link a recall changed: source id, target id, strength before (null for a new link), strength after. */
export type AssociationChange = [source: string, target: string, was: number | null, strength: number]

export interface AssociationPoint {
  /** ISO timestamp of the recall. */
  at: string
  /** Strength before this change; null when the recall created the link. */
  was: number | null
  strength: number
}

/** One direction of a link. Both engrams hold their own side, and the two can differ. */
export interface AssociationSeries {
  source: string
  target: string
  points: AssociationPoint[]
}

/** A strength as recorded: steps of 0.05 without the floating-point tail. */
export const roundStrength = (n: number): number => Math.round(n * 1e4) / 1e4

const isStrength = (v: unknown): v is number => typeof v === 'number' && v >= 0 && v <= 1

function isChange(v: unknown): v is AssociationChange {
  return Array.isArray(v) && v.length === 4 && typeof v[0] === 'string' && typeof v[1] === 'string'
    && (v[2] === null || isStrength(v[2])) && isStrength(v[3])
}

/** Every recorded link, one series per direction, each in time order. Unusable events and links are skipped. */
export function readAssociationHistory(root: string): AssociationSeries[] {
  const byLink = new Map<string, AssociationSeries>()
  for (const month of listHistoryMonths(root)) {
    for (const event of readHistory(root, month)) {
      if (event?.event !== 'associations_changed' || !Number.isFinite(Date.parse(event.timestamp))) continue
      const links = event.data?.links
      if (!Array.isArray(links)) continue
      for (const link of links) {
        if (!isChange(link)) continue
        const [source, target, was, strength] = link
        const key = `${source}\0${target}`
        let series = byLink.get(key)
        if (!series) byLink.set(key, series = { source, target, points: [] })
        series.points.push({ at: event.timestamp, was, strength })
      }
    }
  }
  const out = [...byLink.values()]
  // Writers stamp before they take the log's lock, so two neighbours can be out of order.
  for (const s of out) s.points.sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
  return out
}
