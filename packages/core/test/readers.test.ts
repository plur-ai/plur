/** A memory can name who may read it (#2020): enforced on every read, and it does not leave for anyone else. */
import { afterEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur } from '../src/index.js'
import { blockKeyFor } from '../src/consolidate.js'
import { hasRestrictedReaders } from '../src/readers.js'
import { staysHere } from '../src/may-leave.js'
import { decideServe, type Requester } from '../src/serve-rule.js'
import { buildPgFilterClause as buildFilterClause } from '../src/storage-pg-shared.js'
import { RemoteStore } from '../src/store/remote-store.js'
import { sync } from '../src/sync.js'

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })
const open = (config = '', index = false): Plur => {
  const dir = mkdtempSync(join(tmpdir(), 'plur-readers-'))
  dirs.push(dir)
  writeFileSync(join(dir, 'config.yaml'), `embeddings:\n  enabled: false\nindex: ${index}\n${config}`)
  return new Plur({ path: dir, autoDiscover: false })
}
const by = (who: string) => ({ scope: 'project:home', attribution: { asserted_by: who } })
const Q = 'family dinner plan'

async function seed(plur: Plur) {
  const save = async (text: string, ctx: object) => (await plur.learn(`Family dinner plan ${text}`, ctx as never)).id
  return {
    anaOnly: await Promise.all([1, 2, 3, 4, 5].map(n => save(`dinner plan family surprise ${n}`, { ...by('ana'), readers: { mode: 'author' } }))),
    forBob: await save('with Bob', { ...by('ana'), readers: { mode: 'named', principals: ['bob'] } }),
    drivers: await save('pickup', { ...by('cleo'), readers: { mode: 'named', roles: ['driver'] } }),
    all: await save('at seven', by('cleo')),
  }
}
const reads = (p: Plur, requester: Requester | undefined, limit = 20) => Promise.all([
  p.recall(Q, { requester, limit }).then(r => r.map(e => e.id)),
  p.recallHybrid(Q, { requester, limit }).then(r => r.map(e => e.id)),
  p.list({ requester }).then(r => r.map(e => e.id)),
  p.inject(Q, { requester, mode: 'unified' }).then(r => r.injected_ids),
  p.inject(Q, { requester, mode: 'legacy' }).then(r => r.injected_ids),
])

describe('readers', () => {
  for (const index of [false, true]) {
    it(`each person is given what they may read, on every read (index: ${index})`, async () => {
      const plur = open('', index); const m = await seed(plur)
      const cases: Array<[Requester | undefined, string[]]> = [
        [{ principal: 'ana' }, [...m.anaOnly, m.forBob, m.all]],
        [{ principal: 'bob' }, [m.forBob, m.all]],
        [{ principal: 'cleo' }, [m.drivers, m.all]],
        [{ principal: 'dan', roles: ['driver'] }, [m.drivers, m.all]],
        [undefined, [m.all]],
      ]
      for (const [who, expected] of cases) for (const ids of await reads(plur, who)) expect(ids.sort(), JSON.stringify(who)).toEqual([...expected].sort())
    })
  }

  it('the limit counts memories the person may read', async () => {
    const plur = open(); const m = await seed(plur)
    for (const limit of [1, 2]) {
      expect(await plur.recall(Q, { requester: { principal: 'bob' }, limit })).toHaveLength(limit)
      for (const e of await plur.recall(Q, { requester: { principal: 'bob' }, limit })) expect([m.forBob, m.all]).toContain(e.id)
    }
  })

  it('by id, in a contradiction, in history and in the receipt, its text is not given either', async () => {
    const plur = open('provenance:\n  identity: bob\n'); const m = await seed(plur)
    const secret = m.anaOnly[0]
    expect(await plur.getById(secret)).toBeNull()
    expect((await plur.getById(m.forBob))?.id).toBe(m.forBob)
    expect(await plur.getByIds([secret])).toEqual([])
    const { records } = await plur.recordTensions([{ id_a: secret, id_b: m.all, statement_a: 'surprise', statement_b: 'x', confidence: 0.9, reason: 'surprise' }])
    expect(JSON.stringify(await plur.tensionsForDisplay(records))).not.toContain('surprise')
    expect(JSON.stringify(await plur.receipt())).not.toContain('surprise')
  })

  it('a correction that is not for the asker does not hide the memory everyone reads', async () => {
    const plur = open(); const m = await seed(plur)
    const fix = await plur.learn('Family dinner plan at eight, do not tell Bob', { ...by('ana'), readers: { mode: 'author' }, supersedes: [m.all] })
    expect((await plur.recall(Q, { requester: { principal: 'bob' } })).map(e => e.id)).toContain(m.all)
    const ana = (await plur.recall(Q, { requester: { principal: 'ana' } })).map(e => e.id)
    expect(ana).toContain(fix.id)
    expect(ana).not.toContain(m.all)
  })

  it('an open save of the same words is its own memory, and two people\'s private copies stay apart', async () => {
    const plur = open()
    const mine = await plur.learn('The gift is a bicycle', { ...by('ana'), readers: { mode: 'author' } })
    const again = await plur.learn('The gift is a bicycle', { ...by('ana'), readers: { mode: 'author' } })
    const bobs = await plur.learn('The gift is a bicycle', { ...by('bob'), readers: { mode: 'author' } })
    const openOne = await plur.learn('The gift is a bicycle', by('cleo'))
    const elsewhere = await plur.learn('The gift is a bicycle', { scope: 'global' })
    expect(again.id).toBe(mine.id)
    expect(new Set([mine.id, bobs.id, openOne.id]).size).toBe(3)
    expect(elsewhere.id).not.toBe(mine.id)
    expect((await plur.rowForChange(mine.id))).toMatchObject({ scope: 'project:home', readers: { mode: 'author' } })
  })

  it('readers that cannot be read count as restricted, exactly where the serving rule refuses them', () => {
    for (const readers of [{ mode: 'scope', principals: 42 }, { mode: 'scope', roles: [1] }, { mode: 'scope', principals: null }, ['scope'], null, 'scope', {}]) {
      expect(decideServe({ id: 'x', scope: 'global', status: 'active', readers } as never, { purpose: 'search', nowMs: 0 }).serve, JSON.stringify(readers)).toBe(false)
      expect(staysHere({ readers })?.why, JSON.stringify(readers)).toBe('readers')
    }
    for (const row of [{}, { readers: { mode: 'scope' } }, { readers: { mode: 'scope', principals: ['ana'] } }]) expect(staysHere(row)).toBeNull()
  })

  it('consolidation keeps memories for different people apart', () => {
    const row = (who: string, readers?: object) => blockKeyFor({ scope: 'global', attribution: { asserted_by: who }, ...(readers ? { readers } : {}) } as never)
    expect(new Set([row('ana'), row('ana', { mode: 'author' }), row('bob', { mode: 'author' }), row('ana', { mode: 'named', principals: ['ana', 'bob'] })]).size).toBe(4)
    expect(row('ana')).toBe(row('bob'))
  })

  it('refuses readers that could let nobody read it, or that cannot be read', async () => {
    const plur = open()
    await expect(plur.learn('x is y', { scope: 'global', readers: { mode: 'author' } })).rejects.toThrow(/identity/)
    await expect(plur.learn('x is y', { ...by('ana'), readers: { mode: 'named' } })).rejects.toThrow(/principals|roles/)
    await expect(plur.learn('x is y', { ...by('ana'), readers: { mode: 'friends' } as never })).rejects.toThrow(/readers/)
    expect(await plur.learn('x is y', { ...by('ana'), readers: { mode: 'scope' } })).not.toHaveProperty('readers')
  })

  it('is not written to a pack, a shared repository or a team server', async () => {
    const plur = open(); const pub = { ...by('ana'), visibility: 'public' as const }
    const secret = await plur.learn('The safe is behind the mirror', { ...pub, readers: { mode: 'named', principals: ['bob'] } })
    await plur.learn('The house has two floors', pub)
    const dir = plur.getStorageRoot()
    const out = join(dir, 'out')
    const res = plur.exportPack(await plur.list({ requester: { principal: 'ana' } }), out, { name: 'home', version: '1.0.0', license: 'cc0-1.0' })
    expect(res.not_served).toEqual([{ engram_id: secret.id, reason: 'not_a_reader' }])
    expect(readFileSync(join(out, 'engrams.yaml'), 'utf8')).not.toContain('mirror')
    const bare = mkdtempSync(join(tmpdir(), 'plur-readers-bare-')); dirs.push(bare)
    execFileSync('git', ['init', '--bare', '-q'], { cwd: bare })
    await sync(dir, bare, { remoteType: 'shared' })
    const pushed = execFileSync('git', ['show', 'HEAD:engrams.yaml'], { cwd: dir, encoding: 'utf8' })
    expect(pushed).toContain('two floors')
    expect(pushed).not.toContain('mirror')
    await expect(new RemoteStore('http://127.0.0.1:9', 'k', 'group:x').appendAndGetServerId(secret)).rejects.toThrow(/names its readers/)
    expect(hasRestrictedReaders(secret)).toBe(true)
  })

  it('a save for a team scope stays here, is not queued, and an upload or a move of it is refused', async () => {
    const plur = open('stores:\n  - url: http://127.0.0.1:9\n    token: k\n    scope: group:home/team\n')
    const e = await plur.learnRouted('The alarm code changed', { scope: 'group:home/team', attribution: { asserted_by: 'ana' }, readers: { mode: 'author' } })
    const row = await plur.rowForChange(e.id)
    expect(row).toMatchObject({ readers: { mode: 'author' } })
    expect((row as any).structured_data?._outbox).toBeUndefined()
    expect((await plur.uploadLocal([e.id], { includePrivate: true })).results[0].outcome).not.toBe('sent')
    const local = await plur.learn('The gate code changed', { ...by('ana'), scope: 'global', readers: { mode: 'author' } })
    const moved = await plur.rescope(local.id, 'group:home/team', { includePrivate: true } as never)
    expect(moved.results[0]).toMatchObject({ status: 'error' })
    expect(moved.results[0].error).toContain('readers')
    expect((await plur.rowForChange(local.id))?.status).toBe('active')
  })

  it('the SQL filter clause filters by reader itself, so its limit counts permitted rows', async () => {
    const { PGlite } = await import('@electric-sql/pglite')
    const db = new PGlite()
    await db.exec('CREATE TABLE engrams (id text, status text, scope text, domain text, data jsonb)')
    const plur = open(); const m = await seed(plur)
    for (const e of await plur._loadAllEngrams()) await db.query('INSERT INTO engrams VALUES ($1,$2,$3,$4,$5)', [e.id, e.status, e.scope, e.domain ?? null, JSON.stringify(e)])
    const rows = async (reader: { principal: string | null; roles: string[] }) => {
      const { where, params } = buildFilterClause({ status: 'active', reader })
      return (await db.query<{ id: string }>(`SELECT id FROM engrams ${where}`, params)).rows.map(r => r.id).sort()
    }
    expect(await rows({ principal: 'ana', roles: [] })).toEqual([...m.anaOnly, m.forBob, m.all].sort())
    expect(await rows({ principal: 'dan', roles: ['driver'] })).toEqual([m.drivers, m.all].sort())
    expect(await rows({ principal: null, roles: [] })).toEqual([m.all])
    await db.close()
  })
})
