/** What a server's answer does and does not allow: forgetting by scope, retiring an original, and the id of a memory that stayed here. */
import { afterEach, beforeEach, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur } from '../src/index.js'
import { StubServer } from './helpers/stub-server.js'

const TEAM = 'group:mine'
let root: string, stub: StubServer, plur: Plur
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'plur-boundaries-'))
  stub = new StubServer('k')
  const { url } = await stub.start()
  writeFileSync(join(root, 'config.yaml'), JSON.stringify({ index: false, embeddings: { enabled: false }, stores: [{ url, token: 'k', scope: TEAM }, { url, token: 'k', scope: 'group:theirs', readonly: true }] }))
  plur = new Plur({ path: root, autoDiscover: false })
})
afterEach(async () => { plur.close(); await stub.stop(); rmSync(root, { recursive: true, force: true }) })

it('forget with a writable scope leaves a row of the read-only one alone', async () => {
  for (const [id, scope] of [['ENG-SRV-001', 'group:theirs'], ['ENG-SRV-002', TEAM]]) stub.seedEngram({ id, scope, status: 'active', data: { statement: `In ${scope}` } })
  await expect(plur.forget('ENG-SRV-001', 'x', { scope: TEAM })).rejects.toThrow(/not found in store "group:mine"/)
  expect(stub.getEngram('ENG-SRV-001')?.status).toBe('active')
  await plur.forget('ENG-SRV-002', 'x', { scope: TEAM })
  expect(stub.getEngram('ENG-SRV-002')?.status).toBe('retired')
})

it('a move answered with a memory that cannot be read keeps the original', async () => {
  const s = await plur.learn('A plain fact', { scope: 'global' })
  const inner = stub as unknown as { handleRequest(q: any, r: any): void }
  const handle = inner.handleRequest.bind(stub)
  inner.handleRequest = (q, r) => q.method === 'POST' ? void (r.writeHead(200), r.end(JSON.stringify({ id: 'ENG-SRV-800', deduplicated: true }))) : handle(q, r)
  const { results: [r] } = await plur.rescope(s.id, TEAM)
  expect(r).toMatchObject({ status: 'error', error: expect.stringMatching(/could not be read.*stays here/) })
  expect((await plur.rowForChange(s.id))?.status).toBe('active')
})

it('a private memory that stayed here is named by its own id', async () => {
  const s = await plur.learnRouted('Only for me', { scope: TEAM, visibility: 'private' })
  expect(plur.readIdFor(s)).toBe(s.id)
  await plur.forget(plur.readIdFor(s))
  expect((await plur.rowForChange(s.id))?.status).toBe('retired')
})
