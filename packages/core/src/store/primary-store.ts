/** PrimaryStore — async source-of-truth persistence seam (separate from query-only StorageAdapter). */
import type { Engram } from '../schemas/engram.js'

/** Identifier for the backing medium of a primary store. */
export type PrimaryStoreKind = 'yaml' | 'memory' | 'postgres'

/** Options for {@link PrimaryStore.save}. */
export interface SaveOptions {
  /** Suppress shrink guard for deliberate removers (otherwise unexpected corpus shrinkage is refused). */
  allowShrink?: boolean
  /** Write owner-only permissions (0600 on POSIX) for file-backed stores. */
  ownerOnly?: boolean
}

/**
 * Source-of-truth persistence contract. Implementations must either provide targeted writes
 * (`append`/`updateMany`) or set `refusesUnreadable: true` so `load()` fails loudly instead of under-reporting.
 */
export interface PrimaryStore {
  /** Queue a callback to run once after the current `withExclusiveAccess` transaction commits (dropped on rollback). */
  afterCommit?(callback: () => void): void

  /** Backing medium — for diagnostics and `status()` reporting. */
  readonly kind: PrimaryStoreKind

  /** True if `load()` throws on unreadable media; a store declaring neither this nor `append`/`updateMany` is refused at attachment. */
  readonly refusesUnreadable?: boolean

  /** Human-readable store location (file path or schema name), or `null`. */
  readonly location: string | null

  /** Authoritative read — always reads the backing medium, never a cache. */
  load(): Promise<Engram[]>

  /** Cached read when backing medium is provably unchanged; otherwise delegates to `load()`. */
  loadCached(): Promise<Engram[]>

  /** Replace the full corpus and drop read caches (file-backed stores refuse unexpected shrinkage without `allowShrink`). */
  save(engrams: Engram[], opts?: SaveOptions): Promise<void>

  /** Drop any read cache without writing. */
  invalidate(): void

  /** Run `fn` with cross-process exclusive access (falls back to path-based file lock when omitted). */
  withExclusiveAccess?<T>(fn: () => Promise<T>): Promise<T>

  /** Replace only these engrams without deleting others (optional; avoids whole-corpus rewrites). */
  updateMany?(engrams: Engram[]): Promise<void>

  /** Insert one new engram, surfacing ID collisions as errors and invalidating read caches. */
  append?(engram: Engram): Promise<void>

  /** Load specific engrams by ID, omitting missing IDs (falls back to `load()` when absent). */
  loadByIds?(ids: string[]): Promise<Engram[]>

  /** Find an active engram matching `hash` in exact `scope` (pairs with `nextEngramId` to skip full corpus load on `learn`). */
  findActiveByContentHash?(hash: string, scope: string): Promise<Engram | null>

  /** Allocate the next unused ID for `datePrefix` atomically (pairs with `findActiveByContentHash`). */
  nextEngramId?(datePrefix: string): Promise<string>

  /** Cheap approximate count for backend selection (must not load or parse the corpus). */
  estimateCount?(): number
}

/**
 * @deprecated Removed in 0.26. Use {@link PrimaryStore}.
 */
export type AsyncPrimaryStore = PrimaryStore
