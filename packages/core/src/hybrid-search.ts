import type { RecallRemoteReport } from './remote-recall.js'
import { fadedStrength } from './feedback-order.js'
import type { Engram } from './schemas/engram.js'
import { searchEngramsScored, type ScoredKeywordHit } from './fts.js'
import { embeddingRanking, embedderStatus, type EmbeddingSearchOptions } from './embeddings.js'
import { rewriteLexicalQuery, isQueryRewriteDisabled } from './intent/rewrite.js'
import { logger } from './logger.js'
import type { RerankerAdapter } from './rerankers/types.js'
import { isRerankerOff, recordRerankerEngaged, recordRerankerFailure, modelCacheFolder } from './rerankers/index.js'

/** Per-stage latency breakdown (milliseconds) for a hybrid recall call. */
export interface HybridRecallTimings {
  candidates_ms?: number
  vector_ms?: number
  keyword_ms?: number
  fusion_ms?: number
  rerank_ms?: number
  total_ms: number
}

/** Elapsed milliseconds since a `performance.now()` timestamp, rounded to 0.01 ms. */
export function elapsedMs(start: number): number {
  return Math.round((performance.now() - start) * 100) / 100
}

/** Result of a hybrid search call with diagnostic metadata. */
export interface HybridSearchResult {
  engrams: Engram[]
  /** `hybrid` (BM25 + embeddings), `hybrid-degraded` (embedder failed), or `bm25-only` (embeddings disabled). */
  mode: 'hybrid' | 'hybrid-degraded' | 'bm25-only'
  embedderError: string | null
  /** Pre-rerank RRF score of the top result (or null if empty), used by miss-signal thresholds. */
  topScore: number | null
  /** Number of candidates scored by the cross-encoder reranker (0 if skipped). */
  reranked?: number
  /** Per-call remote leg report (set by Plur recall paths). */
  remote?: RecallRemoteReport
  /** False if a dialed host failed or local search hit the deadline. */
  results_complete?: boolean
  /** False when local search hit the recall deadline. */
  local_complete?: boolean
  /** Why the semantic leg did not contribute, when it did not. */
  degraded_reason?: import('./types.js').DegradedReason
  /** Set by Plur's recall paths: names this recall, for a later rating. */
  injection_id?: string
  /** Set by Plur's recall paths: what extensions returned and did. Absent when none did anything. */
  extensions?: import('./extensions/types.js').ExtensionsResult
  /** Per-stage latency breakdown in ms for local hybrid recall. */
  timings?: HybridRecallTimings
  /** How the list was ranked, for the steps that adjust it. Plur's recall paths take it off before they answer. @internal */
  ranking?: RankingInfo
}

/** What later steps need to know about a ranking besides its order. */
export interface RankingInfo {
  /** The order past the limit: the returned list and what came after it. */
  pool: Engram[]
  /** The score each item was ranked by. */
  scores: ReadonlyMap<string, number>
  /** Plain cosine to the query, when the meaning model ran. */
  closeness?: ReadonlyMap<string, number>
}

/** Options for the optional cross-encoder rerank stage. */
export interface RerankOptions {
  /** Adapter to use. When omitted or `isRerankerOff(adapter)` is true, skips. */
  reranker?: RerankerAdapter
  /** Number of top RRF candidates passed to the cross-encoder (default 50). */
  topK?: number
}

/** Reciprocal Rank Fusion (`Σ 1 / (k + rank + 1)`), with tied leg scores sharing a rank. */
function rrfMerge(resultSets: Engram[][], k = 60, legScores: ReadonlyArray<ReadonlyMap<string, number> | undefined> = []): Array<{ engram: Engram; score: number }> {
  const scores = new Map<string, { engram: Engram; score: number }>()

  for (let leg = 0; leg < resultSets.length; leg++) {
    const results = resultSets[leg]
    const places = sharedPlaces(results.map(e => legScores[leg]?.get(e.id)))
    for (let rank = 0; rank < results.length; rank++) {
      const engram = results[rank]
      const existing = scores.get(engram.id)
      const rrfScore = 1 / (k + places[rank] + 1)
      if (existing) {
        existing.score += rrfScore
      } else {
        scores.set(engram.id, { engram, score: rrfScore })
      }
    }
  }

  return Array.from(scores.values()).sort((a, b) => b.score - a.score)
}

/** Equal up to rounding. */
const SAME_SCORE = 1e-9

/** Each hit's place in its leg. Hits with the same score share the first one's place; a hit without a score keeps its own. */
function sharedPlaces(scores: ReadonlyArray<number | undefined>): number[] {
  let place = 0
  return scores.map((s, i) => {
    const before = i > 0 ? scores[i - 1] : undefined
    if (s === undefined || before === undefined || Math.abs(s - before) > SAME_SCORE) place = i
    return place
  })
}

/** Fuse keyword and meaning legs via RRF, scaling keyword hits by query coverage. */
export function fuseLegs(keyword: ScoredKeywordHit[], meaning: Engram[], k = 60, now?: Date, meaningScores?: ReadonlyMap<string, number>): FusedHit[] {
  const scores = new Map<string, FusedHit>()
  const entry = (engram: Engram): FusedHit => {
    let e = scores.get(engram.id)
    if (!e) { e = { engram, score: 0, keyword: null, coverage: null }; scores.set(engram.id, e) }
    return e
  }
  const twoLegs = meaning.length > 0
  // Equal scores in a leg share a rank (the first of them), so the order the
  // search happened to return equal matches in carries no weight.
  let shared = 0
  keyword.forEach((h, rank) => {
    if (rank > 0 && h.score !== keyword[rank - 1].score) shared = rank
    const e = entry(h.engram)
    e.keyword = h.score
    e.coverage = h.coverage
    e.score += (twoLegs ? h.coverage : 1) / (k + shared + 1)
  })
  const places = sharedPlaces(meaning.map(m => meaningScores?.get(m.id)))
  meaning.forEach((m, rank) => { entry(m).score += 1 / (k + places[rank] + 1) })
  // Equal fused scores are ordered by strength after fading (unused memories
  // fade, locked ones do not); strength never moves a better match. Stable:
  // remaining ties keep the keyword-then-meaning order they arrived in.
  const strength = new Map<string, number>()
  const strengthOf = (h: FusedHit) => {
    let v = strength.get(h.engram.id)
    if (v === undefined) { v = fadedStrength(h.engram, now); strength.set(h.engram.id, v) }
    return v
  }
  return Array.from(scores.values()).sort((a, b) => b.score - a.score || strengthOf(b) - strengthOf(a))
}

/** One fused candidate: its RRF score and, when the keyword leg found it, its BM25 score and query coverage. */
export interface FusedHit {
  engram: Engram
  score: number
  keyword: number | null
  coverage: number | null
}

/** Plain RRF score of one id across ranked lists (what `topScore` reports). */
export function rrfScoreOf(id: string, resultSets: ReadonlyArray<ReadonlyArray<{ id: string }>>, k = 60): number {
  let score = 0
  for (const results of resultSets) {
    const rank = results.findIndex(e => e.id === id)
    if (rank >= 0) score += 1 / (k + rank + 1)
  }
  return score
}

/**
 * Shared RRF fusion, pre-rerank `topScore` capture, `onFused` notification,
 * optional cross-encoder rerank, and `HybridSearchResult` assembly for
 * store-backed hybrid recall paths (PGLite and primary-query adapters).
 */
export async function assembleRrfHybridResult(args: {
  query: string
  limit: number
  keywordLeg: ReadonlyArray<{ engram: Engram; score?: number }>
  meaningLeg: ReadonlyArray<{ engram: Engram; score?: number }>
  closeness: ReadonlyMap<string, number>
  mode: HybridSearchResult['mode']
  rerank?: RerankOptions
  onFused?: (r: HybridSearchResult) => void
  timings?: Partial<HybridRecallTimings>
  startedAt?: number
}): Promise<HybridSearchResult> {
  const fusionStart = performance.now()
  const fused = rrfMergeScored([args.keywordLeg, args.meaningLeg])
  const merged = fused.map(f => f.engram)
  const topScore = merged.length > 0
    ? rrfScoreOf(merged[0].id, [args.keywordLeg.map(h => h.engram), args.meaningLeg.map(h => h.engram)])
    : null
  const fusion_ms = elapsedMs(fusionStart)
  args.onFused?.({ engrams: merged.slice(0, args.limit), mode: args.mode, embedderError: null, topScore, reranked: 0 })
  const rerankStart = performance.now()
  const reranked = await applyReranker(merged, args.query, args.rerank)
  const rerank_ms = elapsedMs(rerankStart)
  return {
    engrams: reranked.engrams.slice(0, args.limit),
    mode: args.mode,
    embedderError: null,
    topScore,
    reranked: reranked.count,
    timings: {
      ...args.timings,
      fusion_ms,
      rerank_ms,
      total_ms: elapsedMs(args.startedAt ?? fusionStart),
    },
    ranking: {
      pool: reranked.engrams,
      scores: new Map(fused.map(f => [f.engram.id, f.score])),
      closeness: args.closeness,
    },
  }
}

/** RRF-merge result sets and return engrams only. */
export function rrfMergeEngrams(resultSets: Engram[][], k = 60): Engram[] {
  return rrfMerge(resultSets, k).map(s => s.engram)
}

/** {@link rrfMergeEngrams} with the fused scores. Hits a leg scored equal share a place in it. */
export function rrfMergeScored(legs: ReadonlyArray<ReadonlyArray<{ engram: Engram; score?: number }>>, k = 60): Array<{ engram: Engram; score: number }> {
  return rrfMerge(
    legs.map(leg => leg.map(h => h.engram)), k,
    legs.map(leg => new Map(leg.flatMap(h => h.score === undefined ? [] : [[h.engram.id, h.score] as const]))),
  )
}

/** Detect aggregation queries that need exhaustive retrieval */
const AGGREGATION_PATTERNS = [
  /how many/i,
  /how much/i,
  /total (?:number|amount|cost|time|hours|days|spent)/i,
  /all (?:the|my)/i,
  /every (?:time|instance)/i,
  /(?:count|sum|add up|combine|altogether)/i,
  /in the (?:past|last) (?:week|month|year|few)/i,
  /did I (?:attend|visit|go to|buy|spend|do)/i,
]

export function isAggregationQuery(query: string): boolean {
  return AGGREGATION_PATTERNS.some(p => p.test(query))
}

/**
 * Hybrid search: BM25 + embedding search run in parallel and merged via RRF. Fully local.
 * Aggregation queries ("how many", "total", …) switch to exhaustive mode: the internal
 * candidate pool is floored at 50 for both legs and rerank. Output is capped at `limit`.
 */
export async function hybridSearch(
  engrams: Engram[],
  query: string,
  limit: number,
  storagePath?: string,
  rerank?: RerankOptions,
): Promise<Engram[]> {
  const result = await hybridSearchWithMeta(engrams, query, limit, storagePath, rerank)
  return result.engrams
}

/** Hybrid search (BM25 + embeddings merged via RRF) returning full diagnostic metadata. */
export async function hybridSearchWithMeta(
  engrams: Engram[],
  query: string,
  limit: number,
  storagePath?: string,
  rerank?: RerankOptions,
  opts?: EmbeddingSearchOptions & {
    /** Called with the fused ranking before optional reranking. */
    onFused?: (r: HybridSearchResult) => void
    /** Called with the full fused list (past `limit`) before reranking. */
    onRanking?: (fused: FusedHit[]) => void
    /** False: keyword leg only, no embedder call (mode `bm25-only`). Default true. */
    semantic?: boolean
    /** Override the lexical query rewrite (default: on unless PLUR_QUERY_REWRITE disables it). */
    queryRewrite?: boolean
    /** Reference timestamp for tie-breaking faded strength (default: now). */
    now?: Date
  },
): Promise<HybridSearchResult> {
  const totalStart = performance.now()
  if (engrams.length === 0) {
    return { engrams: [], mode: 'hybrid', embedderError: null, topScore: null, reranked: 0, timings: { total_ms: elapsedMs(totalStart) } }
  }

  const exhaustive = isAggregationQuery(query)
  const effectiveLimit = exhaustive ? Math.max(limit, 50) : limit
  const bm25Limit = Math.min(engrams.length, exhaustive ? effectiveLimit * 5 : effectiveLimit * 3)
  const embLimit = Math.min(engrams.length, exhaustive ? effectiveLimit * 3 : effectiveLimit * 2)

  // Rewrite query for BM25 only; embeddings and reranker keep the natural-language query.
  const rewrite = opts?.queryRewrite ?? !isQueryRewriteDisabled()
  const lexicalQuery = rewrite ? rewriteLexicalQuery(query) : query
  const semantic = opts?.semantic !== false && !opts?.disabled

  const kwStart = performance.now()
  const bm25Hits = searchEngramsScored(engrams, lexicalQuery, bm25Limit)
  const keyword_ms = elapsedMs(kwStart)
  const vecStart = performance.now()
  const meaningHits = semantic ? await embeddingRanking(engrams, query, embLimit, storagePath, opts) : []
  const vector_ms = elapsedMs(vecStart)
  const embResults = meaningHits.map(h => h.engram)
  const bm25Results = bm25Hits.map(h => h.engram)

  const status = embedderStatus(opts?.disabled ? { disabled: true } : undefined)
  let mode: 'hybrid' | 'hybrid-degraded' | 'bm25-only'
  let embedderError: string | null = null
  if (status.disabled || !semantic) {
    mode = 'bm25-only'
  } else if (!status.available || (embResults.length === 0 && !!status.lastError)) {
    mode = 'hybrid-degraded'
    embedderError = status.lastError
  } else {
    mode = 'hybrid'
  }

  const fusionStart = performance.now()
  const merged = fuseLegs(bm25Hits, embResults, undefined, opts?.now, new Map(meaningHits.map(h => [h.engram.id, h.score])))
  opts?.onRanking?.(merged)
  const ranked = merged.slice(0, effectiveLimit)
  const topScore = ranked.length > 0 ? rrfScoreOf(ranked[0].engram.id, [bm25Results, embResults]) : null
  const fusion_ms = elapsedMs(fusionStart)
  opts?.onFused?.({ engrams: ranked.slice(0, limit).map(s => s.engram), mode, embedderError, topScore, reranked: 0 })
  const rerankStart = performance.now()
  // Optional cross-encoder rerank; falls back to RRF order on error so recall always returns results.
  const reranked = await applyReranker(ranked.map(s => s.engram), query, rerank)
  const rerank_ms = elapsedMs(rerankStart)
  return {
    engrams: reranked.engrams.slice(0, limit),
    mode,
    embedderError,
    topScore,
    reranked: reranked.count,
    timings: { keyword_ms, vector_ms, fusion_ms, rerank_ms, total_ms: elapsedMs(totalStart) },
    ranking: {
      pool: [...reranked.engrams, ...merged.slice(effectiveLimit).map(s => s.engram)],
      scores: new Map(merged.map(s => [s.engram.id, s.score])),
      ...(meaningHits.length > 0 ? { closeness: new Map(meaningHits.map(h => [h.engram.id, h.closeness])) } : {}),
    },
  }
}

/** Apply optional cross-encoder reranker to top-K candidates; falls back to RRF order on failure so recall always returns results. */
export async function applyReranker(
  candidates: Engram[],
  query: string,
  rerank?: RerankOptions,
): Promise<{ engrams: Engram[]; count: number }> {
  if (!rerank?.reranker || isRerankerOff(rerank.reranker)) {
    return { engrams: candidates, count: 0 }
  }
  if (candidates.length === 0) {
    return { engrams: candidates, count: 0 }
  }
  const topK = Math.max(1, Math.min(candidates.length, rerank.topK ?? 50))
  const head = candidates.slice(0, topK)
  const tail = candidates.slice(topK)
  try {
    const docs = head.map(e => e.statement)
    const scores = await rerank.reranker.scoreBatch(query, docs)
    if (scores.length !== head.length) {
      const message = `returned ${scores.length} scores for ${head.length} candidates`
      logRerankerFailure(rerank.reranker, message)
      return { engrams: candidates, count: 0 }
    }
    const ranked = head
      .map((engram, i) => ({ engram, score: scores[i] }))
      .sort((a, b) => b.score - a.score)
      .map(r => r.engram)
    recordRerankerEngaged()
    return { engrams: [...ranked, ...tail], count: head.length }
  } catch (err) {
    logRerankerFailure(rerank.reranker, (err as Error).message)
    return { engrams: candidates, count: 0 }
  }
}

/** Log first reranker failure at warning with remediation hint; demote repeats to debug. */
function logRerankerFailure(reranker: RerankerAdapter, message: string): void {
  const rec = recordRerankerFailure(reranker.name, message)
  const base =
    `[hybrid-search] reranker "${reranker.name}" failed: ${message}. ` +
    `Falling back to RRF order — results are NOT cross-encoder reranked.`
  if (!rec.firstFailure) {
    logger.debug(base)
    return
  }
  const hint = rec.kind === 'corrupt-cache'
    ? ` Model cache looks corrupt (truncated download, see #340) — delete ${modelCacheFolder(reranker.modelId)} to force a clean re-download.`
    : ''
  logger.warning(`${base}${hint} Run plur_doctor for diagnosis. Repeats of this failure log at debug level.`)
}
