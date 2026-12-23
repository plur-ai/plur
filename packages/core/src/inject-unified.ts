/**
 * Pure unified injection selection (`injection.mode: unified`):
 * visibility/delivery gates -> always-on pinned slot -> recall-ranked prohibitions and task list
 * packed within token budget and diversity caps -> section routing (directives/constraints/consider).
 */
import { applyFeedbackOrder } from './feedback-order.js'
import { isPackProjected, projectedPackMembership } from './packs/projection.js'
import type { Engram } from './schemas/engram.js'
import type { LoadedPack } from './engrams.js'
import { comparePinTiebreak, isProhibition } from './pin-policy.js'
import { searchEngramsScored } from './fts.js'
import { fuseLegs } from './hybrid-search.js'
import { rewriteLexicalQuery } from './intent/rewrite.js'
import {
  type InjectionContext, type InternalInjectionResult, type ScoredEngram, type WireEngram, type ExpiryConfig, type OmittedPinned,
  isInjectVisible, automaticGate, currentGate, pinAlwaysLoads, diversityCaps, type LoadContext,
  isSupersededEngram, getPackMetadata, stripAssociations, stripScoring, splitWireSections, estimateTokens,
  dedupeOmitted, fillTokenBudget, hardPinnedReserve, pinnedHardCap, DEFAULT_PINNED_HARD_RATIO, PINNED_TOKEN_BUDGET_RATIO,
  DEFAULT_MAX_TOKENS, DEFAULT_GRACE_DAYS, EMBEDDING_RELEVANCE_FLOOR,
} from './inject.js'

/** Signals the relevance gate can be set on (`injection.min_relevance_signal`). */
export type RelevanceSignalName = 'reranker' | 'rank_gap' | 'keyword' | 'cosine' | 'combined' | 'enrichment_kind'

/** Per-injection relevance signals (null when a signal was unavailable on this call). */
export interface RelevanceSignals {
  /** RRF fusion score of the top-ranked task candidate (after the ×0.3 re-rank). */
  top_fused: number | null
  /** Fusion score of rank 1 minus that of rank 5 (0 past the end of a shorter list). */
  rank_gap: number | null
  /** Highest meaning-model similarity among the task candidates. */
  top_cosine: number | null
  /** The top keyword hit's query coverage, in [0, 1] (IDF-weighted share of the query's words it contains). */
  top_keyword: number | null
  /** The reranker's raw score for the top candidate, when the reranker ran. */
  reranker: number | null
  /** True when `min_relevance_signal` was set and nothing cleared it: the task section is empty. */
  gated: boolean
  /** The configured gate signal, when its value was not available on this call (the gate then does not apply). */
  gate_unavailable?: RelevanceSignalName
}

export interface UnifiedConfig {
  expiry?: ExpiryConfig
  pinned_hard_ratio?: number
  pinned_ratio?: number
  /** Default true. False: no always-on slot, and pins stay out of the task list. */
  include_pinned?: boolean
  load?: LoadContext
  /** Task list length after the gates. Default 20 (`UNIFIED_RECALL_LIMIT`). */
  recall_limit?: number
  /** Share of the budget prohibitions in the ranked top 50 may take first. Default 0.2. */
  prohibition_ratio?: number
  /** Relevance gate: signal; null/absent = no gate. */
  min_relevance_signal?: RelevanceSignalName | null
  /** Relevance gate: threshold; null/absent = no gate. */
  min_relevance?: number | null
  /** Rewrite the lexical query as recall does (`rewriteLexicalQuery`). Default true. */
  query_rewrite?: boolean
  /** The instant validity windows and fading are evaluated at; the present moment when absent. */
  now?: Date
  /** Extensions' criteria: a memory this refuses is no candidate. It still counts as the replacement of what it replaces. */
  admit?: (engram: Engram) => boolean
}

/** Default task-list length (`injection.recall_limit`). */
export const UNIFIED_RECALL_LIMIT = 20
/** Default prohibition slice (`injection.prohibition_ratio`). */
export const UNIFIED_PROHIBITION_RATIO = 0.2
/** How deep in the ranking prohibitions are taken from. */
export const PROHIBITION_DEPTH = 50
/** About the fewest tokens one rendered memory costs; sizes the store candidate pool from the budget (#1913). */
export const MIN_TOKENS_PER_MEMORY = 15
/** Upper bound on the store candidate pool (#1913). */
export const INJECTION_POOL_MAX = 500

/** Store candidate pool size for injection queries, capped at {@link INJECTION_POOL_MAX}. */
export function injectionPoolSize(budget: number, recallLimit: number): number {
  const byBudget = Math.ceil(Math.max(0, budget) / MIN_TOKENS_PER_MEMORY)
  return Math.min(INJECTION_POOL_MAX, Math.max(PROHIBITION_DEPTH, recallLimit * 5, byBudget))
}

/** ×0.3 for a superseded engram with no deliverable replacement (as in legacy). */
const SUPERSEDED_PENALTY = 0.3
const RRF_K = 60

/** One ranked task candidate. */
export interface RankedCandidate {
  engram: Engram
  fused: number
  cosine: number | null
  keyword: number | null
  coverage: number | null
}

/** The unified selection's result: the legacy shape plus the relevance signals. */
export type UnifiedResult = InternalInjectionResult & {
  relevance: RelevanceSignals
  /** How many engrams the general task list delivered. */
  task_count: number
  /** The general task list's ids, in rank order. */
  task_ids: string[]
  /** Present when the ranking meaning leg degraded (embedder failure, deadline, or reranker cap). */
  ranking_degraded?: { embedder_error: string; degraded_reason?: import('./types.js').DegradedReason }
}

/** The gated candidate pool: everything this injection may deliver. */
export interface UnifiedPool {
  /** Deliverable, visible, unpinned task candidates. */
  candidates: Engram[]
  /** Deliverable, visible pins (empty when `include_pinned` is false). */
  pins: Engram[]
  /** Superseded candidates with no deliverable replacement (×0.3). */
  penalised: Set<string>
  /** Left out because a deliverable memory replaces it: id → its replacements among the candidates. */
  replacedBy?: Map<string, string[]>
}

/** Apply visibility, delivery, and replacement gates across personal engrams and active packs. */
export function buildUnifiedPool(
  ctx: Pick<InjectionContext, 'prompt' | 'scope' | 'grantedScopes'>,
  personalEngrams: Engram[],
  packs: LoadedPack[],
  config: Pick<UnifiedConfig, 'expiry' | 'include_pinned' | 'now' | 'load' | 'admit'> = {},
): UnifiedPool {
  const nowMs = config.now ? config.now.getTime() : Date.now()
  const expiryMode = config.expiry?.mode ?? 'hard'
  const graceDays = config.expiry?.grace_days ?? DEFAULT_GRACE_DAYS
  const mayLoad = automaticGate(nowMs, expiryMode, graceDays, config.load)
  const includePinned = config.include_pinned !== false

  const deliverable = new Map<string, Engram>()
  const visible: Engram[] = []
  const admit = (engram: Engram, packName?: string) => {
    if (engram.status !== 'active') return
    if (!isInjectVisible(engram.scope, ctx.scope, ctx.grantedScopes)) return
    if (!mayLoad(engram)) return
    deliverable.set(engram.id, engram)
    visible.push(packName ? ({ ...engram, _pack: packName } as Engram) : engram)
  }
  const onRequestPacks = new Set(
    packs.filter(p => getPackMetadata(p.manifest).injection_policy === 'on_request').map(p => p.manifest.name),
  )
  const projected = projectedPackMembership(personalEngrams)
  for (const e of personalEngrams) {
    if (e.pack && onRequestPacks.has(e.pack)) continue
    admit(e)
  }
  for (const pack of packs) {
    if (onRequestPacks.has(pack.manifest.name)) continue
    if (isPackProjected(projected, pack.manifest.name, pack.dir)) continue
    for (const e of pack.engrams) {
      if (projected.ids.has(e.id)) continue
      admit(e, pack.manifest.name)
    }
  }

  const candidates: Engram[] = []
  const pins: Engram[] = []
  const penalised = new Set<string>()
  const replacedBy = new Map<string, string[]>()
  const decide = currentGate(nowMs, expiryMode, graceDays, deliverable, personalEngrams, config.load)
  for (const e of visible) {
    const decision = decide(e)
    if (!decision.serve) {
      replacedBy.set(e.id, [...(decision.replacedBy ?? [])])
      continue
    }
    if (config.admit && !config.admit(e)) continue
    if (e.pinned === true && pinAlwaysLoads(e.scope, ctx.scope, config.load?.ownScopes)) {
      if (includePinned) pins.push(e)
      continue
    }
    if (isSupersededEngram(e)) penalised.add(e.id)
    candidates.push(e)
  }
  return { candidates, pins, penalised, replacedBy }
}

/** Pure recall-style RRF ranking over gated candidates (BM25 + optional meaning map, ×0.3 superseded penalty). */
export function rankForInjection(
  pool: Pick<UnifiedPool, 'candidates' | 'penalised'>,
  query: string,
  meaning?: ReadonlyMap<string, number>,
  opts: { query_rewrite?: boolean; depth?: number; now?: Date } = {},
): RankedCandidate[] {
  const candidates = pool.candidates
  if (candidates.length === 0) return []
  const depth = Math.max(1, opts.depth ?? PROHIBITION_DEPTH)
  const lexical = opts.query_rewrite === false ? query : rewriteLexicalQuery(query)
  const kw = searchEngramsScored(candidates, lexical, Math.min(candidates.length, depth * 3))
  const byId = new Map(candidates.map(e => [e.id, e]))
  const meaningRanked = meaning && meaning.size > 0
    ? [...meaning.entries()]
      .filter(([id, s]) => byId.has(id) && s > 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, Math.min(candidates.length, depth * 2))
    : []
  const out = fuseLegs(kw, meaningRanked.map(([id]) => byId.get(id)!), undefined, opts.now)
    .map((f): RankedCandidate => ({ engram: f.engram, fused: f.score, cosine: meaning?.get(f.engram.id) ?? null, keyword: f.keyword, coverage: f.coverage }))
  const ranked = out
  for (const c of ranked) if (pool.penalised.has(c.engram.id)) c.fused *= SUPERSEDED_PENALTY
  return applyFeedbackOrder(ranked.sort((a, b) => b.fused - a.fused), c => c.engram)
}

/** Map recall-ranked IDs onto the gated pool, substituting replacements and applying the ×0.3 superseded penalty. */
export function orderRecallCandidates(
  order: readonly string[],
  pool: Pick<UnifiedPool, 'candidates' | 'penalised' | 'replacedBy'>,
  fused: ReadonlyMap<string, { score: number; keyword: number | null; coverage: number | null }>,
  meaning?: ReadonlyMap<string, number>,
): RankedCandidate[] {
  const byId = new Map(pool.candidates.map(e => [e.id, e]))
  const list: RankedCandidate[] = []
  const listed = new Set<string>()
  const add = (engram: Engram, f: { score: number; keyword: number | null; coverage: number | null } | undefined, pos: number, cosineId: string) => {
    if (listed.has(engram.id)) return
    listed.add(engram.id)
    list.push({ engram, fused: f?.score ?? 1 / (RRF_K + pos + 1), cosine: meaning?.get(cosineId) ?? null, keyword: f?.keyword ?? null, coverage: f?.coverage ?? null })
  }
  order.forEach((id, pos) => {
    const engram = byId.get(id)
    if (engram) { add(engram, fused.get(id), pos, id); return }
    // Substitute deliverable replacements so corrections found via old wording still surface.
    for (const rid of pool.replacedBy?.get(id) ?? []) {
      const r = byId.get(rid)
      if (r) add(r, fused.get(rid) ?? fused.get(id), pos, rid)
    }
  })
  if (pool.penalised.size === 0) return list
  const kept: RankedCandidate[] = []
  const demoted: Array<{ c: RankedCandidate; from: number }> = []
  for (const c of list) {
    if (pool.penalised.has(c.engram.id)) { c.fused *= SUPERSEDED_PENALTY; demoted.push({ c, from: kept.length }) }
    else kept.push(c)
  }
  const slot = (from: number, f: number) => { let at = from; while (at < kept.length && kept[at].fused >= f) at++; return at }
  const keyed = [
    ...kept.map((c, i) => ({ c, key: i, tie: 0 })),
    ...demoted.map(({ c, from }, i) => ({ c, key: slot(from, c.fused) - 0.5, tie: i })),
  ]
  return keyed.sort((x, y) => x.key - y.key || x.tie - y.tie).map(k => k.c)
}

/** The relevance signals for a ranking (and the reranker's scores, when it ran). */
export function relevanceSignals(ranked: RankedCandidate[], rerank?: ReadonlyMap<string, number>): RelevanceSignals {
  const top = ranked[0]
  let topCosine: number | null = null
  for (const c of ranked) if (c.cosine !== null && (topCosine === null || c.cosine > topCosine)) topCosine = c.cosine
  // The top KEYWORD hit's coverage, not the top fused candidate's.
  let topKw: RankedCandidate | undefined
  for (const c of ranked) if (c.keyword !== null && (!topKw || c.keyword > (topKw.keyword ?? 0))) topKw = c
  return {
    top_fused: top ? top.fused : null,
    rank_gap: top ? top.fused - (ranked[4]?.fused ?? 0) : null,
    top_cosine: topCosine,
    top_keyword: topKw ? topKw.coverage : null,
    reranker: rerank && rerank.size > 0 && top && rerank.has(top.engram.id) ? rerank.get(top.engram.id)! : null,
    gated: false,
  }
}

function signalValue(s: RelevanceSignals, name: RelevanceSignalName): number | null {
  switch (name) {
    case 'reranker': return s.reranker
    case 'rank_gap': return s.rank_gap
    case 'keyword': return s.top_keyword
    case 'cosine': return s.top_cosine
    // Not defined until the signal study picks a combination / enrichment lands.
    case 'combined': return null
    case 'enrichment_kind': return null
  }
}

const asScored = (e: Engram, score: number): ScoredEngram => ({ ...e, keyword_match: score, raw_score: score, score })

/**
 * Steps 2, 4 and 5 over a pool and its ranking. Separate from the ranking so
 * a caller can rerank (async, time-capped) in between.
 */
export function packUnified(
  ctx: Pick<InjectionContext, 'maxTokens'> & Partial<Pick<InjectionContext, 'prompt' | 'intentPrompt'>>,
  pool: UnifiedPool,
  ranked: RankedCandidate[],
  config: UnifiedConfig = {},
  rerank?: ReadonlyMap<string, number>,
): UnifiedResult {
  const maxTokens = ctx.maxTokens ?? DEFAULT_MAX_TOKENS
  const hardRatio = config.pinned_hard_ratio ?? DEFAULT_PINNED_HARD_RATIO
  const pinnedRatio = config.pinned_ratio ?? PINNED_TOKEN_BUDGET_RATIO
  const recallLimit = Math.max(0, config.recall_limit ?? UNIFIED_RECALL_LIMIT)
  const prohibitionRatio = Math.min(1, Math.max(0, config.prohibition_ratio ?? UNIFIED_PROHIBITION_RATIO))

  // ── 2. Always-on slot (ordered by origin, tier, priority, then `comparePinTiebreak`).
  const pinOrder = [...pool.pins].sort(comparePinTiebreak)
  const pinScored = pinOrder.map((e, i) => asScored(e, pinOrder.length - i))
  const ledger = {
    spent: 0,
    hardSpent: 0,
    hardReserve: hardPinnedReserve(pinScored, pinnedHardCap(maxTokens, hardRatio, pinnedRatio)),
  }
  const pinPass = fillTokenBudget(pinScored, maxTokens, maxTokens, ledger, hardRatio, pinnedRatio)
  const selected: ScoredEngram[] = [...pinPass.selected]
  let spent = pinPass.tokens_used

  // Diversity caps shared across the slices, seeded by the pins (as legacy).
  const caps = diversityCaps(selected)
  const taken = new Set(selected.map(e => e.id))
  // INJ-1: a nearby rule that does not apply is not handed over beside the one
  // that does. Words of every memory taken from the ranking, for the check below.
  const takenWords: Set<string>[] = []
  const promptWords = wordsOf(ctx.intentPrompt ?? ctx.prompt ?? '')
  /** Skip-and-continue packing. Returns tokens used. */
  const pack = (list: RankedCandidate[], cap: number, maxItems: number): number => {
    let used = 0
    let items = 0
    for (const c of list) {
      if (items >= maxItems) break
      if (taken.has(c.engram.id) || caps.capped(c.engram)) continue
      const words = wordsOf(c.engram.statement)
      if (takenWords.some(t => isUnaskedTwin(words, t, promptWords))) continue
      const scored = asScored(c.engram, c.fused)
      const cost = estimateTokens(scored)
      if (used + cost > cap || spent + used + cost > maxTokens) continue
      selected.push(scored)
      takenWords.push(words)
      taken.add(c.engram.id)
      caps.count(c.engram)
      used += cost
      items++
    }
    return used
  }

  // ── Relevance gate (default off). When nothing clears it, the prohibition slice
  // and the general task list are withheld; the always-on slot stays.
  const relevance = relevanceSignals(ranked, rerank)
  const gateSignal = config.min_relevance_signal ?? null
  const gateThreshold = config.min_relevance ?? null
  if (gateSignal && gateThreshold !== null) {
    const v = signalValue(relevance, gateSignal)
    if (v === null) relevance.gate_unavailable = gateSignal
    else if (v < gateThreshold) relevance.gated = true
  }

  // ── 4a. Prohibition slice from top 50 hits with keyword match or cosine > EMBEDDING_RELEVANCE_FLOOR.
  const relevant = (c: RankedCandidate) => c.keyword !== null || (c.cosine !== null && c.cosine > EMBEDDING_RELEVANCE_FLOOR)
  const prohibitions = relevance.gated ? [] : ranked.slice(0, PROHIBITION_DEPTH).filter(c => isProhibition(c.engram) && relevant(c))
  spent += pack(prohibitions, Math.floor(maxTokens * prohibitionRatio), Number.POSITIVE_INFINITY)

  // ── 4b. Task list: recall's ranking, up to recall_limit, into what is left.
  const before = selected.length
  if (!relevance.gated) spent += pack(ranked, maxTokens - spent, recallLimit)
  const taskCount = selected.length - before
  const taskIds = selected.slice(before).map(e => e.id)

  // ── 5. Render. Sections assigned after selection, by the legacy routing.
  const wire: WireEngram[] = selected.map(e => stripScoring(stripAssociations(e)))
  const { directives, constraints, demoted } = splitWireSections(wire)
  return {
    directives,
    constraints,
    consider: demoted,
    tokens_used: { directives: spent, consider: 0 },
    omitted_pinned: dedupeOmitted(pinPass.omitted_pinned, selected),
    relevance,
    task_count: taskCount,
    task_ids: taskIds,
  }
}

/** Word overlap (Jaccard) at or above which two memories count as near-copies. */
export const NEAR_TWIN_OVERLAP = 0.4

/** Lower-cased words cut to five letters, so "summary" and "summaries" match. */
function wordsOf(text: string): Set<string> {
  return new Set((text.toLowerCase().match(/[a-z0-9]+/g) ?? []).map(w => w.slice(0, 5)))
}

/** True when `candidate` is a near-copy of `taken` and the prompt explicitly singled out `taken`'s distinguishing word. */
function isUnaskedTwin(candidate: Set<string>, taken: Set<string>, prompt: Set<string>): boolean {
  let shared = 0
  let takenOnlyAsked = false
  let candidateOnlyAsked = false
  for (const w of candidate) {
    if (taken.has(w)) shared++
    else if (prompt.has(w)) candidateOnlyAsked = true
  }
  for (const w of taken) if (!candidate.has(w) && prompt.has(w)) { takenOnlyAsked = true; break }
  const union = candidate.size + taken.size - shared
  return union > 0 && shared / union >= NEAR_TWIN_OVERLAP && takenOnlyAsked && !candidateOnlyAsked
}

/** {@link isUnaskedTwin} on texts, for callers that check a ranking (tests, tools). */
export function isUnaskedNearCopy(candidate: string, taken: string, prompt: string): boolean {
  return isUnaskedTwin(wordsOf(candidate), wordsOf(taken), wordsOf(prompt))
}

/** Synchronous unified selection (gates, ranking, packing, rendering) without reranker. */
export function selectUnified(
  ctx: InjectionContext,
  personalEngrams: Engram[],
  packs: LoadedPack[],
  config: UnifiedConfig = {},
  meaning?: ReadonlyMap<string, number>,
): UnifiedResult {
  const pool = buildUnifiedPool(ctx, personalEngrams, packs, config)
  return rankAndPack(ctx, pool, config, meaning)
}

/** Rank and pack, widening depth until `recall_limit` candidates survive or the pool is exhausted. */
export function rankAndPack(
  ctx: InjectionContext,
  pool: UnifiedPool,
  config: UnifiedConfig = {},
  meaning?: ReadonlyMap<string, number>,
  rerank?: (ranked: RankedCandidate[]) => { ranked: RankedCandidate[]; scores?: ReadonlyMap<string, number> },
): UnifiedResult {
  const limit = Math.max(0, config.recall_limit ?? UNIFIED_RECALL_LIMIT)
  let depth = Math.max(PROHIBITION_DEPTH, limit * 5)
  for (;;) {
    let ranked = rankForInjection(pool, ctx.prompt, meaning, { query_rewrite: config.query_rewrite, depth, now: config.now })
    let scores: ReadonlyMap<string, number> | undefined
    if (rerank) ({ ranked, scores } = rerank(ranked))
    const res = packUnified(ctx, pool, ranked, config, scores)
    // Wait until both legs (keyword 3×, meaning 2×) have offered all candidates so meaning-only hits are never dropped early.
    const exhausted = (meaning && meaning.size > 0 ? depth * 2 : depth * 3) >= pool.candidates.length
    if (res.task_count >= limit || res.relevance.gated || exhausted) return res
    depth *= 4
  }
}

/** Cap on the extended query: enough for retrieval, bounded for embedding cost. */
export const INJECTION_QUERY_MAX_CHARS = 2000

/** Extend `task` with deduplicated non-empty context lines, capped at {@link INJECTION_QUERY_MAX_CHARS}. */
export function buildInjectionQuery(task: string, context?: readonly unknown[]): string {
  if (!context || context.length === 0) return task
  const parts = [task]
  const seen = new Set([task.trim().toLowerCase()])
  for (const c of context) {
    if (typeof c !== 'string') continue
    const t = c.trim()
    const key = t.toLowerCase()
    if (!t || seen.has(key)) continue
    seen.add(key)
    parts.push(t)
  }
  return parts.join('\n').slice(0, Math.max(task.length, INJECTION_QUERY_MAX_CHARS))
}
