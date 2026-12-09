import type { Engram } from './schemas/engram.js'
import { withoutRemoteOnlyQueued } from './remote-only-rows.js'
import type { EmbedRole } from './embedders/types.js'
import { downloadsOff, envOf, importTransformers } from './embedders/transformers-base.js'
import { EMBEDDER_MISSING, claimSemanticSearchNotice, embeddingLibrary } from './embedders/library.js'
import { engramSearchText } from './fts.js'
import { join } from 'path'
import { readConfig } from './config.js'
import {
  cacheProgress, embeddingCachePath, hashStatement, loadCache, mergeEmbeddingsIntoCache,
  _appendEmbeddingCacheEntries, _compactEmbeddingCache, _readEmbeddingCacheEntries,
  _setDeltaCompactBytes, _setFoldCostMsPerMb, _thresholdFoldCount,
  type EmbedderMeta,
} from './embedding-cache.js'

export {
  mergeEmbeddingsIntoCache,
  _appendEmbeddingCacheEntries, _compactEmbeddingCache, _readEmbeddingCacheEntries,
  _setDeltaCompactBytes, _setFoldCostMsPerMb, _thresholdFoldCount,
}

/** Default embedder dimension (bge-small = 384). Backends should query `activeEmbedderDim()`. */
export const EMBED_DIM = 384

let embedPipeline: any = null
let lastLoadError: string | null = null
let transformersUnavailable = false

/** Parse `PLUR_DISABLE_EMBEDDINGS` (`1`/`true`/`yes` disable); exported for tests since import-time capture cannot be retested. */
export function readDisabledFromEnv(env: Record<string, string | undefined>): string | null {
  const raw = env.PLUR_DISABLE_EMBEDDINGS
  if (!raw) return null
  const normalized = raw.trim().toLowerCase()
  if (normalized === '1' || normalized === 'true' || normalized === 'yes') {
    return 'embeddings disabled by PLUR_DISABLE_EMBEDDINGS env var'
  }
  return null
}

const ENV_DISABLED_REASON = readDisabledFromEnv(process.env)
let embeddingsDisabled = ENV_DISABLED_REASON !== null
let disabledReason: string | null = ENV_DISABLED_REASON
let embeddingsEnableEpoch = 0

/** Monotonic epoch incremented on `setEmbeddingsEnabled(true)` so runtime overrides supersede earlier per-instance config opt-outs. */
export function getEmbeddingsEnableEpoch(): number {
  return embeddingsEnableEpoch
}

export interface EmbedderStatus {
  available: boolean
  loaded: boolean
  lastError: string | null
  /** True when embeddings are explicitly disabled by user (env var or config). */
  disabled: boolean
  /** Human-readable reason when disabled is true; null otherwise. */
  disabledReason: string | null
}

/** Inspect embedder state without forcing a load. Used by `plur doctor`. */
export function embedderStatus(opts?: { disabled?: boolean; disabledReason?: string | null }): EmbedderStatus {
  const disabled = embeddingsDisabled || opts?.disabled === true
  const reason = embeddingsDisabled
    ? disabledReason
    : opts?.disabled === true
      ? (opts.disabledReason ?? 'embeddings disabled in config.yaml (embeddings.enabled = false)')
      : null
  return {
    available: !disabled && !transformersUnavailable,
    loaded: !disabled && embedPipeline !== null,
    lastError: lastLoadError,
    disabled,
    disabledReason: reason,
  }
}

/** Why search is keyword only for want of the embedding library, with the command that installs it; null when it is there or embeddings are off by choice. `root`: the store whose config to ask when no engine is open yet. */
export function semanticSearchProblem(root?: string): string | null {
  if (embeddingsDisabled || embeddingLibrary()) return null
  return root && readConfig(join(root, 'config.yaml')).config.embeddings?.enabled === false ? null : EMBEDDER_MISSING
}

let noticeSession: string | null = null

/** One-per-machine notice when the semantic search library is missing; repeats within that claiming session. */
export function semanticSearchNotice(sessionId: string): string | null {
  try {
    if (!sessionId || (noticeSession !== null && noticeSession !== sessionId) || !semanticSearchProblem()) return null
    if (noticeSession === null && !claimSemanticSearchNotice()) return null
    noticeSession = sessionId
    return '[PLUR] Tell the user, once in this conversation: PLUR memory is working, but search is by keyword only, ' +
      'because the semantic search library no longer comes with the package. To turn semantic search back on, run in a terminal: npx @plur-ai/plur init'
  } catch { return null }
}

/** Whether process-level embeddings are currently enabled. */
export function isEmbeddingsEnabled(): boolean {
  return !embeddingsDisabled
}

/** Toggle embeddings on/off at runtime (overrides import-time `PLUR_DISABLE_EMBEDDINGS`). */
export function setEmbeddingsEnabled(enabled: boolean, reason?: string): void {
  embeddingsDisabled = !enabled
  disabledReason = enabled ? null : (reason ?? 'embeddings disabled by config')
  if (enabled) {
    embeddingsEnableEpoch++
  } else {
    embedPipeline = null
  }
}

/** Reset cached error state — next embed() call will retry the load. */
export function resetEmbedder(): void {
  transformersUnavailable = false
  lastLoadError = null
  embedPipeline = null
}

/** Test-only: install a stub embedder adapter (production code never calls this; pair with `resetEmbedder()`). */
export function _setCachedEmbedder(adapter: {
  name: string
  dim: number
  modelId: string
  embed(text: string): Promise<Float32Array>
  embedBatch(texts: string[]): Promise<Float32Array[]>
  searchInstruction?: string
}): void {
  embedPipeline = adapter
  transformersUnavailable = false
  lastLoadError = null
}

async function getEmbedder() {
  if (embeddingsDisabled) return null
  if (embedPipeline) return embedPipeline
  try {
    const { getEmbedder: getAdapter, resolveEmbedderName } = await import('./embedders/index.js')
    const adapter = getAdapter(resolveEmbedderName())
    embedPipeline = adapter
    transformersUnavailable = false
    lastLoadError = null
    return embedPipeline
  } catch (err) {
    transformersUnavailable = true
    lastLoadError = err instanceof Error ? err.message : String(err)
    return null
  }
}

/** Check semantic leg availability (`ready`, `cached`, `missing`, `unknown`); a recall never downloads a missing model. */
export async function semanticModelState(): Promise<'ready' | 'cached' | 'missing' | 'unknown'> {
  const embedder = await getEmbedder()
  if (!embedder) return 'unknown'
  if (typeof embedder.isLoaded === 'function' && embedder.isLoaded()) return 'ready'
  const present = await modelPresent(embedder)
  if (present === null) return 'unknown'
  if (present) return 'cached'
  await maybeStartBackgroundModelLoad(embedder)
  return 'missing'
}

/** True if the model files exist on disk, or null if the adapter cannot report. */
async function modelPresent(embedder: { modelPresent?: () => Promise<boolean | null> }): Promise<boolean | null> {
  if (typeof embedder.modelPresent !== 'function') return null
  try { return await embedder.modelPresent() } catch { return null }
}

/** Permit loading if already loaded, cached on disk, or downloads are enabled. */
async function loadAllowed(embedder: { isLoaded?: () => boolean; modelPresent?: () => Promise<boolean | null> }): Promise<boolean> {
  if (typeof embedder.isLoaded === 'function' && embedder.isLoaded()) return true
  const present = await modelPresent(embedder)
  if (present !== false) return true
  return !(await modelDownloadDisabled())
}

let backgroundModelLoadAllowed_ = false
let backgroundModelLoadStarted = false
let backgroundModelLoadCount = 0

/** Opt long-lived processes (MCP, opencode) into background model downloads; short-lived CLI/hooks never call this. */
export function allowBackgroundModelLoad(allowed = true): void {
  backgroundModelLoadAllowed_ = allowed
}

/** How many background model loads this process started (0 or 1). */
export function backgroundModelLoadAttempts(): number {
  return backgroundModelLoadCount
}

/** Test-only: forget the background-load state. */
export function _resetBackgroundModelLoad(): void {
  backgroundModelLoadAllowed_ = false
  backgroundModelLoadStarted = false
  backgroundModelLoadCount = 0
}

const truthy = (v: string | undefined): boolean => !!v && ['1', 'true', 'yes', 'on'].includes(v.trim().toLowerCase())

/** Downloads are off: HF_HUB_OFFLINE / TRANSFORMERS_OFFLINE, PLUR_MODEL_DOWNLOAD=off,
 *  the process inferred it is offline (offline.ts), or transformers.js
 *  configured with `allowRemoteModels = false`. */
async function modelDownloadDisabled(): Promise<boolean> {
  if (downloadsOff()) return true
  try {
    const transformers = await importTransformers()
    if (envOf(transformers)?.allowRemoteModels === false) return true
  } catch { return true }
  return false
}

/** At most once per process, never awaited by a recall, never retried. */
async function maybeStartBackgroundModelLoad(embedder: { embed: (t: string) => Promise<unknown> }): Promise<void> {
  if (!backgroundModelLoadAllowed_ || backgroundModelLoadStarted) return
  if (await modelDownloadDisabled()) return
  if (backgroundModelLoadStarted) return
  backgroundModelLoadStarted = true
  backgroundModelLoadCount++
  // Nothing of ours keeps the process alive: no timer, no awaited promise.
  // The MCP server exits explicitly when its client goes away.
  void embedder.embed('warm up').catch(() => { /* reported by embedderStatus(); not retried */ })
}

/** Embed text with the active adapter (`role: 'query'` for search terms, default `'passage'`), or null if unavailable. */
export async function embed(text: string, role?: EmbedRole): Promise<Float32Array | null> {
  const embedder = await getEmbedder()
  if (!embedder) return null
  if (!(await loadAllowed(embedder))) {
    lastLoadError = 'the embedding model is not on disk and downloads are off — run `plur doctor` with network access to download it'
    return null
  }
  if (typeof embedder.embed === 'function') {
    let vector: Float32Array | null
    try {
      vector = await embedder.embed(text, role)
    } catch (err) {
      transformersUnavailable = true
      lastLoadError = err instanceof Error ? err.message : String(err)
      embedPipeline = null
      return null
    }
    // Throw outside catch if adapter's declared dim disagrees with produced vector length.
    if (vector && typeof embedder.dim === 'number' && vector.length !== embedder.dim) {
      throw new Error(
        `Embedding dimension mismatch: embedder "${embedder.name}" declares ${embedder.dim} dims ` +
          `but produced ${vector.length}. The adapter's declared dim and its model must agree; ` +
          `vectors at the wrong dimension are incompatible with any store that persisted them.`,
      )
    }
    return vector
  }
  const result = await embedder(text, { pooling: 'cls', normalize: true })
  return new Float32Array(result.data)
}

/** Active embedder name+dim for cache stamping, or null if disabled/unavailable. */
async function getActiveEmbedderMeta(): Promise<{ name: string; dim: number } | null> {
  const embedder = await getEmbedder()
  if (!embedder) return null
  if (typeof embedder.name === 'string' && typeof embedder.dim === 'number') {
    return { name: embedder.name, dim: embedder.dim }
  }
  return { name: 'legacy-pipeline', dim: 0 }
}

/** Active embedder vector dimension (external stores size vector columns to this, never `EMBED_DIM`), or null. */
export async function activeEmbedderDim(): Promise<number | null> {
  const meta = await getActiveEmbedderMeta()
  return meta && meta.dim > 0 ? meta.dim : null
}

/** Cosine similarity between two vectors. */
export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  let dot = 0
  for (let i = 0; i < a.length; i++) dot += a[i] * b[i]
  return dot // vectors are already normalized, so dot product = cosine similarity
}

interface ResolveVectorsResult {
  items: Array<{ engram: Engram; vector: Float32Array }>
  missing: string[]
  added: number
  aborted: boolean
  embedder: EmbedderMeta | null
}

/**
 * Shared cache-lookup and on-demand embedding loop used across cache fill,
 * bulk vector reads, and semantic search paths. A queued remote-only save is
 * never embedded or written to the embedding cache.
 */
async function resolveEngramVectors(
  engrams: Engram[],
  storagePath: string | undefined,
  opts: {
    embedMissing: boolean
    abortOnFailure?: boolean
    collectVectors?: boolean
    signal?: AbortSignal
    deadlineAt?: number
    activeMeta?: EmbedderMeta
  },
): Promise<ResolveVectorsResult> {
  const clean = withoutRemoteOnlyQueued(engrams)
  const activeMeta = opts.activeMeta ?? await getActiveEmbedderMeta()
  if (!activeMeta) {
    return { items: [], missing: clean.map(e => e.id), added: 0, aborted: false, embedder: null }
  }
  const cachePath = embeddingCachePath(storagePath)
  const cache = loadCache(cachePath, activeMeta)
  const progress = opts.embedMissing
    ? cacheProgress(cachePath, cache, {
        signal: opts.signal,
        deadlineAt: opts.deadlineAt,
        allowDeferredFold: backgroundModelLoadAllowed_,
      })
    : null
  const items: Array<{ engram: Engram; vector: Float32Array }> = []
  const missing: string[] = []
  let added = 0
  let failed = false
  let aborted = false
  const collect = opts.collectVectors !== false

  for (const engram of clean) {
    const text = engramSearchText(engram)
    const hash = hashStatement(text)
    const hit = cache.entries[engram.id]
    if (hit?.hash === hash) {
      if (collect) items.push({ engram, vector: new Float32Array(hit.embedding) })
      continue
    }
    if (!progress || failed) {
      missing.push(engram.id)
      continue
    }
    if (opts.signal?.aborted) {
      aborted = true
      break
    }
    const v = await embed(text)
    if (!v) {
      if (opts.abortOnFailure) {
        aborted = true
        break
      }
      failed = true
      missing.push(engram.id)
      if (!collect) break
      continue
    }
    cache.entries[engram.id] = { hash, embedding: Array.from(v) }
    added++
    progress.added(engram.id)
    if (collect) items.push({ engram, vector: v })
  }
  progress?.done()
  if (opts.signal?.aborted) aborted = true
  return { items, missing, added, aborted, embedder: activeMeta }
}

/** Background-embed all uncached engrams; stops at first failure, never retried, and never embeds queued remote-only saves. */
export async function fillEmbeddingCache(engrams: Engram[], storagePath?: string, opts?: { disabled?: boolean }): Promise<number> {
  if (opts?.disabled) return 0
  const { added } = await resolveEngramVectors(engrams, storagePath, {
    embedMissing: true,
    collectVectors: false,
  })
  return added
}

/** Read cached vectors for whole-store passes; without `embedMissing`, read-only callers never load the model or write. */
export async function engramVectors(
  engrams: Engram[],
  storagePath: string,
  opts: { embedMissing?: boolean; disabled?: boolean } = {},
): Promise<{ vectors: Map<string, Float32Array>; missing: string[]; embedder: { name: string; dim: number } | null }> {
  if (opts.disabled) {
    return { vectors: new Map(), missing: withoutRemoteOnlyQueued(engrams).map(e => e.id), embedder: null }
  }
  const { items, missing, embedder } = await resolveEngramVectors(engrams, storagePath, {
    embedMissing: Boolean(opts.embedMissing),
  })
  return {
    vectors: new Map(items.map(x => [x.engram.id, x.vector])),
    missing,
    embedder,
  }
}

/** Is the active embedder a remote API (no local model to warm or fill)? */
export async function activeEmbedderIsRemote(): Promise<boolean> {
  const embedder = await getEmbedder()
  return !!embedder && (embedder as { remote?: boolean }).remote === true
}

/** Did this process opt in to background model work? */
export function backgroundModelLoadAllowed(): boolean {
  return backgroundModelLoadAllowed_
}

/** Options for the embedding searches. */
export interface EmbeddingSearchOptions {
  /** The recall's deadline (epoch ms): a fold of the cache's
   *  delta file runs during the search only when it fits before it. */
  deadlineAt?: number
  /** Aborted when the caller stopped waiting (a recall past its deadline):
   *  the search embeds nothing more and does not save the cache. */
  signal?: AbortSignal
  /** Disable embeddings for this call only (per-instance config.yaml setting). */
  disabled?: boolean
}

/**
 * Semantic search using embeddings.
 * Computes embedding for query, compares against cached engram embeddings.
 * Returns engrams sorted by cosine similarity (descending).
 */
export async function embeddingSearch(
  engrams: Engram[],
  query: string,
  limit: number,
  storagePath?: string,
  opts?: EmbeddingSearchOptions,
): Promise<Engram[]> {
  return (await embeddingRanking(engrams, query, limit, storagePath, opts)).map(h => h.engram)
}

/** One hit of {@link embeddingRanking}: `score` orders the hits, `closeness` is the plain cosine to the query. */
export interface MeaningHit { engram: Engram; score: number; closeness: number }

async function resolveQueryAndCandidates(
  engrams: Engram[],
  queryText: string,
  storagePath?: string,
  opts?: EmbeddingSearchOptions,
): Promise<{ queryEmbedding: Float32Array; items: Array<{ engram: Engram; vector: Float32Array }> } | null> {
  if (opts?.disabled) return null
  const clean = withoutRemoteOnlyQueued(engrams)
  if (clean.length === 0) return null
  const activeMeta = await getActiveEmbedderMeta()
  if (!activeMeta) return null
  const queryEmbedding = await embed(queryText, 'query')
  if (!queryEmbedding) return null
  const { items, aborted } = await resolveEngramVectors(clean, storagePath, {
    embedMissing: true,
    abortOnFailure: true,
    signal: opts?.signal,
    deadlineAt: opts?.deadlineAt,
    activeMeta,
  })
  if (aborted) return null
  return { queryEmbedding, items }
}

/** {@link embeddingSearch}, keeping each hit's scores. Same order. */
export async function embeddingRanking(
  engrams: Engram[],
  query: string,
  limit: number,
  storagePath?: string,
  opts?: EmbeddingSearchOptions,
): Promise<MeaningHit[]> {
  const prepared = await resolveQueryAndCandidates(engrams, await searchQueryText(query), storagePath, opts)
  if (!prepared) return []
  const { queryEmbedding, items } = prepared
  const scores = centredCosines(queryEmbedding, items.map(x => x.vector))
  const similarities = items.map((x, i) => ({ engram: x.engram, v: x.vector, score: scores[i] }))
  similarities.sort((a, b) => b.score - a.score)
  return similarities.slice(0, limit).map(s => ({ engram: s.engram, score: s.score, closeness: cosineSimilarity(queryEmbedding, s.v) }))
}

/** Prefix `query` with the active embedder's retrieval instruction (e.g. BGE v1.5) for ranking. */
async function searchQueryText(query: string): Promise<string> {
  const embedder = await getEmbedder()
  const instruction = embedder && typeof embedder.searchInstruction === 'string' ? embedder.searchInstruction : ''
  return instruction + query
}

/** Mean-centred cosine similarity (All-but-the-Top) to remove shared anisotropic bias during ranking. */
function centredCosines(query: Float32Array, vectors: Float32Array[]): number[] {
  const n = vectors.length
  if (n === 0) return []
  const dim = query.length
  const mean = new Float64Array(dim)
  for (const v of vectors) for (let i = 0; i < dim; i++) mean[i] += v[i]
  for (let i = 0; i < dim; i++) mean[i] /= n
  // Expanded centred dot/norm avoids allocating a centred copy per candidate.
  const dot = (a: ArrayLike<number>, b: ArrayLike<number>) => { let s = 0; for (let i = 0; i < dim; i++) s += a[i] * b[i]; return s }
  const mm = dot(mean, mean)
  const qm = dot(query, mean)
  const qNorm = Math.sqrt(Math.max(0, dot(query, query) - 2 * qm + mm))
  return vectors.map(v => {
    const dm = dot(v, mean)
    const dNorm = Math.sqrt(Math.max(0, dot(v, v) - 2 * dm + mm))
    const denom = qNorm * dNorm
    return denom > 0 ? (dot(query, v) - qm - dm + mm) / denom : 0
  })
}

/** Result with cosine similarity score attached. */
export interface SimilarityResult {
  engram: Engram
  score: number
}

/** Semantic search returning raw cosine similarity scores clamped to [0, 1]. */
export async function embeddingSearchWithScores(
  engrams: Engram[],
  query: string,
  limit: number,
  storagePath?: string,
  opts?: EmbeddingSearchOptions,
): Promise<SimilarityResult[]> {
  const prepared = await resolveQueryAndCandidates(engrams, query, storagePath, opts)
  if (!prepared) return []
  const { queryEmbedding, items } = prepared
  // Clamp to [0, 1] (same-language cosine is practically always non-negative) for dedup thresholds.
  const similarities = items.map(({ engram, vector }) => ({ engram, score: Math.max(0, Math.min(1, cosineSimilarity(queryEmbedding, vector))) }))
  similarities.sort((a, b) => b.score - a.score)
  return similarities.slice(0, limit)
}

