/**
 * Local/primary-store recall legs, ID lookup helpers, corpus filtering, and
 * activation/co-access reactivation extracted from `plur/recall.ts`.
 */
import { reactivate } from '../decay.js'
import {
  embeddingRanking,
  embeddingSearchWithScores,
  type MeaningHit,
  type SimilarityResult,
} from '../embeddings.js'
import {
  legacyStorePrefix,
  matchLegacyPackId,
  packEngramId,
  parseNamespacedId,
  storePrefix,
} from '../engrams.js'
import { feedbackShare } from '../feedback-order.js'
import { roundStrength, type AssociationChange } from '../association-history.js'
import { extendCorpusStats, ftsTokenize, searchEngramsScored } from '../fts.js'
import {
  assembleRrfHybridResult,
  elapsedMs,
  hybridSearchWithMeta,
  type HybridSearchResult,
  type RerankOptions,
} from '../hybrid-search.js'
import type { Plur } from '../index.js'
import { isQueryRewriteDisabled, rewriteLexicalQuery } from '../intent/index.js'
import { originalIdOf, packNameOf, storeScopeOf } from '../internal-meta.js'
import { logger } from '../logger.js'
import { escapeRegExp } from '../redact-token.js'
import { withoutRemoteOnlyQueued } from '../remote-only-rows.js'
import { admitServerRow, RECALL_BOOKKEEPING_LOCK_WAIT_MS, settleBy } from '../remote-recall.js'
import { isRerankerOff } from '../rerankers/index.js'
import type { Engram } from '../schemas/engram.js'
import { isScopeWithin, makeVisibilityPredicate } from '../scope-util.js'
import { compileServe, type ServableEngram } from '../serve-rule.js'
import type { StorageAdapter, StorageFilter, VectorSearchHit } from '../storage-adapter.js'
import type { AsyncLockOptions } from '../store/async-lock.js'
import type { DegradedReason, RecallOptions } from '../types.js'
import { GET_BY_IDS_REMOTE_CAP, PUSHDOWN_MAX_ROUNDS, PUSHDOWN_OVERFETCH } from './helpers.js'
import type { PrimaryHybridExtra } from './recall.js'

/** Who is asking, for the store's own query, when the call says so. */
export const readerFilter = (options?: Pick<RecallOptions, 'requester'>): Pick<StorageFilter, 'reader'> =>
  options?.requester ? { reader: { principal: options.requester.principal ?? null, roles: options.requester.roles ?? [] } } : {}

export async function primaryKeywordLeg(
  plur: Plur,
  adapter: StorageAdapter,
  query: string,
  limit: number,
  options?: Omit<RecallOptions, 'mode' | 'llm'>,
  preloadedOutsiders?: Engram[],
  onScores?: (scores: Map<string, number>) => void,
): Promise<Engram[]> {
  const pushdownFilter = {
    status: 'active' as const,
    scope: options?.scope,
    scopes: options?.scopes,
    // Visibility grants widen only the visibility clause, never the scope authorization clause.
    visibilityGrants: plur._grantedScopes(),
    domain: options?.domain,
    ...readerFilter(options),
  }
  let narrowed: Engram[] = []
  let surviving: Engram[] = []
  let fetch = Math.max(limit * PUSHDOWN_OVERFETCH, limit)
  for (let round = 0; round < PUSHDOWN_MAX_ROUNDS; round++) {
    let exhausted = false
    if (adapter.searchBM25Exhaustive) {
      const res = await adapter.searchBM25Exhaustive(query, { ...pushdownFilter, limit: fetch })
      narrowed = res.rows
      exhausted = res.exhausted
    } else {
      narrowed = await adapter.searchBM25(query, { ...pushdownFilter, limit: fetch })
    }
    surviving = await plur._servedRows(narrowed, options)
    if (surviving.length >= limit || exhausted || narrowed.length < fetch) break
    fetch *= PUSHDOWN_OVERFETCH
  }

  const outsiders = preloadedOutsiders ?? await plur._engramsOutsidePrimaryStore(options)
  const extra = await plur._servedRows(outsiders, options)
  if (extra.length > 0) {
    // Primary and team results are always ranked together as one union.
    const queryTokens = ftsTokenize(query)
    const primaryStats = adapter.corpusStats ? await adapter.corpusStats(queryTokens, pushdownFilter) : undefined
    const stats = primaryStats ? extendCorpusStats(primaryStats, queryTokens, outsiders) : undefined
    const hits = searchEngramsScored([...surviving, ...extra], query, limit, stats)
    onScores?.(new Map(hits.map(h => [h.engram.id, h.score])))
    return hits.map(h => h.engram)
  }
  const results = surviving.slice(0, limit)
  if (onScores && results.some(e => e.feedback_signals && feedbackShare(e) !== 0)) {
    const stats = adapter.corpusStats ? await adapter.corpusStats(ftsTokenize(query), pushdownFilter) : undefined
    onScores(new Map(searchEngramsScored(results, query, results.length, stats).map(h => [h.engram.id, h.score])))
  }
  return results
}

export async function pgliteHybridRecall(
  plur: Plur,
  query: string,
  limit: number,
  filtered: Engram[],
  rerank?: RerankOptions,
  restrict?: Pick<RecallOptions, 'scope' | 'scopes'>,
  want = 0,
): Promise<HybridSearchResult> {
  if (!plur.pgliteAdapter) {
    return hybridSearchWithMeta(filtered, query, limit, plur.paths.root, rerank, { now: plur._now(), disabled: plur._embeddingsDisabled })
  }
  if (filtered.length === 0) {
    return { engrams: [], mode: 'hybrid', embedderError: null, topScore: null, reranked: 0 }
  }
  const startedAt = performance.now()
  const { embed } = await import('../embeddings.js')
  const queryVec = plur._embeddingsDisabled ? null : await embed(query, 'query')
  const status = plur.embedderStatus()
  if (!queryVec) {
    return hybridSearchWithMeta(filtered, query, limit, plur.paths.root, rerank, { now: plur._now(), disabled: plur._embeddingsDisabled })
  }
  const wantReranker = rerank?.reranker && !isRerankerOff(rerank.reranker)
  const embLimit = Math.min(filtered.length, wantReranker ? Math.max(limit * 3, 50) : limit * 2)
  let pgHits: Engram[] = []
  const cosine = new Map<string, number>()
  const vecStart = performance.now()
  try {
    const allowed = new Map<string, Engram>(filtered.map(e => [e.id, e]))
    const hits = await plur._permittedVectorHits(n => plur.pgliteAdapter!.searchVector(queryVec, n, {
      scopes: restrict?.scopes,
      scope: restrict?.scope,
      visibilityGrants: plur._grantedScopes(),
    }), embLimit, Math.min(want, filtered.length), found => found.filter(h => allowed.has(h.engram.id)))
    pgHits = hits.map(h => allowed.get(h.engram.id)).filter((e): e is Engram => !!e)
    for (const h of hits) cosine.set(h.engram.id, h.score)
  } catch (err) {
    logger.warning(`[plur] PGLite searchVector failed in hybrid: ${(err as Error).message}.`)
    return hybridSearchWithMeta(filtered, query, limit, plur.paths.root, rerank, { now: plur._now() })
  }
  const vector_ms = elapsedMs(vecStart)
  if (pgHits.length === 0) {
    return hybridSearchWithMeta(filtered, query, limit, plur.paths.root, rerank, { now: plur._now() })
  }
  const bm25Limit = Math.min(filtered.length, wantReranker ? Math.max(limit * 3, 50) : limit * 3)
  const lexicalQuery = isQueryRewriteDisabled() ? query : rewriteLexicalQuery(query)
  const kwStart = performance.now()
  const bm25Hits = searchEngramsScored(filtered, lexicalQuery, bm25Limit)
  const keyword_ms = elapsedMs(kwStart)
  return await assembleRrfHybridResult({
    query,
    limit,
    keywordLeg: bm25Hits,
    meaningLeg: pgHits.map(engram => ({ engram, score: cosine.get(engram.id) })),
    closeness: cosine,
    mode: status.disabled ? 'bm25-only' : 'hybrid',
    rerank,
    timings: { vector_ms, keyword_ms },
    startedAt,
  })
}

export async function pgliteSemanticRecall(
  plur: Plur,
  query: string,
  limit: number,
  filtered: Engram[],
  restrict?: Pick<RecallOptions, 'scope' | 'scopes'>,
): Promise<MeaningHit[]> {
  if (!plur.pgliteAdapter || plur._embeddingsDisabled) return []
  const { embed } = await import('../embeddings.js')
  const queryVec = await embed(query, 'query')
  if (!queryVec) return embeddingRanking(filtered, query, limit, plur.paths.root, { disabled: plur._embeddingsDisabled })
  try {
    const allowed = new Map<string, Engram>(filtered.map(e => [e.id, e]))
    let found = 0
    const hits = await plur._permittedVectorHits(n => plur.pgliteAdapter!.searchVector(queryVec, n, {
      scopes: restrict?.scopes,
      scope: restrict?.scope,
      visibilityGrants: plur._grantedScopes(),
    }), Math.max(limit * 3, 50), Math.min(limit, filtered.length), page => {
      found = page.length
      return page.filter(h => allowed.has(h.engram.id))
    })
    if (found === 0) return embeddingRanking(filtered, query, limit, plur.paths.root)
    return hits.slice(0, limit).map(h => ({ engram: allowed.get(h.engram.id)!, score: h.score, closeness: h.score }))
  } catch (err) {
    logger.warning(`[plur] PGLite searchVector failed: ${(err as Error).message}. Falling back to JSON cache.`)
    return embeddingRanking(filtered, query, limit, plur.paths.root)
  }
}

// Embedding search helper always returns an empty list when no embedder is available.
export async function primarySemanticRecall(
  plur: Plur,
  adapter: StorageAdapter,
  query: string,
  limit: number,
  options?: Omit<RecallOptions, 'mode' | 'llm'>,
): Promise<MeaningHit[]> {
  const fallback = async () =>
    embeddingRanking(await plur._filterEngrams(options), query, limit, plur.paths.root, { disabled: plur._embeddingsDisabled })
  if (plur._embeddingsDisabled) return []
  const { embed } = await import('../embeddings.js')
  const queryVec = await embed(query, 'query')
  if (!queryVec) return fallback()
  try {
    if (typeof adapter.listEngramsMissingEmbeddings === 'function') {
      const gap = await adapter.listEngramsMissingEmbeddings(1)
      if (gap.length > 0) {
        plur._afterStoreCommit(() => plur._kickPrimaryAutoEmbed(adapter))
        return fallback()
      }
    }
    const keep = async (found: VectorSearchHit[]): Promise<VectorSearchHit[]> => {
      const surviving = new Set((await plur._servedRows(found.map(h => h.engram), options)).map(e => e.id))
      return found.filter(h => surviving.has(h.engram.id))
    }
    const hits = await plur._permittedVectorHits(n => adapter.searchVector(queryVec, n, {
      scopes: options?.scopes,
      scope: options?.scope,
      visibilityGrants: plur._grantedScopes(),
      ...readerFilter(options),
    }), Math.max(limit * 3, 50), limit, keep)
    const primaryScored: SimilarityResult[] = hits.map(h => ({ engram: h.engram, score: Math.max(0, Math.min(1, h.score)) }))
    const outsiders = await plur._servedRows(await plur._engramsOutsidePrimaryStore(options), options)
    const outsiderScored = outsiders.length > 0 ? await embeddingSearchWithScores(outsiders, query, limit, plur.paths.root) : []
    return [...primaryScored, ...outsiderScored]
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map(s => ({ ...s, closeness: s.score }))
  } catch (err) {
    logger.warning(`[plur] primary-store searchVector failed: ${(err as Error).message}. Falling back to in-memory semantic recall.`)
    return fallback()
  }
}

export async function primaryHybridRecall(
  plur: Plur,
  adapter: StorageAdapter,
  query: string,
  limit: number,
  rerank?: RerankOptions,
  options?: Omit<RecallOptions, 'mode' | 'llm'>,
  onFused?: (r: HybridSearchResult) => void,
  onKeyword?: (engrams: Engram[]) => void,
  legsOpts?: PrimaryHybridExtra,
): Promise<{ result: HybridSearchResult } | { fallback: DegradedReason | null }> {
  const startedAt = performance.now()
  const wantReranker = rerank?.reranker && !isRerankerOff(rerank.reranker)
  const embLimit = wantReranker ? Math.max(limit * 3, 50) : limit * 2
  const bm25Limit = wantReranker ? Math.max(limit * 3, 50) : limit * 3
  const lexicalQuery = legsOpts?.lexicalQuery ?? (isQueryRewriteDisabled() ? query : rewriteLexicalQuery(query))

  const keywordEarly = (async () => {
    const kwStart = performance.now()
    const outsiders = await plur._engramsOutsidePrimaryStore(options)
    let scores: ReadonlyMap<string, number> = new Map()
    const keyword = await plur._primaryKeywordLeg(adapter, lexicalQuery, bm25Limit, options, outsiders, s => { scores = s })
    onKeyword?.(keyword)
    return { outsiders, keyword, scores, keyword_ms: elapsedMs(kwStart) }
  })()
  keywordEarly.catch(() => {})

  const vecStart = performance.now()
  const { embed } = await import('../embeddings.js')
  const queryVec = plur._embeddingsDisabled ? null : await embed(query, 'query')
  if (!queryVec) return { fallback: null }
  try {
    if (typeof adapter.listEngramsMissingEmbeddings === 'function') {
      const gap = await adapter.listEngramsMissingEmbeddings(1)
      if (gap.length > 0) {
        plur._afterStoreCommit(() => plur._kickPrimaryAutoEmbed(adapter))
        return { fallback: 'store_embeddings_incomplete' }
      }
    }
    const gated = typeof adapter.listEngramsMissingEmbeddings === 'function'
    const domain = options?.domain
    const keep = async (found: VectorSearchHit[]): Promise<VectorSearchHit[]> => {
      const surviving = new Set((await plur._servedRows(found.map(h => h.engram), options))
        .filter(e => !domain || e.domain?.startsWith(domain))
        .map(e => e.id))
      return found.filter(h => surviving.has(h.engram.id))
    }
    const hits = await plur._permittedVectorHits(n => adapter.searchVector(queryVec, n, {
      scopes: options?.scopes,
      scope: options?.scope,
      visibilityGrants: plur._grantedScopes(),
      domain: options?.domain,
      ...readerFilter(options),
    }), embLimit, legsOpts ? 0 : limit, keep)
    const primaryScored: SimilarityResult[] = hits.map(h => ({ engram: h.engram, score: Math.max(0, Math.min(1, h.score)) }))
    if (primaryScored.length === 0 && !gated) return { fallback: null }

    const { outsiders, keyword, scores, keyword_ms } = await keywordEarly
    const extra = await plur._servedRows(outsiders, options)
    const outsiderScored = extra.length > 0 ? await embeddingSearchWithScores(extra, query, embLimit, plur.paths.root) : []
    const vector_ms = elapsedMs(vecStart)
    const meaningScored = [...primaryScored, ...outsiderScored].sort((a, b) => b.score - a.score).slice(0, embLimit)
    legsOpts?.onLegs?.(keyword, meaningScored)
    const result = await assembleRrfHybridResult({
      query,
      limit,
      keywordLeg: keyword.map(engram => ({ engram, score: scores.get(engram.id) })),
      meaningLeg: meaningScored,
      closeness: new Map(meaningScored.map(m => [m.engram.id, m.score])),
      mode: 'hybrid',
      rerank,
      onFused,
      timings: { vector_ms, keyword_ms },
      startedAt,
    })
    return { result }
  } catch (err) {
    logger.warning(`[plur] primary-store search failed in hybrid recall: ${(err as Error).message}. Falling back to in-memory hybrid recall.`)
    return { fallback: null }
  }
}

export function matchLegacyPackIdRow(engrams: Engram[], id: string): Engram | null {
  const rows: Array<{ row: Engram; pack: string }> = []
  for (const e of engrams) {
    const pack = packNameOf(e)
    if (typeof pack === 'string') rows.push({ row: e, pack })
    else if (e.id === id) return null
  }
  return matchLegacyPackId(rows, id)
}

export function matchPackOriginalIdRow(engrams: Engram[], id: string): Engram | null {
  const matches = engrams.filter(e => {
    const pack = packNameOf(e)
    return typeof pack === 'string' && e.id === packEngramId(id, pack)
  })
  return matches.length === 1 ? matches[0] : null
}

export function matchOldFormIdRow(engrams: Engram[], id: string): Engram | null {
  const ns = parseNamespacedId(id)
  if (!ns) return null
  const matches = engrams.filter(e => {
    const stored = storeScopeOf(e)
    const scope = typeof stored === 'string' ? stored : e.scope
    const row = parseNamespacedId(e.id, true)
    return row !== null && typeof scope === 'string' && row.prefix === storePrefix(scope)
      && legacyStorePrefix(scope) === ns.prefix && row.bare === ns.bare
  })
  return matches.length === 1 ? matches[0] : null
}

export async function fetchRemoteRowsByIds(plur: Plur, ids: string[], capability: string): Promise<Engram[]> {
  const out: Engram[] = []
  const taken = new Set<string>()
  for (const entry of (plur.config.stores ?? [])) {
    if (!entry.url) continue
    if (plur._remoteOnly && (entry.scope !== plur._remoteOnly.scope || !plur._isDeliverableTeamScope(entry.scope))) continue
    const prefixRe = new RegExp(`^(ENG|ABS|META)-${escapeRegExp(storePrefix(entry.scope))}-`)
    const oldPrefix = legacyStorePrefix(entry.scope)
    const oldIsMine = (plur.config.stores ?? []).filter(e => !!e.url && legacyStorePrefix(e.scope) === oldPrefix).length === 1
    const serverIdOf = (id: string): string | null => {
      if (prefixRe.test(id)) return plur._stripRemotePrefix(id, entry.scope)
      const old = oldIsMine ? parseNamespacedId(id) : null
      return old && old.prefix === oldPrefix ? old.bare : null
    }
    const mine = ids.filter(id => !taken.has(id) && serverIdOf(id) !== null).slice(0, GET_BY_IDS_REMOTE_CAP)
    if (mine.length === 0) continue
    const driver = plur._getRemoteDriver({ url: entry.url, token: entry.token, scope: entry.scope })
    if (!(await driver.hasCapability(capability))) continue
    const rows = await Promise.all(mine.map(async id => {
      const row = await driver.getById(serverIdOf(id)!)
      return row ? { id, row } : null
    }))
    for (const hit of rows) {
      if (!hit) continue
      if (hit.row.scope !== 'global' && !isScopeWithin(hit.row.scope, entry.scope)) continue
      if (plur._remoteOnly && hit.row.scope !== 'global' && !(plur._isDeliverableTeamScope(hit.row.scope) && isScopeWithin(hit.row.scope, entry.scope))) continue
      taken.add(hit.id)
      out.push({ ...admitServerRow(hit.row, entry.scope), id: hit.id })
    }
  }
  return out
}

export function applyResidualFiltersForRead(
  plur: Plur,
  engrams: Engram[],
  options?: RecallOptions & { include_expired?: boolean },
): Engram[] {
  let out = withoutRemoteOnlyQueued(engrams)
  // In-memory recall always applies the permitted-scope list identically to database pushdown.
  const mayServe = compileServe(plur._serveRequest('search', options))
  out = out.filter(e => mayServe(e as ServableEngram).serve)
  if (options?.tags?.length) {
    const wanted = new Set(options.tags.map(t => t.toLowerCase()))
    out = out.filter(e => e.tags?.some(t => wanted.has(t.toLowerCase())))
  }
  if (options?.min_strength !== undefined) {
    out = out.filter(e => e.activation.retrieval_strength >= options.min_strength!)
  }
  return out
}

// In a remote-only folder, recall filtering reads only team rows and packs, never the personal store.
export async function filterEngramsForRead(
  plur: Plur,
  options?: RecallOptions & { include_expired?: boolean },
): Promise<Engram[]> {
  let engrams: Engram[]
  if (plur.indexedStorage && !plur._remoteOnly) {
    const indexed = await plur.indexedStorage.loadFiltered({
      status: 'active',
      scope: options?.scope,
      scopes: options?.scopes,
      visibilityGrants: plur._grantedScopes(),
      domain: options?.domain,
    })
    const seen = new Set(indexed.map(e => e.id))
    const outsiders = (await plur._engramsOutsidePrimaryStore(options)).filter(e => !seen.has(e.id))
    engrams = [...indexed, ...outsiders]
  } else {
    const adapter = plur._remoteOnly ? null : plur._primaryQueryAdapter()
    if (adapter && typeof adapter.loadFiltered === 'function' && !plur.pgliteAdapter) {
      // Guard is kept as defence even where it cannot be false by construction.
      const primaryRows = await adapter.loadFiltered({
        status: 'active',
        scope: options?.scope,
        scopes: options?.scopes,
        visibilityGrants: plur._grantedScopes(),
        domain: options?.domain,
      })
      const outsiders = await plur._engramsOutsidePrimaryStore(options)
      engrams = [...primaryRows, ...outsiders]
    } else {
      engrams = await plur._readCorpus()
      if (options?.domain) engrams = engrams.filter(e => e.domain?.startsWith(options.domain!))
      if (options?.scope) {
        const visible = makeVisibilityPredicate(options.scope, plur._grantedScopes())
        engrams = engrams.filter(e => visible(e.scope))
      }
    }
  }
  return await plur._servedRows(engrams, options)
}

function updateCoAccessEdges(
  allEngrams: Engram[],
  results: Engram[],
  today: string,
  touched: Map<string, Engram>,
): AssociationChange[] {
  const changes: AssociationChange[] = []
  const topHalf = results.slice(0, Math.max(2, Math.ceil(results.length / 2)))
  const topIds = topHalf.map(e => e.id)
  for (const sourceId of topIds) {
    const source = allEngrams.find(e => e.id === sourceId)
    if (!source) continue
    if (!Array.isArray(source.associations)) source.associations = []
    for (const targetId of topIds) {
      if (targetId === sourceId) continue
      const existing = source.associations.find(a => a.type === 'co_accessed' && a.target === targetId)
      if (existing) {
        const was = roundStrength(existing.strength)
        existing.strength = Math.min(0.95, existing.strength + 0.05)
        const now = roundStrength(existing.strength)
        if (now !== was) changes.push([sourceId, targetId, was, now])
        existing.updated_at = today
        touched.set(source.id, source)
      } else if (source.associations.filter(a => a.type === 'co_accessed').length < 5) {
        source.associations.push({ target_type: 'engram', target: targetId, type: 'co_accessed', strength: 0.3, updated_at: today })
        changes.push([sourceId, targetId, null, 0.3])
        touched.set(source.id, source)
      }
    }
  }
  return changes
}

export async function reactivateRecallResults(
  plur: Plur,
  results: Engram[],
  opts?: { lockWaitMs?: number; deadlineAt?: number; cancel?: { abandoned: boolean } },
): Promise<void> {
  if (plur._readonly || results.length === 0 || plur._remoteOnly) return
  const isStoreEngram = (e: Engram) =>
    Boolean(originalIdOf(e)) || /^(ENG|ABS|META)-[A-Z]{3}(?:[A-Z]{8})?-/.test(e.id)
  const primaryResults = results.filter(e => !isStoreEngram(e))
  if (primaryResults.length === 0) return

  let acquired = false
  let abandoned = false
  const lockOptions: AsyncLockOptions | undefined = opts?.lockWaitMs !== undefined
    ? { acquireTimeout: opts.lockWaitMs, baseDelay: 25 }
    : undefined
  const tooLate = (): boolean => abandoned || opts?.cancel?.abandoned === true
    || (opts?.deadlineAt !== undefined && Date.now() >= opts.deadlineAt)

  // Defensive default guarantees rows written without schema never crash reactivation.
  const locked = plur._withStoreLock(plur.paths.engrams, async () => {
    acquired = true
    if (tooLate()) return
    const resultIds = new Set(primaryResults.map(e => e.id))
    // Only ever re-read the touched rows under the lock when targeted lookups are available.
    const store = plur._storeAt(plur.paths.engrams)
    const canTarget = Boolean(store.loadByIds && store.updateMany)
    const allEngrams = canTarget ? await store.loadByIds!([...resultIds]) : await plur._primaryStore.load()
    const today = plur._now().toISOString().slice(0, 10)
    const touched = new Map<string, Engram>()

    for (const e of allEngrams) {
      if (resultIds.has(e.id)) {
        e.activation.retrieval_strength = reactivate(e.activation.retrieval_strength)
        e.activation.last_accessed = today
        e.activation.frequency += 1
        touched.set(e.id, e)
      }
    }
    let linkChanges: AssociationChange[] = []
    if (results.length >= 2 && plur.config.injection?.co_access !== false) {
      linkChanges = updateCoAccessEdges(allEngrams, results, today, touched)
    }
    if (touched.size === 0 || tooLate()) return
    if (canTarget) await store.updateMany!([...touched.values()])
    else await plur._writeEngrams(plur.paths.engrams, allEngrams)
    // After the store write: the log tells what the store holds.
    if (linkChanges.length > 0) {
      plur._appendHistory({ event: 'associations_changed', engram_id: '', timestamp: plur._now().toISOString(), data: { links: linkChanges } })
    }
    await plur._syncIndex()
  }, lockOptions)

  if (opts?.lockWaitMs === undefined) return await locked
  const waited = await settleBy(locked, Date.now() + opts.lockWaitMs)
  if (!waited.done && !acquired) {
    abandoned = true
    locked.catch(() => { /* the abandoned waiter's give-up is expected */ })
    return
  }
  await locked
}

export async function hybridCandidatesForRead(
  plur: Plur,
  query: string,
  options?: RecallOptions & { include_expired?: boolean },
): Promise<Engram[]> {
  const adapter = plur._remoteOnly ? null : plur._primaryQueryAdapter()
  if (adapter?.searchBM25Exhaustive) {
    try {
      const narrowed = await adapter.searchBM25Exhaustive(query, {
        limit: (options?.limit ?? 20) * PUSHDOWN_OVERFETCH,
        status: 'active',
        ...(options?.scope !== undefined ? { scope: options.scope } : {}),
        ...(options?.scopes !== undefined ? { scopes: options.scopes } : {}),
        ...(options?.domain !== undefined ? { domain: options.domain } : {}),
        // Visibility grants widen only the visibility clause and never touch scope authorization.
        visibilityGrants: plur._grantedScopes(),
        ...readerFilter(options),
      })
      if (narrowed.exhausted) {
        const seen = new Set(narrowed.rows.map(e => e.id))
        const outsiders = (await plur._engramsOutsidePrimaryStore(options)).filter(e => !seen.has(e.id))
        return await plur._servedRows([...narrowed.rows, ...outsiders], options)
      }
    } catch { /* fallback to in-memory read */ }
  }
  return await plur._filterEngrams(options)
}

export async function reactivateWithinDeadline(
  plur: Plur,
  results: Engram[],
  deadlineAt: number,
): Promise<void> {
  // Post-recall refresh never takes the store lock after the reply; with no time left it is skipped.
  const remaining = deadlineAt - Date.now()
  if (!(remaining > 0)) return
  const cancel = { abandoned: false }
  const work = plur._reactivateResults(results, {
    lockWaitMs: Math.min(RECALL_BOOKKEEPING_LOCK_WAIT_MS, remaining), deadlineAt, cancel,
  }).catch(err => {
    logger.debug(`[plur:recall] activation refresh skipped: ${(err as Error).message}`)
  })
  const waited = await settleBy(work, deadlineAt)
  if (!waited.done) cancel.abandoned = true
}

export async function bookkeepingWithinDeadline(
  plur: Plur,
  deadlineAt: number | undefined,
  body: (tooLate: () => boolean) => Promise<void>,
  minRemainingMs = 0,
): Promise<void> {
  if (deadlineAt === undefined || !Number.isFinite(deadlineAt)) {
    await plur._withStoreLock(plur.paths.engrams, () => body(() => false))
    return
  }
  // Post-recall refresh never takes the store lock after the reply; with no time left it is skipped.
  const remaining = deadlineAt - Date.now()
  if (!(remaining > 0) || remaining < minRemainingMs) return
  let abandoned = false
  const tooLate = (): boolean => abandoned || Date.now() >= deadlineAt
  const locked = plur._withStoreLock(plur.paths.engrams, async () => {
    if (tooLate()) return
    await body(tooLate)
  }, { acquireTimeout: Math.min(RECALL_BOOKKEEPING_LOCK_WAIT_MS, remaining), baseDelay: 25 })
  const waited = await settleBy(locked, deadlineAt)
  if (!waited.done) {
    abandoned = true
    locked.catch(() => { /* the abandoned waiter's give-up is expected */ })
    return
  }
  if (waited.error !== undefined) throw waited.error
}
