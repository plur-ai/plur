// SYN-7: A team save still waiting to be sent never travels through my sync
// repository.
//
// The team server refuses every write, so each save waits. Then I sync to a
// bare repository, as my own (personal) repository and as a shared one, twice,
// with another waiting save in between. The whole repository is searched: every
// file and every commit (auditGitRemoteTree), because text pushed once and
// removed later has still travelled. Preconditions: the saves really are
// waiting, and an ordinary memory did reach the personal repository.
import { afterEach, describe, expect, it } from 'vitest'
import { auditGitRemoteTree } from '../helpers/adversarial.js'
import { HostileServer } from '../helpers/hostile-server.js'
import { teamStore, TEAM_SCOPE, type TeamStore } from '../helpers/privacy-folders-team-stub.js'
import { forEachWritePath, pathHarness, type PathHarness } from '../helpers/surface-paths.js'
import { bareRemote, isolateGit } from '../helpers/sync-packs-durability-history-git.js'

const ORDINARY = 'ordinarymarker release notes go in the changelog'

describe('SYN-7 a team save still waiting to be sent is in no file and no commit of my sync repository', () => {
  let server: HostileServer | undefined
  let s: TeamStore | undefined
  let h: PathHarness | undefined
  const cleanups: Array<() => void> = []
  afterEach(async () => {
    await h?.close(); h = undefined
    s?.cleanup(); s = undefined
    await server?.stop(); server = undefined
    while (cleanups.length) cleanups.pop()!()
  })

  async function open(): Promise<string> {
    isolateGit()
    server = await HostileServer.start()
    server.stub.appendErrorResponse = { status: 503, body: 'down for maintenance' }
    s = await teamStore(server.url)
    h = await pathHarness(s)
    await s.plur.learn(ORDINARY, { scope: 'global' })
    const remote = bareRemote(); cleanups.push(remote.cleanup)
    return remote.path
  }
  async function mustWait(how: string, n: number): Promise<void> {
    const end = Date.now() + 5000
    while (Date.now() < end && await s!.plur.outboxCount() < n) await new Promise(r => setTimeout(r, 50))
    expect(await s!.plur.outboxCount(), `precondition: with the team server refusing writes, ${n} save(s) through ${how} wait to be sent`).toBe(n)
  }

  forEachWritePath(path => {
    it(`${path.id}: personal repository`, async () => {
      const remote = await open()
      await path.save(h!, { statement: 'the waitingone rollout happens on Tuesday', scope: TEAM_SCOPE })
      await mustWait(path.id, 1)
      await s!.plur.sync(remote)
      await path.save(h!, { statement: 'the waitingtwo audit happens each quarter', scope: TEAM_SCOPE })
      await mustWait(path.id, 2)
      await s!.plur.sync()
      const ordinary = auditGitRemoteTree(remote, ['ordinarymarker'])
      expect(ordinary.leaks.map(l => l.where), 'precondition: an ordinary memory reached my repository').toContain('working-tree')
      const { leaks } = auditGitRemoteTree(remote, ['waitingone', 'waitingtwo'])
      expect(leaks, `a team save made through ${path.id}, still waiting to be sent, travelled through my sync repository: ${JSON.stringify(leaks)}`).toEqual([])
    })
  })

  it('a shared repository, and `plur sync` from a terminal', async () => {
    const remote = await open()
    await s!.plur.learnRouted('the waitingone rollout happens on Tuesday', { scope: TEAM_SCOPE })
    await mustWait('learnRouted', 1)
    await s!.plur.learn('sharedmarker builds run on the new runners', { scope: 'project:app', visibility: 'public' })
    await s!.plur.sync(remote, { remoteType: 'shared' })
    const r = await h!.cli(['sync'])
    expect(r.status, `precondition: plur sync works; it said ${(r.stderr || r.stdout).slice(-300)}`).toBe(0)
    expect(auditGitRemoteTree(remote, ['sharedmarker']).leaks.length, 'precondition: a memory cleared for sharing reached the shared repository').toBeGreaterThan(0)
    const { leaks } = auditGitRemoteTree(remote, ['waitingone'])
    expect(leaks, `a team save still waiting to be sent travelled through a shared repository: ${JSON.stringify(leaks)}`).toEqual([])
  })
})
