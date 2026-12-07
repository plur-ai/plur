/**
 * A server that answers a text it already has with the memory it has. After a
 * move whose answer was lost, the original is kept while a copy there is, or
 * would be, due for removal: the memory is never gone from both sides.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Plur } from '../src/index.js'
import { storeRows } from './queued-rows.js'
import { recordingStubServer, type RecordingStubServer } from './recording-stub-server.js'

const TEAM = 'group:test'
let root: string, url: string, stub: RecordingStubServer, plur: Plur, all: Plur[], lose: boolean, during: (() => Promise<unknown>) | undefined
const open = () => { const p = new Plur({ path: root, autoDiscover: false }); all.push(p); return p }
const server = () => [...(stub as any).engrams.values()] as Array<{ id: string; status: string; data: any }>
const there = (text: string) => server().filter(e => e.status === 'active' && e.data.statement.startsWith(text))
const row = (id: string) => storeRows(root).find(r => r.id === id) as any
const edit = async (id: string, change: object, p = plur) => p.updateEngram({ ...row(id), ...change })
const flush = async (n = 2) => { for (let i = 0; i < n; i++) await plur.flushOutbox({ force: true }) }

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'plur-move-again-')); all = []; lose = false; during = undefined
  stub = recordingStubServer('k')
  ;({ url } = await stub.start())
  writeFileSync(join(root, 'config.yaml'), JSON.stringify({ index: false, embeddings: { enabled: false }, stores: [{ url, token: 'k', scope: TEAM, shared: true }] }))
  const inner = stub as any, handle = inner.handleRequest.bind(stub)
  inner.handleRequest = (q: any, r: any) => {
    if (q.method !== 'POST' || !q.url.endsWith('/engrams')) return handle(q, r)
    let text = ''
    q.on('data', (c: Buffer) => { text += c })
    q.on('end', async () => {
      const act = during; during = undefined
      await act?.()
      const body = JSON.parse(text), known = server().find(e => e.data.idempotency_key === body.idempotency_key) ?? server().find(e => e.status === 'active' && e.data.statement === body.statement)
      const id = known?.id ?? `ENG-SRV-${String(server().length + 1).padStart(4, '0')}`
      if (!known) stub.seedEngram({ id, scope: body.scope, status: 'active', data: body })
      if (lose) { lose = false; q.socket.destroy(); return }
      r.writeHead(200, { 'content-type': 'application/json' }); r.end(JSON.stringify({ id, ...(known ? { deduplicated: true } : {}) }))
    })
  }
  plur = open()
})
afterEach(async () => { for (const p of all) p.close(); await stub.stop(); rmSync(root, { recursive: true, force: true }) })

describe('a move that landed unheard, then', () => {
  const CHANGES: Record<string, (id: string) => Promise<unknown>> = {
    'nothing': async () => {},
    'a tag dropped': id => edit(id, { tags: ['a'] }),
    'private and back': async id => { await edit(id, { visibility: 'private' }); await edit(id, { visibility: undefined }) },
    'rated': async id => { for (let i = 0; i < 4; i++) await plur.feedback(id, 'positive') },
    'a new rationale': id => edit(id, { rationale: 'another' }),
    'the rationale removed': id => edit(id, { rationale: undefined }),
    'new words': id => edit(id, { statement: 'Moved fact, reworded' }),
  }
  it.each(Object.keys(CHANGES))('%s: the original stays until the first copy is settled, and then moves', async how => {
    const s = await plur.learn('Moved fact', { scope: 'global', tags: ['a', 'b'], rationale: 'a reason' })
    lose = true
    expect((await plur.rescope(s.id, TEAM)).results[0]).toMatchObject({ outcome_unknown: true })
    await CHANGES[how](s.id)
    const now = row(s.id)
    const { results: [r] } = await plur.rescope(s.id, TEAM)
    if (how === 'nothing') expect(r.status).toBe('rescoped')
    else {
      expect(r.error).toMatch(/may already be at "group:test".*plur outbox --flush/)
      expect(row(s.id).status).toBe('active')
      await flush(1)
      expect((await plur.rescope(s.id, TEAM)).results[0]).toMatchObject({ status: 'rescoped' })
    }
    await flush()
    expect(there('Moved fact').map(e => [e.data.statement, e.data.rationale])).toEqual([[now.statement, now.rationale]])
    expect(await plur.listOutbox()).toEqual([])
  })

  it('private and back while the second request is under way: the original stays', async () => {
    const s = await plur.learn('Moved fact', { scope: 'global' })
    during = () => CHANGES['private and back'](s.id)
    await plur.rescope(s.id, TEAM)
    await flush()
    expect(row(s.id).status === 'active' || there('Moved fact').length === 1).toBe(true)
  })
})

/** Numbers that look random and are the same on every run. */
const random = (seed: number) => () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648 }

it('100 sequences of moves, edits, ratings, withdrawals, flushes, lost answers and ended processes', async () => {
  const next = random(Number(process.env.PLUR_TEST_SEED ?? 7)), pick = <T>(of: T[]): T => of[Math.floor(next() * of.length)]
  const bad: string[] = []
  for (let i = 0; i < 100; i++) {
    const text = `Subject ${i * 7907} of the test`, log: string[] = []
    const s = await plur.learn(text, { scope: 'global', tags: ['a', 'b'], rationale: 'r' })
    let words = text, forgotten = false
    const change = async (how: string) => {
      log.push(how)
      const e = row(s.id)
      if (!e || e.status === 'retired') return
      if (how === 'edit') { const w = `${text} v${log.length}`; if (await edit(s.id, { statement: w })) words = w }
      else if (how === 'rationale') await edit(s.id, { rationale: `r${log.length}` })
      else if (how === 'tag') await edit(s.id, { tags: ['a'] })
      else if (how === 'rate') await plur.feedback(s.id, 'positive')
      else if (how === 'private') await edit(s.id, { visibility: 'private' })
      else if (how === 'back') await edit(s.id, { visibility: undefined })
      else if (how === 'forget') { await plur.forget(s.id, 'x', { force: true }); forgotten = true }
      else if (how === 'local') await open().rescope(s.id, pick(['local', 'project:x']))
      else if (how === 'flush') await plur.flushOutbox({ force: true })
    }
    const CHANGES = ['edit', 'rationale', 'tag', 'rate', 'private', 'back', 'back', 'forget', 'local', 'flush', 'flush']
    for (let n = 2 + Math.floor(next() * 5); n > 0; n--) {
      if (next() < 0.5) { await change(pick(CHANGES)); continue }
      const how = pick(['move', 'move', 'lost', 'lost', 'ended', 'copy'])
      log.push(how)
      if (next() < 0.4) { const a = pick(CHANGES), b = pick([...CHANGES, 'none']); during = async () => { await change(a); if (b !== 'none') await change(b) } }
      lose = how === 'lost'
      const p = open()
      if (how === 'ended') (p as any)._finishRescope = async () => { throw new Error('ended') }
      await p.rescope(s.id, TEAM, { keep_local: how === 'copy' }).catch(() => {})
      lose = false; during = undefined
      const moves = join(root, 'outbox.yaml.moves')
      if (how === 'ended' && existsSync(moves)) writeFileSync(moves, readFileSync(moves, 'utf8').replaceAll(`"pid":${process.pid}`, '"pid":4206649'))
      p.close()
    }
    for (let k = 0; k < 3; k++) await plur.flushOutbox({ force: true })
    const e = row(s.id), here = !!e && e.status !== 'retired'
    const copies = there(text)
    if (!forgotten && !here && !copies.some(c => c.data.statement === words)) bad.push(`${i} LOST: ${log.join(', ')}`)
    if (here) await plur.forget(s.id, 'done', { force: true })
  }
  expect(bad).toEqual([])
}, 600_000)
