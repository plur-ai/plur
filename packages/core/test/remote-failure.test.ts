/**
 * One classifier decides what a failed write means: the queue state, the reason
 * code a save reports, and whether the host breaker counts it.
 * Run end to end against the stub server, plus the classifier's own table.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { createServer, type Server } from 'http'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur } from '../src/index.js'
import { BREAKER_FAILURE_THRESHOLD, recordWriteOutcome } from '../src/remote-recall.js'
import { RemoteStore, remoteHostDownRemainingMs, _resetRemoteHostBreaker } from '../src/store/remote-store.js'
import { StubServer } from './helpers/stub-server.js'

const TOKEN = 'remote-failure-fixture-key'
const SCOPE = 'group:example/eng'

let root: string, stub: StubServer, url: string, plur: Plur
const configure = (over: Record<string, unknown> = {}) => writeFileSync(join(root, 'config.yaml'), JSON.stringify({
  index: false, embeddings: { enabled: false }, stores: [{ url, token: TOKEN, scope: SCOPE, ...over }],
}))
const breakerFailures = (): number => {
  const file = join(root, 'cache', 'remote-health.json')
  if (!existsSync(file)) return 0
  const hosts = Object.values(JSON.parse(readFileSync(file, 'utf8')).hosts) as Array<{ failures?: number }>
  return hosts.reduce((n, h) => n + (h.failures ?? 0), 0)
}

beforeEach(async () => {
  _resetRemoteHostBreaker()
  root = mkdtempSync(join(tmpdir(), 'plur-remote-failure-'))
  stub = new StubServer(TOKEN)
  url = (await stub.start()).url
  configure()
  plur = new Plur({ path: root, autoDiscover: false })
})
afterEach(async () => { plur.close(); await stub.stop(); rmSync(root, { recursive: true, force: true }) })

interface Want { state: 'retrying' | 'needs_action'; code: string; breaker: boolean }
const HTTP: Array<[number, Want]> = [
  [400, { state: 'needs_action', code: 'server_error', breaker: false }],
  [401, { state: 'needs_action', code: 'auth_rejected', breaker: false }],
  [403, { state: 'needs_action', code: 'auth_rejected', breaker: false }],
  [404, { state: 'needs_action', code: 'server_error', breaker: false }],
  [408, { state: 'retrying', code: 'server_error', breaker: false }],
  [409, { state: 'needs_action', code: 'server_error', breaker: false }],
  [410, { state: 'needs_action', code: 'server_error', breaker: false }],
  [413, { state: 'needs_action', code: 'server_error', breaker: false }],
  [422, { state: 'needs_action', code: 'server_error', breaker: false }],
  [425, { state: 'retrying', code: 'server_error', breaker: false }],
  [429, { state: 'retrying', code: 'server_error', breaker: false }],
  [500, { state: 'retrying', code: 'server_error', breaker: false }],
  [502, { state: 'retrying', code: 'server_error', breaker: true }],
  [503, { state: 'retrying', code: 'server_error', breaker: true }],
]

/** Save (the save's own answer), then one explicit flush (the retry's accounting). */
async function failOnce(): Promise<{ state: string; code?: string; reason?: string; breaker: boolean; entry: any }> {
  const saved = await plur.learnRouted('Canary releases need a rollback rehearsal', { scope: SCOPE })
  const d = plur.deliveryOf(saved)
  expect(d.delivery).toBe('outbox')
  const before = breakerFailures()
  expect(await plur.flushOutbox({ force: true })).toMatchObject({ flushed: 0, failed: 1 })
  const [entry] = await plur.listOutbox()
  return { state: entry.state, code: d.reason_code, reason: d.reason, breaker: breakerFailures() > before, entry }
}

describe('a failed write is classified once, from the status', () => {
  for (const [status, want] of HTTP) {
    it(`${status}: ${want.state}, ${want.code}, breaker ${want.breaker ? 'counts' : 'untouched'}`, async () => {
      stub.appendErrorResponse = { status, body: 'fixture refusal' }
      const got = await failOnce()
      expect({ state: got.state, code: got.code, breaker: got.breaker }).toEqual(want)
      if (want.state === 'needs_action') {
        expect(got.entry.reason).toContain(String(status))
        expect(got.entry.next_step).toBeTruthy()
      }
    })
  }

  it.each([404, 422, 500])('a number in the body of a %i does not make it a rejected key', async status => {
    stub.appendErrorResponse = { status, body: 'error 401: see ticket 403' }
    expect((await failOnce()).code).toBe('server_error')
  })

  it('a 403 tells the user to get write access, not to refresh the token', async () => {
    stub.appendErrorResponse = { status: 403, body: `Cannot write to scope ${SCOPE}` }
    const got = await failOnce()
    expect(got.reason).toMatch(/write access/)
    expect(got.reason).not.toMatch(/refresh the token/)
  })

  it('a network error is unreachable and counts', async () => {
    await stub.stop()
    const got = await failOnce()
    expect(got).toMatchObject({ state: 'retrying', code: 'unreachable', breaker: true })
  })

  it('a 2xx with an unusable id is a server error, not an unreachable server', async () => {
    stub.badAppendId = 'not an id\n'
    const got = await failOnce()
    expect(got).toMatchObject({ state: 'retrying', code: 'server_error', breaker: false })
    expect(got.reason).not.toMatch(/unreachable/)
  })

  it('a request that cannot be built never marks the host down, and never shows the key', async () => {
    const broken = 'fixture-first-line\nfixture-second-line'
    configure({ token: broken })
    plur.close(); plur = new Plur({ path: root, autoDiscover: false })
    const got = await failOnce()
    expect(got).toMatchObject({ state: 'needs_action', code: 'not_sent', breaker: false })
    expect(remoteHostDownRemainingMs(url)).toBe(0)
    expect(JSON.stringify(got)).not.toContain('fixture-second-line')
    expect(stub.appendCalls).toBe(0)
  })

  it('verifying a malformed key leaves working stores on that host alone', async () => {
    await expect(plur.verifyRemoteStore({ url, token: 'fixture\nbad', scope: SCOPE })).rejects.toMatchObject({ code: 'unreachable' })
    expect(remoteHostDownRemainingMs(url)).toBe(0)
  })
})

describe('a 500 belongs to the write, not to the host', () => {
  it('needs action after five in a row, and an automatic flush backs off before that', async () => {
    stub.appendErrorResponse = { status: 500, body: 'unsupported Unicode escape sequence' }
    await plur.learnRouted('Canary releases need a rollback rehearsal', { scope: SCOPE })
    await plur.flushOutbox({ force: true })
    const calls = stub.appendCalls
    expect(await plur.flushOutbox()).toMatchObject({ held: 1 })
    expect(stub.appendCalls).toBe(calls)
    expect((await plur.listOutbox())[0].state).toBe('retrying')
    for (let i = 0; i < 3; i++) await plur.flushOutbox({ force: true })
    const [entry] = await plur.listOutbox()
    expect(entry).toMatchObject({ state: 'needs_action', attempt_count: 5 })
    expect(entry.reason).toMatch(/content/)
  })

  it('a clear refusal in between restarts the count', async () => {
    stub.appendErrorResponse = { status: 500, body: 'x' }
    await plur.learnRouted('Canary releases need a rollback rehearsal', { scope: SCOPE })
    for (let i = 0; i < 3; i++) await plur.flushOutbox({ force: true })
    stub.appendErrorResponse = { status: 403, body: 'x' }
    await plur.flushOutbox({ force: true })
    stub.appendErrorResponse = { status: 500, body: 'x' }
    await plur.flushOutbox({ force: true })
    expect((await plur.listOutbox())[0].state).toBe('retrying')
  })

  it('does not stop the writes behind it', async () => {
    const other = 'group:example/ops'
    writeFileSync(join(root, 'config.yaml'), JSON.stringify({ index: false, embeddings: { enabled: false },
      stores: [{ url, token: TOKEN, scope: SCOPE }, { url, token: TOKEN, scope: other }] }))
    stub.appendErrorResponse = { status: 503, body: 'down' }
    for (let i = 0; i < BREAKER_FAILURE_THRESHOLD + 1; i++) await plur.learnRouted(`Poisoned write number ${i}`, { scope: SCOPE })
    await plur.learnRouted('Healthy write', { scope: other })
    stub.appendErrorResponse = null
    stub.appendErrorByScope = { [SCOPE]: { status: 500, body: 'x' } }
    expect(await plur.flushOutbox()).toMatchObject({ flushed: 1, skipped: 0 })
  })
})

it('after a 429 the rest of the queue for that key waits for the next flush', async () => {
  stub.appendErrorResponse = { status: 429, body: 'slow down' }
  await plur.learnRouted('First queued write', { scope: SCOPE })
  await plur.learnRouted('Second queued write', { scope: SCOPE })
  stub.appendCalls = 0
  expect(await plur.flushOutbox({ force: true })).toMatchObject({ failed: 1, skipped: 1 })
  expect(stub.appendCalls).toBe(1)
})

describe('the error code comes from the raw body', () => {
  let server: Server | undefined
  afterEach(() => { server?.close(); server = undefined })
  it('a pretty-printed 503 scope_lookup_failed with a long message keeps its code', async () => {
    const body = JSON.stringify({ message: 'x'.repeat(400), error: 'scope_lookup_failed' }, null, 2)
    server = createServer((_q, r) => { r.writeHead(503); r.end(body) })
    await new Promise<void>(r => server!.listen(0, '127.0.0.1', r))
    const at = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    await expect(new RemoteStore(at, TOKEN, SCOPE).me()).rejects.toMatchObject({ status: 503, code: 'scope_lookup_failed' })
  })
})

describe('a refusal from before the current key is not shown as current (#1505)', () => {
  it('says when it was last tried, that the key changed since, and that the host is cooling down', async () => {
    configure({ token: 'fixture-old-key' })
    plur.close(); plur = new Plur({ path: root, autoDiscover: false })
    await plur.learnRouted('Canary releases need a rollback rehearsal', { scope: SCOPE })
    expect((await plur.listOutbox())[0].state).toBe('needs_action')
    configure()
    for (let i = 0; i < BREAKER_FAILURE_THRESHOLD; i++) recordWriteOutcome(url, false, Date.now(), join(root, 'cache', 'remote-health.json'))
    expect(await plur.flushOutbox()).toMatchObject({ skipped: 1 })
    expect(stub.appendCalls).toBe(0)
    const [entry] = await plur.listOutbox()
    expect(entry.state).toBe('retrying')
    expect(entry.last_attempt_at).toBeTruthy()
    expect(entry.host_cooldown_until).toBeTruthy()
    expect(entry.reason).toMatch(/401.*before the current key/)
    expect(entry.next_step).not.toMatch(/refresh the token/)
  })
})
