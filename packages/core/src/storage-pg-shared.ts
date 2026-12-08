import type { Engram } from './schemas/engram.js'
import { EngramSchemaPassthrough } from './schemas/engram.js'
import { normalizeEngramInput } from './normalize-engram.js'
import { escapeLikePattern, type StorageFilter } from './storage-adapter.js'

/**
 * Shared Postgres / PGLite SQL helpers so the two backends cannot diverge on
 * filter pushdown, JSONB row normalisation, or embedding-column introspection.
 */

/**
 * Build a parameterised SQL `WHERE` clause from a {@link StorageFilter}.
 *
 * `opts.alias` qualifies every column (e.g. `e.status` in vector joins);
 * `opts.startIndex` is the first free `$N` placeholder so the clause can be
 * spliced into a query that already bound `$1` (such as a query vector).
 *
 * Scope rules:
 *  (1) `filter.scopes` is the AUTHORIZATION allow-list (exact membership;
 *      `[]` matches zero rows via `= ANY('{}'::text[])`).
 *  (2) `filter.scope` is the read-side VISIBILITY filter: personal-family
 *      pass-through, segment-aware containment (`:` / `/`), and visibility
 *      grants. SQL twin of `makeVisibilityPredicate` in `scope-util.ts`.
 *  (3) `filter.reader` applies the serving rule's reader gate in SQL.
 */
export function buildPgFilterClause(
  filter: StorageFilter,
  opts?: { alias?: string; startIndex?: number },
): { where: string; params: any[]; nextIndex: number } {
  const col = opts?.alias ? `${opts.alias}.` : ''
  const conditions: string[] = []
  const params: any[] = []
  let i = opts?.startIndex ?? 1
  if (filter.status) {
    conditions.push(`${col}status = $${i++}`)
    params.push(filter.status)
  }
  if (filter.scopes !== undefined) {
    // Permitted-scope allow-list — exact membership, no hierarchy expansion or
    // personal-family pass-through. Guard is `!== undefined`, never truthiness,
    // so an empty `[]` matches zero rows rather than falling through.
    conditions.push(`${col}scope = ANY($${i++}::text[])`)
    params.push(filter.scopes)
  }
  if (filter.scope) {
    // Scope filter never admits a string-prefix sibling, and mounted grants never widen permitted scopes.
    let clause =
      `((NOT (lower(${col}scope) LIKE 'group:%' OR lower(${col}scope) LIKE 'project:%' OR lower(${col}scope) LIKE 'space:%' OR lower(${col}scope) LIKE 'team:%' OR lower(${col}scope) LIKE 'org:%' OR lower(${col}scope) = 'public' OR lower(${col}scope) LIKE 'public:%' OR lower(${col}scope) LIKE 'public/%'))`
      + ` OR ${col}scope = $${i++} OR ${col}scope LIKE $${i++} || ':%' ESCAPE '\\' OR ${col}scope LIKE $${i++} || '/%' ESCAPE '\\'`
    params.push(filter.scope, escapeLikePattern(filter.scope), escapeLikePattern(filter.scope))
    for (const g of filter.visibilityGrants ?? []) {
      clause += ` OR ${col}scope = $${i++} OR ${col}scope LIKE $${i++} || ':%' ESCAPE '\\' OR ${col}scope LIKE $${i++} || '/%' ESCAPE '\\'`
      params.push(g, escapeLikePattern(g), escapeLikePattern(g))
    }
    conditions.push(clause + ')')
  }
  if (filter.domain) {
    conditions.push(`${col}domain LIKE $${i++} || '%' ESCAPE '\\'`)
    params.push(escapeLikePattern(filter.domain))
  }
  if (filter.reader) {
    // The serving rule's reader gate (serve-rule.ts), in SQL. `data` is the row as stored.
    conditions.push(
      `(${col}data->'readers' IS NULL OR ${col}data->'readers'->>'mode' = 'scope'`
      + ` OR (${col}data->'readers'->>'mode' = 'author' AND ${col}data->'attribution'->>'asserted_by' = $${i}::text)`
      + ` OR (${col}data->'readers'->>'mode' = 'named' AND (${col}data->'readers'->'principals' @> to_jsonb($${i++}::text) OR ${col}data->'readers'->'roles' ?| $${i++}::text[])))`)
    params.push(filter.reader.principal, filter.reader.roles)
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
  return { where, params, nextIndex: i }
}

/**
 * Turn a stored `data` JSONB row into an `Engram` via
 * `EngramSchemaPassthrough.safeParse`, applying the same field-compat rules as
 * the YAML loader while keeping unknown fields. An unparseable row is returned
 * as stored, never silently dropped.
 */
export function parsePgEngramRow(row: { data: any }): Engram {
  const raw = typeof row.data === 'string' ? JSON.parse(row.data) : row.data
  const parsed = EngramSchemaPassthrough.safeParse(normalizeEngramInput(raw))
  return parsed.success ? (parsed.data as Engram) : (raw as Engram)
}

/**
 * Read the actual pgvector column type (`vector` | `halfvec`) and dimension of
 * `engram_embeddings.embedding` from the Postgres catalog. Pass `schema` when
 * querying a named schema (Postgres); omit for PGLite's default schema.
 */
export async function readPgEmbeddingColumnInfo(
  q: { query: (sql: string, params?: any[]) => Promise<{ rows: any[] }> },
  schema?: string,
): Promise<{ type: 'vector' | 'halfvec'; dim: number } | null> {
  const res = schema !== undefined
    ? await q.query(
        `SELECT format_type(a.atttypid, a.atttypmod) AS t
         FROM pg_attribute a
         JOIN pg_class c ON c.oid = a.attrelid
         JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = $1 AND c.relname = 'engram_embeddings'
           AND a.attname = 'embedding' AND a.attnum > 0`,
        [schema],
      )
    : await q.query(
        `SELECT format_type(a.atttypid, a.atttypmod) AS t
         FROM pg_attribute a
         JOIN pg_class c ON c.oid = a.attrelid
         WHERE c.relname = 'engram_embeddings' AND a.attname = 'embedding' AND a.attnum > 0`,
      )
  if (res.rows.length === 0) return null
  const m = String(res.rows[0].t).match(/^(vector|halfvec)\((\d+)\)$/i)
  if (!m) return null
  return { type: m[1].toLowerCase() as 'vector' | 'halfvec', dim: Number(m[2]) }
}
