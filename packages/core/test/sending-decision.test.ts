/**
 * Whether a memory may leave is decided by one rule, when it is queued and
 * again at the moment of sending: private, named readers, a draft. A move to a
 * team scope keeps a record of what it sent, so a copy that landed unheard is
 * settled by running the move again, or removed when the memory is withdrawn.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import yaml from 'js-yaml'
import { basename, join } from 'path'
import { execFileSync } from 'child_process'
import { MemoryPrimaryStore, Plur } from '../src/index.js'
import { storeRows, writeStoreRows } from './queued-rows.js'
import { recordingStubServer, type RecordingStubServer } from './recording-stub-server.js'

const TEAM = 'group:test', MARK = 'STAYSMARK'
const READERS = { readers: { mode: 'named', principals: ['ana'] } }
let root: string, stub: RecordingStubServer, plur: Plur, others: Plur[]
const open = (opts = {}) => { const p = new Plur({ path: root, autoDiscover: false, ...opts }); others.push(p); return p }
const edit = async (id: string, change: object, p = plur) => {
  const row = (await (p as any)._primaryStore.load()).find((e: any) => e.id === id)
  expect(await p.updateEngram({ ...row, ...change })).toBe(true)
}
const carrying = () => stub.requestLog.filter(r => r.body.includes(MARK)).length
const copy = (n = 1) => stub.getEngram(`ENG-SRV-00${n}`)
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'plur-sending-')); others = []
  stub = recordingStubServer('k'); stub.honourIdempotency = true
  const { url } = await stub.start()
  writeFileSync(join(root, 'config.yaml'), JSON.stringify({ index: false, embeddings: { enabled: false }, stores: [{ url, token: 'k', scope: TEAM, shared: true }] }))
  plur = open()
})
afterEach(async () => { for (const p of others) p.close(); await stub.stop(); rmSync(root, { recursive: true, force: true }) })

describe.each([['readers named', READERS], ['made a draft', { commitment: 'draft' }], ['marked private', { visibility: 'private' }]])('%s', (what, change) => {
  it('while a flush is under way: not sent, still here', async () => {
    stub.appendErrorResponse = { status: 503, body: 'down' }
    await plur.learnRouted('First in line', { scope: TEAM })
    const b = await plur.learnRouted(`${MARK} second`, { scope: TEAM })
    stub.appendErrorResponse = null; stub.requestLog = []
    let once = false
    stub.appendHook = async () => { if (!once) { once = true; await edit(b.id, change) } }
    await plur.flushOutbox({ force: true })
    await plur.flushOutbox({ force: true })
    expect(carrying()).toBe(0)
    expect(storeRows(root)).toMatchObject([{ id: b.id, ...change }])
    expect(await plur.listOutbox()).toMatchObject([{ id: b.id, state: 'needs_action' }])
  })

  it.skipIf(what === 'made a draft')('while its own text is on the wire: stays here, and the copy goes', async () => {
    stub.appendErrorResponse = { status: 503, body: 'down' }
    const a = await plur.learnRouted(`${MARK} fact`, { scope: TEAM })
    stub.appendErrorResponse = null
    let once = false
    stub.appendHook = async () => { if (!once) { once = true; await edit(a.id, change) } }
    await plur.flushOutbox({ force: true })
    expect(storeRows(root)).toMatchObject([{ id: a.id, ...change }])
    await plur.flushOutbox({ force: true })
    expect(copy()?.status).toBe('retired')
  })

  it.skipIf(what === 'made a draft')('after a send whose answer was lost: the copy goes', async () => {
    stub.appendDelayMs = 400
    const s = await plur.learnRouted(`${MARK} landed`, { scope: TEAM }, { remoteTimeoutMs: 100 })
    await new Promise(r => setTimeout(r, 600)); stub.appendDelayMs = 0
    expect(copy()?.status).toBe('active')
    await edit(s.id, change)
    await plur.flushOutbox({ force: true })
    expect(copy()?.status).toBe('retired')
    expect(storeRows(root)).toMatchObject([{ id: s.id, ...change }])
  })
})

describe('a move to a team scope whose answer is lost', () => {
  const lost = async (p = plur, opts = {}) => {
    const s = await p.learn(`${MARK} moved`, { scope: 'global' })
    const hold = stub.holdNextAppend()
    void hold.arrived.then(() => (stub as any).server.closeAllConnections())
    const { results: [r] } = await p.rescope(s.id, TEAM, opts)
    expect(r).toMatchObject({ status: 'error', outcome_unknown: true })
    expect(r.error).toMatch(/not known whether/)
    expect(r.error).not.toMatch(/failed/)
    expect(copy()?.status).toBe('active')
    return s.id
  }

  it('is settled by running the move again: one copy there, none here', async () => {
    const id = await lost()
    expect((await plur.rescope(id, TEAM)).results[0]).toMatchObject({ status: 'rescoped', new_id: 'ENG-SRV-001' })
    expect(stub.engramCount).toBe(1)
    expect(storeRows(root).find(r => r.id === id)).toMatchObject({ status: 'retired' })
    expect(existsSync(join(root, 'outbox.yaml.moves'))).toBe(false)
    await plur.flushOutbox({ force: true })
    expect(copy()?.status).toBe('active')
  })

  const WITHDRAW: Record<string, (id: string, p: Plur) => Promise<unknown>> = {
    'marked private': (id, p) => edit(id, { visibility: 'private' }, p),
    'readers named': (id, p) => edit(id, READERS, p),
    'forgotten': (id, p) => p.forget(id, 'wrong', { force: true }),
    'moved elsewhere': (id, p) => p.rescope(id, 'project:other'),
  }
  it.each(Object.keys(WITHDRAW).flatMap(how => [[how, 'file'], [how, 'passed in']]))('%s afterwards (store: %s): the copy is removed', async (how, kind) => {
    const p = kind === 'file' ? plur : open({ store: new MemoryPrimaryStore() })
    const id = await lost(p)
    await WITHDRAW[how](id, p)
    expect(await p.listOutbox()).toMatchObject([{ kind: 'retire' }])
    await p.flushOutbox({ force: true })
    expect(copy()?.status).toBe('retired')
    expect(await p.listOutbox()).toEqual([])
  })

  it('marked private in the file, by hand: the next flush removes the copy', async () => {
    const id = await lost()
    writeStoreRows(root, storeRows(root).map(r => r.id === id ? { ...r, visibility: 'private' } : r))
    await open().flushOutbox({ force: true })
    expect(copy()?.status).toBe('retired')
  })

  it('moved again and refused, then marked private: the first copy is still removed', async () => {
    const id = await lost()
    stub.appendErrorResponse = { status: 403, body: 'no' }
    expect((await plur.rescope(id, TEAM)).results[0].status).toBe('error')
    stub.appendErrorResponse = null
    await edit(id, { visibility: 'private' })
    await plur.flushOutbox({ force: true })
    expect(copy()?.status).toBe('retired')
  })

  it('the record is not shared through git', async () => {
    await lost()
    execFileSync('git', ['init', '-q', '--bare', join(root, '..', `${basename(root)}.git`)])
    await plur.sync(join(root, '..', `${basename(root)}.git`))
    expect(existsSync(join(root, 'outbox.yaml.moves'))).toBe(true)
    expect(execFileSync('git', ['-C', root, 'ls-files'], { encoding: 'utf8' })).not.toContain('moves')
    rmSync(join(root, '..', `${basename(root)}.git`), { recursive: true, force: true })
  })

  it('edited, then moved again: the new text is there once, the old copy goes', async () => {
    const id = await lost()
    await edit(id, { statement: `${MARK} moved and corrected` })
    // The old copy goes first (move-again.test.ts).
    expect((await plur.rescope(id, TEAM)).results[0].error).toMatch(/plur outbox --flush/)
    await plur.flushOutbox({ force: true })
    expect((await plur.rescope(id, TEAM)).results[0]).toMatchObject({ status: 'rescoped', new_id: 'ENG-SRV-002' })
    await plur.flushOutbox({ force: true })
    expect([copy(1)?.status, copy(2)?.status]).toEqual(['retired', 'active'])
  })
})

describe('an interrupted move is listed', () => {
  const save = async () => {
    const ids: string[] = []
    for (const t of ['one', 'two']) ids.push((await plur.learn(`Fact ${t} to move`, { scope: 'global' })).id)
    return ids
  }
  const asIfPid = (pid: number) => {
    const file = join(root, 'outbox.yaml.moves')
    const moves = JSON.parse(readFileSync(file, 'utf8'))
    for (const sends of Object.values<any>(moves)) for (const m of sends) m.pid = pid
    writeFileSync(file, JSON.stringify(moves))
  }

  it('by the outbox and its summary, with one command that settles it; not while its process runs', async () => {
    const ids = await save()
    ;(plur as any)._finishRescope = async () => { throw new Error('ended') }
    await plur.rescope(ids, TEAM, { keep_local: true }).catch(() => {})
    const p = open()
    expect(await p.listOutbox()).toEqual([])          // this process is alive
    asIfPid(2 ** 22 + 12345)                          // above the largest pid
    const command = `rescope ${ids.join(' ')} --to ${TEAM} --keep-local`
    expect(await p.listOutbox()).toMatchObject(ids.map(id => ({ id, kind: 'move', target_scope: TEAM, state: 'needs_action', next_step: expect.stringContaining(command) })))
    expect(await p.outboxSummary()).toMatchObject({ needs_action: 2, scopes: [{ scope: TEAM, count: 2, reason: expect.stringMatching(/move .* interrupted/) }] })
    expect((await p.status()).outbox_needs_action).toBe(2)
    await p.rescope(ids, TEAM, { keep_local: true })
    expect(await p.listOutbox()).toEqual([])
  })

  it('a process id in use again by something else does not hide it', async () => {
    const ids = await save()
    ;(plur as any)._finishRescope = async () => { throw new Error('ended') }
    await plur.rescope(ids, TEAM).catch(() => {})
    const old = new Date(Date.now() - 3_600_000)
    utimesSync(join(root, 'outbox.yaml.moves'), old, old)
    expect(await open().listOutbox()).toHaveLength(2)
  })

  it('a lost answer is listed at once, and not while the move is under way', async () => {
    const s = await plur.learn('Fact to move', { scope: 'global' })
    const hold = stub.holdNextAppend()
    const during = hold.arrived.then(async () => {
      const listed = await open().listOutbox()
      ;(stub as any).server.closeAllConnections()
      return listed
    })
    await plur.rescope(s.id, TEAM)
    expect(await during).toEqual([])
    expect(await plur.listOutbox()).toMatchObject([{ id: s.id, kind: 'move' }])
    await plur.forget(s.id, 'wrong', { force: true })
    expect(await plur.listOutbox()).toMatchObject([{ id: s.id, kind: 'retire' }])
  })
})

describe('an interrupted move whose memory is gone from this machine', () => {
  const gone = async () => {
    const s = await plur.learn('Fact moved away', { scope: 'global' })
    await plur.learn('Another fact', { scope: 'global' })
    const hold = stub.holdNextAppend()
    void hold.arrived.then(() => (stub as any).server.closeAllConnections())
    await plur.rescope(s.id, TEAM)
    const file = join(root, 'engrams.yaml')
    writeFileSync(file, yaml.dump({ engrams: (yaml.load(readFileSync(file, 'utf8')) as any).engrams.filter((e: any) => e.id !== s.id) }))
    return s.id
  }
  const listed = (id: string) => [{ id, kind: 'move', target_scope: TEAM, state: 'needs_action', next_step: expect.stringMatching(new RegExp(`outbox --dismiss ${id}.*forget ${id}`)) }]

  it('stays listed, through a flush too; forgetting it removes the copy', async () => {
    const id = await gone(), p = open()
    await p.flushOutbox({ force: true })
    expect(await p.listOutbox()).toMatchObject(listed(id))
    await p.forget(id)
    expect(await p.listOutbox()).toMatchObject([{ id, kind: 'retire' }])
    await p.flushOutbox({ force: true })
    expect(copy()?.status).toBe('retired')
    expect(await p.listOutbox()).toEqual([])
  })

  it('the owner can keep the copy: nothing is sent, and it is settled', async () => {
    const id = await gone(), p = open()
    expect(await p.pendingRemoval(id)).toMatchObject({ scope: TEAM, moved: true, rows: [{ id: 'ENG-SRV-001', statement: 'Fact moved away' }] })
    await expect(p.dismissRemoval(id)).rejects.toThrow(/owner/)
    stub.requestLog = []
    await p.dismissRemoval(id, { ownerConfirmed: true })
    expect(stub.requestLog).toEqual([])
    expect(await p.listOutbox()).toEqual([])
    expect(copy()?.status).toBe('active')
    expect(existsSync(join(root, 'outbox.yaml.moves'))).toBe(false)
  })

  it('a folder that does not show this machine\'s memories lists none of them', async () => {
    const id = await gone(), p = open(), work = join(root, 'work')
    mkdirSync(work)
    writeFileSync(join(root, 'folders.yaml'), JSON.stringify({ version: 1, folders: [{ path: work, plur: 'remote-only', scope: TEAM }] }))
    const bound = open(); bound.bindFolder(work)
    expect(await bound.listOutbox()).toEqual([])
    expect(await p.listOutbox()).toMatchObject(listed(id))
  })
})

describe('withdrawn while a move has it on the wire', () => {
  it.each([['private', { visibility: 'private' }], ['readers', READERS]])('%s: not moved, and the copy goes', async (_n, change) => {
    const s = await plur.learn(`${MARK} moving`, { scope: 'global' })
    stub.appendHook = async () => { await edit(s.id, change) }
    const { results: [r] } = await plur.rescope(s.id, TEAM)
    expect(r.status).toBe('error')
    expect(storeRows(root)).toMatchObject([{ id: s.id, status: 'active', ...change }])
    await plur.flushOutbox({ force: true })
    expect(copy()?.status).toBe('retired')
  })
})

it('a refused move leaves no record behind', async () => {
  const s = await plur.learn(`${MARK} refused`, { scope: 'global' })
  stub.appendErrorResponse = { status: 403, body: 'no' }
  const { results: [r] } = await plur.rescope(s.id, TEAM)
  expect(r.status).toBe('error')
  expect(r).not.toHaveProperty('outcome_unknown')
  expect(existsSync(join(root, 'outbox.yaml.moves'))).toBe(false)
})

it('a process that ended in the middle of a batch: moving them again leaves each on one side', async () => {
  const ids = []
  for (const t of ['one', 'two', 'three']) ids.push((await plur.learn(`Fact ${t} to move`, { scope: 'global' })).id)
  // Two pushes land; nothing after them is written here.
  ;(plur as any)._finishRescope = async () => { throw new Error('ended') }
  const ended = plur.rescope(ids.slice(0, 2), TEAM).catch(() => {})
  await ended
  expect(storeRows(root).filter(r => r.status === 'active')).toHaveLength(3)
  expect((await open().rescope(ids, TEAM)).success).toBe(true)
  expect(stub.engramCount).toBe(3)
  expect(storeRows(root).filter(r => r.status === 'active')).toEqual([])
})
