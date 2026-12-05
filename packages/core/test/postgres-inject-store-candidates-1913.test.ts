/**
 * #1913 on a real Postgres primary store: `loadPinned` applies the same filter
 * as `loadFiltered` plus `pinned = true`, and injection takes its candidates
 * from the store's own searches without a whole-store read (`load`,
 * `loadCached`, `loadFiltered`). Runs when PLUR_TEST_POSTGRES_URL is set.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur } from '../src/index.js'
import { PostgresAdapter } from '../src/storage-postgres.js'
import { _setCachedEmbedder, resetEmbedder, setEmbeddingsEnabled } from '../src/embeddings.js'

const PG_URL = process.env.PLUR_TEST_POSTGRES_URL
const SCHEMA = 'plur_inject_store_1913'
const TIMEOUT = 120_000
/** The adapter's default vector column width (bge-small). */
const DIM = 384

function stubVec(text: string): Float32Array {
  const v = new Float32Array(DIM)
  for (const t of text.toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length >= 3)) {
    let h = 2166136261
    for (let i = 0; i < t.length; i++) h = Math.imul(h ^ t.charCodeAt(i), 16777619)
    v[Math.abs(h) % DIM] += 1
  }
  const n = Math.hypot(...v)
  if (n === 0) { v[0] = 1; return v }
  return v.map(x => x / n)
}

describe.skipIf(!PG_URL)('injection on a Postgres primary store (#1913)', () => {
  let adapter: PostgresAdapter
  let plur: Plur
  let dir: string
  const ids: Record<string, string> = {}

  beforeAll(async () => {
    process.env.PLUR_INTENT_ROUTING = 'off'
    setEmbeddingsEnabled(true)
    _setCachedEmbedder({ name: 'bge-small-en-v1.5', dim: DIM, modelId: 'stub-1913', embed: async t => stubVec(t), embedBatch: async ts => ts.map(stubVec) })
    dir = mkdtempSync(join(tmpdir(), 'plur-pg-1913-'))
    adapter = new PostgresAdapter({ connectionString: PG_URL!, schema: SCHEMA, vectorIndex: 'exact' })
    await adapter.save([])
    plur = new Plur({ path: dir, store: adapter, autoDiscover: false })
    await plur.ready()
    ids.keyword = (await plur.learn('Rotate the staging database password every quarter', { scope: 'global' })).id
    ids.pinned = (await plur.learn('Always answer in British English spelling', { scope: 'global', pinned: true })).id
    ids.scopedPin = (await plur.learn('Project alpha releases on Thursdays', { scope: 'project:alpha', pinned: true })).id
    ids.filler = (await plur.learn('The office kitchen closes at six', { scope: 'global' })).id
    await plur.waitForIndex()
  }, TIMEOUT)

  afterAll(async () => {
    delete process.env.PLUR_INTENT_ROUTING
    resetEmbedder()
    await adapter?.dropSchema().catch(() => { /* best effort */ })
    await adapter?.close().catch(() => { /* best effort */ })
    if (dir) rmSync(dir, { recursive: true, force: true })
  }, TIMEOUT)

  it('loadPinned returns only pinned rows, under the same scope filters as loadFiltered', async () => {
    const all = await adapter.loadPinned({ status: 'active' })
    expect(all.map(e => e.id).sort()).toEqual([ids.pinned, ids.scopedPin].sort())
    const allowed = await adapter.loadPinned({ status: 'active', scopes: ['global'] })
    expect(allowed.map(e => e.id)).toEqual([ids.pinned])
    expect(await adapter.loadPinned({ status: 'active', scopes: [] })).toEqual([])
    const visible = await adapter.loadPinned({ status: 'active', scope: 'project:beta' })
    expect(visible.map(e => e.id)).toEqual([ids.pinned])
  }, TIMEOUT)

  it('inject and injectHybrid read no row in full and deliver the found and the pinned rows', async () => {
    const calls: string[] = []
    const a = adapter as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>
    const saved = { load: a.load, loadCached: a.loadCached, loadFiltered: a.loadFiltered }
    for (const name of Object.keys(saved) as Array<keyof typeof saved>) {
      const real = saved[name].bind(adapter)
      a[name] = async (...args: unknown[]) => { calls.push(name); return await real(...args) }
    }
    try {
      for (const r of [await plur.inject('rotate the staging database password'), await plur.injectHybrid('rotate the staging database password')]) {
        expect(r.injected_ids).toContain(ids.keyword)
        expect(r.injected_ids).toContain(ids.pinned)
      }
      expect(calls).toEqual([])
    } finally {
      Object.assign(a, saved)
    }
  }, TIMEOUT)
})
