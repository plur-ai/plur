/** A backfill re-derives rows of an older search index only (#1936). */
import { describe, expect, it } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { SEARCH_INDEX_VERSION } from '../src/fts.js'
import { PostgresAdapter } from '../src/storage-postgres.js'

const adapter = () => new PostgresAdapter({ connectionString: 'postgres://u@127.0.0.1:1/none', schema: 'public' })

describe('token backfill', () => {
  it('leaves a row a newer version wrote as it is', async () => {
    const db = new PGlite()
    await db.exec('CREATE TABLE engrams (id text, data jsonb, tokens text[], search_text text, tokens_version int, content_hash text)')
    for (const [id, v] of [['old', 4], ['none', null], ['new', SEARCH_INDEX_VERSION + 1000]]) {
      await db.query('INSERT INTO engrams VALUES ($1,$2,$3,$4,$5,$6)', [id, JSON.stringify({ id, statement: 'hello there', type: 'behavioral', scope: 'global', status: 'active' }), ['x'], 'x', v, 'x'])
    }
    const a = adapter()
    ;(a as any).getPool = async () => ({ query: async (q: string, p: unknown[]) => { const r = await db.query(q, p as never[]); return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length } } })
    expect(await a.backfillTokens()).toBe(2)
    const rows = (await db.query<{ id: string; tokens_version: number; search_text: string }>('SELECT id, tokens_version, search_text FROM engrams ORDER BY id')).rows
    expect(rows.map(r => [r.id, r.tokens_version])).toEqual([['new', SEARCH_INDEX_VERSION + 1000], ['none', SEARCH_INDEX_VERSION], ['old', SEARCH_INDEX_VERSION]])
    expect(rows[0].search_text).toBe('x')
    await db.close()
  })
})
