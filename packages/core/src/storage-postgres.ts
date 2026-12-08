/**
 * PostgresAdapter — server Postgres as BOTH the store and the index (ADR-0005).
 * - Implements {@link AsyncPrimaryStore} (persistence) and {@link StorageAdapter}
 *   with `role: 'primary'` (query): the rows ARE the source of truth.
 * - Deliberately no `syncFromYaml()` / `reindex()`: there is no file to rebuild from.
 * - Vector search may use approximate HNSW (declared via `vectorIndex`); `hnsw.ef_search`
 *   is raised per query via {@link efSearchFor}, since pgvector's default 40 caps results.
 * - Schema mirrors the PGLite adapter so corpora move between tiers and the two are tested together.
 * - `pg` is an optional dependency, imported lazily.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import type { Engram } from './schemas/engram.js'
import { EngramSchemaPassthrough } from './schemas/engram.js'
import { normalizeEngramInput } from './normalize-engram.js'
import { duplicateEngramIds, resolveDuplicateIds, type IdRename } from './engrams.js'
import {
  searchEngrams, ftsTokenize, engramSearchText, embeddingContentHash,
  isWholeWordOnly, MIN_TOKEN_LENGTH, SEARCH_INDEX_VERSION, type CorpusStats,
} from './fts.js'
import { logger } from './logger.js'
import {
  EXACT_VECTOR_INDEX,
  PGVECTOR_DEFAULT_EF_SEARCH,
  efSearchFor,
  type StorageAdapter,
  type StorageFilter,
  type ScopeRestriction,
  escapeLikePattern,
  type VectorElementFormat,
  type VectorIndexStrategy,
  type VectorSearchHit,
} from './storage-adapter.js'
import type { AsyncPrimaryStore, PrimaryStoreKind } from './store/primary-store.js'

/** Vector dimension of the default BGE-small-en-v1.5 embedder. */
const DEFAULT_VECTOR_DIM = 384

/** Default schema. Named so a PLUR deployment never squats on `public`. */
export const DEFAULT_POSTGRES_SCHEMA = 'plur'

/**
 * pgvector HNSW build parameters. These ARE pgvector's own defaults, restated
 * here so they are visible at the call site instead of inherited silently —
 * the point of ADR-0005 is that an approximate tier's parameters are part of
 * its contract.
 *
 * `m` = 16 (graph out-degree), `ef_construction` = 64 (build-time candidate
 * list). Raising either raises recall and build cost; neither is tuned for
 * PLUR's corpus yet.
 */
export const HNSW_DEFAULT_M = 16
export const HNSW_DEFAULT_EF_CONSTRUCTION = 64

/**
 * Recall@k the HNSW tier is TARGETED at, at the defaults above.
 *
 * A target, not a measurement. ADR-0005 defines the harness that would confirm
 * or refute it (same corpus, same embedder, exact scan as ground truth,
 * mean |approx ∩ exact| / k over a fixed query set). Reported through
 * `vectorIndex.recallTarget` so a caller comparing an exact tier against this
 * one sees a number rather than a shrug.
 */
export const HNSW_RECALL_TARGET = 0.95

/**
 * Rows at or above which `vectorIndex: 'auto'` builds the HNSW index.
 *
 * Below this an exact scan is both faster (no graph traversal, no build) and
 * lossless, so approximating would cost recall to buy nothing. Deliberately
 * the same number as the PGLite tier boundary — the corpus size at which
 * scanning everything stops being free does not change because the engine did.
 */
export const HNSW_MIN_ROWS = 5_000

/** Name of the HNSW index this adapter creates. */
const HNSW_INDEX_NAME = 'engram_embeddings_hnsw'

/** Rows per INSERT round trip in `save()`. */
const SAVE_CHUNK_SIZE = 500

/**
 * Refuse an UPDATE batch that carries one id twice: otherwise the outcome depends
 * on chunk boundaries (a Postgres error within one chunk, last-wins across chunks).
 * Only `updateMany` refuses — two replacements for one existing row is a caller bug.
 * `save()` follows the shared duplicate rule instead.
 */
function refuseDuplicateIds(op: string, engrams: readonly Engram[]): void {
  const dups = duplicateEngramIds(engrams)
  if (dups.length === 0) return
  const shown = dups.slice(0, 5).join(', ') + (dups.length > 5 ? `, … (${dups.length} in all)` : '')
  throw new Error(
    `[plur] refusing to ${op} ${engrams.length} engram(s) to Postgres: duplicate id(s) ${shown}. ` +
    `A Postgres store holds one row per id, so one copy would be lost. Nothing was written.`,
  )
}

/**
 * "Keep both, rename one" for a whole-corpus batch: a second engram with the same id
 * gets the loader's fresh id ({@link resolveDuplicateIds}); exact duplicates are written once.
 * Runs on the whole batch, so it is independent of chunking. Renames go to rename
 * listeners after commit ({@link PostgresAdapter.addRenameListener}); with none attached
 * the log line is the only record.
 */
function resolveSaveBatch(engrams: Engram[]): { engrams: Engram[]; renames: IdRename[] } {
  const { engrams: out, renames } = resolveDuplicateIds(engrams)
  if (renames.length > 0) {
    logger.warning(
      `[plur] Postgres save: ${renames.length} engram(s) shared an id with an earlier, different engram in the batch; ` +
      `stored under fresh ids (${renames.slice(0, 5).map(r => `${r.from} -> ${r.to}`).join(', ')}${renames.length > 5 ? ', …' : ''}).`,
    )
  }
  return { engrams: out, renames }
}

/** Postgres identifiers this adapter will interpolate into DDL. */
const SAFE_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_$]*$/

export type PostgresVectorIndexMode = 'auto' | 'exact' | 'hnsw'

export interface PostgresAdapterOptions {
  /** libpq connection string, e.g. `postgres://user:pass@host:5432/db`. */
  connectionString: string
  /**
   * Schema to own the PLUR tables. Created if absent. Defaults to
   * {@link DEFAULT_POSTGRES_SCHEMA}. Must be a plain identifier — it is
   * interpolated into DDL and is validated, not escaped.
   */
  schema?: string
  /** Embedding dimension for new stores (default 384 — BGE-small). */
  vectorDim?: number
  /**
   * `halfvec` stores fp16: half the bytes, and genuinely different
   * stored values. Unset keeps whatever an existing store already uses, and
   * creates new stores as `vector` (fp32).
   */
  precision?: VectorElementFormat
  /**
   * Vector index strategy. `auto` (default) builds HNSW once the store holds
   * at least {@link HNSW_MIN_ROWS} embeddings and stays exact below that;
   * `exact` never builds one; `hnsw` always does.
   */
  vectorIndex?: PostgresVectorIndexMode
  /** HNSW `m` (default {@link HNSW_DEFAULT_M}). */
  hnswM?: number
  /** HNSW `ef_construction` (default {@link HNSW_DEFAULT_EF_CONSTRUCTION}). */
  hnswEfConstruction?: number
  /**
   * Floor for `hnsw.ef_search`. Raised per query to at least the requested
   * limit — see {@link efSearchFor}. Defaults to pgvector's own 40.
   */
  efSearch?: number
  /** Max pooled connections (default 10 — node-postgres's own default). */
  maxConnections?: number
}

/** Lazy import so the driver is only loaded by deployments that use it. */
async function loadPg(): Promise<any> {
  try {
    return await import('pg')
  } catch (err) {
    throw new Error(
      `[postgres] the 'pg' driver is required for the Postgres backend but could not be loaded: `
      + `${(err as Error).message}. Install it with 'npm install pg'.`,
    )
  }
}

/** Strip credentials from a DSN so it is safe to log. */
export function redactDsn(dsn: string): string {
  try {
    const u = new URL(dsn)
    if (u.password) u.password = '***'
    return u.toString()
  } catch {
    // Not URL-shaped (key=value libpq form). Redact any password= token.
    return dsn.replace(/password=([^\s]+)/gi, 'password=***')
  }
}

/**
 * Postgres's `NAMEDATALEN - 1`. An identifier longer than this is SILENTLY
 * TRUNCATED to it rather than rejected.
 */
const PG_MAX_IDENTIFIER_BYTES = 63

function assertIdentifier(name: string, what: string): string {
  if (!SAFE_IDENTIFIER.test(name)) {
    throw new Error(`[postgres] refusing to use ${what} "${name}": not a plain SQL identifier`)
  }
  // Length matters for a reason the regex cannot express: Postgres truncates an
  // over-long identifier instead of erroring, so two tenants whose schema names
  // share their first 63 bytes silently land in ONE schema and read each
  // other's engrams. Measured in BYTES, not characters — the limit is on the
  // encoded form.
  const bytes = Buffer.byteLength(name, 'utf8')
  if (bytes > PG_MAX_IDENTIFIER_BYTES) {
    throw new Error(
      `[postgres] refusing to use ${what} "${name}": ${bytes} bytes exceeds Postgres's `
      + `${PG_MAX_IDENTIFIER_BYTES}-byte identifier limit. Postgres would truncate it silently, so two names `
      + `sharing a prefix this long would collide into the same schema.`,
    )
  }
  return name
}

function assertPositiveInt(value: number, what: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`[postgres] ${what} must be a positive integer, got ${value}`)
  }
  return value
}

let deprecationSaid = false

export class PostgresAdapter implements StorageAdapter, AsyncPrimaryStore {
  /**
   * The store of record, not a copy of one. `requiresIndexSync()` reads this
   * and answers false: a write already landed in the engine that answers
   * queries, so there is no delta to catch up on and no `syncFromYaml()` to
   * call.
   */
  readonly role = 'primary' as const
  readonly kind: PrimaryStoreKind = 'postgres'

  private readonly connectionString: string
  private readonly schema: string
  /**
   * Whether pg_trgm is installed, decided once at schema setup.
   *
   * `undefined` means schema setup has not run yet, which is distinct from
   * "checked and absent" — a query must not read this as "no pushdown" before
   * the answer exists.
   */
  private trigramAvailable: boolean | undefined
  /**
   * Every client checked out of either pool. `close()` destroys these instead of
   * letting `pool.end()` drain, because `initSchema` and `withExclusiveAccess` can
   * hold a client long enough that a drain would wait forever.
   */
  private readonly liveClients = new Set<any>()
  private readonly vectorDim: number
  private readonly precision: VectorElementFormat | undefined
  private readonly indexMode: PostgresVectorIndexMode
  private readonly hnswM: number
  private readonly hnswEfConstruction: number
  private readonly efSearch: number
  private readonly maxConnections: number

  private readonly exclusiveSession = new AsyncLocalStorage<{ client: any; active: boolean; committed: boolean; failure?: Error; afterCommit: Array<() => void> }>()
  private pool: any = null
  /**
   * In-flight (or completed) pool construction. Memoized so concurrent first
   * callers share one `Pool` instead of each building their own and leaking all
   * but the last — see `getPool`.
   */
  private poolPromise: Promise<any> | undefined
  /**
   * Connections for exclusive operations: lock, reads and writes share a session.
   *
   * Separate from the main pool so a lock holder can never be waiting on a
   * connection that another lock holder is occupying. See `withExclusiveAccess`.
   */
  private lockPool: any = null
  private lockPoolPromise: Promise<any> | undefined
  private initPromise: Promise<void> | null = null
  /** Actual element type of the embedding column after init. */
  private activeVecType: 'vector' | 'halfvec' = 'vector'

  /** One-shot latch for the stale-tokenizer warning. */
  private staleTokensWarned = false

  /** In-flight token backfill, so concurrent queries kick at most one. */
  private tokenBackfill: Promise<void> | null = null
  /** Actual dim of the embedding column after init; writes are checked against reality. */
  private activeVecDim: number | null = null
  /** Whether an HNSW index exists after init — what `vectorIndex` reports. */
  private hnswActive = false
  private closed = false

  constructor(opts: PostgresAdapterOptions) {
    if (!opts.connectionString) {
      throw new Error('[postgres] connectionString is required')
    }
    if (!deprecationSaid) {
      deprecationSaid = true
      logger.warning('[postgres] PostgresAdapter is deprecated and will be removed from @plur-ai/core in a later release. The store contract stays: pass your own store as `store`, checked with @plur-ai/core/testing.')
    }
    this.connectionString = opts.connectionString
    this.schema = assertIdentifier(opts.schema ?? DEFAULT_POSTGRES_SCHEMA, 'schema')
    this.vectorDim = assertPositiveInt(opts.vectorDim ?? DEFAULT_VECTOR_DIM, 'vectorDim')
    this.precision = opts.precision
    this.indexMode = opts.vectorIndex ?? 'auto'
    this.hnswM = assertPositiveInt(opts.hnswM ?? HNSW_DEFAULT_M, 'hnswM')
    this.hnswEfConstruction = assertPositiveInt(
      opts.hnswEfConstruction ?? HNSW_DEFAULT_EF_CONSTRUCTION, 'hnswEfConstruction',
    )
    this.efSearch = assertPositiveInt(opts.efSearch ?? PGVECTOR_DEFAULT_EF_SEARCH, 'efSearch')
    this.maxConnections = assertPositiveInt(opts.maxConnections ?? 10, 'maxConnections')
  }

  /** Credential-free DSN — safe to log, safe to put in `status()`. */
  get location(): string {
    return redactDsn(this.connectionString)
  }

  /**
   * What this adapter's `searchVector()` actually does, right now.
   *
   * A getter, not a constant: whether HNSW is active is decided at init from
   * the store's real row count (`vectorIndex: 'auto'`), and the element format
   * comes from the column that actually exists. Reporting the requested
   * configuration instead of the resolved one would defeat the purpose.
   */
  get vectorIndex(): VectorIndexStrategy {
    const format: VectorElementFormat = this.activeVecType === 'halfvec' ? 'halfvec' : 'float32'
    if (!this.hnswActive) {
      return { ...EXACT_VECTOR_INDEX, format }
    }
    return {
      kind: 'hnsw',
      exact: false,
      recallTarget: HNSW_RECALL_TARGET,
      format,
      params: {
        m: this.hnswM,
        efConstruction: this.hnswEfConstruction,
        efSearch: this.efSearch,
      },
    }
  }

  /**
   * `hnsw.ef_search` this adapter would use for a given limit. Exposed so the
   * guarantee "never below the requested limit" is directly testable rather
   * than inferred from query behaviour.
   */
  efSearchForLimit(limit: number): number {
    return efSearchFor(limit, this.efSearch)
  }

  // ---------------------------------------------------------------- lifecycle

  private async getPool(): Promise<any> {
    if (this.closed) throw new Error('[postgres] adapter is closed')
    const session = this.exclusiveSession.getStore()
    if (session) {
      const query = (...args: any[]) => {
        if (session.failure) return Promise.reject(session.failure)
        if (!session.active) return Promise.reject(new Error('[postgres] exclusive operation has ended'))
        return session.client.query(...args)
      }
      // Borrow the lock's connection. Never return it to the pool from an
      // inner method; the outer protected operation owns its entire lifetime.
      return { query, connect: async () => ({ query, release: () => {} }) }
    }
    // Memoize the PROMISE, not the resolved pool. Checking `if (!this.pool)`
    // and then awaiting would let every concurrent first caller build its own
    // `new Pool`; the unreferenced pools keep holding server connections and
    // `close()` only ends the last one. Memoizing the in-flight promise makes
    // the first call the only call.
    if (!this.poolPromise) {
      this.poolPromise = this.createPool().catch(err => {
        // A failed init must not be cached, or every later call replays the
        // same error against a pool that was never built.
        this.poolPromise = undefined
        throw err
      })
    }
    return await this.poolPromise
  }

  /** Pool dedicated to advisory-lock sessions. See `withExclusiveAccess`. */
  private async getLockPool(): Promise<any> {
    if (this.closed) throw new Error('[postgres] adapter is closed')
    if (!this.lockPoolPromise) {
      this.lockPoolPromise = (async () => {
        // Ensure the schema exists (and `trigramAvailable` is resolved) before
        // any lock is taken, so the two pools cannot race on initialisation.
        await this.getPool()
        const pg = await loadPg()
        const Pool = pg.Pool ?? pg.default?.Pool
        this.lockPool = new Pool({
          connectionString: this.connectionString,
          max: this.maxConnections,
        })
        this.lockPool.on('error', (err: unknown) => {
          logger.warning(`[postgres] idle lock client error: ${(err as Error).message}`)
        })
        return this.lockPool
      })().catch(err => {
        this.lockPoolPromise = undefined
        throw err
      })
    }
    return await this.lockPoolPromise
  }

  private async createPool(): Promise<any> {
    {
      const pg = await loadPg()
      const Pool = pg.Pool ?? pg.default?.Pool
      if (!Pool) throw new Error("[postgres] 'pg' loaded but exposes no Pool export")
      this.pool = new Pool({
        connectionString: this.connectionString,
        max: this.maxConnections,
      })
      // No `search_path` is set, deliberately. Every statement this adapter
      // issues fully qualifies its tables, and the `vector` extension is
      // installed into `public` — which is on the default path — so the type
      // and its operators resolve without one. The alternative (a `SET
      // search_path` fired from the pool's `connect` event) is not awaited by
      // node-postgres, so the first query on a fresh connection can race ahead
      // of it and read the wrong schema.
      //
      // An idle-client error must not become an unhandled rejection that takes
      // the process down; the pool discards the client and the next query gets
      // a fresh one.
      this.pool.on('error', (err: unknown) => {
        logger.warning(`[postgres] idle client error: ${(err as Error).message}`)
      })
    }
    if (!this.initPromise) {
      this.initPromise = this.initSchema().catch((err: unknown) => {
        // Let the next call retry rather than caching a failed init forever.
        this.initPromise = null
        throw err
      })
    }
    await this.initPromise
    return this.pool
  }

  /**
   * SQLSTATEs that mean "another process created this object first".
   *
   * Postgres `CREATE ... IF NOT EXISTS` is check-then-act, not atomic: two
   * sessions can both pass the existence check and one then fails on the
   * catalog's unique index. Under the init lock below this should not happen,
   * but another process may run unlocked DDL at the same time (e.g. an older
   * adapter during a rolling upgrade), so the benign case is tolerated.
   */
  private static readonly DUPLICATE_OBJECT_CODES = new Set([
    '23505', // unique_violation on a catalog index (pg_namespace, pg_type, pg_class, pg_extension)
    '42P06', // duplicate_schema
    '42P07', // duplicate_table
    '42701', // duplicate_column
    '42710', // duplicate_object
  ])

  /** Run one DDL statement, treating "someone else already made it" as success. */
  private async ddl(client: any, sql: string): Promise<void> {
    try {
      await client.query(sql)
    } catch (err) {
      const code = (err as { code?: string }).code
      if (code && PostgresAdapter.DUPLICATE_OBJECT_CODES.has(code)) return
      throw err
    }
  }

  /**
   * Create the schema, serialised across processes by an advisory lock (concurrent
   * `CREATE ... IF NOT EXISTS` fails on catalog unique violations).
   * The lock and every DDL statement run on ONE pooled client: asking the pool for a
   * second connection while holding the lock deadlocks when `maxConnections` is 1.
   */
  private async initSchema(): Promise<void> {
    const client = await this.acquire(this.pool)
    const key = `plur:init:${this.schema}`
    let locked = false
    let poisoned: Error | undefined
    try {
      await client.query('SELECT pg_advisory_lock(hashtext($1))', [key])
      locked = true
      await this.initSchemaLocked(client)
    } finally {
      if (locked) {
        // Same rule as withExclusiveAccess: a bare release() returns the session to the pool, and a
        // session advisory lock lives as long as the SESSION — so a failed
        // unlock must destroy the session, or every later initSchema waits on
        // the lock forever.
        try { await client.query('SELECT pg_advisory_unlock(hashtext($1))', [key]) } catch (err) {
          poisoned = err instanceof Error ? err : new Error(String(err))
        }
      }
      client.release(poisoned)
    }
  }

  private async initSchemaLocked(client: any): Promise<void> {
    await this.ddl(client, `CREATE SCHEMA IF NOT EXISTS "${this.schema}"`)
    // Extensions are per-database. Installing into `public` (the conventional
    // home) keeps one copy shared by every PLUR schema in the database, and
    // `public` is on the default search_path, so the type resolves from ours.
    try {
      await this.ddl(client, 'CREATE EXTENSION IF NOT EXISTS vector SCHEMA public')
    } catch (err) {
      throw new Error(
        `[postgres] pgvector is required but could not be enabled: ${(err as Error).message}. `
        + `Install the extension (CREATE EXTENSION vector) as a superuser, or grant the PLUR role rights to create it.`,
      )
    }
    await this.ddl(client, `
      CREATE TABLE IF NOT EXISTS "${this.schema}".engrams (
        id TEXT PRIMARY KEY,
        status TEXT NOT NULL,
        scope TEXT NOT NULL,
        domain TEXT,
        last_accessed TEXT,
        data JSONB NOT NULL,
        source TEXT NOT NULL DEFAULT 'primary'
      )
    `)
    await this.ddl(client, `CREATE INDEX IF NOT EXISTS idx_engrams_status ON "${this.schema}".engrams(status)`)
    await this.ddl(client, `CREATE INDEX IF NOT EXISTS idx_engrams_scope ON "${this.schema}".engrams(scope)`)
    await this.ddl(client, `CREATE INDEX IF NOT EXISTS idx_engrams_domain ON "${this.schema}".engrams(domain)`)
    await this.ddl(client, `CREATE INDEX IF NOT EXISTS idx_engrams_source ON "${this.schema}".engrams(source)`)

    // --- BM25 pushdown --- two columns, one per arm of the matching rule:
    //   forward  t.includes(qt)   -> `search_text LIKE '%qt%'`, GIN trigram index
    //                               (needs pg_trgm: tsvector cannot express infix matches).
    //   reverse  qt.startsWith(t) -> `tokens && ARRAY[<prefixes of qt>]`, GIN array index.
    await this.ddl(client, `ALTER TABLE "${this.schema}".engrams ADD COLUMN IF NOT EXISTS tokens TEXT[]`)
    await this.ddl(client, `ALTER TABLE "${this.schema}".engrams ADD COLUMN IF NOT EXISTS search_text TEXT`)
    // Which tokenizer produced `tokens` / `search_text` for this row.
    //
    // Deliberately NOT defaulted. A row that predates this column was written
    // by an unknown tokenizer, and "unknown" must read as stale rather than as
    // current — the conservative direction is the only safe one here, because
    // the failure it guards against is silent.
    await this.ddl(client, `ALTER TABLE "${this.schema}".engrams ADD COLUMN IF NOT EXISTS tokens_version INT`)
    // The hash of the text an engram's embedding SHOULD be computed from. Kept
    // on the engram row and written on every write, so staleness
    // is a comparison of two stored hashes. Hashing `search_text` instead would
    // not work: it is the TOKENIZED form, so a stop-word or short-token edit
    // would change the embedded text without changing the hash, and a row
    // without `search_text` would hash to NULL and never read as stale.
    await this.ddl(client, `ALTER TABLE "${this.schema}".engrams ADD COLUMN IF NOT EXISTS content_hash TEXT`)
    try {
      await this.ddl(client, 'CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA public')
      this.trigramAvailable = true
    } catch (err) {
      // Not fatal: without pg_trgm the adapter falls back to loading candidates
      // and scoring in core. Say so once, loudly, rather than let a deployment
      // silently lose the pushdown and wonder why recall got slow.
      this.trigramAvailable = false
      logger.warning(
        `[postgres] pg_trgm is unavailable (${(err as Error).message}). BM25 narrowing will not be pushed `
        + `into the database; queries will load candidates and score in core. Install the extension to enable it.`,
      )
    }
    if (this.trigramAvailable) {
      await this.ddl(client,
        `CREATE INDEX IF NOT EXISTS idx_engrams_search_trgm
         ON "${this.schema}".engrams USING GIN (search_text gin_trgm_ops)`,
      )
    }
    await this.ddl(client,
      `CREATE INDEX IF NOT EXISTS idx_engrams_tokens ON "${this.schema}".engrams USING GIN (tokens)`,
    )
    // Partial index over exactly the rows the migration guard looks for. It is
    // empty on a fully-backfilled store, so the guard's probe is an index scan
    // that finds nothing rather than a sequential scan of the whole table on
    // every BM25 query.
    await this.ddl(client,
      `CREATE INDEX IF NOT EXISTS idx_engrams_tokens_missing
       ON "${this.schema}".engrams (id) WHERE tokens IS NULL`,
    )
    // Same trick for the tokenizer-version guard, and the same reason:
    // the probe runs on every BM25 call and must not degrade into a sequential
    // scan on a healthy store, where the answer is always "no rows".
    //
    // The version is baked into both the predicate and the index NAME, because
    // `CREATE INDEX IF NOT EXISTS` matches on name alone — an unversioned name
    // would keep the OLD predicate forever after a bump while reporting
    // success — exactly the silent staleness this guards against. Bumping
    // SEARCH_INDEX_VERSION (tokenizer or search text) creates a fresh
    // index; the superseded one is dead weight and can be dropped once every
    // writer is past the bump.
    await this.ddl(client,
      `CREATE INDEX IF NOT EXISTS idx_engrams_tokens_stale_v${SEARCH_INDEX_VERSION}
       ON "${this.schema}".engrams (id)
       WHERE tokens_version IS DISTINCT FROM ${SEARCH_INDEX_VERSION}`,
    )

    const wantType = this.precision === 'halfvec' ? 'halfvec' : 'vector'
    await this.ddl(client, `
      CREATE TABLE IF NOT EXISTS "${this.schema}".engram_embeddings (
        engram_id TEXT PRIMARY KEY REFERENCES "${this.schema}".engrams(id) ON DELETE CASCADE,
        embedding ${wantType}(${this.vectorDim}) NOT NULL
      )
    `)
    // Which text this vector was computed from. Additive and idempotent,
    // exactly like the `tokens` / `search_text` columns above — an existing
    // deployment gains the column on next connect with no migration step. Rows
    // without a hash carry NULL, which the staleness predicate in
    // `listEngramsMissingEmbeddings` reads as "unknown", so each is re-embedded
    // once by the background pass and is stable from then on.
    await this.ddl(client, `ALTER TABLE "${this.schema}".engram_embeddings ADD COLUMN IF NOT EXISTS content_hash TEXT`)
    await this.readEmbeddingColumnInfo(client)
    await this.ensureVectorIndex(client)
  }

  /** Read the actual type + dim of the embedding column from the catalog. */
  private async readEmbeddingColumnInfo(q: any = this.pool): Promise<{ type: 'vector' | 'halfvec'; dim: number } | null> {
    const res = await q.query(
      `SELECT format_type(a.atttypid, a.atttypmod) AS t
       FROM pg_attribute a
       JOIN pg_class c ON c.oid = a.attrelid
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = $1 AND c.relname = 'engram_embeddings'
         AND a.attname = 'embedding' AND a.attnum > 0`,
      [this.schema],
    )
    if (res.rows.length === 0) return null
    const m = String(res.rows[0].t).match(/^(vector|halfvec)\((\d+)\)$/i)
    if (!m) return null
    const info = { type: m[1].toLowerCase() as 'vector' | 'halfvec', dim: Number(m[2]) }
    this.activeVecType = info.type
    this.activeVecDim = info.dim
    return info
  }

  /**
   * Decide and materialise the vector index.
   *
   * `auto` looks at the store's real row count: below {@link HNSW_MIN_ROWS} an
   * exact scan is faster AND lossless, so building an approximate index would
   * spend recall on nothing. At or above it, build.
   *
   * `hnswActive` is set from what the catalog actually contains afterwards, not
   * from what we asked for — `vectorIndex` must not claim HNSW if the CREATE
   * failed.
   */
  private async ensureVectorIndex(q: any = this.pool): Promise<void> {
    // `Plur` populates `engram_embeddings` with a background auto-embed pass
    // after every primary-store write and a backfill on the first semantic
    // recall, both fed by the set-based `listEngramsMissingEmbeddings`
    // anti-join. A deployment driving this adapter WITHOUT the engine has to
    // write embeddings itself.
    let want: boolean
    if (this.indexMode === 'exact') {
      want = false
    } else if (this.indexMode === 'hnsw') {
      want = true
    } else {
      const res = await q.query(`SELECT COUNT(*)::int AS c FROM "${this.schema}".engram_embeddings`)
      want = Number(res.rows[0].c) >= HNSW_MIN_ROWS
    }
    if (want) {
      const opclass = this.activeVecType === 'halfvec' ? 'halfvec_cosine_ops' : 'vector_cosine_ops'
      try {
        await q.query(
          `CREATE INDEX IF NOT EXISTS ${HNSW_INDEX_NAME}
           ON "${this.schema}".engram_embeddings
           USING hnsw (embedding ${opclass})
           WITH (m = ${this.hnswM}, ef_construction = ${this.hnswEfConstruction})`,
        )
      } catch (err) {
        // Non-fatal: an exact scan still answers correctly, just slower. Loud,
        // because "silently exact at 500k rows" is a performance cliff someone
        // needs to know about.
        logger.warning(
          `[postgres] HNSW index creation failed (falling back to exact scan): ${(err as Error).message}`,
        )
      }
    }
    this.hnswActive = await this.hnswIndexExists(q)
  }

  private async hnswIndexExists(q: any = this.pool): Promise<boolean> {
    const res = await q.query(
      `SELECT 1 FROM pg_index x
       JOIN pg_class i ON i.oid = x.indexrelid
       JOIN pg_class t ON t.oid = x.indrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
       JOIN pg_am am ON am.oid = i.relam
       WHERE n.nspname = $1 AND t.relname = 'engram_embeddings' AND am.amname = 'hnsw'
       LIMIT 1`,
      [this.schema],
    )
    return res.rows.length > 0
  }

  /**
   * Re-evaluate `vectorIndex: 'auto'` against the current row count and build
   * the HNSW index if the store has since crossed {@link HNSW_MIN_ROWS}.
   *
   * Not automatic on every write: index creation is expensive and a write path
   * that might spend minutes building a graph is a worse surprise than a scan
   * that stays exact a bit longer. A deployment calls this after a bulk load.
   */
  async refreshVectorIndex(): Promise<VectorIndexStrategy> {
    await this.getPool()
    await this.ensureVectorIndex()
    return this.vectorIndex
  }

  /**
   * Check out a client and remember it until it is released.
   *
   * Every `connect()` in this class goes through here, so `close()` can always
   * account for what is outstanding. A site that calls `pool.connect()`
   * directly is invisible to teardown and can hang `close()`.
   */
  private async acquire(pool: any): Promise<any> {
    const client = await pool.connect()
    // A checkout that resolves AFTER close() began must not be handed out: it
    // would not be in `liveClients` when close() drained the set, and
    // `pool.end()` would then wait for a client nobody knows about.
    if (this.closed) {
      try { client.release(new Error('[postgres] adapter closed')) } catch { /* already gone */ }
      throw new Error('[postgres] adapter is closed')
    }
    this.liveClients.add(client)
    const release = client.release.bind(client)
    let released = false
    client.release = (err?: unknown) => {
      if (released) return
      released = true
      this.liveClients.delete(client)
      return release(err)
    }
    return client
  }

  /**
   * Tear down both pools; afterwards no connection remains open.
   * - Pool construction in flight is adopted (awaited), so a pool assigned after the
   *   driver import is not leaked. This transitively waits for schema init — bounded work.
   * - Checked-out clients are DESTROYED (`release(err)`), not drained: `pool.end()` would
   *   otherwise wait forever on a client held by `initSchema` or `withExclusiveAccess`.
   * A caller mid-`withExclusiveAccess` sees its connection die — better than hanging.
   */
  async close(): Promise<void> {
    // Refuse new work first, so nothing starts building behind the teardown.
    this.closed = true

    // Adopt construction already in flight so a pool assigned after this line
    // cannot outlive the teardown. On a cold start this transitively awaits
    // `initSchema` (`createPool` resolves only once init settles), so close()
    // waits for the adapter's own DDL to finish — bounded work, unlike
    // caller-held clients.
    for (const pending of [this.poolPromise, this.lockPoolPromise]) {
      if (pending) await Promise.resolve(pending).catch(() => { /* nothing to tear down */ })
    }

    // Destroy what is checked out, so the drains below resolve.
    const closeErr = new Error('[postgres] adapter closed')
    for (const client of [...this.liveClients]) {
      try { client.release(closeErr) } catch { /* already gone */ }
    }
    this.liveClients.clear()

    if (this.pool) {
      const pool = this.pool
      this.pool = null
      await pool.end().catch(() => { /* already torn down */ })
    }
    this.poolPromise = undefined
    this.initPromise = null

    if (this.lockPool) {
      const lp = this.lockPool
      this.lockPool = null
      await lp.end().catch(() => { /* already torn down */ })
    }
    this.lockPoolPromise = undefined
  }

  // ------------------------------------------------------- AsyncPrimaryStore

  async load(): Promise<Engram[]> {
    const pool = await this.getPool()
    const res = await pool.query(`SELECT data FROM "${this.schema}".engrams ORDER BY id`)
    return res.rows.map((r: any) => parseRow(r))
  }

  /**
   * Delegates to `load()`, deliberately.
   *
   * `YamlPrimaryStore` can cache because a file has an mtime it can prove is
   * unchanged. A shared Postgres has no equivalent that is both cheap and
   * honest — any other process may have written since. In the multi-writer
   * deployment this adapter exists for, serving a snapshot we cannot prove is
   * current is a correctness bug wearing a performance costume.
   */
  async loadCached(): Promise<Engram[]> {
    return this.load()
  }

  /** Targeted read by id. See `PrimaryStore.loadByIds`. */
  async loadByIds(ids: string[]): Promise<Engram[]> {
    if (ids.length === 0) return []
    const pool = await this.getPool()
    const res = await pool.query(
      `SELECT data FROM "${this.schema}".engrams WHERE id = ANY($1::text[]) ORDER BY id`,
      [ids],
    )
    return res.rows.map((r: any) => parseRow(r))
  }

  /**
   * Targeted upsert — no prune. See `PrimaryStore.updateMany`.
   *
   * Identical to `save()`'s INSERT half, minus the `DELETE ... WHERE id NOT IN`
   * that makes `save()` a whole-corpus replace.
   */
  async updateMany(engrams: Engram[]): Promise<void> {
    if (engrams.length === 0) return
    refuseDuplicateIds('update', engrams)
    const pool = await this.getPool()
    const client = await this.acquire(pool)
    try {
      if (!this.exclusiveSession.getStore()) await client.query('BEGIN')
      for (let i = 0; i < engrams.length; i += SAVE_CHUNK_SIZE) {
        const chunk = engrams.slice(i, i + SAVE_CHUNK_SIZE)
        await client.query(
          `INSERT INTO "${this.schema}".engrams (id, status, scope, domain, last_accessed, data, source, tokens, search_text, content_hash, tokens_version)
           SELECT t.id, t.status, t.scope, t.domain, t.last_accessed, t.data, 'primary', t.tokens, t.search_text, t.content_hash, t.tokens_version
           FROM jsonb_to_recordset($1::jsonb)
             AS t(id text, status text, scope text, domain text, last_accessed text, data jsonb,
                  tokens text[], search_text text, content_hash text, tokens_version int)
           ON CONFLICT (id) DO UPDATE SET
             status = EXCLUDED.status,
             scope = EXCLUDED.scope,
             domain = EXCLUDED.domain,
             last_accessed = EXCLUDED.last_accessed,
             data = EXCLUDED.data,
             source = EXCLUDED.source,
             tokens = EXCLUDED.tokens,
             tokens_version = EXCLUDED.tokens_version,
             search_text = EXCLUDED.search_text,
             content_hash = EXCLUDED.content_hash`,
          [JSON.stringify(chunk.map(toRow))],
        )
      }
      if (!this.exclusiveSession.getStore()) await client.query('COMMIT')
      // No cache to drop — `loadCached()` delegates to `load()` on this adapter
      // precisely because another process may have written since.
    } catch (err) {
      if (!this.exclusiveSession.getStore()) await client.query('ROLLBACK').catch(() => { /* connection already broken */ })
      throw err
    } finally {
      client.release()
    }
  }

  /**
   * Single-row INSERT of one NEW engram. See `PrimaryStore.append`.
   *
   * A plain INSERT, deliberately NOT `ON CONFLICT DO UPDATE`: `append` carries
   * the caller's claim that the row is new, and a duplicate id is a bug that
   * should surface as a unique-violation error rather than silently overwrite
   * an unrelated existing row. Replacements go through {@link updateMany},
   * which is the upsert. No advisory lock needed — a single-row INSERT is
   * atomic on its own.
   */
  async append(engram: Engram): Promise<void> {
    const pool = await this.getPool()
    await pool.query(
      `INSERT INTO "${this.schema}".engrams (id, status, scope, domain, last_accessed, data, source, tokens, search_text, content_hash, tokens_version)
       SELECT t.id, t.status, t.scope, t.domain, t.last_accessed, t.data, 'primary', t.tokens, t.search_text, t.content_hash, t.tokens_version
       FROM jsonb_to_recordset($1::jsonb)
         AS t(id text, status text, scope text, domain text, last_accessed text, data jsonb,
              tokens text[], search_text text, content_hash text, tokens_version int)`,
      [JSON.stringify([toRow(engram)])],
    )
    // No cache to drop — `loadCached()` delegates to `load()` on this adapter.
  }

  /**
   * Subscribe to the id renames `save()` makes under the shared duplicate rule.
   * Every listener is called after commit; returns the unsubscribe function.
   * A set, not one slot: several `Plur` instances may share an adapter and each records
   * renames in its own history root. With no subscriber the rename is only logged.
   */
  addRenameListener(fn: (renames: IdRename[]) => void): () => void {
    this.renameListeners.add(fn)
    return () => { this.renameListeners.delete(fn) }
  }

  private readonly renameListeners = new Set<(renames: IdRename[]) => void>()

  /**
   * Replace the store's contents with `engrams`, in one transaction.
   * Upsert-then-prune, not truncate-then-insert: `engram_embeddings` cascades on delete,
   * so truncating would destroy every embedding and force a full re-embed.
   */
  async save(batch: Engram[]): Promise<void> {
    const { engrams, renames } = resolveSaveBatch(batch)
    const pool = await this.getPool()
    const client = await this.acquire(pool)
    try {
      if (!this.exclusiveSession.getStore()) await client.query('BEGIN')
      for (let i = 0; i < engrams.length; i += SAVE_CHUNK_SIZE) {
        const chunk = engrams.slice(i, i + SAVE_CHUNK_SIZE)
        await client.query(
          `INSERT INTO "${this.schema}".engrams (id, status, scope, domain, last_accessed, data, source, tokens, search_text, content_hash, tokens_version)
           SELECT t.id, t.status, t.scope, t.domain, t.last_accessed, t.data, 'primary', t.tokens, t.search_text, t.content_hash, t.tokens_version
           FROM jsonb_to_recordset($1::jsonb)
             AS t(id text, status text, scope text, domain text, last_accessed text, data jsonb,
                  tokens text[], search_text text, content_hash text, tokens_version int)
           ON CONFLICT (id) DO UPDATE SET
             status = EXCLUDED.status,
             scope = EXCLUDED.scope,
             domain = EXCLUDED.domain,
             last_accessed = EXCLUDED.last_accessed,
             data = EXCLUDED.data,
             source = EXCLUDED.source,
             tokens = EXCLUDED.tokens,
             tokens_version = EXCLUDED.tokens_version,
             search_text = EXCLUDED.search_text,
             content_hash = EXCLUDED.content_hash`,
          [JSON.stringify(chunk.map(toRow))],
        )
      }
      const ids = engrams.map(e => e.id)
      if (ids.length > 0) {
        await client.query(
          `DELETE FROM "${this.schema}".engrams
           WHERE id NOT IN (SELECT jsonb_array_elements_text($1::jsonb))`,
          [JSON.stringify(ids)],
        )
      } else {
        await client.query(`DELETE FROM "${this.schema}".engrams`)
      }
      // Rename listeners run only once the rows are committed.
      // Inside a protected operation the outer transaction commits later, so
      // they are registered as post-commit work there (dropped on rollback).
      const reportRenames = () => {
        if (renames.length === 0) return
        for (const listener of [...this.renameListeners]) {
          try { listener(renames) } catch (err) {
            logger.warning(`[plur] Postgres save: recording ${renames.length} id rename(s) failed: ${(err as Error).message}`)
          }
        }
      }
      if (!this.exclusiveSession.getStore()) {
        await client.query('COMMIT')
        reportRenames()
      } else if (renames.length > 0) {
        this.afterCommit(reportRenames)
      }
    } catch (err) {
      if (!this.exclusiveSession.getStore()) await client.query('ROLLBACK').catch(() => { /* connection already broken */ })
      throw err
    } finally {
      client.release()
    }
  }

  /** No read cache to drop — `loadCached()` always goes to the server. */
  invalidate(): void {
    // Intentionally empty. See loadCached().
  }

  // ----------------------------------------------------------- StorageAdapter

  async loadFiltered(filter: StorageFilter): Promise<Engram[]> {
    const pool = await this.getPool()
    const { where, params } = buildFilterClause(filter)
    // Ordered for the same reason as the BM25 candidate query: downstream
    // ranking uses a stable sort, so an unordered read makes tie-breaks depend
    // on physical row order.
    const res = await pool.query(`SELECT data FROM "${this.schema}".engrams ${where} ORDER BY id`, params)
    return res.rows.map((r: any) => parseRow(r))
  }

  /** `loadFiltered` plus `pinned = true`. See `StorageAdapter.loadPinned`. */
  async loadPinned(filter: StorageFilter): Promise<Engram[]> {
    const pool = await this.getPool()
    const { where, params } = buildFilterClause(filter)
    const pinned = `(data->>'pinned') = 'true'`
    const clause = where ? `${where} AND ${pinned}` : `WHERE ${pinned}`
    const res = await pool.query(`SELECT data FROM "${this.schema}".engrams ${clause} ORDER BY id`, params)
    return res.rows.map((r: any) => parseRow(r))
  }

  async count(filter?: { status?: string }): Promise<number> {
    const pool = await this.getPool()
    if (filter?.status) {
      const res = await pool.query(
        `SELECT COUNT(*)::int AS c FROM "${this.schema}".engrams WHERE status = $1`, [filter.status],
      )
      return Number(res.rows[0].c)
    }
    const res = await pool.query(`SELECT COUNT(*)::int AS c FROM "${this.schema}".engrams`)
    return Number(res.rows[0].c)
  }

  /**
   * Background work must start after commit, outside the connection's
   * ownership context. See the contract on {@link PrimaryStore.afterCommit}:
   * register synchronously inside the protected function; a registration
   * that arrives after the function ended — including while COMMIT is in
   * flight — is dropped with a warning even if the commit then succeeds.
   * Rolled-back operations never launch these callbacks.
   *
   * There are no savepoints: an error inside a protected operation aborts the
   * whole of it, also when the caller catches that error.
   */
  afterCommit(callback: () => void): void {
    const session = this.exclusiveSession.getStore()
    if (!session || session.committed) { this.exclusiveSession.exit(callback); return }
    if (session.active) { session.afterCommit.push(callback); return }
    // Registered after the protected function ended but before a COMMIT was
    // confirmed — after a throw, or while COMMIT is in flight. The outcome is
    // rollback or unknown, so work that assumes the write landed must not run.
    logger.warning('[postgres] dropped post-commit work registered after the transaction stopped accepting it')
  }

  /**
   * Protected operations use one transaction and one connection for locking,
   * reads and writes. Losing that connection aborts the transaction and its
   * ownership together. A separate pool avoids starving ordinary readers;
   * incremental mutations join the outer transaction instead of committing it.
   */
  async withExclusiveAccess<T>(fn: () => Promise<T>): Promise<T> {
    const existing = this.exclusiveSession.getStore()
    if (existing) {
      if (existing.failure) throw existing.failure
      if (!existing.active) throw new Error('[postgres] exclusive operation has ended')
      return fn()
    }
    // The separate pool avoids capacity deadlocks with ordinary readers.
    // ALL work in this operation uses this connection. If it dies, its lock
    // and transaction die together; no stale writer can switch connections.
    const pool = await this.getLockPool()
    const client = await this.acquire(pool)
    const session: { client: any; active: boolean; committed: boolean; failure?: Error; afterCommit: Array<() => void> } = { client, active: true, committed: false, afterCommit: [] }
    let discard: Error | undefined
    const onError = (error: Error) => { session.failure = error; discard = error }
    client.on('error', onError)
    try {
      await client.query('BEGIN')
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`plur:${this.schema}`])
      const result = await this.exclusiveSession.run(session, fn)
      if (session.failure) throw session.failure
      // Disallow detached work before committing/releasing the connection.
      session.active = false
      const committed = await client.query('COMMIT')
      if (committed.command !== 'COMMIT') throw new Error('[postgres] transaction was aborted; protected writes were rolled back')
      session.committed = true
      for (const callback of session.afterCommit) {
        const report = (error: unknown) => logger.warning(`[postgres] post-commit background work failed: ${String(error)}`)
        try { Promise.resolve(this.exclusiveSession.exit(callback)).catch(report) } catch (error) { report(error) }
      }
      return result
    } catch (error) {
      session.active = false
      await client.query('ROLLBACK').catch((rollbackError: Error) => { discard = rollbackError })
      throw error
    } finally {
      session.active = false
      // Keep the error listener through release: a disconnected socket can
      // report another event while pg destroys it. Never reuse a broken client.
      client.release(discard)
      if (!discard) client.removeListener('error', onError)
    }
  }

  /**
   * Escape a query token for a `LIKE` pattern. `_` survives `ftsTokenize` and would act
   * as a wildcard (even matching the space between tokens), making `df` count under a
   * different rule than `tf`. `%` is escaped too, so this does not rely on tokenization.
   */
  private static escapeLike(qt: string): string {
    return qt.replace(/[\\%_]/g, c => `\\${c}`)
  }

  /** The LIKE pattern for `t.includes(qt)`. Nothing for a word that matches itself only: the token array answers for it. */
  private static containsPattern(qt: string): string {
    return isWholeWordOnly(qt) ? '' : `%${PostgresAdapter.escapeLike(qt)}%`
  }

  /**
   * Re-derive `tokens` / `search_text` for rows written by an older tokenizer.
   * Needed because `append` and `updateMany` touch single rows, so without this an
   * upgraded store would stay on the local-scoring fallback forever. Uses `toRow`, the
   * single derivation every write path uses. Returns the number of rows re-derived.
   */
  async backfillTokens(batchSize = 500): Promise<number> {
    const pool = await this.getPool()
    let total = 0
    for (;;) {
      const { rows } = await pool.query(
        `SELECT data FROM "${this.schema}".engrams
         WHERE tokens_version IS DISTINCT FROM $1 AND ${olderIndex()} LIMIT $2`,
        [SEARCH_INDEX_VERSION, batchSize],
      )
      if (rows.length === 0) break
      const engrams = rows.map(parseRow)
      const updated = await pool.query(
        `UPDATE "${this.schema}".engrams AS e
         SET tokens = t.tokens, search_text = t.search_text, tokens_version = t.tokens_version,
             content_hash = t.content_hash
         FROM jsonb_to_recordset($1::jsonb)
           AS t(id text, tokens text[], search_text text, tokens_version int, content_hash text)
         WHERE e.id = t.id AND ${olderIndex('e.')}`,
        [JSON.stringify(engrams.map((e: Engram) => {
          const r = toRow(e)
          // content_hash too: a search-text change alters the text the
          // embedding should be computed from, and the embedding backfill
          // compares this column against the vector's own hash. Left stale,
          // the old vector would keep matching it and never be rebuilt.
          return { id: r.id, tokens: r.tokens, search_text: r.search_text, tokens_version: r.tokens_version, content_hash: r.content_hash }
        }))],
      )
      // Progress, not attempts, is the loop condition. The UPDATE joins on
      // `e.id = t.id` where `t.id` comes from the engram's OWN data, so a row
      // whose `id` column disagrees with `data->>'id'` matches nothing, keeps
      // its stale version, and is selected again by the identical next query —
      // a tight infinite loop holding a pool connection. Bounding on the
      // SELECT alone would not catch it, because that batch stays full.
      if (updated.rowCount === 0) {
        logger.warning(
          `[postgres] token backfill stalled: ${rows.length} row(s) reported stale but none could be `
          + `updated, which means their id column disagrees with data->>'id'. Skipping the backfill; `
          + `the local-scoring fallback keeps results correct.`,
        )
        break
      }
      total += updated.rowCount ?? 0
      if (rows.length < batchSize) break
    }
    if (total > 0) {
      logger.info(`[postgres] re-derived tokens for ${total} engram(s) after a tokenizer change`)
    }
    return total
  }

  /**
   * Start a backfill without blocking the query that noticed the staleness.
   *
   * Fire-and-forget, mirroring the embedding backfill: the caller has already
   * been routed to a correct-but-slower path, so waiting would trade a wrong
   * answer for a slow one twice over. At most one runs per adapter; failures
   * are logged and the latch clears so a later query can retry.
   */
  private kickTokenBackfill(): void {
    // Inside a protected operation the connection belongs to that operation.
    this.afterCommit(() => {
      if (this.tokenBackfill) return
      this.tokenBackfill = this.backfillTokens()
        .then(() => { /* logged inside */ })
        .catch(err => {
          logger.warning(`[postgres] token backfill failed: ${(err as Error).message}`)
        })
        .finally(() => { this.tokenBackfill = null })
    })
  }

  /**
   * Whether any in-scope active row was tokenized by a different tokenizer version.
   * DEGRADES (callers return `undefined`, taking the local path) rather than throwing:
   * a version change stales every row at once, and throwing would take `recall()` down.
   * The local path re-derives tokens, so answers stay correct; a `save()` restores the
   * pushdown. Warned once per adapter, not per query.
   */
  private async tokensAreStale(opts?: StorageFilter): Promise<boolean> {
    const pool = await this.getPool()
    const f = buildFilterClause({ ...(opts ?? {}), status: 'active' })
    const { rows } = await pool.query(
      `SELECT 1 FROM "${this.schema}".engrams ${f.where}
         AND tokens_version IS DISTINCT FROM $${f.params.length + 1} LIMIT 1`,
      [...f.params, SEARCH_INDEX_VERSION],
    )
    if (rows.length === 0) return false
    if (!this.staleTokensWarned) {
      this.staleTokensWarned = true
      logger.warning(
        `[postgres] some active engrams were tokenized by an older tokenizer than the current one `
        + `(v${SEARCH_INDEX_VERSION}); their stored tokens no longer match how query terms are tokenized. `
        + `BM25 is falling back to loading candidates and scoring in core — correct, but slower. `
        + `Re-deriving them in the background; \`plur reindex-tokens\` forces it synchronously.`,
      )
    }
    this.kickTokenBackfill()
    return true
  }

  /**
   * Prefixes of a query token that could legally match a document token under
   * the reverse arm (`qt.startsWith(t)`).
   *
   * Bounded below by {@link MIN_TOKEN_LENGTH} — the shortest token
   * `ftsTokenize` can actually emit — so shorter prefixes are not enumerated as
   * dead work. `qt` itself is included: a token equal to the query is a prefix
   * of it, and that is the exact-match case. The bound is derived from the
   * tokenizer rather than hard-coded, so a change to the token floor cannot
   * silently under-count `df`.
   */
  private static reversePrefixes(qt: string): string[] {
    const out: string[] = []
    for (let n = MIN_TOKEN_LENGTH; n <= qt.length; n++) if (n === qt.length || !isWholeWordOnly(qt.slice(0, n))) out.push(qt.slice(0, n))
    return out
  }

  /**
   * Corpus-wide N and per-term df, counted under exactly `termMatches` from fts.ts:
   *   forward  t.includes(qt)    ->  search_text LIKE '%' || qt || '%'
   *   reverse  qt.startsWith(t)  ->  tokens && ARRAY[<prefixes of qt>]
   * The forward form is exact because query tokens never contain a space.
   * Returns `undefined` rather than an approximation when it cannot answer exactly.
   */
  async corpusStats(queryTokens: string[], opts?: StorageFilter): Promise<CorpusStats | undefined> {
    const pool = await this.getPool()
    if (queryTokens.length === 0) {
      // Still honours `scopes`: an empty token list is "no query terms", not
      // "no restriction". Counting the whole corpus here would report a corpus
      // size the caller is not permitted to see — including for `scopes: []`,
      // which must yield 0.
      const f0 = buildFilterClause({ ...(opts ?? {}), status: 'active' })
      const { rows } = await pool.query(
        `SELECT count(*)::int AS n, COALESCE(AVG(COALESCE(array_length(tokens, 1), 0)), 0)::float8 AS avg_len
         FROM "${this.schema}".engrams ${f0.where}`,
        f0.params,
      )
      return { N: rows[0]?.n ?? 0, df: new Map(), avgDocLength: rows[0]?.avg_len ?? 0 }
    }

    // Refuse when any in-scope active row has NULL tokens (predates the column): it
    // would silently deflate every df. Cheap partial-index probe, scoped by the SAME
    // filter as the statistics. Deliberately NOT cached: the store is shared, and an
    // older writer can add NULL-token rows at any time.
    const staleF = buildFilterClause({ ...(opts ?? {}), status: 'active' })
    const { rows: stale } = await pool.query(
      `SELECT 1 FROM "${this.schema}".engrams ${staleF.where} AND tokens IS NULL LIMIT 1`,
      staleF.params,
    )
    if (stale.length > 0) {
      throw new Error(
        `[postgres] some active engrams have no tokens column populated, so corpus statistics would `
        + `undercount document frequency. Re-save the store (PostgresAdapter.save) to backfill before `
        + `using BM25 pushdown.`,
      )
    }

    // Rows whose tokens were derived by a DIFFERENT tokenizer than the one
    // about to count `tf`. Degrades rather than throwing — see
    // `tokensAreStale`.
    if (await this.tokensAreStale(opts)) return undefined

    // SAME filter as the candidate query, not just `scopes`. Statistics scoped
    // differently from the candidates they describe would describe a wider
    // corpus than the rows being ranked, and every IDF would be quietly wrong.
    const { where, params } = buildFilterClause({ ...(opts ?? {}), status: 'active' })
    const scopeClause = where.replace(/^WHERE /, ' AND ')

    // N and avgdl together: BM25 needs both to be corpus-wide, and computing
    // them in one statement means they cannot describe different row sets.
    // `array_length` on an empty array is NULL, hence the inner COALESCE.
    const { rows: totals } = await pool.query(
      `SELECT count(*)::int AS n, COALESCE(AVG(COALESCE(array_length(tokens, 1), 0)), 0)::float8 AS avg_len
       FROM "${this.schema}".engrams WHERE TRUE${scopeClause}`,
      params,
    )
    const N = totals[0]?.n ?? 0
    const avgDocLength = totals[0]?.avg_len ?? 0

    const df = new Map<string, number>()
    for (const qt of queryTokens) {
      const p = [...params]
      p.push(PostgresAdapter.containsPattern(qt))
      const likeIdx = p.length
      p.push(PostgresAdapter.reversePrefixes(qt))
      const prefixIdx = p.length
      const { rows } = await pool.query(
        `SELECT count(*)::int AS n FROM "${this.schema}".engrams
         WHERE TRUE${scopeClause}
           AND (search_text LIKE $${likeIdx} ESCAPE '\\' OR tokens && $${prefixIdx}::text[])`,
        p,
      )
      df.set(qt, rows[0]?.n ?? 0)
    }
    return { N, df, avgDocLength }
  }

  /**
   * BM25 over Postgres.
   *
   * Narrows in the database when pg_trgm is present, then scores in core with
   * corpus-wide statistics so the narrowing cannot change the ranking — see
   * {@link StorageAdapter.corpusStats}. Falls back to loading the active set
   * and scoring locally when it is not.
   */
  async searchBM25(query: string, opts: { limit: number } & StorageFilter): Promise<Engram[]> {
    return (await this._searchBM25Full(query, opts)).rows
  }

  /**
   * `searchBM25`, plus whether the candidate set was EXHAUSTED.
   *
   * This adapter's trigram prefilter cannot rank, so both paths compute and
   * score the FULL candidate set and slice to `limit` in core. That makes the
   * answer to "is there more?" free here — and core cannot derive it, because
   * `rows.length === limit` is indistinguishable from "more rows exist". Core
   * prefers this when present and breaks out of its widening loop on
   * `exhausted`, instead of re-querying an answer it already has.
   */
  async searchBM25Exhaustive(
    query: string,
    opts: { limit: number } & StorageFilter,
  ): Promise<{ rows: Engram[]; exhausted: boolean }> {
    return await this._searchBM25Full(query, opts)
  }

  private async _searchBM25Full(
    query: string,
    opts: { limit: number } & StorageFilter,
  ): Promise<{ rows: Engram[]; exhausted: boolean }> {
    const queryTokens = ftsTokenize(query)
    if (queryTokens.length === 0) return { rows: [], exhausted: true }

    // Resolve the pool FIRST. `trigramAvailable` is only assigned inside
    // `initSchema`, which `getPool` drives; reading it beforehand on a freshly
    // constructed adapter sees `undefined` and sends the very first query of
    // every process down the fallback path (correct rows, slower plan).
    const pool = await this.getPool()

    // Stale stored tokens make the PUSHDOWN wrong, not merely its statistics:
    // narrowing runs `search_text LIKE`, and a `search_text` from an older
    // tokenizer may lack terms (e.g. Han text), so such an engram never enters
    // the candidate set.
    // Degrading `corpusStats` alone would only fix the ranking of rows that
    // were never selected. The local path re-tokenizes from `data` with the
    // CURRENT tokenizer, so it is immune to whatever happens to be stored.
    if (this.trigramAvailable !== true || await this.tokensAreStale(opts)) {
      const candidates = await this.loadFiltered({ ...opts, status: 'active' })
      return {
        rows: searchEngrams(candidates, query, opts.limit),
        exhausted: candidates.length <= opts.limit,
      }
    }

    // Reuse `buildFilterClause` for status/scope/domain/scopes rather than
    // hand-rolling a second WHERE: two copies of the scope rules can drift, and
    // a drifted copy can drop the authorization filter.
    const { where, params } = buildFilterClause({ ...opts, status: 'active' })
    const scopeClause = where.replace(/^WHERE /, ' AND ')
    const perToken: string[] = []
    for (const qt of queryTokens) {
      params.push(PostgresAdapter.containsPattern(qt))
      const likeIdx = params.length
      params.push(PostgresAdapter.reversePrefixes(qt))
      const prefixIdx = params.length
      perToken.push(`(search_text LIKE $${likeIdx} ESCAPE '\\' OR tokens && $${prefixIdx}::text[])`)
    }

    // Deliberately unbounded by `limit`: the candidate set is every row that
    // could score above zero, because BM25 ranks them and a row cut here can
    // never be recovered. `limit` is applied after scoring, in core.
    const { rows } = await pool.query(
      // ORDER BY id: BM25 ties are broken by `Array.prototype.sort`, which is
      // stable, so without a deterministic SELECT order the tie-break follows
      // PHYSICAL row order — and any ordinary UPDATE moves a tuple in the heap
      // and silently changes the answer. Same corpus, same query, different
      // result depending on write history.
      `SELECT data FROM "${this.schema}".engrams
       WHERE TRUE${scopeClause} AND (${perToken.join(' OR ')})
       ORDER BY id`,
      params,
    )
    // Through `parseRow`, like every other read on this class: it runs
    // `EngramSchemaPassthrough.safeParse`, which fills schema defaults. A row
    // written before a field existed, by a migration, or by a tool that talks
    // to the table directly may lack it, and the scorer would then throw on
    // e.g. an undefined `activation`.
    const candidates = rows.map((r: { data: Engram }) => parseRow(r as { data: any }))
    const stats = await this.corpusStats(queryTokens, opts)
    return {
      rows: searchEngrams(candidates, query, opts.limit, stats),
      exhausted: candidates.length <= opts.limit,
    }
  }

  /**
   * Cosine vector search over active engrams.
   * `SET LOCAL hnsw.ef_search` is load-bearing: pgvector's default 40 caps the scan, and the
   * `status = 'active'` predicate trims further; {@link efSearchFor} covers both.
   * `SET LOCAL` keeps the setting off other queries on the pooled connection.
   */
  async searchVector(
    query: Float32Array,
    limit: number,
    opts?: ScopeRestriction & Pick<StorageFilter, 'scope' | 'visibilityGrants' | 'domain' | 'reader'>,
  ): Promise<VectorSearchHit[]> {
    const pool = await this.getPool()
    const t = this.activeVecType
    const literal = vectorLiteral(query)
    // EVERY restriction (scope, visibilityGrants) goes IN the k-NN predicate, never on
    // returned rows: post-filtering silently returns far fewer than LIMIT.
    // Keep the `opts` parameter — dropping it would silently ignore `scopes`, an
    // authorization filter. `buildFilterClause` is the ONE copy of the scope rules.
    const { where, params } = buildFilterClause({
      status: 'active',
      scopes: opts?.scopes,
      scope: opts?.scope,
      visibilityGrants: opts?.visibilityGrants,
      domain: opts?.domain,
      reader: opts?.reader,
    })
    const vecIdx = params.length + 1
    const limitIdx = params.length + 2
    // Every checkout goes through acquire() so close() can destroy it.
    const client = await this.acquire(pool)
    try {
      if (!this.exclusiveSession.getStore()) await client.query('BEGIN')
      if (this.hnswActive) {
        await client.query(`SET LOCAL hnsw.ef_search = ${this.efSearchForLimit(limit)}`)
      }
      const res = await client.query(
        `SELECT e.data, 1 - (em.embedding <=> $${vecIdx}::${t}) AS score
         FROM "${this.schema}".engram_embeddings em
         JOIN "${this.schema}".engrams e ON e.id = em.engram_id
         ${where}
         ORDER BY em.embedding <=> $${vecIdx}::${t}
         LIMIT $${limitIdx}`,
        [...params, literal, limit],
      )
      if (!this.exclusiveSession.getStore()) await client.query('COMMIT')
      return res.rows.map((r: any) => ({ engram: parseRow(r), score: Number(r.score) }))
    } catch (err) {
      if (!this.exclusiveSession.getStore()) await client.query('ROLLBACK').catch(() => { /* connection already broken */ })
      throw err
    } finally {
      client.release()
    }
  }

  /**
   * Store one embedding.
   *
   * The dim check is a storage-boundary contract: a wrong-shape vector
   * must never be persisted, and the message names the real cause — the active
   * embedder and the store disagree — rather than surfacing pgvector's own
   * error.
   */
  async upsertEmbedding(engramId: string, vector: Float32Array, contentHash?: string): Promise<void> {
    const pool = await this.getPool()
    const expectedDim = this.activeVecDim ?? this.vectorDim
    if (vector.length !== expectedDim) {
      throw new Error(
        `[postgres] Refusing to persist a ${vector.length}-dim embedding for "${engramId}": `
        + `this store's embedding column is ${expectedDim}-dim. `
        + `The active embedder (PLUR_EMBEDDER) and the store must agree.`,
      )
    }
    await pool.query(
      `INSERT INTO "${this.schema}".engram_embeddings (engram_id, embedding, content_hash)
       VALUES ($1, $2::${this.activeVecType}, $3)
       ON CONFLICT (engram_id) DO UPDATE
         SET embedding = EXCLUDED.embedding, content_hash = EXCLUDED.content_hash`,
      [engramId, vectorLiteral(vector), contentHash ?? null],
    )
    // Backfill the ENGRAM row's hash only if NULL: a real write sets it,
    // and overwriting would hide an edit.
    // Two separate statements, NOT one transaction: locking both tables deadlocks (40P01)
    // against the background auto-embed pass. A partial application self-heals — the
    // next pass selects the row via the NULL, missing or mismatch arm.
    if (contentHash !== undefined) {
      await pool.query(
        `UPDATE "${this.schema}".engrams SET content_hash = $2
         WHERE id = $1 AND content_hash IS NULL`,
        [engramId, contentHash],
      )
    }
  }

  /**
   * Active engrams whose embedding is missing (or, with `includeStale`, whose stored
   * hashes are absent or differ), up to `limit`. This is the backfill loop condition;
   * `_autoEmbedPrimaryStore` also refuses to revisit an id within a pass.
   * ONE set-based anti-join on primary keys — never per-id probes (ADR-0005).
   * `ORDER BY e.id` so concurrent passes converge instead of thrashing.
   */
  async listEngramsMissingEmbeddings(limit: number, opts?: { includeStale?: boolean }): Promise<Engram[]> {
    assertPositiveInt(limit, 'limit')
    const pool = await this.getPool()
    // Two STORED hashes, both written in JS by `embeddingContentHash` — the
    // engram row's on every write, the embedding row's by the
    // pass that embedded it. (Hashing the tokenized `search_text` instead
    // would miss stop-word-only edits such as "use X" -> "do not use X".)
    //
    // `e.content_hash IS NULL` is its own arm so a legacy engram row converges:
    // it is selected once, and `upsertEmbedding` then backfills the engram
    // row's hash, after which the two agree.
    const staleArm = opts?.includeStale
      ? `OR e.content_hash IS NULL
         OR em.content_hash IS DISTINCT FROM e.content_hash`
      : ''
    const res = await pool.query(
      `SELECT e.data FROM "${this.schema}".engrams e
       LEFT JOIN "${this.schema}".engram_embeddings em ON em.engram_id = e.id
       WHERE e.status = 'active'
         AND (em.engram_id IS NULL ${staleArm})
       ORDER BY e.id
       LIMIT $1`,
      [limit],
    )
    return res.rows.map((r: any) => parseRow(r))
  }

  // ------------------------------------------------------------- diagnostics

  /** True when `engramId` already has an embedding. */
  async hasEmbedding(engramId: string): Promise<boolean> {
    const pool = await this.getPool()
    const res = await pool.query(
      `SELECT 1 FROM "${this.schema}".engram_embeddings WHERE engram_id = $1 LIMIT 1`, [engramId],
    )
    return res.rows.length > 0
  }

  /** Rows in `engram_embeddings`. */
  async countEmbeddings(): Promise<number> {
    const pool = await this.getPool()
    const res = await pool.query(`SELECT COUNT(*)::int AS c FROM "${this.schema}".engram_embeddings`)
    return Number(res.rows[0].c)
  }

  /** Actual element type of the embedding column. */
  async getVectorColumnType(): Promise<'vector' | 'halfvec' | null> {
    await this.getPool()
    const info = await this.readEmbeddingColumnInfo()
    return info?.type ?? null
  }

  /** Actual dim of the embedding column. */
  async getVectorColumnDim(): Promise<number | null> {
    await this.getPool()
    const info = await this.readEmbeddingColumnInfo()
    return info?.dim ?? null
  }

  /**
   * Drop this adapter's schema. Test/teardown helper — destructive by design,
   * and scoped to the schema the adapter owns so it cannot take out a
   * neighbouring deployment sharing the database.
   */
  async dropSchema(): Promise<void> {
    if (this.closed) throw new Error('[postgres] adapter is closed')
    if (!this.pool) {
      // Open a pool without running initSchema — dropping does not need it.
      const pg = await loadPg()
      const Pool = pg.Pool ?? pg.default?.Pool
      this.pool = new Pool({ connectionString: this.connectionString, max: 1 })
    }
    const drop = () => this.pool!.query(`DROP SCHEMA IF EXISTS "${this.schema}" CASCADE`)
    // A query another connection is still finishing can deadlock with the drop
    // (40P01). Postgres ends one of the two, so a second try goes through.
    await drop().catch((err: { code?: string }) => { if (err?.code !== '40P01') throw err; return drop() })
    this.initPromise = null
  }
}

/**
 * Filter → SQL WHERE clause, copied from `PGLiteAdapter.buildFilterClause` so the two
 * backends cannot diverge. The scope rules with teeth:
 *   (1) personal-family pass-through — ALL non-shared scopes, not just `global`.
 *   (2) segment-aware membership — exact scope or a descendant on a real `:` / `/`
 *       delimiter, never a mere string-prefix sibling.
 * The two copies must move together; the cross-adapter parity test enforces that.
 */
export function buildFilterClause(filter: StorageFilter): { where: string; params: any[] } {
  const conditions: string[] = []
  const params: any[] = []
  let i = 1
  if (filter.status) {
    conditions.push(`status = $${i++}`)
    params.push(filter.status)
  }
  if (filter.scopes !== undefined) {
    // Permitted-scope allow-list — the AUTHORIZATION filter, distinct
    // from `filter.scope` below, which is a visibility filter with hierarchy
    // expansion and personal-family pass-through. This one is exact membership
    // and expands nothing: the caller has already resolved an identity to a
    // complete set of permitted scopes.
    //
    // The guard is `!== undefined`, NOT truthiness. An empty array is a
    // MEANINGFUL value — a principal with zero permitted scopes must see zero
    // engrams — and `scope = ANY('{}')` is false for every row, which is
    // exactly right. Testing `if (filter.scopes)` would let `[]` fall through
    // to no clause at all and return the whole corpus — a privilege escalation.
    conditions.push(`scope = ANY($${i++}::text[])`)
    params.push(filter.scopes)
  }
  if (filter.scope) {
    // Mounted-scope visibility grants: one segment-aware containment
    // triple per granted scope, appended to the visibility OR — identical to
    // the PGLite copy above and the SQLite/in-memory arms; keep all four in
    // lockstep. VISIBILITY ONLY: the `scopes` authorization clause is never
    // widened by grants. The personal-family arm case-folds the prefix like
    // isSharedScope; the containment arms compare exactly like isScopeWithin.
    let clause =
      `((NOT (lower(scope) LIKE 'group:%' OR lower(scope) LIKE 'project:%' OR lower(scope) LIKE 'space:%' OR lower(scope) LIKE 'team:%' OR lower(scope) LIKE 'org:%' OR lower(scope) = 'public' OR lower(scope) LIKE 'public:%' OR lower(scope) LIKE 'public/%'))`
      + ` OR scope = $${i++} OR scope LIKE $${i++} || ':%' ESCAPE '\\' OR scope LIKE $${i++} || '/%' ESCAPE '\\'`
    // The caller's scope is escaped: an unescaped `%` here matches across
    // unrelated namespaces, defeating the segment-aware containment guard
    // this clause exists to implement.
    params.push(filter.scope, escapeLikePattern(filter.scope), escapeLikePattern(filter.scope))
    for (const g of filter.visibilityGrants ?? []) {
      clause += ` OR scope = $${i++} OR scope LIKE $${i++} || ':%' ESCAPE '\\' OR scope LIKE $${i++} || '/%' ESCAPE '\\'`
      params.push(g, escapeLikePattern(g), escapeLikePattern(g))
    }
    conditions.push(clause + ')')
  }
  if (filter.domain) {
    conditions.push(`domain LIKE $${i++} || '%' ESCAPE '\\'`)
    // Same reason as scope: an unescaped `{ domain: '%' }` matches every domain.
    params.push(escapeLikePattern(filter.domain))
  }
  if (filter.reader) {
    // The serving rule's reader gate (serve-rule.ts), in SQL. `data` is the row as stored.
    conditions.push(
      `(data->'readers' IS NULL OR data->'readers'->>'mode' = 'scope'`
      + ` OR (data->'readers'->>'mode' = 'author' AND data->'attribution'->>'asserted_by' = $${i}::text)`
      + ` OR (data->'readers'->>'mode' = 'named' AND (data->'readers'->'principals' @> to_jsonb($${i++}::text) OR data->'readers'->'roles' ?| $${i++}::text[])))`)
    params.push(filter.reader.principal, filter.reader.roles)
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
  return { where, params }
}

/**
 * Rows an older version derived for search. A newer version's rows are left
 * as they are: two versions that each took the other's rows for stale would
 * rewrite them back and forth. The stale check still sees both, and scores
 * in core meanwhile.
 */
const olderIndex = (col = ''): string => `(${col}tokens_version IS NULL OR ${col}tokens_version < ${SEARCH_INDEX_VERSION})`

/**
 * Turn a stored row into an `Engram` via `EngramSchemaPassthrough.safeParse`, so rows
 * lacking fields (older versions, direct table writes) get the same defaults as the
 * YAML path, and unknown fields are kept. JSONB may arrive parsed or as a string.
 * An unparseable row is returned as-is rather than silently dropped.
 */
function parseRow(row: { data: any }): Engram {
  const raw = typeof row.data === 'string' ? JSON.parse(row.data) : row.data
  // Same field-compat rules as every other loader (e.g. renamed fields such as
  // reference_count -> write_count, which gates retirement).
  const parsed = EngramSchemaPassthrough.safeParse(normalizeEngramInput(raw))
  return parsed.success ? (parsed.data as Engram) : (raw as Engram)
}

function toRow(e: Engram): Record<string, unknown> {
  // Tokens are computed HERE, in TypeScript, with the same `ftsTokenize` the
  // scorer uses — not by a Postgres text-search configuration.
  //
  // That is what lets the pushdown claim exactness. `corpusStats`
  // has to count `df` under precisely the rule `ftsScore` counts `tf` under; a
  // SQL-side tokenizer would be a second implementation of stop-words, the
  // length floor, and the non-word split, free to drift from this one with
  // nothing to report the drift. Deriving the tokens once, on write, makes the
  // two impossible to disagree.
  const tokens = ftsTokenize(engramSearchText(e))
  return {
    id: e.id,
    status: e.status,
    scope: e.scope,
    domain: e.domain ?? null,
    last_accessed: e.activation?.last_accessed ?? null,
    data: e,
    tokens,
    // Joined form for the trigram index. `t.includes(qt)` at token level is
    // equivalent to a substring test over this string because query tokens
    // never contain the separator — `ftsTokenize` splits on it.
    search_text: tokens.join(' '),
    // Which tokenizer produced the two fields above. Stamped by the
    // writer for the same reason `content_hash` is: the row records what was
    // actually done to it, so a later reader can tell whether it still agrees
    // with the tokenizer now in force instead of assuming it must.
    // Tokenizer AND search-text composition, see SEARCH_INDEX_VERSION.
    tokens_version: SEARCH_INDEX_VERSION,
    // Derived once, on write, from the RAW search text — the same string the
    // embedder is given. This is the authority the embedding table is compared
    // against.
    content_hash: embeddingContentHash(e),
  }
}

/** pgvector text format: `[0.1,0.2,0.3]`. NaN/Infinity are not accepted by pgvector. */
function vectorLiteral(v: Float32Array): string {
  const parts: string[] = []
  for (let i = 0; i < v.length; i++) {
    const n = v[i]
    parts.push(Number.isFinite(n) ? String(n) : '0')
  }
  return '[' + parts.join(',') + ']'
}
