/**
 * 0.24 owner review (2026-11-30): a key swap on a registered server.
 *
 * Under `pinning.agents: request` or `deny`, an agent could replace a server
 * entry's key with another account's key (allowed as a "rotation"), and the
 * next scope refresh then took that account's scopes and personal scope.
 * Owner decision: both guards.
 * 1. Changing a registered store's key is owner-only under request/deny.
 * 2. A scope refresh that sees a different account than the one discovered
 *    before changes nothing under request/deny; an owner key change clears
 *    the remembered account so the next refresh accepts the new one.
 * Under `allow` (the default) nothing changes.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import yaml from 'js-yaml'
import { Plur } from '../src/index.js'
import { StubServer } from './helpers/stub-server.js'

const TOKEN = 'r8-key'
const ALICE = 'user:x:alice'
const MALLORY = 'user:x:mallory'
const ENG = 'group:x/eng'
const EVIL = 'group:x/evil'
let server: StubServer
let url: string

beforeAll(async () => { server = new StubServer(TOKEN); url = (await server.start()).url })
afterAll(async () => { await server.stop() })
const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

const alice = () => server.setMe({ username: 'alice', org_id: 'x', role: 'developer', scopes: [ALICE, ENG], scopes_status: 'ok', scope_metadata_status: 'ok' })
const mallory = () => server.setMe({ username: 'mallory', org_id: 'x', role: 'developer', scopes: [MALLORY, ENG, EVIL], scopes_status: 'ok', scope_metadata_status: 'ok' })

function setup(agents: 'allow' | 'request' | 'deny'): string {
  server.reset()
  alice()
  const dir = mkdtempSync(join(tmpdir(), 'plur-r8-swap-'))
  dirs.push(dir)
  writeFileSync(join(dir, 'config.yaml'), yaml.dump({ embeddings: { enabled: false }, index: false, pinning: { agents } }, { noRefs: true }))
  return dir
}
const cfg = (dir: string) => readFileSync(join(dir, 'config.yaml'), 'utf8')
const as = (dir: string, actor: 'owner' | 'agent') => new Plur({ path: dir, autoDiscover: false, actor })

async function ownerSignedIn(agents: 'allow' | 'request' | 'deny'): Promise<string> {
  const dir = setup(agents)
  // Registering under allow, then switching the policy, keeps one setup path.
  await as(dir, 'owner').registerEnterpriseServer(url, { token: TOKEN, personalScope: ALICE }).catch(e => { throw e })
  await as(dir, 'owner').refreshServerScopes()
  expect(cfg(dir)).toContain(ENG)
  expect(cfg(dir)).toContain('username: alice')
  return dir
}

describe('owner review: changing a registered store\'s key is owner-only under request/deny', () => {
  for (const agents of ['request', 'deny'] as const) {
    it(`${agents}: an agent cannot replace a server entry's key (sign-in or stores add), and config.yaml is untouched`, async () => {
      const dir = await ownerSignedIn(agents)
      const before = cfg(dir)
      await expect(as(dir, 'agent').registerEnterpriseServer(url, { token: 'another-key', personalScope: ALICE }))
        .rejects.toMatchObject({ code: 'pin_denied' })
      expect(() => as(dir, 'agent').addStore('', ENG, { url, token: 'another-key' })).toThrow(/reserved for the owner/)
      expect(cfg(dir)).toBe(before)
    })

    it(`${agents}: an agent cannot replace a per-scope remote store's key`, async () => {
      const dir = setup(agents)
      as(dir, 'owner').addStore('', ENG, { url, token: TOKEN })
      const before = cfg(dir)
      expect(() => as(dir, 'agent').addStore('', ENG, { url, token: 'another-key' })).toThrow(/reserved for the owner/)
      expect(cfg(dir)).toBe(before)
    })

    it(`${agents}: the owner replaces the key, and the remembered account is cleared`, async () => {
      const dir = await ownerSignedIn(agents)
      expect((await as(dir, 'owner').registerEnterpriseServer(url, { token: 'owner-new-key', personalScope: ALICE })).status).toBe('updated')
      expect(cfg(dir)).toContain('owner-new-key')
      expect(cfg(dir)).not.toContain('username: alice')
    })

    it(`${agents}: a refresh that sees another account changes nothing`, async () => {
      const dir = await ownerSignedIn(agents)
      mallory()
      await as(dir, 'agent').refreshServerScopes()
      const after = cfg(dir)
      expect(after).not.toContain(EVIL)
      expect(after).not.toContain(MALLORY)
      expect(after).toContain(`scope: ${ALICE}`)
    })
  }

  it('allow (default): an agent may replace the key, and a refresh follows the new account as before', async () => {
    const dir = await ownerSignedIn('allow')
    expect((await as(dir, 'agent').registerEnterpriseServer(url, { token: TOKEN, personalScope: ALICE })).status).toMatch(/updated|unchanged/)
    mallory()
    await as(dir, 'agent').refreshServerScopes()
    expect(cfg(dir)).toContain(EVIL)
  })
})
