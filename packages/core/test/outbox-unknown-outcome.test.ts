/**
 * A send nobody heard back from stays "may have landed" until the server says
 * otherwise, so an edit after it corrects that copy instead of adding a second
 * one. And a queued write that cannot leave is reported, not retried for ever.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur } from '../src/index.js'
import { PER_WRITE_FAILURE_LIMIT } from '../src/remote-failure.js'
import { storeRows, writeStoreRows } from './queued-rows.js'
import { recordingStubServer, type RecordingStubServer } from './recording-stub-server.js'

const KEY = 'unknown-outcome-fixture-key', SCOPE = 'group:test'
let root: string, stub: RecordingStubServer, plur: Plur
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'plur-unknown-'))
  stub = recordingStubServer(KEY); stub.honourIdempotency = true
  const { url } = await stub.start()
  writeFileSync(join(root, 'config.yaml'), JSON.stringify({ index: false, embeddings: { enabled: false }, stores: [{ url, token: KEY, scope: SCOPE }] }))
  plur = new Plur({ path: root, autoDiscover: false })
})
afterEach(async () => { plur.close(); await stub.stop(); rmSync(root, { recursive: true, force: true }) })

const edit = async (id: string, statement: string) => expect(await plur.updateEngram({ ...(await plur.getById(id))!, statement })).toBe(true)
const lostAnswer = async (run: () => Promise<unknown>) => { stub.appendDelayMs = 3_000; await run(); stub.appendDelayMs = 0 }
/** Answer some requests differently. */
const intercept = (answer: (method: string, url: string) => { status: number; json: unknown } | undefined) => {
  const inner = stub as unknown as { handleRequest(q: any, r: any): void }
  const handle = inner.handleRequest.bind(stub)
  inner.handleRequest = (q, r) => {
    const a = answer(q.method, q.url)
    if (!a) return handle(q, r)
    r.writeHead(a.status, { 'Content-Type': 'application/json' }); r.end(JSON.stringify(a.json))
  }
}
const refused = { status: 401, body: 'no' }

describe('never two live copies after an edit', () => {
  it('first attempt refused, then one that landed unheard', async () => {
    stub.appendErrorResponse = refused
    const s = await plur.learnRouted('First version', { scope: SCOPE })
    stub.appendErrorResponse = null
    await lostAnswer(() => plur.flushOutbox({ force: true, timeoutMs: 300 }))
    expect(stub.engramCount).toBe(1)
    await edit(s.id, 'Second version')
    await plur.flushOutbox({ force: true })
    expect(stub.lastAppendBody).toMatchObject({ statement: 'Second version', supersedes: ['ENG-SRV-001'] })
  })

  it('killed after the send, then refused', async () => {
    stub.appendErrorResponse = { status: 503, body: 'down' }
    const s = await plur.learnRouted('First version', { scope: SCOPE })
    stub.appendErrorResponse = null
    // What a process killed right after its first send leaves: the send landed, no attempt is recorded.
    const rows = storeRows(root)
    const ob = rows[0].structured_data._outbox
    rows[0].structured_data._outbox = { ...ob, attempt_count: 0, last_error: '', last_status: undefined }
    writeStoreRows(root, JSON.parse(JSON.stringify(rows)))
    stub.seedEngram({ id: 'ENG-SRV-900', scope: SCOPE, status: 'active', data: { statement: 'First version', idempotency_key: ob.idempotency_key } })
    stub.appendErrorResponse = refused
    await plur.flushOutbox({ force: true })
    stub.appendErrorResponse = null
    await edit(s.id, 'Second version')
    await plur.flushOutbox({ force: true })
    expect(stub.lastAppendBody).toMatchObject({ statement: 'Second version', supersedes: ['ENG-SRV-900'] })
  })

  it('the look-up fails: the edit waits, and is sent as a correction once the server can be asked', async () => {
    let s!: { id: string }
    await lostAnswer(async () => { s = await plur.learnRouted('First version', { scope: SCOPE }, { remoteTimeoutMs: 300 }) })
    await edit(s.id, 'Second version')
    let down = true
    intercept((method, url) => down && method === 'GET' && url.includes('/engrams?') ? { status: 503, json: {} } : undefined)
    expect(await plur.flushOutbox({ force: true })).toMatchObject({ flushed: 0, failed: 1 })
    expect(stub.appendStatements).toEqual(['First version'])
    down = false
    expect(await plur.flushOutbox({ force: true })).toMatchObject({ flushed: 1 })
    expect(stub.lastAppendBody).toMatchObject({ supersedes: ['ENG-SRV-001'] })
  })

  it('a listing cut short is a failed look-up too', async () => {
    let s!: { id: string }
    await lostAnswer(async () => { s = await plur.learnRouted('First version', { scope: SCOPE }, { remoteTimeoutMs: 300 }) })
    await edit(s.id, 'Second version')
    intercept((method, url) => method === 'GET' && url.includes('/engrams?') ? { status: 200, json: { rows: [], total_count: 5 } } : undefined)
    expect(await plur.flushOutbox({ force: true })).toMatchObject({ flushed: 0, failed: 1 })
  })

  it('a server that keeps no keys: an identical memory may be a teammate\'s, so it is left alone and reported', async () => {
    let s!: { id: string }
    await lostAnswer(async () => { s = await plur.learnRouted('First version', { scope: SCOPE }, { remoteTimeoutMs: 300 }) })
    delete (stub.getEngram('ENG-SRV-001')!.data as any).idempotency_key
    await edit(s.id, 'Second version')
    const r = await plur.flushOutbox({ force: true })
    expect(r).toMatchObject({ flushed: 1 })
    expect(stub.lastAppendBody).toMatchObject({ statement: 'Second version' })
    expect(stub.lastAppendBody).not.toHaveProperty('supersedes')
    expect(r.expired_warnings.join('\n')).toMatch(/possible duplicate.*ENG-SRV-001/)
    expect(stub.getEngram('ENG-SRV-001')?.status).toBe('active')
  })

  it('a teammate\'s identical memory with a key of its own is not ours, and not a possible duplicate', async () => {
    stub.seedEngram({ id: 'ENG-SRV-800', scope: SCOPE, status: 'active', data: { statement: 'First version', idempotency_key: 'a-teammates-key' } })
    let s!: { id: string }
    await lostAnswer(async () => { s = await plur.learnRouted('First version', { scope: SCOPE }, { remoteTimeoutMs: 300 }) })
    await edit(s.id, 'Second version')
    const r = await plur.flushOutbox({ force: true })
    expect(stub.lastAppendBody).toMatchObject({ supersedes: ['ENG-SRV-001'] })
    expect(r.expired_warnings).toEqual([])
  })

  it('two versions that both landed unheard are both corrected', async () => {
    let s!: { id: string }
    await lostAnswer(async () => { s = await plur.learnRouted('First version', { scope: SCOPE }, { remoteTimeoutMs: 300 }) })
    await edit(s.id, 'Second version')
    await lostAnswer(() => plur.flushOutbox({ force: true, timeoutMs: 1_000 }))
    expect(stub.engramCount).toBe(2)
    await edit(s.id, 'Third version')
    await plur.flushOutbox({ force: true })
    expect(stub.lastAppendBody).toMatchObject({ statement: 'Third version' })
    expect([...(stub.lastAppendBody!.supersedes as string[])].sort()).toEqual(['ENG-SRV-001', 'ENG-SRV-002'])
  })
})

describe('a write that cannot leave is reported', () => {
  it('an edited correction of a server memory is delivered', async () => {
    stub.seedEngram({ id: 'ENG-2026-01-01-007', scope: SCOPE, status: 'active', data: { statement: 'Old team fact' } })
    stub.appendErrorResponse = { status: 503, body: 'down' }
    const s = await plur.learnRouted('New team fact', { scope: SCOPE, supersedes: ['ENG-2026-01-01-007'] })
    await edit(s.id, 'New team fact, reworded')
    stub.appendErrorResponse = null
    expect(await plur.flushOutbox({ force: true })).toMatchObject({ flushed: 1 })
    expect(stub.lastAppendBody).toMatchObject({ statement: 'New team fact, reworded', supersedes: ['ENG-2026-01-01-007'] })
  })

  it('a correction whose target is gone needs a person', async () => {
    stub.appendErrorResponse = { status: 503, body: 'down' }
    const first = await plur.learnRouted('First', { scope: SCOPE })
    const second = await plur.learnRouted('Second', { scope: SCOPE, supersedes: [first.id] })
    expect((await plur.listOutbox()).find(e => e.id === second.id)).toMatchObject({ state: 'retrying' })
    writeStoreRows(root, storeRows(root).filter(r => r.id !== first.id))
    await plur.flushOutbox({ force: true })
    const [entry] = await plur.listOutbox()
    expect(entry).toMatchObject({ id: second.id, state: 'needs_action' })
    expect(entry.reason).toContain(first.id)
  })

  it('a host alternating between 500 and no answer is reported after five 500s', async () => {
    stub.appendErrorResponse = { status: 500, body: 'x' }
    await plur.learnRouted('A fact', { scope: SCOPE })
    for (let i = 1; i < PER_WRITE_FAILURE_LIMIT; i++) {
      stub.appendErrorResponse = { status: 503, body: 'x' }
      await plur.flushOutbox({ force: true })
      rmSync(join(root, 'cache', 'remote-health.json'), { force: true })
      stub.appendErrorResponse = { status: 500, body: 'x' }
      await plur.flushOutbox({ force: true })
    }
    expect((await plur.listOutbox())[0].state).toBe('needs_action')
    stub.appendErrorResponse = { status: 503, body: 'x' }
    await plur.flushOutbox({ force: true })
    expect((await plur.listOutbox())[0].state).toBe('needs_action')
  })
})

describe('the server answered with a memory it already had', () => {
  /** A teammate already has this text: the server stores nothing and names theirs. */
  const alreadyThere = (during: (id: string) => Promise<unknown>) => {
    stub.seedEngram({ id: 'ENG-SRV-800', scope: SCOPE, status: 'active', data: { statement: 'A shared fact', idempotency_key: 'a-teammates-key' } })
    const inner = stub as unknown as { handleRequest(q: any, r: any): void }
    const handle = inner.handleRequest.bind(stub)
    let first = true
    inner.handleRequest = (q, r) => {
      if (q.method !== 'POST' || !first) return handle(q, r)
      first = false
      void during(storeRows(root)[0].id).then(() => { r.writeHead(200); r.end(JSON.stringify({ id: 'ENG-SRV-800', deduplicated: true })) })
    }
  }
  const queue = async () => {
    stub.appendErrorResponse = { status: 503, body: 'down' }
    await plur.learnRouted('A shared fact', { scope: SCOPE })
    stub.appendErrorResponse = null
  }

  it('an edit made meanwhile does not replace it', async () => {
    await queue()
    alreadyThere(id => edit(id, 'My own version'))
    await plur.flushOutbox({ force: true })
    await plur.flushOutbox({ force: true })
    expect(stub.lastAppendBody).toMatchObject({ statement: 'My own version' })
    expect(stub.lastAppendBody).not.toHaveProperty('supersedes')
  })

  it.each(['forget', 'mark private'])('a %s made meanwhile does not retire it', async what => {
    await queue()
    alreadyThere(async id => what === 'forget' ? plur.forget(id, 'x', { scope: 'primary', force: true })
      : plur.updateEngram({ ...(await plur.getById(id))!, visibility: 'private' }))
    await plur.flushOutbox({ force: true })
    const r = await plur.flushOutbox({ force: true })
    expect(stub.deleteCalls).toBe(0)
    expect(r.expired_warnings.join('\n')).toContain('ENG-SRV-800')
    expect((await plur.listOutbox()).filter(e => e.kind === 'retire')).toEqual([])
  })
})
