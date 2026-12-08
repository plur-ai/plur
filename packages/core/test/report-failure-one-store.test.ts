/** A procedure rewritten after a failure is sent to the store it belongs to, and to no other server. */
import { afterEach, beforeEach, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import * as yaml from 'js-yaml'
import { Plur } from '../src/index.js'
import { StubServer } from './helpers/stub-server.js'

const ID = 'ENG-2026-01-01-007'
/** Every request that is not a read, by server. */
let writes: Map<StubServer, string[]>
function watch(s: StubServer): void {
  const t = s as unknown as { handleRequest(req: { method: string }, res: unknown): unknown }
  const handle = t.handleRequest.bind(s)
  t.handleRequest = (req, res) => { if (req.method !== 'GET') writes.get(s)!.push(req.method); return handle(req, res) }
}
let dir: string, own: StubServer, other: StubServer, urls: string[]
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'plur-one-store-'))
  own = new StubServer('k'); other = new StubServer('k')
  writes = new Map([[own, []], [other, []]])
  watch(own); watch(other)
  urls = [(await own.start()).url, (await other.start()).url]
  own.seedEngram({ id: ID, scope: 'group:own', status: 'active', data: { statement: 'Deploy with the script', type: 'procedural' } })
})
afterEach(async () => { await own.stop(); await other.stop(); rmSync(dir, { recursive: true, force: true }) })

async function report(scope: string, readonly = false, before?: () => void) {
  writeFileSync(join(dir, 'config.yaml'), yaml.dump({ embeddings: { enabled: false }, index: false, stores: [
    { url: urls[1], token: 'k', scope }, { url: urls[0], token: 'k', scope: 'group:own', ...(readonly ? { readonly } : {}) },
  ] }))
  const plur = new Plur({ path: dir, autoDiscover: false })
  await plur.warmRemoteCaches()
  const row = (await plur.list()).find(e => e.statement === 'Deploy with the script')!
  before?.()
  for (const w of writes.values()) w.length = 0
  const result = await plur.reportFailure(row.id, 'it failed', async () => 'Deploy with the new script')
  return { evolved: result.evolved, episodes: plur.timeline({}).length, own: [...writes.get(own)!], other: [...writes.get(other)!], text: other.getEngram(ID)?.data.statement }
}

it('another server, listed first, gets nothing, also when it has a memory with the same id', async () => {
  expect(await report('group:other')).toMatchObject({ evolved: true, own: ['PATCH'], other: [] })
  own.seedEngram({ id: ID, scope: 'group:own', status: 'active', data: { statement: 'Deploy with the script', type: 'procedural' } })
  other.seedEngram({ id: ID, scope: 'group:other', status: 'active', data: { statement: 'Bake at 200', type: 'procedural' } })
  expect(await report('group:other')).toMatchObject({ evolved: true, own: ['PATCH'], other: [], text: 'Bake at 200' })
})

it.each([
  ['read-only', true, undefined],
  ['without the memory', false, () => { (own as unknown as { engrams: Map<string, unknown> }).engrams.delete(ID) }],
] as const)('a store %s: nothing is sent, and the failure is recorded', async (_name, readonly, before) => {
  expect(await report('group:other', readonly, before)).toMatchObject({ evolved: false, episodes: 1, own: [], other: [] })
})
