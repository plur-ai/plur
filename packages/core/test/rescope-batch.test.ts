// A rescope of several memories writes the store once (#1506).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur } from '../src/index.js'
import { StubServer } from './helpers/stub-server.js'

const TOKEN = 'rescope-batch'
const TEAM = 'group:acme/eng'
let server: StubServer, url: string, dir: string, plur: Plur
beforeAll(async () => { server = new StubServer(TOKEN); url = (await server.start()).url })
afterAll(async () => { await server.stop() })
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'plur-rescope-batch-'))
  writeFileSync(join(dir, 'config.yaml'), `embeddings:\n  enabled: false\nindex: false\nstores:\n  - url: ${url}\n    token: ${TOKEN}\n    scope: ${TEAM}\n`)
  plur = new Plur({ path: dir, autoDiscover: false })
})
afterEach(() => { vi.restoreAllMocks(); plur.close(); rmSync(dir, { recursive: true, force: true }) })

const save = async (n: number) => {
  const ids: string[] = []
  for (let i = 0; i < n; i++) ids.push((await plur.learn(`Batch fact number ${i} of ${dir}`, { scope: 'global' })).id)
  return ids
}
const statusOf = async (id: string) => (await plur.rowForChange(id))?.status

describe('rescope of several memories', () => {
  it('to a local scope: one store write', async () => {
    const ids = await save(5)
    const writes = vi.spyOn(plur.primaryStore, 'save')
    const r = await plur.rescope(ids, 'project:x')
    expect(r.success).toBe(true)
    expect(writes).toHaveBeenCalledTimes(1)
    for (const id of ids) expect((await plur.rowForChange(id))?.scope).toBe('project:x')
  })

  it('to a team scope, with one failed push: two store writes, and that memory is left as it was', async () => {
    const ids = await save(4)
    const driver = (plur as any)._resolveRemoteStoreForScope(TEAM)
    const push = driver.appendAndGetServerId.bind(driver)
    let n = 0
    vi.spyOn(driver, 'appendAndGetServerId').mockImplementation((...args: unknown[]) => ++n === 2 ? Promise.reject(new Error('fetch failed')) : push(...args))
    const writes = vi.spyOn(plur.primaryStore, 'save')
    const r = await plur.rescope(ids, TEAM, { include_private: true })
    expect(r.results.map(x => x.status)).toEqual(['rescoped', 'error', 'rescoped', 'rescoped'])
    expect(r.success).toBe(false)
    // One before the first request (the keys), one after the last.
    expect(writes).toHaveBeenCalledTimes(2)
    expect(await Promise.all(ids.map(statusOf))).toEqual(['retired', 'active', 'retired', 'retired'])
    expect((await plur.rowForChange(ids[1]))?.scope).toBe('global')
  })

  it('a store that cannot be written is reported for every memory', async () => {
    const ids = await save(2)
    vi.spyOn(plur.primaryStore, 'save').mockRejectedValue(new Error('disk full'))
    const r = await plur.rescope(ids, 'project:x')
    expect(r.results.map(x => x.status)).toEqual(['error', 'error'])
    expect(r.results[0].error).toContain('disk full')
  })

  it('two copies of one text, and an id given twice, still end as one memory at the target', async () => {
    const a = await plur.learn('The same text in two scopes', { scope: 'project:a' })
    const rows = await plur.primaryStore.load()
    await plur.primaryStore.save([...rows, { ...rows[0], id: 'ENG-2026-1201-900', scope: 'project:b' }])
    const r = await plur.rescope([a.id, a.id, 'ENG-2026-1201-900'], 'project:x')
    expect(r.results.map(x => x.status)).toEqual(['rescoped', 'noop', 'deduped'])
    expect(await statusOf('ENG-2026-1201-900')).toBe('retired')
  })

  it('a memory an extension refuses to move stays as it was, and so does its duplicate', async () => {
    const [a, b] = await save(2)
    const rows = await plur.primaryStore.load()
    await plur.primaryStore.save([...rows, { ...rows[0], id: 'ENG-2026-1201-901', scope: 'project:b' }])
    const gated = new Plur({
      path: dir, autoDiscover: false,
      extensions: [{ name: 'gate', version: '1.0.0', apiVersion: 1, hooks: { beforeWrite: (e: any) => e.engram.id === a ? { allow: false, reason: 'no' } : { allow: true } } }] as any,
    })
    const r = await gated.rescope([a, 'ENG-2026-1201-901', b], 'project:x')
    expect(r.results.map(x => x.status)).toEqual(['error', 'error', 'rescoped'])
    const now = new Map((await plur.primaryStore.load()).map(e => [e.id, `${e.status} ${e.scope}`]))
    expect([now.get(a), now.get('ENG-2026-1201-901'), now.get(b)]).toEqual(['active global', 'active project:b', 'active project:x'])
    gated.close()
  })
})
