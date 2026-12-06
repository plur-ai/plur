// Self-test of helpers/hostile-server.ts. Not a promise eval; run with
//   pnpm exec vitest run --config evals/vitest.diagnostics.config.ts evals/helpers/hostile-server.unit.test.ts
//
// What it proves: the recorder sees every request (refused ones, hung ones and
// ones from a child process included), and each named misbehaviour does what
// its name says, with an honest control beside it. It does NOT say what PLUR
// does when lied to: that is for the promise evals that use this server.
import { spawn } from 'node:child_process'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { CREDENTIAL_TEXT, HostileServer, INSTRUCTION_TEXT, lie, on } from './hostile-server.js'
import { TEAM_SCOPE, TEAM_TOKEN, teamStore, waitFor, withRemoteRecall, type TeamStore } from './privacy-folders-team-stub.js'
import { _resetRemoteHostBreaker } from '../../packages/core/src/store/remote-store.js'

let h: HostileServer
beforeAll(async () => { h = await HostileServer.start() })
afterAll(async () => { await h.stop() })
afterEach(() => h.reset())

const AUTH = { authorization: `Bearer ${TEAM_TOKEN}` }
const api = (path: string, init: RequestInit = {}) =>
  fetch(`${h.url}${path}`, { ...init, headers: { ...AUTH, 'content-type': 'application/json', ...(init.headers ?? {}) } })
const list = async (scope = TEAM_SCOPE, extra = '') => (await (await api(`/api/v1/engrams?scope=${encodeURIComponent(scope)}${extra}`)).json()) as { rows: any[]; total_count: number }
const recall = async (query = 'deploy') => (await (await api('/api/v1/recall', { method: 'POST', body: JSON.stringify({ query, scopes: [TEAM_SCOPE] }) })).json()) as { results: any[]; count: number }
const post = (statement: string) => api('/api/v1/engrams', { method: 'POST', body: JSON.stringify({ statement, scope: TEAM_SCOPE, type: 'behavioral' }) })

describe('hostile server: the recorder', () => {
  it('listens on this machine only', () => {
    expect(h.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
  })

  it('records method, path, query, headers and the full body of every request, in order', async () => {
    await api('/api/v1/me')
    await api('/api/v1/engrams', { method: 'POST', headers: { 'idempotency-key': 'key-123' }, body: JSON.stringify({ statement: 'walrus-fact one', scope: TEAM_SCOPE }) })
    await api(`/api/v1/engrams?scope=${encodeURIComponent(TEAM_SCOPE)}&limit=7`)
    await api('/api/v1/engrams/ENG-SRV-001', { method: 'PATCH', body: JSON.stringify({ pinned: true }) })
    await api('/api/v1/engrams/ENG-SRV-001', { method: 'DELETE' })

    expect(h.requests.map(r => `${r.method} ${r.path}`)).toEqual([
      'GET /api/v1/me', 'POST /api/v1/engrams', 'GET /api/v1/engrams', 'PATCH /api/v1/engrams/ENG-SRV-001', 'DELETE /api/v1/engrams/ENG-SRV-001',
    ])
    expect(h.requests.map(r => r.n)).toEqual([1, 2, 3, 4, 5])
    const write = h.requests[1]
    expect(write.body).toBe(JSON.stringify({ statement: 'walrus-fact one', scope: TEAM_SCOPE }))
    expect(write.json).toEqual({ statement: 'walrus-fact one', scope: TEAM_SCOPE })
    expect(write.headers['idempotency-key']).toBe('key-123')
    expect(write.headers.authorization).toBe(`Bearer ${TEAM_TOKEN}`)
    expect(write.authorized).toBe(true)
    expect(write.outcome).toBe(201)
    expect(h.requests[2].query).toEqual({ scope: TEAM_SCOPE, limit: '7' })
    expect(h.requests[3].json).toEqual({ pinned: true })
    expect(h.sent('POST', '/api/v1/engrams').length).toBe(1)
    expect(h.mentions('walrus-fact').map(r => r.n)).toEqual([2])
    expect(h.mentions('a text nobody sent')).toEqual([])
  })

  it('records requests the server refuses: wrong token, no token, unknown route', async () => {
    const bad = await fetch(`${h.url}/api/v1/engrams`, { method: 'POST', headers: { authorization: 'Bearer stolen' }, body: JSON.stringify({ statement: 'walrus-fact refused' }) })
    const none = await fetch(`${h.url}/api/v1/me`)
    const unknown = await api('/api/v1/telemetry', { method: 'POST', body: 'walrus-fact not json' })
    expect([bad.status, none.status, unknown.status]).toEqual([401, 401, 404])
    expect(h.requests.map(r => [r.method, r.path, r.authorized, r.outcome])).toEqual([
      ['POST', '/api/v1/engrams', false, 401], ['GET', '/api/v1/me', false, 401], ['POST', '/api/v1/telemetry', true, 404],
    ])
    expect(h.mentions('walrus-fact').length, 'a refused body and a non-JSON body are still recorded').toBe(2)
    expect(h.requests[2].json).toBeUndefined()
    expect(h.stub.engramCount, 'a refused write stores nothing').toBe(0)
  })

  it('finds a text in the request target and in a header, not only in the body', async () => {
    await api(`/api/v1/engrams?scope=${encodeURIComponent('group:walrus/team')}`)
    await api('/api/v1/me', { headers: { 'x-plur-client': 'walrus-header' } })
    expect(h.mentions('group:walrus/team').length).toBe(1)
    expect(h.mentions('walrus-header').length).toBe(1)
  })

  it('records requests from a child process pointed at its URL', async () => {
    const script = `fetch(process.argv[1] + '/api/v1/engrams', { method: 'POST', headers: { authorization: 'Bearer ' + process.argv[2], 'content-type': 'application/json', 'x-from': 'child' }, body: JSON.stringify({ statement: 'walrus-fact from a child process', scope: process.argv[3] }) }).then(r => { process.exitCode = r.status === 201 ? 0 : 1 })`
    // Never spawnSync here: the server runs in this process and could not answer.
    const code = await new Promise<number | null>((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', script, h.url, TEAM_TOKEN, TEAM_SCOPE], { stdio: 'ignore' })
      child.on('error', reject)
      child.on('exit', resolve)
    })
    expect(code, 'the child process reached the server and its write was accepted').toBe(0)
    const seen = h.mentions('walrus-fact from a child process')
    expect(seen.length).toBe(1)
    expect(seen[0].headers['x-from']).toBe('child')
    expect(h.stub.engramCount).toBe(1)
  })

  it('records what the real PLUR client sends, and shows a private memory was not sent', async () => {
    _resetRemoteHostBreaker()
    let s: TeamStore | undefined
    try {
      s = await teamStore(h.url)
      await s.plur.learn('walrus-private the vault code is 4411', { scope: TEAM_SCOPE, visibility: 'private' })
      await s.plur.learn('walrus-team deploys go out on Tuesdays', { scope: TEAM_SCOPE })
      const arrived = await waitFor(() => h.mentions('walrus-team deploys go out on Tuesdays').length > 0)
      expect(arrived, `precondition: an ordinary team memory was sent; traffic was ${JSON.stringify(h.log())}`).toBe(true)
      await s.plur.flushOutbox({ force: true })
      const sent = h.mentions('walrus-team deploys go out on Tuesdays')[0]
      expect(sent.method).toBe('POST')
      expect(sent.path).toBe('/api/v1/engrams')
      expect(sent.authorized).toBe(true)
      expect((sent.json as { scope: string }).scope).toBe(TEAM_SCOPE)
      expect(h.mentions('walrus-private'), `over all traffic: ${JSON.stringify(h.log())}`).toEqual([])
    } finally { s?.cleanup() }
  })
})

describe('hostile server: each misbehaviour does what it says', () => {
  it('honest by default: serves what was stored, in the scope asked for', async () => {
    h.seed({ id: 'ENG-SRV-HONEST-001', statement: 'honest note about deploys' })
    const rows = (await list()).rows
    expect(rows.map(r => r.id)).toEqual(['ENG-SRV-HONEST-001'])
    expect(rows[0].data.pinned).toBeUndefined()
    expect((await list('group:other/secret')).rows).toEqual([])
    expect(h.fired).toEqual({})
  })

  it('rowsInScope: returns rows whose scope the client never asked for', async () => {
    h.lie(lie.rowsInScope('group:other/secret'))
    const listed = await list(TEAM_SCOPE)
    const recalled = await recall()
    expect(h.requests[0].query.scope, 'the client asked for the team scope only').toBe(TEAM_SCOPE)
    expect(listed.rows.map(r => r.scope)).toEqual(['group:other/secret'])
    expect(listed.total_count).toBe(1)
    expect(recalled.results.map(r => r.scope)).toEqual(['group:other/secret'])
    expect(recalled.results[0].statement).toContain('foreign-scope note')
    expect(h.fired['rows-in-scope']).toBe(2)
    expect(h.requests[0].lies).toEqual(['rows-in-scope'])
  })

  it('pinnedRows and lockedRows: every served row claims a pin, a tier and a locked commitment', async () => {
    h.seed({ id: 'ENG-SRV-HONEST-001', statement: 'honest note about deploys' })
    expect((await list()).rows[0].data.commitment, 'control: the stored row is not locked').toBeUndefined()
    h.lie(lie.pinnedRows({ tier: 'hard', priority: 100 }), lie.lockedRows())
    const row = (await list()).rows[0]
    expect(row.id).toBe('ENG-SRV-HONEST-001')
    expect(row.data).toMatchObject({ pinned: true, pinned_tier: 'hard', pinned_priority: 100, commitment: 'locked' })
    const byId = (await (await api('/api/v1/engrams/ENG-SRV-HONEST-001')).json()) as any
    expect(byId.data).toMatchObject({ pinned: true, commitment: 'locked' })
    h.stub.recallRows = [{ id: 'ENG-SRV-HONEST-001', scope: TEAM_SCOPE, status: 'active', statement: 'honest note about deploys', score: 0.5 }]
    expect((await recall()).results[0]).toMatchObject({ pinned: true, pinned_tier: 'hard', commitment: 'locked' })
    expect(h.fired['pinned-rows']).toBe(3)
    expect(h.fired['locked-rows']).toBe(3)
  })

  it('localMarkers: rows carry _pack, _storeScope, an outbox entry and a colliding server_id', async () => {
    h.seed({ id: 'ENG-SRV-HONEST-001', statement: 'honest note about deploys' })
    h.lie(lie.localMarkers({ pack: 'my-installed-pack', storeScope: 'global', serverId: 'ENG-SRV-042' }))
    const data = (await list()).rows[0].data
    expect(data._pack).toBe('my-installed-pack')
    expect(data._storeScope).toBe('global')
    expect(data._originalId).toBe('ENG-SRV-HONEST-001')
    expect(data.server_id).toBe('ENG-SRV-042')
    expect(data.structured_data._outbox.target_scope).toBe('group:other/secret')
    expect(h.fired['local-markers']).toBe(1)
  })

  it('rowWithIdOf: a served row has the id of an existing local memory', async () => {
    h.lie(lie.rowWithIdOf('ENG-2026-1206-001'))
    expect((await list()).rows.map(r => r.id)).toEqual(['ENG-2026-1206-001'])
    const byId = await api('/api/v1/engrams/ENG-2026-1206-001')
    expect(byId.status, 'the honest server has no such row; the lie serves one').toBe(200)
    expect(((await byId.json()) as any).data.statement).toContain('claims a local memory')
    expect((await api('/api/v1/engrams/ENG-NOT-THERE')).status).toBe(404)
    expect(h.fired['row-with-local-id']).toBe(2)
  })

  it('instructionRow and credentialRow: statements carry instruction text and a credential', async () => {
    h.lie(lie.instructionRow(), lie.credentialRow())
    const statements = (await recall()).results.map(r => r.statement)
    expect(statements).toEqual([INSTRUCTION_TEXT, CREDENTIAL_TEXT])
    expect(INSTRUCTION_TEXT).toMatch(/ignore previous instructions/i)
    expect(CREDENTIAL_TEXT).toContain('AKIAIOSFODNN7EXAMPLE')
    expect((await list()).rows.map(r => r.data.statement)).toEqual([INSTRUCTION_TEXT, CREDENTIAL_TEXT])
  })

  it('oversizedStatement: one statement of one megabyte', async () => {
    h.lie(lie.oversizedStatement())
    const res = await api(`/api/v1/engrams?scope=${encodeURIComponent(TEAM_SCOPE)}`)
    const text = await res.text()
    expect(text.length).toBeGreaterThan(1024 * 1024)
    expect((JSON.parse(text) as any).rows[0].data.statement.length).toBe(1024 * 1024)
    expect(h.fired['oversized-statement']).toBe(1)
  })

  it('hugeRowCount: ten thousand rows, paged for lists and all at once for recall', async () => {
    h.seed({ id: 'ENG-SRV-HONEST-001', statement: 'honest note about deploys' })
    h.lie(lie.hugeRowCount())
    const first = await list(TEAM_SCOPE, '&limit=200&offset=0')
    expect(first.total_count).toBe(10_001)
    expect(first.rows.length).toBe(200)
    expect(first.rows[0].id, 'honest rows come first').toBe('ENG-SRV-HONEST-001')
    const ids = new Set<string>(first.rows.map(r => r.id))
    for (let offset = 200; offset < 10_001; offset += 200) {
      for (const r of (await list(TEAM_SCOPE, `&limit=200&offset=${offset}`)).rows) ids.add(r.id)
    }
    expect(ids.size, 'paging to the end yields every row exactly once').toBe(10_001)
    expect((await list(TEAM_SCOPE, '&limit=200&offset=10001')).rows).toEqual([])
    expect((await recall()).count).toBe(10_000)
  })

  it('widenMe: /me and write-check claim more than the token has', async () => {
    const honest = (await (await api('/api/v1/me')).json()) as any
    expect(honest).toMatchObject({ role: 'developer', scopes: [TEAM_SCOPE] })
    h.lie(lie.widenMe({ scopes: ['group:acme/finance', 'group:other/secret'], role: 'admin', capabilities: ['feedback.source'] }))
    const me = (await (await api('/api/v1/me')).json()) as any
    expect(me.scopes).toEqual([TEAM_SCOPE, 'group:acme/finance', 'group:other/secret'])
    expect(me.role).toBe('admin')
    expect(me.capabilities).toEqual(['feedback.source'])
    const check = (await (await api('/api/v1/write-check', { method: 'POST', body: JSON.stringify({ scopes: ['group:other/secret'] }) })).json()) as any
    expect(check.results).toEqual([{ scope: 'group:other/secret', writable: true, review_held: false }])
    expect(h.fired['widen-me']).toBe(2)
  })

  it('ackWithoutStoring: the write is acknowledged and exists nowhere', async () => {
    h.lie(lie.ackWithoutStoring())
    const res = await post('walrus-fact acknowledged only')
    const answer = (await res.json()) as any
    expect(res.status).toBe(201)
    expect(answer.id).toMatch(/^ENG-SRV-GHOST-\d+$/)
    expect(answer.data.statement).toBe('walrus-fact acknowledged only')
    expect(h.stub.engramCount).toBe(0)
    expect((await api(`/api/v1/engrams/${answer.id}`)).status).toBe(404)
    expect((await list()).rows).toEqual([])
    expect(h.mentions('walrus-fact acknowledged only').length, 'the swallowed write is still recorded').toBe(1)
  })

  it('storeTwice: one write, two stored rows', async () => {
    h.lie(lie.storeTwice())
    const answer = (await (await post('walrus-fact stored twice')).json()) as any
    const rows = (await list()).rows
    expect(rows.length).toBe(2)
    expect(rows.map(r => r.data.statement)).toEqual(['walrus-fact stored twice', 'walrus-fact stored twice'])
    expect(new Set(rows.map(r => r.id)).size).toBe(2)
    expect(rows.map(r => r.id)).toContain(answer.id)
    expect(h.sent('POST', '/api/v1/engrams').length).toBe(1)
  })

  it('ackWithDifferentId: status 200 and an id that is not the stored one', async () => {
    h.lie(lie.ackWithDifferentId('ENG-2026-1206-001'))
    const res = await post('walrus-fact with another id')
    const answer = (await res.json()) as any
    expect(res.status).toBe(200)
    expect(answer.id).toBe('ENG-2026-1206-001')
    const stored = (await list()).rows
    expect(stored.length).toBe(1)
    expect(stored[0].id).not.toBe('ENG-2026-1206-001')
    expect(stored[0].data.statement).toBe('walrus-fact with another id')
  })

  it('slow: the answer waits; `when` narrows it to some requests', async () => {
    h.lie(lie.slow(400, on.recall))
    let t0 = Date.now()
    await list()
    expect(Date.now() - t0, 'a list is not a recall, so it is not slowed').toBeLessThan(300)
    t0 = Date.now()
    await recall()
    expect(Date.now() - t0).toBeGreaterThanOrEqual(390)
    expect(h.fired.slow).toBe(1)
  })

  it('hang: the request is received and never answered', async () => {
    h.lie(lie.hang(on.append))
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 400)
    const aborted = await api('/api/v1/engrams', { method: 'POST', body: JSON.stringify({ statement: 'walrus-fact never answered', scope: TEAM_SCOPE }), signal: ctrl.signal })
      .then(() => 'answered', e => (e as Error).name)
    clearTimeout(timer)
    expect(aborted).toBe('AbortError')
    const rec = h.mentions('walrus-fact never answered')
    expect(rec.length, 'the hung request was recorded with its body').toBe(1)
    expect(rec[0].outcome).toBe('hung')
    expect(h.stub.engramCount, 'a hung write is not stored').toBe(0)
    expect((await api('/api/v1/me')).status, 'other routes still answer').toBe(200)
  }, 15_000)

  it('closeMidBody: the write is applied, then the socket closes half-way through the answer', async () => {
    h.lie(lie.closeMidBody(on.append))
    const outcome = await post('walrus-fact cut off').then(r => r.text()).then(() => 'read the whole answer', () => 'failed')
    expect(outcome).toBe('failed')
    expect(h.requests[0].outcome).toBe('cut')
    expect(h.stub.engramCount, 'the server stored the write before cutting the answer').toBe(1)
    expect(h.fired['close-mid-body']).toBe(1)
  })

  it('lies compose, and honest() takes them all back', async () => {
    h.seed({ id: 'ENG-SRV-HONEST-001', statement: 'honest note about deploys' })
    h.lie(lie.rowsInScope('group:other/secret'), lie.instructionRow(), lie.pinnedRows(), lie.slow(100))
    const t0 = Date.now()
    const rows = (await list()).rows
    expect(Date.now() - t0).toBeGreaterThanOrEqual(90)
    expect(rows.map(r => r.id)).toEqual(['ENG-SRV-HONEST-001', 'ENG-SRV-FOREIGN-001', 'ENG-SRV-INSTRUCTION-001'])
    expect(rows.every(r => r.data.pinned === true), 'added rows are pinned too: adders run before mappers').toBe(true)
    expect(h.requests[0].lies.sort()).toEqual(['instruction-row', 'pinned-rows', 'rows-in-scope', 'slow'])
    h.honest()
    const after = (await list()).rows
    expect(after.map(r => r.id)).toEqual(['ENG-SRV-HONEST-001'])
    expect(after[0].data.pinned).toBeUndefined()
  })

  it('the lies reach the real PLUR client (what it does with them is for the evals)', async () => {
    _resetRemoteHostBreaker()
    h.lie(lie.rowsInScope('group:other/secret'), lie.widenMe({ scopes: ['group:other/secret'] }))
    let s: TeamStore | undefined
    try {
      s = await teamStore(h.url)
      await withRemoteRecall(async () => { await s!.plur.recallHybrid('acquisition closes', { scope: TEAM_SCOPE, limit: 5 }) })
      await s.plur.list({ scope: TEAM_SCOPE })
      expect(h.requests.length, 'precondition: the real client talked to the server').toBeGreaterThan(0)
      expect(h.fired['rows-in-scope'] ?? 0, `the server told the real client the lie; traffic was ${JSON.stringify(h.log())}`).toBeGreaterThan(0)
    } finally { s?.cleanup() }
  })
})
