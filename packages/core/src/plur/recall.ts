import {
  embedderStatus,
  embeddingRanking,
  embeddingSearchWithScores,
  resetEmbedder,
  semanticModelState,
  type EmbedderStatus,
  type MeaningHit,
  type SimilarityResult,
} from '../embeddings.js'
import { legacyStorePrefix, parseNamespacedId, storePrefix } from '../engrams.js'
import type { ExtensionsResult } from '../extensions/types.js'
import { applyFeedbackOrder } from '../feedback-order.js'
import { searchEngrams, searchEngramsScored } from '../fts.js'
import {
  applyReranker,
  elapsedMs,
  hybridSearchWithMeta,
  type HybridRecallTimings,
  type HybridSearchResult,
  type RankingInfo,
  type RerankOptions,
} from '../hybrid-search.js'
import type { Plur } from '../index.js'
import { loadProjectedAndSecondary } from './pack-projection.js'
import { DEGRADED_MESSAGES } from './runtime-state.js'
import {
  applyIntentRouting,
  classifyQuery,
  isIntentRoutingDisabled,
  isQueryRewriteDisabled,
  rewriteLexicalQuery,
  routeForIntent,
  type IntentRoutingProfile,
  type QueryIntent,
} from '../intent/index.js'
import { logger } from '../logger.js'
import { withoutRemoteOnlyQueued } from '../remote-only-rows.js'
import {
  RECALL_BOOKKEEPING_LOCK_WAIT_MS,
  settleBy,
  type RecallRemoteReport,
} from '../remote-recall.js'
import {
  isRerankerEvalStale,
  loadRerankerEvalCache,
  logRerankerEvalAdvisory,
  runRerankerSelfEval,
  saveRerankerEvalResult,
} from '../reranker-eval.js'
import {
  _resetRerankerCache,
  getReranker,
  isRerankerOff,
  rerankerStatus,
  resetRerankerStatus,
  resolveRerankerName,
  type RerankerRuntimeStatus,
} from '../rerankers/index.js'
import { _resetCrossEncoderCaches } from '../rerankers/transformers-cross-encoder.js'
import type { Engram } from '../schemas/engram.js'
import { compileServe, type Requester, type ServableEngram } from '../serve-rule.js'
import type { StorageAdapter, VectorSearchHit } from '../storage-adapter.js'
import { emitMissSignal } from '../telemetry-miss-signal.js'
import type { DegradedReason, RecallOptions } from '../types.js'
import { withoutText } from '../withheld-text.js'
import { PUSHDOWN_MAX_ROUNDS, PUSHDOWN_OVERFETCH } from './helpers.js'
import {
  applyResidualFiltersForRead,
  bookkeepingWithinDeadline,
  fetchRemoteRowsByIds,
  filterEngramsForRead,
  hybridCandidatesForRead,
  matchLegacyPackIdRow,
  matchOldFormIdRow,
  matchPackOriginalIdRow,
  pgliteHybridRecall,
  pgliteSemanticRecall,
  primaryHybridRecall,
  primaryKeywordLeg,
  primarySemanticRecall,
  reactivateRecallResults,
  reactivateWithinDeadline,
  readerFilter,
} from './recall-local.js'
import type { RerankerEvalStatus, RerankerSelfEvalOptions, RerankerSelfEvalResult } from './types.js'

type PostRankOptions = {
  intent?: { intent: QueryIntent; profile: IntentRoutingProfile }
  rerank?: RerankOptions
  ranking?: RankingInfo
  runRerank?: boolean
}

type LocalHybridRankingOptions = {
  rerank?: RerankOptions
  intent?: { intent: QueryIntent; profile: IntentRoutingProfile }
  searchOpts?: Parameters<typeof hybridSearchWithMeta>[5]
  restrict?: Pick<RecallOptions, 'scope' | 'scopes'>
}

export interface RecallMethods {
  /** Fast BM25 keyword search over the local corpus, merged with live remote recall when implicated (`remote: false` keeps it local). */
  recall(query: string, options?: Omit<RecallOptions, 'mode' | 'llm'>): Promise<Engram[]>

  /** {@link recall} plus per-host remote status and completeness metadata, bounded by `deadline_ms`. */
  recallWithMeta(query: string, options?: Omit<RecallOptions, 'mode' | 'llm'>): Promise<KeywordRecallResult>

  /** @internal */
  _rankedByFeedback(info: RankingInfo, limit: number): { engrams: Engram[]; ranking: RankingInfo }

  /** @internal */
  _postRankCandidates(candidates: Engram[], query: string, limit: number, opts: PostRankOptions): Promise<{ engrams: Engram[]; ranking: RankingInfo; reranked?: number }>

  /** @internal */
  _primaryQueryAdapter(): StorageAdapter | null

  /** @internal */
  _primaryHybridAdapter(): StorageAdapter | null

  /** @internal */
  _primaryKeywordLeg(adapter: StorageAdapter, query: string, limit: number, options?: Omit<RecallOptions, 'mode' | 'llm'>, preloadedOutsiders?: Engram[], onScores?: (scores: Map<string, number>) => void): Promise<Engram[]>

  /** @internal */
  _primaryHybridRecall(adapter: StorageAdapter, query: string, limit: number, rerank?: RerankOptions, options?: Omit<RecallOptions, 'mode' | 'llm'>, onFused?: (r: HybridSearchResult) => void, onKeyword?: (engrams: Engram[]) => void, legsOpts?: PrimaryHybridExtra): Promise<{ result: HybridSearchResult } | { fallback: DegradedReason | null }>

  /** Local semantic search via embeddings (routes through PGLite/pgvector or Postgres primary store when active). */
  recallSemantic(query: string, options?: Omit<RecallOptions, 'mode' | 'llm'>): Promise<Engram[]>

  /** Hybrid BM25 + embeddings search merged via RRF (delegates to {@link recallHybridWithMeta}). */
  recallHybrid(query: string, options?: Omit<RecallOptions, 'mode' | 'llm'>): Promise<Engram[]>

  /** Hybrid search with diagnostic metadata (`mode`: `"hybrid"` vs `"hybrid-degraded"`, remote report, ranking info). */
  recallHybridWithMeta(query: string, options?: Omit<RecallOptions, 'mode' | 'llm'>): Promise<HybridSearchResult>

  /** @internal */
  _resolveRerankOptions(rerank?: boolean): Promise<RerankOptions | undefined>

  /** @internal */
  _maybeLogRerankerEvalAdvisory(rerankerName: string): Promise<void>

  /** Run (or return fresh cached) per-store reranker self-eval against RRF-only; persists `.reranker-eval.json`. */
  rerankerSelfEval(options?: RerankerSelfEvalOptions): Promise<RerankerSelfEvalResult>

  /** Read this store's cached reranker self-eval verdict without running a new evaluation, or null if none. */
  rerankerEvalStatus(rerankerName?: string): Promise<RerankerEvalStatus | null>

  /** @internal */
  _resolveIntentProfile(query: string, intentOverride?: QueryIntent): { intent: QueryIntent; profile: IntentRoutingProfile } | undefined

  /** @internal */
  _pgliteHybridRecall(query: string, limit: number, filtered: Engram[], rerank?: RerankOptions, restrict?: Pick<RecallOptions, 'scope' | 'scopes'>, want?: number): Promise<HybridSearchResult>

  /** @internal */
  _permittedVectorHits(search: (limit: number) => Promise<VectorSearchHit[]>, limit: number, want: number, keep: (hits: VectorSearchHit[]) => VectorSearchHit[] | Promise<VectorSearchHit[]>): Promise<VectorSearchHit[]>

  /** @internal */
  _pgliteSemanticRecall(query: string, limit: number, filtered: Engram[], restrict?: Pick<RecallOptions, 'scope' | 'scopes'>): Promise<MeaningHit[]>

  /** @internal */
  _primarySemanticRecall(adapter: StorageAdapter, query: string, limit: number, options?: Omit<RecallOptions, 'mode' | 'llm'>): Promise<MeaningHit[]>

  /** Inspect embedder availability without forcing a model load. */
  embedderStatus(): EmbedderStatus

  /** Reset cached embedder failure state so the next call retries loading. */
  resetEmbedder(): void

  /** Inspect reranker runtime counters and last failure classification. */
  rerankerStatus(): RerankerRuntimeStatus

  /** Reset cached reranker adapter, pipeline, and failure tracker. */
  resetReranker(): void

  /** Local embedding search returning `{ engram, score }[]` with cosine similarity scores. */
  similaritySearch(query: string, options?: { limit?: number; scope?: string; scopes?: string[]; domain?: string; include_replaced?: boolean; requester?: Requester; session?: string; defaultScope?: string | null }): Promise<SimilarityResult[]>

  /** Get one engram by ID across primary and all stores (subject to {@link ServingMethods.mayRead}; forgotten rows omit text). */
  getById(id: string): Promise<Engram | null>

  /** Raw stored row lookup by ID for mutators (forget, promote, pin, resolve); use {@link getById} for display reads. */
  rowForChange(id: string): Promise<Engram | null>

  /** @internal */
  _matchLegacyPackId(engrams: Engram[], id: string): Engram | null

  /** @internal Fallback lookup for legacy pack original IDs; an ID held by the user's own memory never resolves to a pack row. */
  _matchPackOriginalId(engrams: Engram[], id: string): Engram | null

  /** @internal */
  _matchOldFormId(engrams: Engram[], id: string): Engram | null

  /** Get several engrams by ID (primary first, then stores/packs, plus optional remote fetch with `remoteCapability`). */
  getByIds(ids: string[], options?: { remoteCapability?: string; include_replaced?: boolean; requester?: Requester; session?: string; defaultScope?: string | null }): Promise<Engram[]>

  /** Subset of `ids` whose memory was forgotten or removed from its local store. */
  forgottenAmong(ids: readonly string[]): Promise<Set<string>>

  /** @internal */
  _rowsByIds(ids: string[], options?: { remoteCapability?: string }): Promise<Engram[]>

  /** @internal */
  _fetchRemoteByIds(ids: string[], capability: string): Promise<Engram[]>

  /** List active engrams, optionally filtered by scope, domain, strength, expiry, or replacement status. */
  list(options?: { scope?: string; scopes?: string[]; domain?: string; min_strength?: number; include_expired?: boolean; include_replaced?: boolean; requester?: Requester; session?: string }): Promise<Engram[]>

  /** Resolve once constructor-initiated background migrations finish (cheap and idempotent). */
  ready(): Promise<void>

  /** @internal */
  _applyResidualFilters(engrams: Engram[], options?: RecallOptions & { include_expired?: boolean }): Engram[]

  /** @internal Mounted-scope visibility grants; never folded into `options.scopes` authorization allow-list. */
  _grantedScopes(): string[]

  /** @internal */
  _hybridCandidates(query: string, options?: RecallOptions & { include_expired?: boolean }): Promise<Engram[]>

  /** @internal */
  _filterEngrams(options?: RecallOptions & { include_expired?: boolean }): Promise<Engram[]>

  /** @internal Post-recall freshness bookkeeping held to `deadlineAt` so reads never queue behind writers past deadline. */
  _reactivateWithinDeadline(results: Engram[], deadlineAt: number): Promise<void>

  /** @internal */
  _bookkeepingWithinDeadline(deadlineAt: number | undefined, body: (tooLate: () => boolean) => Promise<void>, minRemainingMs?: number): Promise<void>

  /** @internal */
  _reactivateResults(results: Engram[], opts?: { lockWaitMs?: number; deadlineAt?: number; cancel?: { abandoned: boolean } }): Promise<void>

  /** @internal */
  _localHybridRanking(query: string, filtered: Engram[], limit: number, opts: LocalHybridRankingOptions): Promise<HybridSearchResult>
}

/** Injection's additions to {@link RecallMethods._primaryHybridRecall} (#1913). */
export interface PrimaryHybridExtra {
  /** The keyword leg's query, in place of recall's own rewrite. */
  lexicalQuery?: string
  /** Both legs' rows once fused: the keyword ranking, and the meaning hits with their clamped cosine. */
  onLegs?: (keyword: Engram[], meaning: SimilarityResult[]) => void
}

/** What keyword recall answers, with what happened on this call. */
export interface KeywordRecallResult {
  engrams: Engram[]
  remote: RecallRemoteReport
  results_complete: boolean
  local_complete?: boolean
  /** Names this recall, for a later rating (`feedback`'s `injectionId`). */
  injection_id: string
  /** What extensions returned and did. Absent when none did anything. */
  extensions?: ExtensionsResult
}

interface HybridLocalState {
  candidates?: Engram[]
  fused?: HybridSearchResult
  storeKeyword?: Engram[]
  semanticSkipped: string | null
}

function buildKeywordOnlyFallback(query: string, limit: number, cands: Engram[], reason: DegradedReason): HybridSearchResult {
  return {
    engrams: searchEngrams(cands, isQueryRewriteDisabled() ? query : rewriteLexicalQuery(query), limit),
    mode: 'hybrid-degraded',
    embedderError: DEGRADED_MESSAGES[reason],
    degraded_reason: reason,
    topScore: null,
    reranked: 0,
  }
}

function runReactivationBookkeeping(
  plur: Plur,
  engrams: Engram[],
  deadlineAt: number,
  defer?: boolean,
): Promise<void> {
  if (defer) {
    void plur._reactivateWithinDeadline(engrams, deadlineAt).catch(() => {})
    return Promise.resolve()
  }
  return plur._reactivateWithinDeadline(engrams, deadlineAt)
}

function mergeLocalTimings(
  existing: HybridRecallTimings | undefined,
  candidatesMs: number | undefined,
  startedAt: number,
): HybridRecallTimings {
  return {
    ...(existing ?? {}),
    ...(candidatesMs !== undefined ? { candidates_ms: candidatesMs } : {}),
    total_ms: elapsedMs(startedAt),
  }
}

async function runLocalHybridRecall(
  plur: Plur,
  query: string,
  options: Omit<RecallOptions, 'mode' | 'llm'> | undefined,
  limit: number,
  deadlineAt: number,
  localAbort: AbortController,
  state: HybridLocalState,
): Promise<HybridSearchResult> {
  const startedAt = performance.now()
  let candidatesMs: number | undefined
  const searchOpts = {
    signal: localAbort.signal,
    deadlineAt,
    disabled: plur._embeddingsDisabled,
    onFused: (r: HybridSearchResult) => { state.fused = r },
  }
  // In a remote-only folder, hybrid recall never asks the personal primary store's own searches.
  const storeLegs = plur._remoteOnly ? null : plur._primaryHybridAdapter()
  const loadCandidates = async (): Promise<Engram[]> => {
    if (!state.candidates) {
      const cStart = performance.now()
      state.candidates = await plur._hybridCandidates(query, options)
      candidatesMs = elapsedMs(cStart)
    }
    return state.candidates
  }
  if (!storeLegs) await loadCandidates()
  if (plur._remoteOnly) {
    return {
      engrams: searchEngrams(await loadCandidates(), isQueryRewriteDisabled() ? query : rewriteLexicalQuery(query), limit),
      mode: 'bm25-only', embedderError: null, topScore: null, reranked: 0,
      timings: mergeLocalTimings(undefined, candidatesMs, startedAt),
    }
  }
  if (!plur._embeddingsDisabled && await semanticModelState() === 'missing') {
    state.semanticSkipped = 'embedding_model_missing'
    const degraded = buildKeywordOnlyFallback(query, limit, await loadCandidates(), 'embedding_model_missing')
    return { ...degraded, timings: mergeLocalTimings(undefined, candidatesMs, startedAt) }
  }
  const rerank = await plur._resolveRerankOptions(options?.rerank)
  const intent = plur._resolveIntentProfile(query, options?.intentOverride)
  const intentLimit = intent ? Math.max(limit * 2, limit + 10) : limit
  // Shortcut: a pglite-backed store never needs the separate vector index here.
  const pglite = plur._remoteOnly ? null : plur.pgliteAdapter
  let storeFallback: DegradedReason | null = null

  const hybrid = async (n: number, rr?: RerankOptions): Promise<HybridSearchResult> => {
    if (storeLegs) {
      const answered = await plur._primaryHybridRecall(storeLegs, query, n, rr, options, searchOpts.onFused, kw => { state.storeKeyword = kw })
      if ('result' in answered) return answered.result
      storeFallback = answered.fallback
    }
    const filtered = await loadCandidates()
    return pglite
      ? await plur._pgliteHybridRecall(query, n, filtered, rr, options, limit)
      : await hybridSearchWithMeta(filtered, query, n, plur.paths.root, rr, { ...searchOpts, now: plur._now() })
  }

  let result = intent ? await hybrid(intentLimit, undefined) : await hybrid(limit, rerank)
  if (storeFallback !== null) {
    const reason: DegradedReason = storeFallback
    result = { ...result, degraded_reason: result.degraded_reason ?? reason, embedderError: result.embedderError ?? DEGRADED_MESSAGES[reason] }
  }
  const post = await plur._postRankCandidates(result.engrams, query, limit, {
    intent, rerank, ranking: result.ranking, runRerank: Boolean(intent),
  })
  return { ...result, ...post, timings: mergeLocalTimings(result.timings, candidatesMs, startedAt) }
}

// When the recall deadline passes, local results gathered so far are always returned, never an empty answer.
function buildDeadlineHybridFallback(
  query: string,
  limit: number,
  state: HybridLocalState,
): HybridSearchResult | undefined {
  if (state.fused) {
    return { ...state.fused, embedderError: state.fused.embedderError ?? DEGRADED_MESSAGES.reranker_deadline, degraded_reason: 'reranker_deadline' }
  }
  if (state.candidates) return buildKeywordOnlyFallback(query, limit, state.candidates, 'semantic_deadline')
  if (state.storeKeyword) {
    return {
      engrams: state.storeKeyword.slice(0, limit),
      mode: 'hybrid-degraded',
      embedderError: DEGRADED_MESSAGES.semantic_deadline,
      degraded_reason: 'semantic_deadline',
      topScore: null,
      reranked: 0,
    }
  }
  return undefined
}

export const recallMethods: RecallMethods & ThisType<Plur> = {
  async recall(query: string, options?: Omit<RecallOptions, 'mode' | 'llm'>): Promise<Engram[]> {
    return (await this.recallWithMeta(query, options)).engrams
  },

  _rankedByFeedback(info: RankingInfo, limit: number): { engrams: Engram[]; ranking: RankingInfo } {
    let scores = info.scores
    const pool = applyFeedbackOrder(info.pool, e => e, scores, adjusted => { scores = adjusted })
    return { engrams: pool.slice(0, limit), ranking: { ...info, pool, scores } }
  },

  async _postRankCandidates(
    candidates: Engram[],
    query: string,
    limit: number,
    opts: PostRankOptions,
  ): Promise<{ engrams: Engram[]; ranking: RankingInfo; reranked?: number }> {
    let pool = candidates
    let rerankedCount: number | undefined
    const shouldRerank = Boolean(opts.rerank && opts.runRerank !== false)
    if (opts.intent) pool = applyIntentRouting(pool, opts.intent.profile, this._now())
    if (shouldRerank) {
      const reranked = await applyReranker(pool, query, opts.rerank)
      pool = reranked.engrams
      rerankedCount = reranked.count
    }
    let base: RankingInfo
    if (opts.intent || shouldRerank) {
      const head = new Set(pool.map(e => e.id))
      base = { scores: new Map(), ...opts.ranking, pool: [...pool, ...(opts.ranking?.pool ?? []).filter(e => !head.has(e.id))] }
    } else {
      base = opts.ranking ?? { pool, scores: new Map() }
    }
    const ordered = this._rankedByFeedback(base, limit)
    return rerankedCount !== undefined ? { ...ordered, reranked: rerankedCount } : ordered
  },

  async recallWithMeta(callerQuery: string, callerOptions?: Omit<RecallOptions, 'mode' | 'llm'>): Promise<KeywordRecallResult> {
    const deadlineAt = this._recallDeadlineAt(callerOptions)
    return await this._recallThrough(callerQuery, callerOptions, deadlineAt, async ({ query, options, limit }) => {
      const remotePromise = this._startRemoteRecall(callerQuery, callerOptions, deadlineAt)
      // A recall never downloads the embedding model; if missing it answers by keyword.
      const localLeg = async (): Promise<{ engrams: Engram[]; ranking: RankingInfo }> => {
        const depth = Math.max(limit * 3, 50)
        // In a remote-only folder, recall never queries the personal primary store.
        const adapter = this._remoteOnly ? null : this._primaryQueryAdapter()
        let scores: Map<string, number> | undefined
        const pool = adapter
          ? await this._primaryKeywordLeg(adapter, query, depth, options, undefined, s => { scores = s })
          : searchEngramsScored(await this._filterEngrams(options), query, depth).map(h => { (scores ??= new Map()).set(h.engram.id, h.score); return h.engram })
        return this._rankedByFeedback({ pool, scores: scores ?? new Map() }, limit)
      }
      const local = await settleBy(localLeg(), deadlineAt)
      if (local.done && local.error !== undefined) throw local.error
      const localComplete = local.done
      const found = local.done ? local.value : undefined
      const { engrams: merged, remote } = await this._mergeRemoteRecall(found?.engrams ?? [], remotePromise, options, limit, deadlineAt)
      return {
        engrams: merged,
        remote,
        results_complete: localComplete && (remote.state === 'ok' || remote.state === 'not_dialed'),
        ...(localComplete ? {} : { local_complete: false }),
        ...(found && merged === found.engrams ? { ranking: found.ranking } : {}),
      }
    }, result => runReactivationBookkeeping(this, result.engrams, deadlineAt, callerOptions?.deferReactivation))
  },

  async _primaryKeywordLeg(adapter: StorageAdapter, query: string, limit: number, options?: Omit<RecallOptions, 'mode' | 'llm'>, preloadedOutsiders?: Engram[], onScores?: (scores: Map<string, number>) => void): Promise<Engram[]> {
    return primaryKeywordLeg(this, adapter, query, limit, options, preloadedOutsiders, onScores)
  },

  _primaryQueryAdapter(): StorageAdapter | null {
    const s = this._primaryStore as unknown as Partial<StorageAdapter>
    return s?.role === 'primary' && typeof s.searchBM25 === 'function' ? s as StorageAdapter : null
  },

  _primaryHybridAdapter(): StorageAdapter | null {
    const adapter = this._primaryQueryAdapter()
    return adapter && typeof (adapter as Partial<StorageAdapter>).searchVector === 'function' ? adapter : null
  },

  async recallSemantic(callerQuery: string, callerOptions?: Omit<RecallOptions, 'mode' | 'llm'>): Promise<Engram[]> {
    return (await this._recallThrough(callerQuery, callerOptions, undefined, async ({ query, options, limit }) => {
      const rerank = this._remoteOnly ? null : await this._resolveRerankOptions(options?.rerank)
      const intent = this._resolveIntentProfile(query, options?.intentOverride)
      const intentFetch = intent ? Math.max(limit * 2, limit + 10) : limit
      const rerankFetch = rerank ? Math.max(limit, rerank.topK ?? 50) : limit
      const fetchLimit = Math.max(intentFetch, rerankFetch)
      let results: Engram[]
      let hits: MeaningHit[] | undefined
      const primaryAdapter = this._primaryQueryAdapter()
      if (this._remoteOnly) {
        const filtered = await this._filterEngrams(options)
        results = searchEngrams(filtered, isQueryRewriteDisabled() ? query : rewriteLexicalQuery(query), fetchLimit)
      } else if (this.pgliteAdapter) {
        const filtered = await this._filterEngrams(options)
        results = (hits = await this._pgliteSemanticRecall(query, fetchLimit, filtered, options)).map(h => h.engram)
      } else if (primaryAdapter) {
        results = (hits = await this._primarySemanticRecall(primaryAdapter, query, fetchLimit, options)).map(h => h.engram)
      } else {
        const filtered = await this._filterEngrams(options)
        hits = await embeddingRanking(filtered, query, Math.max(fetchLimit, limit * 3, 50), this.paths.root, { disabled: this._embeddingsDisabled })
        results = hits.map(h => h.engram)
      }
      if (intent) {
        const routed = applyIntentRouting(results.slice(0, fetchLimit), intent.profile, this._now())
        results = [...routed, ...results.slice(fetchLimit)]
      }
      if (rerank) {
        const reranked = await applyReranker(results.slice(0, fetchLimit), query, rerank)
        results = [...reranked.engrams, ...results.slice(fetchLimit)]
      }
      return this._rankedByFeedback({
        pool: results,
        scores: new Map(hits?.map(h => [h.engram.id, h.score])),
        ...(hits ? { closeness: new Map(hits.map(h => [h.engram.id, h.closeness])) } : {}),
      }, limit)
    }, r => this._reactivateResults(r.engrams))).engrams
  },

  async recallHybrid(query: string, options?: Omit<RecallOptions, 'mode' | 'llm'>): Promise<Engram[]> {
    const limit = options?.limit ?? 20
    const result = await this.recallHybridWithMeta(query, options)
    if (result.engrams.length === 0 && result.local_complete === false) {
      logger.warning('[plur] recall: the local search did not load its candidates within the recall deadline — this empty result is incomplete, not "no matches".')
    }
    return result.engrams.slice(0, limit)
  },

  async recallHybridWithMeta(callerQuery: string, callerOptions?: Omit<RecallOptions, 'mode' | 'llm'>): Promise<HybridSearchResult> {
    const deadlineAt = this._recallDeadlineAt(callerOptions)
    return await this._recallThrough<HybridSearchResult>(callerQuery, callerOptions, deadlineAt, async ({ query, options, limit }) => {
      const remotePromise = this._startRemoteRecall(callerQuery, callerOptions, deadlineAt)
      const localAbort = new AbortController()
      const state: HybridLocalState = { semanticSkipped: null }

      const local = await settleBy(runLocalHybridRecall(this, query, options, limit, deadlineAt, localAbort, state), deadlineAt)
      let lateFallback: HybridSearchResult | undefined
      if (!local.done) {
        localAbort.abort()
        lateFallback = buildDeadlineHybridFallback(query, limit, state)
      }
      if (local.done && local.error !== undefined) throw local.error
      if (!local.done || state.semanticSkipped !== null) this._maybeFillEmbeddingCache()
      const localComplete = local.done && state.semanticSkipped === null
      let result: HybridSearchResult = local.done
        ? local.value!
        : lateFallback ?? { engrams: [], mode: 'bm25-only', embedderError: null, topScore: null, reranked: 0 }

      const mergedLegs = await this._mergeRemoteRecall(result.engrams, remotePromise, options, limit, deadlineAt)
      mergedLegs.engrams = await this._withUserFacts(query, mergedLegs.engrams, options, limit, deadlineAt)
      result = {
        ...result,
        ranking: mergedLegs.engrams === result.engrams ? result.ranking
          : { pool: mergedLegs.engrams, scores: new Map(), closeness: result.ranking?.closeness },
        engrams: mergedLegs.engrams,
        remote: mergedLegs.remote,
        results_complete: localComplete && (mergedLegs.remote.state === 'ok' || mergedLegs.remote.state === 'not_dialed'),
        ...(local.done || lateFallback ? {} : { local_complete: false }),
      }
      if (result.engrams.length > limit) result = { ...result, engrams: result.engrams.slice(0, limit) }
      return result
    }, async result => {
      await runReactivationBookkeeping(this, result.engrams, deadlineAt, callerOptions?.deferReactivation)
      // Miss signal carries a query fingerprint, never the raw query, and never disturbs recall.
      const oneLeg = result.mode !== 'hybrid'
      if (!(oneLeg && result.engrams.length > 0)) {
        void emitMissSignal({
          query: callerQuery,
          scope: callerOptions?.scope,
          domain: callerOptions?.domain,
          resultCount: result.engrams.length,
          topScore: result.topScore ?? null,
        }).catch(() => {})
      }
    })
  },

  async _resolveRerankOptions(rerank?: boolean): Promise<RerankOptions | undefined> {
    if (rerank === false) return undefined
    if (rerank === true) {
      const envName = resolveRerankerName()
      const name = envName === 'off' ? 'bge-reranker-v2-m3' : envName
      this._reranker = getReranker(name)
      await this._maybeLogRerankerEvalAdvisory(name)
      return { reranker: this._reranker }
    }
    const envName = resolveRerankerName()
    if (envName === 'off') return undefined
    if (!this._reranker || isRerankerOff(this._reranker)) this._reranker = getReranker(envName)
    await this._maybeLogRerankerEvalAdvisory(envName)
    return { reranker: this._reranker }
  },

  async _maybeLogRerankerEvalAdvisory(rerankerName: string): Promise<void> {
    if (this._rerankerEvalAdvisoryDone) return
    this._rerankerEvalAdvisoryDone = true
    try {
      const primary = this._remoteOnly ? null : this._primaryQueryAdapter()
      const total = typeof primary?.count === 'function' ? await primary.count() : (await this._filterEngrams()).length
      logRerankerEvalAdvisory(this.paths.root, rerankerName, total)
    } catch { /* advisory must never break recall */ }
  },

  async rerankerSelfEval(options?: RerankerSelfEvalOptions): Promise<RerankerSelfEvalResult> {
    if (this._activeBinding()) throw this._remoteOnlyError('local-store', undefined, 'Evaluating the reranker')
    const name = options?.reranker ?? resolveRerankerName()
    if (name === 'off') {
      throw new Error('No reranker configured — set PLUR_RERANKER (or pass { reranker }) to run the per-store self-eval.')
    }
    const engrams = await this._filterEngrams()
    if (!options?.force) {
      const cached = loadRerankerEvalCache(this.paths.root)[name]
      if (cached && !isRerankerEvalStale(cached, engrams.length)) return { result: cached, cached: true }
    }
    const adapter = getReranker(name)
    const result = await runRerankerSelfEval(engrams, adapter, { sample: options?.sample, seed: options?.seed, storagePath: this.paths.root, embeddingsDisabled: this._embeddingsDisabled })
    saveRerankerEvalResult(this.paths.root, result)
    return { result, cached: false }
  },

  async rerankerEvalStatus(rerankerName?: string): Promise<RerankerEvalStatus | null> {
    const name = rerankerName ?? resolveRerankerName()
    if (name === 'off') return null
    const cached = loadRerankerEvalCache(this.paths.root)[name]
    if (!cached) return null
    return { result: cached, stale: isRerankerEvalStale(cached, (await this._filterEngrams()).length) }
  },

  _resolveIntentProfile(query: string, intentOverride?: QueryIntent): { intent: QueryIntent; profile: IntentRoutingProfile } | undefined {
    if (isIntentRoutingDisabled()) return undefined
    const intent: QueryIntent = intentOverride ?? classifyQuery(query).intent
    if (intent === 'general') return undefined
    return { intent, profile: routeForIntent(intent) }
  },

  async _permittedVectorHits(search: (limit: number) => Promise<VectorSearchHit[]>, limit: number, want: number, keep: (hits: VectorSearchHit[]) => VectorSearchHit[] | Promise<VectorSearchHit[]>): Promise<VectorSearchHit[]> {
    let fetch = limit
    for (let round = 1; ; round++) {
      const hits = await search(fetch)
      const kept = await keep(hits)
      if (kept.length >= want || hits.length < fetch || round >= PUSHDOWN_MAX_ROUNDS) return kept
      fetch *= PUSHDOWN_OVERFETCH
    }
  },

  async _pgliteHybridRecall(query: string, limit: number, filtered: Engram[], rerank?: RerankOptions, restrict?: Pick<RecallOptions, 'scope' | 'scopes'>, want = 0): Promise<HybridSearchResult> {
    return pgliteHybridRecall(this, query, limit, filtered, rerank, restrict, want)
  },

  async _pgliteSemanticRecall(query: string, limit: number, filtered: Engram[], restrict?: Pick<RecallOptions, 'scope' | 'scopes'>): Promise<MeaningHit[]> {
    return pgliteSemanticRecall(this, query, limit, filtered, restrict)
  },

  async _primarySemanticRecall(adapter: StorageAdapter, query: string, limit: number, options?: Omit<RecallOptions, 'mode' | 'llm'>): Promise<MeaningHit[]> {
    return primarySemanticRecall(this, adapter, query, limit, options)
  },

  async _primaryHybridRecall(adapter: StorageAdapter, query: string, limit: number, rerank?: RerankOptions, options?: Omit<RecallOptions, 'mode' | 'llm'>, onFused?: (r: HybridSearchResult) => void, onKeyword?: (engrams: Engram[]) => void, legsOpts?: PrimaryHybridExtra): Promise<{ result: HybridSearchResult } | { fallback: DegradedReason | null }> {
    return primaryHybridRecall(this, adapter, query, limit, rerank, options, onFused, onKeyword, legsOpts)
  },

  embedderStatus(): EmbedderStatus {
    return embedderStatus(this._embeddingsDisabled
      ? { disabled: true, disabledReason: 'embeddings disabled in config.yaml (embeddings.enabled = false)' }
      : undefined)
  },

  resetEmbedder(): void { resetEmbedder() },
  rerankerStatus(): RerankerRuntimeStatus { return rerankerStatus() },
  resetReranker(): void {
    _resetRerankerCache()
    _resetCrossEncoderCaches()
    resetRerankerStatus()
    this._reranker = null
  },

  async similaritySearch(query: string, options?: { limit?: number; scope?: string; scopes?: string[]; domain?: string; include_replaced?: boolean; requester?: Requester; session?: string; defaultScope?: string | null }): Promise<SimilarityResult[]> {
    if (this._activeBinding()) return []
    const scores = new Map<string, number>()
    const { engrams } = await this._recallThrough(query, options, undefined, async call => {
      const hits = await embeddingSearchWithScores(await this._filterEngrams(call.options), call.query, call.limit, this.paths.root, { disabled: this._embeddingsDisabled })
      for (const h of hits) scores.set(h.engram.id, h.score)
      return { engrams: hits.map(h => h.engram), ranking: { pool: [], scores, closeness: scores } }
    }, async () => {})
    return engrams.map(engram => ({ engram, score: scores.get(engram.id) ?? 0 }))
  },

  async getById(id: string): Promise<Engram | null> {
    const row = await this.rowForChange(id)
    if (!row || !this.mayRead(row)) return null
    return row.status === 'retired' ? withoutText(row) : row
  },

  async rowForChange(id: string): Promise<Engram | null> {
    const engrams = this._remoteOnly ? await this._remoteOnlyVisible() : await this._loadAllEngrams()
    const exact = engrams.find(e => e.id === id)
    if (exact) return exact
    // Namespaced primary lookup never returns a remote-only queued save and returns nothing in remote-only mode.
    const ns = parseNamespacedId(id)
    if (ns && !this._remoteOnly && ns.prefix === storePrefix(this._primaryRefScope())) {
      const own = withoutRemoteOnlyQueued(await this._loadCached(this.paths.engrams)).find(e => e.id === ns.bare)
      if (own) return own
    }
    return this._matchPackOriginalId(engrams, id)
      ?? this._matchLegacyPackId(engrams, id)
      ?? this._matchOldFormId(engrams, id)
  },

  _matchLegacyPackId(engrams: Engram[], id: string): Engram | null { return matchLegacyPackIdRow(engrams, id) },
  _matchPackOriginalId(engrams: Engram[], id: string): Engram | null { return matchPackOriginalIdRow(engrams, id) },
  _matchOldFormId(engrams: Engram[], id: string): Engram | null { return matchOldFormIdRow(engrams, id) },

  async getByIds(ids: string[], options?: { remoteCapability?: string; include_replaced?: boolean; requester?: Requester; session?: string; defaultScope?: string | null }): Promise<Engram[]> {
    const read = { include_replaced: options?.include_replaced, include_expired: true, requester: options?.requester, session: options?.session, defaultScope: options?.defaultScope }
    const decide = compileServe(this._serveRequest('get', read))
    return await this._withoutReplaced((await this._rowsByIds(ids, options)).filter(e => decide(e as ServableEngram).serve), read)
  },

  async forgottenAmong(ids: readonly string[]): Promise<Set<string>> {
    const asked = [...new Set(ids.filter(Boolean))]
    // Results from a query adapter never include a save queued from a remote-only folder.
    const out = new Set<string>()
    if (asked.length === 0) return out
    let rows: Engram[]
    if (this._remoteOnly) {
      rows = await this._remoteOnlyVisible()
    } else {
      const primary = this._primaryStore.loadByIds ? await this._primaryStore.loadByIds(asked) : await this._loadCached(this.paths.engrams)
      const found = new Set(primary.map(e => e.id))
      rows = asked.every(id => found.has(id)) ? primary : [...primary, ...await loadProjectedAndSecondary(this)]
    }
    const byId = new Map<string, Engram>()
    for (const e of rows) if (!byId.has(e.id)) byId.set(e.id, e)
    const teamPrefixes = new Set((this.config.stores ?? []).filter(s => !!s.url && typeof s.scope === 'string')
      .flatMap(s => [storePrefix(s.scope), legacyStorePrefix(s.scope)]))
    const decide = compileServe(this._serveRequest('get', { include_replaced: true, include_expired: true }))
    for (const id of asked) {
      const ns = parseNamespacedId(id, true)
      const row = byId.get(id) ?? this._matchPackOriginalId(rows, id) ?? this._matchLegacyPackId(rows, id) ?? this._matchOldFormId(rows, id)
      if (row ? !decide(row as ServableEngram).serve : !(ns && teamPrefixes.has(ns.prefix))) out.add(id)
    }
    return out
  },

  async _rowsByIds(ids: string[], options?: { remoteCapability?: string }): Promise<Engram[]> {
    const wanted = [...new Set(ids.filter(Boolean))]
    if (wanted.length === 0) return []
    if (this._remoteOnly) {
      const visible = (await this._remoteOnlyVisible()).filter(e => wanted.includes(e.id))
      const seen = new Set(visible.map(e => e.id))
      const missing = wanted.filter(id => !seen.has(id))
      const remote = options?.remoteCapability && missing.length > 0 && !this._remoteOnly.blocked
        ? await this._fetchRemoteByIds(missing, options.remoteCapability)
        : []
      return [...visible, ...remote]
    }
    const primary = withoutRemoteOnlyQueued((await this._loadTargeted(wanted)).filter(e => wanted.includes(e.id)))
    const found = new Set(primary.map(e => e.id))
    let missing = wanted.filter(id => !found.has(id))
    if (missing.length === 0) return primary
    const all = await this._loadAllEngrams()
    const rest = all.filter(e => missing.includes(e.id))
    for (const e of rest) found.add(e.id)
    missing = missing.filter(id => !found.has(id))
    for (const id of missing) {
      const m = this._matchOldFormId(all, id)
      if (m) { rest.push({ ...m, id }); found.add(id) }
    }
    missing = missing.filter(id => !found.has(id))
    for (const id of missing) {
      const m = this._matchLegacyPackId(all, id)
      if (!m) continue
      found.add(id)
      if (!primary.some(e => e.id === m.id) && !rest.some(e => e.id === m.id)) rest.push(m)
    }
    missing = missing.filter(id => !found.has(id))
    const remote = options?.remoteCapability && missing.length > 0
      ? await this._fetchRemoteByIds(missing, options.remoteCapability)
      : []
    return [...primary, ...rest, ...remote]
  },

  async _fetchRemoteByIds(ids: string[], capability: string): Promise<Engram[]> {
    return fetchRemoteRowsByIds(this, ids, capability)
  },

  async list(options?: { scope?: string; scopes?: string[]; domain?: string; min_strength?: number; include_expired?: boolean; include_replaced?: boolean; requester?: Requester; session?: string }): Promise<Engram[]> {
    return await this._filterEngrams({ include_replaced: true, ...options })
  },

  async ready(): Promise<void> { await this._readyPromise },

  _applyResidualFilters(engrams: Engram[], options?: RecallOptions & { include_expired?: boolean }): Engram[] {
    return applyResidualFiltersForRead(this, engrams, options)
  },

  _grantedScopes(): string[] {
    return [...new Set((this.config.stores ?? []).filter(s => s.grant !== false).map(s => s.scope))]
  },

  async _hybridCandidates(query: string, options?: RecallOptions & { include_expired?: boolean }): Promise<Engram[]> {
    return hybridCandidatesForRead(this, query, options)
  },

  async _filterEngrams(options?: RecallOptions & { include_expired?: boolean }): Promise<Engram[]> {
    return filterEngramsForRead(this, options)
  },

  async _reactivateWithinDeadline(results: Engram[], deadlineAt: number): Promise<void> {
    return reactivateWithinDeadline(this, results, deadlineAt)
  },

  async _bookkeepingWithinDeadline(deadlineAt: number | undefined, body: (tooLate: () => boolean) => Promise<void>, minRemainingMs = 0): Promise<void> {
    return bookkeepingWithinDeadline(this, deadlineAt, body, minRemainingMs)
  },

  async _reactivateResults(results: Engram[], opts?: { lockWaitMs?: number; deadlineAt?: number; cancel?: { abandoned: boolean } }): Promise<void> {
    return reactivateRecallResults(this, results, opts)
  },

  async _localHybridRanking(
    query: string,
    filtered: Engram[],
    limit: number,
    opts: LocalHybridRankingOptions,
  ): Promise<HybridSearchResult> {
    const { rerank, intent, searchOpts } = opts
    const intentLimit = intent ? Math.max(limit * 2, limit + 10) : limit
    const pglite = this._remoteOnly || searchOpts?.semantic === false ? null : this.pgliteAdapter
    const hybrid = async (n: number, rr?: RerankOptions): Promise<HybridSearchResult> =>
      pglite
        ? await this._pgliteHybridRecall(query, n, filtered, rr, opts.restrict)
        : await hybridSearchWithMeta(filtered, query, n, this.paths.root, rr, { ...searchOpts, now: this._now() })
    const result = intent ? await hybrid(intentLimit, undefined) : await hybrid(limit, rerank)
    const post = await this._postRankCandidates(result.engrams, query, limit, {
      intent, rerank, ranking: result.ranking, runRerank: Boolean(intent),
    })
    return { ...result, ...post }
  },
}
