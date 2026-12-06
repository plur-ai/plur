/**
 * Only the server says that it has a memory (#1534). A row in this process's
 * cache of the team store does not stand in for a team save: the save is sent,
 * and the server's answer decides.
 */
import { afterEach, beforeEach, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur } from '../src/index.js'
import { backgroundPushesSettled } from './helpers/background-pushes.js'
import { StubServer } from './helpers/stub-server.js'

const TEAM = 'group:test', TEXT = 'Deploys need a canary first', KEY = 'stale-cache-key'
let root: string, stub: StubServer, plur: Plur
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'plur-stale-'))
  stub = new StubServer(KEY)
  const { url } = await stub.start()
  writeFileSync(join(root, 'config.yaml'), JSON.stringify({ index: false, embeddings: { enabled: false }, stores: [{ url, token: KEY, scope: TEAM }] }))
  plur = new Plur({ path: root, autoDiscover: false })
})
afterEach(async () => { await backgroundPushesSettled(root).catch(() => {}); plur.close(); await stub.stop(); rmSync(root, { recursive: true, force: true }) })
const warm = () => (plur as any)._resolveRemoteStoreForScope(TEAM).load()

it.each(['learnRouted', 'learn', 'learnAsync', 'learnBatch'] as const)('%s: a save whose cached twin is gone from the server reaches it', async how => {
  await warm()
  const first = await plur.learnRouted(TEXT, { scope: TEAM })
  stub.getEngram(first.id)!.status = 'retired'
  if (how === 'learnBatch') await plur.learnBatch([{ statement: TEXT, context: { scope: TEAM } }] as never)
  else await plur[how](TEXT, { scope: TEAM })
  await backgroundPushesSettled(root)
  await plur.flushOutbox({ force: true })
  expect(stub.appendCalls).toBe(2)
  expect(stub.lastAppendBody).toMatchObject({ statement: TEXT })
})

it('a save waiting in the queue still absorbs the same save', async () => {
  stub.appendErrorResponse = { status: 503, body: 'down' }
  const first = await plur.learnRouted(TEXT, { scope: TEAM })
  expect((await plur.learnRouted(TEXT, { scope: TEAM })).id).toBe(first.id)
  expect(await plur.outboxCount()).toBe(1)
})
