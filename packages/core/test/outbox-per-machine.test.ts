/**
 * The queue of team writes belongs to the machine that made them (#1795). It
 * lives in outbox.yaml, which git sync never carries; a queue an older version
 * left in engrams.yaml moves there without losing a write, whatever interrupts
 * the move.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { execFileSync, spawn } from 'child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import yaml from 'js-yaml'
import { Plur } from '../src/index.js'
import * as atomic from '../src/atomic-write.js'
import { QueuedYamlStore } from '../src/outbox-store.js'
import { StubServer } from './helpers/stub-server.js'
import { storeRows } from './queued-rows.js'

vi.mock('../src/atomic-write.js', async (original) => {
  const real = await original<typeof import('../src/atomic-write.js')>()
  return { ...real, atomicWrite: vi.fn(real.atomicWrite) }
})

const TOKEN = 'outbox-per-machine-key'
const SCOPE = 'group:example/eng'
const FACT = 'Canary releases need a rollback rehearsal'

let base: string, stub: StubServer, url: string
const open: Plur[] = []
const at = (name: string) => join(base, name)
const configure = (root: string, stores: unknown[] = [{ url, token: TOKEN, scope: SCOPE }]) => {
  mkdirSync(root, { recursive: true })
  writeFileSync(join(root, 'config.yaml'), JSON.stringify({ index: false, embeddings: { enabled: false }, stores }))
}
const start = (root: string): Plur => { const p = new Plur({ path: root, autoDiscover: false }); open.push(p); return p }
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' })
const rawRows = (root: string): any[] => (yaml.load(readFileSync(join(root, 'engrams.yaml'), 'utf8')) as any).engrams

beforeEach(async () => {
  base = mkdtempSync(join(tmpdir(), 'plur-per-machine-'))
  for (const [k, v] of Object.entries({ GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.com', GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.com' })) vi.stubEnv(k, v)
  stub = new StubServer(TOKEN)
  url = (await stub.start()).url
})
afterEach(async () => {
  vi.mocked(atomic.atomicWrite).mockReset()
  const real = await vi.importActual<typeof import('../src/atomic-write.js')>('../src/atomic-write.js')
  vi.mocked(atomic.atomicWrite).mockImplementation(real.atomicWrite)
  vi.unstubAllEnvs()
  for (const p of open.splice(0)) p.close()
  await stub.stop()
  rmSync(base, { recursive: true, force: true })
})

/** A store as 0.24 left it: one plain memory, a queued save, one held for action, one with a pending deletion. */
function legacyRows(target = url): any[] {
  const row = (n: number, statement: string, over: Record<string, unknown> = {}) => ({
    id: `ENG-2026-11-01-00${n}`, statement, type: 'behavioral', scope: SCOPE, status: 'active', version: 2,
    activation: { retrieval_strength: 0.7, storage_strength: 1, frequency: 0, last_accessed: '2026-11-01' },
    temporal: { learned_at: `2026-11-01T10:00:0${n}.000Z` }, ...over,
  })
  const marker = (n: number, over: Record<string, unknown> = {}) => ({
    target_url: target, target_scope: SCOPE, queued_at: `2026-11-01T10:00:0${n}.000Z`, last_attempt: `2026-11-01T10:00:0${n}.000Z`,
    attempt_count: 1, last_error: 'fetch failed', idempotency_key: `00000000-0000-4000-8000-00000000000${n}`, ...over,
  })
  return [
    row(1, 'A personal memory', { scope: 'global' }),
    row(2, 'A queued team save', { structured_data: { _outbox: marker(2) } }),
    row(3, 'A team save held for action', { structured_data: { _outbox: marker(3, { last_error: 'Remote store append failed: 403 no', last_status: 403 }) } }),
    row(4, 'A memory moved back here', { scope: 'local', structured_data: { _retireRemote: { target_url: target, target_scope: SCOPE, server_id: 'ENG-SRV-900', queued_at: '2026-11-01T10:00:04.000Z', last_attempt: '', attempt_count: 0, last_error: '' } } }),
  ]
}
const writeLegacy = (root: string, rows = legacyRows()) => writeFileSync(join(root, 'engrams.yaml'), yaml.dump({ engrams: rows }))
/** What must survive: every statement once, and every queue entry once, under its own key. */
const inventory = (root: string) => {
  const rows = storeRows(root)
  return {
    statements: rows.map(r => r.statement).sort(),
    keys: rows.map(r => r.structured_data?._outbox?.idempotency_key).filter(Boolean).sort(),
    retires: rows.map(r => r.structured_data?._retireRemote?.server_id).filter(Boolean),
  }
}
const WHOLE = {
  statements: ['A memory moved back here', 'A personal memory', 'A queued team save', 'A team save held for action'],
  keys: ['00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000003'],
  retires: ['ENG-SRV-900'],
}

describe('a queued team write stays on the machine that made it', () => {
  it('is kept in an owner-only outbox.yaml, not engrams.yaml, and is still recalled and injected', async () => {
    configure(at('a'))
    stub.appendErrorResponse = { status: 503, body: 'down' }
    const a = start(at('a'))
    await a.learnRouted(FACT, { scope: SCOPE })
    expect(readFileSync(join(at('a'), 'engrams.yaml'), 'utf8')).not.toContain(FACT)
    expect(readFileSync(join(at('a'), 'outbox.yaml'), 'utf8')).toContain(FACT)
    if (process.platform !== 'win32') expect(statSync(join(at('a'), 'outbox.yaml')).mode & 0o777).toBe(0o600)
    const again = start(at('a'))
    expect((await again.recall('canary rollback rehearsal')).map(e => e.statement)).toContain(FACT)
    expect(JSON.stringify(await again.inject('canary rollback rehearsal', { scope: SCOPE }))).toContain(FACT)
    stub.appendErrorResponse = null
    expect(await again.flushOutbox()).toMatchObject({ flushed: 1 })
    expect(await again.listOutbox()).toEqual([])
    expect(stub.appendStatements).toEqual([FACT])
  })

  it('two machines on one git remote: the second sees no queue and sends nothing', async () => {
    git(base, 'init', '--bare', '-b', 'main', 'remote.git')
    configure(at('a')); configure(at('b'))
    const a = start(at('a'))
    await a.learn('A personal memory', { scope: 'global' })
    await a.sync(at('remote.git'))
    stub.appendErrorResponse = { status: 503, body: 'down' }
    await a.learnRouted(FACT, { scope: SCOPE })
    await a.sync()
    git(base, 'clone', '-q', '-b', git(at('a'), 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'remote.git', 'clone')
    cpSync(at('clone'), at('b'), { recursive: true })
    const b = start(at('b'))
    stub.appendErrorResponse = null; stub.appendCalls = 0
    await b.sync()
    expect((await b.list()).map(e => e.statement)).toEqual(['A personal memory'])
    expect(await b.listOutbox()).toEqual([])
    await b.flushOutbox({ force: true })
    expect(stub.appendCalls).toBe(0)
    expect(git(at('a'), 'log', '--all', '--name-only', '--format=')).not.toContain('outbox.yaml')
    expect(git(at('a'), 'check-ignore', 'outbox.yaml').trim()).toBe('outbox.yaml')
    expect(await a.outboxCount()).toBe(1)
  })

  it('a repository set up by an older version ignores outbox.yaml too, and a committed one is untracked', async () => {
    git(base, 'init', '--bare', '-b', 'main', 'remote.git')
    configure(at('a'))
    const a = start(at('a'))
    await a.learn('A personal memory', { scope: 'global' })
    await a.sync(at('remote.git'))
    writeFileSync(join(at('a'), '.gitignore'), 'config.yaml\nhistory/\ncache/\nbackups/\n# mine\nnotes/\n')
    writeFileSync(join(at('a'), 'outbox.yaml'), 'version: 1\nentries: []\n')
    git(at('a'), 'add', '-f', 'outbox.yaml'); git(at('a'), 'commit', '-qm', 'by hand')
    await a.learn('Another personal memory', { scope: 'global' })
    await a.sync()
    expect(git(at('a'), 'ls-files')).not.toContain('outbox.yaml')
    expect(git(at('a'), 'status', '--porcelain')).not.toContain('outbox.yaml')
  })

  it('is in the daily local backup, owner-only', async () => {
    configure(at('a')); writeLegacy(at('a'))
    const a = start(at('a'))
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2031-01-01T10:00:00Z') })
    try {
      await a.learn('First', { scope: 'global' })
      vi.setSystemTime(new Date('2031-01-02T10:00:00Z'))
      await a.learn('Second', { scope: 'global' })
    } finally { vi.useRealTimers() }
    const copy = join(at('a'), 'backups', 'outbox-2031-01-02.yaml')
    expect(readFileSync(copy, 'utf8')).toContain('A queued team save')
    if (process.platform !== 'win32') expect(statSync(copy).mode & 0o777).toBe(0o600)
  })

  it('another memory that arrives with the same id costs neither of them', async () => {
    configure(at('a'))
    stub.appendErrorResponse = { status: 503, body: 'down' }
    const a = start(at('a'))
    const mine = await a.learnRouted(FACT, { scope: SCOPE })
    const theirs = { ...legacyRows()[0], id: mine.id, statement: 'From the other machine' }
    writeFileSync(join(at('a'), 'engrams.yaml'), yaml.dump({ engrams: [theirs] }))
    const b = start(at('a'))
    await b.learn('Force a write', { scope: 'global' })
    stub.appendErrorResponse = null
    expect(await b.flushOutbox()).toMatchObject({ flushed: 1 })
    expect(stub.appendStatements).toEqual([FACT])
    expect(rawRows(at('a')).map(r => r.statement).sort()).toEqual(['Force a write', 'From the other machine'])
    expect(rawRows(at('a')).find(r => r.statement === 'From the other machine').id).toBe(mine.id)
  })
})

describe('a queue left in engrams.yaml by 0.24', () => {
  it('is listed at once, moves on the first flush, and everything in it is settled', async () => {
    configure(at('a')); writeLegacy(at('a'))
    const a = start(at('a'))
    expect((await a.listOutbox()).map(e => `${e.kind} ${e.state}`).sort()).toEqual(['push needs_action', 'push retrying', 'retire retrying'])
    expect(await a.outboxCount()).toBe(3)
    expect(await a.flushOutbox({ force: true })).toMatchObject({ flushed: 3, failed: 0 })
    expect(stub.appendKeys).toEqual(WHOLE.keys)
    expect(stub.deleteCalls).toBe(1)
    expect(readFileSync(join(at('a'), 'engrams.yaml'), 'utf8')).not.toMatch(/_outbox|_retireRemote|_queuedElsewhere/)
    expect(rawRows(at('a')).map(r => r.statement)).toEqual(['A personal memory', 'A memory moved back here'])
  })

  it('moving it twice changes nothing the second time', async () => {
    configure(at('a')); writeLegacy(at('a'))
    const store = new QueuedYamlStore(join(at('a'), 'engrams.yaml'))
    for (let i = 0; i < 2; i++) await store.save(await store.load())
    const first = readFileSync(join(at('a'), 'outbox.yaml'), 'utf8')
    await store.save(await store.load())
    expect(readFileSync(join(at('a'), 'outbox.yaml'), 'utf8')).toBe(first)
    expect(inventory(at('a'))).toEqual(WHOLE)
    expect(rawRows(at('a')).map(r => r.structured_data)).toEqual([undefined, undefined])
  })

  it('a crash before, during or after any write of the move loses and duplicates nothing', async () => {
    const real = (await vi.importActual<typeof import('../src/atomic-write.js')>('../src/atomic-write.js')).atomicWrite
    let steps = 0
    for (let crash = 0; crash < 20; crash++) {
      for (const landed of [false, true]) {
        const root = at(`crash-${crash}-${landed}`)
        configure(root); writeLegacy(root)
        let n = 0
        vi.mocked(atomic.atomicWrite).mockImplementation((...args) => {
          const mine = n++
          if (mine === crash && !landed) throw new Error('crashed')
          if (mine > crash) throw new Error('crashed')
          real(...args)
          if (mine === crash) throw new Error('crashed')
        })
        const store = new QueuedYamlStore(join(root, 'engrams.yaml'))
        await store.save(await store.load()).catch(() => {})
        steps = Math.max(steps, n)
        vi.mocked(atomic.atomicWrite).mockImplementation(real)
        expect(inventory(root), `crash at write ${crash}, landed ${landed}`).toEqual(WHOLE)
        const after = new QueuedYamlStore(join(root, 'engrams.yaml'))
        await after.save(await after.load())
        expect(inventory(root)).toEqual(WHOLE)
        expect(readFileSync(join(root, 'engrams.yaml'), 'utf8')).not.toContain('_outbox')
      }
      if (crash >= steps) break
    }
    expect(steps).toBeGreaterThanOrEqual(2)
  })

  it('two processes moving it at once end with one whole queue', async () => {
    configure(at('a')); writeLegacy(at('a'))
    const dist = join(import.meta.dirname, '..', 'dist', 'index.js')
    const script = `import { Plur } from ${JSON.stringify(dist)}
      const p = new Plur({ path: ${JSON.stringify(at('a'))}, autoDiscover: false })
      await p.learn('From process ' + process.argv[1], { scope: 'global' }); p.close()`
    const runs = ['one', 'two', 'three'].map(name => new Promise<number | null>(done => {
      spawn(process.execPath, ['--input-type=module', '-e', script, name], { stdio: 'ignore' }).on('close', done)
    }))
    expect(await Promise.all(runs)).toEqual([0, 0, 0])
    const got = inventory(at('a'))
    expect(got.keys).toEqual(WHOLE.keys)
    expect(got.retires).toEqual(WHOLE.retires)
    expect(got.statements).toEqual([...WHOLE.statements, 'From process one', 'From process three', 'From process two'].sort())
  }, 60_000)

  it('on a synced root moves only where it belongs; elsewhere it stays put and doctor can say so', async () => {
    for (const name of ['owner', 'other']) {
      configure(at(name), name === 'owner' ? undefined : [])
      writeLegacy(at(name))
      git(at(name), 'init', '-q'); git(at(name), 'remote', 'add', 'origin', at('remote.git'))
    }
    const other = start(at('other'))
    expect(await other.listOutbox()).toEqual([])
    expect(await other.queuedElsewhere()).toEqual([{ scope: SCOPE, count: 3 }])
    await other.learn('Force a write', { scope: 'global' })
    await other.flushOutbox({ force: true })
    expect(rawRows(at('other')).slice(0, 4).map(r => r.structured_data)).toEqual(legacyRows().map(r => r.structured_data))
    expect(existsSync(join(at('other'), 'outbox.yaml'))).toBe(false)

    const owner = start(at('owner'))
    expect(await owner.queuedElsewhere()).toEqual([])
    expect(await owner.outboxCount()).toBe(3)
    // Registering the store later makes it this machine's to send.
    configure(at('other'))
    expect(await start(at('other')).outboxCount()).toBe(3)
  })

  it('on a synced root a write this machine saved stays its own, even with the store gone', async () => {
    configure(at('a'), []); writeLegacy(at('a'))
    git(at('a'), 'init', '-q'); git(at('a'), 'remote', 'add', 'origin', at('remote.git'))
    mkdirSync(join(at('a'), 'history'))
    writeFileSync(join(at('a'), 'history', '2026-11.jsonl'), JSON.stringify({ event: 'engram_created', engram_id: 'ENG-2026-11-01-002', timestamp: '2026-11-01T10:00:02.000Z', data: {} }) + '\n')
    const a = start(at('a'))
    expect((await a.listOutbox()).map(e => [e.id, e.state])).toEqual([['ENG-2026-11-01-002', 'needs_action']])
  })

  it('a delivered write that a merge brings back is not sent again', async () => {
    configure(at('a')); writeLegacy(at('a'))
    const a = start(at('a'))
    await a.flushOutbox({ force: true })
    const sent = stub.appendCalls
    writeFileSync(join(at('a'), 'engrams.yaml'), yaml.dump({ engrams: [...rawRows(at('a')), legacyRows()[1]] }))
    const b = start(at('a'))
    expect(await b.listOutbox()).toEqual([])
    await b.flushOutbox({ force: true })
    expect(stub.appendCalls).toBe(sent)
  })

  it('a write forgotten on another machine is not sent from this one', async () => {
    configure(at('a')); writeLegacy(at('a'))
    const store = new QueuedYamlStore(join(at('a'), 'engrams.yaml'))
    await store.save(await store.load())
    writeFileSync(join(at('a'), 'engrams.yaml'), yaml.dump({ engrams: [...rawRows(at('a')), { ...legacyRows()[1], status: 'retired', structured_data: undefined }] }, { skipInvalid: true }))
    const a = start(at('a'))
    await a.flushOutbox({ force: true })
    expect(stub.appendStatements).toEqual(['A team save held for action'])
  })
})

describe('a pending deletion outlives its row', () => {
  it('the server copy is still deleted after another machine removed the row', async () => {
    configure(at('a')); writeLegacy(at('a'))
    const store = new QueuedYamlStore(join(at('a'), 'engrams.yaml'))
    await store.save(await store.load())
    writeFileSync(join(at('a'), 'engrams.yaml'), yaml.dump({ engrams: rawRows(at('a')).filter(r => r.statement === 'A personal memory') }))
    const a = start(at('a'))
    await a.flushOutbox({ force: true })
    expect(stub.deleteCalls).toBe(1)
    expect((await a.list()).map(e => e.statement)).not.toContain('A memory moved back here')
  })
})

describe('an unreadable outbox.yaml', () => {
  it('does not stop local memory, is never overwritten, and refuses a save it cannot queue', async () => {
    configure(at('a')); writeLegacy(at('a'), [legacyRows()[0]])
    const broken = 'version: 1\nentries: [unterminated'
    writeFileSync(join(at('a'), 'outbox.yaml'), broken)
    const a = start(at('a'))
    await a.learn('A local save still works', { scope: 'global' })
    expect((await a.list()).map(e => e.statement).sort()).toEqual(['A local save still works', 'A personal memory'])
    expect(a.outboxFileProblem()).toBeTruthy()
    stub.appendErrorResponse = { status: 503, body: 'down' }
    await expect(a.learnRouted(FACT, { scope: SCOPE })).rejects.toThrow(/outbox\.yaml/)
    await expect(a.flushOutbox()).rejects.toThrow(/outbox\.yaml/)
    expect(readFileSync(join(at('a'), 'outbox.yaml'), 'utf8')).toBe(broken)
  })
})

describe('callers cannot write queue bookkeeping (#1533)', () => {
  it('updateEngram keeps the stored entry and sends nothing the caller put there', async () => {
    configure(at('a'))
    stub.appendErrorResponse = { status: 503, body: 'down' }
    const a = start(at('a'))
    const saved = await a.learnRouted(FACT, { scope: SCOPE })
    const key = storeRows(at('a'))[0].structured_data._outbox.idempotency_key
    await a.updateEngram({ ...saved, structured_data: { ...(saved as any).structured_data, _outbox: { idempotency_key: 'caller-built-value', target_url: url, target_scope: SCOPE } } } as any)
    const plain = await a.learn('A personal memory', { scope: 'global' })
    await a.updateEngram({ ...plain, structured_data: { _outbox: { idempotency_key: 'caller-built-value', target_url: url, target_scope: 'global' } } } as any)
    stub.appendErrorResponse = null
    await a.flushOutbox({ force: true })
    expect(stub.appendKeys).toEqual([key])
    expect(await a.listOutbox()).toEqual([])
  })
})

it('nothing temporary is left beside the store', async () => {
  configure(at('a')); writeLegacy(at('a'))
  await start(at('a')).flushOutbox({ force: true })
  expect(readdirSync(at('a')).filter(f => f.endsWith('.tmp') || f.endsWith('.lock'))).toEqual([])
})
