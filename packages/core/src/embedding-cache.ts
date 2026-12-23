/**
 * On-disk embedding vector cache persistence: main JSON cache, binary float64
 * sidecar (PLURVEC1), append-only JSONL delta log, compaction, and progress
 * flushing under a short bounded file lock.
 */

import { createHash } from 'crypto'
import { appendFileSync, closeSync, existsSync, openSync, readFileSync, readSync, statSync, unlinkSync } from 'fs'
import { dirname, join } from 'path'
import { atomicWrite } from './atomic-write.js'
import { withLock } from './file-lock.js'
import { logger } from './logger.js'
import { makeStoreDir, newFileMode } from './store-access.js'

/** Active embedder identity stamped into the cache header. */
export interface EmbedderMeta {
  name: string
  dim: number
}

/** Cache entries indexed by engram ID. */
export interface EmbeddingCacheEntries {
  [engramId: string]: {
    hash: string
    embedding: number[]
  }
}

/**
 * Cache file format.
 *
 * v1 stamps the file with the active embedder's name + dim. On load, if the
 * meta header differs from the active embedder, the cache is invalidated and
 * rebuilt. The legacy flat-object format
 * `{ [engramId]: { hash, embedding } }` is detected by the absence of `meta`
 * and treated as a hard mismatch (no data loss — cache rebuilds from YAML on
 * the same call).
 */
export interface EmbeddingCache {
  meta: {
    embedder_name: string
    embedder_dim: number
    version: number
  }
  entries: EmbeddingCacheEntries
}

const CACHE_VERSION = 1

/** Path to `.embeddings-cache.json` under `storagePath` (or cwd when omitted). */
export function embeddingCachePath(storagePath?: string): string {
  return storagePath ? join(storagePath, '.embeddings-cache.json') : '.embeddings-cache.json'
}

export function hashStatement(statement: string): string {
  return createHash('sha256').update(statement).digest('hex').slice(0, 16)
}

/** Active-embedder cache state used by load/save invariants. */
function emptyCache(meta: EmbedderMeta): EmbeddingCache {
  return {
    meta: {
      embedder_name: meta.name,
      embedder_dim: meta.dim,
      version: CACHE_VERSION,
    },
    entries: {},
  }
}

interface InMemoryCacheEntry {
  mainStamp: FileStamp | null
  deltaStamp: FileStamp | null
  embedderName: string
  embedderDim: number
  cache: EmbeddingCache
}

const MAX_IN_MEMORY_CACHES = 16
const inMemoryCache = new Map<string, InMemoryCacheEntry>()
let memoryCacheHits = 0
let diskCacheLoads = 0

function fileStampOf(path: string): FileStamp | null {
  try {
    const st = statSync(path)
    return { size: st.size, mtimeMs: st.mtimeMs, ino: st.ino }
  } catch {
    return null
  }
}

function sameNullableStamp(a: FileStamp | null, b: FileStamp | null): boolean {
  return a === null ? b === null : b !== null && sameStamp(a, b)
}

function cloneCacheShallow(cache: EmbeddingCache): EmbeddingCache {
  return { meta: { ...cache.meta }, entries: { ...cache.entries } }
}

function setInMemoryCache(cachePath: string, entry: InMemoryCacheEntry): void {
  if (inMemoryCache.has(cachePath)) inMemoryCache.delete(cachePath)
  else if (inMemoryCache.size >= MAX_IN_MEMORY_CACHES) {
    const oldest = inMemoryCache.keys().next().value
    if (oldest !== undefined) inMemoryCache.delete(oldest)
  }
  inMemoryCache.set(cachePath, entry)
}

function invalidateInMemoryCache(cachePath: string): void {
  inMemoryCache.delete(cachePath)
}

/** Test seam: clear the in-process embedding cache and reset load counters. */
export function _clearInMemoryEmbeddingCache(): void {
  inMemoryCache.clear()
  memoryCacheHits = 0
  diskCacheLoads = 0
}

/** Test seam: counts of in-memory hits vs on-disk loads since process start or last clear. */
export function _embeddingCacheLoadStats(): { memoryHits: number; diskLoads: number } {
  return { memoryHits: memoryCacheHits, diskLoads: diskCacheLoads }
}

function isInMemoryCacheFresh(
  cached: InMemoryCacheEntry | undefined,
  active: EmbedderMeta,
  mainStamp: FileStamp | null,
  deltaStamp: FileStamp | null,
): cached is InMemoryCacheEntry {
  return Boolean(
    cached
    && cached.embedderName === active.name
    && cached.embedderDim === active.dim
    && sameNullableStamp(cached.mainStamp, mainStamp)
    && sameNullableStamp(cached.deltaStamp, deltaStamp),
  )
}

/**
 * Load cache from disk (or reuse the in-memory copy while the main and delta
 * file stamps are unchanged). When the on-disk header doesn't match `active`,
 * the cache is invalidated (returns an empty cache stamped with the active
 * meta). Legacy flat-object files are also invalidated. Logs a one-line info
 * message on invalidation so users see why their first recall after a
 * config change takes longer.
 */
export function loadCache(cachePath: string, active: EmbedderMeta): EmbeddingCache {
  const mainStamp = fileStampOf(cachePath)
  const deltaStamp = fileStampOf(deltaPath(cachePath))
  const cached = inMemoryCache.get(cachePath)
  if (isInMemoryCacheFresh(cached, active, mainStamp, deltaStamp)) {
    memoryCacheHits++
    return cloneCacheShallow(cached.cache)
  }
  diskCacheLoads++
  const cache = loadMainCache(cachePath, active)
  applyDelta(cache, cachePath, active)
  const postMainStamp = fileStampOf(cachePath)
  const postDeltaStamp = fileStampOf(deltaPath(cachePath))
  // Only cache in memory if neither file changed mid-read; otherwise a concurrent
  // writer's newer stamp would be pinned to stale pre-write bytes (A-14).
  if (sameNullableStamp(mainStamp, postMainStamp) && sameNullableStamp(deltaStamp, postDeltaStamp)) {
    setInMemoryCache(cachePath, {
      mainStamp,
      deltaStamp,
      embedderName: active.name,
      embedderDim: active.dim,
      cache,
    })
  } else {
    invalidateInMemoryCache(cachePath)
  }
  return cloneCacheShallow(cache)
}

/**
 * The vectors saved since the cache file was last rewritten: one JSON line per vector, appended. A cut-off recall appends only what
 * it computed, instead of rewriting a cache file that grows with the store;
 * a completed search or the background fill folds the lines back into the
 * main file. A line cut short by a killed process is skipped.
 */
function deltaPath(cachePath: string): string {
  return cachePath.replace(/\.json$/, '') + '.delta.jsonl'
}

function applyDelta(cache: EmbeddingCache, cachePath: string, active: EmbedderMeta): void {
  const dp = deltaPath(cachePath)
  if (!existsSync(dp)) return
  let text = ''
  try { text = readFileSync(dp, 'utf8') } catch { return }
  for (const line of text.split('\n')) {
    if (!line) continue
    try {
      const e = JSON.parse(line) as { id?: string; hash?: string; embedding?: number[]; embedder?: string; dim?: number }
      if (e.embedder !== active.name || e.dim !== active.dim) continue
      if (typeof e.id !== 'string' || typeof e.hash !== 'string' || !Array.isArray(e.embedding)) continue
      cache.entries[e.id] = { hash: e.hash, embedding: e.embedding }
    } catch { /* a partial line from a killed process */ }
  }
}

/** Short, bounded lock around cache writes: about 150 ms
 *  of retries; when it cannot be taken the save is skipped (the vectors are
 *  recomputed later), never waited out. */
const CACHE_LOCK_OPTS = { maxRetries: 4, baseDelay: 10 }

function withCacheLock(cachePath: string, fn: () => void): boolean {
  try {
    const dir = dirname(cachePath)
    if (dir && !existsSync(dir)) makeStoreDir(dir)
    withLock(cachePath, fn, CACHE_LOCK_OPTS)
    return true
  } catch {
    return false
  }
}

/** Append vectors to the cache's delta file, under the cache lock. */
function appendEntries(cachePath: string, meta: EmbedderMeta, entries: EmbeddingCacheEntries): boolean {
  const ids = Object.keys(entries)
  if (ids.length === 0) return true
  const lines = ids.map(id => JSON.stringify({ id, hash: entries[id].hash, embedding: entries[id].embedding, embedder: meta.name, dim: meta.dim })).join('\n') + '\n'
  return withCacheLock(cachePath, () => {
    const dp = deltaPath(cachePath)
    // A line cut short by a killed process has no newline: start on a fresh
    // line, so it never swallows this record.
    appendFileSync(dp, (endsTorn(dp) ? '\n' : '') + lines, { mode: newFileMode(dp) })
    invalidateInMemoryCache(cachePath)
  })
}

/** Does the file exist, non-empty, without a trailing newline? */
function endsTorn(path: string): boolean {
  let fd: number | undefined
  try {
    const size = statSync(path).size
    if (size === 0) return false
    fd = openSync(path, 'r')
    const b = Buffer.alloc(1)
    readSync(fd, b, 0, 1, size - 1)
    return b[0] !== 0x0a
  } catch {
    return false
  } finally {
    if (fd !== undefined) try { closeSync(fd) } catch { /* closed */ }
  }
}

/** Compact once the delta file passes this size, whether or not a search
 *  ever completes. About 1,000 vectors of 384 floats. */
const DEFAULT_DELTA_COMPACT_BYTES = 8 * 1024 * 1024
let deltaCompactBytes = DEFAULT_DELTA_COMPACT_BYTES

/** Test seam: the compaction threshold in bytes (undefined restores). */
export function _setDeltaCompactBytes(bytes: number | undefined): void {
  deltaCompactBytes = bytes ?? DEFAULT_DELTA_COMPACT_BYTES
}

/** Fold the delta into the main file when it has grown past the threshold.
 *  Under the cache lock; when the lock is busy, nothing happens (fail open). */
function compactIfLarge(cachePath: string, meta: EmbedderMeta, deadlineAt?: number, allowDeferredFold = false): void {
  const dp = deltaPath(cachePath)
  let size = 0
  try { size = statSync(dp).size } catch { return }
  if (size <= deltaCompactBytes) return
  // Only this model's records count: records of
  // another model are kept by every fold, so counting them would fold on
  // every search.
  if (ownDeltaBytes(dp, meta) <= deltaCompactBytes) return
  // A fold rewrites the whole cache. Do it now only when the time budget
  // allows it (no deadline: not a recall); else, in a long-lived process,
  // after the reply; else leave it for a search that has the time.
  let mainSize = 0
  try { mainSize = statSync(cachePath).size } catch { /* none yet */ }
  const estimateMs = ((mainSize + size) / (1024 * 1024)) * foldCostMsPerMb
  if (deadlineAt === undefined || deadlineAt - Date.now() > 2 * estimateMs) {
    if (compactCache(cachePath, meta)) thresholdFolds++
    return
  }
  if (allowDeferredFold) deferFold(cachePath, meta, deadlineAt)
}

/** Bytes of the delta that belong to `meta`'s model (lines end with its
 *  embedder and dim, as appendEntries writes them). */
function ownDeltaBytes(dp: string, meta: EmbedderMeta): number {
  const suffix = `"embedder":${JSON.stringify(meta.name)},"dim":${meta.dim}}`
  let text = ''
  try { text = readFileSync(dp, 'utf8') } catch { return 0 }
  let bytes = 0
  for (const line of text.split('\n')) if (line.endsWith(suffix)) bytes += line.length + 1
  return bytes
}

/** Estimated cost of a fold per MB of cache (main + delta). A fold of 37 MB
 *  takes about 0.4 s; this keeps a margin. */
const DEFAULT_FOLD_COST_MS_PER_MB = 25
let foldCostMsPerMb = DEFAULT_FOLD_COST_MS_PER_MB
let thresholdFolds = 0
const deferredFolds = new Set<string>()

/** Test seam: the fold-cost estimate per MB (undefined restores). */
export function _setFoldCostMsPerMb(ms: number | undefined): void {
  foldCostMsPerMb = ms ?? DEFAULT_FOLD_COST_MS_PER_MB
}

/** Test seam: how many threshold folds this process has run. */
export function _thresholdFoldCount(): number {
  return thresholdFolds
}

/** Fold once the recall that saw the large delta has replied (its deadline
 *  has passed). The timer is unref'd: it never keeps a process alive. */
function deferFold(cachePath: string, meta: EmbedderMeta, deadlineAt: number): void {
  if (deferredFolds.has(cachePath)) return
  deferredFolds.add(cachePath)
  const t = setTimeout(() => {
    deferredFolds.delete(cachePath)
    try {
      const dp = deltaPath(cachePath)
      if (existsSync(dp) && ownDeltaBytes(dp, meta) > deltaCompactBytes && compactCache(cachePath, meta)) thresholdFolds++
    } catch { /* derived state: best effort */ }
  }, Math.max(0, deadlineAt - Date.now()) + 250)
  ;(t as { unref?: () => void }).unref?.()
}

/** Fold the delta file and `extra` into the main cache file, under the lock:
 *  re-read what is on disk, so another process's vectors are kept. */
function compactCache(cachePath: string, meta: EmbedderMeta, extra: EmbeddingCacheEntries = {}): boolean {
  return withCacheLock(cachePath, () => {
    const onDisk = loadCache(cachePath, meta)
    onDisk.entries = { ...onDisk.entries, ...extra }
    saveCache(cachePath, onDisk)
    // Records of another model or dimension stay in the delta: during a model switch, a process still on the old model must
    // not throw away the new model's vectors.
    const dp = deltaPath(cachePath)
    let others: string[] = []
    try {
      others = readFileSync(dp, 'utf8').split('\n').filter(line => {
        if (!line) return false
        try {
          const e = JSON.parse(line) as { embedder?: string; dim?: number }
          return e.embedder !== meta.name || e.dim !== meta.dim
        } catch { return false }
      })
    } catch { /* no delta */ }
    try {
      if (others.length > 0) atomicWrite(dp, others.join('\n') + '\n', { durable: false })
      else unlinkSync(dp)
    } catch { /* none */ }
    invalidateInMemoryCache(cachePath)
  })
}

/** Test seam. */
export function _compactEmbeddingCache(cachePath: string, meta: EmbedderMeta): boolean {
  return compactCache(cachePath, meta)
}

/** Test seam / child-process entry. */
export function _appendEmbeddingCacheEntries(cachePath: string, meta: EmbedderMeta, entries: EmbeddingCacheEntries): boolean {
  return appendEntries(cachePath, meta, entries)
}

/** Test seam: every vector the cache holds (main file plus delta). */
export function _readEmbeddingCacheEntries(cachePath: string, meta: EmbedderMeta): EmbeddingCacheEntries {
  return loadCache(cachePath, meta).entries
}

/**
 * Binary companion of the main cache file. Every cold process (each hook run)
 * used to JSON-parse the whole cache — ~132 MB and ~2.2 s on a 14k-engram
 * store, enough to push a unified first-prompt injection past the hook's
 * hybrid deadline. After a JSON parse the vectors are also written here as
 * float64 (bit-exact round trip), stamped with the JSON file's size, mtime
 * and inode; a later load reads this file only while that stamp still
 * matches, and falls back to the JSON on any mismatch or damage. Derived
 * state: never synced, never the file of record, safe to delete.
 *
 * Layout: "PLURVEC1" | u32 LE header length | header JSON | zero pad to 8 |
 * float64 LE vectors, one row of `dim` per id, in header order.
 */
function vectorSidecarPath(cachePath: string): string {
  return cachePath.replace(/\.json$/, '') + '.vectors.bin'
}
const SIDECAR_MAGIC = 'PLURVEC1'
interface FileStamp { size: number; mtimeMs: number; ino: number }
const sameStamp = (a: FileStamp | undefined, b: FileStamp): boolean =>
  !!a && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ino === b.ino

function readVectorSidecar(cachePath: string, stamp: FileStamp): EmbeddingCache | null {
  try {
    const buf = readFileSync(vectorSidecarPath(cachePath))
    if (buf.length < 12 || buf.toString('latin1', 0, 8) !== SIDECAR_MAGIC) return null
    const headerLen = buf.readUInt32LE(8)
    if (12 + headerLen > buf.length) return null
    const header = JSON.parse(buf.toString('utf8', 12, 12 + headerLen)) as {
      stamp: FileStamp; meta: EmbeddingCache['meta']; dim: number; ids: string[]; hashes: string[]
    }
    if (!sameStamp(header.stamp, stamp)) return null
    const { dim, ids, hashes } = header
    if (!Number.isInteger(dim) || dim <= 0 || !Array.isArray(ids) || !Array.isArray(hashes) || ids.length !== hashes.length) return null
    const offset = Math.ceil((12 + headerLen) / 8) * 8
    const bytes = ids.length * dim * 8
    if (buf.length !== offset + bytes) return null
    // Copy into an aligned buffer: a Buffer's byteOffset need not be a multiple of 8.
    const data = new Float64Array(buf.buffer.slice(buf.byteOffset + offset, buf.byteOffset + offset + bytes))
    const entries: EmbeddingCacheEntries = {}
    for (let i = 0; i < ids.length; i++) {
      entries[ids[i]] = { hash: hashes[i], embedding: Array.from(data.subarray(i * dim, (i + 1) * dim)) }
    }
    return { meta: header.meta, entries }
  } catch {
    return null
  }
}

function writeVectorSidecar(cachePath: string, stamp: FileStamp, cache: EmbeddingCache): void {
  try {
    const dim = cache.meta.embedder_dim
    const ids = Object.keys(cache.entries)
    // Only a uniform cache gets a sidecar; anything irregular keeps the JSON path.
    if (!ids.every(id => Array.isArray(cache.entries[id]?.embedding) && cache.entries[id].embedding.length === dim)) return
    const header = Buffer.from(JSON.stringify({ stamp, meta: cache.meta, dim, ids, hashes: ids.map(id => cache.entries[id].hash) }), 'utf8')
    const offset = Math.ceil((12 + header.length) / 8) * 8
    const out = Buffer.alloc(offset + ids.length * dim * 8)
    out.write(SIDECAR_MAGIC, 0, 'latin1')
    out.writeUInt32LE(header.length, 8)
    header.copy(out, 12)
    const data = new Float64Array(out.buffer, out.byteOffset + offset, ids.length * dim)
    ids.forEach((id, i) => data.set(cache.entries[id].embedding, i * dim))
    atomicWrite(vectorSidecarPath(cachePath), out, { durable: false })
  } catch { /* best effort: the JSON path still works */ }
}

function loadMainCache(cachePath: string, active: EmbedderMeta): EmbeddingCache {
  if (!existsSync(cachePath)) return emptyCache(active)
  let stamp: FileStamp | undefined
  try {
    const st = statSync(cachePath)
    stamp = { size: st.size, mtimeMs: st.mtimeMs, ino: st.ino }
    const fast = readVectorSidecar(cachePath, stamp)
    if (fast && fast.meta.embedder_name === active.name && fast.meta.embedder_dim === active.dim) return fast
  } catch { /* fall through to the JSON */ }
  try {
    const raw = JSON.parse(readFileSync(cachePath, 'utf8'))
    // Detect the v1 format. Legacy format has no `meta` field — invalidate.
    if (!raw || typeof raw !== 'object' || !raw.meta) {
      logger.info(`[embeddings] cache at ${cachePath} is in legacy format (no embedder meta) — rebuilding for active embedder ${active.name} (${active.dim}d).`)
      return emptyCache(active)
    }
    const meta = raw.meta as Partial<EmbeddingCache['meta']>
    if (meta.embedder_name !== active.name || meta.embedder_dim !== active.dim) {
      logger.info(`[embeddings] cache embedder mismatch — on-disk: ${meta.embedder_name} (${meta.embedder_dim}d), active: ${active.name} (${active.dim}d). Rebuilding cache.`)
      return emptyCache(active)
    }
    const entries = (raw.entries && typeof raw.entries === 'object') ? raw.entries as EmbeddingCacheEntries : {}
    const loaded = { meta: { embedder_name: meta.embedder_name!, embedder_dim: meta.embedder_dim!, version: meta.version ?? CACHE_VERSION }, entries }
    // The stamp was taken BEFORE the read: if the file was replaced in between,
    // the sidecar carries the old stamp and is simply never matched.
    if (stamp) writeVectorSidecar(cachePath, stamp, loaded)
    return loaded
  } catch {
    return emptyCache(active)
  }
}

function saveCache(cachePath: string, cache: EmbeddingCache): void {
  const dir = dirname(cachePath)
  if (dir && !existsSync(dir)) makeStoreDir(dir)
  // Derived state: every vector here is recomputable from the corpus, so the
  // fsync is pure cost. Losing this cache to a power cut costs a re-embed, not
  // data.
  atomicWrite(cachePath, JSON.stringify(cache), { durable: false })
  invalidateInMemoryCache(cachePath)
}

/**
 * Merge externally obtained vectors (PGLite→SQLite migration) into the embeddings cache,
 * keyed by this module's `hashStatement` of the search text — the cache format is private
 * to this module. An existing entry wins only when computed from the SAME text; one keyed
 * to other text is stale and replaced. Returns how many entries were written.
 */
export function mergeEmbeddingsIntoCache(
  storagePath: string,
  active: EmbedderMeta,
  imports: Array<{ engramId: string; searchText: string; embedding: number[] }>,
): number {
  const cachePath = embeddingCachePath(storagePath)
  const cache = loadCache(cachePath, active)
  const fresh: EmbeddingCacheEntries = {}
  for (const imp of imports) {
    if (imp.embedding.length !== active.dim) continue
    const hash = hashStatement(imp.searchText)
    if (cache.entries[imp.engramId]?.hash === hash) continue
    fresh[imp.engramId] = { hash, embedding: imp.embedding }
  }
  const written = Object.keys(fresh).length
  if (written === 0) return 0
  // Under the cache lock, with the delta folded in first and then removed: an older delta record can never be applied over an
  // imported vector afterwards. Lock busy: nothing written, imported later.
  return compactCache(cachePath, active, fresh) ? written : 0
}

const PROGRESS_FLUSH_EVERY = 100
const PROGRESS_FLUSH_MS = 2000

/**
 * Keeps the vectors an embedding search computes.
 *
 * Without this, a recall cut off by its deadline would discard them and a
 * store without an embedding cache would never become hybrid. They are saved
 * — atomically (tmp + rename) — at the moment the caller stops waiting (synchronously, inside the abort, so the
 * write lands before the reply and before a short-lived process exits), and
 * again when the search ends. Each cut-off recall makes progress.
 */
export function cacheProgress(
  cachePath: string,
  cache: EmbeddingCache,
  opts: { signal?: AbortSignal; deadlineAt?: number; allowDeferredFold?: boolean } = {},
): { added(id: string): void; done(): void } {
  const { signal, deadlineAt, allowDeferredFold = false } = opts
  const meta = { name: cache.meta.embedder_name, dim: cache.meta.embedder_dim }
  compactIfLarge(cachePath, meta, deadlineAt, allowDeferredFold)
  /** Vectors not yet on disk. */
  let pending: EmbeddingCacheEntries = {}
  let lastFlush = Date.now()
  /** Append what is pending to the delta file (cheap: only the new lines). */
  const flush = (): void => {
    if (Object.keys(pending).length === 0) return
    const batch = pending
    pending = {}
    lastFlush = Date.now()
    if (!appendEntries(cachePath, meta, batch)) {
      // Lock busy: skipped; the vectors are recomputed by a later search.
    }
  }
  const onAbort = (): void => flush()
  signal?.addEventListener('abort', onAbort, { once: true })
  return {
    added: (id: string) => {
      pending[id] = cache.entries[id]
      // Save in steps while embedding: what is left for the deadline is
      // small, whatever the size of the cache.
      if (Object.keys(pending).length >= PROGRESS_FLUSH_EVERY || Date.now() - lastFlush > PROGRESS_FLUSH_MS) {
        flush()
        // Still inside the search (not at the deadline): the place to fold a
        // delta that has grown past the threshold.
        compactIfLarge(cachePath, meta, deadlineAt, allowDeferredFold)
      }
    },
    done: () => {
      signal?.removeEventListener('abort', onAbort)
      if (signal?.aborted) { flush(); return }
      // A completed search folds everything into the main file (the reply
      // was not cut, so this is the place for the full rewrite).
      const all = pending
      pending = {}
      if (Object.keys(all).length > 0 || existsSync(deltaPath(cachePath))) compactCache(cachePath, meta, all)
    },
  }
}
