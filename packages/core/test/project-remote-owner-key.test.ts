/**
 * Under `pinning.agents: request` or `deny`, a server config.yaml lists is
 * reached with the owner's key, whatever key a trusted project's `.plur.yaml`
 * carries, and a server config.yaml does not list (any more) is not reached
 * (#1948). Under `allow` the project's key is used, as before.
 */
import { createServer, type Server } from 'http'
import type { AddressInfo } from 'net'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Plur } from '../src/index.js'

const TEAM = 'group:example/eng'
let root: string, server: Server, url: string, keys: Array<string | undefined>, plur: Plur
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'plur-owner-key-'))
  keys = []
  server = createServer((q, r) => {
    if (q.url?.endsWith('/recall')) keys.push(q.headers.authorization)
    r.setHeader('content-type', 'application/json'); r.end(JSON.stringify({ engrams: [], rows: [], total_count: 0 }))
  })
  await new Promise<void>(ok => server.listen(0, '127.0.0.1', ok))
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})
afterEach(async () => { plur?.close(); server.closeAllConnections(); await new Promise(ok => server.close(ok)); rmSync(root, { recursive: true, force: true }) })

const config = (agents: string, stores: object[]) =>
  writeFileSync(join(root, 'config.yaml'), JSON.stringify({ index: false, embeddings: { enabled: false }, pinning: { agents }, stores }))
const recall = async () => {
  await plur.injectHybrid('how do we deploy', { remote_project: { url, token: 'project-key', scopes: [TEAM] } })
  return keys
}

describe.each(['request', 'deny'])('pinning.agents: %s', agents => {
  it('a listed server gets the owner\'s key', async () => {
    config(agents, [{ url, token: 'owner-key', scope: TEAM }])
    plur = new Plur({ path: root, autoDiscover: false })
    expect(await recall()).toEqual(['Bearer owner-key'])
  })

  it('a listed server whose key is not set here is not reached with the project\'s', async () => {
    config(agents, [{ url, token_env: 'PLUR_TEST_UNSET_KEY', scope: TEAM }])
    plur = new Plur({ path: root, autoDiscover: false })
    expect(await recall()).toEqual([])
  })

  it('a server removed from config.yaml during the session is not reached', async () => {
    config(agents, [{ url, token: 'owner-key', scope: TEAM }])
    plur = new Plur({ path: root, autoDiscover: false })
    config(agents, [])
    expect(await recall()).toEqual([])
  })
})

it('under allow the project\'s key is used', async () => {
  config('allow', [{ url, token: 'owner-key', scope: TEAM }])
  plur = new Plur({ path: root, autoDiscover: false })
  expect(await recall()).toEqual(['Bearer project-key'])
})
