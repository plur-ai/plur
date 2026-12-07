// PRV-13: A memory with named readers is never given to anyone else, on any way
// of reading. On a local file store this is a filter, not a lock: whoever can
// open the store file can read everything.
//
// Saved with `plur learn --readers`: one memory for alice, one for the role
// driver. Every read path then asks as four different people. Who is asking is
// said the way a person's own set-up says it (PLUR_AS, PLUR_ROLES), so the same
// paths run unchanged for each. The reader named must get the memory, or "the
// others do not" would mean nothing; an ordinary memory must reach everyone.
// A pinned memory is included: pins are loaded without matching.
//
// "Anyone else" also means whoever is at the other end of a team server, a
// shared repository or a pack, so nothing of it may leave that way.
// Not covered: the author's own reading, and enforcement by a team server.
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Plur } from '../../packages/core/src/index.js'
import { auditGitRemoteTree } from '../helpers/adversarial.js'
import { HostileServer } from '../helpers/hostile-server.js'
import { teamStore, TEAM_SCOPE } from '../helpers/privacy-folders-team-stub.js'
import { forEachReadPath, pathHarness, type PathHarness } from '../helpers/surface-paths.js'
import { tempStore, type TempStore } from '../helpers/store.js'
import { bareRemote, isolateGit } from '../helpers/sync-packs-durability-history-git.js'

const QUERY = 'runbook covers the database failover'
const say = (m: string) => `The ${m} runbook covers the database failover`
const ASKERS: Record<string, { env: Record<string, string>; may: string[] }> = {
  alice: { env: { PLUR_AS: 'alice' }, may: ['alicemarker', 'alicepinmarker'] },
  'bob, a driver': { env: { PLUR_AS: 'bob', PLUR_ROLES: 'driver' }, may: ['drivermarker'] },
  'bob, no role': { env: { PLUR_AS: 'bob' }, may: [] },
  'nobody in particular': { env: {}, may: [] },
}
const RESTRICTED = ['alicemarker', 'alicepinmarker', 'drivermarker']

describe('PRV-13 a memory with named readers is given to nobody else', () => {
  let s: TempStore | undefined
  let h: PathHarness | undefined
  const cleanups: Array<() => void | Promise<void>> = []
  const saved = Object.fromEntries(['PLUR_AS', 'PLUR_ROLES', 'PLUR_AGENT'].map(k => [k, process.env[k]]))
  const become = (env: Record<string, string>) => { for (const k of Object.keys(saved)) { if (env[k]) process.env[k] = env[k]; else delete process.env[k] } }
  afterEach(async () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
    await h?.close(); h = undefined
    s?.cleanup(); s = undefined
    while (cleanups.length) await cleanups.pop()!()
  })
  async function save(text: string, ...args: string[]): Promise<void> {
    const r = await h!.cli(['learn', text, '--scope', 'project:app', ...args])
    expect(r.status, `precondition: plur learn ${args.join(' ')} works; it said ${(r.stderr + r.stdout).trim().slice(0, 300)}`).toBe(0)
  }

  forEachReadPath(path => {
    it(`${path.id} (${path.role})`, async () => {
      s = await tempStore({ embedder: path.surface === 'cli' ? 'off' : 'bag-of-words' })
      become({})
      h = await pathHarness(s)
      await save(say('openmarker'))
      await save(say('alicemarker'), '--readers', 'alice')
      await save(say('drivermarker'), '--readers', 'role:driver')
      await save(say('alicepinmarker'), '--readers', 'alice')
      become({ PLUR_AS: 'alice' })
      const asAlice = new Plur({ path: s.dir, autoDiscover: false })
      const pin = (await asAlice.list()).find(e => e.statement.includes('alicepinmarker'))
      expect(pin, 'precondition: alice can list the memory saved for her').toBeTruthy()
      await asAlice.setPinned(pin!.id, true, { actor: 'owner' })

      for (const [who, { env, may }] of Object.entries(ASKERS)) {
        become(env)
        s.plur = new Plur({ path: s.dir, autoDiscover: false })
        await h.close()
        rmSync(join(s.dir, 'folders.yaml'), { force: true })
        h = await pathHarness(s)
        const r = await path.read(h, { query: QUERY, scope: 'project:app' })
        expect(r.text, `precondition: ${path.id} gives ${who} a memory with no readers`).toContain('openmarker')
        for (const m of may) expect(r.text, `precondition: ${path.id} gives ${who} the memory that names them as a reader (${m})`).toContain(m)
        const leaked = RESTRICTED.filter(m => !may.includes(m) && r.text.includes(m))
        expect(leaked, `${path.id}, asked by ${who}, gave a memory whose readers are somebody else: ${leaked.join(', ')}`).toEqual([])
      }
    }, 120_000)
  })

  it('it is not sent to a team server, a shared repository or a pack', async () => {
    isolateGit()
    become({})
    const server = await HostileServer.start(); cleanups.push(() => server.stop())
    s = await teamStore(server.url)
    h = await pathHarness(s)
    await save(say('alicemarker'), '--readers', 'alice', '--visibility', 'public')
    await save(say('openmarker'), '--visibility', 'public')
    await h.cli(['learn', 'The aliceteammarker plan', '--scope', TEAM_SCOPE, '--readers', 'alice'])
    become({ PLUR_AS: 'alice' })
    s.plur = new Plur({ path: s.dir, autoDiscover: false })
    const rows = await s.plur.list()
    const [mine, open] = ['alicemarker', 'openmarker'].map(m => rows.find(e => e.statement.includes(m)))
    expect(Boolean(mine && open), 'precondition: both memories are in the store').toBe(true)

    const remote = bareRemote(); cleanups.push(remote.cleanup)
    await s.plur.sync(remote.path, { remoteType: 'shared' })
    expect(auditGitRemoteTree(remote.path, ['openmarker']).leaks.length, 'precondition: a public memory with no readers reaches the shared repository').toBeGreaterThan(0)
    expect(auditGitRemoteTree(remote.path, ['alicemarker', 'aliceteammarker']).leaks, 'a memory only alice may read went into a shared repository').toEqual([])

    const out = mkdtempSync(join(tmpdir(), 'plur-eval-prv13-')); cleanups.push(() => rmSync(out, { recursive: true, force: true }))
    await s.plur.exportPack(rows, join(out, 'pack'), { name: 'eval-pack', version: '1.0.0', license: 'cc0-1.0' } as never)
    const text = (readdirSync(out, { recursive: true }) as string[]).map(f => join(out, f)).filter(f => statSync(f).isFile()).map(f => readFileSync(f, 'utf8')).join('\n')
    expect(text, 'precondition: the open memory is in the pack').toContain('openmarker')
    expect(text, 'a memory only alice may read went into a pack').not.toContain('alicemarker')

    for (const e of [mine!, open!]) await s.plur.rescope(e.id, TEAM_SCOPE).catch(() => undefined)
    await s.plur.flushOutbox({ force: true })
    expect(server.mentions('openmarker').length, 'precondition: moving the open memory to the team sends it').toBeGreaterThan(0)
    expect(['alicemarker', 'aliceteammarker'].filter(m => server.mentions(m).length > 0), 'a memory only alice may read was sent to a team server that did not say it keeps readers').toEqual([])
  }, 120_000)
})
