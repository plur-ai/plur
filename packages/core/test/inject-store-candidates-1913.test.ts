/**
 * #1913 — on a primary store that searches by keyword (`searchBM25`) and by
 * meaning (`searchVector`) itself, injection takes its candidates from the
 * store's own searches (the route hybrid recall takes, #1787) instead of
 * reading every memory into the process.
 *
 * Pinned here:
 * - `inject` and `injectHybrid` call neither `load()`, `loadCached()` nor
 *   `loadFiltered()`, and the store's searches are asked;
 * - the scope, the permitted-scope allow-list and the visibility grants go into
 *   the store's searches and into the pinned-memory read, and a row of a scope
 *   outside the allow-list is still never injected;
 * - a pinned memory and a pack memory reach the injection when the store's
 *   searches do not return them;
 * - a memory the search finds that a deliverable memory replaces gives its
 *   place to the replacement, read by id;
 * - a store without the pinned-memory read keeps the previous path.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { EXACT_VECTOR_INDEX, MemoryPrimaryStore, Plur } from '../src/index.js'
import * as emb from '../src/embeddings.js'
import type { Engram } from '../src/schemas/engram.js'

function words(text: string): Set<string> {
  return new Set(text.toLowerCase().match(/[a-z0-9]+/g) ?? [])
}

function bagOfWords(text: string, dim = 64): Float32Array {
  const v = new Float32Array(dim)
  for (const w of words(text)) {
    let h = 2166136261
    for (const c of w) h = Math.imul(h ^ c.charCodeAt(0), 16777619)
    v[(h >>> 0) % dim] += 1
  }
  const n = Math.hypot(...v) || 1
  return v.map(x => x / n)
}

type Opts = Record<string, unknown>

/** A primary store with its own searches and a pinned-memory read; records every call. */
class SearchingStore extends MemoryPrimaryStore {
  readonly role = 'primary' as const
  readonly vectorIndex = EXACT_VECTOR_INDEX
  calls: string[] = []
  vectorOpts: Opts[] = []
  keywordOpts: Opts[] = []
  pinnedFilters: Opts[] = []
  idReads: string[][] = []
  /** Ids the meaning index returns, in order, for any query. */
  meaningAnswer: string[] = []

  protected async all(): Promise<Engram[]> { return super.load() }
  override async load(): Promise<Engram[]> { this.calls.push('load'); return super.load() }
  override async loadCached(): Promise<Engram[]> { this.calls.push('loadCached'); return super.load() }
  override async loadByIds(ids: string[]): Promise<Engram[]> { this.idReads.push(ids); return super.loadByIds(ids) }
  async loadFiltered(filter: { status?: string }): Promise<Engram[]> {
    this.calls.push('loadFiltered')
    return (await this.all()).filter(e => !filter?.status || e.status === filter.status)
  }
  async loadPinned(filter: Opts): Promise<Engram[]> {
    this.pinnedFilters.push(filter)
    const scopes = filter.scopes as string[] | undefined
    return (await this.all()).filter(e => e.status === 'active' && e.pinned === true && (!scopes || scopes.includes(e.scope)))
  }
  async count(): Promise<number> { return (await this.all()).length }

  async searchBM25(query: string, opts: { limit: number } & Opts): Promise<Engram[]> {
    this.keywordOpts.push(opts)
    const q = words(query)
    return (await this.all())
      .filter(e => e.status === 'active')
      .map(e => ({ e, n: [...words(e.statement)].filter(w => q.has(w)).length }))
      .filter(x => x.n > 0)
      .sort((a, b) => b.n - a.n)
      .slice(0, opts.limit)
      .map(x => x.e)
  }

  async searchVector(_q: Float32Array, limit: number, opts?: Opts): Promise<Array<{ engram: Engram; score: number }>> {
    this.vectorOpts.push(opts ?? {})
    const rows = await this.all()
    return this.meaningAnswer
      .map(id => rows.find(e => e.id === id))
      .filter((e): e is Engram => !!e && e.status === 'active')
      .slice(0, limit)
      .map(engram => ({ engram, score: 0.9 }))
  }

  async upsertEmbedding(): Promise<void> {}
  async listEngramsMissingEmbeddings(): Promise<Engram[]> { return [] }
  async close(): Promise<void> {}

  reset(): void {
    this.calls = []
    this.vectorOpts = []
    this.keywordOpts = []
    this.pinnedFilters = []
    this.idReads = []
  }
}

/** The same store without the pinned-memory read: keeps the previous path. */
class NoPinnedReadStore extends SearchingStore {
  constructor() {
    super()
    ;(this as unknown as { loadPinned?: unknown }).loadPinned = undefined
  }
}

const TASK = 'rotate the staging database password'
const KEYWORD = 'Rotate the staging database password every quarter'
const MEANING = 'Credentials for the pre-production cluster expire each season'
const PINNED = 'Always answer in British English spelling'
const FILLER = [
  'The office kitchen closes at six',
  'Lunch orders go in the shared kitchen sheet',
  'Bicycles are parked in the basement',
]

/** An installable pack with one memory that matches the task. */
function writePack(dir: string): void {
  writeFileSync(join(dir, 'SKILL.md'), '---\nname: rotation-pack\nversion: "1.0"\n---\n')
  writeFileSync(join(dir, 'engrams.yaml'), [
    'engrams:',
    '  - id: ENG-2026-0101-001',
    '    statement: PACKZEBRA staging password rotation needs a change ticket',
    '    type: behavioral',
    '    scope: global',
    '    status: active',
    '    version: 2',
    '    activation:',
    '      retrieval_strength: 0.9',
    '      storage_strength: 1.0',
    '      frequency: 0',
    '      last_accessed: "2026-01-01"',
  ].join('\n') + '\n')
}

describe('injection takes its candidates from the primary store\'s searches (#1913)', () => {
  const dirs: string[] = []
  let wasDisabled = false
  beforeEach(() => {
    wasDisabled = emb.embedderStatus().disabled
    emb.setEmbeddingsEnabled(true)
    emb._setCachedEmbedder({
      name: 'bag-of-words-test', dim: 64, modelId: 'test/bow',
      embed: async (t: string) => bagOfWords(t),
      embedBatch: async (ts: string[]) => ts.map(t => bagOfWords(t)),
    })
  })
  afterEach(() => {
    emb.resetEmbedder()
    emb.setEmbeddingsEnabled(!wasDisabled)
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
  })

  async function open<S extends SearchingStore>(store: S) {
    const dir = mkdtempSync(join(tmpdir(), 'plur-1913-'))
    dirs.push(dir)
    const plur = new Plur({ path: dir, store, autoDiscover: false })
    await plur.ready()
    const ids: Record<string, string> = {}
    for (const s of [KEYWORD, MEANING, ...FILLER]) ids[s] = (await plur.learn(s, { scope: 'global' })).id
    ids[PINNED] = (await plur.learn(PINNED, { scope: 'global', pinned: true })).id
    store.meaningAnswer = [ids[MEANING]]
    store.reset()
    return { plur, store, ids, dir }
  }

  async function readsNothingInFull(call: 'inject' | 'injectHybrid'): Promise<void> {
    const { plur, store, ids } = await open(new SearchingStore())
    const r = await plur[call](TASK, { budget: 2000 })
    expect(store.calls).toEqual([])
    expect(store.keywordOpts.length).toBeGreaterThan(0)
    if (call === 'injectHybrid') expect(store.vectorOpts.length).toBeGreaterThan(0)
    else expect(store.vectorOpts).toEqual([])
    expect(r.injected_ids).toContain(ids[KEYWORD])
    if (call === 'injectHybrid') {
      expect(r.injected_ids).toContain(ids[MEANING])
      expect(r.mode).toBe('hybrid')
    }
    // The pinned memory matches nothing in the task and still comes in.
    expect(r.injected_ids).toContain(ids[PINNED])
    expect(store.pinnedFilters.length).toBe(1)
    expect(store.pinnedFilters[0]).toMatchObject({ status: 'active' })
  }

  it('inject reads no memory in full and asks the store\'s searches', async () => {
    await readsNothingInFull('inject')
  })

  it('injectHybrid reads no memory in full and asks the store\'s searches', async () => {
    await readsNothingInFull('injectHybrid')
  })

  it('when the deadline passes before any keyword result arrives, returns within the deadline without an unbounded retry (#1975)', async () => {
    class SlowKeywordStore extends SearchingStore {
      override async searchBM25(): Promise<Engram[]> {
        await new Promise(res => setTimeout(res, 2500))
        return []
      }
      override async searchVector(): Promise<Array<{ engram: Engram; score: number }>> {
        await new Promise(res => setTimeout(res, 2500))
        return []
      }
    }
    const { plur, store } = await open(new SlowKeywordStore())
    const t0 = Date.now()
    const r = await plur.injectHybrid(TASK, { budget: 2000, deadline_ms: 400 })
    const elapsed = Date.now() - t0
    expect(elapsed).toBeLessThan(1500)
    expect(store.calls).toEqual([])
    expect(r.mode).toBe('hybrid-degraded')
    expect(r.degraded_reason).toBe('semantic_deadline')
    await new Promise(res => setTimeout(res, 2600))
  }, 15_000)

  it('passes scope, the permitted-scope allow-list and the visibility grants into the searches and the pinned read', async () => {
    const { plur, store } = await open(new SearchingStore())
    await plur.injectHybrid(TASK, { scope: 'project:alpha', scopes: ['global', 'project:alpha'] })
    for (const opts of [store.keywordOpts[0], store.vectorOpts[0], store.pinnedFilters[0]]) {
      expect(opts).toMatchObject({ scope: 'project:alpha', scopes: ['global', 'project:alpha'] })
      expect(opts).toHaveProperty('visibilityGrants')
    }
  })

  it('a row outside the allow-list is not injected even when the store returns it', async () => {
    const { plur, store } = await open(new SearchingStore())
    // The fake's searches ignore `scopes`: core's own filter must still hold.
    const other = await plur.learn('Rotate the staging database password with OTHERZEBRA', { scope: 'project:other' })
    store.reset()
    const r = await plur.injectHybrid(TASK, { scopes: ['global'] })
    expect(r.injected_ids).not.toContain(other.id)
    expect(store.calls).toEqual([])
  })

  it('a pack memory reaches the injection though the store\'s searches never return it', async () => {
    const { plur, store, ids } = await open(new SearchingStore())
    const src = mkdtempSync(join(tmpdir(), 'plur-1913-pack-'))
    dirs.push(src)
    writePack(src)
    await plur.installPack(src, { acceptGlobal: true })
    store.reset()
    const r = await plur.injectHybrid(TASK, { budget: 2000 })
    expect(store.calls).toEqual([])
    const all = [r.directives, r.constraints, r.consider].join('\n')
    expect(all).toContain('PACKZEBRA')
    expect(r.injected_ids).toContain(ids[KEYWORD])
  })

  it('a found memory that a deliverable memory replaces gives its place to the replacement, read by id', async () => {
    const { plur, store, ids } = await open(new SearchingStore())
    // The replacement shares no word with the task: the searches cannot find it.
    const newer = await plur.learn('Secrets are now issued by the vault every month', { scope: 'global', supersedes: [ids[KEYWORD]] })
    store.reset()
    const r = await plur.inject(TASK, { budget: 2000 })
    expect(store.calls).toEqual([])
    expect(store.idReads.flat()).toContain(newer.id)
    expect(r.injected_ids).toContain(newer.id)
    expect(r.injected_ids).not.toContain(ids[KEYWORD])
  })

  it('a query embedding that misses the deadline still injects the keyword match, and says so', async () => {
    const { plur, store, ids } = await open(new SearchingStore())
    emb._setCachedEmbedder({
      name: 'slow-test', dim: 64, modelId: 'test/slow',
      embed: (t: string) => new Promise(res => setTimeout(() => res(bagOfWords(t)), 3000)),
      embedBatch: async (ts: string[]) => ts.map(t => bagOfWords(t)),
    })
    const t0 = Date.now()
    const r = await plur.injectHybrid(TASK, { budget: 2000, deadline_ms: 500 })
    expect(Date.now() - t0).toBeLessThan(2500)
    expect(store.calls).toEqual([])
    expect(r.injected_ids).toContain(ids[KEYWORD])
    expect(r.injected_ids).toContain(ids[PINNED])
    expect(r.mode).toBe('hybrid-degraded')
    expect(r.degraded_reason).toBe('semantic_deadline')
    expect(r.results_complete).toBe(false)
    // Let the abandoned embedding settle before the store is torn down.
    await new Promise(res => setTimeout(res, 3000))
  }, 15_000)

  // Review of #1967: when the store cannot answer by meaning (a row still
  // without a vector, or its meaning search fails), the injection falls back to
  // the whole corpus. That fallback must keep the meaning signal, as before.
  describe('the whole-corpus fallback keeps the meaning signal', () => {
    // The meaning-only memory shares no word with the task; this embedder
    // places it next to the task, as a real model would.
    const near = (t: string): boolean => /credentials for the pre-production|rotate the staging database password$/i.test(t.trim())
    const close = bagOfWords('credential rotation secret')
    beforeEach(() => {
      emb._setCachedEmbedder({
        name: 'near-test', dim: 64, modelId: 'test/near',
        embed: async (t: string) => near(t) ? close : bagOfWords(t),
        embedBatch: async (ts: string[]) => ts.map(t => near(t) ? close : bagOfWords(t)),
      })
    })

    class IncompleteStore extends SearchingStore {
      override async listEngramsMissingEmbeddings(): Promise<Engram[]> { return (await this.all()).slice(0, 1) }
    }
    class FailingVectorStore extends SearchingStore {
      override async searchVector(): Promise<Array<{ engram: Engram; score: number }>> { throw new Error('vector index offline') }
    }

    for (const [label, make] of [
      ['a row without a vector', () => new IncompleteStore()],
      ['a failing meaning search', () => new FailingVectorStore()],
    ] as const) {
      it(`${label}, unified selection: the meaning-only match is still injected`, async () => {
        const { plur, store, ids } = await open(make())
        // The meaning-only memory is learned last, after more unrelated
        // ones: without a meaning signal it loses every tie to them.
        for (const f of ['Parcels are collected at noon', 'The lift is serviced on Fridays', 'Visitors sign in at reception']) await plur.learn(f, { scope: 'global' })
        await plur.forget(ids[MEANING])
        ids[MEANING] = (await plur.learn(MEANING + ' again', { scope: 'global' })).id
        store.meaningAnswer = [ids[MEANING]]
        store.reset()
        const r = await plur.injectHybrid(TASK, { budget: 120, mode: 'unified' })
        expect(r.injected_ids).toContain(ids[KEYWORD])
        // Room for three: the pinned memory, the keyword match and one more.
        expect(r.injected_ids).toContain(ids[MEANING])
        expect(r.relevance?.top_cosine).toBeGreaterThan(0)
        expect(r.mode).toBe('hybrid')
      })
    }
  })

  it('a store without the pinned-memory read keeps the previous path', async () => {
    const { plur, store, ids } = await open(new NoPinnedReadStore())
    const r = await plur.injectHybrid(TASK, { budget: 2000 })
    expect(store.calls.length).toBeGreaterThan(0)
    expect(r.injected_ids).toContain(ids[KEYWORD])
    expect(r.injected_ids).toContain(ids[PINNED])
  })
})
