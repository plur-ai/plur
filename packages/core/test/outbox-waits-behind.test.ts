/** A queued correction behind a save that needs action needs action too, and says which save it waits for (#1722). */
import { afterEach, beforeEach, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur } from '../src/index.js'
import { StubServer } from './helpers/stub-server.js'

const TEAM = 'group:test', KEY = 'waits-behind-key'
let root: string, stub: StubServer, plur: Plur
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'plur-waits-'))
  stub = new StubServer(KEY)
  const { url } = await stub.start()
  writeFileSync(join(root, 'config.yaml'), JSON.stringify({ index: false, embeddings: { enabled: false }, stores: [{ url, token: KEY, scope: TEAM }] }))
  plur = new Plur({ path: root, autoDiscover: false })
})
afterEach(async () => { plur.close(); await stub.stop(); rmSync(root, { recursive: true, force: true }) })

it('on an ordinary flush, and only until the first one is delivered', async () => {
  stub.appendErrorResponse = { status: 403, body: 'no' }
  const first = await plur.learnRouted('Releases go out on Monday', { scope: TEAM })
  const second = await plur.learnRouted('Releases go out on Tuesday', { scope: TEAM, supersedes: [first.id] })
  const third = await plur.learnRouted('Releases go out on Wednesday', { scope: TEAM, supersedes: [second.id] })
  await plur.flushOutbox({ force: true })
  const by = new Map((await plur.listOutbox()).map(e => [e.id, e]))
  expect(by.get(first.id)).toMatchObject({ state: 'needs_action' })
  expect(by.get(second.id)).toMatchObject({ state: 'needs_action', reason: expect.stringContaining(`waits for ${first.id}`), next_step: by.get(first.id)!.next_step })
  expect(by.get(third.id)).toMatchObject({ state: 'needs_action', reason: expect.stringContaining(`waits for ${second.id}`) })
  stub.appendErrorResponse = null
  await plur.flushOutbox({ force: true })
  expect(await plur.listOutbox()).toEqual([])
})
