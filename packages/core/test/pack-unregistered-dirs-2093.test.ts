// #2093: the pack registry is the source of truth. A directory under packs/
// with no registry row (copied by hand, brought in by sync, or installed
// before the registry existed) is not loaded: not recalled, not injected, not
// projected by migration or feedback. Its projected rows are hidden too.
// Installing it through the global-scope check is how it is brought in.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import yaml from 'js-yaml'
import { Plur } from '../src/index.js'
import { computePackIntegrity, unregisteredPackDirs } from '../src/packs.js'
import { sync } from '../src/sync.js'
import { isolateGitConfig } from './helpers/git-isolation.js'

const STATEMENT = 'Quillfeather rule keeps release tarballs reproducible'
const QUERY = 'quillfeather release tarballs reproducible'

function writePack(parent: string, dirName: string, name: string, scope = 'global'): string {
  const dir = join(parent, dirName)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\nversion: "1.0.0"\n---\n\n# ${name}\n`)
  writeFileSync(join(dir, 'engrams.yaml'), [
    'engrams:',
    '  - id: ENG-2026-1224-001',
    '    version: 2',
    '    status: active',
    '    type: behavioral',
    `    scope: ${JSON.stringify(scope)}`,
    '    visibility: public',
    `    statement: ${JSON.stringify(STATEMENT)}`,
    '    tags: []',
    '    activation:',
    '      retrieval_strength: 0.7',
    '      storage_strength: 1.0',
    '      frequency: 0',
    '      last_accessed: "2026-01-01"',
  ].join('\n') + '\n')
  writeFileSync(join(dir, 'INTEGRITY'), `${computePackIntegrity(dir)}\n`)
  return dir
}

function projectedRows(root: string): Array<Record<string, unknown>> {
  const p = join(root, 'packs', 'projected-engrams.yaml')
  if (!existsSync(p)) return []
  const doc = yaml.load(readFileSync(p, 'utf8')) as { engrams?: Array<Record<string, unknown>> } | Array<Record<string, unknown>> | null
  if (!doc) return []
  return Array.isArray(doc) ? doc : doc.engrams ?? []
}

async function recalls(plur: Plur): Promise<boolean> {
  const hits = await plur.recall(QUERY, { scope: 'global', remote: false, limit: 20 })
  return hits.some(e => e.statement === STATEMENT)
}

describe('unregistered pack directories are ignored (#2093)', () => {
  let root: string
  let work: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'plur-2093-root-'))
    work = mkdtempSync(join(tmpdir(), 'plur-2093-src-'))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
    rmSync(work, { recursive: true, force: true })
  })

  it('a hand-placed pack directory is not recalled, injected, listed as memory, or projected', async () => {
    writePack(join(root, 'packs'), 'hand-pack', 'Hand Pack')
    const plur = new Plur({ path: root, autoDiscover: false })

    expect(await recalls(plur)).toBe(false)
    const injected = await plur.inject(QUERY)
    expect([injected.directives, injected.constraints, injected.consider].join('\n')).not.toContain('Quillfeather')
    expect((await plur.list()).some(e => e.statement === STATEMENT)).toBe(false)

    const report = await plur.migratePackProjections()
    expect(report.migrated_packs).toEqual([])
    expect(projectedRows(root)).toEqual([])

    await expect(plur.feedback('ENG-2026-1224-001', 'positive')).rejects.toThrow(/not found/i)
    await expect(plur.feedback('ENG-HAND-PACK-2026-1224-001', 'positive')).rejects.toThrow(/not found/i)
    expect(projectedRows(root)).toEqual([])
    plur.close()
  })

  it('a pack installed before the registry existed (no registry file) is treated the same way', async () => {
    writePack(join(root, 'packs'), 'old-pack', 'Old Pack')
    writePack(join(root, 'packs'), 'other-old', 'Other Old', 'project:infra')
    const plur = new Plur({ path: root, autoDiscover: false })
    expect(await recalls(plur)).toBe(false)
    expect((await plur.migratePackProjections()).migrated_packs).toEqual([])
    plur.close()
  })

  it('projected rows of a pack with no registry row are hidden from recall and refused by feedback', async () => {
    const plur = new Plur({ path: root, autoDiscover: false })
    await plur.installPack(writePack(work, 'proj-pack', 'Proj Pack'), { acceptGlobal: true })
    expect(await recalls(plur)).toBe(true)
    const rows = projectedRows(root)
    expect(rows.length).toBeGreaterThan(0)
    const id = String(rows[0].id)
    plur.close()

    // The registry loses the row (a synced projected-engrams.yaml, a lost registry).
    writeFileSync(join(root, 'packs', 'registry.yaml'), 'packs: []\n')
    const again = new Plur({ path: root, autoDiscover: false })
    expect(await recalls(again)).toBe(false)
    expect((await again.list()).some(e => e.statement === STATEMENT)).toBe(false)
    await expect(again.feedback(id, 'positive')).rejects.toThrow(/not found/i)
    again.close()
  })

  it('installing the directory through the check brings it in', async () => {
    writePack(join(root, 'packs'), 'hand-pack', 'Hand Pack')
    const plur = new Plur({ path: root, autoDiscover: false })
    const listed = unregisteredPackDirs(join(root, 'packs'))
    expect(listed.registry_error).toBeUndefined()
    expect(listed.dirs.map(d => d.dir)).toEqual(['hand-pack'])
    expect(listed.dirs[0].global).toBe(true)
    expect(listed.dirs[0].command).toContain('plur packs install')
    expect(listed.dirs[0].command).toContain('--accept-global')

    // Without consent the check still refuses.
    await expect(plur.installPack(join(root, 'packs', 'hand-pack'))).rejects.toThrow(/--accept-global/)
    expect(await recalls(plur)).toBe(false)

    await plur.installPack(join(root, 'packs', 'hand-pack'), { acceptGlobal: true })
    expect(await recalls(plur)).toBe(true)
    expect(unregisteredPackDirs(join(root, 'packs')).dirs).toEqual([])
    expect(projectedRows(root).length).toBeGreaterThan(0)
    plur.close()
  })

  it('registered packs keep working: a dir row and a legacy name-only row', async () => {
    const plur = new Plur({ path: root, autoDiscover: false })
    await plur.installPack(writePack(work, 'reg-pack', 'Reg Pack'), { acceptGlobal: true })
    expect(await recalls(plur)).toBe(true)
    plur.close()

    // Legacy row: no `dir`, matched by manifest name. Projections removed so the disk pack is read.
    const reg = yaml.load(readFileSync(join(root, 'packs', 'registry.yaml'), 'utf8')) as { packs: Array<Record<string, unknown>> }
    for (const r of reg.packs) delete r.dir
    writeFileSync(join(root, 'packs', 'registry.yaml'), yaml.dump(reg))
    rmSync(join(root, 'packs', 'projected-engrams.yaml'), { force: true })
    const legacy = new Plur({ path: root, autoDiscover: false })
    expect(await recalls(legacy)).toBe(true)
    expect(unregisteredPackDirs(join(root, 'packs')).dirs).toEqual([])
    legacy.close()
  })

  it('a copy of a registered pack under another directory name is not loaded', async () => {
    const plur = new Plur({ path: root, autoDiscover: false })
    await plur.installPack(writePack(work, 'reg-pack', 'Reg Pack'), { acceptGlobal: true })
    plur.close()
    cpSync(join(root, 'packs', 'reg-pack'), join(root, 'packs', 'reg-pack-copy'), { recursive: true })
    expect(unregisteredPackDirs(join(root, 'packs')).dirs.map(d => d.dir)).toEqual(['reg-pack-copy'])
    const again = new Plur({ path: root, autoDiscover: false })
    const packs = again.listPacks()
    expect(packs.find(p => p.path.endsWith('reg-pack-copy'))?.registered).toBe(false)
    expect(packs.find(p => p.path.endsWith('/reg-pack'))?.registered).toBe(true)
    again.close()
  })

  it('an unreadable registry fails closed: no disk pack is loaded, and the reason is reported', async () => {
    writePack(join(root, 'packs'), 'hand-pack', 'Hand Pack')
    writeFileSync(join(root, 'packs', 'registry.yaml'), 'packs: [unterminated\n')
    const plur = new Plur({ path: root, autoDiscover: false })
    expect(await recalls(plur)).toBe(false)
    const state = unregisteredPackDirs(join(root, 'packs'))
    expect(state.registry_error).toMatch(/registry/)
    const status = await plur.status()
    expect(JSON.stringify(status.store_errors ?? {})).toMatch(/registry/)
    plur.close()
  })

  // Review round 1 of #2093: one rule for folders and projected rows.
  function writeProjected(rows: Array<{ id: string; dir?: string; status?: string }>): void {
    const engrams = rows.map(r => ({
      id: r.id, version: 2, status: r.status ?? 'active', type: 'behavioral', scope: 'global', visibility: 'public',
      statement: `${STATEMENT} ${r.id}`, tags: [], pack: 'Shared Name',
      ...(r.dir !== undefined ? { structured_data: { _pack_dir: r.dir } } : {}),
      activation: { retrieval_strength: 0.7, storage_strength: 1, frequency: 0, last_accessed: '2026-01-01' },
    }))
    writeFileSync(join(root, 'packs', 'projected-engrams.yaml'), yaml.dump({ engrams }))
  }
  const legacyRow = (name: string) => `packs:\n  - name: ${JSON.stringify(name)}\n    installed_at: "2026-01-01T00:00:00.000Z"\n    source: x\n    integrity: "sha256:0"\n`

  it('a legacy name-only row two folders carry admits neither the folders nor their projected rows', async () => {
    writePack(join(root, 'packs'), 'legit', 'Shared Name')
    writePack(join(root, 'packs'), 'evil-copy', 'Shared Name')
    writeFileSync(join(root, 'packs', 'registry.yaml'), legacyRow('Shared Name'))
    writeProjected([{ id: 'ENG-2026-1224-201-p', dir: 'legit' }, { id: 'ENG-2026-1224-202-p', dir: 'evil-copy' }])
    const plur = new Plur({ path: root, autoDiscover: false })
    expect(plur.listPacks().map(p => p.registered)).toEqual([false, false])
    expect((await plur.list()).some(e => e.statement.startsWith(STATEMENT))).toBe(false)
    expect(await recalls(plur)).toBe(false)
    plur.close()
  })

  it('a legacy name-only row one folder carries admits that folder and its projected rows', async () => {
    writePack(join(root, 'packs'), 'legit', 'Shared Name')
    writeFileSync(join(root, 'packs', 'registry.yaml'), legacyRow('Shared Name'))
    writeProjected([{ id: 'ENG-2026-1224-201-p', dir: 'legit' }, { id: 'ENG-2026-1224-203-p' }])
    const plur = new Plur({ path: root, autoDiscover: false })
    const listed = (await plur.list()).filter(e => e.statement.startsWith(STATEMENT)).map(e => e.id).sort()
    expect(listed).toEqual(['ENG-2026-1224-201-p', 'ENG-2026-1224-203-p'])
    plur.close()
  })

  it('a projected row whose folder is gone: kept with its own dir row, hidden with only a legacy name row', async () => {
    mkdirSync(join(root, 'packs'), { recursive: true })
    writeFileSync(join(root, 'packs', 'registry.yaml'), `packs:\n  - name: "Shared Name"\n    dir: gone\n    installed_at: "2026-01-01T00:00:00.000Z"\n    source: x\n    integrity: "sha256:0"\n`)
    writeProjected([{ id: 'ENG-2026-1224-204-p', dir: 'gone' }])
    const withDirRow = new Plur({ path: root, autoDiscover: false })
    expect((await withDirRow.list()).some(e => e.id === 'ENG-2026-1224-204-p')).toBe(true)
    withDirRow.close()

    writeFileSync(join(root, 'packs', 'registry.yaml'), legacyRow('Shared Name'))
    const legacyOnly = new Plur({ path: root, autoDiscover: false })
    expect((await legacyOnly.list()).some(e => e.id === 'ENG-2026-1224-204-p')).toBe(false)
    legacyOnly.close()
  })

  it('the suggested install command passes the scope gate for every personal scope', async () => {
    writePack(join(root, 'packs'), 'bob-pack', 'Bob Pack', 'user:bob')
    writePack(join(root, 'packs'), 'local-pack', 'Local Pack', 'local')
    writePack(join(root, 'packs'), 'team-pack', 'Team Pack', 'project:infra')
    const dirs = unregisteredPackDirs(join(root, 'packs')).dirs
    const byDir = Object.fromEntries(dirs.map(d => [d.dir, d]))
    expect(byDir['bob-pack'].command).toMatch(/--accept-global$/)
    expect(byDir['local-pack'].command).toMatch(/--accept-global$/)
    expect(byDir['team-pack'].command).not.toContain('--accept-global')
    const plur = new Plur({ path: root, autoDiscover: false })
    for (const d of dirs) {
      await plur.installPack(d.path, d.command.endsWith('--accept-global') ? { acceptGlobal: true } : {})
    }
    expect(unregisteredPackDirs(join(root, 'packs')).dirs).toEqual([])
    plur.close()
  })

  for (const [label, body] of [['null', 'packs: [null]\n'], ['a string', 'packs:\n  - just-a-name\n']] as const) {
    it(`a registry row that is ${label} fails closed with a reported error, not a TypeError`, async () => {
      writePack(join(root, 'packs'), 'hand-pack', 'Hand Pack')
      writeFileSync(join(root, 'packs', 'registry.yaml'), body)
      expect(unregisteredPackDirs(join(root, 'packs')).registry_error).toMatch(/registry/)
      const plur = new Plur({ path: root, autoDiscover: false })
      expect(() => plur.listPacks()).toThrow(/registry/)
      expect(await recalls(plur)).toBe(false)
      plur.close()
    })
  }

  // Review round 2 of #2093: a dir that is not a string makes the registry unreadable.
  for (const [label, dirYaml] of [['null', 'null'], ['a number', '5'], ['a list', '[m]']] as const) {
    it(`a registry row whose dir is ${label} fails closed: no pack, no projected row, a reported error`, async () => {
      writePack(join(root, 'packs'), 'hand-pack', 'Shared Name')
      writeFileSync(join(root, 'packs', 'registry.yaml'), `packs:\n  - name: "Shared Name"\n    dir: ${dirYaml}\n    installed_at: "2026-01-01T00:00:00.000Z"\n    source: x\n    integrity: "sha256:0"\n`)
      writeProjected([{ id: 'ENG-2026-1224-301-p' }])
      expect(unregisteredPackDirs(join(root, 'packs')).registry_error).toMatch(/dir/)
      const plur = new Plur({ path: root, autoDiscover: false })
      expect(await recalls(plur)).toBe(false)
      expect((await plur.list()).some(e => e.id === 'ENG-2026-1224-301-p')).toBe(false)
      expect(await plur.getById('ENG-2026-1224-301-p')).toBeNull()
      await expect(plur.feedback('ENG-2026-1224-301-p', 'positive')).rejects.toThrow(/not found/i)
      plur.close()
    })
  }

  it('doctor names the integrity state of an unregistered folder and a command that installs it', () => {
    const noFile = writePack(join(root, 'packs'), 'no-integrity', 'No Integrity', 'project:demo')
    rmSync(join(noFile, 'INTEGRITY'))
    const edited = writePack(join(root, 'packs'), 'edited', 'Edited', 'project:demo')
    writeFileSync(join(edited, 'engrams.yaml'), readFileSync(join(edited, 'engrams.yaml'), 'utf8').replace('Quillfeather', 'Quillfeathers'))
    writePack(join(root, 'packs'), 'intact', 'Intact', 'project:demo')
    const byDir = Object.fromEntries(unregisteredPackDirs(join(root, 'packs')).dirs.map(d => [d.dir, d]))
    expect(byDir['no-integrity'].integrity).toBe('absent')
    expect(byDir['no-integrity'].command).toMatch(/ --force$/)
    expect(byDir['no-integrity'].note).toMatch(/no integrity file/)
    expect(byDir['edited'].integrity).toBe('modified')
    expect(byDir['edited'].command).toMatch(/ --force$/)
    expect(byDir['intact'].integrity).toBe('ok')
    expect(byDir['intact'].command).not.toContain('--force')
    expect(byDir['intact'].note).toBeUndefined()
  })

  // Review round 3 of #2093.
  it('a manifest.yaml pack: one recall and one inject log the deprecation warning exactly once', async () => {
    const plur = new Plur({ path: root, autoDiscover: false })
    await plur.installPack(writePack(work, 'yaml-pack', 'Yaml Pack'), { acceptGlobal: true })
    plur.close()
    // An installed copy is upgraded to SKILL.md; put the deprecated manifest back, as an older install left it.
    const dir = join(root, 'packs', 'yaml-pack')
    rmSync(join(dir, 'SKILL.md'))
    writeFileSync(join(dir, 'manifest.yaml'), 'name: Yaml Pack\nversion: "1.0.0"\n')
    rmSync(join(root, 'packs', 'projected-engrams.yaml'), { force: true })
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const again = new Plur({ path: root, autoDiscover: false })
      await again.recall(QUERY, { scope: 'global', remote: false, limit: 20 })
      await again.inject(QUERY)
      again.close()
      const warned = spy.mock.calls.filter(c => c.join(' ').includes(`${dir} ships a manifest.yaml`))
      expect(warned).toHaveLength(1)
    } finally { spy.mockRestore() }
  })

  it('plur packs list and the loader agree on a folder whose engrams do not load (legacy name-only row)', async () => {
    const dir = writePack(join(root, 'packs'), 'legit', 'Shared Name')
    writeFileSync(join(dir, 'engrams.yaml'), 'engrams: [unterminated\n')
    writeFileSync(join(root, 'packs', 'registry.yaml'), `packs:\n  - name: "Shared Name"\n    installed_at: "2026-01-01T00:00:00.000Z"\n    source: x\n    integrity: "sha256:0"\n`)
    const plur = new Plur({ path: root, autoDiscover: false })
    const listed = plur.listPacks().find(p => p.path.endsWith('legit'))!
    expect(listed.load_error).toBeDefined()
    expect(listed.registered).toBe(true)
    expect(unregisteredPackDirs(join(root, 'packs')).dirs).toEqual([])
    plur.close()
  })

  it('update refuses an unregistered directory with the install command; uninstall still removes it', async () => {
    writePack(join(root, 'packs'), 'hand-pack', 'Hand Pack', 'project:infra')
    const plur = new Plur({ path: root, autoDiscover: false })
    await expect(plur.updatePack('hand-pack')).rejects.toThrow(/plur packs install/)
    plur.uninstallPack('hand-pack')
    expect(existsSync(join(root, 'packs', 'hand-pack'))).toBe(false)
    plur.close()
  })
})

describe('a pack directory brought in by sync without a registry row (#2093)', () => {
  isolateGitConfig()
  let a: string
  let b: string
  let remote: string
  let work: string

  beforeEach(() => {
    a = mkdtempSync(join(tmpdir(), 'plur-2093-a-'))
    b = mkdtempSync(join(tmpdir(), 'plur-2093-b-'))
    remote = mkdtempSync(join(tmpdir(), 'plur-2093-remote-'))
    work = mkdtempSync(join(tmpdir(), 'plur-2093-src-'))
    execSync('git init --bare', { cwd: remote, stdio: 'ignore' })
  })

  afterEach(() => {
    for (const d of [a, b, remote, work]) rmSync(d, { recursive: true, force: true })
  })

  it('is ignored on the receiving machine; sync does not fail or loop; uninstall removes it', async () => {
    const plurA = new Plur({ path: a, autoDiscover: false })
    await plurA.learn('Machine A keeps its own note', { scope: 'global' })
    // A teammate's pack with a global engram: shared sync sends it (global counts as public in a pack).
    await plurA.installPack(writePack(work, 'team-pack', 'Team Pack'), { acceptGlobal: true })
    plurA.close()
    sync(a, remote, { remoteType: 'shared' })

    writeFileSync(join(b, 'engrams.yaml'), 'engrams: []\n')
    sync(b, remote, { remoteType: 'shared', join: true })
    expect(existsSync(join(b, 'packs', 'team-pack', 'engrams.yaml'))).toBe(true)
    expect(existsSync(join(b, 'packs', 'registry.yaml'))).toBe(false)

    const plurB = new Plur({ path: b, autoDiscover: false })
    const hits = await plurB.recall(QUERY, { scope: 'global', remote: false, limit: 20 })
    expect(hits.some(e => e.statement === STATEMENT)).toBe(false)
    expect(unregisteredPackDirs(join(b, 'packs')).dirs.map(d => d.dir)).toEqual(['team-pack'])

    // Neither throws, and the second finds nothing left to do: no loop re-adding the pack.
    sync(b, remote, { remoteType: 'shared' })
    expect(sync(b, remote, { remoteType: 'shared' }).action).toBe('up-to-date')

    plurB.uninstallPack('team-pack')
    expect(existsSync(join(b, 'packs', 'team-pack'))).toBe(false)
    plurB.close()
  })

  it('personal sync: the pack stops loading on the second machine and comes back with its feedback after a reinstall there', async () => {
    const plurA = new Plur({ path: a, autoDiscover: false })
    await plurA.learn('Machine A keeps its own note', { scope: 'global' })
    await plurA.installPack(writePack(work, 'my-pack', 'My Pack'), { acceptGlobal: true })
    const id = (await plurA.list()).find(e => e.statement === STATEMENT)!.id
    await plurA.feedback(id, 'positive')
    plurA.close()
    sync(a, remote)

    writeFileSync(join(b, 'engrams.yaml'), 'engrams: []\n')
    // A store that has run before has packs/; a first personal-sync join into one without it fails to lock packs/projected-engrams.yaml (separate from #2093).
    mkdirSync(join(b, 'packs'))
    sync(b, remote, { join: true })
    const plurB = new Plur({ path: b, autoDiscover: false })
    expect(await plurB.getById(id)).toBeNull()
    const [d] = unregisteredPackDirs(join(b, 'packs')).dirs
    expect(d.dir).toBe('my-pack')
    await plurB.installPack(d.path, { acceptGlobal: true })
    expect((await plurB.getById(id))?.feedback_signals?.positive).toBe(1)
    plurB.close()
  })
})

