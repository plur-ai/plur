/**
 * #1916: the primary-store contract as a reusable test kit. A deployment runs
 * `runPrimaryStoreContract` against its own store; core's built-in stores run
 * it here, and deliberately broken fakes fail it with the rule named.
 */
import { describe, it, expect } from 'vitest'
import { mkdtempSync, rmSync, readFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { checkPrimaryStoreContract, runPrimaryStoreContract, type ContractSubject } from '../src/testing/index.js'
import { MemoryPrimaryStore } from '../src/store/memory-primary-store.js'
import { YamlPrimaryStore } from '../src/store/yaml-primary-store.js'
import { PGLiteAdapter } from '../src/storage-pglite.js'
import { PostgresAdapter } from '../src/storage-postgres.js'
import type { StorageAdapter } from '../src/storage-adapter.js'
import type { Engram } from '../src/schemas/engram.js'

const PG_URL = process.env.PLUR_TEST_POSTGRES_URL
const SLOW = 120_000

function tmp(): { dir: string; done: () => Promise<void> } {
  const dir = mkdtempSync(join(tmpdir(), 'plur-contract-'))
  return { dir, done: async () => rmSync(dir, { recursive: true, force: true }) }
}

describe('core built-in stores pass the primary-store contract', () => {
  it('MemoryPrimaryStore', async () => {
    const report = await runPrimaryStoreContract(async () => ({ store: new MemoryPrimaryStore() }))
    expect(report.failed).toEqual([])
    expect(report.results.filter(r => r.status === 'pass').length).toBeGreaterThan(5)
  })

  it('YamlPrimaryStore', async () => {
    const report = await runPrimaryStoreContract(async () => {
      const t = tmp()
      return { store: new YamlPrimaryStore(join(t.dir, 'engrams.yaml')), cleanup: t.done }
    })
    expect(report.failed).toEqual([])
  })

  it('YamlPrimaryStore with a PGLite query index', async () => {
    const report = await runPrimaryStoreContract(async () => {
      const t = tmp()
      const yamlPath = join(t.dir, 'engrams.yaml')
      const query = new PGLiteAdapter(yamlPath, join(t.dir, 'index.pglite'), { vectorDim: 8 })
      return { store: new YamlPrimaryStore(yamlPath), query, vectorDim: 8, cleanup: async () => { await query.close(); await t.done() } }
    })
    expect(report.failed).toEqual([])
    expect(report.results.some(r => r.rule.startsWith('searchVector') && r.status === 'pass')).toBe(true)
  }, SLOW)

  it.skipIf(!PG_URL)('PostgresAdapter as store and query adapter', async () => {
    let n = 0
    const report = await runPrimaryStoreContract(async () => {
      const pg = new PostgresAdapter({ connectionString: PG_URL!, schema: `plur_contract_kit_${process.pid}_${n++}`, vectorDim: 8, vectorIndex: 'exact' })
      return { store: pg, query: pg, vectorDim: 8, cleanup: async () => { await pg.dropSchema(); await pg.close() } }
    })
    expect(report.failed).toEqual([])
  }, SLOW)
})

/** A query adapter over a memory store, with one rule deliberately broken. */
function fakeQuery(store: MemoryPrimaryStore, broken: 'ignores-scopes' | 'empty-scopes-means-all' | 'none'): StorageAdapter {
  const pass = (e: Engram, f: { scopes?: string[]; domain?: string; status?: string }) => {
    if (broken !== 'ignores-scopes' && f.scopes !== undefined) {
      if (f.scopes.length === 0) { if (broken !== 'empty-scopes-means-all') return false }
      else if (!f.scopes.includes(e.scope)) return false
    }
    if (f.domain && !(e.domain ?? '').startsWith(f.domain)) return false
    if (f.status && e.status !== f.status) return false
    return true
  }
  return {
    role: 'primary',
    vectorIndex: { kind: 'exact', exact: true, recallTarget: null, format: 'float32', params: {} },
    async loadFiltered(f) { return (await store.load()).filter(e => pass(e, f)) },
    async count() { return (await store.load()).length },
    async searchBM25(q, opts) {
      const words = q.toLowerCase().split(/\s+/)
      return (await store.load()).filter(e => pass(e, opts) && words.some(w => e.statement.toLowerCase().includes(w)))
        .sort((a, b) => a.id.localeCompare(b.id)).slice(0, opts.limit)
    },
    async searchVector() { return [] },
    async upsertEmbedding() {},
    async close() {},
  }
}

describe('a broken store fails the kit with the rule named', () => {
  it('a query adapter that ignores the permitted scopes', async () => {
    const report = await checkPrimaryStoreContract(async () => {
      const store = new MemoryPrimaryStore()
      return { store, query: fakeQuery(store, 'ignores-scopes') }
    })
    expect(report.failed.map(f => f.rule)).toContain('searchBM25 returns only rows in the permitted scopes')
    await expect(runPrimaryStoreContract(async () => {
      const store = new MemoryPrimaryStore()
      return { store, query: fakeQuery(store, 'ignores-scopes') }
    })).rejects.toThrow(/searchBM25 returns only rows in the permitted scopes/)
  })

  it('a query adapter that treats an empty scope list as unrestricted', async () => {
    const report = await checkPrimaryStoreContract(async () => {
      const store = new MemoryPrimaryStore()
      return { store, query: fakeQuery(store, 'empty-scopes-means-all') }
    })
    expect(report.failed.map(f => f.rule)).toContain('searchBM25 with an empty scope list returns nothing')
    expect(report.failed.map(f => f.rule)).not.toContain('searchBM25 returns only rows in the permitted scopes')
  })

  it('a store with no append/updateMany that does not declare refusesUnreadable', async () => {
    const report = await checkPrimaryStoreContract(async () => {
      const inner = new MemoryPrimaryStore()
      const store: ContractSubject['store'] = {
        kind: 'memory', location: null,
        load: () => inner.load(), loadCached: () => inner.loadCached(), save: (e) => inner.save(e), invalidate: () => inner.invalidate(),
      }
      return { store }
    })
    expect(report.failed.map(f => f.rule)).toContain('declares refusesUnreadable, or implements append and updateMany')
  })

  it('updateMany that deletes the rows it was not given', async () => {
    const report = await checkPrimaryStoreContract(async () => {
      const store = new MemoryPrimaryStore()
      store.updateMany = async (engrams: Engram[]) => { await store.save(engrams) }
      return { store }
    })
    expect(report.failed.map(f => f.rule)).toContain('updateMany changes only the rows it is given')
  })
})

describe('the report names what each missing optional method costs', () => {
  it('a YAML store reports the core paths that fall back to a whole-corpus read', async () => {
    const report = await checkPrimaryStoreContract(async () => {
      const t = tmp()
      return { store: new YamlPrimaryStore(join(t.dir, 'engrams.yaml')), cleanup: t.done }
    })
    const missing = new Map(report.capabilities.missing.map(m => [m.method, m.fallback]))
    expect(missing.get('loadByIds')).toMatch(/whole corpus/)
    expect(missing.get('findActiveByContentHash')).toMatch(/learn/)
    expect(report.capabilities.present).not.toContain('loadByIds')
  })

  it('MemoryPrimaryStore lists its optional methods as present', async () => {
    const report = await checkPrimaryStoreContract(async () => ({ store: new MemoryPrimaryStore() }))
    for (const m of ['append', 'updateMany', 'loadByIds']) expect(report.capabilities.present).toContain(m)
  })
})

describe('published as @plur-ai/core/testing', () => {
  it('package.json exports ./testing and the build has the entry', () => {
    const pkg = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8'))
    expect(pkg.exports['./testing']).toEqual({ types: './dist/testing/index.d.ts', import: './dist/testing/index.js' })
    expect(readFileSync(join(__dirname, '..', 'tsup.config.ts'), 'utf8')).toMatch(/src\/testing\/index\.ts/)
  })
})
