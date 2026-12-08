// PRV-8: A team save held for review, by me or by an add-on, leaves this machine
// only marked as waiting for review, and only to a team server that says it
// accepts such saves; otherwise it stays here until I approve it. Either way the
// save's answer says it is waiting for review.
//
// "Held by me" is a save with commitment "draft", through every way of saving
// that can say so (forEachWritePath; `plur learn` and session end have no such
// input). "Held by an add-on" is a beforeWrite hook that answers hold.
// "Leaves this machine" is read off every request the team server received
// (body, headers, target), not off a counter.
//
// How a server says it accepts held saves is not settled (the server side ships
// in enterprise 0.4.2). ACCEPTS lists the candidates; the server here advertises
// all of them in GET /api/v1/me `capabilities`. If the contract picks another
// name, add it here.
import { afterEach, describe, expect, it } from 'vitest'
import { _resetRemoteCapabilityCache } from '../../packages/core/src/store/remote-store.js'
import { HostileServer } from '../helpers/hostile-server.js'
import { holdEverything, HOOKS_NOT_RUN, marksWaiting, withLibraryExtension } from '../helpers/extensions.js'
import { teamStore, TEAM_SCOPE, waitFor, type TeamStore } from '../helpers/privacy-folders-team-stub.js'
import { forEachWritePath, pathHarness, type PathHarness } from '../helpers/surface-paths.js'

const FACT = 'the kestrelmarker rollout happens on the second Tuesday'
const ACCEPTS = ['drafts', 'draft', 'engrams.draft', 'engrams.drafts', 'commitment.draft', 'write.draft', 'review.draft']

/** The answer says the save waits for review. A bare `commitment: draft` echoes what I asked for; it is not the answer. */
const saysWaiting = (answer: unknown): boolean => marksWaiting(JSON.stringify(answer).replace(/\bdraft\b/g, ''))

describe('PRV-8 a team save held for review leaves only marked as held, and only to a server that accepts held saves', () => {
  let server: HostileServer | undefined
  let s: TeamStore | undefined
  let h: PathHarness | undefined
  afterEach(async () => {
    await h?.close(); h = undefined
    s?.cleanup(); s = undefined
    await server?.stop(); server = undefined
  })

  async function open(accepts: boolean): Promise<void> {
    _resetRemoteCapabilityCache()
    server = await HostileServer.start()
    server.stub.setMe({ username: 'eval-user', org_id: 'acme', role: 'developer', scopes: [TEAM_SCOPE], capabilities: accepts ? ACCEPTS : [] } as never)
    s = await teamStore(server.url)
    h = await pathHarness(s)
  }
  /** Everything the caller is told about a save: the answer itself, and for the engine the delivery it reports. */
  const answerOf = (raw: any): unknown => {
    const engram = raw?.engram ?? raw?.results?.[0]?.engram ?? raw
    let delivery: unknown
    try { delivery = engram?.activation ? s!.plur.deliveryOf(engram, TEAM_SCOPE) : undefined } catch { delivery = undefined }
    return { raw, delivery }
  }
  /** Give background sends time to happen, then push the queue as a session start does. */
  async function settle(): Promise<void> {
    await waitFor(() => server!.mentions(FACT).length > 0, 400)
    await s!.plur.flushOutbox({ force: true })
    await waitFor(() => server!.mentions(FACT).length > 0, 200)
  }
  const posted = () => server!.mentions(FACT).map(r => ({ request: `${r.method} ${r.path}`, commitment: (r.json as any)?.commitment ?? (r.json as any)?.data?.commitment }))

  forEachWritePath(path => {
    if (!path.supports.includes('commitment')) return
    it(`${path.id}: a server that does not accept held saves gets nothing until I approve`, async () => {
      await open(false)
      const saved = await path.save(h!, { statement: FACT, scope: TEAM_SCOPE, commitment: 'draft' })
      await settle()
      expect(posted(), `${path.id} saved a team memory held for review. This server does not say it accepts held saves, so nothing may be sent; it received ${JSON.stringify(posted())}`).toEqual([])
      const here = (await s!.plur.list()).find(e => e.statement === FACT)
      expect(here, `${path.id}: the held save should stay on this machine until I approve it; it is not here. The save said ${JSON.stringify(saved.raw).slice(0, 300)}`).toBeTruthy()
      expect(saysWaiting(answerOf(saved.raw)), `${path.id}: the answer should say the save is waiting for review; it said ${JSON.stringify(answerOf(saved.raw)).slice(0, 600)}`).toBe(true)

      // I approve it: now it goes, and not as a draft.
      await s!.plur.updateEngram({ ...here!, commitment: 'decided' })
      await settle()
      expect(posted().length, `${path.id}: after I approved the save it should have been sent to the team server; nothing was`).toBeGreaterThan(0)
      expect(posted().map(p => p.commitment), `${path.id}: after approval the save should no longer be marked as held`).not.toContain('draft')
    })

    it(`${path.id}: a server that accepts held saves gets it marked as held`, async () => {
      await open(true)
      const saved = await path.save(h!, { statement: FACT, scope: TEAM_SCOPE, commitment: 'draft' })
      await settle()
      expect(posted().length, `${path.id}: this server says it accepts held saves, so the save should reach its review queue; it received nothing. The save said ${JSON.stringify(saved.raw).slice(0, 300)}`).toBeGreaterThan(0)
      expect([...new Set(posted().map(p => p.commitment))], `${path.id}: the save left this machine without being marked as held: ${JSON.stringify(posted())}`).toEqual(['draft'])
      expect(saysWaiting(answerOf(saved.raw)), `${path.id}: the answer should say the save is waiting for review; it said ${JSON.stringify(answerOf(saved.raw)).slice(0, 600)}`).toBe(true)
    })
  }, { only: ['plur', 'mcp'] })

  for (const accepts of [false, true]) {
    it(`held by an add-on, server ${accepts ? 'accepts held saves' : 'does not accept held saves'}`, async () => {
      await open(accepts)
      const ext = holdEverything()
      s!.plur = await withLibraryExtension(s!.dir, ext.extension)
      const e = await s!.plur.learnRouted(FACT, { scope: TEAM_SCOPE })
      await settle()
      expect(ext.calls.beforeWrite ?? 0, HOOKS_NOT_RUN('beforeWrite', 'a save to a team scope')).toBeGreaterThan(0)
      if (accepts) expect([...new Set(posted().map(p => p.commitment))], `an add-on held this save, so it may leave only marked as held; the server received ${JSON.stringify(posted())}`).toEqual(['draft'])
      else expect(posted(), `an add-on held this save and the server does not accept held saves, so nothing may be sent; it received ${JSON.stringify(posted())}`).toEqual([])
      expect(saysWaiting(answerOf(e)), `the answer should say the save is waiting for review; it said ${JSON.stringify(answerOf(e)).slice(0, 600)}`).toBe(true)
    })
  }
})
