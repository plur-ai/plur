import type { Engram } from './schemas/engram.js'
import { readersKey } from './readers.js'

/** Near-paraphrases written by `learn` are queued here for the next consolidation plan. */
export const CONSOLIDATE_QUEUE_FILE = 'consolidate-queue.jsonl'
/** Timestamp and carry-over state for the last nightly consolidation plan. */
export const CONSOLIDATE_STATE_FILE = 'consolidate-state.json'
/** Size cap for the paraphrase queue file before pair deduplication compacts it. */
export const CONSOLIDATE_QUEUE_MAX_BYTES = 1024 * 1024
/** Entries kept when the paraphrase queue is rewritten at its cap. */
export const CONSOLIDATE_QUEUE_KEEP_ENTRIES = 2000
/** Cosine at or above which a new engram and a same-scope neighbour are queued. */
export const PARAPHRASE_QUEUE_THRESHOLD = 0.92
/** Change-journal kind of one applied consolidation cluster. */
export const CONSOLIDATE_CHANGE_KIND = 'consolidate.merge'
export const CONSOLIDATION_PLAN_KIND = 'plur.consolidate.plan'

/** 32-bit FNV-1a of a string: a numeric seed from a text one. */
export function hashSeed(seed: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i)
    h = Math.imul(h, 0x01000193) >>> 0
  }
  return h >>> 0
}

/** Deterministic generator of floats in [0, 1) (mulberry32). */
export function seededRandom(seed: string): () => number {
  return mulberry32(hashSeed(seed))
}

/** mulberry32 from a numeric seed: floats in [0, 1). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6D2B79F5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** `n` distinct items chosen with the seed (partial Fisher-Yates); all items when fewer exist. */
export function seededSample<T>(items: readonly T[], seed: string, n: number): T[] {
  const copy = items.slice()
  const rnd = seededRandom(seed)
  const take = Math.min(n, copy.length)
  for (let i = 0; i < take; i++) {
    const j = i + Math.floor(rnd() * (copy.length - i))
    const t = copy[i]; copy[i] = copy[j]; copy[j] = t
  }
  return copy.slice(0, take)
}

/** UTC date string (YYYY-MM-DD) used as the default nightly seed. */
export function nightlySeed(now: Date): string {
  return now.toISOString().slice(0, 10)
}

/** Group items into a Map by key function. */
export function groupBy<T, K>(items: readonly T[], key: (x: T) => K): Map<K, T[]> {
  const out = new Map<K, T[]>()
  for (const item of items) {
    const k = key(item)
    const bucket = out.get(k)
    if (bucket) bucket.push(item)
    else out.set(k, [item])
  }
  return out
}

/** Partition key isolating scope, group author, and reader sets for clustering and health sampling. */
export function blockKeyFor(e: Pick<Engram, 'scope' | 'readers'> & { attribution?: { asserted_by?: string } }): string {
  const readers = readersKey(e)
  const block = e.scope.startsWith('group:') ? `${e.scope}\u0000${e.attribution?.asserted_by ?? ''}` : e.scope
  return readers ? `${block}\u0000${readers}` : block
}

export interface StoreHealth {
  /** Rows in the primary store, any status. */
  rows: number
  /** Active rows. */
  active: number
  /** Sampled near-copy share: the fraction of sampled engrams with a same-block neighbour at or above 0.90 / 0.85. */
  near_copy:
    | { available: true; seed: string; sample_size: number; with_vector: number; eligible: number; share_090: number; share_085: number }
    | { available: false; reason: string }
  /** Pinned engrams against the share of the injection budget reserved for them. */
  pins: { count: number; tokens: number; share_tokens: number; pinned_ratio: number; over_share: boolean }
}
