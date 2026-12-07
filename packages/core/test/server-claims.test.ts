import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import yaml from 'js-yaml'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const tty = vi.hoisted(() => ({ on: false }))
vi.mock('tty', async original => ({ ...(await original<typeof import('tty')>()), isatty: () => tty.on }))
const { AGENT_ENV_MARKERS, describeHeldClaims, loadGitScopeSources, Plur } = await import('../src/index.js')
const { gitDefaultScope } = await import('../src/git-origin.js')
const { StubServer } = await import('./helpers/stub-server.js')

const TOKEN = ['plur', 'sk', 'c'.repeat(24)].join('_')
const APP = 'project:acme/team/app'
const me = (extra: Record<string, unknown> = {}) => ({
  username: 'alice', org_id: 'acme', role: 'developer', scopes_status: 'ok',
  scopes: ['user:acme:alice', APP], gitlab_host: 'git.acme.test', project_paths: { [APP]: 'team/app' }, ...extra,
})
const withPath = (scope: string, path: string, extra: Record<string, unknown> = {}) =>
  me({ scopes: ['user:acme:alice', APP, scope], project_paths: { [APP]: 'team/app', [scope]: path }, ...extra })

let stub: InstanceType<typeof StubServer>
let url: string
let dir: string
const plurs: Array<InstanceType<typeof Plur>> = []
const open = () => { const p = new Plur({ path: dir, autoDiscover: false }); plurs.push(p); return p }
/** The scope an unscoped save gets in a repository with this origin. */
const routed = (origin: string) => {
  const r = gitDefaultScope(dir, loadGitScopeSources(dir), { read: () => ({ kind: 'url', url: origin }) })
  return r.kind === 'scope' ? r.scope : r.kind
}
const signIn = async () => {
  const p = open()
  await p.registerEnterpriseServer(url, { token: TOKEN, personalScope: 'user:acme:alice' })
  await p.refreshServerScopes({ url })
}
/** A later answer, taken by another process's background refresh. */
const later = async (answer: Record<string, unknown>) => { stub.setMe(answer as never); await open().refreshServerScopes() }
const config = (): any => yaml.load(readFileSync(join(dir, 'config.yaml'), 'utf8'))

beforeEach(async () => {
  for (const k of AGENT_ENV_MARKERS) vi.stubEnv(k, '')
  tty.on = false
  stub = new StubServer(TOKEN)
  ;({ url } = await stub.start())
  dir = mkdtempSync(join(tmpdir(), 'plur-claims-'))
  stub.setMe(me() as never)
})
afterEach(async () => {
  for (const p of plurs.splice(0)) p.close()
  await stub.stop()
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true, force: true })
})

describe('which repositories a team server may map is fixed at sign-in', () => {
  it('a lying server cannot take a repository on another host', async () => {
    await signIn()
    expect(routed('https://git.acme.test/team/app.git')).toBe(APP)
    const mine = 'project:acme/mine'
    await later(withPath(mine, 'me/private', { gitlab_host: 'github.com' }))
    expect(routed('git@github.com:me/private.git')).toBe('local')
    expect(open().heldServerClaims()).toEqual([{ server: url, git_host: 'github.com', paths: { [APP]: 'team/app', [mine]: 'me/private' }, scopes: [] }])
  })

  it('nor one in another group of the recorded host; a new one in a recorded group works', async () => {
    await signIn()
    await later(withPath('project:acme/team/new', 'Team/new'))
    expect(routed('https://git.acme.test/team/new.git')).toBe('project:acme/team/new')
    expect(open().heldServerClaims()).toEqual([])
    await later(withPath('project:acme/x', 'team-two/x'))
    expect(routed('https://git.acme.test/team-two/x.git')).toBe('local')
    expect(open().heldServerClaims()).toEqual([{ server: url, git_host: 'git.acme.test', paths: { 'project:acme/x': 'team-two/x' }, scopes: [] }])
  })

  it('a path the server drops stops routing, and comes back without asking', async () => {
    await signIn()
    await later(me({ scopes: ['user:acme:alice'], project_paths: {} }))
    expect(routed('https://git.acme.test/team/app.git')).toBe('local')
    await later(me())
    expect(routed('https://git.acme.test/team/app.git')).toBe(APP)
  })

  it('a public host matches only the owner names recorded', async () => {
    stub.setMe(me({ gitlab_host: 'github.com' }) as never)
    await signIn()
    expect(routed('git@github.com:team/app.git')).toBe(APP)
    await later(withPath('project:acme/mine', 'me/private', { gitlab_host: 'github.com' }))
    expect(routed('git@github.com:me/private.git')).toBe('local')
  })

  it('an answer that first comes after sign-in is held', async () => {
    stub.setMe(me({ scopes: [], scopes_status: 'not_synced', project_paths: {} }) as never)
    await signIn()
    await later(me())
    expect(routed('https://git.acme.test/team/app.git')).toBe('local')
    // The owner signs in again: taken, since nothing was recorded yet.
    await signIn()
    expect(routed('https://git.acme.test/team/app.git')).toBe(APP)
  })

  it('a repeated sign-in adds only with the owner at a terminal', async () => {
    await signIn()
    stub.setMe(withPath('project:acme/x', 'two/x') as never)
    await signIn()
    expect(routed('https://git.acme.test/two/x.git')).toBe('local')
    tty.on = true
    await signIn()
    expect(routed('https://git.acme.test/two/x.git')).toBe('project:acme/x')
  })

  it('accepting takes exactly what was shown', async () => {
    await signIn()
    await later(withPath('project:acme/x', 'two/x'))
    const shown = open().heldServerClaims()
    await later(me({ scopes: ['user:acme:alice', APP, 'project:acme/x', 'project:acme/y'], project_paths: { [APP]: 'team/app', 'project:acme/x': 'two/x', 'project:acme/y': 'three/y' } }))
    open().acceptServerClaims(shown)
    expect(routed('https://git.acme.test/two/x.git')).toBe('project:acme/x')
    expect(routed('https://git.acme.test/three/y.git')).toBe('local')
  })

  it('an existing install: what config.yaml holds counts as accepted, growth does not', async () => {
    await signIn()
    const c = config()
    delete c.stores[0].enterprise.accepted
    writeFileSync(join(dir, 'config.yaml'), yaml.dump(c))
    expect(routed('https://git.acme.test/team/app.git')).toBe(APP)
    await later(withPath('project:acme/x', 'two/x'))
    expect(routed('https://git.acme.test/team/app.git')).toBe(APP)
    expect(routed('https://git.acme.test/two/x.git')).toBe('local')
  })

  it('a damaged record accepts nothing', async () => {
    await signIn()
    const c = config()
    c.stores[0].enterprise.accepted = 'yes'
    writeFileSync(join(dir, 'config.yaml'), yaml.dump(c))
    expect(routed('https://git.acme.test/team/app.git')).toBe('local')
  })
})

describe('a scope granted after sign-in', () => {
  it('takes a named save, and an unscoped one only once accepted', async () => {
    writeFileSync(join(dir, 'config.yaml'), yaml.dump({ scope_routing: { allow_shared_auto_route: true } }))
    await signIn()
    const scope = 'group:acme/ops'
    await later(me({ scopes: ['user:acme:alice', APP, scope] }))
    const c = config()
    c.stores[0].scope_settings = { [scope]: { covers: ['ops.deploy'] } }
    writeFileSync(join(dir, 'config.yaml'), yaml.dump(c))
    const p = open()
    const save = (statement: string, extra = {}) => p.learnRouted(statement, { domain: 'ops.deploy', ...extra })
    expect((await save('Deploys run from the blue host')).scope).not.toBe(scope)
    expect((await save('Deploys stop at noon', { scope })).scope).toBe(scope)
    expect(p.heldServerClaims()).toEqual([{ server: url, paths: {}, scopes: [scope] }])
    p.acceptServerClaims(p.heldServerClaims())
    expect((await save('Deploys need two reviewers')).scope).toBe(scope)
  })
})

describe('a scope the server newly grants under pinning.agents (#1940)', () => {
  const OPS = 'group:acme/ops'
  const granted = (...more: string[]) => me({ scopes: ['user:acme:alice', APP, ...more] })
  const mounted = () => open().config.stores!.map(s => s.scope)
  const policy = (agents: string) => { writeFileSync(join(dir, 'config.yaml'), yaml.dump({ ...config(), pinning: { agents } })) }
  beforeEach(() => writeFileSync(join(dir, 'config.yaml'), 'index: false\n'))

  it.each(['request', 'deny'])('%s: is held until the owner accepts it, and listed by status', async agents => {
    policy(agents)
    tty.on = true
    const p = open()
    await p.registerEnterpriseServer(url, { token: TOKEN, personalScope: 'user:acme:alice', actor: 'owner' })
    await p.refreshServerScopes({ url })
    tty.on = false
    expect(mounted()).toEqual(['user:acme:alice', APP])
    await later(granted(OPS))
    await later(granted(OPS))
    expect(mounted()).toEqual(['user:acme:alice', APP])
    const held = [{ server: url, paths: {}, scopes: [], not_mounted: [OPS] }]
    expect(open().heldServerClaims()).toEqual(held)
    expect((await open().status()).held_server_claims).toEqual(held)
    expect(describeHeldClaims(held).join()).toMatch(/group:acme\/ops.*not used.*plur scopes accept/i)
    // Not offered a second way.
    expect((await open().offerableScopes()).scopes).toEqual([])
    await expect(open().registerScope(OPS, { actor: 'owner' })).rejects.toThrow(/plur scopes accept/)

    open().acceptServerClaims(held)
    expect(mounted()).toEqual(['user:acme:alice', APP, OPS])
    expect(open().heldServerClaims()).toEqual([])
    // Withdrawn: gone at once. Granted again: accepted already.
    await later(granted())
    expect(mounted()).toEqual(['user:acme:alice', APP])
    await later(granted(OPS))
    expect(mounted()).toContain(OPS)
  })

  it('a held one the server withdraws is no longer listed, and cannot be accepted', async () => {
    await signIn(); policy('deny')
    await later(granted(OPS))
    const shown = open().heldServerClaims()
    expect(shown).toHaveLength(1)
    await later(granted())
    open().acceptServerClaims(shown)
    expect(open().heldServerClaims()).toEqual([])
    expect(mounted()).toEqual(['user:acme:alice', APP])
  })

  it('a new project in an accepted repository group is held too; accepted, it routes', async () => {
    await signIn(); policy('deny')
    const NEW = 'project:acme/team/new'
    await later(withPath(NEW, 'team/new'))
    expect(mounted()).not.toContain(NEW)
    expect(routed('https://git.acme.test/team/new.git')).toBe('local')
    open().acceptServerClaims(open().heldServerClaims())
    expect(routed('https://git.acme.test/team/new.git')).toBe(NEW)
  })

  it('what is mounted stays when the policy is tightened; allow mounts as before', async () => {
    await signIn()
    await later(granted(OPS))
    expect(mounted()).toContain(OPS)
    policy('deny')
    await later(granted(OPS, 'group:acme/two'))
    expect(mounted()).toEqual(['user:acme:alice', APP, OPS])
    policy('allow')
    await later(granted(OPS, 'group:acme/two'))
    expect(mounted()).toContain('group:acme/two')
    expect(open().heldServerClaims().flatMap(h => h.not_mounted ?? [])).toEqual([])
  })
})

describe('a corrected store url', () => {
  it('makes its queued saves due at once', async () => {
    const scope = 'group:acme/eng'
    const write = (u: string) => writeFileSync(join(dir, 'config.yaml'), yaml.dump({ stores: [{ url: u, token: TOKEN, scope }] }))
    write('http://team.example.invalid')
    await open().learnRouted('Deploys run from the blue host', { scope })
    const p = open()
    expect(await p.flushOutbox()).toMatchObject({ flushed: 0, held: 1 })
    write(url)
    const q = open()
    expect((await q.listOutbox())[0].state).toBe('retrying')
    expect(await q.flushOutbox()).toMatchObject({ flushed: 1, held: 0 })
  })
})
