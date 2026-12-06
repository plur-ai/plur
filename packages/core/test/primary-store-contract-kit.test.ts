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
import { makeVisibilityPredicate } from '../src/scope-util.js'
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
function fakeQuery(store: MemoryPrimaryStore, broken: 'ignores-scopes' | 'empty-scopes-means-all' | 'prefix-scopes' | 'grants-widen-scopes' | 'ignores-scope' | 'none'): StorageAdapter {
  const pass = (e: Engram, f: { scopes?: string[]; scope?: string; visibilityGrants?: readonly string[]; domain?: string; status?: string }) => {
    if (f.scope && broken !== 'ignores-scope' && !makeVisibilityPredicate(f.scope, f.visibilityGrants)(e.scope)) return false
    if (broken === 'grants-widen-scopes' && f.visibilityGrants?.includes(e.scope)) return true
    if (broken === 'prefix-scopes' && f.scopes?.some(s => e.scope.startsWith(s))) return true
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
    async loadPinned(f) { return (await store.load()).filter(e => e.pinned === true && pass(e, f)) },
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

  for (const [broken, rule] of [
    ['prefix-scopes', 'searchBM25 returns only rows in the permitted scopes'],
    ['prefix-scopes', 'loadFiltered returns only rows in the permitted scopes'],
    ['grants-widen-scopes', 'visibilityGrants widen the scope filter and never the permitted scopes'],
    ['ignores-scope', 'the scope filter passes its scope, what is below it and personal scopes'],
    ['prefix-scopes', 'loadPinned returns the pinned rows its filter passes'],
  ] as const) {
    it(`${broken}: ${rule}`, async () => {
      const run = (how: typeof broken | 'none') => checkPrimaryStoreContract(async () => { const store = new MemoryPrimaryStore(); return { store, query: fakeQuery(store, how) } })
      expect((await run(broken)).failed.map(f => f.rule)).toContain(rule)
      expect((await run('none')).failed).toEqual([])
    })
  }

  it('a store that writes its own timestamp, or drops a field it does not know', async () => {
    for (const change of [(e: any) => ({ ...e, updated_at: '2030-01-01T00:00:00Z' }), ({ readers: _r, ...e }: any) => e]) {
      const report = await checkPrimaryStoreContract(async () => {
        const store = new MemoryPrimaryStore(); const save = store.save.bind(store)
        store.save = async (rows: Engram[], o?: never) => save(rows.map(change), o)
        return { store }
      })
      expect(report.failed.map(f => f.rule)).toContain('a row comes back with every field and time it was saved with')
    }
  })

  it('an exclusive access that lets two callers in at once', async () => {
    const report = await checkPrimaryStoreContract(async () => {
      const store = new MemoryPrimaryStore() as ContractSubject['store']
      store.withExclusiveAccess = async fn => await fn()
      return { store }
    })
    expect(report.failed.map(f => f.rule)).toContain('withExclusiveAccess lets one caller in at a time')
  })

  it('a make or cleanup that throws is a failed rule, and the report is kept', async () => {
    let n = 0
    const report = await checkPrimaryStoreContract(async () => {
      if (n++ === 1) throw new Error('no database')
      return { store: new MemoryPrimaryStore(), cleanup: async () => { if (n === 3) throw new Error('still open') } }
    })
    expect(report.failed.map(f => f.detail)).toEqual([expect.stringContaining('no database'), expect.stringContaining('still open')])
    expect(report.results.length).toBeGreaterThan(15)
  })

  it('a store with a method of a set missing is told what the whole set costs', async () => {
    const report = await checkPrimaryStoreContract(async () => {
      const store = new MemoryPrimaryStore() as ContractSubject['store']
      store.findActiveByContentHash = async () => null
      store.nextEngramId = undefined
      return { store }
    })
    expect(report.capabilities.incomplete).toEqual(['learn still loads the whole corpus: missing nextEngramId'])
  })

  it('the kit leaves no timer behind', async () => {
    const before = process.getActiveResourcesInfo().filter(r => r === 'Timeout').length
    await checkPrimaryStoreContract(async () => {
      const store = new MemoryPrimaryStore() as ContractSubject['store']
      let last: Promise<unknown> = Promise.resolve()
      store.withExclusiveAccess = fn => { const run = last.then(fn, fn); last = run.catch(() => undefined); return run as never }
      return { store }
    })
    expect(process.getActiveResourcesInfo().filter(r => r === 'Timeout').length).toBeLessThanOrEqual(before)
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
