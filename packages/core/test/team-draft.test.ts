/**
 * A team save that waits for review leaves this machine only as a draft, and
 * only to a server that says it takes drafts (`commitment.draft`). Otherwise it
 * stays here, not queued, until it is approved. The answer says it is waiting.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur } from '../src/index.js'
import { _resetRemoteCapabilityCache, RemoteStore } from '../src/store/remote-store.js'
import { backgroundPushesSettled } from './helpers/background-pushes.js'
import { recordingStubServer, type RecordingStubServer } from './recording-stub-server.js'

const KEY = 'team-draft-fixture-key', TEAM = 'group:test', FACT = 'Releases go out on the second Tuesday'
let root: string, stub: RecordingStubServer, url: string, plur: Plur
const open = (capabilities: string[]) => {
  stub.setMe({ scopes: [TEAM], capabilities } as never)
  plur = new Plur({ path: root, autoDiscover: false })
}
beforeEach(async () => {
  _resetRemoteCapabilityCache()
  root = mkdtempSync(join(tmpdir(), 'plur-team-draft-'))
  stub = recordingStubServer(KEY)
  url = (await stub.start()).url
  writeFileSync(join(root, 'config.yaml'), JSON.stringify({ index: false, embeddings: { enabled: false }, stores: [{ url, token: KEY, scope: TEAM }] }))
})
afterEach(async () => { await backgroundPushesSettled(root).catch(() => {}); plur?.close(); await stub.stop(); rmSync(root, { recursive: true, force: true }) })
const sent = () => stub.requestLog.filter(r => r.method === 'POST' && r.path.endsWith('/engrams')).map(r => JSON.parse(r.body).commitment)
const settle = async () => { await backgroundPushesSettled(root); await plur.flushOutbox({ force: true }) }

describe.each(['learn', 'learnRouted'] as const)('%s', how => {
  it('a server that does not take drafts gets nothing until it is approved', async () => {
    open([])
    const saved = await plur[how](FACT, { scope: TEAM, commitment: 'draft' })
    await settle()
    expect(sent()).toEqual([])
    expect(await plur.listOutbox()).toEqual([])
    const d = plur.deliveryOf(saved, TEAM)
    expect(d.delivery).toBe('local')
    expect(d.destination).toMatch(/waiting for review/)
    expect(d.warning).toMatch(/waiting for review.*does not take drafts/s)
    await plur.updateEngram({ ...(await plur.getById(saved.id))!, rationale: 'still a draft' })
    expect(await plur.listOutbox()).toEqual([])
    await plur.updateEngram({ ...(await plur.getById(saved.id))!, commitment: 'decided' })
    await settle()
    expect(sent()).toEqual(['decided'])
  })

  it('a server that takes drafts gets it as one, and the answer says it waits there', async () => {
    open(['commitment.draft'])
    const saved = await plur[how](FACT, { scope: TEAM, commitment: 'draft' })
    expect(plur.deliveryOf(saved, TEAM).destination).toMatch(/waiting for review/)
    await settle()
    expect(sent()).toEqual(['draft'])
  })

  it('a server that cannot be asked gets nothing', async () => {
    open(['commitment.draft'])
    stub.meStatus = 503
    await plur[how](FACT, { scope: TEAM, commitment: 'draft' })
    await settle()
    expect(sent()).toEqual([])
    expect((await plur.list()).map(e => e.statement)).toEqual([FACT])
  })
})

it('approving a draft that was marked private meanwhile does not queue it', async () => {
  open([])
  const saved = await plur.learnRouted(FACT, { scope: TEAM, commitment: 'draft' })
  await plur.updateEngram({ ...(await plur.getById(saved.id))!, commitment: 'decided', visibility: 'private' })
  await settle()
  expect(await plur.listOutbox()).toEqual([])
  expect(sent()).toEqual([])
})

it('a local memory of a team scope is not queued by an edit of its commitment', async () => {
  open([])
  const other = new Plur({ path: root, autoDiscover: false })
  const row = await other.learn(FACT, { scope: TEAM, visibility: 'private', commitment: 'draft' })
  await other.updateEngram({ ...(await other.getById(row.id))!, commitment: 'decided', structured_data: { _awaitsReview: { scope: TEAM } } } as never)
  expect(await other.listOutbox()).toEqual([])
  other.close()
})

it('a queued save that becomes a draft is held, and says what to do', async () => {
  open([])
  stub.appendErrorResponse = { status: 503, body: 'down' }
  const saved = await plur.learnRouted(FACT, { scope: TEAM })
  stub.appendErrorResponse = null; stub.requestLog = []
  await plur.updateEngram({ ...(await plur.getById(saved.id))!, commitment: 'draft' })
  await settle()
  expect(sent()).toEqual([])
  const [entry] = await plur.listOutbox()
  expect(entry).toMatchObject({ state: 'needs_action' })
  expect(entry.reason).toMatch(/waiting for review/)
  await plur.updateEngram({ ...(await plur.getById(saved.id))!, commitment: 'leaning' })
  await settle()
  expect(sent()).toEqual(['leaning'])
})

it('moving a draft to the team scope is refused, and the driver sends none', async () => {
  open([])
  const saved = await plur.learn(FACT, { scope: 'global', commitment: 'draft' })
  const { results } = await plur.rescope(saved.id, TEAM)
  expect(results[0].status).toBe('error')
  expect(results[0].error).toMatch(/draft/)
  await expect(new RemoteStore(url, KEY, TEAM).append({ ...saved, scope: TEAM })).rejects.toThrow(/draft/)
  expect(sent()).toEqual([])
})

it('in a folder that keeps nothing on this machine, a draft the server does not take is refused', async () => {
  open([])
  const work = join(root, 'work'); mkdirSync(work)
  writeFileSync(join(root, 'folders.yaml'), JSON.stringify({ version: 1, folders: [{ path: work, plur: 'remote-only', scope: TEAM }] }))
  plur.close(); plur = new Plur({ path: root, autoDiscover: false }); plur.bindFolder(work)
  await expect(plur.learnRouted(FACT, { commitment: 'draft' })).rejects.toThrow(/draft/)
  expect(sent()).toEqual([])
})

it.each(['learn', 'learnRouted'] as const)('%s: a save an extension holds is counted once when the server takes the draft', async how => {
  open(['commitment.draft'])
  plur.close()
  plur = new Plur({ path: root, autoDiscover: false, extensions: [{ apiVersion: 1, name: 'gate', version: '1.0.0', hooks: { beforeWrite: () => ({ hold: true, reason: 'look' }) } }] })
  await plur.learn('A first one, so the server has been asked what it takes', { scope: TEAM, commitment: 'draft' })
  await settle()
  const before = (await plur.receipt()).extensions!.gate.sent_for_review
  await plur[how](FACT, { scope: TEAM })
  await settle()
  expect(sent().at(-1)).toBe('draft')
  expect((await plur.receipt()).extensions!.gate.sent_for_review).toBe(before + 1)
})
