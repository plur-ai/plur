// The automatic migration leaves a project's committed store alone; the store works as it is.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'child_process'
import { createHash } from 'crypto'
import * as fs from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import * as yaml from 'js-yaml'
import { CURRENT_SCHEMA_VERSION, Plur, getSchemaVersion, runMigrations } from '../src/index.js'
import { computeContentHash, legacyContentHash } from '../src/content-hash.js'
import { inspectStoreUpkeep } from '../src/store-upkeep.js'

const RULE = 'roll back if error rate > 1%'
// What versions before 0.19 stored: ASCII letters only, so nothing of this text.
const JA = 'データベースの設定'
const EMPTY = createHash('sha256').update('').digest('hex')
let base: string, home: string, store: string
const row = (id: string, statement: string, extra: object = {}) => ({ id, statement, type: 'behavioral', scope: 'project:x', status: 'active', ...extra })
const open = (o: object = {}) => new Plur({ path: home, autoDiscover: false, autoMigrate: true, ...o })
const health = () => inspectStoreUpkeep(join(home, 'engrams.yaml'), join(home, 'config.yaml')).schema

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'plur-mig-project-')))
  home = join(base, 'home'); store = join(base, 'project', '.plur', 'engrams.yaml')
  fs.mkdirSync(home); fs.mkdirSync(join(base, 'project', '.plur'), { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd: join(base, 'project') })
  fs.writeFileSync(store, yaml.dump({ engrams: [
    row('ENG-2026-1201-001', RULE, { content_hash: legacyContentHash(RULE) }),
    row('ENG-2026-1201-002', 'Deploy on Mondays'),
    row('ENG-2026-1201-003', JA, { content_hash: EMPTY }),
  ] }))
  fs.writeFileSync(join(home, 'engrams.yaml'), yaml.dump({ engrams: [row('ENG-2026-1201-009', RULE, { scope: 'global', content_hash: legacyContentHash(RULE) })] }))
  fs.writeFileSync(join(home, 'config.yaml'), `schema_version: 6\nembeddings:\n  enabled: false\nindex: false\nstores:\n  - path: ${store}\n    scope: project:x\n`)
})
afterEach(() => fs.rmSync(base, { recursive: true, force: true }))

describe('a project store in a git work tree', () => {
  it('is not touched by the automatic migration, which still does the primary store', async () => {
    const before = fs.readFileSync(store, 'utf8')
    await open().ready()
    expect(fs.readFileSync(store, 'utf8')).toBe(before)
    expect(getSchemaVersion(join(home, 'config.yaml'))).toBe(CURRENT_SCHEMA_VERSION)
    // Reported as waiting, with the command; not as a fault.
    expect(health()).toMatchObject({ ok: true, stores: [{ path: store, waiting: true }] })
    expect(health().detail).toContain(store)
    expect(health().detail).toContain('plur migrate up')
  })

  it('is migrated by `plur migrate`, which names it', () => {
    const r = runMigrations(join(home, 'engrams.yaml'), join(home, 'config.yaml'))
    expect(r.stores).toMatchObject([{ path: store, status: 'migrated' }])
    expect((yaml.load(fs.readFileSync(store, 'utf8')) as any).engrams[0].content_hash).toBe(computeContentHash(RULE))
    expect(health().detail).toBe('up to date')
  })

  it('works unmigrated: its memories are read, recognised when saved again, and a new one is saved', async () => {
    const plur = open()
    await plur.ready()
    const bare = (id: string) => id.replace(/^ENG-.*(2026-1201-\d+)$/, 'ENG-$1')
    expect((await plur.recall('error rate', { scope: 'project:x' })).map(e => e.statement)).toContain(RULE)
    for (const [text, id] of [[RULE, '001'], ['deploy on mondays.', '002'], [JA, '003']] as const) {
      expect(bare((await plur.learn(text, { scope: 'project:x' })).id), text).toBe(`ENG-2026-1201-${id}`)
    }
    await plur.learn('roll back if error rate < 1%', { scope: 'project:x' })
    expect((await plur.list({ scope: 'project:x' })).map(e => e.statement)).toEqual(expect.arrayContaining([RULE, 'roll back if error rate < 1%', 'Deploy on Mondays', JA]))
  })
})

it('a store outside any repository, or in the PLUR home\'s own, is migrated automatically', async () => {
  fs.rmSync(join(base, 'project', '.git'), { recursive: true })
  execFileSync('git', ['init', '-q'], { cwd: home })
  const inHome = join(home, 'second.yaml')
  fs.copyFileSync(store, inHome)
  fs.appendFileSync(join(home, 'config.yaml'), `  - path: ${inHome}\n    scope: project:y\n`)
  await open().ready()
  for (const f of [store, inHome]) expect((yaml.load(fs.readFileSync(f, 'utf8')) as any).engrams[0].content_hash, f).toBe(computeContentHash(RULE))
})
