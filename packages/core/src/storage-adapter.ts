/**
 * Query-only StorageAdapter interface (persistence lives on `PrimaryStore`).
 * `role: 'index'` adapters can always be rebuilt from YAML; `role: 'primary'` adapters
 * must not be driven as derived indexes (narrow via `asDerivedIndex()`).
 */
import type { Engram } from './schemas/engram.js'
import type { CorpusStats } from './fts.js'

/** Permitted-scope authorization allow-list pushed into queries: `undefined` = unrestricted, `[]` = nothing (never widened), non-empty = exact match. */
export interface ScopeRestriction {
  /** Permitted-scope allow-list. Absent = unrestricted, `[]` = nothing. */
  scopes?: string[]
}

/** Filter shape shared by all adapters. */
export interface StorageFilter extends ScopeRestriction {
  status?: string
  /** Visibility scope (hierarchy-aware; distinct from `scopes` in {@link ScopeRestriction}). */
  scope?: string
  /** Mounted-scope visibility grants (segment-aware); widens `scope` only and must never widen `scopes`. */
  visibilityGrants?: readonly string[]
  domain?: string
  /** Reader filter for `readers` access rules (core re-filters returned rows defensively). */
  reader?: { principal: string | null; roles: readonly string[] }
}

/** Scored vector-search result. */
export interface VectorSearchHit {
  engram: Engram
  score: number
}

/** Whether an adapter is a rebuildable derived index (`index`) or source of truth (`primary`). */
export type StorageAdapterRole = 'index' | 'primary'

/** Vector search strategy kind (`exact` brute-force, or approximate `hnsw`/`ivfflat`). */
export type VectorIndexKind = 'exact' | 'hnsw' | 'ivfflat'

/** On-disk vector storage precision (`float32` or fp16 `halfvec`). */
export type VectorElementFormat = 'float32' | 'halfvec'

/** Declared vector search behavior and tuning parameters for an adapter. */
export interface VectorIndexStrategy {
  readonly kind: VectorIndexKind
  /** True iff `searchVector()` returns exact top-k. */
  readonly exact: boolean
  /** Measured Recall@k target for approximate indexes, or `null` for exact scans. */
  readonly recallTarget: number | null
  /** Element format of the stored vectors. */
  readonly format: VectorElementFormat
  /** Active index parameters (e.g. `{ m, efConstruction, efSearch }` for HNSW; empty for exact). */
  readonly params: Readonly<Record<string, number>>
}

/** The strategy every exact (brute-force) backend reports. */
export const EXACT_VECTOR_INDEX: VectorIndexStrategy = Object.freeze({
  kind: 'exact' as const,
  exact: true,
  recallTarget: null,
  format: 'float32' as const,
  params: Object.freeze({}),
})

/** pgvector default `hnsw.ef_search` (40); guarded against by {@link efSearchFor}. */
export const PGVECTOR_DEFAULT_EF_SEARCH = 40

/** Headroom multiplier on `ef_search >= limit` to absorb post-filtering. */
export const EF_SEARCH_FILTER_HEADROOM = 2

/** pgvector hard ceiling on `hnsw.ef_search` (exceeding it errors). */
export const PGVECTOR_MAX_EF_SEARCH = 1000

/** Effective `hnsw.ef_search`: never below `limit`, respects higher `configured` floor, clamped to `PGVECTOR_MAX_EF_SEARCH`. */
export function efSearchFor(
  limit: number,
  configured: number = PGVECTOR_DEFAULT_EF_SEARCH,
  headroom: number = EF_SEARCH_FILTER_HEADROOM,
): number {
  const wanted = Math.ceil(Math.max(1, limit) * Math.max(1, headroom))
  const raised = Math.max(wanted, configured, Math.max(1, limit))
  // Clamp to pgvector's ceiling so large limits degrade recall instead of throwing.
  return Math.min(raised, PGVECTOR_MAX_EF_SEARCH)
}

/** Defaults for out-of-tree derived-index adapters with exact vector search. */
export const DERIVED_INDEX_DEFAULTS = {
  role: 'index',
  vectorIndex: EXACT_VECTOR_INDEX,
} as const satisfies { role: StorageAdapterRole; vectorIndex: VectorIndexStrategy }

/** Escape SQL LIKE metacharacters (`\`, `%`, `_`); pair with `ESCAPE '\'`. */
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, c => `\\${c}`)
}

/** Async-style storage adapter. */
export interface StorageAdapter {
  /** Derived index (`index`) or source-of-truth store (`primary`). */
  readonly role: StorageAdapterRole
  /** Declared vector search strategy (exact backends report {@link EXACT_VECTOR_INDEX}). */
  readonly vectorIndex: VectorIndexStrategy
  /** Load all engrams from the backend, applying a filter. */
  loadFiltered(filter: StorageFilter): Promise<Engram[]>
  /** Optional: load only `pinned: true` engrams matching `filter` without scanning the full store. */
  loadPinned?(filter: StorageFilter): Promise<Engram[]>
  /** Count engrams with optional status filter. */
  count(filter?: { status?: string }): Promise<number>
  /** Incremental source-to-index sync (derived indexes only). */
  syncFromYaml?(): Promise<void>
  /** Full index rebuild from source of truth (derived indexes only). */
  reindex?(): Promise<void>
  /** BM25 keyword search (must apply `opts.scopes` before ranking). */
  searchBM25(query: string, opts: { limit: number } & StorageFilter): Promise<Engram[]>
  /** Optional `searchBM25` variant returning whether the candidate set was exhausted. */
  searchBM25Exhaustive?(
    query: string,
    opts: { limit: number } & StorageFilter,
  ): Promise<{ rows: Engram[]; exhausted: boolean }>
  /**
   * Optional corpus-wide `N` and per-term `df` counted under `termMatches` with the same scope restriction;
   * return `undefined` rather than approximate stats, and must not re-tokenize `queryTokens`.
   */
  corpusStats?(queryTokens: string[], opts?: ScopeRestriction): Promise<CorpusStats | undefined>
  /** Vector cosine similarity search (applies `scopes`, `scope`, `visibilityGrants`, and `domain` inside k-NN). */
  searchVector(
    query: Float32Array,
    limit: number,
    opts?: ScopeRestriction & Pick<StorageFilter, 'scope' | 'visibilityGrants' | 'domain' | 'reader'>,
  ): Promise<VectorSearchHit[]>
  /** Upsert an embedding for `engramId` with optional `embeddingContentHash` for staleness tracking. */
  upsertEmbedding(engramId: string, vector: Float32Array, contentHash?: string): Promise<void>
  /** Optional set-based query for active engrams missing embeddings (`includeStale` for backfill only). */
  listEngramsMissingEmbeddings?(limit: number, opts?: { includeStale?: boolean }): Promise<Engram[]>
  /** Release resources. */
  close(): Promise<void>
}

/** `StorageAdapter` narrowed to a derived index (`syncFromYaml` and `reindex` are guaranteed present). */
export interface DerivedIndexAdapter extends StorageAdapter {
  readonly role: 'index'
  syncFromYaml(): Promise<void>
  reindex(): Promise<void>
}

/** True when writes require an incremental index sync (`role === 'index'`). */
export function requiresIndexSync(adapter: Pick<StorageAdapter, 'role'> | null | undefined): boolean {
  return adapter != null && adapter.role === 'index'
}

/** Narrow to `DerivedIndexAdapter`, returning `null` to refuse primary stores or incomplete index adapters. */
export function asDerivedIndex<T extends StorageAdapter>(
  adapter: T | null | undefined,
): (T & DerivedIndexAdapter) | null {
  if (!adapter || adapter.role !== 'index') return null
  if (typeof adapter.syncFromYaml !== 'function' || typeof adapter.reindex !== 'function') return null
  return adapter as T & DerivedIndexAdapter
}
