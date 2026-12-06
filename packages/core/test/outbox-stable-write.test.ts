/**
 * A key belongs to one body (#1462), an edit is a new write that corrects the
 * first (#1738), and a queued write is not handed to a server that took its
 * scope over (#1368).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'http'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur } from '../src/index.js'
import { StubServer } from './helpers/stub-server.js'
import { backgroundPushesSettled } from './helpers/background-pushes.js'
import { storeRows } from './queued-rows.js'

const KEY = 'stable-write-fixture-key'
const SCOPE = 'group:example/eng'
let root: string, plur: Plur
const closers: Array<() => Promise<unknown> | unknown> = []
const configure = (url: string) => writeFileSync(join(root, 'config.yaml'), JSON.stringify({
  index: false, embeddings: { enabled: false }, stores: [{ url, token: KEY, scope: SCOPE }],
}))
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'plur-stable-write-')) })
afterEach(async () => {
  await backgroundPushesSettled(root).catch(() => {})
  plur?.close()
  for (const c of closers.splice(0)) await c()
  rmSync(root, { recursive: true, force: true })
})

/** A server that logs raw POST bodies and answers as `answer` says: an id, a status, or nothing at all. */
async function logging(answer: (n: number, body: any) => { status: number; json: unknown } | 'hang') {
  const bodies: string[] = []
  const server: Server = createServer((req, res) => {
    let text = ''
    req.on('data', c => { text += c })
    req.on('end', () => {
      if (req.method !== 'POST') { res.end(JSON.stringify({ rows: [], total_count: 0 })); return }
      bodies.push(text)
      const a = answer(bodies.length, JSON.parse(text))
      if (a === 'hang') return
      res.writeHead(a.status); res.end(JSON.stringify(a.json))
    })
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  closers.push(() => new Promise(r => { server.closeAllConnections(); server.close(r) }))
  return { bodies, url: `http://127.0.0.1:${(server.address() as { port: number }).port}` }
}
const open = (url: string) => { configure(url); plur = new Plur({ path: root, autoDiscover: false }); return plur }

describe('one body per key', () => {
  it.each(['learnRouted', 'learn'] as const)('%s, a lost answer and two retries send the same bytes', async method => {
    const s = await logging(n => (method === 'learnRouted' && n === 1) || n === 2 ? 'hang' : n === 1 ? { status: 503, json: {} } : { status: 201, json: { id: 'ENG-SRV-001' } })
    open(s.url)
    const local = await plur.learn('A personal note', { scope: 'global' })
    const context = { scope: SCOPE, supersedes: [local.id], source: 'fixture', license: 'cc-by-4.0' }
    if (method === 'learn') { await plur.learn('A correction with an edge', context as never); await backgroundPushesSettled(root) }
    else await plur.learnRouted('A correction with an edge', context as never, { remoteTimeoutMs: 200 })
    await plur.flushOutbox({ force: true, timeoutMs: 300 })
    plur.close(); plur = new Plur({ path: root, autoDiscover: false })
    expect(await plur.flushOutbox({ force: true })).toMatchObject({ flushed: 1 })
    expect(s.bodies).toHaveLength(3)
    expect(new Set(s.bodies).size).toBe(1)
  })

  it('a correction is not sent before the write it corrects has an id on the server', async () => {
    let up = false
    const s = await logging(n => up ? { status: 201, json: { id: `ENG-SRV-00${n}` } } : { status: 503, json: {} })
    open(s.url)
    const first = await plur.learnRouted('Staging uses port 8080', { scope: SCOPE })
    const second = await plur.learnRouted('Staging uses port 8081', { scope: SCOPE, supersedes: [first.id] })
    expect(s.bodies).toHaveLength(1)
    expect(plur.deliveryOf(second)).toMatchObject({ delivery: 'outbox', reason_code: 'waiting' })
    up = true
    expect(await plur.flushOutbox({ force: true })).toMatchObject({ flushed: 2 })
    expect(JSON.parse(s.bodies[2])).toMatchObject({ statement: 'Staging uses port 8081', supersedes: ['ENG-SRV-002'] })
  })

  it('a 409 that names the stored id is a delivery; one that does not needs a person, and neither counts against the host', async () => {
    let named = false
    const s = await logging(n => n === 1 ? { status: 503, json: {} } : { status: 409, json: { error: 'idempotency_key_reused', ...(named ? { id: 'ENG-SRV-007' } : {}) } })
    open(s.url)
    await plur.learnRouted('A fact', { scope: SCOPE })
    expect(await plur.flushOutbox({ force: true })).toMatchObject({ flushed: 0, failed: 1 })
    expect((await plur.listOutbox())[0]).toMatchObject({ state: 'needs_action', last_status: 409 })
    named = true
    expect(await plur.flushOutbox({ force: true })).toMatchObject({ flushed: 1 })
    expect(await plur.listOutbox()).toEqual([])
  })
})

describe('an edit is a new write', () => {
  let stub: StubServer
  beforeEach(async () => {
    stub = new StubServer(KEY); stub.honourIdempotency = true
    const { url } = await stub.start(); closers.push(() => stub.stop())
    open(url)
  })
  const edit = async (id: string, statement: string) => plur.updateEngram({ ...(await plur.getById(id))!, statement })

  it.each(['flush', 'learn'] as const)('made while the %s is on the wire, it arrives as a correction of the first', async via => {
    let id: string | undefined
    let edited = false
    const hook = async () => {
      if (edited) return
      edited = true
      id ??= storeRows(root)[0].id
      expect(await edit(id!, 'The edited fact')).toBe(true)
    }
    if (via === 'flush') {
      stub.appendErrorResponse = { status: 503, body: 'down' }
      id = (await plur.learnRouted('The first fact', { scope: SCOPE })).id
      stub.appendErrorResponse = null
      stub.appendHook = hook
      await plur.flushOutbox({ force: true })
    } else {
      stub.appendHook = hook
      id = (await plur.learn('The first fact', { scope: SCOPE })).id
      await backgroundPushesSettled(root)
    }
    expect(storeRows(root).map(r => r.statement)).toEqual(['The edited fact'])
    expect(await plur.flushOutbox({ force: true })).toMatchObject({ flushed: 1 })
    expect(stub.appendStatements).toEqual(['The first fact', 'The edited fact'])
    expect(stub.lastAppendBody).toMatchObject({ statement: 'The edited fact', supersedes: ['ENG-SRV-001'] })
    expect(stub.deleteCalls).toBe(0)
    expect(await plur.listOutbox()).toEqual([])
  })

  it('after a lost answer it corrects the copy that did land, without sending the old text again', async () => {
    stub.appendDelayMs = 5_000
    const saved = await plur.learnRouted('The first fact', { scope: SCOPE }, { remoteTimeoutMs: 200 })
    stub.appendDelayMs = 0
    await edit(saved.id, 'The edited fact')
    expect(await plur.flushOutbox({ force: true })).toMatchObject({ flushed: 1 })
    expect(stub.appendStatements).toEqual(['The first fact', 'The edited fact'])
    expect(stub.lastAppendBody).toMatchObject({ supersedes: ['ENG-SRV-001'] })
  })

  it('after an attempt that never landed it is simply the write, and the old text is not sent', async () => {
    stub.appendErrorResponse = { status: 503, body: 'down' }
    const saved = await plur.learnRouted('The first fact', { scope: SCOPE })
    await edit(saved.id, 'The edited fact')
    stub.appendErrorResponse = null
    expect(await plur.flushOutbox({ force: true })).toMatchObject({ flushed: 1 })
    expect(stub.appendStatements).toEqual(['The edited fact'])
    expect(stub.lastAppendBody).not.toHaveProperty('supersedes')
  })
})

describe('a scope taken over by another server (#1368)', () => {
  it('keeps the old server\'s queued write, says why, and the add reports it', async () => {
    const a = new StubServer(KEY), b = new StubServer(KEY)
    for (const s of [a, b]) { s.setMe({ scopes: [SCOPE] }); closers.push(() => s.stop()) }
    const [{ url: urlA }, { url: urlB }] = [await a.start(), await b.start()]
    open(urlA)
    a.appendErrorResponse = { status: 503, body: 'down' }
    await plur.learnRouted('Meant for the first server', { scope: SCOPE })
    const added = await plur.addRemoteStore({ url: urlB, token: KEY, scope: SCOPE, overwriteScope: true })
    expect(added).toMatchObject({ status: 'overwritten', stranded_outbox: 1 })
    expect(await plur.flushOutbox({ force: true })).toMatchObject({ flushed: 0, failed: 1 })
    expect(b.appendCalls).toBe(0)
    const [entry] = await plur.listOutbox()
    expect(entry).toMatchObject({ state: 'needs_action', store_changed: true })
    expect(entry.reason).toMatch(/another server/)
    // Back on the first server, it is delivered there.
    a.appendErrorResponse = null
    await plur.addRemoteStore({ url: urlA, token: KEY, scope: SCOPE, overwriteScope: true })
    expect(await plur.flushOutbox({ force: true })).toMatchObject({ flushed: 1 })
    expect(a.appendStatements).toEqual(['Meant for the first server'])
  })
})
