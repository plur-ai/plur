// EXT-10: An add-on's own records, and its slot on a memory, never leave my
// machine through a shared repository, a pack or a team server.
//
// The add-on writes a record (recordmarker) through ctx.records when a save
// commits, and its slot (slotmarker) is put on memories that are otherwise free
// to travel. Then every way out is used, and everything that left is searched:
// all files and commits of the shared repository, all files of the pack, every
// request the team server received. Preconditions: the memories themselves did
// travel, and the record and the slot are on this machine.
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { auditGitRemoteTree } from '../helpers/adversarial.js'
import { ADDON, HOOKS_NOT_RUN, libraryAddOn, withLibraryExtension } from '../helpers/extensions.js'
import { filesContaining } from '../helpers/every-way-of-saving.js'
import { HostileServer } from '../helpers/hostile-server.js'
import { teamStore, TEAM_SCOPE, type TeamStore } from '../helpers/privacy-folders-team-stub.js'
import { bareRemote, isolateGit } from '../helpers/sync-packs-durability-history-git.js'

describe("EXT-10 an add-on's records and its slot on a memory never leave this machine", () => {
  let server: HostileServer | undefined
  let s: TeamStore | undefined
  const cleanups: Array<() => void> = []
  afterEach(async () => { while (cleanups.length) cleanups.pop()!(); s?.cleanup(); s = undefined; await server?.stop(); server = undefined })

  /** A store whose add-on has run and kept a record, with one shareable memory carrying its slot. */
  async function open(): Promise<string> {
    isolateGit()
    server = await HostileServer.start()
    s = await teamStore(server.url)
    const addOn = libraryAddOn({ afterWrite: async (_ev, ctx) => { await ctx.records.append('choices', { note: 'recordmarker' }) } })
    s.plur = await withLibraryExtension(s.dir, addOn.extension)
    const e = await s.plur.learn('The ospreymarker runbook covers the database failover', { scope: 'project:app', visibility: 'public' })
    await s.plur.updateEngram({ ...(await s.plur.getById(e.id))!, structured_data: { [ADDON]: { note: 'slotmarker' } } } as never)
    const end = Date.now() + 3000
    while (Date.now() < end && filesContaining(s.dir, 'recordmarker').length === 0) await new Promise(r => setTimeout(r, 50))
    expect(addOn.calls.afterWrite ?? 0, HOOKS_NOT_RUN('afterWrite', 'learn()')).toBeGreaterThan(0)
    expect(filesContaining(s.dir, 'recordmarker').length, "precondition: the add-on's record is on this machine").toBeGreaterThan(0)
    expect(filesContaining(s.dir, 'slotmarker'), "precondition: the add-on's slot is on the memory here").toContain('engrams.yaml')
    return e.id
  }
  const DATA = ['recordmarker', 'slotmarker']

  it('a shared repository', async () => {
    await open()
    const remote = bareRemote(); cleanups.push(remote.cleanup)
    await s!.plur.sync(remote.path, { remoteType: 'shared' })
    expect(auditGitRemoteTree(remote.path, ['ospreymarker']).leaks.length, 'precondition: the memory reached the shared repository').toBeGreaterThan(0)
    const { leaks } = auditGitRemoteTree(remote.path, DATA)
    expect(leaks, `an add-on's data left through a shared repository: ${JSON.stringify(leaks)}`).toEqual([])
    expect(filesContaining(s!.dir, 'slotmarker'), 'syncing took the slot off the memory on this machine').toContain('engrams.yaml')
  })

  it('a pack', async () => {
    await open()
    const out = mkdtempSync(join(tmpdir(), 'plur-eval-ext10-')); cleanups.push(() => rmSync(out, { recursive: true, force: true }))
    await s!.plur.exportPack(await s!.plur.list(), join(out, 'pack'), { name: 'eval-pack', version: '1.0.0', license: 'CC-BY-4.0' } as never)
    const text = (readdirSync(out, { recursive: true }) as string[]).map(f => join(out, f)).filter(f => statSync(f).isFile()).map(f => readFileSync(f, 'utf8')).join('\n')
    expect(text, 'precondition: the memory is in the pack').toContain('ospreymarker')
    expect(DATA.filter(d => text.includes(d)), "an add-on's data left in a pack").toEqual([])
  })

  const sentToServer = (marker: string): void => {
    expect(server!.mentions(marker).length, 'precondition: the memory reached the team server').toBeGreaterThan(0)
    const leaked = DATA.flatMap(d => server!.mentions(d).map(r => `${d} in ${r.method} ${r.path}`))
    expect(leaked, `an add-on's data was sent to the team server: ${leaked.join(', ')}`).toEqual([])
  }

  it('a team server: a memory moved to the team', async () => {
    const id = await open()
    await s!.plur.rescope(id, TEAM_SCOPE)
    await s!.plur.flushOutbox({ force: true })
    sentToServer('ospreymarker')
  })

  it('a team server: a team memory changed after it was saved', async () => {
    await open()
    const saved = await s!.plur.learnRouted('The ravenmarker runbook covers the cache failover', { scope: TEAM_SCOPE })
    await s!.plur.updateEngram({ ...saved, domain: 'ops', structured_data: { [ADDON]: { note: 'slotmarker' } } } as never).catch(() => undefined)
    await s!.plur.flushOutbox({ force: true })
    sentToServer('ravenmarker')
  })
})
