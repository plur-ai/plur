/**
 * A memory's private mark counts at the moment of sending, on every request
 * that carries its text, and text from a local file store goes to no server.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur } from '../src/index.js'
import { RemoteStore } from '../src/store/remote-store.js'
import { backgroundPushesSettled } from './helpers/background-pushes.js'
import { storeRows } from './queued-rows.js'
import { recordingStubServer, type RecordingStubServer } from './recording-stub-server.js'

const KEY = 'send-time-fixture-key', SCOPE = 'group:test', MARK = 'PRIVATEMARK'
let root: string, stub: RecordingStubServer, url: string, plur: Plur
const configure = (extra: unknown[] = []) => writeFileSync(join(root, 'config.yaml'), JSON.stringify({
  index: false, embeddings: { enabled: false }, stores: [{ url, token: KEY, scope: SCOPE, shared: true }, ...extra],
}))
const reopen = () => { plur?.close(); plur = new Plur({ path: root, autoDiscover: false }) }
const carrying = () => stub.requestLog.filter(r => r.body.includes(MARK)).map(r => `${r.method} ${r.path}`)
const mark = async (id: string) => {
  expect(await plur.updateEngram({ ...(await plur.getById(id))!, visibility: 'private' })).toBe(true)
}
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'plur-send-time-'))
  stub = recordingStubServer(KEY); stub.honourIdempotency = true
  url = (await stub.start()).url
  configure(); reopen()
})
afterEach(async () => {
  await backgroundPushesSettled(root).catch(() => {})
  plur.close(); await stub.stop(); rmSync(root, { recursive: true, force: true })
})

describe('marked private while a flush runs', () => {
  it('before its own turn: it is not sent and stays here', async () => {
    stub.appendErrorResponse = { status: 503, body: 'down' }
    await plur.learnRouted('First fact', { scope: SCOPE })
    const b = await plur.learnRouted(`${MARK} second`, { scope: SCOPE })
    stub.appendErrorResponse = null; stub.requestLog = []
    let done = false
    stub.appendHook = async () => { if (!done) { done = true; await mark(b.id) } }
    expect(await plur.flushOutbox({ force: true })).toMatchObject({ flushed: 1 })
    expect(carrying()).toEqual([])
    expect(storeRows(root)).toMatchObject([{ id: b.id, visibility: 'private' }])
    // The flush was about to send it, so the server is asked once; then only the held save is left.
    await plur.flushOutbox({ force: true })
    expect(await plur.listOutbox()).toMatchObject([{ id: b.id, kind: 'push', state: 'needs_action' }])
    expect(carrying()).toEqual([])
  })

  it('while its text is on the wire: the row stays here, and the copy on the server is retired', async () => {
    stub.appendErrorResponse = { status: 503, body: 'down' }
    const a = await plur.learnRouted(`${MARK} fact`, { scope: SCOPE })
    stub.appendErrorResponse = null
    let done = false
    stub.appendHook = async () => { if (!done) { done = true; await mark(a.id) } }
    await plur.flushOutbox({ force: true })
    expect(storeRows(root)).toMatchObject([{ id: a.id, visibility: 'private' }])
    await plur.flushOutbox({ force: true })
    expect(stub.getEngram('ENG-SRV-001')?.status).toBe('retired')
    // Released later, it is a new write: the server's answer for the old one is not taken for it.
    expect(await plur.flushOutbox({ force: true, includePrivate: true })).toMatchObject({ flushed: 1 })
    expect(stub.getEngram('ENG-SRV-002')?.status).toBe('active')
  })

  it('learn(): marked while its own push is on the wire', async () => {
    let done = false
    stub.appendHook = async () => { if (!done) { done = true; await mark(storeRows(root)[0].id) } }
    const a = await plur.learn(`${MARK} fact`, { scope: SCOPE })
    await backgroundPushesSettled(root)
    expect(storeRows(root)).toMatchObject([{ id: a.id, visibility: 'private' }])
    await plur.flushOutbox({ force: true })
    expect(stub.getEngram('ENG-SRV-001')?.status).toBe('retired')
  })

  it('learn(): marked between the save and its push', async () => {
    const claim = (plur as any)._claimOutboxEntry.bind(plur)
    ;(plur as any)._claimOutboxEntry = (id: string, keyFor: () => string) => {
      const rows = storeRows(root)
      if (rows[0].visibility !== 'private') {
        const other = new Plur({ path: root, autoDiscover: false }) as any
        rows[0].visibility = 'private'
        void other._queuedStore.load(); void other._queuedStore.save(rows)
        other.close()
      }
      return claim(id, keyFor)
    }
    await plur.learn(`${MARK} fact`, { scope: SCOPE })
    await backgroundPushesSettled(root)
    expect(carrying()).toEqual([])
    expect(storeRows(root)).toHaveLength(1)
  })
})

describe('a PATCH carries text too', () => {
  it('an update of a private row that left the primary store sends none of it', async () => {
    const saved = await plur.learn(`${MARK} local`, { scope: 'global', visibility: 'private' })
    const held = (await plur.getById(saved.id))!
    writeFileSync(join(root, 'engrams.yaml'), 'engrams: []\n')
    stub.requestLog = []
    await plur.updateEngram({ ...held, pinned: false }).catch(() => {})
    // Not even when the server has an unrelated memory under that id.
    stub.seedEngram({ id: saved.id, scope: SCOPE, status: 'active', data: { statement: 'Somebody else\'s fact' } })
    await expect(plur.updateEngram({ ...held, pinned: false })).rejects.toThrow(/private/)
    expect(carrying()).toEqual([])
    expect(stub.getEngram(saved.id)?.data.statement).toBe('Somebody else\'s fact')
  })

  it.each(['private', undefined] as const)('a failure report on a procedure in a local file store (visibility %s) is not sent to a server', async visibility => {
    const other = join(root, 'other'); mkdirSync(other)
    const p2 = new Plur({ path: other, autoDiscover: false })
    await p2.learn(`${MARK} procedure`, { scope: 'project:x', type: 'procedural', ...(visibility ? { visibility } : {}) } as never)
    p2.close()
    configure([{ path: join(other, 'engrams.yaml'), scope: 'project:x' }]); reopen()
    const row = (await plur.list()).find(e => e.statement.includes(MARK))!
    stub.requestLog = []
    expect(await plur.reportFailure(row.id, 'it failed', async () => `${MARK} improved`)).toMatchObject({ evolved: false })
    await plur.updateEngram(row).catch(() => {})
    const { id: _id, ...rest } = row as any
    await plur.updateEngram({ ...rest, id: rest._originalId ?? row.id }).catch(() => {})
    expect(stub.requestLog.filter(r => r.method !== 'GET')).toEqual([])
  })

  it('control: a server memory is still updated and evolved', async () => {
    stub.seedEngram({ id: 'ENG-2026-01-01-007', scope: SCOPE, status: 'active', data: { statement: 'Deploy with the script', type: 'procedural' } })
    await plur.warmRemoteCaches()
    const row = (await plur.list()).find(e => e.statement === 'Deploy with the script')!
    expect(await plur.reportFailure(row.id, 'it failed', async () => 'Deploy with the new script')).toMatchObject({ evolved: true })
    expect(stub.getEngram('ENG-2026-01-01-007')?.data.statement).toBe('Deploy with the new script')
  })

  it('the driver itself refuses private text and text from a file store', async () => {
    const store = new RemoteStore(url, KEY, SCOPE)
    const row = { id: 'ENG-1', scope: SCOPE, statement: MARK }
    stub.requestLog = []
    await expect(store.patch('ENG-1', { statement: MARK }, { ...row, visibility: 'private' } as never)).rejects.toThrow(/private/)
    await expect(store.patch('ENG-1', { statement: MARK, visibility: 'private' })).rejects.toThrow(/private/)
    await expect(store.patch('ENG-1', { statement: MARK }, { ...row, _storeScope: 'project:x' } as never)).rejects.toThrow(/file store/)
    await expect(store.append({ ...row, _storeScope: 'project:x' } as never)).rejects.toThrow(/file store/)
    expect(stub.requestLog).toEqual([])
  })
})
