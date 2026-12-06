// Files interrupted processes leave beside the store (#1507, #1440, #1258), and the one store report (#1170).
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync, readFileSync } from 'fs'
import { createHash, randomUUID } from 'crypto'
import { spawnSync } from 'child_process'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur, runMigrations, getSchemaVersion, CURRENT_SCHEMA_VERSION } from '../src/index.js'
import { describeLeftovers, inspectStoreUpkeep } from '../src/store-upkeep.js'

let root: string
const at = (...p: string[]) => join(root, ...p)
const deadPid = () => spawnSync(process.execPath, ['-e', '']).pid!
const old = (path: string, days: number) => { const t = Date.now() / 1000 - days * 86_400; utimesSync(path, t, t) }
async function open(opts: { readonly?: boolean } = {}) {
  const plur = new Plur({ path: root, autoDiscover: false, ...opts })
  await plur.ready()
  return plur
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'plur-upkeep-')))
  writeFileSync(at('config.yaml'), 'embeddings:\n  enabled: false\nindex: false\n')
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('opening a store tidies what dead processes left', () => {
  it('removes a dead process\'s unfinished write and keeps a live one\'s', async () => {
    const dead = at(`engrams.yaml.${deadPid()}.0.tmp`), live = at(`engrams.yaml.${process.ppid}.0.tmp`)
    writeFileSync(dead, 'engrams: []\n'); writeFileSync(live, 'engrams: []\n')
    await open()
    expect(existsSync(dead)).toBe(false)
    expect(existsSync(live)).toBe(true)
  })

  it('removes nothing PLUR did not name, and no folder or link', async () => {
    const pid = deadPid()
    const kept = [at('engrams.yaml.mine.tmp'), at(`engrams.yaml.${pid}.tmp`), at(`notes.${pid}.0.tmp`), at('engrams.yaml.bak.5'), at('engrams.yaml.superseded-1-x')]
    for (const f of kept) writeFileSync(f, 'x')
    mkdirSync(at(`engrams.yaml.${pid}.1.tmp`))
    symlinkSync(at('config.yaml'), at(`engrams.yaml.${pid}.2.tmp`))
    await open()
    for (const f of [...kept, at(`engrams.yaml.${pid}.1.tmp`), at(`engrams.yaml.${pid}.2.tmp`)]) expect(existsSync(f), f).toBe(true)
  })

  it('a fresh unfinished write of another file stays: its process may run in another container', async () => {
    const pid = deadPid()
    const fresh = at(`config.yaml.${pid}.0.tmp`), stale = at(`outbox.yaml.${pid}.0.tmp`)
    writeFileSync(fresh, ''); writeFileSync(stale, ''); old(stale, 1)
    await open()
    expect(existsSync(fresh)).toBe(true)
    expect(existsSync(stale)).toBe(false)
  })

  it('removes lock guards of dead processes', async () => {
    const guard = at('engrams.yaml.lock.guard-0123456789abcdef-0')
    writeFileSync(guard, `${deadPid()}:${Date.now()}:x`); old(guard, 1)
    await open()
    expect(existsSync(guard)).toBe(false)
  })

  it('removes old migration copies and set-aside snapshots, keeps recent ones', async () => {
    mkdirSync(at('backups'))
    const stage = (d: number) => { const f = at(`engrams.yaml.${randomUUID()}.migration-stage`); writeFileSync(f, 'x'); old(f, d); return f }
    const aside = (d: number) => { const f = at('backups', `engrams-2026-01-02.yaml.unverified-${randomUUID()}`); writeFileSync(f, 'x'); old(f, d); return f }
    const gone = [stage(2), aside(31)], kept = [stage(0), aside(5)]
    await open()
    for (const f of gone) expect(existsSync(f), f).toBe(false)
    for (const f of kept) expect(existsSync(f), f).toBe(true)
  })

  it('a registered local store is tidied too; a read-only instance and a read-only store are not', async () => {
    const other = mkdtempSync(join(tmpdir(), 'plur-upkeep-other-'))
    try {
      const pid = deadPid()
      mkdirSync(join(other, 'ro'))
      const [rw, ro] = [join(other, 'engrams.yaml'), join(other, 'ro', 'engrams.yaml')]
      for (const s of [rw, ro]) { writeFileSync(s, 'engrams: []\n'); writeFileSync(`${s}.${pid}.0.tmp`, 'x') }
      writeFileSync(at('config.yaml'), `embeddings:\n  enabled: false\nindex: false\nstores:\n  - path: ${rw}\n    scope: project:a\n  - path: ${ro}\n    scope: project:b\n    readonly: true\n`)
      await open({ readonly: true })
      expect(existsSync(`${rw}.${pid}.0.tmp`)).toBe(true)
      await open()
      expect(existsSync(`${rw}.${pid}.0.tmp`)).toBe(false)
      expect(existsSync(`${ro}.${pid}.0.tmp`)).toBe(true)
    } finally { rmSync(other, { recursive: true, force: true }) }
  })

  it('does nothing from a folder where memory is off', async () => {
    const dead = at(`engrams.yaml.${deadPid()}.0.tmp`)
    writeFileSync(dead, 'x')
    const off = at('off'); mkdirSync(off)
    writeFileSync(at('folders.yaml'), `version: 1\nfolders:\n  - path: ${off}\n    plur: off\n`)
    const plur = new Plur({ path: root, autoDiscover: false, cwd: off })
    await plur.ready()
    expect(existsSync(dead)).toBe(true)
  })
})

describe('the store report', () => {
  const OLD_ROW = 'engrams:\n  - id: ENG-2026-0105-001\n    statement: Deploy on Mondays\n    type: behavioral\n    scope: global\n    status: active\n'

  it('names pending migrations and the command', () => {
    writeFileSync(at('engrams.yaml'), OLD_ROW)
    const { schema } = inspectStoreUpkeep(at('engrams.yaml'), at('config.yaml'))
    expect(schema).toMatchObject({ ok: false, version: 0, pending: CURRENT_SCHEMA_VERSION })
    expect(schema.detail).toContain(`schema 0 of ${CURRENT_SCHEMA_VERSION}`)
    expect(schema.detail).toContain('Run: plur migrate up')
  })

  it('a store this version created has nothing pending, although nobody ran a migration', async () => {
    const plur = await open()
    await plur.learn('Deploys need a tag > 1.0', { scope: 'global' })
    await plur.learn('Use tabs', { scope: 'project:x', type: 'procedural' })
    expect((await plur.status()).upkeep!.schema).toMatchObject({ ok: true, pending: 0 })
  })

  it('counts leftover files and config problems without removing anything', () => {
    writeFileSync(at(`engrams.yaml.${deadPid()}.0.tmp`), '12345')
    writeFileSync(at('config.yaml'), 'pinning: deny\n')
    const u = inspectStoreUpkeep(at('engrams.yaml'), at('config.yaml'))
    expect(u.leftovers).toEqual({ temp: { count: 1, bytes: 5 } })
    expect(u.config.issues.map(i => i.key)).toContain('pinning')
    expect(describeLeftovers(u, root)).toContain('1 unfinished write(s), 5 B')
    expect(inspectStoreUpkeep(at('engrams.yaml'), at('config.yaml')).leftovers.temp?.count).toBe(1)
  })
})

it('an interrupted migration recovers when the same store is named through a symlink', () => {
  writeFileSync(at('engrams.yaml'), 'engrams: []\n')
  const link = `${root}-link`
  symlinkSync(root, link)
  try {
    const hash = createHash('sha256').update(readFileSync(at('engrams.yaml'))).digest('hex')
    writeFileSync(at('engrams.yaml.migration.json'), JSON.stringify({ config: join(link, 'config.yaml'), before: null, after: hash, version: 3 }))
    runMigrations(at('engrams.yaml'), at('config.yaml'))
    expect(getSchemaVersion(at('config.yaml'))).toBe(CURRENT_SCHEMA_VERSION)
    expect(existsSync(at('engrams.yaml.migration.json'))).toBe(false)
  } finally { rmSync(link) }
})
