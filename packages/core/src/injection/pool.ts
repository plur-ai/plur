/**
 * Injection candidate pool assembly, meaning boosts, and unified selection
 * helpers extracted from `plur/injection.ts`.
 */
import { embeddingSearchWithScores, type SimilarityResult } from '../embeddings.js'
import { parseNamespacedId, type LoadedPack } from '../engrams.js'
import { scoresInOrder } from '../feedback-order.js'
import { searchEngramsScored } from '../fts.js'
import { fuseLegs, type FusedHit, type RerankOptions } from '../hybrid-search.js'
import type { Plur } from '../index.js'
import { DEGRADED_MESSAGES } from '../plur/runtime-state.js'
import {
  UNIFIED_RECALL_LIMIT,
  buildUnifiedPool,
  injectionPoolSize,
  orderRecallCandidates,
  packUnified,
  type RankedCandidate,
  type UnifiedPool,
  type UnifiedResult,
} from '../inject-unified.js'
import { isEntityDomain, isQueryRewriteDisabled, rewriteLexicalQuery } from '../intent/index.js'
import { logger } from '../logger.js'
import type { ServePass } from '../plur/serve-pass.js'
import { withoutRemoteOnlyQueued } from '../remote-only-rows.js'
import { settleBy } from '../remote-recall.js'
import { isRerankerOff } from '../rerankers/index.js'
import { resolveInjectionOverhaul } from '../schemas/config.js'
import type { Engram } from '../schemas/engram.js'
import type { StorageAdapter } from '../storage-adapter.js'
import type { InjectOptions, RecallOptions } from '../types.js'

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
export function injectionQueryRewrite(options: InjectOptions | undefined): boolean {
  const envRewrite = (process.env.PLUR_QUERY_REWRITE ?? '').toLowerCase()
  return options?.query_rewrite
    ?? (options?.source === 'hook' ? envRewrite === 'on' || envRewrite === '1' || envRewrite === 'true' : !isQueryRewriteDisabled())
}

/**
 * The configured reranker under the injection's hard time cap, and the scores
 * it gave (by statement). Undefined `rerank` when none is configured.
 */
export async function cappedInjectionReranker(
  plur: Plur,
  options: InjectOptions | undefined,
  deadlineAt: number | undefined,
): Promise<{ rerank?: RerankOptions; rerankByText: Map<string, number> }> {
  const rerankByText = new Map<string, number>()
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
export function rrfOrder(lists: string[][], k = 60): string[] {
  const score = new Map<string, number>()
  for (const list of lists) list.forEach((id, rank) => score.set(id, (score.get(id) ?? 0) + 1 / (k + rank + 1)))
  return [...score.keys()].sort((a, b) => score.get(b)! - score.get(a)!)
}

async function searchCorpusVector(
  plur: Plur,
  engrams: Engram[],
  query: string,
  options: InjectOptions | undefined,
  signal: AbortSignal | undefined,
  deadlineAt: number | undefined,
): Promise<SimilarityResult[]> {
  let results: SimilarityResult[] = []
  if (plur.pgliteAdapter && !plur._remoteOnly) {
    const { embed } = await import('../embeddings.js')
    const queryVec = await embed(query, 'query')
    if (queryVec) {
      try {
        const hits = await plur.pgliteAdapter.searchVector(queryVec, engrams.length, { scopes: options?.scopes })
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
    results = await embeddingSearchWithScores(engrams, query, engrams.length, plur.paths.root, {
      signal,
      deadlineAt,
      disabled: plur._embeddingsDisabled,
    })
  }
  return results
}

async function applyLegacyRerankAndIntent(
  plur: Plur,
  query: string,
  options: InjectOptions | undefined,
  results: SimilarityResult[],
): Promise<Map<string, number> | undefined> {
  let ranked = results
  const rerank = await plur._resolveRerankOptions(options?.rerank)
  if (rerank && ranked.length > 0) {
    const topK = Math.max(1, Math.min(ranked.length, rerank.topK ?? 50))
    const head = ranked.slice(0, topK)
    try {
      const scores = await rerank.reranker!.scoreBatch(query, head.map(r => r.engram.statement))
      if (scores.length === head.length) {
        const min = Math.min(...scores)
        const max = Math.max(...scores)
        const span = max - min
        for (let i = 0; i < head.length; i++) {
          head[i] = { engram: head[i].engram, score: span > 0 ? (scores[i] - min) / span : 0.5 }
        }
        head.sort((a, b) => b.score - a.score)
        ranked = [...head, ...ranked.slice(topK)]
      }
    } catch (err) {
      logger.warning(`[plur] injectHybrid reranker "${rerank.reranker!.name}" failed: ${(err as Error).message}. Falling back to cosine boosts.`)
    }
  }
  if (ranked.length === 0) return undefined
  const embeddingBoosts = new Map<string, number>()
  for (const r of ranked) embeddingBoosts.set(r.engram.id, r.score)

  const intent = plur._resolveIntentProfile(query, options?.intentOverride)
  if (intent) {
    for (const e of ranked.map(r => r.engram)) {
      let mult = 1.0
      if (intent.profile.entityBoost !== 1.0 && isEntityDomain(e.domain)) mult *= intent.profile.entityBoost
      if (intent.profile.episodeBoost !== 1.0 && Array.isArray(e.episode_ids) && e.episode_ids.length > 0) mult *= intent.profile.episodeBoost
      if (intent.profile.recencyBoost !== 1.0) {
        const ts = e.activation?.last_accessed ?? e.temporal?.learned_at
        if (ts) {
          const days = (plur._now().getTime() - Date.parse(ts)) / (1000 * 60 * 60 * 24)
          if (Number.isFinite(days) && days >= 0) {
            mult *= 1.0 + Math.exp(-days / 30) * (intent.profile.recencyBoost - 1.0)
          }
        }
      }
      if (mult !== 1.0) embeddingBoosts.set(e.id, Math.min(1.0, (embeddingBoosts.get(e.id) ?? 0) * mult))
    }
  }
  return embeddingBoosts
}

/**
 * Meaning leg over the whole read corpus: PGLite vector search when active,
 * else the embeddings cache; then, for legacy selection, cosine-stage rerank
 * and intent boosts. Throws when the embedder fails.
 */
export async function computeCorpusMeaningBoosts(
  plur: Plur,
  query: string,
  options: InjectOptions | undefined,
  unifiedSelection: boolean,
  signal: AbortSignal | undefined,
  deadlineAt: number | undefined,
): Promise<Map<string, number> | undefined> {
  const engrams = (await plur._readCorpus()).filter(e => e.status === 'active')
  if (engrams.length === 0) return plur.embedderStatus().available ? new Map() : undefined
  if (plur._embeddingsDisabled) return undefined
  const results = await searchCorpusVector(plur, engrams, query, options, signal, deadlineAt)
  if (unifiedSelection) {
    return results.length > 0 ? new Map(results.map(r => [r.engram.id, r.score])) : undefined
  }
  return applyLegacyRerankAndIntent(plur, query, options, results)
}

async function applyExtensionRanking(
  pass: ServePass | null | undefined,
  ctx: Parameters<typeof packUnified>[0],
  pool: UnifiedPool,
  config: Parameters<typeof packUnified>[3],
  ranked: RankedCandidate[],
  scores: ReadonlyMap<string, number> | undefined,
  out: UnifiedResult,
): Promise<UnifiedResult> {
  if (!pass || ranked.length === 0) return out
  const places = scoresInOrder(ranked.map(c => c.engram.id), new Map(ranked.map(c => [c.engram.id, c.fused])))
  const listed = ranked.map((c, i) => ({ id: c.engram.id, score: places[i] }))
  const order = pass.has.rank ? await pass.rank(listed) : listed
  for (const o of order) pass.scores.set(o.id, o.score)
  if (!pass.has.rank) return out
  const byId = new Map(ranked.map(c => [c.engram.id, c]))
  return packUnified(ctx, pool, order.map(o => byId.get(o.id)!), config, scores)
}

/** Unified selection path: build pool, rank via store or iterative recall, pack into budget. */
export async function selectUnifiedInjection(
  plur: Plur,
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
  const s = resolveInjectionOverhaul(plur.config)
  const queryRewrite = injectionQueryRewrite(options)
  const config = {
    expiry: plur.config.expiry,
    pinned_hard_ratio: plur.config.injection?.pinned_hard_ratio,
    pinned_ratio: plur.config.injection?.pinned_ratio,
    include_pinned: options?.include_pinned !== false,
    recall_limit: s.recall_limit,
    prohibition_ratio: s.prohibition_ratio,
    min_relevance_signal: s.min_relevance_signal,
    min_relevance: s.min_relevance,
    query_rewrite: queryRewrite,
    load: plur._loadContext(engrams, options),
    now: plur._now(),
    ...(pass ? { admit: (e: Engram): boolean => pass.matches(e) && (e.pinned === true || pass.closeEnough(e.id, meaning)) } : {}),
  }
  const ctx = {
    prompt: task,
    ...(intentTask !== undefined ? { intentPrompt: intentTask } : {}),
    scope: options?.scope,
    grantedScopes: plur._grantedScopes(),
    maxTokens: budget,
  }
  const pool: UnifiedPool = buildUnifiedPool(ctx, engrams, packs, config)
  const limit = Math.max(0, config.recall_limit ?? UNIFIED_RECALL_LIMIT)
  if (pool.candidates.length === 0) return packUnified(ctx, pool, [], config)

  if (storeRanking) {
    const ranked = orderRecallCandidates(storeRanking.order, pool, storeRanking.fused, meaning)
    const scores = storeRanking.rerankScores.size > 0
      ? new Map(ranked.filter(c => storeRanking.rerankScores.has(c.engram.id)).map(c => [c.engram.id, storeRanking.rerankScores.get(c.engram.id)!]))
      : undefined
    const out = await applyExtensionRanking(pass, ctx, pool, config, ranked, scores, packUnified(ctx, pool, ranked, config, scores))
    return storeRanking.degraded ? { ...out, ranking_degraded: storeRanking.degraded } : out
  }

  return rankUnifiedFromCorpus(plur, task, options, ctx, pool, config, limit, meaning, queryRewrite, deadlineAt, pass)
}

async function rankUnifiedFromCorpus(
  plur: Plur,
  task: string,
  options: InjectOptions | undefined,
  ctx: Parameters<typeof packUnified>[0],
  pool: UnifiedPool,
  config: Parameters<typeof packUnified>[3],
  limit: number,
  meaning: Map<string, number> | undefined,
  queryRewrite: boolean,
  deadlineAt: number | undefined,
  pass: ServePass | null | undefined,
): Promise<UnifiedResult> {
  const recallCorpus = await plur._hybridCandidates(task, {
    scope: options?.scope,
    scopes: options?.scopes,
    include_replaced: true,
    requester: options?.requester,
    session: options?.dial_session ?? options?.session_id,
    defaultScope: options?.defaultScope,
  })
  const inCorpus = new Set(recallCorpus.map(e => e.id))
  const corpus = [...recallCorpus, ...pool.candidates.filter(e => !inCorpus.has(e.id))]

  const semantic = meaning !== undefined && !plur._remoteOnly
  const intent = plur._remoteOnly ? undefined : plur._resolveIntentProfile(task, options?.intentOverride)
  const { rerank, rerankByText } = await cappedInjectionReranker(plur, options, deadlineAt)

  let depth = Math.max(1, limit)
  const order: string[] = []
  const fusedById = new Map<string, FusedHit>()
  let rankingDegraded: UnifiedResult['ranking_degraded']
  for (;;) {
    let fusedAll: FusedHit[] = []
    const res = await plur._localHybridRanking(task, corpus, depth, {
      rerank,
      intent,
      restrict: { scope: options?.scope, scopes: options?.scopes },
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
    // Deeper search always continues until both legs have offered every candidate (meaning 2x depth, keyword 3x depth).
    const exhausted = (semantic ? depth * 2 : depth * 3) >= corpus.length
    if (out.task_count >= limit || out.relevance.gated || order.length === grewFrom || exhausted) {
      const final = await applyExtensionRanking(pass, ctx, pool, config, ranked, scores, out)
      return rankingDegraded ? { ...final, ranking_degraded: rankingDegraded } : final
    }
    depth *= 4
  }
}

interface StoreSearchOutcome {
  keyword: Engram[]
  meaningHits: SimilarityResult[]
  ranked: Engram[]
  rankingScores: ReadonlyMap<string, number>
  degraded?: StoreRanking['degraded']
}

async function runStoreSearchLegs(
  plur: Plur,
  store: StorageAdapter,
  query: string,
  lexical: string,
  size: number,
  restrict: RecallOptions & { include_expired: boolean },
  semantic: boolean,
  deadlineAt: number | undefined,
): Promise<StoreSearchOutcome | null> {
  let keyword: Engram[] = []
  let meaningHits: SimilarityResult[] = []
  let ranked: Engram[] | undefined
  let rankingScores: ReadonlyMap<string, number> = new Map()
  let degraded: StoreRanking['degraded']

  if (semantic) {
    let early: Engram[] | undefined
    let abandoned = false
    const call = plur._primaryHybridRecall(store, query, size, undefined, restrict, undefined, kw => { if (!abandoned) early = kw }, {
      lexicalQuery: lexical,
      onLegs: (k, m) => { if (!abandoned) { keyword = k; meaningHits = m } },
    })
    const answer: Awaited<ReturnType<typeof settleBy<Awaited<typeof call>>>> = deadlineAt === undefined
      ? await call.then(value => ({ done: true as const, value }), (error: unknown) => ({ done: true as const, error }))
      : await settleBy(call, deadlineAt)
    if (!answer.done) {
      abandoned = true
      meaningHits = []
      if (early) { keyword = early; ranked = early }
      degraded = { embedder_error: DEGRADED_MESSAGES.semantic_deadline, degraded_reason: 'semantic_deadline' }
    } else if (answer.error !== undefined) {
      return null
    } else if ('result' in answer.value!) {
      ranked = answer.value.result.engrams
      rankingScores = answer.value.result.ranking?.scores ?? new Map()
    } else if (plur.embedderStatus().available) {
      return null
    }
  }
  if (!ranked) {
    keyword = await plur._primaryKeywordLeg(store, lexical, size, restrict, undefined, s => { rankingScores = s })
    ranked = keyword
  }
  return { keyword, meaningHits, ranked, rankingScores, degraded }
}

/**
 * Primary query-store injection pool (#1913): searches, pinned read, and read
 * by id only — never calls full-corpus `load()`/`loadCached()`/`loadFiltered()`.
 */
export async function buildStoreInjectionPool(
  plur: Plur,
  store: StorageAdapter,
  query: string,
  options: InjectOptions | undefined,
  budget: number,
  semantic: boolean,
  deadlineAt: number | undefined,
): Promise<StoreInjectionPool | null> {
  const s = resolveInjectionOverhaul(plur.config)
  const size = injectionPoolSize(budget, Math.max(0, s.recall_limit ?? UNIFIED_RECALL_LIMIT))
  const lexical = injectionQueryRewrite(options) ? rewriteLexicalQuery(query) : query
  const restrict: RecallOptions & { include_expired: boolean } = {
    scope: options?.scope,
    scopes: options?.scopes,
    include_expired: true,
    include_replaced: true,
    requester: options?.requester,
    session: options?.dial_session ?? options?.session_id,
    defaultScope: options?.defaultScope,
  }
  const legs = await runStoreSearchLegs(plur, store, query, lexical, size, restrict, semantic, deadlineAt)
  if (!legs) return null

  const intent = plur._resolveIntentProfile(query, options?.intentOverride)
  const { rerank, rerankByText } = await cappedInjectionReranker(plur, options, deadlineAt)
  const ranked = (await plur._postRankCandidates(legs.ranked, query, legs.ranked.length, {
    intent,
    rerank,
    ranking: { pool: legs.ranked, scores: legs.rankingScores },
  })).engrams

  const fused = new Map(fuseLegs(searchEngramsScored(legs.keyword, lexical, legs.keyword.length), legs.meaningHits.map(m => m.engram), undefined, plur._now()).map(f => [f.engram.id, f]))
  const byId = new Map<string, Engram>()
  const add = (e: Engram): void => { if (!byId.has(e.id)) byId.set(e.id, e) }
  for (const e of ranked) add(e)
  for (const e of legs.keyword) add(e)
  for (const m of legs.meaningHits) add(m.engram)

  if (options?.include_pinned !== false) {
    const pinned = await store.loadPinned!({
      status: 'active',
      scope: options?.scope,
      scopes: options?.scopes,
      visibilityGrants: plur._grantedScopes(),
    })
    for (const e of withoutRemoteOnlyQueued(pinned)) add(e)
  }

  const asked = new Set<string>()
  const partners = plur._tensionPartners()
  for (let hop = 0; hop < 3; hop++) {
    const missing = [...new Set([...byId.values()].flatMap(e => [...(e.relations?.superseded_by ?? []), ...(partners.get(e.id) ?? [])]))]
      .filter(id => !byId.has(id) && !asked.has(id) && parseNamespacedId(id) === null)
    if (missing.length === 0) break
    for (const id of missing) asked.add(id)
    for (const e of withoutRemoteOnlyQueued(await plur._primaryStore.loadByIds!(missing))) add(e)
  }

  for (const e of await plur._engramsOutsidePrimaryStore({ scope: options?.scope, scopes: options?.scopes })) add(e)

  return {
    engrams: [...byId.values()],
    order: ranked.map(e => e.id),
    fused,
    rerankScores: new Map(ranked.filter(e => rerankByText.has(e.statement)).map(e => [e.id, rerankByText.get(e.statement)!])),
    ...(semantic && legs.meaningHits.length > 0 ? { meaning: new Map(legs.meaningHits.map(m => [m.engram.id, m.score])) } : {}),
    ...(legs.degraded ? { degraded: legs.degraded } : {}),
  }
}
