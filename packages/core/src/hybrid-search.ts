import type { RecallRemoteReport } from './remote-recall.js'
import { fadedStrength } from './feedback-order.js'
import type { Engram } from './schemas/engram.js'
import { searchEngramsScored, type ScoredKeywordHit } from './fts.js'
import { embeddingRanking, embedderStatus, type EmbeddingSearchOptions } from './embeddings.js'
import { rewriteLexicalQuery, isQueryRewriteDisabled } from './intent/rewrite.js'
import { logger } from './logger.js'
import type { RerankerAdapter } from './rerankers/types.js'
import { isRerankerOff, recordRerankerEngaged, recordRerankerFailure, modelCacheFolder } from './rerankers/index.js'

/** Result of a hybrid search call with diagnostic metadata. */
export interface HybridSearchResult {
  engrams: Engram[]
  /**
   * - "hybrid": both BM25 and embeddings contributed (full operation).
   * - "hybrid-degraded": embeddings were configured to load but failed —
   *   ran BM25-only as a fallback. Indicates a fault to surface to the user.
   * - "bm25-only": embeddings are explicitly disabled (env var or
   *   config.yaml); ran BM25 by design. Not a fault, no remediation needed.
   */
  mode: 'hybrid' | 'hybrid-degraded' | 'bm25-only'
  embedderError: string | null
  /**
   * RRF fusion score of the top-ranked result, or null when no engrams
   * matched. Surfaced (not computed anew) so callers can apply a relevance
   * threshold — e.g. the failed-recall miss-signal treats a low top score as
   * a miss even when ≥1 engram came back.
   *
   * NOTE: this is the **pre-rerank** RRF fusion score — the miss-signal reasons
   * about fusion strength, not the cross-encoder's reordering. Reranking
   * reorders the returned engrams but does not change topScore.
   */
  topScore: number | null
  /**
   * Number of candidates re-scored by the cross-encoder reranker, or 0
   * when the reranker was off (default), unavailable, or the candidate pool was
   * empty. Useful for benchmark + diagnostic reporting.
   */
  reranked?: number
  /** What the remote (server) leg did on THIS call. Set by Plur's
   *  recall paths; absent from the bare local search functions. */
  remote?: RecallRemoteReport
  /** False when a leg that should have contributed did not: a dialed host
   *  was not ok, or the local search was cut by the recall deadline. */
  results_complete?: boolean
  /** Present (false) only when the local search did not finish within the
   *  recall deadline. */
  local_complete?: boolean
  /** Why the semantic leg did not contribute, when it did not. */
  degraded_reason?: import('./types.js').DegradedReason
  /** Set by Plur's recall paths: names this recall, for a later rating. */
  injection_id?: string
  /** Set by Plur's recall paths: what extensions returned and did. Absent when none did anything. */
  extensions?: import('./extensions/types.js').ExtensionsResult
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
  /**
   * How many top RRF candidates to feed into the cross-encoder. Larger K
   * means more chances to surface a buried gem but more model passes. The
   * cost is O(K) cross-encoder calls per query. Default 50.
   */
  topK?: number
}

/**
 * Reciprocal Rank Fusion (RRF) merges results from multiple search methods.
 *
 * RRF formula: score(d) = Σ 1 / (k + rank_i(d))
 * where k is a constant (typically 60) and rank_i is the rank in result list i.
 *
 * This gives high-ranked results from ANY method a boost, while naturally
 * handling the case where a result appears in multiple lists (scores add up).
 */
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

/**
 * Fuse the keyword and meaning legs: Reciprocal Rank Fusion with each keyword hit scaled
 * by its query coverage (IDF-weighted share of query words, `ftsScoreDetail`), so a hit
 * sharing one incidental word does not tie with the answer. With one leg, the keyword
 * order is returned as BM25 ranked it.
 */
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
}): Promise<HybridSearchResult> {
  const fused = rrfMergeScored([args.keywordLeg, args.meaningLeg])
  const merged = fused.map(f => f.engram)
  const topScore = merged.length > 0
    ? rrfScoreOf(merged[0].id, [args.keywordLeg.map(h => h.engram), args.meaningLeg.map(h => h.engram)])
    : null
  args.onFused?.({ engrams: merged.slice(0, args.limit), mode: args.mode, embedderError: null, topScore, reranked: 0 })
  const reranked = await applyReranker(merged, args.query, args.rerank)
  return {
    engrams: reranked.engrams.slice(0, args.limit),
    mode: args.mode,
    embedderError: null,
    topScore,
    reranked: reranked.count,
    ranking: {
      pool: reranked.engrams,
      scores: new Map(fused.map(f => [f.engram.id, f.score])),
      closeness: args.closeness,
    },
  }
}

/**
 * RRF-merge result sets and return just the engrams (no scores). For callers
 * that fuse externally-ranked lists and don't need topScore — e.g. the PGLite
 * recall path fusing pgvector hits with BM25 before the rerank stage.
 */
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

/**
 * Same as hybridSearch but returns metadata about whether embeddings
 * actually contributed. Use this when you want to surface a
 * "hybrid-degraded" warning to users instead of silent fallback.
 */
export async function hybridSearchWithMeta(
  engrams: Engram[],
  query: string,
  limit: number,
  storagePath?: string,
  rerank?: RerankOptions,
  /** `signal`: the caller stopped waiting — the embedding
   *  leg stops and does not save its cache. */
  opts?: EmbeddingSearchOptions & {
    /** Called with the fused ranking before the optional rerank, so a caller
     *  that stops waiting keeps it. */
    onFused?: (r: HybridSearchResult) => void
    /** Called with the WHOLE fused list (scores included, past `limit`),
     *  before the rerank. Injection packs from it. */
    onRanking?: (fused: FusedHit[]) => void
    /** False: keyword leg only, no embedder call (mode `bm25-only`). Default true. */
    semantic?: boolean
    /** Override the lexical query rewrite (default: on unless PLUR_QUERY_REWRITE disables it). */
    queryRewrite?: boolean
    /** The instant fading is measured to when equal matches are ordered by strength; the present moment when absent. */
    now?: Date
  },
): Promise<HybridSearchResult> {
  if (engrams.length === 0) {
    return { engrams: [], mode: 'hybrid', embedderError: null, topScore: null, reranked: 0 }
  }

  const exhaustive = isAggregationQuery(query)
  const effectiveLimit = exhaustive ? Math.max(limit, 50) : limit
  const bm25Limit = Math.min(engrams.length, exhaustive ? effectiveLimit * 5 : effectiveLimit * 3)
  const embLimit = Math.min(engrams.length, exhaustive ? effectiveLimit * 3 : effectiveLimit * 2)

  // The LEXICAL leg gets the deterministically rewritten
  // query (interrogative scaffolding + relative-temporal anchors stripped).
  // The embedding leg and the reranker keep the original natural-language
  // query — those models are trained on questions; BM25 is not.
  const rewrite = opts?.queryRewrite ?? !isQueryRewriteDisabled()
  const lexicalQuery = rewrite ? rewriteLexicalQuery(query) : query
  const semantic = opts?.semantic !== false

  const [bm25Hits, meaningHits] = await Promise.all([
    Promise.resolve(searchEngramsScored(engrams, lexicalQuery, bm25Limit)),
    semantic ? embeddingRanking(engrams, query, embLimit, storagePath, opts) : Promise.resolve([]),
  ])
  const embResults = meaningHits.map(h => h.engram)
  const bm25Results = bm25Hits.map(h => h.engram)

  const status = embedderStatus()
  // Three-way mode:
  //   - bm25-only: user opted out (env var or config) — by design, not a fault.
  //   - hybrid-degraded: embeddings were configured to load but failed.
  //   - hybrid: both methods contributed.
  // Empty embResults with no error means "no semantic neighbors above
  // threshold", which is normal — don't flag as degraded.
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

  const merged = fuseLegs(bm25Hits, embResults, undefined, opts?.now, new Map(meaningHits.map(h => [h.engram.id, h.score])))
  opts?.onRanking?.(merged)
  const ranked = merged.slice(0, effectiveLimit)
  // topScore is the plain RRF fusion score of the top candidate (both legs
  // counted in full, the scale the miss-signal threshold is set on), captured
  // BEFORE the optional rerank stage — the miss-signal reasons about fusion
  // strength, not the cross-encoder's reordering.
  const topScore = ranked.length > 0 ? rrfScoreOf(ranked[0].engram.id, [bm25Results, embResults]) : null
  opts?.onFused?.({ engrams: ranked.slice(0, limit).map(s => s.engram), mode, embedderError, topScore, reranked: 0 })
  // Optional cross-encoder rerank: reorders the top-K by joint relevance.
  // Off by default; on failure applyReranker logs + falls back to RRF order, so
  // recall always returns something.
  const reranked = await applyReranker(ranked.map(s => s.engram), query, rerank)
  return {
    engrams: reranked.engrams.slice(0, limit),
    mode,
    embedderError,
    topScore,
    reranked: reranked.count,
    ranking: {
      pool: [...reranked.engrams, ...merged.slice(effectiveLimit).map(s => s.engram)],
      scores: new Map(merged.map(s => [s.engram.id, s.score])),
      ...(meaningHits.length > 0 ? { closeness: new Map(meaningHits.map(h => [h.engram.id, h.closeness])) } : {}),
    },
  }
}

/**
 * Internal: apply the cross-encoder reranker to the top-K of a fused list.
 *
 * - When no reranker is supplied (or the sentinel `off` adapter is supplied)
 *   returns the input order unchanged with count=0.
 * - When the reranker throws (model unavailable, network, etc.) logs a
 *   warning and falls back to the RRF order — recall should always return
 *   something, even when the optional rerank stage fails.
 */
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
      // A mismatch is a non-engagement too — record it so doctor/recall
      // can surface that results are RRF-only despite reranking being on.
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

/**
 * Record a rerank failure and log it loud-once: the first occurrence
 * of a message logs at warning with the classification + remediation pointer;
 * repeats of the same message are demoted to debug so a broken model doesn't
 * flood one warning per query. The runtime tracker keeps the state that
 * plur_doctor and the MCP recall path surface.
 */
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
    // security audit 2026-11-06: PLUR's own model cache, not the HF hub cache.
    ? ` Model cache looks corrupt (truncated download, see #340) — delete ${modelCacheFolder(reranker.modelId)} to force a clean re-download.`
    : ''
  logger.warning(`${base}${hint} Run plur_doctor for diagnosis. Repeats of this failure log at debug level.`)
}
