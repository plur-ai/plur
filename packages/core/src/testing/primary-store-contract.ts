/**
 * The primary-store contract as a reusable test kit (#1916).
 *
 * A deployment that supplies its own primary store (and, optionally, its own
 * query adapter) runs `runPrimaryStoreContract(make)` in its test suite. Each
 * rule the store breaks is reported by name; optional methods the store lacks
 * are listed with the core path that falls back to reading the whole corpus.
 *
 * Framework-free: `checkPrimaryStoreContract` returns a report and
 * `runPrimaryStoreContract` throws one error listing every broken rule, so it
 * works inside any test runner. Each rule gets a FRESH subject from `make`.
 */
import type { Engram } from '../schemas/engram.js'
import type { PrimaryStore } from '../store/primary-store.js'
import type { StorageAdapter } from '../storage-adapter.js'
import { computeContentHash } from '../content-hash.js'

/** What `make` returns: an empty store, optionally its query adapter. */
export interface ContractSubject {
  store: PrimaryStore
  /** The query adapter over this store (`role: 'primary'` on the same engine, or a derived index). */
  query?: StorageAdapter
  /** Vector dimension of `query`'s embedding column; required for the vector rules. */
  vectorDim?: number
  /** Called after each rule, pass or fail. */
  cleanup?: () => Promise<void>
}

export type RuleStatus = 'pass' | 'fail' | 'skipped'

export interface RuleResult {
  rule: string
  status: RuleStatus
  /** Why it failed, or why it was skipped. */
  detail?: string
}

export interface ContractReport {
  results: RuleResult[]
  failed: RuleResult[]
  capabilities: {
    /** Optional methods the store or query adapter implements. */
    present: string[]
    /** Optional methods it lacks, each with what core does instead. */
    missing: Array<{ method: string; fallback: string }>
    /** Core paths that need several methods together and lack one: what the path still does, and which method is missing. */
    incomplete: string[]
  }
}

/** Optional methods, and what core does when a store lacks them. */
const OPTIONAL: Array<{ on: 'store' | 'query'; method: string; fallback: string }> = [
  { on: 'store', method: 'loadByIds', fallback: 'reading a few rows by id loads the whole corpus and filters it in memory' },
  { on: 'store', method: 'updateMany', fallback: 'every write, including the activation update recall makes, saves the whole corpus' },
  { on: 'store', method: 'append', fallback: 'learn saves the whole corpus it holds instead of inserting one row' },
  { on: 'store', method: 'findActiveByContentHash', fallback: 'learn loads the whole corpus to find a duplicate statement' },
  { on: 'store', method: 'nextEngramId', fallback: 'learn derives the next id from a loaded corpus snapshot, which can be stale across processes' },
  { on: 'store', method: 'withExclusiveAccess', fallback: 'writes use a path-based file lock, which protects nothing for a store shared between machines' },
  { on: 'store', method: 'estimateCount', fallback: 'backend selection treats the store as small' },
  { on: 'query', method: 'searchBM25Exhaustive', fallback: 'keyword search re-queries with a wider limit to find out whether it saw every candidate' },
  { on: 'query', method: 'corpusStats', fallback: 'keyword scores use term statistics from the truncated candidate set, which skews them' },
  { on: 'query', method: 'loadPinned', fallback: 'injection reads the whole corpus to find the pinned rows' },
  { on: 'query', method: 'listEngramsMissingEmbeddings', fallback: 'core does not auto-embed on this store and semantic recall cannot tell whether every row has a vector' },
]

/** Methods core uses only as a set, with what it does when one of them is missing. */
const SETS: Array<{ methods: string[]; without: string }> = [
  { methods: ['findActiveByContentHash', 'nextEngramId', 'append', 'updateMany', 'loadByIds'], without: 'learn still loads the whole corpus' },
  { methods: ['loadByIds', 'updateMany'], without: 'recall still loads and saves the whole corpus to note what it returned' },
]

/** Scopes that share a beginning with `project:alpha`. A permitted scope is exact, so none of them is it. */
const NEAR_ALPHA = ['project:alpha2', 'project:alpha/sub', 'project:alpha:sub', 'project']

let seq = 0
function engram(statement: string, scope: string, extra: Partial<Engram> = {}): Engram {
  seq += 1
  const id = `ENG-2026-01-01-${String(900 + (seq % 9000)).padStart(4, '0')}`
  return {
    id, statement, type: 'behavioral', scope, domain: 'contract.test', status: 'active', tags: [],
    activation: { retrieval_strength: 1, storage_strength: 1, frequency: 0, last_accessed: '2026-01-01' },
    feedback_signals: { positive: 0, negative: 0, neutral: 0 },
    content_hash: computeContentHash(statement),
    ...extra,
  } as Engram
}

/** Sync a derived index after a write; a primary-role adapter needs nothing. */
async function synced(s: ContractSubject): Promise<StorageAdapter> {
  const q = s.query!
  if (q.role === 'index') {
    if (q.syncFromYaml) await q.syncFromYaml()
    else if (q.reindex) await q.reindex()
  }
  return q
}

function vector(dim: number, ...head: number[]): Float32Array {
  const v = new Float32Array(dim)
  head.forEach((x, i) => { if (i < dim) v[i] = x })
  return v
}

class RuleFailure extends Error {}
function check(cond: unknown, detail: string): asserts cond {
  if (!cond) throw new RuleFailure(detail)
}
/** JSON with sorted keys: a store may reorder them. */
const sorted = (v: unknown): string => JSON.stringify(v, (_k, x) => x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a < b ? -1 : 1)) : x)
const ids = (es: Array<{ id: string }>) => es.map(e => e.id).sort()

const scopesOf = (es: Array<{ scope: string }>): string => es.map(e => e.scope).sort().join(', ')

interface Rule {
  name: string
  /** Return a reason to skip, or null to run. */
  skip?: (s: ContractSubject) => string | null
  run: (s: ContractSubject) => Promise<void>
}

const needs = (on: 'store' | 'query', method: string) => (s: ContractSubject) => {
  const target = on === 'store' ? s.store : s.query
  if (!target) return 'no query adapter given'
  return typeof (target as unknown as Record<string, unknown>)[method] === 'function' ? null : `${method} not implemented`
}
const needsQuery = (s: ContractSubject) => (s.query ? null : 'no query adapter given')
const needsVectors = (s: ContractSubject) => (!s.query ? 'no query adapter given' : !s.vectorDim ? 'no vectorDim given' : null)

const RULES: Rule[] = [
  {
    name: 'declares refusesUnreadable, or implements append and updateMany',
    run: async ({ store }) => {
      check(store.refusesUnreadable === true || (typeof store.append === 'function' && typeof store.updateMany === 'function'),
        'a store whose load() can under-report defeats every write guard; implement append and updateMany, or make load() fail loudly and declare refusesUnreadable')
    },
  },
  {
    name: 'save then load returns every row',
    run: async ({ store }) => {
      const a = engram('contract: first row', 'project:alpha'), b = engram('contract: second row', 'project:beta')
      await store.save([a, b])
      const got = await store.load()
      check(JSON.stringify(ids(got)) === JSON.stringify(ids([a, b])), `load() returned ${ids(got).join(', ') || 'nothing'}`)
      const back = got.find(e => e.id === a.id)!
      check(back.statement === a.statement && back.scope === a.scope, 'a saved row came back with a different statement or scope')
    },
  },
  {
    name: 'a row comes back with every field and time it was saved with',
    run: async ({ store }) => {
      const a = engram('contract: whole row', 'project:alpha', {
        created_at: '2026-01-02T03:04:05.000Z', updated_at: '2026-01-03T03:04:05.000Z', readers: { mode: 'named', principals: ['ana'] }, x_future: { kept: true },
      } as Partial<Engram>)
      await store.save([a])
      const back = (await store.load())[0] as unknown as Record<string, unknown>
      for (const field of ['created_at', 'updated_at', 'readers', 'x_future', 'activation']) {
        const was = (a as unknown as Record<string, unknown>)[field]
        check(sorted(back?.[field]) === sorted(was), `"${field}" was saved as ${JSON.stringify(was)} and came back as ${JSON.stringify(back?.[field])}`)
      }
    },
  },
  {
    name: 'save replaces the whole contents',
    run: async ({ store }) => {
      const a = engram('contract: kept', 'project:alpha'), b = engram('contract: dropped', 'project:alpha')
      await store.save([a, b])
      await store.save([a], { allowShrink: true })
      const got = await store.load()
      check(JSON.stringify(ids(got)) === JSON.stringify([a.id]), `after saving one row, load() returned ${ids(got).join(', ')}`)
    },
  },
  {
    name: 'loadCached sees a write made through the store',
    run: async ({ store }) => {
      const a = engram('contract: cached', 'project:alpha')
      await store.loadCached()
      await store.save([a])
      check(ids(await store.loadCached()).includes(a.id), 'loadCached() served a snapshot from before the write')
    },
  },
  {
    name: 'loadByIds returns exactly the requested rows that exist',
    skip: needs('store', 'loadByIds'),
    run: async ({ store }) => {
      const a = engram('contract: by id a', 'project:alpha'), b = engram('contract: by id b', 'project:alpha')
      await store.save([a, b])
      const got = await store.loadByIds!([a.id, 'ENG-2026-01-01-9999-missing'])
      check(JSON.stringify(ids(got)) === JSON.stringify([a.id]), `loadByIds returned ${ids(got).join(', ') || 'nothing'}`)
    },
  },
  {
    name: 'updateMany changes only the rows it is given',
    skip: needs('store', 'updateMany'),
    run: async ({ store }) => {
      const a = engram('contract: update me', 'project:alpha'), b = engram('contract: leave me', 'project:alpha')
      await store.save([a, b])
      await store.updateMany!([{ ...a, statement: 'contract: updated' }])
      const got = await store.load()
      check(got.some(e => e.id === b.id), 'updateMany deleted a row it was not given')
      check(got.find(e => e.id === a.id)?.statement === 'contract: updated', 'updateMany did not write the new statement')
    },
  },
  {
    name: 'append adds one row and refuses a duplicate id',
    skip: needs('store', 'append'),
    run: async ({ store }) => {
      const a = engram('contract: existing', 'project:alpha'), b = engram('contract: appended', 'project:alpha')
      await store.save([a])
      await store.append!(b)
      check(JSON.stringify(ids(await store.load())) === JSON.stringify(ids([a, b])), 'append did not add exactly the new row')
      let threw = false
      try { await store.append!({ ...a, statement: 'contract: collision' }) } catch { threw = true }
      check(threw, 'append overwrote an existing id instead of raising')
      check((await store.load()).find(e => e.id === a.id)?.statement === a.statement, 'append changed the existing row')
    },
  },
  {
    name: 'withExclusiveAccess allows load and save inside, and releases on throw',
    skip: needs('store', 'withExclusiveAccess'),
    run: async ({ store }) => {
      const a = engram('contract: locked write', 'project:alpha')
      await store.withExclusiveAccess!(async () => { await store.load(); await store.save([a]) })
      check(ids(await store.load()).includes(a.id), 'a save inside withExclusiveAccess was lost')
      await store.withExclusiveAccess!(async () => { throw new Error('contract: deliberate') }).catch(() => undefined)
      let timer: ReturnType<typeof setTimeout> | undefined
      const done = await Promise.race([
        store.withExclusiveAccess!(async () => 'ok'),
        new Promise(r => { timer = setTimeout(() => r('timeout'), 5000) }),
      ]).finally(() => clearTimeout(timer))
      check(done === 'ok', 'withExclusiveAccess did not release after its function threw')
    },
  },
  {
    name: 'withExclusiveAccess lets one caller in at a time',
    skip: needs('store', 'withExclusiveAccess'),
    run: async ({ store }) => {
      let inside = 0, most = 0
      await Promise.all([0, 1, 2].map(() => store.withExclusiveAccess!(async () => {
        most = Math.max(most, ++inside)
        await new Promise(r => setTimeout(r, 20))
        inside--
      })))
      check(most === 1, `${most} callers were inside at once`)
    },
  },
  {
    name: 'findActiveByContentHash matches the exact scope and active rows only',
    skip: needs('store', 'findActiveByContentHash'),
    run: async ({ store }) => {
      const text = 'contract: hashed statement'
      const active = engram(text, 'project:alpha')
      const otherScope = engram(text, 'project:beta')
      const retired = engram(text, 'project:gamma', { status: 'retired' } as Partial<Engram>)
      await store.save([active, otherScope, retired])
      const hash = computeContentHash(text)
      check((await store.findActiveByContentHash!(hash, 'project:alpha'))?.id === active.id, 'did not find the active row in its own scope')
      check((await store.findActiveByContentHash!(hash, 'project')) === null, 'matched a parent or prefix scope')
      check((await store.findActiveByContentHash!(hash, 'project:gamma')) === null, 'returned a retired row')
    },
  },
  {
    name: 'nextEngramId returns an unused id with the given prefix',
    skip: needs('store', 'nextEngramId'),
    run: async ({ store }) => {
      const a = engram('contract: id taken', 'project:alpha')
      await store.save([a])
      const prefix = a.id.slice(0, a.id.lastIndexOf('-') + 1)
      const next = await store.nextEngramId!(prefix)
      check(next.startsWith(prefix), `"${next}" does not start with "${prefix}"`)
      check(next !== a.id, 'returned an id that is already in the store')
    },
  },
  {
    name: 'searchBM25 returns only rows in the permitted scopes',
    skip: needsQuery,
    run: async (s) => {
      await s.store.save(['project:alpha', 'project:beta', ...NEAR_ALPHA].map(scope => engram(`contract zebra in ${scope}`, scope)))
      const got = await (await synced(s)).searchBM25('zebra', { limit: 10, scopes: ['project:alpha'] })
      check(got.length > 0, 'found nothing for a word in a permitted row')
      check(got.every(e => e.scope === 'project:alpha'), `returned rows from ${[...new Set(got.map(e => e.scope))].join(', ')}`)
    },
  },
  {
    name: 'searchBM25 with an empty scope list returns nothing',
    skip: needsQuery,
    run: async (s) => {
      await s.store.save([engram('contract zebra empty', 'project:alpha')])
      const got = await (await synced(s)).searchBM25('zebra', { limit: 10, scopes: [] })
      check(got.length === 0, `returned ${got.length} rows; an empty allow-list must match nothing, never everything`)
    },
  },
  {
    name: 'searchBM25 applies the domain prefix',
    skip: needsQuery,
    run: async (s) => {
      const a = engram('contract yak one', 'project:alpha', { domain: 'contract.keep.inner' })
      const b = engram('contract yak two', 'project:alpha', { domain: 'contract.drop' })
      await s.store.save([a, b])
      const got = await (await synced(s)).searchBM25('yak', { limit: 10, domain: 'contract.keep' })
      check(got.length > 0 && got.every(e => (e.domain ?? '').startsWith('contract.keep')), `returned ${got.map(e => e.domain).join(', ') || 'nothing'}`)
    },
  },
  {
    name: 'searchBM25 orders equal results the same way every time',
    skip: needsQuery,
    run: async (s) => {
      await s.store.save([0, 1, 2, 3, 4].map(i => engram(`contract walrus tie ${i}`, 'project:alpha')))
      const q = await synced(s)
      const first = (await q.searchBM25('walrus', { limit: 10 })).map(e => e.id)
      const second = (await q.searchBM25('walrus', { limit: 10 })).map(e => e.id)
      check(JSON.stringify(first) === JSON.stringify(second), 'two identical queries returned different orders')
      check(JSON.stringify(first) === JSON.stringify([...first].sort()), `equal results came back as ${first.join(', ')}; order them by id, so that a rewrite of a row does not move it`)
    },
  },
  {
    name: 'loadFiltered returns only rows in the permitted scopes',
    skip: needsQuery,
    run: async (s) => {
      await s.store.save(['project:alpha', 'project:beta', ...NEAR_ALPHA].map(scope => engram(`contract lf in ${scope}`, scope)))
      const q = await synced(s)
      const got = await q.loadFiltered({ scopes: ['project:alpha'] })
      check(got.length === 1 && got[0].scope === 'project:alpha', `returned ${got.map(e => e.scope).join(', ') || 'nothing'}`)
      check((await q.loadFiltered({ scopes: [] })).length === 0, 'an empty allow-list returned rows')
    },
  },
  {
    name: 'the scope filter passes its scope, what is below it and personal scopes',
    skip: needsQuery,
    run: async (s) => {
      const pass = ['project:alpha', 'project:alpha/sub', 'project:alpha:sub', 'global', 'local', 'user:ana'], stop = ['project:alpha2', 'project:beta', 'Group:x']
      await s.store.save([...pass, ...stop].map(scope => engram(`contract gnu in ${scope}`, scope)))
      const q = await synced(s)
      for (const [what, got] of [['loadFiltered', await q.loadFiltered({ scope: 'project:alpha' })], ['searchBM25', await q.searchBM25('gnu', { limit: 20, scope: 'project:alpha' })]] as const) {
        check(scopesOf(got) === [...pass].sort().join(', '), `${what} for "project:alpha" returned ${scopesOf(got) || 'nothing'}`)
      }
    },
  },
  {
    name: 'visibilityGrants widen the scope filter and never the permitted scopes',
    skip: needsQuery,
    run: async (s) => {
      await s.store.save(['project:alpha', 'group:team', 'group:team/x', 'group:team2'].map(scope => engram(`contract emu in ${scope}`, scope)))
      const q = await synced(s)
      const granted = await q.loadFiltered({ scope: 'project:alpha', visibilityGrants: ['group:team'] })
      check(scopesOf(granted) === 'group:team, group:team/x, project:alpha', `with "group:team" granted, loadFiltered returned ${scopesOf(granted) || 'nothing'}`)
      const filter = { scope: 'project:alpha', scopes: ['project:alpha'], visibilityGrants: ['group:team'] }
      for (const got of [await q.loadFiltered(filter), await q.searchBM25('emu', { limit: 10, ...filter })]) {
        check(scopesOf(got) === 'project:alpha', `a grant let ${scopesOf(got) || 'nothing'} through the permitted scopes`)
      }
    },
  },
  {
    name: 'loadPinned returns the pinned rows its filter passes',
    skip: needs('query', 'loadPinned'),
    run: async (s) => {
      const pinned = (scope: string, extra: Partial<Engram> = {}) => engram(`contract pin in ${scope}`, scope, { pinned: true, ...extra } as Partial<Engram>)
      await s.store.save([pinned('project:alpha'), pinned('project:alpha2'), pinned('project:alpha', { status: 'retired' } as Partial<Engram>), engram('contract pin, not pinned', 'project:alpha')])
      const q = await synced(s)
      const got = await q.loadPinned!({ status: 'active', scopes: ['project:alpha'] })
      check(got.length === 1 && got[0].scope === 'project:alpha' && got[0].status === 'active', `returned ${got.map(e => `${e.scope} (${e.status})`).join(', ') || 'nothing'}`)
      check((await q.loadPinned!({ scopes: [] })).length === 0, 'an empty allow-list returned rows')
    },
  },
  {
    name: 'searchVector returns only rows in the permitted scopes',
    skip: needsVectors,
    run: async (s) => {
      const a = engram('contract vec a', 'project:alpha'), b = engram('contract vec b', 'project:alpha2')
      await s.store.save([a, b])
      const q = await synced(s)
      await q.upsertEmbedding(a.id, vector(s.vectorDim!, 1, 0.5))
      await q.upsertEmbedding(b.id, vector(s.vectorDim!, 1, 0.01))
      const got = await q.searchVector(vector(s.vectorDim!, 1, 0), 10, { scopes: ['project:alpha'] })
      check(got.length === 1 && got[0].engram.id === a.id, `returned ${got.map(h => h.engram.scope).join(', ') || 'nothing'}`)
      check((await q.searchVector(vector(s.vectorDim!, 1, 0), 10, { scopes: [] })).length === 0, 'an empty allow-list returned rows')
    },
  },
  {
    name: 'listEngramsMissingEmbeddings lists active rows without a vector',
    skip: (s) => needsVectors(s) ?? needs('query', 'listEngramsMissingEmbeddings')(s),
    run: async (s) => {
      const a = engram('contract embedded', 'project:alpha'), b = engram('contract not embedded', 'project:alpha')
      await s.store.save([a, b, engram('contract retired', 'project:alpha', { status: 'retired' } as Partial<Engram>)])
      const q = await synced(s)
      await q.upsertEmbedding(a.id, vector(s.vectorDim!, 1))
      const got = await q.listEngramsMissingEmbeddings!(10)
      check(JSON.stringify(ids(got)) === JSON.stringify([b.id]), `returned ${ids(got).join(', ') || 'nothing'}`)
    },
  },
]

/** Run every rule against fresh subjects from `make` and report; a broken rule is reported, not thrown. */
export async function checkPrimaryStoreContract(make: () => Promise<ContractSubject>): Promise<ContractReport> {
  const results: RuleResult[] = []
  const reason = (err: unknown): string => err instanceof RuleFailure ? err.message : `threw: ${err instanceof Error ? err.message : String(err)}`
  for (const rule of RULES) {
    let subject: ContractSubject | undefined
    let result: RuleResult
    try {
      subject = await make()
      const why = rule.skip?.(subject) ?? null
      if (!why) await rule.run(subject)
      result = why ? { rule: rule.name, status: 'skipped', detail: why } : { rule: rule.name, status: 'pass' }
    } catch (err) {
      result = { rule: rule.name, status: 'fail', detail: subject ? reason(err) : `make() ${reason(err)}` }
    }
    try { await subject?.cleanup?.() } catch (err) {
      if (result.status !== 'fail') result = { rule: rule.name, status: 'fail', detail: `cleanup() ${reason(err)}` }
    }
    results.push(result)
  }
  const probe = await make()
  const present: string[] = []
  const missing: ContractReport['capabilities']['missing'] = []
  const incomplete: string[] = []
  try {
    for (const o of OPTIONAL) {
      const target = o.on === 'store' ? probe.store : probe.query
      if (!target) continue
      if (typeof (target as unknown as Record<string, unknown>)[o.method] === 'function') present.push(o.method)
      else missing.push({ method: o.method, fallback: o.fallback })
    }
    for (const set of SETS) {
      const lacks = set.methods.filter(m => !present.includes(m))
      if (lacks.length > 0 && lacks.length < set.methods.length) incomplete.push(`${set.without}: missing ${lacks.join(', ')}`)
    }
  } finally {
    await probe.cleanup?.()
  }
  return { results, failed: results.filter(r => r.status === 'fail'), capabilities: { present, missing, incomplete } }
}

/** `checkPrimaryStoreContract`, but throws one error naming every broken rule. */
export async function runPrimaryStoreContract(make: () => Promise<ContractSubject>): Promise<ContractReport> {
  const report = await checkPrimaryStoreContract(make)
  if (report.failed.length) {
    throw new Error(`primary-store contract: ${report.failed.length} rule(s) broken:\n` +
      report.failed.map(f => `  - ${f.rule}: ${f.detail}`).join('\n'))
  }
  return report
}
