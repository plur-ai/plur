/**
 * Merging two versions of a list of records (memories, reviews, episodes) that
 * share an earlier one. Pure: nothing here reads or writes a file.
 */
import { freshDuplicateId, sameEngramContent, type IdRename } from './engrams.js'
import { isPlainObject } from './plain-object.js'
import { knownAuthor } from './sync-shared.js'

/** Equality on parsed YAML values, key order ignored. */
export function same(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (a === undefined || b === undefined) return false
  return JSON.stringify(a) === JSON.stringify(b) || sameEngramContent(a, b)
}

/** Keys PLUR keeps for itself: nobody edits them. */
const BOOKKEEPING = /^(_|last_|version$|activation$|structured_data$|attribution$|provenance$)|_(at|hash|id)$/

/** Most private first. A row without a mark is treated as private, but says less than `private` does. */
const MARKS = ['private', undefined, 'template', 'public']

/**
 * Who both sides let read. Nobody in common leaves the author, or this
 * machine's list when no author is known: somebody can read it in every case.
 * A value PLUR does not know is kept, for the version that does.
 */
function narrowerReaders(ours: unknown, theirs: unknown, author: boolean): unknown {
  type R = { mode?: unknown; principals?: unknown; roles?: unknown } | undefined
  const [o, t] = [ours, theirs] as R[]
  const open = (r: R) => r === undefined || r?.mode === 'scope'
  if (!author && o?.mode === 'author') return theirs
  if (!author && t?.mode === 'author') return ours
  if (open(o)) return theirs ?? ours
  if (open(t)) return ours
  if (o?.mode !== 'named') return ours
  if (t?.mode !== 'named') return theirs
  const both = (k: 'principals' | 'roles') => (Array.isArray(o[k]) ? o[k] as unknown[] : []).filter(x => Array.isArray(t[k]) && (t[k] as unknown[]).includes(x))
  const principals = both('principals'), roles = both('roles')
  if (principals.length + roles.length === 0) return author ? { mode: 'author' } : ours
  return { mode: 'named', ...(principals.length > 0 ? { principals } : {}), ...(roles.length > 0 ? { roles } : {}) }
}

/**
 * Three-way merge of one value both devices changed. Unchanged on one side →
 * the other side's change. Changed on both:
 * - `status`: a retirement wins (a forgotten or superseded memory stays so);
 * - `visibility`, `readers`: the more private value;
 * - lists: union, minus what either side removed (a link added on either
 *   device survives);
 * - objects: merged key by key;
 * - numbers: the larger (counters only grow);
 * - anything else: this device's value.
 * `undefined` means the key is absent. `lost` is told of a text that one side
 * wrote and the result does not have; not of times, hashes and bookkeeping.
 */
export function mergeValue(base: unknown, ours: unknown, theirs: unknown, key?: string, author = false, lost?: (field: string, kept: unknown, other: string) => void): unknown {
  if (same(ours, theirs)) return ours
  if (same(ours, base)) return theirs
  if (same(theirs, base)) return ours
  if (key === 'status' && (ours === 'retired' || theirs === 'retired')) return 'retired'
  // A mark PLUR does not know is treated as private, so it is kept.
  if (key === 'visibility') return [ours, theirs].find(v => !MARKS.includes(v as string)) ?? MARKS.find(v => v === ours || v === theirs)
  if (key === 'readers') return narrowerReaders(ours, theirs, author)
  if (Array.isArray(ours) && Array.isArray(theirs)) {
    const b = Array.isArray(base) ? base : []
    const has = (list: unknown[], v: unknown) => list.some(x => same(x, v))
    const removed = (v: unknown) => has(b, v) && (!has(ours, v) || !has(theirs, v))
    const out = ours.filter(v => !removed(v))
    for (const v of theirs) if (!removed(v) && !has(out, v)) out.push(v)
    return out
  }
  if (isPlainObject(ours) && isPlainObject(theirs)) {
    const b = isPlainObject(base) ? base : {}
    const out: Record<string, unknown> = {}
    for (const k of new Set([...Object.keys(ours), ...Object.keys(theirs)])) {
      const v = mergeValue(b[k], ours[k], theirs[k], k, knownAuthor(ours) !== undefined, BOOKKEEPING.test(k) ? undefined : lost)
      if (v !== undefined) out[k] = v
    }
    return out
  }
  if (typeof ours === 'number' && typeof theirs === 'number') return Math.max(ours, theirs)
  const other = ours === undefined ? theirs : theirs ?? ours
  if (typeof other === 'string') lost?.(key ?? '', theirs === undefined ? undefined : ours, other)
  // Removed on one side, changed on the other: the removal was deliberate.
  if (ours === undefined || theirs === undefined) return undefined
  return ours
}

/**
 * Three-way merge of two record lists, matched by `id` (or, for a record
 * without one, by its content). The result follows the remote's order, then
 * this device's additions. A record deleted on either side stays deleted.
 * Records both sides added under one id are merged field by field — for
 * engrams, the caller has already split genuine clashes apart.
 */
export function mergeRecordLists(
  base: unknown[], ours: unknown[], theirs: unknown[],
  mergeOne: (base: unknown, ours: unknown, theirs: unknown) => unknown = mergeValue,
): unknown[] {
  const keyOf = (r: unknown): string => {
    const id = (r as { id?: unknown } | null)?.id
    return typeof id === 'string' ? `id:${id}` : `content:${JSON.stringify(r) ?? ''}`
  }
  const index = (list: unknown[]) => {
    const m = new Map<string, unknown>()
    for (const r of list) {
      const k = keyOf(r)
      // Two different records under one id: both are kept.
      m.set(m.has(k) && !same(m.get(k), r) ? `${k} ${JSON.stringify(r)}` : k, r)
    }
    return m
  }
  const b = index(base), o = index(ours), t = index(theirs)
  const out: unknown[] = []
  const seen = new Set<string>()
  for (const [k, rt] of t) {
    seen.add(k)
    const inBase = b.has(k), inOurs = o.has(k)
    if (inBase && !inOurs) continue // this device deleted it
    if (!inOurs) { out.push(rt); continue }
    const merged = mergeOne(inBase ? b.get(k) : undefined, o.get(k), rt)
    if (merged !== undefined) out.push(merged)
  }
  for (const [k, ro] of o) {
    if (seen.has(k)) continue
    if (b.has(k)) continue // the other device deleted it
    out.push(ro)
  }
  return out
}

/**
 * Sibling records (reviews, episodes, candidates) both sides added under one id with different content. Review ids
 * are a per-day sequence, so offline devices mint the same id for different reviews; a field merge would lose one.
 * Same rule as engrams: keep both, rename one (nothing refers to sibling ids). A review of the SAME engram pair is
 * one review, merged by {@link mergeReview} keeping the furthest lifecycle state.
 */
export function renameSiblingClashes(file: string, base: unknown[], ours: unknown[], theirs: unknown[]): unknown[] {
  const idOf = (r: unknown) => (r as { id?: unknown } | null)?.id
  const pairOf = reviewPairOf
  const baseIds = new Set(base.map(idOf).filter((x): x is string => typeof x === 'string'))
  const theirsById = new Map<string, unknown>()
  for (const r of theirs) { const id = idOf(r); if (typeof id === 'string') theirsById.set(id, r) }
  const taken = new Set<string>([...baseIds, ...theirsById.keys()])
  for (const r of ours) { const id = idOf(r); if (typeof id === 'string') taken.add(id) }
  return ours.map(r => {
    const id = idOf(r)
    if (typeof id !== 'string' || baseIds.has(id) || !theirsById.has(id)) return r
    const other = theirsById.get(id)
    if (sameEngramContent(other, r)) return r
    if (file === 'tensions.yaml' && pairOf(r) !== null && pairOf(r) === pairOf(other)) return r
    const to = freshDuplicateId(id, r, taken)
    taken.add(to)
    return { ...(r as object), id: to }
  })
}

/** A review's unordered engram pair (`tensionPairKey` form), or null for a record that is not one. */
function reviewPairOf(r: unknown): string | null {
  const t = r as { engram_a?: unknown; engram_b?: unknown } | null
  return typeof t?.engram_a === 'string' && typeof t?.engram_b === 'string' ? [t.engram_a, t.engram_b].sort().join(':') : null
}

type ReviewLifecycle = { status?: unknown; resolved_by?: unknown; resolved_at?: unknown }
/** How far along `detected → confirmed → dismissed | resolved` a review is. A resolution retired a memory, so it outranks a dismissal. */
const REVIEW_RANK: Record<string, number> = { detected: 0, confirmed: 1, dismissed: 2, resolved: 3 }
const reviewRank = (r: unknown): number => REVIEW_RANK[String((r as ReviewLifecycle | null)?.status ?? 'detected')] ?? 0
const lifecycleOf = (r: unknown) => {
  const x = (r ?? {}) as ReviewLifecycle
  return { status: x.status ?? 'detected', resolved_by: x.resolved_by ?? null, resolved_at: x.resolved_at ?? null }
}

/**
 * Of two records of one review, the one whose lifecycle state stands:
 * N3): the furthest along, so a resolution (with its winner and time) or a
 * dismissal is never reopened by the other device's detected/confirmed copy.
 * Two different resolutions: the earlier one, then the smaller winner id — the
 * same answer whichever device merges.
 */
function standingReview(x: unknown, y: unknown): unknown {
  if (reviewRank(x) !== reviewRank(y)) return reviewRank(x) > reviewRank(y) ? x : y
  const key = (r: unknown) => { const l = lifecycleOf(r); return `${l.resolved_at ?? '\uffff'}\0${l.resolved_by ?? ''}` }
  return key(x) <= key(y) ? x : y
}

/** `record` with the lifecycle fields of `from`. */
const withLifecycle = (record: unknown, from: unknown): unknown => ({ ...(record as object), ...lifecycleOf(from) })

/** Field merge of one review record both devices changed; the lifecycle comes from {@link standingReview}. */
export function mergeReview(base: unknown, ours: unknown, theirs: unknown): unknown {
  if (same(ours, theirs)) return ours
  const merged = mergeValue(base, ours, theirs)
  if (merged === undefined || reviewPairOf(ours) === null || reviewPairOf(ours) !== reviewPairOf(theirs)) return merged
  return withLifecycle(merged, standingReview(ours, theirs))
}

/**
 * One record per unordered memory pair (`recordTensions` keeps one
 * locally). Two devices that detected the same pair under different daily ids
 * hold one review twice. The merged list keeps one: the id already in the base,
 * else the remote's (already published), else the first; its fields are that
 * record's, its lifecycle the standing one of the group.
 */
export function onePerReviewPair(list: unknown[], base: unknown[], theirs: unknown[]): unknown[] {
  const idOf = (r: unknown) => (r as { id?: unknown } | null)?.id
  const baseIds = new Set(base.map(idOf))
  const theirIds = new Set(theirs.map(idOf))
  const groups = new Map<string, unknown[]>()
  for (const r of list) {
    const pair = reviewPairOf(r)
    if (pair !== null) groups.set(pair, [...(groups.get(pair) ?? []), r])
  }
  const out: unknown[] = []
  for (const r of list) {
    const pair = reviewPairOf(r)
    const group = pair === null ? undefined : groups.get(pair)
    if (!group || group.length === 1) { out.push(r); continue }
    if (group[0] !== r) continue // emitted at the group's first position
    const keep = group.find(x => baseIds.has(idOf(x))) ?? group.find(x => theirIds.has(idOf(x))) ?? group[0]
    out.push(withLifecycle(keep, group.reduce((a, x) => standingReview(a, x))))
  }
  return out
}

