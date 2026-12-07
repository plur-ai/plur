/**
 * What the current rules forbid is not sent, also not as a retry. A move sends
 * the memory as it is at that moment, and retires only what it sent. A save that
 * replaces a memory on its own leaves a locked one alone, also on a team server.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur } from '../src/index.js'
import { storeRows, writeStoreRows } from './queued-rows.js'
import { recordingStubServer, type RecordingStubServer } from './recording-stub-server.js'

const TEAM = 'group:test', HOST = '10.20.30.40:5432'
let root: string, url: string, stub: RecordingStubServer, plur: Plur, all: Plur[]
const open = () => { const p = new Plur({ path: root, autoDiscover: false }); all.push(p); return p }
const edit = async (id: string, change: object) => expect(await open().updateEngram({ ...storeRows(root).find(r => r.id === id) as any, ...change })).toBe(true)
const posts = () => stub.requestLog.filter(r => r.method === 'POST' && r.path.endsWith('/engrams')).map(r => JSON.parse(r.body))
const active = () => storeRows(root).filter(r => r.status === 'active')
/** Answer the next saves as a server that already has the text. */
const alreadyHas = (id: string) => {
  const inner = stub as unknown as { handleRequest(q: any, r: any): void }
  const handle = inner.handleRequest.bind(stub)
  inner.handleRequest = (q, r) => {
    if (q.method !== 'POST') return handle(q, r)
    r.writeHead(200); r.end(JSON.stringify({ id, deduplicated: true }))
  }
}
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'plur-cx-')); all = []
  stub = recordingStubServer('k'); stub.honourIdempotency = true
  ;({ url } = await stub.start())
  config()
  plur = open()
})
const config = (extra: object = {}) => writeFileSync(join(root, 'config.yaml'), JSON.stringify({ index: false, embeddings: { enabled: false }, stores: [{ url, token: 'k', scope: TEAM, shared: true, ...extra }] }))
afterEach(async () => { for (const p of all) p.close(); await stub.stop(); rmSync(root, { recursive: true, force: true }) })

it('a retry does not repeat a body the scope\'s rules forbid now: the current version corrects what landed', async () => {
  config({ sensitivity: { forbid: [], allow: ['infra'] } })
  plur = open()
  stub.appendDelayMs = 400
  const s = await plur.learnRouted('The staging host is slow', { scope: TEAM, rationale: `seen on ${HOST}` }, { remoteTimeoutMs: 100 })
  await new Promise(r => setTimeout(r, 600)); stub.appendDelayMs = 0
  expect(posts()[0].rationale).toContain(HOST)
  config()
  writeStoreRows(root, storeRows(root).map(r => r.id === s.id ? { ...r, rationale: 'seen last week' } : r))
  stub.requestLog = []
  expect(await open().flushOutbox({ force: true })).toMatchObject({ flushed: 1 })
  expect(posts()).toMatchObject([{ rationale: 'seen last week', supersedes: ['ENG-SRV-001'] }])
})

describe('a move to a team scope', () => {
  it.each([['statement', { statement: 'A fact, corrected' }], ['rationale', { rationale: 'a better reason' }]])('edited (%s) while it is on the wire: the edit stays, and moving again replaces the copy', async (_n, change) => {
    const s = await plur.learn('A fact to move', { scope: 'global', rationale: 'a reason' })
    let once = false
    stub.appendHook = async () => { if (!once) { once = true; await edit(s.id, change) } }
    const { results: [r] } = await plur.rescope(s.id, TEAM)
    expect(r).toMatchObject({ status: 'error', new_id: 'ENG-SRV-001' })
    expect(r.error).toMatch(/edited.*run the same move again/s)
    expect(active()).toMatchObject([{ id: s.id, scope: 'global', ...change }])
    const p = open()
    // The old copy goes first (move-again.test.ts).
    expect((await p.rescope(s.id, TEAM)).results[0].error).toMatch(/plur outbox --flush/)
    await p.flushOutbox({ force: true })
    expect((await p.rescope(s.id, TEAM)).results[0]).toMatchObject({ status: 'rescoped', new_id: 'ENG-SRV-002' })
    await p.flushOutbox({ force: true })
    expect([1, 2].map(n => stub.getEngram(`ENG-SRV-00${n}`)?.status)).toEqual(['retired', 'active'])
    expect(posts().at(-1)).toMatchObject(change)
  })

  it.each([
    ['forgotten', (id: string) => open().forget(id, 'wrong', { force: true })],
    ['moved elsewhere', (id: string) => open().rescope(id, 'project:other')],
    ['edited', (id: string) => edit(id, { statement: 'Something else now' })],
    ['marked private', (id: string) => edit(id, { visibility: 'private' })],
  ] as Array<[string, (id: string) => Promise<unknown>]>)('%s just before the request: nothing is sent', async (_n, act) => {
    const s = await plur.learn('A fact to move', { scope: 'global' })
    // The last step before the request: extensions are asked.
    ;(plur as any)._writePass = async () => ({ ask: async () => { await act(s.id) }, committed() {} })
    const { results: [r] } = await plur.rescope(s.id, TEAM)
    expect(r.status).toBe('error')
    expect(posts()).toEqual([])
    // A withdrawn one is looked up once; nothing is there.
    const p = open()
    await p.flushOutbox({ force: true })
    expect(await p.listOutbox()).toEqual([])
  })

  it('the server already has the text, without this rationale: the memory stays here', async () => {
    stub.seedEngram({ id: 'ENG-SRV-800', scope: TEAM, status: 'active', data: { statement: 'Deploy on Tuesday', rationale: 'theirs' } })
    const s = await plur.learn('Deploy on Tuesday', { scope: 'global', rationale: 'the only copy of mine' })
    alreadyHas('ENG-SRV-800')
    const { results: [r] } = await plur.rescope(s.id, TEAM)
    expect(r).toMatchObject({ status: 'error', new_id: 'ENG-SRV-800' })
    expect(r.error).toMatch(/rationale/)
    expect(active()).toMatchObject([{ id: s.id }])
  })
})

it('a move to a local scope keeps a memory whose rationale the one there does not have', async () => {
  await plur.learn('Deploy on Tuesday', { scope: 'project:a', rationale: 'reason one' })
  const rows = storeRows(root)
  writeStoreRows(root, [...rows, ...['two', 'two', 'three'].map((n, i) => ({ ...rows[0], id: `ENG-2026-01-01-90${i}`, scope: `project:${i}`, rationale: `reason ${n}` }))])
  const p = open()
  const r = await p.rescope(['ENG-2026-01-01-900', 'ENG-2026-01-01-901', 'ENG-2026-01-01-902'], 'project:a')
  expect(r.results.map(x => x.status)).toEqual(['rescoped', 'deduped', 'rescoped'])
  expect(active().map(e => e.rationale).sort()).toEqual(['reason one', 'reason three', 'reason two'])
})

describe('an automatic replacement of a locked memory on a team server', () => {
  const locked = (commitment: string) => stub.seedEngram({ id: 'ENG-SRV-900', scope: TEAM, status: 'active', data: { statement: 'Deploy on Monday', commitment, locked_reason: 'owner' } })
  const save = (p: Plur) => p.learnRouted('Deploy on Friday', { scope: TEAM, supersedes: ['ENG-SRV-900'], supersedes_unless_locked: true })

  it.each(['cold', 'stale'])('%s cache: the new one waits as a draft, and replaces nothing', async cache => {
    locked(cache === 'stale' ? 'decided' : 'locked')
    if (cache === 'stale') {
      await (plur as any)._resolveRemoteStoreForScope(TEAM).load()
      ;(stub.getEngram('ENG-SRV-900')!.data as any).commitment = 'locked'
    }
    const e = await save(plur)
    expect(posts()).toEqual([])
    expect(e.commitment).toBe('draft')
    expect(e.relations?.supersedes ?? []).toEqual([])
    expect(stub.getEngram('ENG-SRV-900')?.status).toBe('active')
  })

  it('one that is not locked is replaced as before', async () => {
    locked('decided')
    await save(plur)
    expect(posts()).toMatchObject([{ statement: 'Deploy on Friday', supersedes: ['ENG-SRV-900'] }])
  })
})

it.skipIf(process.platform === 'win32').each(['cannot be created', 'is a file'])('a history folder that %s does not fail a save', async how => {
  rmSync(join(root, 'history'), { recursive: true, force: true })
  if (how === 'is a file') writeFileSync(join(root, 'history'), '')
  else symlinkSync(join(root, 'missing', 'folder'), join(root, 'history'))
  const p = open()
  const s = await p.learn('A fact saved without history', { scope: 'global' })
  expect(active()).toMatchObject([{ id: s.id }])
})

it('a locked memory on the server is spared when an unlocked one here has the same id', async () => {
  stub.seedEngram({ id: 'ENG-2026-01-01-900', scope: TEAM, status: 'active', data: { statement: 'Deploy on Monday', commitment: 'locked' } })
  const mine = await plur.learn('An unrelated fact', { scope: 'global' })
  writeStoreRows(root, storeRows(root).map(r => r.id === mine.id ? { ...r, id: 'ENG-2026-01-01-900' } : r))
  const p = open()
  ;(p as any)._noteSeenOnServer([{ id: 'ENG-2026-01-01-900', scope: TEAM }])
  const e = await p.learnRouted('Deploy on Friday', { scope: TEAM, supersedes: ['ENG-2026-01-01-900'], supersedes_unless_locked: true })
  expect(posts()).toEqual([])
  expect(e.commitment).toBe('draft')
})

it('moved to another local scope while the request is under way: it stays there, and the copy goes', async () => {
  const s = await plur.learn('A fact to move', { scope: 'global' })
  stub.appendHook = async () => { await open().rescope(s.id, 'project:other') }
  expect((await plur.rescope(s.id, TEAM)).results[0].status).toBe('error')
  expect(active()).toMatchObject([{ id: s.id, scope: 'project:other' }])
  await open().flushOutbox({ force: true })
  expect(stub.getEngram('ENG-SRV-001')?.status).toBe('retired')
})

const MORE: Record<string, object> = {
  anchors: { knowledge_anchors: [{ path: 'runbook.md' }] },
  example: { dual_coding: { example: 'for example, the May release' } },
  conditions: { measured_under: { hardware: 'a small server' } },
  exceptions: { contraindications: ['not during a freeze'] },
  body: { structured_data: { body: 'When: a deploy fails.' } },
  'no end date': { temporal: undefined },
}
describe.each(Object.keys(MORE))('the same text with more to say: %s', what => {
  const rows = async () => {
    await plur.learn('Deploy on Tuesday', { scope: 'project:a', ...(what === 'no end date' ? { valid_until: '2099-01-01' } : {}) })
    const [there] = storeRows(root)
    writeStoreRows(root, [there, { ...there, id: 'ENG-2026-01-01-901', scope: 'project:b', tags: ['x'], source: 'elsewhere', ...MORE[what] }, { ...there, id: 'ENG-2026-01-01-902', scope: 'project:c', tags: ['y'] }])
  }
  it('is not merged into the one without it; one with nothing more is', async () => {
    await rows()
    const r = await open().rescope(['ENG-2026-01-01-901', 'ENG-2026-01-01-902'], 'project:a')
    expect(r.results.map(x => x.status)).toEqual(['rescoped', 'deduped'])
  })
  it.skipIf(['exceptions', 'body'].includes(what))('nor retired for a server\'s copy without it', async () => {
    await rows()
    stub.seedEngram({ id: 'ENG-SRV-800', scope: TEAM, status: 'active', data: { statement: 'Deploy on Tuesday', ...(what === 'no end date' ? { valid_until: '2099-01-01' } : {}) } })
    alreadyHas('ENG-SRV-800')
    expect((await open().rescope('ENG-2026-01-01-901', TEAM)).results[0]).toMatchObject({ status: 'error', new_id: 'ENG-SRV-800' })
    expect(storeRows(root).find(r => r.id === 'ENG-2026-01-01-901')?.status).toBe('active')
  })
})

it.each([
  ['tags', { tags: [HOST] }], ['anchors', { knowledge_anchors: [{ path: HOST }] }], ['dual coding', { dual_coding: { example: HOST } }],
  ['attribution', { attribution: { asserted_by: HOST } }], ['provenance', { provenance: { origin: HOST, chain: [], license: 'cc0-1.0' } }],
  ['source', { source: HOST }], ['conditions', { measured_under: { hardware: HOST } }], ['domain', { domain: HOST }], ['lock reason', { locked_reason: HOST }],
])('a retry is scanned as it would be sent: %s', async (_n, field) => {
  stub.appendErrorResponse = { status: 503, body: 'down' }
  const s = await plur.learnRouted('A plain fact', { scope: TEAM })
  stub.appendErrorResponse = null; stub.requestLog = []
  writeStoreRows(root, storeRows(root).map((r: any) => r.id !== s.id ? r : { ...r, structured_data: { ...r.structured_data, _outbox: {
    ...r.structured_data._outbox, sends: 1, not_stored: 0, body: JSON.stringify({ ...JSON.parse(r.structured_data._outbox.body), ...field }), body_hash: 'older' } } }))
  expect(await open().flushOutbox({ force: true })).toMatchObject({ flushed: 1 })
  expect(posts()).toHaveLength(1)
  expect(JSON.stringify(posts())).not.toContain(HOST)
})

describe('content a team server is not sent', () => {
  const body = 'When: a deploy fails. Do: roll back first.'
  const full = { rationale: 'a reason', tags: ['ops'], domain: 'ops.deploy', structured_data: { body, kind: 'rule' } }

  it('a move does not retire the only copy, and names the parts', async () => {
    const s = await plur.learn('Roll back first', { scope: 'global', ...full } as never)
    for (const opts of [{ dry_run: true }, {}]) {
      const { results: [r] } = await plur.rescope(s.id, TEAM, opts)
      expect(r.status).toBe('error')
      expect(r.error).toMatch(/: body\b/)
    }
    expect(posts()).toEqual([])
    expect(active()).toMatchObject([{ id: s.id, structured_data: { body } }])
    // With the original kept, nothing is lost.
    expect((await plur.rescope(s.id, TEAM, { keep_local: true })).results[0].status).toBe('rescoped')
    expect(active()).toMatchObject([{ id: s.id, structured_data: { body } }])
  })

  it('nor does an upload', async () => {
    config({ scope: 'group:other' })
    const s = await open().learn('Roll back first', { scope: TEAM, ...full } as never)
    config()
    const { results: [r] } = await open().uploadLocal([s.id])
    expect(r).toMatchObject({ outcome: 'failed', error: expect.stringMatching(/^Not sent: .*: body\b/) })
    expect(posts()).toEqual([])
    expect(active()).toMatchObject([{ id: s.id, structured_data: { body } }])
  })

  it('a body added while a move is on the wire stays', async () => {
    const s = await plur.learn('Roll back first', { scope: 'global' })
    stub.appendHook = async () => { await edit(s.id, { structured_data: { body } }) }
    expect((await plur.rescope(s.id, TEAM)).results[0].status).toBe('error')
    expect(active()).toMatchObject([{ id: s.id, structured_data: { body } }])
  })

  it.each(['sent', 'queued'])('a direct team save (%s) says so in its answer', async how => {
    if (how === 'queued') stub.appendErrorResponse = { status: 503, body: 'down' }
    const s = await plur.learnRouted('Roll back first', { scope: TEAM, ...full } as never)
    expect(plur.deliveryOf(s, TEAM).warning).toMatch(/: body\b/)
    expect(plur.deliveryOf(await plur.learnRouted('Nothing more to say', { scope: TEAM, rationale: 'r' }), TEAM).warning).toBeUndefined()
  })

  it('an ordinary memory, pinned, dated, rated and linked, moves as before', async () => {
    const other = await plur.learn('Another fact', { scope: 'global' })
    const s = await plur.learn('Deploys need a canary', {
      scope: 'global', rationale: 'r', tags: ['a'], domain: 'x.y', memory_class: 'procedural', valid_until: '2099-01-01', related: [other.id],
      measured_under: { hardware: 'h' }, knowledge_anchors: [{ path: 'a.md' }], dual_coding: { example: 'e' }, pinned: true, session_episode_id: 'ep', session_id: 's', license: 'cc0-1.0',
    } as never)
    await plur.feedback(s.id, 'positive')
    expect((await plur.rescope(s.id, TEAM)).results[0]).toMatchObject({ status: 'rescoped' })
  })
})
