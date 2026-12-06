/**
 * A queued save has one remedy per failure, whichever reply names it: the learn
 * reply (`deliveryOf`) and the outbox lines both use `classifyOutboxFailure`.
 * In Claude Desktop that remedy is no terminal command (#1990).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur } from '../src/index.js'
import { classifyOutboxFailure } from '../src/outbox-health.js'

const SCOPE = 'group:example/eng'
let dir: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'plur-remedy-'))
  writeFileSync(join(dir, 'config.yaml'), JSON.stringify({ index: false, embeddings: { enabled: false }, stores: [{ url: 'http://127.0.0.1:9', token: 'x', scope: SCOPE }] }))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

const UNSET = 'the token comes from the environment variable TEAM_KEY, which is unset or empty'
const FAILURES: Array<[string, { last_status?: number; last_error: string }]> = [
  ['401', { last_status: 401, last_error: 'failed: 401' }],
  ['403', { last_status: 403, last_error: 'failed: 403' }],
  ['404', { last_status: 404, last_error: 'failed: 404' }],
  ['422', { last_status: 422, last_error: 'failed: 422' }],
  ['an unset key variable', { last_error: UNSET }],
]

describe('Claude Desktop: one remedy per failure', () => {
  it.each(FAILURES)('%s', async (_name, failure) => {
    const plur = new Plur({ path: dir, autoDiscover: false, remedyHost: 'claude-desktop' })
    const saved = await plur.learn('a fact', { scope: 'global' })
    const queued = { ...saved, scope: SCOPE, structured_data: { _outbox: { target_url: 'http://127.0.0.1:9', target_scope: SCOPE, attempt_count: 1, ...failure } } }
    const { reason } = plur.deliveryOf(queued as never)
    const verdict = classifyOutboxFailure({ host: 'claude-desktop', scope: SCOPE, has_store: true, ...failure })
    expect(verdict.next_step).toBeTruthy()
    expect(reason).toContain(verdict.next_step)
    expect(reason).not.toMatch(/`plur |config\.yaml/)
    await plur.close()
  })
})
