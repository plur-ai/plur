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

/**
 * Embedding-based semantic search for engrams, via @huggingface/transformers (ONNX) through
 * the embedder factory (embedders/index.ts). Default BGE-small-en-v1.5 (384d);
 * PLUR_EMBEDDER=embedding-gemma, or opt-in `openai-3-large` (needs OPENAI_API_KEY).
 * Embeddings are cached per engram by content hash; the cache is stamped with embedder
 * name + dim and rebuilt on mismatch.
 */

/**
 * Dimension of the DEFAULT embedder (bge-small → 384). Kept for backward
 * compatibility.
 *
 * NOTE: the embedder is pluggable via PLUR_EMBEDDER, so the dimension of
 * vectors this install actually produces is NOT fixed at this value —
 * bge-base / embedding-gemma are 768, openai-3-large is 3072. Any backend that
 * persists vectors MUST size its column to the **active** embedder's dim,
 * obtained from `activeEmbedderDim()` — NOT this constant. `EMBED_DIM` remains
 * only as the documented default; `activeEmbedderDim()` is the source of truth.
 */
export const EMBED_DIM = 384

// Lazy-loaded pipeline — only initialized when first needed
let embedPipeline: any = null
let lastLoadError: string | null = null
// Allow callers to reset the cached failure state (e.g. after fixing model
// download). Setting transformersUnavailable=true here is a soft signal —
// getEmbedder() retries on every call until success.
let transformersUnavailable = false

// Opt-out: when true, getEmbedder() short-circuits to null without attempting
// a model load. Configurable via PLUR_DISABLE_EMBEDDINGS env var (read at
// import time) or PlurConfigSchema.embeddings.enabled=false (wired by Plur
// constructor via setEmbeddingsEnabled). Default: enabled.

/**
 * Parse the PLUR_DISABLE_EMBEDDINGS env var. Returns a human-readable
 * disabled-reason when the variable indicates opt-out, or null when
 * embeddings should remain enabled. Exported for unit testing — the
 * module-level capture happens once at import time and cannot be retested
 * from within the same process.
 *
 * Accepts truthy spellings: "1", "true", "yes" (case-insensitive). Any
 * other value (including unset, "0", "false", "") leaves embeddings enabled.
 */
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
export function embedderStatus(): EmbedderStatus {
  return {
    available: !embeddingsDisabled && !transformersUnavailable,
    loaded: embedPipeline !== null,
    lastError: lastLoadError,
    disabled: embeddingsDisabled,
    disabledReason,
  }
}

/** Why search is keyword only for want of the embedding library, with the command that installs it; null when it is there or embeddings are off by choice. `root`: the store whose config to ask when no engine is open yet. */
export function semanticSearchProblem(root?: string): string | null {
  if (embeddingsDisabled || embeddingLibrary()) return null
  return root && readConfig(join(root, 'config.yaml')).config.embeddings?.enabled === false ? null : EMBEDDER_MISSING
}

let noticeSession: string | null = null

/**
 * The line that tells the user semantic search is off because the embedding
 * library no longer comes with PLUR's packages: for the first session on this
 * machine that asks, and again in that session while this process lives, since
 * a host may rebuild its prompt several times before it answers. Null for
 * every other session, so one conversation per machine carries it.
 */
export function semanticSearchNotice(sessionId: string): string | null {
  try {
    if (!sessionId || (noticeSession !== null && noticeSession !== sessionId) || !semanticSearchProblem()) return null
    if (noticeSession === null && !claimSemanticSearchNotice()) return null
    noticeSession = sessionId
    return '[PLUR] Tell the user, once in this conversation: PLUR memory is working, but search is by keyword only, ' +
      'because the semantic search library no longer comes with the package. To turn semantic search back on, run in a terminal: npx @plur-ai/plur init'
  } catch { return null }
}

/**
 * Toggle embeddings on/off at runtime.
 *
 * Called by the Plur constructor when config.embeddings.enabled is false, and
 * available to host code that needs to flip state for tests or runtime
 * overrides. The PLUR_DISABLE_EMBEDDINGS env var takes precedence at import
 * time; calling setEmbeddingsEnabled(true) after that env var is set will
 * still re-enable.
 */
export function setEmbeddingsEnabled(enabled: boolean, reason?: string): void {
  embeddingsDisabled = !enabled
  disabledReason = enabled ? null : (reason ?? 'embeddings disabled by config')
  if (!enabled) {
    // Drop any loaded pipeline so the model can be unloaded by the GC.
    embedPipeline = null
  }
}

/** Reset cached error state — next embed() call will retry the load. */
export function resetEmbedder(): void {
  transformersUnavailable = false
  lastLoadError = null
  embedPipeline = null
}

/**
 * Test-only: install a stub adapter as the active embedder so tests can
 * exercise the embed()/activeEmbedderDim() contracts without a
 * model load. Mirrors rerankers' `_setCachedReranker`. Production code
 * never calls this; pair with `resetEmbedder()` in afterEach.
 */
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
  // Soft retry: even if a previous load failed, try again on every call.
  // Loads are cheap once the model is cached; failures are rare and
  // transient (network, sandbox restrictions on first download).
  try {
    // Route through the embedder factory so PLUR_EMBEDDER controls which
    // model is loaded. Default is bge-small when the env var is unset.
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

/**
 * Can the semantic leg answer now?
 * - `ready`: loaded in this process.
 * - `cached`: on disk; loading is part of the recall, bounded by its deadline.
 * - `missing`: a recall never downloads it (keyword only; `plur doctor` downloads). An opted-in
 *   long-lived process ({@link allowBackgroundModelLoad}) loads once in the background.
 * - `unknown`: embeddings off or the embedder cannot say.
 */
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

/** Are the model's files on disk where a load would read them? Null when the
 *  embedder cannot say. The adapter checks weights, tokenizer, config and any
 *  external-data chunks, per file, in the cache it would use and under
 *  `localModelPath`. */
async function modelPresent(embedder: { modelPresent?: () => Promise<boolean | null> }): Promise<boolean | null> {
  if (typeof embedder.modelPresent !== 'function') return null
  try { return await embedder.modelPresent() } catch { return null }
}

/**
 * The one download policy, for every path that loads the model: recall, injection, and the learn-time near-duplicate check and
 * auto-indexing. With downloads off (HF_HUB_OFFLINE, TRANSFORMERS_OFFLINE,
 * PLUR_MODEL_DOWNLOAD=off, allowRemoteModels=false) a model that is not on
 * disk is not loaded at all, so nothing is fetched.
 */
async function loadAllowed(embedder: { isLoaded?: () => boolean; modelPresent?: () => Promise<boolean | null> }): Promise<boolean> {
  if (typeof embedder.isLoaded === 'function' && embedder.isLoaded()) return true
  const present = await modelPresent(embedder)
  if (present !== false) return true
  return !(await modelDownloadDisabled())
}

let backgroundModelLoadAllowed_ = false
let backgroundModelLoadStarted = false
let backgroundModelLoadCount = 0

/**
 * Let THIS process load (and, if needed, download) the model in the background
 * when a recall finds it missing. For long-lived processes only — the MCP
 * server, the opencode plugin. A short-lived CLI or hook process never calls
 * this, so it never downloads: it would be killed mid-download at exit.
 */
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

/** Generate embedding for a text string. Returns the active embedder's native dim, or null if unavailable.
 *  Pass role='query' when embedding search terms; omit or pass 'passage' for stored engram text.
 *  Adapters that support asymmetric prefixes (EmbeddingGemma) use this to pick the correct space. */
export async function embed(text: string, role?: EmbedRole): Promise<Float32Array | null> {
  const embedder = await getEmbedder()
  if (!embedder) return null
  if (!(await loadAllowed(embedder))) {
    lastLoadError = 'the embedding model is not on disk and downloads are off — run `plur doctor` with network access to download it'
    return null
  }
  // An EmbedderAdapter has an .embed method; older test stubs store the raw
  // transformers pipeline. Branch on shape so both work.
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
    // Dimension-drift check: the adapter declares its dim; if the live model
    // produces a different length, persisted vectors would silently corrupt.
    // Throw OUTSIDE the catch so it surfaces — degrading this to null would
    // hide the drift.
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

/**
 * Get the active embedder's name+dim for cache stamping. Returns null when
 * embeddings are disabled or the embedder failed to load — callers should
 * skip cache writes in that case.
 */
async function getActiveEmbedderMeta(): Promise<{ name: string; dim: number } | null> {
  const embedder = await getEmbedder()
  if (!embedder) return null
  if (typeof embedder.name === 'string' && typeof embedder.dim === 'number') {
    return { name: embedder.name, dim: embedder.dim }
  }
  // Raw transformers pipeline shape (only seen in older test stubs). Fall back to a sentinel that won't match any real
  // adapter, so the cache invalidates conservatively.
  return { name: 'legacy-pipeline', dim: 0 }
}

/**
 * The dimension of vectors the ACTIVE embedder produces (per PLUR_EMBEDDER).
 * This — not the `EMBED_DIM` default constant — is the value an external store
 * must size its vector column to, so it never drifts from what core writes.
 * Returns null when embeddings are disabled or the embedder failed to
 * load (no vectors will be produced, so there is nothing to size to).
 */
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

/**
 * Embed every engram the cache does not hold yet, saving as it goes. Run in the background, once, by a long-lived process that
 * opted in ({@link allowBackgroundModelLoad}) when a recall found the cache
 * incomplete. Stops at the first failure (model missing and downloads off,
 * load error); never retried. Returns how many vectors it added.
 */
export async function fillEmbeddingCache(engrams: Engram[], storagePath?: string): Promise<number> {
  const { added } = await resolveEngramVectors(engrams, storagePath, {
    embedMissing: true,
    collectVectors: false,
  })
  return added
}

/**
 * The stored vector of each engram, for whole-store passes (consolidation and
 * the store-health sample).
 *
 * Reads the embedding cache (the same vectors recall uses, keyed to the same
 * search text). With `embedMissing` the engrams the cache lacks are embedded
 * and saved as they go, exactly as {@link fillEmbeddingCache} does; without
 * it nothing is embedded and nothing is written, so a read-only caller
 * (`plur status`) never loads the model. `embedder` is null when embeddings
 * are off or the embedder could not be resolved.
 */
export async function engramVectors(
  engrams: Engram[],
  storagePath: string,
  opts: { embedMissing?: boolean } = {},
): Promise<{ vectors: Map<string, Float32Array>; missing: string[]; embedder: { name: string; dim: number } | null }> {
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
  // Embed the query, with the model's retrieval instruction when it has one
  // (BGE v1.5). Ranking only: the scored variant below feeds similarity
  // thresholds and keeps comparing texts as written.
  const prepared = await resolveQueryAndCandidates(engrams, await searchQueryText(query), storagePath, opts)
  if (!prepared) return []
  const { queryEmbedding, items } = prepared
  // Rank by cosine after centring on the candidates' mean (see centredCosines).
  const scores = centredCosines(queryEmbedding, items.map(x => x.vector))
  const similarities = items.map((x, i) => ({ engram: x.engram, v: x.vector, score: scores[i] }))
  similarities.sort((a, b) => b.score - a.score)
  return similarities.slice(0, limit).map(s => ({ engram: s.engram, score: s.score, closeness: cosineSimilarity(queryEmbedding, s.v) }))
}

/**
 * The query text the ranking leg embeds: the active adapter's retrieval
 * instruction (if any) followed by the query. BGE v1.5 is trained to embed a
 * short search query with "Represent this sentence for searching relevant
 * passages: " in front and stored passages without it; skipping it leaves the
 * query in the passage space, where a question is matched to statements that
 * look like it rather than to ones that answer it.
 */
async function searchQueryText(query: string): Promise<string> {
  const embedder = await getEmbedder()
  const instruction = embedder && typeof embedder.searchInstruction === 'string' ? embedder.searchInstruction : ''
  return instruction + query
}

/**
 * Cosine of the query with each vector after centring both on the candidates' mean
 * (Mu & Viswanath 2018, "All-but-the-Top"): removes the shared anisotropic component so
 * "typical-looking" memories do not outrank the answer. Changes order only; scored
 * threshold search keeps raw cosine. Cannot change order for one or two candidates.
 */
function centredCosines(query: Float32Array, vectors: Float32Array[]): number[] {
  const n = vectors.length
  if (n === 0) return []
  const dim = query.length
  const mean = new Float64Array(dim)
  for (const v of vectors) for (let i = 0; i < dim; i++) mean[i] += v[i]
  for (let i = 0; i < dim; i++) mean[i] /= n
  // Centred vectors are no longer unit length, so this is a true cosine,
  // expanded so no centred copy is allocated per candidate:
  //   (q-m).(d-m) = q.d - q.m - d.m + m.m,   |x-m|^2 = x.x - 2 x.m + m.m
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

/**
 * Semantic search using embeddings, returning scored results.
 * Identical to embeddingSearch but preserves cosine similarity scores.
 */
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
  // Clamp to [0, 1] — cosine on normalized embeddings is [-1, 1] but
  // same-language text is practically always non-negative. Clamping ensures
  // dedup thresholds (>0.9, 0.7-0.9) work as documented.
  const similarities = items.map(({ engram, vector }) => ({ engram, score: Math.max(0, Math.min(1, cosineSimilarity(queryEmbedding, vector))) }))
  similarities.sort((a, b) => b.score - a.score)
  return similarities.slice(0, limit)
}

