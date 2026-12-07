import type { Engram } from './schemas/engram.js'
import { givenRatings } from './feedback.js'
import { confidenceDecay, daysSince, decayedStrength } from './decay.js'

/** What an automatic rating counts for, against 1 for a rating someone gave. */
export const AUTO_RATING_WEIGHT = 0.5

/**
 * The smallest score range ratings are measured against, as a share of the
 * best score. Two matches a hair apart are near-equal, and the gap between
 * them alone would be too small a range for any rating to matter.
 */
export const MIN_RANGE_SHARE = 0.1

/** Equal up to rounding: the same sum added in another order is not a better match. */
const SAME = 1e-9

/**
 * The multiplier feedback puts on a ranking score: up to ×1.3 for net
 * positive feedback (+0.05 each), down to ×0.5 for net negative (−0.1 each).
 * Counts every rating in full; {@link feedbackShare} is what rankings use.
 */
export function feedbackFactor(engram: Pick<Engram, 'feedback_signals'>): number {
  const fb = engram.feedback_signals
  if (!fb) return 1
  const net = fb.positive - fb.negative
  if (net > 0) return 1 + Math.min(net * 0.05, 0.3)
  if (net < 0) return Math.max(1 + net * 0.1, 0.5)
  return 1
}

/**
 * How far ratings move a memory, as a share of the score range: +0.05 for each
 * net helpful rating up to +0.3, −0.1 for each net unhelpful one down to −0.5.
 * An automatic rating counts half. The default cap of an extension's `rank`
 * hook is the same 0.5, so neither puts the weakest match above the strongest.
 */
export function feedbackShare(engram: Pick<Engram, 'feedback_signals'>): number {
  const fb = engram.feedback_signals
  if (!fb) return 0
  if (!fb.auto) return feedbackFactor(engram) - 1
  const given = givenRatings(fb)
  return feedbackFactor({
    feedback_signals: {
      positive: given.positive + AUTO_RATING_WEIGHT * (fb.auto.positive ?? 0),
      negative: given.negative + AUTO_RATING_WEIGHT * (fb.auto.negative ?? 0),
      neutral: 0,
    },
  }) - 1
}

/**
 * The score of each place in a finished ranking. The search's own scores when
 * they still describe the order; when a later stage (intent routing, the
 * reranker) changed it, a score by place, 1 / (60 + place), where neighbours
 * the search scored equal share a place.
 */
export function scoresInOrder(ids: readonly string[], scores?: ReadonlyMap<string, number>): number[] {
  const own = ids.map(id => scores?.get(id))
  const close = (a: number, b: number): boolean => Math.abs(a - b) <= SAME * Math.max(1, Math.abs(a), Math.abs(b))
  if (own.every((s, i): s is number => s !== undefined && (i === 0 || s <= own[i - 1]! || close(s, own[i - 1]!)))) {
    return own.map((s, i) => i > 0 && close(s!, own[i - 1]!) ? own[i - 1]! : s!)
  }
  let place = 0
  return ids.map((_, i) => {
    if (i > 0 && (own[i] === undefined || own[i - 1] === undefined || !close(own[i]!, own[i - 1]!))) place = i
    return 1 / (60 + place + 1)
  })
}

/**
 * The first adjustment of every ranking: ratings move an item by
 * {@link feedbackShare} of the list's score range. Equal matches are ordered
 * by their ratings; the weakest match never passes the strongest. With no rating on
 * any item the order is returned unchanged (same array).
 */
export function applyFeedbackOrder<T>(ranked: T[], engramOf: (item: T) => Pick<Engram, 'feedback_signals' | 'id'>, scores?: ReadonlyMap<string, number>, onScores?: (adjusted: Map<string, number>) => void): T[] {
  const shares = ranked.map(r => feedbackShare(engramOf(r)))
  if (ranked.length < 2 || shares.every(s => s === 0)) return ranked
  const base = scoresInOrder(ranked.map(r => engramOf(r).id), scores)
  const high = base[0]
  const range = Math.max(high - base[base.length - 1], MIN_RANGE_SHARE * Math.abs(high)) || 1
  const key = base.map((s, i) => s + shares[i] * range)
  onScores?.(new Map(ranked.map((r, i) => [engramOf(r).id, key[i]])))
  return ranked.map((_, i) => i).sort((a, b) => (key[b] - key[a]) || (a - b)).map(i => ranked[i])
}

/**
 * A memory's strength after fading, as the legacy scorer computes it: a pack
 * row or a locked memory keeps its stored strength; any other fades with
 * disuse, plus the confidence decay for memories without recent positive
 * feedback.
 * @param now the instant disuse is measured to; the present moment when absent.
 */
export function fadedStrength(engram: Engram, now?: Date): number {
  const isPack = (engram as { _pack?: string })._pack !== undefined
  const locked = (engram as { commitment?: string }).commitment === 'locked'
  const stored = engram.activation?.retrieval_strength ?? 1
  let rs = isPack || locked ? stored : decayedStrength(stored, daysSince(engram.activation?.last_accessed ?? '', now))
  if (!isPack) {
    const lastPositive = givenRatings(engram.feedback_signals).positive > 0 ? engram.activation?.last_accessed ?? null : null
    rs = confidenceDecay(rs, lastPositive, (engram as { commitment?: string }).commitment as never, undefined, now)
  }
  return rs
}

