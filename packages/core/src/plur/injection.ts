import { makeStoreDir } from '../store-access.js'
import * as fs from 'fs'
import { join } from 'path'
import { embedderStatus, embeddingSearchWithScores, semanticModelState, type SimilarityResult } from '../embeddings.js'
import { computeQueryHash, generateInjectionId, isRecentDuplicateInjection } from '../history.js'
import { Plur } from '../index.js'
import { BOOKKEEPING_RESERVE_MS } from './helpers.js'
import { assignLayer, EXTENSION_LABEL, automaticGate, DEFAULT_GRACE_DAYS, estimateTokens, formatWithLayer, isInjectVisible, pinAlwaysLoads, selectAndSpread, splitWireSections, stripAssociations, stripScoring, type InternalInjectionResult, type ScoredEngram, type WireEngram } from '../inject.js'
import { AFTER_SERVE_RESERVE_TOKENS, CONTEXT_BUDGET_SHARE, renderContext, textTokens } from '../extensions/context-block.js'
import { ExtensionRefusedError } from '../extensions/refused.js'
import type { ServedItem } from '../extensions/types.js'
import type { ServePass } from './serve-pass.js'
import { isEntityDomain } from '../intent/index.js'
import { logger } from '../logger.js'
import {
    type RemoteOnlyStatus
} from '../remote-only.js'
import {
    isRemoteRecallDisabled,
    settleBy, withoutShadowingRows,
    type RemoteRecallResult
} from '../remote-recall.js'
import type { Engram } from '../schemas/engram.js'
import { NO_SESSION } from '../session-scopes.js'
import { resolveScopeTarget } from '../store-resolver.js'
import { normalizeEndpointUrl } from '../store/remote-store.js'
import { withLock } from '../file-lock.js'
import type { DegradedReason, InjectionResult, InjectOptions } from '../types.js'

import { fuseLegs, type FusedHit, type RerankOptions } from '../hybrid-search.js'
import { parseNamespacedId, type LoadedPack } from '../engrams.js'
import { UNIFIED_RECALL_LIMIT, type RankedCandidate, type UnifiedPool, type UnifiedResult, buildInjectionQuery, buildUnifiedPool, injectionPoolSize, orderRecallCandidates, packUnified } from '../inject-unified.js'
import { isQueryRewriteDisabled, rewriteLexicalQuery } from '../intent/index.js'
import { scoresInOrder } from '../feedback-order.js'
import { searchEngramsScored } from '../fts.js'
import { withoutRemoteOnlyQueued } from '../remote-only-rows.js'
import type { StorageAdapter } from '../storage-adapter.js'
import type { RecallOptions } from '../types.js'
import { isRerankerOff } from '../rerankers/index.js'
import { pinnedShareRatio } from '../inject.js'
import { resolveInjectionOverhaul } from '../schemas/config.js'
import { DEFAULT_INJECTION_BUDGET } from '../schemas/config.js'
/**
 * A primary query store's ranking for one injection (#1913): recall's order
 * from the store's own searches, routed, reranked and feedback-ordered as
 * recall orders it, with the fusion scores the relevance signals read.
 */
export interface StoreRanking {
  /** Candidate ids in rank order. */
  order: string[]
  /** Per id: the fused score, keyword score and query coverage. */
  fused: Map<string, FusedHit>
  /** The reranker's score per id, when it ran. */
  rerankScores: Map<string, number>
  /** Set when the meaning leg did not contribute (deadline). */
  degraded?: UnifiedResult['ranking_degraded']
}

/** {@link StoreRanking} plus the rows: the injection's candidate pool on a primary query store. */
export interface StoreInjectionPool extends StoreRanking {
  /** Searched rows, pinned rows, replacements of searched rows, and the rows outside the primary store. */
  engrams: Engram[]
  /** Clamped cosine per id from the store's meaning search, when it ran. */
  meaning?: Map<string, number>
}

/** Whether the lexical query is rewritten for this injection (off in the hook path unless configured). */
function injectionQueryRewrite(options: InjectOptions | undefined): boolean {
  const envRewrite = (process.env.PLUR_QUERY_REWRITE ?? '').toLowerCase()
  return options?.query_rewrite
    ?? (options?.source === 'hook' ? envRewrite === 'on' || envRewrite === '1' || envRewrite === 'true' : !isQueryRewriteDisabled())
}

/**
 * The configured reranker under the injection's hard time cap, and the scores
 * it gave (by statement). Undefined `rerank` when none is configured.
 */
async function cappedInjectionReranker(plur: Plur, options: InjectOptions | undefined, deadlineAt: number | undefined): Promise<{ rerank?: RerankOptions; rerankByText: Map<string, number> }> {
  const rerankByText = new Map<string, number>()
  // The reranker runs only when configured (PLUR_RERANKER or rerank: true),
  // as recall runs it, but under a hard time cap; past it the fused order stands.
  const rerankOpts = plur._remoteOnly ? undefined : await plur._resolveRerankOptions(options?.rerank)
  if (!rerankOpts?.reranker || isRerankerOff(rerankOpts.reranker)) return { rerankByText }
  const inner = rerankOpts.reranker
  const capMs = parseInt(process.env.PLUR_INJECT_RERANK_CAP_MS ?? '', 10) || (options?.source === 'hook' ? 1500 : 10_000)
  const capped = Object.create(inner) as typeof inner & { scoreBatch: typeof inner.scoreBatch }
  capped.scoreBatch = async (q: string, docs: string[]) => {
    const capAt = Math.min(deadlineAt ?? Number.POSITIVE_INFINITY, Date.now() + capMs)
    const res = await settleBy(inner.scoreBatch(q, docs), capAt)
    if (!res.done) throw new Error(`reranker did not answer within the ${capMs} ms injection cap`)
    if (res.error !== undefined) throw res.error
    const scores = res.value!
    docs.forEach((d, i) => rerankByText.set(d, scores[i]))
    return scores
  }
  return { rerank: { ...rerankOpts, reranker: capped }, rerankByText }
}

/** Reciprocal-rank fusion of id lists; ties keep first-seen order. */
function rrfOrder(lists: string[][], k = 60): string[] {
  const score = new Map<string, number>()
  for (const list of lists) list.forEach((id, rank) => score.set(id, (score.get(id) ?? 0) + 1 / (k + rank + 1)))
  return [...score.keys()].sort((a, b) => score.get(b)! - score.get(a)!)
}

export interface InjectionMethods {
  /** Scored injection within token budget (BM25 only). Returns formatted strings. */
  inject(task: string, options?: InjectOptions): Promise<InjectionResult>

  /**
   * Whether the remote-only folder's team server served this read
   * (`InjectionResult.remote_only`). Adapters say so, once per session, when
   * it did not: the session then has no memory, by design — never a silent
   * fallback to the personal store.
   */
  /** @internal */
  _remoteOnlyStatus(remote: RemoteRecallResult | null | undefined): RemoteOnlyStatus

  /** Scored injection with embedding boost when available. Falls back to BM25 if embeddings not installed. */
  injectHybrid(task: string, options?: InjectOptions): Promise<InjectionResult>

  /** @internal */
  _corpusMeaningBoosts(query: string, options: InjectOptions | undefined, unifiedSelection: boolean, signal: AbortSignal | undefined, deadlineAt: number | undefined): Promise<Map<string, number> | undefined>

  /** @internal */
  _formatInjection(task: string, options?: InjectOptions, embeddingBoosts?: Map<string, number>, remote?: { engrams: Engram[]; boosts: Map<string, number> }, deadlineAt?: number, intentTask?: string, pass?: ServePass | null): Promise<InjectionResult>

  /** The selection mode for an injection: the per-call override, else `injection.mode` (default unified). */
  /** @internal */
  _injectionMode(options?: InjectOptions): 'legacy' | 'unified'

  /**
   * The injection settings, with defaults applied —
   * for adapters that build the query or report the gate (the Claude Code
   * hook reads `query_min_terms`).
   */
  injectionSettings(): ReturnType<typeof resolveInjectionOverhaul>

  /**
   * Unified selection: the gates over the whole visible store,
   * then recall's own ranking — the SAME local search `recallHybridWithMeta`
   * runs (`_localHybridRanking`: BM25 over the rewritten query and the
   * meaning leg fused by RRF, intent routing, the reranker when configured,
   * here under a hard time cap) over recall's candidate set — then the
   * always-on slot, the prohibition slice and the task list packed into the
   * budget. The task list is recall's top-K after the gates; when gates and
   * caps leave it short, the search is asked deeper and the new candidates
   * are appended after recall's order (never re-sorted into it).
   *
   * No bookkeeping here: no reactivation, frequency or co_accessed
   * writes. `_formatInjection` records the injection itself, once.
   * `meaning` (raw cosine per id, from `injectHybrid`) feeds only the relevance
   * signals and the prohibition floor; its presence also says the meaning
   * leg may run.
   */
  /** @internal */
  _selectUnified(task: string, options: InjectOptions | undefined, engrams: Engram[], packs: LoadedPack[], budget: number, meaning: Map<string, number> | undefined, deadlineAt: number | undefined, intentTask?: string, storeRanking?: StoreRanking, pass?: ServePass | null): Promise<UnifiedResult>

  /** The answer of an injection an extension refused: no memory, and a warning that says who refused it. */
  /** @internal */
  _refusedInjection(err: unknown): InjectionResult

  /**
   * The steps between a selection and its text when extensions take part:
   * memories asked for by id, `filterServed`, then the serving rule on every
   * row, then `afterServe`. Returns the sections as they are to be written.
   */
  /** @internal */
  _finishInjection(pass: ServePass, result: InternalInjectionResult, included: Engram[], options: InjectOptions | undefined, budget: number, contextTokens: number, meaning: ReadonlyMap<string, number> | undefined): Promise<{ result: InternalInjectionResult; context: string[] }>

  /**
   * The primary query store injection takes its candidates from (#1913): one
   * that searches by keyword and by meaning itself (`_primaryHybridAdapter`)
   * and offers the pinned-engram read (`loadPinned`) and the read by id
   * (`loadByIds`). Null in a remote-only folder and for every other store,
   * which keep the whole-store read.
   */
  /** @internal */
  _injectionStore(): StorageAdapter | null

  /**
   * The candidate pool from the store's own searches, the route hybrid recall
   * takes (`_primaryHybridRecall`, #1787), sized from the budget
   * (`injectionPoolSize`), plus the pinned rows (`loadPinned`), the rows that
   * replace a found row (`loadByIds`), and the rows outside the primary store
   * (other stores, packs). Reads no row beyond those. Writes nothing.
   * Null when the store cannot answer by meaning though the embedder works
   * (vectors still missing, a failed search): the caller then takes the
   * whole-store path, as recall does.
   */
  /** @internal */
  _storeInjectionPool(store: StorageAdapter, query: string, options: InjectOptions | undefined, budget: number, semantic: boolean, deadlineAt: number | undefined): Promise<StoreInjectionPool | null>
}

export const injectionMethods: InjectionMethods & ThisType<Plur> = {
  async inject(task: string, options?: InjectOptions): Promise<InjectionResult> {
    // The query searched with — the task, extended by the caller's
    // session context when it passed one. Recorded on the result only then.
    let pass: ServePass | null
    try { pass = await this._servePass('inject', task, options, { budget: options?.budget ?? this.config.injection_budget ?? DEFAULT_INJECTION_BUDGET }) } catch (err) { return this._refusedInjection(err) }
    const callerQuery = buildInjectionQuery(task, options?.query_context)
    const query = pass ? pass.searchText(callerQuery) : callerQuery
    const local = pass ? pass.narrowed(options) : options
    if (this._remoteOnly) {
      // remote-only: there is no local store to inject from, so even the
      // keyword path dials the folder's team server (one call, bounded by
      // remote_timeout_ms and the same end-to-end deadline as injectHybrid).
      // Elsewhere inject() stays local-only.
      const deadlineAt = this._recallDeadlineAt(options)
      const remotePromise = this._startRemoteRecall(task, {
        scope: options?.scope,
        scopes: options?.scopes,
        session: options?.session_id,
        remote: options?.remote,
        remote_timeout_ms: options?.remote_timeout_ms,
      }, deadlineAt)
      const { result: remoteResult, report } = await this._awaitRemote(remotePromise, deadlineAt)
      const remote = this._remoteInjectCandidates(remoteResult, local)
      const result = await this._formatInjection(query, local, undefined, remote, deadlineAt, task, pass)
      result.remote = report
      result.remote_only = this._remoteOnlyStatus(remoteResult)
      if (query !== task) result.query = query
      return result
    }
    const result = await this._formatInjection(query, local, undefined, undefined, undefined, task, pass)
    if (query !== task) result.query = query
    return result
  },

  _remoteOnlyStatus(remote: RemoteRecallResult | null | undefined): RemoteOnlyStatus {
    const ro = this._remoteOnly!
    const base = { folder: ro.folder, scope: ro.scope }
    if (!ro.scope) return { ...base, served: false, reason: 'no-scope' }
    // The store a write to the folder's scope goes to: the shared resolver.
    const target = resolveScopeTarget(ro.scope, this.config.stores ?? [])
    const store = target.kind === 'remote' && target.writable ? target.entry : undefined
    if (!store?.url) return { ...base, served: false, reason: 'no-store' }
    let host = store.url
    try { host = new URL(store.url).host } catch { /* keep as configured */ }
    if (!remote) return { ...base, host, served: false, reason: isRemoteRecallDisabled() ? 'disabled' : 'not-dialled' }
    const key = normalizeEndpointUrl(store.url)
    const outcome = remote.outcomes.find(o => normalizeEndpointUrl(o.url) === key)
    if (!outcome) return { ...base, host, served: false, reason: 'not-dialled' }
    return outcome.state === 'ok' ? { ...base, host, served: true } : { ...base, host, served: false, reason: outcome.state }
  },

  async injectHybrid(task: string, options?: InjectOptions): Promise<InjectionResult> {
    const deadlineAt = this._recallDeadlineAt(options)
    let pass: ServePass | null
    try { pass = await this._servePass('inject', task, options, { budget: options?.budget ?? this.config.injection_budget ?? DEFAULT_INJECTION_BUDGET, deadlineAt }) } catch (err) { return this._refusedInjection(err) }
    const local = pass ? pass.narrowed(options) : options
    // Local legs search with the task extended by the caller's session
    // context, or with the text an extension gave; the remote leg is sent the
    // task alone (no extra text leaves this machine).
    const callerQuery = buildInjectionQuery(task, options?.query_context)
    const query = pass ? pass.searchText(callerQuery) : callerQuery
    // The remote leg starts FIRST and runs in parallel with the local
    // embedding work below, so a prompt costs at most ONE remote call per
    // host. Bounded by the same end-to-end deadline as recall.
    const remotePromise = this._startRemoteRecall(task, {
      scope: options?.scope,
      // The authorization allow-list bounds dialing too.
      scopes: options?.scopes,
      // The inject's session (same id plur_session_start minted for
      // co_injection provenance) doubles as the dialing-context key: the
      // session default scope drives org-affinity when no explicit scope is
      // given, so a mid-session scope switch redials the right org's hosts.
      // `dial_session`: the workspace's scope for a read with no
      // session default of its own; never recorded as a session.
      session: options?.dial_session ?? options?.session_id,
      remote: options?.remote,
      remote_timeout_ms: options?.remote_timeout_ms,
      remote_project: options?.remote_project,
    }, deadlineAt)
    // Use actual cosine similarity scores as boosts so the 0.5 threshold in
    // selectAndSpread is meaningful; rank-based boosts would give the top
    // result a full boost even when its cosine is low.
    let embeddingBoosts: Map<string, number> | undefined
    // Why the semantic leg did not contribute, when it did not. `embed()`
    // swallows an embedder failure and returns null, so without this the
    // injection would silently run on keyword matching only.
    let embedFailure: string | null = null
    // Stops the abandoned semantic leg's remaining work (the embeddings cache
    // save in particular) once the deadline has passed.
    const semanticAbort = new AbortController()
    /** The model is not on disk: keyword only, never a download. */
    let modelMissing = false
    // Unified selection fuses the raw similarities with the
    // keyword ranking itself and runs intent routing and the reranker on the
    // FUSED list; the cosine-stage reranker and intent boosts below are the
    // legacy selection's.
    const unifiedSelection = this._injectionMode(options) === 'unified'
    // A primary query store answers the meaning leg with its own search
    // inside _formatInjection (#1913): no corpus read here.
    const storePath = this._injectionStore() !== null
    const semanticLeg = async (): Promise<void> => {
    // remote-only: no embedder (see recallSemantic).
    if (this._remoteOnly) return
    if (await semanticModelState() === 'missing') { modelMissing = true; return }
    // An empty map says the meaning leg may run; the store fills it.
    if (storePath) { embeddingBoosts = new Map(); return }
    try {
      embeddingBoosts = await this._corpusMeaningBoosts(query, local, unifiedSelection, semanticAbort.signal, deadlineAt)
    } catch (err) {
      // Continue without boosts — but say so.
      embedFailure = (err as Error)?.message ?? String(err)
      logger.warning(`[plur] injectHybrid: embeddings failed (${embedFailure}) — keyword-only injection.`)
    }
    }
    // The semantic leg (corpus load, embedder, reranker) is bounded by the
    // deadline; past it the injection runs on keyword matching and says so.
    const semantic = await settleBy(semanticLeg(), deadlineAt)
    const semanticComplete = semantic.done && !modelMissing
    if (!semanticComplete) this._maybeFillEmbeddingCache()
    if (!semanticComplete) {
      semanticAbort.abort()
      embeddingBoosts = undefined
    }
    const boosts = embeddingBoosts
    // A swallowed failure shows in the embedder's status. Embeddings the USER
    // turned off (`disabled`) are a choice, not a degradation: never flagged.
    let st = embedderStatus()
    if (semanticComplete && !embedFailure && !st.disabled && !st.available) embedFailure = st.lastError ?? 'embedder unavailable'
    // Server rows join the candidate pool + boost channel. Visibility/
    // authorization run over them INSIDE _remoteInjectCandidates, before any
    // boost exists to resurrect a scope-excluded row.
    const { result: remoteResult, report } = await this._awaitRemote(remotePromise, deadlineAt)
    const remote = this._remoteInjectCandidates(remoteResult, local)
    const result = await this._formatInjection(query, local, boosts, remote, deadlineAt, task, pass)
    // On the store path the query is embedded inside _formatInjection: the
    // embedder's state is read after it.
    if (storePath) {
      st = embedderStatus()
      if (semanticComplete && !embedFailure && !st.disabled && !st.available) embedFailure = st.lastError ?? 'embedder unavailable'
    }
    if (query !== task) result.query = query
    // What the server leg did on THIS call, as on recall.
    result.remote = report
    if (this._remoteOnly) result.remote_only = this._remoteOnlyStatus(remoteResult)
    // Store path: a meaning search cut by the deadline leaves the result incomplete, as on recall.
    const storeCut = storePath && result.degraded_reason === 'semantic_deadline'
    result.results_complete = semanticComplete && !storeCut && (report.state === 'ok' || report.state === 'not_dialed')
    if (!semanticComplete) {
      // Cut by the deadline — not an embedder fault, so no operator log line.
      if (st.disabled) {
        result.mode = 'bm25-only'
      } else {
        const reason: DegradedReason = modelMissing ? 'embedding_model_missing' : 'semantic_deadline'
        result.mode = 'hybrid-degraded'
        result.embedder_error = Plur.DEGRADED_MESSAGES[reason]
        result.degraded_reason = reason
      }
      return result
    }
    // Reported as structured fields mirroring `HybridSearchResult`, not as a
    // `warnings` line: `warnings` is rendered into the injected context on
    // every prompt, and an install without the model would repeat the same
    // line forever. Logged once per process for an operator.
    if (embedFailure) {
      result.mode = 'hybrid-degraded'
      result.embedder_error = embedFailure
      if (!Plur._injectDegradedLogged) {
        Plur._injectDegradedLogged = true
        logger.warning(`[plur] injectHybrid: embedder unavailable (${embedFailure}) — injecting by keyword match only.`)
      }
    } else if (result.mode !== 'hybrid-degraded') {
      // A degraded ranking leg (unified selection) already set
      // `hybrid-degraded` with its reason; it is kept.
      result.mode = st.disabled ? 'bm25-only' : 'hybrid'
    }
    return result
  },

  // The meaning leg over the whole read corpus: PGLite's vector search when
  // active, else the embeddings cache; then, for the legacy selection, the
  // cosine-stage reranker and the intent boosts. Throws when the embedder fails.
  async _corpusMeaningBoosts(query: string, options: InjectOptions | undefined, unifiedSelection: boolean, signal: AbortSignal | undefined, deadlineAt: number | undefined): Promise<Map<string, number> | undefined> {
    // remote-only: the read corpus (team store rows + packs), and no PGLite
    // index, which mirrors the personal store.
    const engrams = (await this._readCorpus()).filter(e => e.status === 'active')
    // Nothing to compare with: a search that found nothing, not one that did not run.
    if (engrams.length === 0) return embedderStatus().available ? new Map() : undefined
    // Route through PGLite/pgvector when active, intersecting hits
    // with the YAML-rooted `engrams` set; else the JSON cache path.
    let results: SimilarityResult[] = []
    if (this.pgliteAdapter && !this._remoteOnly) {
      const { embed } = await import('../embeddings.js')
      const queryVec = await embed(query, 'query')
      if (queryVec) {
        try {
          // Scope-restricted in-query, same reason as the recall legs. Less
          // acute here because `limit` is `engrams.length` rather than a
          // small k, so there is no cut for permitted rows to fall below;
          // passing it keeps every vector path consistent and safe if that
          // limit changes.
          const hits = await this.pgliteAdapter!.searchVector(queryVec, engrams.length, { scopes: options?.scopes })
          if (hits.length > 0) {
            const allowed = new Map<string, Engram>(engrams.map(e => [e.id, e]))
            for (const hit of hits) {
              const e = allowed.get(hit.engram.id)
              if (e) results.push({ engram: e, score: Math.max(0, Math.min(1, hit.score)) })
            }
          }
        } catch (err) {
          logger.warning(`[plur] PGLite searchVector failed in injectHybrid: ${(err as Error).message}.`)
        }
      }
    }
    if (results.length === 0) {
      results = await embeddingSearchWithScores(engrams, query, engrams.length, this.paths.root, { signal: signal, deadlineAt })
    }
    // Cross-encoder rerank stage: replace the cosine boosts for the
    // top-K with the reranker's relevance, min-max normalized into [0,1] so
    // the selectAndSpread 0.5 threshold stays meaningful. Off by default.
    const rerank = unifiedSelection ? undefined : await this._resolveRerankOptions(options?.rerank)
    if (rerank && results.length > 0) {
      const topK = Math.max(1, Math.min(results.length, rerank.topK ?? 50))
      const head = results.slice(0, topK)
      try {
        const scores = await rerank.reranker!.scoreBatch(query, head.map(r => r.engram.statement))
        if (scores.length === head.length) {
          const min = Math.min(...scores)
          const max = Math.max(...scores)
          const span = max - min
          for (let i = 0; i < head.length; i++) {
            const normalized = span > 0 ? (scores[i] - min) / span : 0.5
            head[i] = { engram: head[i].engram, score: normalized }
          }
          head.sort((a, b) => b.score - a.score)
          results = [...head, ...results.slice(topK)]
        }
      } catch (err) {
        logger.warning(`[plur] injectHybrid reranker "${rerank.reranker!.name}" failed: ${(err as Error).message}. Falling back to cosine boosts.`)
      }
    }
    let embeddingBoosts: Map<string, number> | undefined
    if (results.length > 0) {
      embeddingBoosts = new Map()
      for (const r of results) {
        embeddingBoosts.set(r.engram.id, r.score)
      }
    }
    // Intent-aware boost: modest (<=1.5x) upweight for engrams matching
    // the query intent. Boost cap stays 1.0 so the 0.5 threshold keeps meaning.
    const intent = unifiedSelection ? undefined : this._resolveIntentProfile(query, options?.intentOverride)
    if (intent && embeddingBoosts) {
      for (const e of results.map(r => r.engram)) {
        let mult = 1.0
        if (intent.profile.entityBoost !== 1.0 && isEntityDomain(e.domain)) {
          mult *= intent.profile.entityBoost
        }
        if (intent.profile.episodeBoost !== 1.0 && Array.isArray(e.episode_ids) && e.episode_ids.length > 0) {
          mult *= intent.profile.episodeBoost
        }
        if (intent.profile.recencyBoost !== 1.0) {
          const ts = e.activation?.last_accessed ?? e.temporal?.learned_at
          if (ts) {
            const days = (this._now().getTime() - Date.parse(ts)) / (1000 * 60 * 60 * 24)
            if (Number.isFinite(days) && days >= 0) {
              const r = Math.exp(-days / 30) // half-life ~30 days
              mult *= 1.0 + r * (intent.profile.recencyBoost - 1.0)
            }
          }
        }
        if (mult !== 1.0) {
          const cur = embeddingBoosts.get(e.id) ?? 0
          embeddingBoosts.set(e.id, Math.min(1.0, cur * mult))
        }
      }
    }
    return embeddingBoosts
  },

  async _formatInjection(task: string, options?: InjectOptions, embeddingBoosts?: Map<string, number>, remote?: { engrams: Engram[]; boosts: Map<string, number> }, deadlineAt?: number, intentTask?: string, pass?: ServePass | null): Promise<InjectionResult> {
    const wholeBudget = options?.budget ?? this.config.injection_budget ?? DEFAULT_INJECTION_BUDGET
    // What extensions add comes out of the caller's budget before memories are
    // chosen: their text, and the memories they asked for by id, each at most
    // a quarter of it.
    let budget = wholeBudget
    let contextTokens = 0
    let included: Engram[] = []
    if (pass) {
      const share = Math.max(0, Math.floor(wholeBudget * CONTEXT_BUDGET_SHARE))
      const text = renderContext(pass.plan.context, share).tokens
      contextTokens = pass.has.after ? Math.min(share, text + AFTER_SERVE_RESERVE_TOKENS) : text
      let spent = 0
      for (const e of await pass.included(options, new Set())) {
        const cost = estimateTokens(e as ScoredEngram)
        if (spent + cost > share) continue
        spent += cost
        included.push(e)
      }
      budget = wholeBudget - contextTokens - spent
    }
    // A primary query store: candidates from its own searches (#1913).
    // Elsewhere — and when the store cannot answer by meaning — the read corpus.
    const injectionStore = this._injectionStore()
    const storePool = injectionStore
      ? await this._storeInjectionPool(injectionStore, task, options, budget, embeddingBoosts !== undefined && !embedderStatus().disabled, deadlineAt)
      : null
    // remote-only: team store rows + packs, never the personal store.
    let allEngrams = storePool ? storePool.engrams : await this._readCorpus()
    // The store could not answer by meaning (#1967 review): its promise to fill
    // the meaning channel falls to the whole-corpus meaning leg, as before #1913.
    let fallbackDegraded: StoreRanking['degraded']
    if (injectionStore && !storePool && embeddingBoosts !== undefined && embeddingBoosts.size === 0 && !embedderStatus().disabled) {
      const leg = this._corpusMeaningBoosts(task, options, this._injectionMode(options) === 'unified', undefined, deadlineAt)
      const settled: { done: boolean; value?: Map<string, number>; error?: unknown } = deadlineAt === undefined
        ? await leg.then(value => ({ done: true as const, value }), (error: unknown) => ({ done: true as const, error }))
        : await settleBy(leg, deadlineAt)
      if (!settled.done) {
        embeddingBoosts = undefined
        fallbackDegraded = { embedder_error: Plur.DEGRADED_MESSAGES.semantic_deadline, degraded_reason: 'semantic_deadline' }
      } else if (settled.error !== undefined) {
        embeddingBoosts = undefined
        fallbackDegraded = { embedder_error: (settled.error as Error)?.message ?? String(settled.error) }
      } else {
        embeddingBoosts = settled.value ?? new Map()
      }
    }
    const allPacks = this._remoteOnly?.blocked ? [] : this._loadInstalledPacks()
    if (storePool?.meaning) {
      // The store's cosines feed the same channel the in-memory meaning leg fills.
      const merged = new Map(embeddingBoosts ?? [])
      for (const [id, v] of storePool.meaning) merged.set(id, Math.max(v, merged.get(id) ?? 0))
      embeddingBoosts = merged
    }
    let storeOrder = storePool?.order

    if (remote && remote.engrams.length > 0) {
      // A row with the id of a memory on this machine does not take its place, or lend it a boost.
      const rows = withoutShadowingRows(await this._withoutPrimaryShadows(remote.engrams), allEngrams)
      const kept = new Set(rows.map(e => e.id))
      remote = { engrams: rows, boosts: new Map([...remote.boosts].filter(([id]) => kept.has(id))) }
    }
    if (remote && remote.engrams.length > 0) {
      const { boosts: serverBoosts } = remote
      // Candidate-pool dedup by namespaced id — the SERVER copy wins (fresher
      // than any peek-cache copy of the same remote row that
      // _loadSecondaryAndPacks may have merged in).
      const serverIds = new Set(remote.engrams.map(e => e.id))
      allEngrams = [...allEngrams.filter(e => !serverIds.has(e.id)), ...remote.engrams]
      // Boost-channel entry. The map is SHARED with the local cosine/reranker
      // writes — collision rule is max-merge, so neither channel can lower
      // the other's signal.
      if (embeddingBoosts) {
        for (const [id, boost] of remote.boosts) {
          const cur = embeddingBoosts.get(id)
          embeddingBoosts.set(id, cur === undefined ? boost : Math.max(cur, boost))
        }
      } else {
        embeddingBoosts = remote.boosts
      }
      // Store path: the server's rows are fused into the store's order (RRF),
      // highest server score first.
      if (storeOrder) {
        const serverOrder = [...remote.engrams].sort((a, b) => (serverBoosts.get(b.id) ?? 0) - (serverBoosts.get(a.id) ?? 0)).map(e => e.id)
        storeOrder = rrfOrder([storeOrder, serverOrder])
      }
    }

    // Permitted-scope allow-list — AUTHORIZATION, applied before selection.
    // `options.scope` is only a VISIBILITY filter that passes the whole
    // personal family; without this, a multi-tenant caller would leak every
    // principal's personal engrams into others' context. Exact membership like
    // `ScopeRestriction`: absent = unrestricted, `[]` = nothing, else the list
    // with no hierarchy expansion. Packs are filtered too (no exemption).
    const permitted = options?.scopes
    const inScope = (e: Engram): boolean => permitted === undefined || permitted.includes(e.scope)
    // Pack engrams are carried by `packs`, NOT by this array.
    //
    // `_loadAllEngrams` merges installed-pack engrams into the corpus (stamped
    // `_pack`) for recall. Left in here, `selectAndSpread` would score every
    // pack engram twice, once under personal-loop rules never meant for it
    // (the pack loop uses `packMatchTerms` and MAX_PER_PACK), competing for the
    // token budget and inflating `total_injections`.
    const withoutPacks = allEngrams.filter(e => (e as { _pack?: string })._pack === undefined)
    const engrams = permitted === undefined ? withoutPacks : withoutPacks.filter(inScope)
    const packs = permitted === undefined
      ? allPacks
      : allPacks
        .map(p => ({ ...p, engrams: p.engrams.filter(inScope) }))
        .filter(p => p.engrams.length > 0)

    const selection = this._injectionMode(options)
    const includePinned = options?.include_pinned !== false
    let relevance: InjectionResult['relevance']
    let taskIds: string[] | undefined

    const unifiedResult = selection === 'unified'
      ? await this._selectUnified(task, options, engrams, packs, budget, embeddingBoosts, deadlineAt, intentTask,
        storePool ? { ...storePool, order: storeOrder! } : undefined, pass)
      : null
    if (unifiedResult) { relevance = unifiedResult.relevance; taskIds = unifiedResult.task_ids }
    const admit = pass ? { admit: (e: Engram): boolean => pass.matches(e) && (e.pinned === true || pass.closeEnough(e.id, embeddingBoosts)) } : {}
    const legacySelection = (more: { onScored?: (s: ReadonlyArray<{ id: string; score: number }>) => void; rescored?: ReadonlyMap<string, number> } = {}): InternalInjectionResult => selectAndSpread(
      {
        prompt: task,
        ...(intentTask !== undefined ? { intentPrompt: intentTask } : {}),
        scope: options?.scope,
        // Mounted-scope visibility grants: scopes from config.stores
        // pass the `scope` VISIBILITY filter inside scoreEngram like the
        // personal family. Deliberately independent of the `permitted`
        // authorization filter above — grants never widen `options.scopes`.
        grantedScopes: this._grantedScopes(),
        maxTokens: budget,
      },
      engrams,
      packs,
      {
        spread_cap: this.config.injection?.spread_cap,
        spread_budget: this.config.injection?.spread_budget,
        expiry: this.config.expiry,
        pinned_hard_ratio: this.config.injection?.pinned_hard_ratio,
        pinned_ratio: this.config.injection?.pinned_ratio,
        include_pinned: includePinned,
        load: this._loadContext(engrams, options),
        now: this._now(),
        ...admit,
        ...more,
      },
      embeddingBoosts,
    )
    let result: InternalInjectionResult
    if (unifiedResult) result = unifiedResult
    else if (!pass) result = legacySelection()
    else {
      // The rank hooks are asked between scoring and filling the budget, so
      // the selection, which does both at once, runs again with their scores.
      let scored: ReadonlyArray<{ id: string; score: number }> = []
      result = legacySelection({ onScored: s => { scored = s } })
      if (pass.has.rank && scored.length > 0) {
        scored = await pass.rank(scored)
        result = legacySelection({ rescored: new Map(scored.map(s => [s.id, s.score])) })
      }
      for (const s of scored) pass.scores.set(s.id, s.score)
    }
    let extensionContext: string[] = []
    if (pass) ({ result, context: extensionContext } = await this._finishInjection(pass, result, included, options, wholeBudget, contextTokens, embeddingBoosts))

    if (result.spread_drops) {
      this._spreadDrops.dropped_unresolvable += result.spread_drops.dropped_unresolvable
      this._spreadDrops.dropped_retired += result.spread_drops.dropped_retired
    }

    const load = this._loadContext([], options)
    const renderAt = { nowMs: this._now().getTime() }
    const directivesStr = formatWithLayer(result.directives, assignLayer('directives'), renderAt)
    const constraintsStr = formatWithLayer(result.constraints, assignLayer('constraints'), renderAt)
    // Extensions' own text goes last, labelled and quoted (see context-block.ts).
    const considerStr = [formatWithLayer(result.consider, assignLayer('consider'), renderAt), ...extensionContext].filter(Boolean).join('\n\n')
    const count = result.directives.length + result.constraints.length + result.consider.length
    const tokensUsed = result.tokens_used.directives + result.tokens_used.consider

    const injected_ids = [
      ...result.directives.map(e => e.id),
      ...result.constraints.map(e => e.id),
      ...result.consider.map(e => e.id),
    ]

    // Build per-pack injection counts for telemetry (session_end activation tracking).
    // Uses the `pack` field that selectAndSpread stamps onto every WireEngram —
    // null means the engram belongs to the user's personal store, not an installed pack.
    const injected_packs: Record<string, number> | undefined = injected_ids.length > 0
      ? (() => {
          const allEngrams = [
            ...result.directives,
            ...result.constraints,
            ...result.consider,
          ]
          const counts: Record<string, number> = {}
          for (const e of allEngrams) {
            // `_pack` FIRST. `pack` is the schema field, set only when an
            // engram's own YAML declares it; `_loadAllEngrams` stamps installed
            // pack engrams with `_pack` (the pack's manifest name) and nothing
            // sets `pack` on them, so reading `pack` alone would bucket them
            // as `__personal__`.
            //
            // `_pack` survives into `WireEngram` because `stripScoring`
            // rest-spreads. `pack` is kept as the fallback so a pack engram
            // that DOES declare its origin still buckets by it.
            const key = (e as { _pack?: string })._pack ?? e.pack ?? '__personal__'
            counts[key] = (counts[key] ?? 0) + 1
          }
          return counts
        })()
      : undefined

    // An injection its caller stopped waiting for reached nobody, so it is
    // not recorded as given (#1394).
    const injection_id = pass?.injectionId ?? generateInjectionId()

    // Log a co_injection provenance event (which engrams fired together for
    // which query): IDs + query hash only, never statements; best-effort, a
    // history write failure never breaks injection. Dedup is cross-process via
    // the HISTORY FILE (hooks are fresh processes), keyed on query_hash + sorted
    // engram IDs, since one query can select different engrams after a write.
    if (injected_ids.length > 0 && options?.signal?.aborted !== true) {
      // Cross-process dedup of the co_injection history event. The
      // injection_count increment below follows the same verdict.
      const queryHash = computeQueryHash(task)

      // The check and the append are ONE critical section, or nothing is
      // deduped (hook processes spawn milliseconds apart).
      // Its OWN lock file, not appendHistory's chain-stamping lock: withLock is
      // not reentrant. They nest one way only (this one outside). Short backoff,
      // since the section is just a tail read and an append.
      const historyDir = join(this.paths.root, 'history')
      // Whether THIS call is the one that recorded the injection. Decided inside
      // the lock, read afterwards by the injection_count block so both counters
      // follow the same verdict.
      let recordedInjection = false
      // Dedup applies to HOOK-sourced injections only.
      //
      // The key is content-based — query hash, engram set, source, session — so
      // it cannot tell "the hook fired twice for one event" from "the caller
      // injected the same thing three times". Duplicates come from hook
      // processes: a fresh process per event, racing a sibling milliseconds
      // away. Every other source ('inject', 'session_start') originates in a
      // single long-lived MCP process making deliberate calls, and three
      // deliberate calls are three injections.
      const dedupApplies = options?.source === 'hook'
      // NO_SESSION selects "no session default" for the dial
      // context; it is not a session id and is never recorded as one.
      const recordedSessionId = options?.session_id === NO_SESSION ? undefined : options?.session_id
      // The caller's bookkeeping deadline (a racing hook) bounds the counter
      // too, whichever is sooner. Decided BEFORE the event is written: a
      // counter the deadline will skip is marked on the event, so the counter
      // and the history log do not silently disagree.
      const bk = options?.bookkeeping_deadline_at
      const counterDeadline = typeof bk === 'number' && Number.isFinite(bk)
        ? Math.min(bk, deadlineAt ?? Number.POSITIVE_INFINITY)
        : deadlineAt
      const counterLeft = counterDeadline !== undefined && Number.isFinite(counterDeadline) ? counterDeadline - Date.now() : Number.POSITIVE_INFINITY
      const counterSkipped = !this._remoteOnly && (!(counterLeft > 0) || counterLeft < BOOKKEEPING_RESERVE_MS)
      const writeCoInjection = (): void => {
        if (dedupApplies
          && isRecentDuplicateInjection(this.paths.root, queryHash, injected_ids, 5_000, options?.source, recordedSessionId, this._now().getTime())) return
        try {
          // Use the returned flag to learn whether the write landed:
          // appendHistory swallows its own failure and returns normally, so
          // the absence of a throw proves nothing, and counting a failed write
          // would leave injection_count with no co_injection event behind it.
          // `this._appendHistory`, not the bare `appendHistory`: the wrapper
          // stamps `event.actor` with the configured identity.
          const wrote = this._appendHistory({
            event: 'co_injection',
            engram_id: injection_id,
            timestamp: this._now().toISOString(),
            data: {
              ids: injected_ids,
              query_hash: queryHash,
              // Event provenance for offline token-economics analysis of real
              // sessions. Deliberately NOT read by the receipt, which shows no
              // token/cost figure by design.
              tokens_used: tokensUsed,
              source: options?.source ?? 'inject',
              ...(options?.scope ? { scope: options.scope } : {}),
              ...(recordedSessionId ? { session_id: recordedSessionId } : {}),
              ...(counterSkipped ? { counter_skipped: true } : {}),
            },
          })
          // In-memory provenance is set regardless: the engrams WERE injected,
          // whatever the log managed to record.
          for (const id of injected_ids) this._lastInjectionByEngram.set(id, injection_id)
          recordedInjection = wrote
        } catch { /* best-effort */ }
      }

      try {
        // The lock file lives beside the month files, so the directory has to
        // exist before we can take it. appendHistory creates it too, but that
        // is inside the section we are trying to guard.
        if (!fs.existsSync(historyDir)) makeStoreDir(historyDir)
        withLock(join(historyDir, 'co-injection-dedup'), writeCoInjection, { maxRetries: 12, baseDelay: 2 })
      } catch {
        // Could not take the lock. Write UNDEDUPED rather than dropping the
        // event: a duplicate provenance record is noise, a missing one is a
        // hole in the log `plur restore` reads to NAME what it cannot recover.
        // Losing a record to avoid a duplicate is the wrong way round.
        writeCoInjection()
      }

      // Increment injection_count on primary-store engrams selected for context.
      // Distinct from activation.frequency (recall events): this tracks actual
      // injection into the model's context window. Best-effort: never breaks injection.
      //
      // Gated on the same verdict as the history event: a deduplicated event is
      // one injection, so the counter must not disagree with the history log.
      if (!recordedInjection || this._remoteOnly) {
        // (remote-only: no counter on primary rows.)
        // A duplicate. The engram's count was already incremented by the call
        // that recorded the event, microseconds ago and in another process.
      } else {
      //
      // TARGETED, via the `_loadTargeted`/`_updateEngrams` pair: this runs at
      // every session start inside the global store lock, so a full corpus
      // load and rewrite would stall every concurrent writer. On YAML (no
      // `updateMany`) the pair falls back to a corpus write of the corpus
      // loaded under this lock.
      try {
        await this._bookkeepingWithinDeadline(counterDeadline, async (tooLate) => {
          const primaryEngrams = await this._loadTargeted(injected_ids)
          const injectedSet = new Set(injected_ids)
          const touched: Engram[] = []
          for (const e of primaryEngrams) {
            if (injectedSet.has(e.id)) {
              e.injection_count = (e.injection_count ?? 0) + 1
              touched.push(e)
            }
          }
          if (tooLate()) return
          await this._updateEngrams(primaryEngrams, touched)
        }, BOOKKEEPING_RESERVE_MS)
      } catch (err) {
        // Best-effort, but not SILENT. `EngramStoreShrinkError` and
        // `EngramStoreUnreadableError` are the guards telling us the store is
        // degrading; swallowing them on the most frequently run write
        // path means the user gets no signal from the operation they run most.
        // Everything else stays quiet — a counter is not worth a warning.
        const name = (err as Error)?.constructor?.name
        if (name === 'EngramStoreShrinkError' || name === 'EngramStoreUnreadableError') {
          logger.warning(
            `[plur] injection counters were not recorded: ${(err as Error).message}. `
            + `The injection itself succeeded — this is a store-integrity signal, not an injection failure.`,
          )
        }
      }
      }
    }

    // Surface persisted tensions touching this injection: flag, don't
    // adjudicate.
    const warnings = await this._tensionWarningsFor(injected_ids, pass?.has.filter === true)
    const extensions = pass?.done()
    // The legacy selection on the store path reports a degraded meaning leg too.
    const rankingDegraded = unifiedResult?.ranking_degraded ?? storePool?.degraded ?? fallbackDegraded

    return {
      directives: directivesStr,
      constraints: constraintsStr,
      consider: considerStr,
      count,
      tokens_used: tokensUsed,
      injected_ids,
      injection_id,
      ...(extensions ? { extensions } : {}),
      ...(injected_packs ? { injected_packs } : {}),
      // Pinned engrams that did not make it, carried into the public result so
      // a caller can see what it did not get.
      always_on_ids: [...result.directives, ...result.constraints, ...result.consider]
        .filter(e => e.pinned === true && pinAlwaysLoads(e.scope, options?.scope, load.ownScopes)).map(e => e.id),
      ...(result.omitted_pinned?.length ? { omitted_pinned: result.omitted_pinned } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
      selection,
      pins_included: includePinned,
      ...(includePinned ? { pinned_share_tokens: Math.floor(wholeBudget * pinnedShareRatio(this.config.injection?.pinned_ratio)) } : {}),
      ...(relevance ? { relevance } : {}),
      ...(taskIds ? { task_ids: pass ? taskIds.filter(id => injected_ids.includes(id)) : taskIds } : {}),
      ...(rankingDegraded ? {
        mode: 'hybrid-degraded' as const,
        embedder_error: rankingDegraded.embedder_error,
        ...(rankingDegraded.degraded_reason ? { degraded_reason: rankingDegraded.degraded_reason } : {}),
      } : {}),
    }
  },

  _refusedInjection(err: unknown): InjectionResult {
    if (!(err instanceof ExtensionRefusedError)) throw err
    return {
      directives: '', constraints: '', consider: '', count: 0, tokens_used: 0, injected_ids: [],
      injection_id: generateInjectionId(),
      warnings: [`No memory was loaded. ${err.message}`],
      ...(err.extensions ? { extensions: err.extensions } : {}),
    }
  },

  async _finishInjection(pass: ServePass, result: InternalInjectionResult, included: Engram[], options: InjectOptions | undefined, budget: number, contextTokens: number, meaning: ReadonlyMap<string, number> | undefined): Promise<{ result: InternalInjectionResult; context: string[] }> {
    const chosen = new Set([...result.directives, ...result.constraints, ...result.consider].map(e => e.id))
    const asked = new Set((pass.plan.include ?? []).map(i => i.id))
    const extra = splitWireSections(included.filter(e => !chosen.has(e.id)).map(e => stripScoring(stripAssociations(e as ScoredEngram))))
    const sections = {
      directives: [...result.directives, ...extra.directives],
      constraints: [...result.constraints, ...extra.constraints],
      consider: [...result.consider, ...extra.demoted],
    }
    const rows: WireEngram[] = [...sections.directives, ...sections.constraints, ...sections.consider]
    const scores = [...pass.scores.values()]
    const best = scores.length ? Math.max(...scores) : 1
    const low = scores.length ? Math.min(...scores) : 0
    const item = (e: WireEngram): ServedItem => {
      const closeness = meaning?.get(e.id)
      return { id: e.id, statement: e.statement, kind: e.type, store: this._storeName(e), score: pass.scores.get(e.id) ?? (e.pinned ? best : low), ...(closeness !== undefined ? { closeness } : {}) }
    }
    let items = rows.map(item)
    if (pass.plan.limit !== undefined && items.length > pass.plan.limit) {
      const pinned = new Set(rows.filter(e => e.pinned).map(e => e.id))
      const weight = (i: ServedItem): number => pinned.has(i.id) ? 2 : asked.has(i.id) ? 1 : 0
      const first = new Set([...items].sort((a, b) => weight(b) - weight(a) || b.score - a.score).slice(0, pass.plan.limit).map(i => i.id))
      items = items.filter(i => first.has(i.id))
    }
    const kept = await pass.keep(items)
    // The rule decides last, on core's own rows.
    const mayLoad = automaticGate(this._now().getTime(), this.config.expiry?.mode ?? 'hard', this.config.expiry?.grace_days ?? DEFAULT_GRACE_DAYS, this._loadContext([], options))
    const served = new Set(rows
      .filter(e => kept.has(e.id) && mayLoad(e as unknown as Engram)
        && (options?.scopes === undefined || options.scopes.includes(e.scope))
        && isInjectVisible(e.scope, options?.scope, this._grantedScopes()))
      .map(e => e.id))
    pass.noteIncluded(new Set([...asked].filter(id => served.has(id))))
    const after = await pass.afterServe(items.filter(i => served.has(i.id)), meaning)
    const context = renderContext([...pass.plan.context, ...after], Math.min(contextTokens, budget))
    pass.noteContextDropped(context.dropped)
    // Labels come out of what extensions' text left of its share.
    let labelTokens = 0
    const labelled = (e: WireEngram): WireEngram => {
      const l = pass.labels[e.id]
      const text = l ? `${l.extension}: ${l.label}` : ''
      const cost = text ? textTokens(EXTENSION_LABEL(text)) : 0
      if (!text || context.tokens + labelTokens + cost > Math.min(contextTokens, budget)) return e
      labelTokens += cost
      return { ...e, _extensionLabel: text } as WireEngram
    }
    const only = (list: WireEngram[]): WireEngram[] => list.filter(e => served.has(e.id))
    const cost = (list: WireEngram[]): number => list.reduce((n, e) => n + estimateTokens(e as unknown as ScoredEngram), 0)
    const added = [...extra.directives, ...extra.constraints, ...extra.demoted]
    const gone = [...result.directives, ...result.constraints, ...result.consider].filter(e => !served.has(e.id))
    const shown = { constraints: only(sections.constraints).map(labelled), directives: only(sections.directives).map(labelled), consider: only(sections.consider).map(labelled) }
    return {
      context: context.texts,
      result: {
        ...result,
        directives: shown.directives,
        constraints: shown.constraints,
        consider: shown.consider,
        tokens_used: {
          directives: Math.max(0, result.tokens_used.directives + cost(only(added)) - cost(gone)) + context.tokens + labelTokens,
          consider: result.tokens_used.consider,
        },
      },
    }
  },

  _injectionMode(options?: InjectOptions): 'legacy' | 'unified' {
    return options?.mode ?? resolveInjectionOverhaul(this.config).mode
  },

  injectionSettings(): ReturnType<typeof resolveInjectionOverhaul> {
    return resolveInjectionOverhaul(this.config)
  },

  async _selectUnified(
    task: string,
    options: InjectOptions | undefined,
    engrams: Engram[],
    packs: LoadedPack[],
    budget: number,
    meaning: Map<string, number> | undefined,
    deadlineAt: number | undefined,
    intentTask?: string,
    storeRanking?: StoreRanking,
    pass?: ServePass | null,
  ): Promise<UnifiedResult> {
    const s = resolveInjectionOverhaul(this.config)
    // In the hook path the query rewrite is off unless configured.
    const queryRewrite = injectionQueryRewrite(options)
    const config = {
      expiry: this.config.expiry,
      pinned_hard_ratio: this.config.injection?.pinned_hard_ratio,
      pinned_ratio: this.config.injection?.pinned_ratio,
      include_pinned: options?.include_pinned !== false,
      recall_limit: s.recall_limit,
      prohibition_ratio: s.prohibition_ratio,
      min_relevance_signal: s.min_relevance_signal,
      min_relevance: s.min_relevance,
      query_rewrite: queryRewrite,
      load: this._loadContext(engrams, options),
      now: this._now(),
      ...(pass ? { admit: (e: Engram): boolean => pass.matches(e) && (e.pinned === true || pass.closeEnough(e.id, meaning)) } : {}),
    }
    /** The extensions' turn on the final ranking, before it is packed into the budget. */
    const packed = async (ranked: RankedCandidate[], scores: ReadonlyMap<string, number> | undefined, out: UnifiedResult): Promise<UnifiedResult> => {
      if (!pass || ranked.length === 0) return out
      const places = scoresInOrder(ranked.map(c => c.engram.id), new Map(ranked.map(c => [c.engram.id, c.fused])))
      const listed = ranked.map((c, i) => ({ id: c.engram.id, score: places[i] }))
      const order = pass.has.rank ? await pass.rank(listed) : listed
      for (const o of order) pass.scores.set(o.id, o.score)
      if (!pass.has.rank) return out
      const byId = new Map(ranked.map(c => [c.engram.id, c]))
      return packUnified(ctx, pool, order.map(o => byId.get(o.id)!), config, scores)
    }
    // Session context widens the search, not the intent: the INJ-1
    // asked-word check reads the user's own task.
    const ctx = { prompt: task, ...(intentTask !== undefined ? { intentPrompt: intentTask } : {}), scope: options?.scope, grantedScopes: this._grantedScopes(), maxTokens: budget }
    const pool: UnifiedPool = buildUnifiedPool(ctx, engrams, packs, config)
    const limit = Math.max(0, config.recall_limit ?? UNIFIED_RECALL_LIMIT)
    if (pool.candidates.length === 0) return packUnified(ctx, pool, [], config)

    // Store path (#1913): the pool came from the store's own searches, already
    // in recall's order; there is no wider corpus to search deeper in.
    if (storeRanking) {
      const ranked = orderRecallCandidates(storeRanking.order, pool, storeRanking.fused, meaning)
      const scores = storeRanking.rerankScores.size > 0
        ? new Map(ranked.filter(c => storeRanking.rerankScores.has(c.engram.id)).map(c => [c.engram.id, storeRanking.rerankScores.get(c.engram.id)!]))
        : undefined
      const out = await packed(ranked, scores, packUnified(ctx, pool, ranked, config, scores))
      return storeRanking.degraded ? { ...out, ranking_degraded: storeRanking.degraded } : out
    }

    // Recall's candidate set, so BM25's statistics and the meaning leg's
    // centring are recall's; pool candidates recall would not load (rows the
    // injection's remote leg brought) are ranked with them.
    const recallCorpus = await this._hybridCandidates(task, { scope: options?.scope, scopes: options?.scopes, include_replaced: true, requester: options?.requester, session: options?.dial_session ?? options?.session_id })
    const inCorpus = new Set(recallCorpus.map(e => e.id))
    const corpus = [...recallCorpus, ...pool.candidates.filter(e => !inCorpus.has(e.id))]

    const semantic = meaning !== undefined && !this._remoteOnly
    const intent = this._remoteOnly ? undefined : this._resolveIntentProfile(task, options?.intentOverride)
    const { rerank, rerankByText } = await cappedInjectionReranker(this, options, deadlineAt)

    let depth = Math.max(1, limit)
    const order: string[] = []
    const fusedById = new Map<string, FusedHit>()
    // The first degradation any ranking call reports is carried to the
    // result, not dropped.
    let rankingDegraded: UnifiedResult['ranking_degraded']
    for (;;) {
      let fusedAll: FusedHit[] = []
      const res = await this._localHybridRanking(task, corpus, depth, {
        rerank, intent, restrict: { scope: options?.scope, scopes: options?.scopes },
        searchOpts: { semantic, queryRewrite, deadlineAt, onRanking: f => { fusedAll = f } },
      })
      if (res.mode === 'hybrid-degraded' && !rankingDegraded) {
        rankingDegraded = {
          embedder_error: res.embedderError ?? 'the ranking ran on keyword matching only',
          ...(res.degraded_reason ? { degraded_reason: res.degraded_reason } : {}),
        }
      }
      const grewFrom = order.length
      const seen = new Set(order)
      for (const f of fusedAll) if (!fusedById.has(f.engram.id)) fusedById.set(f.engram.id, f)
      for (const id of [...res.engrams.map(e => e.id), ...fusedAll.map(f => f.engram.id)]) {
        if (!seen.has(id)) { seen.add(id); order.push(id) }
      }
      const ranked = orderRecallCandidates(order, pool, fusedById, meaning)
      const scores = rerankByText.size > 0
        ? new Map(ranked.filter(c => rerankByText.has(c.engram.statement)).map(c => [c.engram.id, rerankByText.get(c.engram.statement)!]))
        : undefined
      const out = packUnified(ctx, pool, ranked, config, scores)
      // Stop when the task list is full, gated, nothing new came back, or both
      // legs have offered every candidate (the meaning leg fetches 2× the
      // depth, the keyword leg 3×), so meaning-only candidates are never cut.
      const exhausted = (semantic ? depth * 2 : depth * 3) >= corpus.length
      if (out.task_count >= limit || out.relevance.gated || order.length === grewFrom || exhausted) {
        const final = await packed(ranked, scores, out)
        return rankingDegraded ? { ...final, ranking_degraded: rankingDegraded } : final
      }
      depth *= 4
    }
  },

  _injectionStore(): StorageAdapter | null {
    if (this._remoteOnly) return null
    const adapter = this._primaryHybridAdapter()
    if (!adapter || typeof adapter.loadPinned !== 'function') return null
    if (typeof this._primaryStore.loadByIds !== 'function') return null
    return adapter
  },

  // This path never calls load(), loadCached() or loadFiltered() on the
  // store: searches, the pinned read and the read by id only (#1913).
  async _storeInjectionPool(store: StorageAdapter, query: string, options: InjectOptions | undefined, budget: number, semantic: boolean, deadlineAt: number | undefined): Promise<StoreInjectionPool | null> {
    const s = resolveInjectionOverhaul(this.config)
    const size = injectionPoolSize(budget, Math.max(0, s.recall_limit ?? UNIFIED_RECALL_LIMIT))
    const lexical = injectionQueryRewrite(options) ? rewriteLexicalQuery(query) : query
    // Scope and the allow-list go into the store's queries. Temporal validity
    // and replacement are left to the injection's own gates (soft expiry has a
    // grace period recall does not have; a replacement takes the place of the
    // memory it replaced).
    const restrict: RecallOptions & { include_expired: boolean } = { scope: options?.scope, scopes: options?.scopes, include_expired: true, include_replaced: true, requester: options?.requester, session: options?.dial_session ?? options?.session_id }
    let keyword: Engram[] = []
    let meaningHits: SimilarityResult[] = []
    let ranked: Engram[] | undefined
    let rankingScores: ReadonlyMap<string, number> = new Map()
    let degraded: StoreRanking['degraded']
    if (semantic) {
      let early: Engram[] | undefined
      // Set once the deadline has passed: the abandoned search may still
      // finish in the background; its late rows are ignored for this injection.
      let abandoned = false
      const call = this._primaryHybridRecall(store, query, size, undefined, restrict, undefined, kw => { if (!abandoned) early = kw }, {
        lexicalQuery: lexical,
        onLegs: (k, m) => { if (!abandoned) { keyword = k; meaningHits = m } },
      })
      // No deadline (a plain local injection): wait for the answer.
      const answer: Awaited<ReturnType<typeof settleBy<Awaited<typeof call>>>> = deadlineAt === undefined
        ? await call.then(value => ({ done: true as const, value }), (error: unknown) => ({ done: true as const, error }))
        : await settleBy(call, deadlineAt)
      if (!answer.done) {
        abandoned = true
        // The query embedding missed the deadline: the keyword ranking stands (REC-7).
        meaningHits = []
        if (early) { keyword = early; ranked = early }
        degraded = { embedder_error: Plur.DEGRADED_MESSAGES.semantic_deadline, degraded_reason: 'semantic_deadline' }
      } else if (answer.error !== undefined) {
        return null
      } else if ('result' in answer.value!) {
        ranked = answer.value.result.engrams
        rankingScores = answer.value.result.ranking?.scores ?? new Map()
      } else if (embedderStatus().available) {
        // The store could not answer by meaning though the embedder works:
        // the whole-store path, as recall takes it.
        return null
      }
      // Otherwise no query vector (the embedder failed): keyword ranking
      // below; injectHybrid reports the embedder's state.
    }
    if (!ranked) {
      keyword = await this._primaryKeywordLeg(store, lexical, size, restrict, undefined, s => { rankingScores = s })
      ranked = keyword
    }
    // Recall's order on top of the fused list: intent routing, the reranker
    // (under the injection's cap), then feedback with ranking scores preserved.
    const intent = this._resolveIntentProfile(query, options?.intentOverride)
    const { rerank, rerankByText } = await cappedInjectionReranker(this, options, deadlineAt)
    ranked = (await this._postRankCandidates(ranked, query, ranked.length, {
      intent, rerank, ranking: { pool: ranked, scores: rankingScores },
    })).engrams

    const fused = new Map(fuseLegs(searchEngramsScored(keyword, lexical, keyword.length), meaningHits.map(m => m.engram), undefined, this._now()).map(f => [f.engram.id, f]))
    const byId = new Map<string, Engram>()
    const add = (e: Engram): void => { if (!byId.has(e.id)) byId.set(e.id, e) }
    for (const e of ranked) add(e)
    for (const e of keyword) add(e)
    for (const m of meaningHits) add(m.engram)
    // Pinned rows, whatever the task: they fill the pinned slot first.
    if (options?.include_pinned !== false) {
      const pinned = await store.loadPinned!({
        status: 'active',
        scope: options?.scope,
        scopes: options?.scopes,
        visibilityGrants: this._grantedScopes(),
      })
      for (const e of withoutRemoteOnlyQueued(pinned)) add(e)
    }
    // The rows that replace a found row or contradict it, so a deliverable replacement takes
    // its place as on the whole-store path. Bounded: a few hops cover the
    // supersede loops the gates look for.
    const asked = new Set<string>()
    const partners = this._tensionPartners()
    for (let hop = 0; hop < 3; hop++) {
      const missing = [...new Set([...byId.values()].flatMap(e => [...(e.relations?.superseded_by ?? []), ...(partners.get(e.id) ?? [])]))]
        .filter(id => !byId.has(id) && !asked.has(id) && parseNamespacedId(id) === null)
      if (missing.length === 0) break
      for (const id of missing) asked.add(id)
      for (const e of withoutRemoteOnlyQueued(await this._primaryStore.loadByIds!(missing))) add(e)
    }
    // Rows of other stores and packs are not in the primary store: read as the
    // whole-store path reads them.
    for (const e of await this._engramsOutsidePrimaryStore({ scope: options?.scope, scopes: options?.scopes })) add(e)

    return {
      engrams: [...byId.values()],
      order: ranked.map(e => e.id),
      fused,
      rerankScores: new Map(ranked.filter(e => rerankByText.has(e.statement)).map(e => [e.id, rerankByText.get(e.statement)!])),
      ...(semantic && meaningHits.length > 0 ? { meaning: new Map(meaningHits.map(m => [m.engram.id, m.score])) } : {}),
      ...(degraded ? { degraded } : {}),
    }
  },
}
