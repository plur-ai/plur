/**
 * A memory whose stored visibility is `private` does not leave this machine
 * for a team server by any path, unless the caller opts in for that call.
 *
 * Stored `private` means one of two things PLUR cannot tell apart: the user
 * marked it private, or the row was written before visibility stopped being
 * defaulted. Either way it is treated as possibly asserted.
 *
 * Every "nothing was sent" check reads the stub server's full request log
 * (any method, any route) and is paired with a control save in the same test
 * that did reach the server, so the server was reachable and the route open.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, readFileSync, writeFileSync, existsSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import yaml from 'js-yaml'
import { Plur } from '../src/index.js'
import { RemoteStore } from '../src/store/remote-store.js'
import { recordingStubServer, type RecordingStubServer } from './recording-stub-server.js'

const TOKEN = 'private-egress-token'
const TEAM = 'group:test'
const SECRET = 'PRIVATE-MARKER the merger closes in March'
const CONTROL = 'CONTROL-MARKER deploys go out on Tuesdays'

let server: RecordingStubServer
let baseUrl: string
beforeAll(async () => { server = recordingStubServer(TOKEN); baseUrl = (await server.start()).url })
afterAll(async () => { await server.stop() })

let dir: string
let plur: Plur
beforeEach(() => {
  server.reset()
  dir = mkdtempSync(join(tmpdir(), 'plur-private-egress-'))
  unregister()
  plur = new Plur({ path: dir })
})
afterEach(() => { plur.close(); rmSync(dir, { recursive: true, force: true }) })

/** The team store is registered: saves to TEAM go to the stub. */
function register(): void {
  writeFileSync(join(dir, 'config.yaml'), yaml.dump({
    stores: [{ url: baseUrl, token: TOKEN, scope: TEAM, shared: true, readonly: false }],
    index: false, embeddings: { enabled: false },
  }))
}
/** No team store yet: a TEAM save stays a local row. */
function unregister(): void {
  writeFileSync(join(dir, 'config.yaml'), yaml.dump({ index: false, embeddings: { enabled: false } }))
}
function rows(): any[] {
  const file = join(dir, 'engrams.yaml')
  if (!existsSync(file)) return []
  return ((yaml.load(readFileSync(file, 'utf8')) as { engrams?: unknown[] } | null)?.engrams ?? []) as any[]
}
const row = (id: string) => rows().find(r => r.id === id)
/** Requests of any kind whose body carries `marker`. */
const carrying = (marker: string) => server.requestLog.filter(r => r.body.includes(marker))
const settle = (ms = 150) => new Promise(resolve => setTimeout(resolve, ms))
async function until(check: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms
  while (!check() && Date.now() < end) await settle(20)
}
/** Rewrite one stored row by hand, as an older version or an editor would have left it. */
function editRow(id: string, edit: (r: any) => void): void {
  const data = rows()
  edit(data.find(r => r.id === id))
  writeFileSync(join(dir, 'engrams.yaml'), yaml.dump({ engrams: data }))
}
function reopen(): void { plur.close(); plur = new Plur({ path: dir }) }

describe('an explicitly private team-scope save is not sent, whichever method saves it', () => {
  beforeEach(() => register())

  /** After the save: nothing carried the text, a forced flush sends nothing, and the row is here, marked private. */
  async function expectKeptHere(id: string): Promise<void> {
    await settle()
    expect(carrying(SECRET)).toEqual([])
    await plur.flushOutbox({ force: true })
    await settle()
    expect(carrying(SECRET)).toEqual([])
    expect(row(id)).toMatchObject({ scope: TEAM, visibility: 'private', statement: SECRET })
    expect(row(id).structured_data?._outbox).toBeUndefined()
  }

  it('learn', async () => {
    await plur.learn(CONTROL, { scope: TEAM })
    await until(() => carrying(CONTROL).length > 0)
    expect(carrying(CONTROL).map(r => `${r.method} ${r.path}`)).toEqual(['POST /api/v1/engrams'])
    const e = await plur.learn(SECRET, { scope: TEAM, visibility: 'private' })
    await expectKeptHere(e.id)
  })

  it('learnRouted', async () => {
    await plur.learnRouted(CONTROL, { scope: TEAM })
    expect(carrying(CONTROL).map(r => `${r.method} ${r.path}`)).toEqual(['POST /api/v1/engrams'])
    const e = await plur.learnRouted(SECRET, { scope: TEAM, visibility: 'private' })
    await expectKeptHere(e.id)
  })

  it('learnBatch', async () => {
    const batch = await plur.learnBatch([
      { statement: CONTROL, context: { scope: TEAM } },
      { statement: SECRET, context: { scope: TEAM, visibility: 'private' } },
    ])
    expect(batch.failures).toEqual([])
    await until(() => carrying(CONTROL).length > 0)
    expect(carrying(CONTROL).map(r => `${r.method} ${r.path}`)).toEqual(['POST /api/v1/engrams'])
    await expectKeptHere(batch.results.find(r => r.engram.statement === SECRET)!.engram.id)
  })

  it('learnAsync (no LLM configured)', async () => {
    await plur.learnAsync(CONTROL, { scope: TEAM })
    await until(() => carrying(CONTROL).length > 0)
    expect(carrying(CONTROL).map(r => `${r.method} ${r.path}`)).toEqual(['POST /api/v1/engrams'])
    const saved = await plur.learnAsync(SECRET, { scope: TEAM, visibility: 'private' })
    await expectKeptHere(saved.engram.id)
  })
})

describe('upload', () => {
  /** A private row and a plain row in TEAM, both local, then the store appears. */
  async function seed(): Promise<{ secret: string; control: string }> {
    const secret = (await plur.learn(SECRET, { scope: TEAM, visibility: 'private' })).id
    const control = (await plur.learn(CONTROL, { scope: TEAM })).id
    register()
    return { secret, control }
  }

  it('lists a private row as a candidate, marked private', async () => {
    const { secret, control } = await seed()
    const candidates = await plur.listUploadCandidates([TEAM])
    expect(candidates.find(c => c.id === secret)).toMatchObject({ proposed: TEAM, private: true })
    expect(candidates.find(c => c.id === control)!.private).toBeUndefined()
    expect(server.requestLog.filter(r => r.method !== 'GET')).toEqual([])
  })

  it('sends the plain row and skips the private one, leaving it untouched', async () => {
    const { secret, control } = await seed()
    const before = JSON.stringify(row(secret))
    const { results } = await plur.uploadLocal([secret, control])
    expect(results.find(r => r.id === control)).toMatchObject({ outcome: 'sent' })
    expect(carrying(CONTROL).map(r => `${r.method} ${r.path}`)).toEqual(['POST /api/v1/engrams'])
    expect(results.find(r => r.id === secret)).toEqual({ id: secret, outcome: 'skipped_private' })
    expect(carrying(SECRET)).toEqual([])
    expect(JSON.stringify(row(secret))).toBe(before)
    // Nothing queued it for later either.
    await plur.flushOutbox({ force: true })
    expect(carrying(SECRET)).toEqual([])
  })

  it('a dry run reports the skip and changes nothing', async () => {
    const { secret } = await seed()
    const bytes = readFileSync(join(dir, 'engrams.yaml'))
    const { results } = await plur.uploadLocal([secret], { dryRun: true })
    expect(results).toEqual([{ id: secret, outcome: 'skipped_private', dry_run: true }])
    expect(server.requestLog.filter(r => r.method !== 'GET')).toEqual([])
    expect(readFileSync(join(dir, 'engrams.yaml'))).toEqual(bytes)
  })

  it('with includePrivate the private row is sent once', async () => {
    const { secret } = await seed()
    const { results } = await plur.uploadLocal([secret], { includePrivate: true })
    expect(results).toEqual([{ id: secret, outcome: 'sent', new_id: expect.any(String) }])
    expect(server.appendCountFor(SECRET)).toBe(1)
    expect(carrying(SECRET)).toHaveLength(1)
    // Delivered: the local copy is gone, as for any uploaded row.
    expect(row(secret)).toBeUndefined()
  })

  it('with includePrivate, a row the server could not take is queued with its private mark cleared', async () => {
    const { secret } = await seed()
    server.appendErrorResponse = { status: 503, body: JSON.stringify({ error: 'down' }) }
    const { results } = await plur.uploadLocal([secret], { includePrivate: true })
    expect(results[0]).toMatchObject({ id: secret, outcome: 'queued' })
    // The user said to share it: local state says so too, and the queue delivers it.
    expect('visibility' in row(secret)).toBe(false)
    expect(row(secret).structured_data._outbox.target_scope).toBe(TEAM)
    server.appendErrorResponse = null
    server.requestLog = []
    await plur.flushOutbox({ force: true })
    expect(carrying(SECRET)).toHaveLength(1)
  })

  it('an old row (visibility: private written by the previous default) is treated the same way', async () => {
    const old = (await plur.learn(SECRET, { scope: TEAM })).id
    const control = (await plur.learn(CONTROL, { scope: TEAM })).id
    editRow(old, r => { r.visibility = 'private' })
    register()
    reopen()
    expect(row(old).server_id).toBeUndefined()

    const candidates = await plur.listUploadCandidates([TEAM])
    expect(candidates.find(c => c.id === old)).toMatchObject({ proposed: TEAM, private: true })
    const { results } = await plur.uploadLocal([old, control])
    expect(results.find(r => r.id === control)).toMatchObject({ outcome: 'sent' })
    expect(carrying(CONTROL)).toHaveLength(1)
    expect(results.find(r => r.id === old)).toEqual({ id: old, outcome: 'skipped_private' })
    expect(carrying(SECRET)).toEqual([])
    expect(row(old).visibility).toBe('private')

    expect((await plur.uploadLocal([old], { includePrivate: true })).results[0]).toMatchObject({ outcome: 'sent' })
    expect(server.appendCountFor(SECRET)).toBe(1)
  })
})

describe('rescope into a team scope', () => {
  beforeEach(() => register())

  it('refuses a stored-private row: nothing sent, file unchanged, and a dry run says the same', async () => {
    const control = await plur.learn(CONTROL, { scope: 'local' })
    const secret = await plur.learn(SECRET, { scope: 'local', visibility: 'private' })
    const moved = await plur.rescope(control.id, TEAM)
    expect(moved.results[0]).toMatchObject({ status: 'rescoped', action: 'remote_push' })
    expect(carrying(CONTROL).map(r => `${r.method} ${r.path}`)).toEqual(['POST /api/v1/engrams'])

    const bytes = readFileSync(join(dir, 'engrams.yaml'))
    for (const options of [undefined, { dry_run: true }, { keep_local: true }]) {
      const { results, success } = await plur.rescope(secret.id, TEAM, options)
      expect(success).toBe(false)
      expect(results[0]).toMatchObject({ id: secret.id, status: 'error', action: 'remote_push', from_scope: 'local', to_scope: TEAM })
      expect(results[0].error).toMatch(/private/)
      expect(results[0].error).toMatch(/include_private|--include-private/)
    }
    expect(carrying(SECRET)).toEqual([])
    expect(readFileSync(join(dir, 'engrams.yaml'))).toEqual(bytes)
  })

  it('refuses an old row with visibility: private the same way', async () => {
    const old = await plur.learn(SECRET, { scope: 'global' })
    editRow(old.id, r => { r.visibility = 'private' })
    reopen()
    await plur.learnRouted(CONTROL, { scope: TEAM })
    expect(carrying(CONTROL)).toHaveLength(1)
    const bytes = readFileSync(join(dir, 'engrams.yaml'))
    const { results } = await plur.rescope(old.id, TEAM)
    expect(results[0].status).toBe('error')
    expect(carrying(SECRET)).toEqual([])
    expect(readFileSync(join(dir, 'engrams.yaml'))).toEqual(bytes)
  })

  it('with include_private the row is sent once, and a kept local copy is no longer marked private', async () => {
    const secret = await plur.learn(SECRET, { scope: 'local', visibility: 'private' })
    const dry = await plur.rescope(secret.id, TEAM, { include_private: true, dry_run: true })
    expect(dry.results[0]).toMatchObject({ status: 'rescoped', dry_run: true })
    expect(carrying(SECRET)).toEqual([])
    expect(row(secret.id).visibility).toBe('private')

    const { results } = await plur.rescope(secret.id, TEAM, { include_private: true, keep_local: true })
    expect(results[0]).toMatchObject({ status: 'rescoped', action: 'remote_push', kept_local: true })
    expect(server.appendCountFor(SECRET)).toBe(1)
    expect('visibility' in row(secret.id)).toBe(false)
  })

  it('a move to a scope kept on this machine is not refused and keeps the private mark', async () => {
    const secret = await plur.learn(SECRET, { scope: 'local', visibility: 'private' })
    const { results } = await plur.rescope(secret.id, 'project:notes')
    expect(results[0]).toMatchObject({ status: 'rescoped', action: 'local_rewrite' })
    expect(row(secret.id)).toMatchObject({ scope: 'project:notes', visibility: 'private' })
    expect(carrying(SECRET)).toEqual([])
  })
})

describe('the outbox', () => {
  it('holds a queued row whose stored visibility is private, delivers the others, and upload with includePrivate releases it', async () => {
    register()
    // Two team saves the server refuses: both stay queued.
    server.appendErrorResponse = { status: 503, body: JSON.stringify({ error: 'down' }) }
    const old = await plur.learnRouted(SECRET, { scope: TEAM })
    const control = await plur.learnRouted(CONTROL, { scope: TEAM })
    expect(row(old.id).structured_data._outbox).toBeDefined()
    expect(row(control.id).structured_data._outbox).toBeDefined()
    // The log records a body even when the server refused before reading it.
    expect(carrying(SECRET).length).toBeGreaterThan(0)
    // The first is a row from before this version: queued, and stored as private.
    editRow(old.id, r => { r.visibility = 'private' })
    reopen()
    server.appendErrorResponse = null
    server.requestLog = []
    const attemptsBefore = row(old.id).structured_data._outbox.attempt_count

    const flushed = await plur.flushOutbox({ force: true })
    expect(carrying(CONTROL).map(r => `${r.method} ${r.path}`)).toEqual(['POST /api/v1/engrams'])
    expect(carrying(SECRET)).toEqual([])
    expect(flushed.flushed).toBe(1)
    expect(flushed.expired_warnings.join('\n')).toMatch(new RegExp(`${old.id}: NOT pushed.*private`))
    // Still queued, still private, not counted as a delivery attempt.
    expect(row(old.id)).toMatchObject({ visibility: 'private', scope: TEAM })
    expect(row(old.id).structured_data._outbox.attempt_count).toBe(attemptsBefore)
    expect(row(old.id).structured_data._outbox.target_scope).toBe(TEAM)

    // A second flush holds it again.
    await plur.flushOutbox({ force: true })
    expect(carrying(SECRET)).toEqual([])

    expect((await plur.uploadLocal([old.id])).results[0]).toEqual({ id: old.id, outcome: 'skipped_private' })
    expect(carrying(SECRET)).toEqual([])
    expect((await plur.uploadLocal([old.id], { includePrivate: true })).results[0]).toMatchObject({ outcome: 'sent' })
    expect(server.appendCountFor(SECRET)).toBe(1)
  })

  it('lists a held row as needing action with the reason, and flushOutbox({ includePrivate: true }) sends it once', async () => {
    register()
    server.appendErrorResponse = { status: 503, body: JSON.stringify({ error: 'down' }) }
    const old = await plur.learnRouted(SECRET, { scope: TEAM })
    editRow(old.id, r => { r.visibility = 'private' })
    reopen()
    server.appendErrorResponse = null
    server.requestLog = []

    const listed = (await plur.listOutbox()).find(e => e.id === old.id)!
    expect(listed.state).toBe('needs_action')
    expect(listed.reason).toMatch(/marked private, or was saved before this version/)
    expect(listed.next_step).toMatch(/--include-private/)

    await plur.flushOutbox({ force: true })
    expect(carrying(SECRET)).toEqual([])

    const released = await plur.flushOutbox({ force: true, includePrivate: true })
    expect(released.flushed).toBe(1)
    expect(server.appendCountFor(SECRET)).toBe(1)
    expect(carrying(SECRET)).toHaveLength(1)
    expect(row(old.id)).toBeUndefined()
  })

  it('includePrivate takes the private mark off a queued row even when the server still refuses it', async () => {
    register()
    server.appendErrorResponse = { status: 503, body: JSON.stringify({ error: 'down' }) }
    const old = await plur.learnRouted(SECRET, { scope: TEAM })
    editRow(old.id, r => { r.visibility = 'private' })
    reopen()
    await plur.flushOutbox({ force: true, includePrivate: true })
    // Not delivered, but the user's choice is recorded: the next ordinary flush sends it.
    expect('visibility' in row(old.id)).toBe(false)
    server.appendErrorResponse = null
    server.requestLog = []
    await plur.flushOutbox({ force: true })
    expect(carrying(SECRET)).toHaveLength(1)
  })

  it('holds a queued row that is marked private after it was queued', async () => {
    register()
    server.appendErrorResponse = { status: 503, body: JSON.stringify({ error: 'down' }) }
    const queued = await plur.learnRouted(SECRET, { scope: TEAM })
    const control = await plur.learnRouted(CONTROL, { scope: TEAM })
    expect(row(control.id).structured_data._outbox).toBeDefined()
    const stored = (await plur.getById(queued.id))!
    await plur.updateEngram({ ...stored, visibility: 'private' })
    expect(row(queued.id).visibility).toBe('private')
    server.appendErrorResponse = null
    server.requestLog = []
    await plur.flushOutbox({ force: true })
    expect(carrying(CONTROL)).toHaveLength(1)
    expect(carrying(SECRET)).toEqual([])
  })
})

describe('a save queued from a remote-only folder', () => {
  let base: string
  let root: string
  let work: string
  let prevHome: string | undefined
  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), 'plur-private-remote-only-')))
    const home = join(base, 'home')
    root = join(home, '.plur')
    work = join(home, 'client')
    mkdirSync(root, { recursive: true })
    mkdirSync(work, { recursive: true })
    prevHome = process.env.HOME
    process.env.HOME = home
    writeFileSync(join(root, 'config.yaml'), yaml.dump({
      index: false, embeddings: { enabled: false },
      stores: [{ url: baseUrl, token: TOKEN, scope: TEAM, shared: true, readonly: false }],
    }))
    writeFileSync(join(root, 'folders.yaml'), yaml.dump({ version: 1, folders: [{ path: work, plur: 'remote-only', scope: TEAM }] }))
  })
  afterEach(() => { process.env.HOME = prevHome; rmSync(base, { recursive: true, force: true }) })

  const queuedRows = (): any[] =>
    (((yaml.load(readFileSync(join(root, 'engrams.yaml'), 'utf8')) as { engrams?: any[] } | null)?.engrams) ?? [])

  it('is held while its stored visibility is private, and sent by an explicit flush with includePrivate', async () => {
    let bound = new Plur({ path: root })
    expect(bound.bindFolder(work).mode).toBe('remote-only')
    // A remote-only folder refuses a save that says private outright.
    await expect(bound.learnRouted(SECRET, { visibility: 'private' })).rejects.toThrow()
    expect(carrying(SECRET)).toEqual([])

    server.appendErrorResponse = { status: 503, body: 'down for the test' }
    const old = await bound.learnRouted(SECRET)
    const control = await bound.learnRouted(CONTROL)
    await settle()
    bound.close()
    expect(queuedRows().map(r => r.id).sort()).toEqual([old.id, control.id].sort())
    // The row as an earlier version left it: queued, with the default written on it.
    const data = queuedRows()
    data.find(r => r.id === old.id).visibility = 'private'
    writeFileSync(join(root, 'engrams.yaml'), yaml.dump({ engrams: data }))
    server.appendErrorResponse = null
    server.requestLog = []

    bound = new Plur({ path: root })
    bound.bindFolder(work)
    await bound.flushOutbox({ force: true })
    expect(carrying(CONTROL)).toHaveLength(1)
    expect(carrying(SECRET)).toEqual([])
    expect(queuedRows().map(r => r.id)).toEqual([old.id])

    const released = await bound.flushOutbox({ force: true, includePrivate: true })
    expect(released.flushed).toBe(1)
    expect(server.appendCountFor(SECRET)).toBe(1)
    expect(queuedRows().filter(r => r.status === 'active')).toEqual([])
    bound.close()
  })
})

describe('the remote store driver', () => {
  it('refuses to POST an engram whose visibility is private, before any request', async () => {
    const driver = new RemoteStore(baseUrl, TOKEN, TEAM)
    const engram = { id: 'ENG-2026-12-06-001', statement: CONTROL, type: 'behavioral', scope: TEAM, status: 'active' } as never
    await driver.appendAndGetServerId(engram)
    expect(carrying(CONTROL)).toHaveLength(1)
    const marked = { id: 'ENG-2026-12-06-002', statement: SECRET, type: 'behavioral', scope: TEAM, status: 'active', visibility: 'private' } as never
    await expect(driver.appendAndGetServerId(marked)).rejects.toThrow(/private/)
    await expect(driver.append(marked)).rejects.toThrow(/private/)
    expect(carrying(SECRET)).toEqual([])
  })
})
