/**
 * A team save that was sent and got no answer may be on the server. When its
 * memory is then forgotten or marked private, the copy there has to go too, and
 * the pending removal stays listed until the server confirms. Two flushes at
 * once do not erase each other's record of what was sent.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { MemoryPrimaryStore, Plur } from '../src/index.js'
import { mayHaveLanded } from '../src/outbox-write.js'
import { backgroundPushesSettled } from './helpers/background-pushes.js'
import { storeRows, writeStoreRows } from './queued-rows.js'
import { recordingStubServer, type RecordingStubServer } from './recording-stub-server.js'

const KEY = 'withdrawn-fixture-key', SCOPE = 'group:test'
let root: string, stub: RecordingStubServer, plur: Plur, other: Plur | undefined
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'plur-withdrawn-'))
  stub = recordingStubServer(KEY); stub.honourIdempotency = true
  const { url } = await stub.start()
  writeFileSync(join(root, 'config.yaml'), JSON.stringify({ index: false, embeddings: { enabled: false }, stores: [{ url, token: KEY, scope: SCOPE }] }))
  plur = new Plur({ path: root, autoDiscover: false })
})
afterEach(async () => { plur.close(); other?.close(); other = undefined; await stub.stop(); rmSync(root, { recursive: true, force: true }) })

const update = async (p: Plur, id: string, change: Record<string, unknown>) => expect(await p.updateEngram({ ...(await p.getById(id))!, ...change })).toBe(true)
/** Saved, stored by the server, and the answer lost. */
const landedUnheard = async () => {
  stub.appendDelayMs = 3_000
  const s = await plur.learnRouted('A fact to withdraw', { scope: SCOPE }, { remoteTimeoutMs: 300 })
  stub.appendDelayMs = 0
  expect(stub.engramCount).toBe(1)
  return s.id
}
let down = false
const listingFails = () => {
  down = true
  const inner = stub as unknown as { handleRequest(q: any, r: any): void }
  const handle = inner.handleRequest.bind(stub)
  inner.handleRequest = (q, r) => {
    if (down && q.method === 'GET' && q.url.includes('/engrams?')) { r.writeHead(503); r.end('down'); return }
    handle(q, r)
  }
}
const removals = async () => (await plur.listOutbox()).filter(e => e.kind === 'retire')

const WITHDRAW: Record<string, (id: string) => Promise<unknown>> = {
  'a forget': id => plur.forget(id, 'wrong', { scope: 'primary', force: true }),
  'a private mark': id => update(plur, id, { visibility: 'private' }),
  'a move to a local scope': id => plur.rescope(id, 'local'),
  'a status update to retired': id => update(plur, id, { status: 'retired' }),
}

describe.each(Object.keys(WITHDRAW))('%s after a lost answer', how => {
  it('queues the removal, shows it until the server can be asked, then removes the copy', async () => {
    const id = await landedUnheard()
    await WITHDRAW[how](id)
    expect(await removals()).toHaveLength(1)
    listingFails()
    await plur.flushOutbox({ force: true })
    expect(stub.getEngram('ENG-SRV-001')?.status).toBe('active')
    expect(await removals()).toMatchObject([{ id }])
    down = false
    await plur.flushOutbox({ force: true })
    expect(stub.getEngram('ENG-SRV-001')?.status).toBe('retired')
    expect(await removals()).toEqual([])
    expect(stub.appendStatements).toEqual(['A fact to withdraw'])
  })
})

it('a send that never landed: the removal clears once the server says so', async () => {
  stub.appendErrorResponse = { status: 500, body: 'x' }
  const s = await plur.learnRouted('A fact to withdraw', { scope: SCOPE })
  stub.appendErrorResponse = null
  await WITHDRAW['a forget'](s.id)
  expect(await removals()).toHaveLength(1)
  await plur.flushOutbox({ force: true })
  expect(await plur.listOutbox()).toEqual([])
  expect(stub.deleteCalls).toBe(0)
})

it('a send the server refused needs no removal', async () => {
  stub.appendErrorResponse = { status: 403, body: 'no' }
  const s = await plur.learnRouted('A fact to withdraw', { scope: SCOPE })
  await WITHDRAW['a forget'](s.id)
  expect(await plur.listOutbox()).toEqual([])
})

it('an earlier version the server is known to hold goes as well', async () => {
  const id = await landedUnheard()
  await update(plur, id, { statement: 'An edited fact' })
  stub.appendErrorResponse = { status: 500, body: 'x' }
  await plur.flushOutbox({ force: true })
  stub.appendErrorResponse = null
  await WITHDRAW['a forget'](id)
  await plur.flushOutbox({ force: true })
  expect(stub.getEngram('ENG-SRV-001')?.status).toBe('retired')
  expect(await plur.listOutbox()).toEqual([])
})

it('a server that keeps no keys: an identical memory is not deleted, and the removal stays listed as needing a person', async () => {
  const id = await landedUnheard()
  delete (stub.getEngram('ENG-SRV-001')!.data as any).idempotency_key
  await WITHDRAW['a forget'](id)
  await plur.flushOutbox({ force: true })
  expect(stub.deleteCalls).toBe(0)
  const [entry] = await removals()
  expect(entry.state).toBe('needs_action')
  expect(entry.reason).toContain('ENG-SRV-001')
  // Retired there by hand: confirmed gone.
  ;(stub as any).engrams.get('ENG-SRV-001').status = 'retired'
  await plur.flushOutbox({ force: true })
  expect(await removals()).toEqual([])
})

it('the owner can dismiss a removal that cannot be settled; nothing is sent, and nobody else can', async () => {
  const id = await landedUnheard()
  delete (stub.getEngram('ENG-SRV-001')!.data as any).idempotency_key
  await WITHDRAW['a forget'](id)
  await expect(plur.dismissRemoval(id, { ownerConfirmed: true })).rejects.toThrow(/no removal that waits/)
  await plur.flushOutbox({ force: true })
  expect(await plur.pendingRemoval(id)).toMatchObject({ scope: SCOPE, rows: [{ id: 'ENG-SRV-001', statement: 'A fact to withdraw' }] })
  await expect(plur.dismissRemoval(id)).rejects.toThrow(/owner/)
  stub.requestLog = []
  expect(await plur.dismissRemoval(id, { ownerConfirmed: true })).toEqual(['ENG-SRV-001'])
  expect(stub.requestLog).toEqual([])
  expect(await plur.listOutbox()).toEqual([])
  expect(stub.getEngram('ENG-SRV-001')?.status).toBe('active')
  expect((await plur.getEngramHistory(id)).map(e => e.event)).toContain('removal_dismissed')
})

it.each(['a move to a local scope', 'a status update to retired'])('a store passed in: %s queues the removal too', async how => {
  plur.close()
  plur = new Plur({ path: root, autoDiscover: false, store: new MemoryPrimaryStore() })
  const id = await landedUnheard()
  await WITHDRAW[how](id)
  expect(await removals()).toHaveLength(1)
})

describe('two flushes at once', () => {
  it('a refusal recorded from an older read does not erase the mark of the send that follows', async () => {
    stub.appendErrorResponse = { status: 401, body: 'no' }
    await plur.learnRouted('First in line', { scope: SCOPE })
    const s = await plur.learnRouted('Version one', { scope: SCOPE })
    stub.appendErrorResponse = null
    other = new Plur({ path: root, autoDiscover: false })
    // `other` has read the rows before this flush marks them, and goes on once the first request is on the wire.
    let go!: () => void, ready!: () => void
    const gate = new Promise<void>(r => { go = r }), isReady = new Promise<void>(r => { ready = r })
    const prepare = (other as any)._persistMissingOutboxKeys.bind(other)
    ;(other as any)._persistMissingOutboxKeys = async (p: unknown) => { ready(); await gate; return prepare(p) }
    const theirs = other.flushOutbox({ force: true })
    await isReady
    let n = 0, edited = false
    stub.appendHook = async () => {
      if (n++ === 0) {
        stub.appendErrorByScope = { [SCOPE]: { status: 401, body: 'no' } }
        go(); await theirs
        stub.appendErrorByScope = {}
      } else if (n > 2 && !edited) {
        // "Version one" is on the wire; it is edited, and its answer is lost.
        edited = true
        await update(other!, s.id, { statement: 'Version two' })
        stub.holdNextAppend()
      }
    }
    await plur.flushOutbox({ force: true, timeoutMs: 4_000 })
    expect(edited).toBe(true)
    await other.flushOutbox({ force: true })
    const one = stub.requestLog.length && [...Array(9).keys()].map(i => `ENG-SRV-00${i + 1}`).find(id => stub.getEngram(id)?.data.statement === 'Version one')
    expect(stub.lastAppendBody).toMatchObject({ statement: 'Version two', supersedes: [one] })
  }, 20_000)

  it('a refusal one of them got does not clear a send the other lost', async () => {
    stub.appendErrorResponse = { status: 401, body: 'no' }
    await plur.learnRouted('Version one', { scope: SCOPE })
    stub.appendErrorResponse = null
    other = new Plur({ path: root, autoDiscover: false })
    let go!: () => void, ready!: () => void
    const gate = new Promise<void>(r => { go = r }), isReady = new Promise<void>(r => { ready = r })
    const prepare = (other as any)._persistMissingOutboxKeys.bind(other)
    ;(other as any)._persistMissingOutboxKeys = async (p: unknown) => { const r = await prepare(p); ready(); await gate; return r }
    const theirs = other.flushOutbox({ force: true })
    await isReady
    stub.appendDelayMs = 3_000
    await plur.flushOutbox({ force: true, timeoutMs: 300 })
    stub.appendDelayMs = 0
    stub.appendErrorResponse = { status: 401, body: 'no' }
    go(); await theirs
    expect(mayHaveLanded(storeRows(root)[0].structured_data._outbox)).toBe(true)
  }, 20_000)
})

describe('withdrawn while another process is sending it', () => {
  it.each(['a forget', 'a private mark'])('%s: the copy that lands unheard is still removed', async how => {
    stub.appendErrorResponse = { status: 401, body: 'no' }
    const s = await plur.learnRouted('A fact to withdraw', { scope: SCOPE })
    stub.appendErrorResponse = null
    other = new Plur({ path: root, autoDiscover: false })
    let once = false
    stub.appendHook = async () => {
      if (once) return
      once = true
      // On the wire, not stored yet: withdrawn, and the server asked, by another process.
      if (how === 'a forget') await other!.forget(s.id, 'wrong', { scope: 'primary', force: true })
      else await update(other!, s.id, { visibility: 'private' })
      await other!.flushOutbox({ force: true })
      stub.holdNextAppend()
    }
    await plur.flushOutbox({ force: true, timeoutMs: 2_500 })
    expect(stub.getEngram('ENG-SRV-001')?.status).toBe('active')
    expect(await removals()).toHaveLength(1)
    await other.flushOutbox({ force: true })
    expect(stub.getEngram('ENG-SRV-001')?.status).toBe('retired')
    expect(await removals()).toEqual([])
  }, 20_000)

  it('a sender that loses its answer lists the removal again if it was settled meanwhile', async () => {
    stub.appendErrorResponse = { status: 401, body: 'no' }
    const s = await plur.learnRouted('A fact to withdraw', { scope: SCOPE })
    stub.appendErrorResponse = null
    let once = false
    stub.appendHook = async () => {
      if (once) return
      once = true
      await plur.forget(s.id, 'wrong', { scope: 'primary', force: true })
      writeStoreRows(root, storeRows(root).map(r => ({ ...r, structured_data: undefined })))
      stub.holdNextAppend()
    }
    await plur.flushOutbox({ force: true, timeoutMs: 2_500 })
    expect(await removals()).toHaveLength(1)
  }, 20_000)
})

it.each(['flush', 'learn'] as const)('a memory the server already had (answered to a %s) is not replaced by a correction of ours', async via => {
  stub.seedEngram({ id: 'ENG-SRV-800', scope: SCOPE, status: 'active', data: { statement: 'A shared fact', idempotency_key: 'a-teammates-key' } })
  const inner = stub as unknown as { handleRequest(q: any, r: any): void }
  const handle = inner.handleRequest.bind(stub)
  let answer = via === 'learn' ? 1 : 0
  inner.handleRequest = (q, r) => {
    if (q.method !== 'POST' || answer-- !== 1) return handle(q, r)
    r.writeHead(200); r.end(JSON.stringify({ id: 'ENG-SRV-800', deduplicated: true }))
  }
  let first: { id: string }
  if (via === 'flush') {
    stub.appendErrorResponse = { status: 503, body: 'down' }
    first = await plur.learnRouted('A shared fact', { scope: SCOPE })
    await plur.learnRouted('My correction of it', { scope: SCOPE, supersedes: [first.id] })
    stub.appendErrorResponse = null
    answer = 1
  } else {
    first = await plur.learn('A shared fact', { scope: SCOPE })
    await backgroundPushesSettled(root)
    await plur.learnRouted('My correction of it', { scope: SCOPE, supersedes: [first.id] })
  }
  await plur.flushOutbox({ force: true })
  expect(stub.lastAppendBody).toMatchObject({ statement: 'My correction of it' })
  expect(stub.lastAppendBody).not.toHaveProperty('supersedes')
})
