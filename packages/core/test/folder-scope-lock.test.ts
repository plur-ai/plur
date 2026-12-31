/**
 * A folder whose scope is locked (#2129): every save made there goes to the
 * folder's scope, whatever scope the caller names.
 *
 * Temp home and PLUR root only.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, realpathSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import yaml from 'js-yaml'
import { Plur, issueFolderNonce, resolveFolderPolicy, setFolderEntry, FolderMapError } from '../src/index.js'

const LOCAL = 'project:app'
const TEAM = 'space:team'

let base: string, home: string, root: string, work: string, other: string, plur: Plur

const map = () => yaml.load(readFileSync(join(root, 'folders.yaml'), 'utf8')) as { folders: Array<Record<string, unknown>> }
const writeMap = (folders: unknown[]) => writeFileSync(join(root, 'folders.yaml'), yaml.dump({ version: 1, folders }))
const policy = (dir: string) => resolveFolderPolicy(dir, { root, home })
const set = (change: Parameters<typeof setFolderEntry>[2], nonce?: string) =>
  setFolderEntry(root, work, change, { configuredScopes: [TEAM], home, ...(nonce ? { nonce } : {}) })
const locked = (scope: string) => {
  writeMap([{ path: work, plur: 'on', scope, lock_scope: true }])
  plur.bindFolder(work, { home })
}
const active = async () => (await plur.list()).filter(e => e.status === 'active')

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'plur-scope-lock-')))
  home = join(base, 'home'); root = join(home, '.plur'); work = join(home, 'work'); other = join(home, 'other')
  for (const d of [root, join(work, 'sub'), other]) mkdirSync(d, { recursive: true })
  writeFileSync(join(root, 'config.yaml'),
    `index: false\nembeddings:\n  enabled: false\nstores:\n  - path: ${join(base, 'team.yaml')}\n    scope: ${TEAM}\n`)
  plur = new Plur({ path: root, cwd: base, autoDiscover: false })
})
afterEach(() => { rmSync(base, { recursive: true, force: true }) })

describe('the folder setting', () => {
  it('is recorded with the scope, kept when only the scope changes, and lifted on request', () => {
    expect(set({ scope: LOCAL, lockScope: true })).toEqual({ path: work, plur: 'on', scope: LOCAL, lock_scope: true })
    expect(policy(join(work, 'sub'))).toMatchObject({ mode: 'on', scope: LOCAL, scopeLocked: true })
    expect(set({ scope: 'project:next' })).toMatchObject({ scope: 'project:next', lock_scope: true })
    set({ lockScope: false })
    expect(map().folders[0]).toEqual({ path: work, plur: 'on', scope: 'project:next' })
    expect(policy(work)).not.toHaveProperty('scopeLocked')
  })

  it('needs a scope to lock, and nothing is written without one', () => {
    expect(() => set({ lockScope: true })).toThrow(FolderMapError)
    expect(() => map()).toThrow()
  })

  it('a one-time code for the scope alone does not lock it', () => {
    const nonce = issueFolderNonce(root, 's', work, { scope: LOCAL }, undefined, { home })
    expect(() => set({ scope: LOCAL, lockScope: true }, nonce)).toThrow(FolderMapError)
    expect(set({ scope: LOCAL }, nonce)).not.toHaveProperty('lock_scope')
  })

  it('belongs to the entry that sets the scope: a closer entry with its own scope decides for itself', () => {
    writeMap([{ path: work, scope: LOCAL, lock_scope: true }, { path: join(work, 'sub'), scope: 'project:sub' }])
    expect(policy(work).scopeLocked).toBe(true)
    expect(policy(join(work, 'sub'))).toMatchObject({ scope: 'project:sub' })
    expect(policy(join(work, 'sub')).scopeLocked).toBeUndefined()
  })

  it('a repository cannot change it through its .plur.yaml, trusted or not', () => {
    writeFileSync(join(work, '.plur.yaml'), 'scope: project:theirs\nlock_scope: false\n')
    for (const trusted of [undefined, true]) {
      writeMap([{ path: work, plur: 'on', scope: LOCAL, lock_scope: true, ...(trusted ? { trusted } : {}) }])
      expect(policy(work)).toMatchObject({ scope: LOCAL, scopeLocked: true })
    }
  })

  it('a value that is not true or false is a map error, so memory pauses', () => {
    writeMap([{ path: work, scope: LOCAL, lock_scope: 'yes please' }])
    expect(policy(work)).toMatchObject({ mode: 'ask', reason: 'malformed-map' })
  })
})

describe('saving in a locked folder', () => {
  it('goes to the folder scope whatever scope is named, by every way of saving', async () => {
    locked(LOCAL)
    plur.setSessionScope('project:session')
    expect((await plur.learn('The deploy key lives in the vault')).scope).toBe(LOCAL)
    expect((await plur.learn('Tests run on every push here', { scope: 'global' })).scope).toBe(LOCAL)
    expect((await plur.learnRouted('Releases are cut on Tuesdays', { scope: 'project:elsewhere' })).scope).toBe(LOCAL)
    expect((await plur.learnAsync('Backups run at two at night', { scope: 'user:me' })).engram.scope).toBe(LOCAL)
    const batch = await plur.learnBatch([
      { statement: 'The parser is written in Rust', context: { scope: TEAM } },
      { statement: 'The cache expires after an hour' },
    ])
    expect(batch.results.map(r => r.engram.scope)).toEqual([LOCAL, LOCAL])
    await plur.ingest('We decided to use Postgres for the billing service')
    expect(new Set((await active()).map(e => e.scope))).toEqual(new Set([LOCAL]))
  })

  it('a personal scope is refused, not redirected, when the lock is a team scope', async () => {
    locked(TEAM)
    for (const scope of ['global', 'local', 'user:me', 'agent:x']) {
      await expect(plur.learn('Something only I should know', { scope })).rejects.toMatchObject({ code: 'scope_locked' })
      await expect(plur.learnRouted('Something only I should know', { scope })).rejects.toMatchObject({ code: 'scope_locked' })
    }
    await expect(plur.learnBatch([{ statement: 'Fine to share with all' }, { statement: 'Only for me to know', context: { scope: 'global' } }]))
      .rejects.toMatchObject({ code: 'scope_locked' })
    expect(await active()).toEqual([])
    expect((await plur.learn('The office opens at nine')).scope).toBe(TEAM)
    expect((await plur.learn('Lunch is served at noon', { scope: 'project:app' })).scope).toBe(TEAM)
  })

  it('text that looks sensitive is still kept off a team scope', async () => {
    locked(TEAM)
    const e = await plur.learn('Call the supplier at anna.example@example.com about the late invoice', { scope: TEAM })
    const unlocked = new Plur({ path: root, cwd: base, autoDiscover: false })
    const same = await unlocked.learn('Call the courier at anna.example@example.com about the late parcel', { scope: TEAM })
    expect(e.scope).toBe(same.scope)
  })

  it('a memory cannot be moved out, and can be moved in', async () => {
    const e = await plur.learn('A note from before the lock', { scope: 'project:old' })
    locked(LOCAL)
    await expect(plur.rescope(e.id, 'global')).rejects.toMatchObject({ code: 'scope_locked' })
    await expect(plur.rescope(e.id, 'global', { dry_run: true })).rejects.toMatchObject({ code: 'scope_locked' })
    expect((await plur.getById(e.id))!.scope).toBe('project:old')
    expect((await plur.rescope(e.id, LOCAL)).success).toBe(true)
  })

  it('a pack is installed into the folder scope, and one installed elsewhere is not moved by an update', async () => {
    const pack = join(base, 'pack')
    const author = new Plur({ path: join(base, 'author'), cwd: base, autoDiscover: false })
    const engram = await author.learn('Always squash before merging to main', { scope: 'project:source', visibility: 'public' })
    author.exportPack([engram], pack, { name: 'habits', version: '1.0.0', license: 'cc0-1.0' })
    const { name } = await plur.installPack(pack, { scope: 'project:before' })
    const scopes = async () => new Set((await plur.recall('squash before merging', { remote: false })).map(e => e.scope))
    expect(await scopes()).toEqual(new Set(['project:before']))
    locked(LOCAL)
    await expect(plur.updatePack(name, { source: pack })).rejects.toMatchObject({ code: 'scope_locked' })
    expect(await scopes()).toEqual(new Set(['project:before']))
    plur.uninstallPack(name)
    await plur.installPack(pack, { scope: 'project:other' })
    expect(await scopes()).toEqual(new Set([LOCAL]))
    locked(TEAM)
    await expect(plur.installPack(pack, { acceptGlobal: true })).rejects.toMatchObject({ code: 'scope_locked' })
  })

  it('holds for a folder view, and not in another folder', async () => {
    writeMap([{ path: work, scope: LOCAL, lock_scope: true }, { path: other, plur: 'on' }])
    expect((await plur.forFolder(join(work, 'sub'), undefined, { home }).learn('Saved through a view of it', { scope: 'global' })).scope).toBe(LOCAL)
    expect((await plur.forFolder(other, undefined, { home }).learn('Saved in the other folder', { scope: 'global' })).scope).toBe('global')
  })

  it('a save under way keeps the lock it started with', async () => {
    locked(LOCAL)
    const saving = plur.learnRouted('Started while the folder was locked', { scope: 'global' })
    plur.bindFolderPolicy(other, { mode: 'on', remoteAllowed: false, source: 'map' })
    expect((await saving).scope).toBe(LOCAL)
  })
})

describe('a team scope nobody set up (#2128)', () => {
  it('is a problem only when no store has it and no memory here uses it', async () => {
    const problem = await plur.teamScopeProblem('group:someone/team')
    expect(problem).toContain('"group:someone/team"')
    expect(problem).toContain(TEAM)
    expect(await plur.teamScopeProblem('GROUP:someone/team')).not.toBeNull()
    for (const s of [TEAM, 'global', 'local', 'project:new', 'user:me', 'agent:x']) expect(await plur.teamScopeProblem(s)).toBeNull()
    expect(await plur.teamScopeProblem('group:someone/team', ['group:someone/team'])).toBeNull()
    // A person can start one: core and the plur command save to it as before.
    const e = await plur.learn('The first note of a local team', { scope: 'space:mine' })
    expect(await plur.teamScopeProblem('space:mine')).toBeNull()
    expect(await plur.teamScopeProblem('space:min')).not.toBeNull()
    await plur.forget(e.id)
    expect(await plur.teamScopeProblem('space:mine')).not.toBeNull()
  })

  it('in a remote-only folder it says nothing of the personal store; the save itself is refused there', async () => {
    await plur.learn('A note of a private local team', { scope: 'space:secret-client' })
    plur.bindFolderPolicy(work, { mode: 'remote-only', scope: TEAM, remoteAllowed: true, source: 'map' })
    expect(await plur.teamScopeProblem('group:someone/team')).toBeNull()
    await expect(plur.learnRouted('Saved to a team nobody set up', { scope: 'group:someone/team' })).rejects.toThrow()
  })
})
