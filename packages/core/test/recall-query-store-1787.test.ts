import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EXACT_VECTOR_INDEX, MemoryPrimaryStore, Plur } from '../src/index.js'
import {
  _appendEmbeddingCacheEntries,
  _clearInMemoryEmbeddingCache,
  _embeddingCacheLoadStats,
  embeddingCachePath,
  loadCache,
} from '../src/embedding-cache.js'
import { _setCachedEmbedder, resetEmbedder } from '../src/embeddings.js'
import type { Engram } from '../src/schemas/engram.js'

const DIM = 8

function fakeEmbedder() {
  const vec = (text: string): Float32Array => {
    const out = new Float32Array(DIM)
    for (let i = 0; i < text.length; i++) out[i % DIM] += text.charCodeAt(i) / 256
    return out
  }
  return {
    name: 'test-fake-embedder',
    modelId: 'test-fake-embedder',
    dim: DIM,
    embed: async (text: string) => vec(text),
    embedBatch: async (texts: string[]) => texts.map(vec),
  }
}

class QueryStore1787 extends MemoryPrimaryStore {
  readonly role = 'primary' as const
  readonly vectorIndex = EXACT_VECTOR_INDEX
  fullReads: string[] = []
  updateDelayMs = 0
  updateCompleted = false

  private async all(): Promise<Engram[]> { return super.load() }
  override async load(): Promise<Engram[]> { this.fullReads.push('load'); return super.load() }
  override async loadCached(): Promise<Engram[]> { this.fullReads.push('loadCached'); return super.load() }
  async loadFiltered(filter: { status?: string }): Promise<Engram[]> {
    this.fullReads.push('loadFiltered')
    return (await this.all()).filter(e => !filter?.status || e.status === filter.status)
  }
  async count(): Promise<number> { return (await this.all()).length }
  async searchBM25(query: string, opts: { limit: number; status?: string }): Promise<Engram[]> {
    const q = query.toLowerCase().split(/\s+/).filter(Boolean)
    return (await this.all())
      .filter(e => e.status === (opts.status ?? 'active') && q.some(w => e.statement.toLowerCase().includes(w)))
      .slice(0, opts.limit)
  }
  async searchVector(_query: Float32Array, limit: number): Promise<Array<{ engram: Engram; score: number }>> {
    return (await this.all())
      .filter(e => e.status === 'active')
      .slice(0, limit)
      .map(engram => ({ engram, score: 0.85 }))
  }
  async upsertEmbedding(): Promise<void> {}
  async listEngramsMissingEmbeddings(): Promise<Engram[]> { return [] }
  override async updateMany(rows: Engram[]): Promise<void> {
    if (this.updateDelayMs > 0) await new Promise(r => setTimeout(r, this.updateDelayMs))
    await super.updateMany(rows)
    this.updateCompleted = true
  }
  async close(): Promise<void> {}
}

describe('#1787 query-store hybrid recall, in-memory embedding cache, timings, and deferred reactivation', () => {
  const dirs: string[] = []
  afterEach(() => {
    resetEmbedder()
    _clearInMemoryEmbeddingCache()
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true })
  })

  it('populates per-stage timings and avoids full loads on primary query stores', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'plur-1787-timings-'))
    dirs.push(dir)
    _setCachedEmbedder(fakeEmbedder())
    const store = new QueryStore1787()
    const plur = new Plur({ path: dir, store, autoDiscover: false })
    await plur.ready()
    await plur.learn('Rotate staging database passwords every quarter', { scope: 'global' })
    await plur.learn('Keep release notes concise and verifiable', { scope: 'global' })
    store.fullReads = []

    const res = await plur.recallHybridWithMeta('staging database passwords', { limit: 5 })
    expect(res.mode).toBe('hybrid')
    expect(store.fullReads).toEqual([])
    expect(res.timings).toBeDefined()
    expect(res.timings!.total_ms).toBeGreaterThanOrEqual(0)
    expect(res.timings!.vector_ms).toBeGreaterThanOrEqual(0)
    expect(res.timings!.keyword_ms).toBeGreaterThanOrEqual(0)
    expect(res.timings!.fusion_ms).toBeGreaterThanOrEqual(0)
    expect(res.timings!.rerank_ms).toBeGreaterThanOrEqual(0)
  })

  it('keeps the embedding cache in memory across calls and invalidates when main or delta changes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'plur-1787-cache-'))
    dirs.push(dir)
    _clearInMemoryEmbeddingCache()
    const cachePath = embeddingCachePath(dir)
    const meta = { name: 'test-model', dim: 4 }
    writeFileSync(cachePath, JSON.stringify({
      meta: { embedder_name: meta.name, embedder_dim: meta.dim, version: 1 },
      entries: { 'ENG-1': { hash: 'h1', embedding: [1, 0, 0, 0] } },
    }))

    const first = loadCache(cachePath, meta)
    expect(first.entries['ENG-1']?.hash).toBe('h1')
    expect(_embeddingCacheLoadStats()).toEqual({ memoryHits: 0, diskLoads: 1 })

    const second = loadCache(cachePath, meta)
    expect(second.entries['ENG-1']?.hash).toBe('h1')
    expect(_embeddingCacheLoadStats()).toEqual({ memoryHits: 1, diskLoads: 1 })

    // Mutating the returned shallow clone must not corrupt the cached copy.
    second.entries['ENG-INJECTED'] = { hash: 'hx', embedding: [0, 0, 0, 1] }
    const third = loadCache(cachePath, meta)
    expect(third.entries['ENG-INJECTED']).toBeUndefined()
    expect(_embeddingCacheLoadStats()).toEqual({ memoryHits: 2, diskLoads: 1 })

    // Appending to delta invalidates the in-memory copy and surfaces the new vector.
    _appendEmbeddingCacheEntries(cachePath, meta, { 'ENG-2': { hash: 'h2', embedding: [0, 1, 0, 0] } })
    const fourth = loadCache(cachePath, meta)
    expect(fourth.entries['ENG-2']?.hash).toBe('h2')
    expect(_embeddingCacheLoadStats()).toEqual({ memoryHits: 2, diskLoads: 2 })
  })

  it('queues reactivation off the response path when deferReactivation is true', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'plur-1787-defer-'))
    dirs.push(dir)
    _setCachedEmbedder(fakeEmbedder())
    const store = new QueryStore1787()
    const plur = new Plur({ path: dir, store, autoDiscover: false })
    await plur.ready()
    await plur.learn('Defer reactivation writes so concurrent recalls stay fast', { scope: 'global' })

    store.updateDelayMs = 150
    store.updateCompleted = false
    const start = performance.now()
    const res = await plur.recallHybridWithMeta('defer reactivation writes', {
      limit: 5,
      deferReactivation: true,
    })
    const elapsed = performance.now() - start
    expect(res.engrams.length).toBeGreaterThan(0)
    expect(elapsed).toBeLessThan(120)
    expect(store.updateCompleted).toBe(false)

    // Background reactivation still completes cleanly.
    await new Promise(r => setTimeout(r, 250))
    expect(store.updateCompleted).toBe(true)
  })
})
