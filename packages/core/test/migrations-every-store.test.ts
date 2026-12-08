// Migrations reach every local store and this machine's queue (#1171).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as fs from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import * as yaml from 'js-yaml'
import { ALL_MIGRATIONS, CURRENT_SCHEMA_VERSION, Plur, getSchemaVersion, rollbackMigrations, runMigrations } from '../src/index.js'
import { computeContentHash, legacyContentHash } from '../src/content-hash.js'
import { inspectStoreUpkeep } from '../src/store-upkeep.js'
import { verifyChain } from '../src/verify-chain.js'
import { emitCheckpoint } from '../src/history.js'

const RULE = 'roll back if error rate > 1%'
const row = (id: string, extra: object = {}) => ({ id, statement: RULE, type: 'behavioral', scope: 'global', status: 'active', content_hash: legacyContentHash(RULE), ...extra })
const read = (f: string) => fs.readFileSync(f, 'utf8')
const doc = (f: string) => yaml.load(read(f)) as any

let base: string, root: string, project: string
const p = (...x: string[]) => join(root, ...x)
const outbox = () => ({
  version: 1,
  entries: [{ id: 'ENG-2026-1201-002', op: 'push', queued_at: '2026-12-01T00:00:00Z', attempt_count: 2, target: { url: 'https://team.example', scope: 'group:a/b' }, key: 'key-1', engram: row('ENG-2026-1201-002', { scope: 'group:a/b' }) }],
  delivered: [{ key: 'key-0', at: '2026-11-30T00:00:00Z' }],
})

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'plur-mig-stores-')))
  root = join(base, 'home'); project = join(base, 'project', '.plur')
  fs.mkdirSync(root); fs.mkdirSync(project, { recursive: true })
  fs.writeFileSync(p('engrams.yaml'), yaml.dump({ engrams: [row('ENG-2026-1201-001')] }))
  fs.writeFileSync(p('outbox.yaml'), yaml.dump(outbox()))
  fs.writeFileSync(join(project, 'engrams.yaml'), yaml.dump({ engrams: [row('ENG-2026-1201-003', { scope: 'project:x' })] }))
  config()
})
afterEach(() => { vi.restoreAllMocks(); fs.chmodSync(project, 0o755); fs.rmSync(base, { recursive: true, force: true }) })

function config(extra = '', storeExtra = ''): void {
  fs.writeFileSync(p('config.yaml'), `schema_version: 6\nembeddings:\n  enabled: false\nindex: false\n${extra}stores:\n  - path: ${join(project, 'engrams.yaml')}\n    scope: project:x\n${storeExtra}`)
}
const migrate = () => runMigrations(p('engrams.yaml'), p('config.yaml'))

describe('plur migrate', () => {
  it('rewrites the primary store, the queue and a project store, each after a backup', () => {
    const before = { engrams: read(p('engrams.yaml')), outbox: read(p('outbox.yaml')), project: read(join(project, 'engrams.yaml')) }
    const result = migrate()
    expect(result.stores).toMatchObject([{ path: join(project, 'engrams.yaml'), status: 'migrated' }])
    expect(doc(p('engrams.yaml')).engrams[0].content_hash).toBe(computeContentHash(RULE))
    expect(doc(join(project, 'engrams.yaml')).engrams[0].content_hash).toBe(computeContentHash(RULE))
    const queue = doc(p('outbox.yaml'))
    expect(queue.entries[0].engram.content_hash).toBe(computeContentHash(RULE))
    // Delivery bookkeeping is untouched, so nothing is sent twice.
    expect(queue.entries[0]).toMatchObject({ key: 'key-1', attempt_count: 2, target: { scope: 'group:a/b' } })
    expect(queue.delivered).toEqual(outbox().delivered)

    expect(read(p('engrams.yaml.bak.6'))).toBe(before.engrams)
    expect(read(p('outbox.yaml.bak.6'))).toBe(before.outbox)
    const [dir] = fs.readdirSync(p('backups', 'migrations'))
    expect(read(p('backups', 'migrations', dir, 'engrams.yaml.bak.0'))).toBe(before.project)
    // Nothing that holds memories is left in the project.
    expect(fs.readdirSync(project).filter(f => !f.endsWith('.lockdb'))).toEqual(['engrams.yaml'])

    const again = [read(p('engrams.yaml')), read(p('outbox.yaml')), read(join(project, 'engrams.yaml'))]
    expect(migrate()).toMatchObject({ applied: [], stores: [] })
    expect([read(p('engrams.yaml')), read(p('outbox.yaml')), read(join(project, 'engrams.yaml'))]).toEqual(again)
  })

  it('a failing step leaves every file as it was', () => {
    const files = [p('engrams.yaml'), p('outbox.yaml'), p('config.yaml'), join(project, 'engrams.yaml')]
    const before = files.map(read)
    vi.spyOn(ALL_MIGRATIONS[ALL_MIGRATIONS.length - 1], 'up').mockImplementation(rows => {
      if (rows.some(r => r.scope === 'group:a/b')) throw new Error('injected')
      return rows.map(r => ({ ...r, tags: ['changed'] }))
    })
    expect(migrate).toThrow('injected')
    expect(files.map(read)).toEqual(before)
  })

  it('the queue is put back when the store itself cannot be committed', () => {
    const before = read(p('outbox.yaml'))
    // A folder where the migration wants its journal.
    fs.mkdirSync(p('engrams.yaml.migration.json', 'x'), { recursive: true })
    expect(migrate).toThrow()
    expect(read(p('outbox.yaml'))).toBe(before)
    expect(getSchemaVersion(p('config.yaml'))).toBe(6)
  })

  it('a damaged project store is reported and left alone; the primary store is migrated', () => {
    fs.writeFileSync(join(project, 'engrams.yaml'), 'engrams: [unclosed\n')
    const result = migrate()
    expect(result.schema_version).toBe(CURRENT_SCHEMA_VERSION)
    expect(result.stores).toMatchObject([{ status: 'failed' }])
    expect(read(join(project, 'engrams.yaml'))).toBe('engrams: [unclosed\n')
  })

  it('a store registered read-only is reported, not written', () => {
    config('', '    readonly: true\n')
    const before = read(join(project, 'engrams.yaml'))
    expect(migrate().stores).toMatchObject([{ status: 'readonly' }])
    expect(read(join(project, 'engrams.yaml'))).toBe(before)
    const { schema } = inspectStoreUpkeep(p('engrams.yaml'), p('config.yaml'))
    expect(schema.ok).toBe(true)
    expect(schema.stores).toMatchObject([{ readonly: true, version: 0 }])
    expect(schema.detail).toContain('Read-only')
  })

  it('an unreadable queue is left exactly as it is', () => {
    fs.writeFileSync(p('outbox.yaml'), 'version: 9\nentries: []\n')
    expect(migrate().schema_version).toBe(CURRENT_SCHEMA_VERSION)
    expect(read(p('outbox.yaml'))).toBe('version: 9\nentries: []\n')
  })

  it('rolls the other stores back with the primary one', () => {
    migrate()
    const r = rollbackMigrations(p('engrams.yaml'), p('config.yaml'), 6)
    expect(r.schema_version).toBe(6)
    expect(doc(p('config.yaml')).schema_versions[join(project, 'engrams.yaml')]).toBe(6)
  })

  it('verify does not call a migration an edit made outside PLUR', () => {
    fs.writeFileSync(p('engrams.yaml'), yaml.dump({ engrams: [{ ...row('ENG-2026-0105-001'), content_hash: undefined }] }, { skipInvalid: true }))
    config(); fs.writeFileSync(p('config.yaml'), read(p('config.yaml')).replace('schema_version: 6', 'schema_version: 0'))
    emitCheckpoint(root, p('engrams.yaml'), 'cli')
    migrate()
    expect(doc(p('engrams.yaml')).engrams[0].commitment).toBe('decided')
    expect(verifyChain(root).status).toBe('verified')
  })
})

describe('new Plur({ autoMigrate: true })', () => {
  it('migrates every local store while it opens', async () => {
    const plur = new Plur({ path: root, autoDiscover: false, autoMigrate: true })
    await plur.ready()
    expect(getSchemaVersion(p('config.yaml'))).toBe(CURRENT_SCHEMA_VERSION)
    expect(doc(join(project, 'engrams.yaml')).engrams[0].content_hash).toBe(computeContentHash(RULE))
    expect((await plur.learn(RULE, { scope: 'global' })).id).toBe('ENG-2026-1201-001')
  })

  it('without the option, read-only, from a remote-only folder, or in a new home it writes nothing', async () => {
    const before = read(p('engrams.yaml'))
    const ro = join(base, 'team'); fs.mkdirSync(ro)
    fs.writeFileSync(p('folders.yaml'), yaml.dump({ version: 1, folders: [{ path: ro, plur: 'remote-only', scope: 'group:a/b' }] }))
    for (const o of [{}, { autoMigrate: true, readonly: true }, { autoMigrate: true, cwd: ro }]) {
      const plur = new Plur({ path: root, autoDiscover: false, ...o })
      await plur.ready()
    }
    expect(getSchemaVersion(p('config.yaml'))).toBe(6)
    expect(read(p('engrams.yaml'))).toBe(before)
    const fresh = join(base, 'fresh')
    await new Plur({ path: fresh, autoDiscover: false, autoMigrate: true }).ready()
    expect(fs.existsSync(join(fresh, 'config.yaml'))).toBe(false)
  })
})
