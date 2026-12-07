// The same eval, once per storage backend.
//
// Every eval used the plain YAML store (helpers/store.ts, `backend: yaml`),
// while a store past about 5,000 memories runs on the SQLite index and an
// operator can opt into PGLite. A promise proven on YAML only is proven for
// the small store only. `describeEachBackend` runs one suite per embedded
// backend, each store opened the way the product selects a backend: a
// `backend:` line in config.yaml (never PLUR_BACKEND, never a constructor
// argument, never 5,000 seeded rows).
//
//   describeEachBackend('REC-4 a forgotten memory never comes back', ({ backend, open }) => {
//     it('keyword search', async () => {
//       const s = await open({ embedder: 'off' })
//       ...
//       await s.close()
//     })
//   })
//
// `tempStore` is unchanged and still means YAML; this file only calls it.
// YAML stays the source of truth on every backend here, so `engrams.yaml`
// exists on all three. What differs is the index beside it, and `indexFacts`
// reads that index from outside the engine, so an eval can assert as a
// precondition that the run really used the backend it names.
//
// Not included: `postgres` (a server, not an embedded backend).
import { existsSync, readdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { describe } from 'vitest'
import { tempStore, type EmbedderMode, type TempStore } from './store.js'

export type EvalBackend = 'yaml' | 'sqlite' | 'pglite'

/** The embedded backends an eval can run on, cheapest first. PGLite boots Postgres in WASM (about 3 s per store). */
export const EVAL_BACKENDS: readonly EvalBackend[] = ['yaml', 'sqlite', 'pglite']

export interface BackendStore extends TempStore {
  backend: EvalBackend
  /** Wait for background index work, detach, and delete the store. Use this instead of `cleanup()`. */
  close(): Promise<void>
}

export interface BackendStoreOptions {
  embedder?: EmbedderMode
  /** Extra config.yaml lines (stores, embeddings, ...). A `backend:` line here is refused. */
  config?: string
}

/** A fresh store on `backend`, selected by `backend:` in config.yaml as a user's install does. */
export async function backendStore(backend: EvalBackend, opts: BackendStoreOptions = {}): Promise<BackendStore> {
  const extra = opts.config ?? ''
  if (/^backend:/m.test(extra)) {
    throw new Error('backendStore: the extra config already has a "backend:" line; pass the backend as the first argument')
  }
  // PLUR_BACKEND beats config.yaml, and setup.ts does not clear it: an
  // operator's value would silently run every backend on one engine.
  delete process.env.PLUR_BACKEND
  const s = await tempStore({ embedder: opts.embedder, config: `backend: ${backend}\n${extra}` })
  const tier = s.plur.backendSelection().tier
  if (tier !== backend) {
    s.cleanup()
    throw new Error(`backendStore: config.yaml says "backend: ${backend}" but PLUR selected "${tier}"`)
  }
  return {
    ...s,
    backend,
    async close() {
      await s.plur.waitForIndex().catch(() => undefined)
      await closeIndexes(s.plur)
      s.plur.close()
      s.cleanup()
    },
  }
}

/** Release the index handles so the temp dir can be deleted (SQLite keeps a WAL open, PGLite a WASM instance). */
async function closeIndexes(plur: unknown): Promise<void> {
  const p = plur as { indexedStorage?: { close?: () => void } | null; pgliteAdapter?: { close?: () => Promise<void> | void } | null }
  try { p.indexedStorage?.close?.() } catch { /* already closed */ }
  try { await p.pgliteAdapter?.close?.() } catch { /* already closed */ }
}

export interface BackendContext {
  backend: EvalBackend
  /** Open a fresh store on this backend. The caller closes it (`await s.close()`). */
  open(opts?: BackendStoreOptions): Promise<BackendStore>
}

/**
 * Run `fn` once per backend, each in its own `describe` named
 * `<name> [backend: <backend>]`. `only` narrows the list for a promise that is
 * about one backend; leaving a backend out is a decision to state in the eval.
 */
export function describeEachBackend(
  name: string,
  fn: (ctx: BackendContext) => void,
  opts: { only?: readonly EvalBackend[] } = {},
): void {
  for (const backend of opts.only ?? EVAL_BACKENDS) {
    describe(`${name} [backend: ${backend}]`, () => {
      fn({ backend, open: o => backendStore(backend, o) })
    })
  }
}

export interface IndexFacts {
  /** `engrams.yaml` exists (true on every backend: YAML is the source of truth). */
  yaml: boolean
  /** Ids in the SQLite index file `engrams.db`, read with a separate connection; null when there is no index file. */
  sqliteIds: string[] | null
  /** Whether the PGLite data directory `store.pglite` exists and has files. */
  pgliteFiles: boolean
}

/**
 * What is on disk beside the YAML file, read from OUTSIDE the engine. On the
 * SQLite backend the index is written on the first read that goes through it
 * (search, list), so call this after one.
 */
export function indexFacts(dir: string): IndexFacts {
  const db = join(dir, 'engrams.db')
  let sqliteIds: string[] | null = null
  if (existsSync(db)) {
    const conn = openSqlite(db, { readonly: true })
    try {
      const hasTable = conn.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='engrams'").get()
      sqliteIds = hasTable ? (conn.prepare('SELECT id FROM engrams ORDER BY id').all() as Array<{ id: string }>).map(r => r.id) : []
    } finally { conn.close() }
  }
  const pg = join(dir, 'store.pglite')
  return {
    yaml: existsSync(join(dir, 'engrams.yaml')),
    sqliteIds,
    pgliteFiles: existsSync(pg) && readdirSync(pg).length > 0,
  }
}

/**
 * Change one row in the SQLite index file directly, behind the engine's back.
 * An eval uses it to prove a read came from the index: a statement changed
 * here and nowhere else can only be seen by a read that used the index.
 */
export function rewriteSqliteIndexRow(dir: string, id: string, change: (row: Record<string, unknown>) => Record<string, unknown>): void {
  const conn = openSqlite(join(dir, 'engrams.db'), { readonly: false })
  try {
    const got = conn.prepare('SELECT data FROM engrams WHERE id = ?').get(id) as { data: string } | undefined
    if (!got) throw new Error(`rewriteSqliteIndexRow: the SQLite index has no row with id ${id}`)
    conn.prepare('UPDATE engrams SET data = ? WHERE id = ?').run(JSON.stringify(change(JSON.parse(got.data))), id)
  } finally { conn.close() }
}

interface SqliteConn {
  prepare(sql: string): { get(...a: unknown[]): unknown; all(...a: unknown[]): unknown[]; run(...a: unknown[]): unknown }
  close(): void
}

// better-sqlite3 is a dependency of packages/core only; the eval folder cannot
// resolve it by bare name, so it is resolved from there.
function openSqlite(file: string, o: { readonly: boolean }): SqliteConn {
  const require = createRequire(join(__dirname, '..', '..', 'packages', 'core', 'package.json'))
  let Database: new (f: string, o: { readonly: boolean; fileMustExist: boolean }) => SqliteConn
  try { Database = require('better-sqlite3') } catch (err) {
    throw new Error(`cannot read the SQLite index: better-sqlite3 did not load from packages/core (run "pnpm install"): ${(err as Error).message}`)
  }
  return new Database(file, { readonly: o.readonly, fileMustExist: true })
}
