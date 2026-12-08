/** What a lookup by id, a failure report and an unreadable access field give out. */
import { afterEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'child_process'
import { mkdtempSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur } from '../src/index.js'
import { _resetBackupProcessState, maybeDailyBackup } from '../src/backup.js'
import { restoreBackup } from '../src/restore.js'
import type { Requester } from '../src/serve-rule.js'
import { asReceived } from '../src/sync-shared.js'

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })
const open = (config = '') => {
  const dir = mkdtempSync(join(tmpdir(), 'plur-serving-audit-')); dirs.push(dir)
  writeFileSync(join(dir, 'config.yaml'), `embeddings:\n  enabled: false\nindex: false\n${config}`)
  return Object.assign(new Plur({ path: dir, autoDiscover: false }), { dir })
}
const g = { scope: 'global' }
const SECRET = 'cellar key'

describe('a forgotten memory', () => {
  const forgotten = async (plur: Plur) => {
    const e = await plur.learn(`The ${SECRET} hangs behind the clock`, { ...g, type: 'procedural', rationale: `${SECRET} rule`, tags: [SECRET], domain: 'cellar key.home' })
    await plur.forget(e.id, 'x', { force: true })
    return e.id
  }
  it('by id says that it is forgotten and carries none of its text', async () => {
    const plur = open(); const id = await forgotten(plur)
    const row = await plur.getById(id)
    expect(row).toMatchObject({ id, status: 'retired', scope: 'global' })
    expect(JSON.stringify(row)).not.toContain(SECRET)
    expect((await plur.rowForChange(id))?.statement).toContain(SECRET)
  })
  it('is not handed to a model or returned by a failure report', async () => {
    const plur = open(); const id = await forgotten(plur); const prompts: string[] = []
    await expect(plur.reportFailure(id, 'it failed', async p => { prompts.push(p); return p })).rejects.toThrow(/not found/)
    expect(prompts).toEqual([])
  })
  it('cannot be overwritten with the withheld text', async () => {
    const plur = open(); const id = await forgotten(plur)
    await expect(plur.updateEngram({ ...(await plur.getById(id))!, status: 'active' })).rejects.toThrow(/forgotten/)
    expect((await plur.rowForChange(id))?.statement).toContain(SECRET)
  })
})

describe('readers that cannot be read', () => {
  it('keep a row from a lookup by id and from the preview of a forget by content', async () => {
    const plur = open(); const e = await plur.learn(`The ${SECRET} hangs behind the clock`, g)
    for (const readers of [null, { mode: 'scope', principals: 42 }]) {
      const load = plur._loadAllEngrams.bind(plur)
      // As a row of a team server, which no schema drops for it.
      plur._loadAllEngrams = async () => (await load()).map(r => ({ ...r, readers }) as never)
      expect(await plur.getById(e.id)).toBeNull()
      expect((await plur.forgetMatching('cellar key hangs')).matches).toEqual([])
      plur._loadAllEngrams = load
    }
  })
  it('that a shared repository brings with a new row keep the row out, rather than being dropped', () => {
    const row = { id: 'ENG-1', scope: 'group:a', status: 'active', visibility: 'public', readers: { mode: 'named', principals: ['ana'] } }
    expect(asReceived(row, undefined, new Set())).toBeUndefined()
    expect(asReceived(row, { ...row, readers: undefined }, new Set())).not.toHaveProperty('readers')
  })
})

describe('a list of forgotten values that cannot be used', () => {
  it('stops reads with a message, rather than giving what it keeps out', async () => {
    const plur = open(); const e = await plur.learn(`The ${SECRET} hangs behind the clock`, g)
    plur.forget = async () => { throw new Error('store is read-only') }
    expect((await plur.forgetMatching('cellar key hangs', { ids: [e.id] })).failed).toHaveLength(1)
    const fresh = () => new Plur({ path: plur.dir, autoDiscover: false })
    expect(await fresh().list()).toEqual([])
    unlinkSync(join(plur.dir, 'suppressions.key'))
    writeFileSync(join(plur.dir, 'suppressions.yaml'), '- nonsense\n')
    for (const read of [(p: Plur) => p.list(), (p: Plur) => p.recall('cellar key'), (p: Plur) => p.recallHybrid('cellar key'), (p: Plur) => p.inject('cellar key'), (p: Plur) => p.getByIds([e.id])]) {
      await expect(read(fresh())).rejects.toThrow(/suppressions\.yaml/)
    }
    expect(await fresh().getById(e.id)).toBeNull()
    expect((await fresh().status()).engram_count).toBe(1)
  })
  it('a restored store and a joined machine keep their memory: neither file travels without the other', async () => {
    const plur = open(); const kept = await plur.learn('The boat leaves at noon', g)
    const e = await plur.learn(`The ${SECRET} hangs behind the clock`, g)
    _resetBackupProcessState(); rmSync(join(plur.dir, 'backups'), { recursive: true, force: true })
    expect(maybeDailyBackup(plur.dir, join(plur.dir, 'engrams.yaml')).taken).toBe(true)
    await plur.forgetMatching('cellar key hangs', { ids: [e.id] })
    const remote = mkdtempSync(join(tmpdir(), 'plur-joined-')); dirs.push(remote)
    execFileSync('git', ['init', '-q', '--bare', '-b', 'main', join(remote, 'r.git')])
    await plur.sync(join(remote, 'r.git'))
    const second = new Plur({ path: join(remote, 'b'), autoDiscover: false })
    await second.learn('The second machine is grey', g)
    await second.sync(join(remote, 'r.git'), { join: true })
    expect(readdirSync(join(remote, 'b')).filter(f => f.startsWith('suppressions'))).toEqual([])
    expect((await new Plur({ path: join(remote, 'b'), autoDiscover: false }).list()).map(m => m.id)).toContain(kept.id)
    restoreBackup(plur.dir, join(plur.dir, 'engrams.yaml'))
    expect((await new Plur({ path: plur.dir, autoDiscover: false }).list()).map(m => m.id)).toEqual([kept.id])
    // Moved to a new machine as a backup of the memories alone.
    for (const f of ['suppressions.yaml', 'suppressions.key']) unlinkSync(join(plur.dir, f))
    expect((await new Plur({ path: plur.dir, autoDiscover: false }).list()).map(m => m.id)).toEqual([kept.id])
  }, 30_000)
})

describe('two people\'s stores on one machine', () => {
  const seen = async (config: string, requester: Requester) => {
    const plur = open(config)
    for (const who of ['ana', 'bob', 'srv:ana9']) await plur.learn(`Note of ${who}`, { scope: `user:${who}`, visibility: 'private' })
    return (await plur.list({ requester })).map(e => e.scope).sort()
  }
  const files = 'stores:\n  - path: /none/a.yaml\n    scope: user:ana\n  - path: /none/b.yaml\n    scope: user:bob\n'
  const login = (scope: string) => `  - url: http://127.0.0.1:9\n    token: k\n    scope: ${scope}\n`
  it('an agent that acts for one of them is not given the other\'s', async () => {
    expect(await seen(files, { agent: 'x', principal: 'ana' })).toEqual(['user:ana'])
    expect(await seen('stores:\n' + login('user:srv:ana9') + login('user:bob'), { agent: 'x', principal: 'ana' })).toEqual(['user:ana'])
  })
  it('the one personal scope of a server signed in to from here is the owner\'s own, whatever its name', async () => {
    expect(await seen(files + login('user:srv:ana9'), { agent: 'x', principal: 'ana' })).toEqual(['user:ana', 'user:srv:ana9'])
  })
})
