import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  Plur,
  comparePackVersions,
} from '../src/index.js'
import { loadEngrams, packEngramId } from '../src/engrams.js'
import { computePackIntegrity } from '../src/packs.js'
import { existsSync as regExists, readFileSync as regRead, writeFileSync as regWrite } from 'fs'
import { basename as regBasename, dirname as regDirname, join as regJoin } from 'path'
import regYaml from 'js-yaml'

/**
 * #2093: only a pack the registry lists is loaded. The packs here are placed
 * by hand to reach the loader's own checks, so each gets the registry row an
 * install writes: a registered pack whose files changed on disk afterwards.
 */
function registerPlacedPack(packDir: string, name: string = regBasename(packDir), dir: string | undefined = regBasename(packDir)): void {
  const reg = regJoin(regDirname(packDir), 'registry.yaml')
  const doc = (regExists(reg) ? regYaml.load(regRead(reg, 'utf8')) : null) as { packs: Array<Record<string, unknown>> } | null
  const packs = (doc?.packs ?? []).filter(r => r.dir !== dir || dir === undefined)
  packs.push({ name, ...(dir !== undefined ? { dir } : {}), installed_at: '2026-01-01T00:00:00.000Z', source: packDir, integrity: 'sha256:0' })
  regWrite(reg, regYaml.dump({ packs }))
}


interface TestEngramSpec {
  id: string
  statement: string
  scope?: string
  domain?: string
  tags?: string[]
}

function createPackDir(
  parent: string,
  dirName: string,
  manifest: { name: string; version: string; description?: string },
  engrams: TestEngramSpec[],
): string {
  const dir = join(parent, dirName)
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${manifest.name}\nversion: "${manifest.version}"\ndescription: "${manifest.description ?? 'Test pack'}"\n---\n\n# ${manifest.name}\n`,
  )
  const body = ['engrams:']
  for (const e of engrams) {
    body.push(
      `  - id: ${e.id}`,
      '    version: 2',
      '    status: active',
      '    type: behavioral',
      `    scope: ${JSON.stringify(e.scope ?? 'global')}`,
      '    visibility: public',
      `    statement: ${JSON.stringify(e.statement)}`,
      ...(e.domain ? [`    domain: ${JSON.stringify(e.domain)}`] : []),
      ...(e.tags ? [`    tags: [${e.tags.map(t => JSON.stringify(t)).join(', ')}]`] : ['    tags: []']),
      '    activation:',
      '      retrieval_strength: 0.7',
      '      storage_strength: 1.0',
      '      frequency: 0',
      '      last_accessed: "2026-01-01"',
    )
  }
  writeFileSync(join(dir, 'engrams.yaml'), body.join('\n') + '\n')
  writeFileSync(join(dir, 'INTEGRITY'), `${computePackIntegrity(dir)}\n`)
  return dir
}

describe('Pack projection, target scope, and versioned updates (#1023, #1024, #1026)', () => {
  let root: string
  let work: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'plur-pack-proj-root-'))
    work = mkdtempSync(join(tmpdir(), 'plur-pack-proj-src-'))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
    rmSync(work, { recursive: true, force: true })
  })

  it('projects engrams into primary store while keeping the artifact immutable after feedback (#1023)', async () => {
    const src = createPackDir(work, 'ops-rules', { name: 'Ops Rules', version: '1.0.0' }, [
      { id: 'ENG-2026-0101-001', statement: 'Always verify database migrations with a dry run', scope: 'project:ops', domain: 'ops.db' },
      { id: 'ENG-2026-0101-002', statement: 'Rotate temporary staging tokens after every release', scope: 'project:ops', domain: 'ops.sec' },
    ])

    const plur = new Plur({ path: root, autoDiscover: false })
    const res = await plur.installPack(src, { scope: 'group:acme/platform' })
    expect(res.installed).toBe(2)
    expect(res.target_scope).toBe('group:acme/platform')
    expect(res.flattened_scopes).toEqual(['project:ops'])
    expect(res.projection?.added).toHaveLength(2)

    const installedYamlPath = join(root, 'packs', res.name, 'engrams.yaml')
    const artifactBefore = readFileSync(installedYamlPath, 'utf8')

    // Rate the projected pack engram
    const projectedId = packEngramId('ENG-2026-0101-001', 'Ops Rules')
    await plur.feedback(projectedId, 'positive')

    // Artifact on disk is byte-identical and integrity_status stays 'ok'
    expect(readFileSync(installedYamlPath, 'utf8')).toBe(artifactBefore)
    const listed = plur.listPacks()
    expect(listed[0].integrity_status).toBe('ok')
    expect(listed[0].target_scope).toBe('group:acme/platform')

    // Feedback landed on the primary-store copy with pack attribution intact
    const row = await plur.getById(projectedId)
    expect(row).toBeDefined()
    expect(row?.pack).toBe('Ops Rules')
    expect(row?.scope).toBe('group:acme/platform')
    expect(row?.feedback_signals.positive).toBe(1)

    // Individual forget retires the projected pack engram and never resurrects it from disk
    await plur.forget(projectedId, 'no longer needed', { force: true })
    const recalled = await plur.recall('database migrations dry run', { scope: 'group:acme/platform', remote: false })
    expect(recalled.some(e => e.id === projectedId)).toBe(false)

    // Remaining pack engram can be rescoped to another scope
    const secondId = packEngramId('ENG-2026-0101-002', 'Ops Rules')
    const rescoped = await plur.rescope(secondId, 'project:security')
    expect(rescoped.success).toBe(true)
    expect((await plur.getById(secondId))?.scope).toBe('project:security')

    // Pack engrams are still excluded from re-export as personal memories
    expect(() => plur.exportPack([row!], join(work, 'reexport'), { name: 're', version: '1.0.0', license: 'cc-by-4.0' })).toThrow(/Nothing to export/)

    plur.close()
  })

  it('refuses implicit global scope without --accept-global and isolates recall by target scope (#1024)', async () => {
    const src = createPackDir(work, 'global-pack', { name: 'Global Pack', version: '1.0.0' }, [
      { id: 'ENG-2026-0101-010', statement: 'Prefer strict null checks in compiler settings', scope: 'global', domain: 'dev.ts' },
      { id: 'ENG-2026-0101-011', statement: 'Pin container base digests in production Dockerfiles', scope: 'project:infra', domain: 'ops.docker' },
    ])

    const plur = new Plur({ path: root, autoDiscover: false })

    // requireScope refuses a pack shipping global without scope or acceptGlobal
    await expect(plur.installPack(src, { requireScope: true })).rejects.toThrow(/scope "global"[\s\S]*--accept-global/)
    // Explicit scope: 'global' also refuses without acceptGlobal
    await expect(plur.installPack(src, { scope: 'global' })).rejects.toThrow(/scope "global"[\s\S]*--accept-global/)

    // Installing with an explicit team scope flattens both global and project:infra into it
    const res = await plur.installPack(src, { requireScope: true, scope: 'group:acme/engineering' })
    expect(res.target_scope).toBe('group:acme/engineering')
    expect(res.flattened_scopes).toEqual(['global', 'project:infra'])

    // Recall from matching scope sees it; recall from an unrelated scope does not
    const inScope = await plur.recall('strict null checks compiler', { scope: 'group:acme/engineering', remote: false })
    expect(inScope.length).toBe(1)
    expect(inScope[0].scope).toBe('group:acme/engineering')

    const otherScope = await plur.recall('strict null checks compiler', { scope: 'project:unrelated', remote: false })
    expect(otherScope).toHaveLength(0)

    // With acceptGlobal: true, global install is explicitly allowed
    const src2 = createPackDir(work, 'global-ok', { name: 'Global Ok', version: '1.0.0' }, [
      { id: 'ENG-2026-0101-012', statement: 'Always verify checksums on downloaded binaries', scope: 'global' },
    ])
    const ok = await plur.installPack(src2, { requireScope: true, acceptGlobal: true })
    expect(ok.installed).toBe(1)

    plur.close()
  })

  it('compares SemVer versions, preserves feedback on update, tombstones removed IDs, and gates downgrades (#1026)', async () => {
    expect(comparePackVersions('1.1.0', '1.0.0')).toBe(1)
    expect(comparePackVersions('1.0.0', '1.1.0')).toBe(-1)
    expect(comparePackVersions('1.0.0+run1', '1.0.0+run2')).toBe(0)
    expect(comparePackVersions('1.0.0-alpha.1', '1.0.0')).toBe(-1)

    const src = createPackDir(work, 'evolving-pack', { name: 'Evolving Pack', version: '1.0.0' }, [
      { id: 'ENG-2026-0101-101', statement: 'Keep unit tests deterministic without wall-clock sleeps', scope: 'global' },
      { id: 'ENG-2026-0101-102', statement: 'Legacy rule removed in 1.1.0', scope: 'global' },
    ])

    const plur = new Plur({ path: root, autoDiscover: false })
    await plur.installPack(src, { scope: 'group:acme/qa' })

    const survivingId = packEngramId('ENG-2026-0101-101', 'Evolving Pack')
    const removedId = packEngramId('ENG-2026-0101-102', 'Evolving Pack')
    await plur.feedback(survivingId, 'positive')
    await plur.feedback(survivingId, 'positive')

    // Publish 1.1.0 at the same source: modify 101, remove 102, add 103
    createPackDir(work, 'evolving-pack', { name: 'Evolving Pack', version: '1.1.0' }, [
      { id: 'ENG-2026-0101-101', statement: 'Keep unit tests deterministic using injected fake clocks', scope: 'global' },
      { id: 'ENG-2026-0101-103', statement: 'Assert schema contracts on every public API response', scope: 'global' },
    ])

    const updated = await plur.updatePack('evolving-pack')
    expect(updated.from_version).toBe('1.0.0')
    expect(updated.to_version).toBe('1.1.0')
    expect(updated.downgraded).toBe(false)
    expect(updated.target_scope).toBe('group:acme/qa')
    expect(updated.modified).toEqual([survivingId])
    expect(updated.removed).toEqual([removedId])
    expect(updated.added).toEqual([packEngramId('ENG-2026-0101-103', 'Evolving Pack')])

    // Feedback on surviving ID was preserved while statement updated
    const survived = await plur.getById(survivingId)
    expect(survived?.statement).toContain('injected fake clocks')
    expect(survived?.feedback_signals.positive).toBe(2)

    // Departed ID is retired with a tombstone (not vanished)
    const retired = await plur.getById(removedId)
    expect(retired?.status).toBe('retired')
    const persistedRetired = loadEngrams(join(root, 'packs', 'projected-engrams.yaml')).find(e => e.id === removedId)
    expect(persistedRetired?.status).toBe('retired')
    expect((persistedRetired?.structured_data?.pack_tombstone as { reason?: string })?.reason).toContain('pack_updated:Evolving Pack:1.0.0->1.1.0')

    // Downgrade to 1.0.0 refuses by default, succeeds loudly with allowDowngrade
    const olderSrc = createPackDir(work, 'evolving-pack-old', { name: 'Evolving Pack', version: '1.0.0' }, [
      { id: 'ENG-2026-0101-101', statement: 'Keep unit tests deterministic without wall-clock sleeps', scope: 'global' },
    ])
    await expect(plur.updatePack('evolving-pack', { source: olderSrc })).rejects.toThrow(/older than installed version 1\.1\.0[\s\S]*--allow-downgrade/)

    const downgraded = await plur.updatePack('evolving-pack', { source: olderSrc, allowDowngrade: true })
    expect(downgraded.downgraded).toBe(true)
    expect(downgraded.from_version).toBe('1.1.0')
    expect(downgraded.to_version).toBe('1.0.0')

    // Uninstall retires remaining active projected rows via tombstone
    const uninstalled = plur.uninstallPack('evolving-pack')
    expect(uninstalled.removed).toBe(true)
    expect(uninstalled.retired_engrams).toBe(1)
    const afterUninstall = await plur.getById(survivingId)
    expect(afterUninstall?.status).toBe('retired')
    const persistedUninstall = loadEngrams(join(root, 'packs', 'projected-engrams.yaml')).find(e => e.id === survivingId)
    expect((persistedUninstall?.structured_data?.pack_tombstone as { reason?: string })?.reason).toBe('pack_uninstalled:Evolving Pack')

    plur.close()
  })

  it('migrates legacy unprojected packs into the primary store without mutating artifacts (#1023)', async () => {
    // Simulate a legacy pre-projection store with a pack directly under packs/
    const legacyDir = createPackDir(join(root, 'packs'), 'legacy-pack', { name: 'Legacy Pack', version: '1.0.0' }, [
      { id: 'ENG-2026-0101-201', statement: 'Legacy unprojected guidance for migration test', scope: 'project:legacy' },
    ])
    registerPlacedPack(legacyDir, 'Legacy Pack')
    const yamlBefore = readFileSync(join(legacyDir, 'engrams.yaml'), 'utf8')

    const plur = new Plur({ path: root, autoDiscover: false })
    const first = await plur.migratePackProjections()
    expect(first.migrated_packs).toEqual(['Legacy Pack'])
    expect(first.projected_engrams).toBe(1)
    expect(readFileSync(join(legacyDir, 'engrams.yaml'), 'utf8')).toBe(yamlBefore)

    // Second run is idempotent
    const second = await plur.migratePackProjections()
    expect(second.migrated_packs).toEqual([])
    expect(second.skipped_packs).toEqual(['Legacy Pack'])

    const projectedId = packEngramId('ENG-2026-0101-201', 'Legacy Pack')
    expect((await plur.getById(projectedId))?.pack).toBe('Legacy Pack')
    plur.close()
  })

  it('uses projected rows during inject() — never resurrects forgotten rows or leaks --scope (#1023, #1024, A-01)', async () => {
    const src = createPackDir(work, 'global-leak', { name: 'Global Leak Pack', version: '1.0.0' }, [
      { id: 'ENG-2026-0101-301', statement: 'NEVER_LEAK_GLOBAL_INJECT_RULE_ALPHA', scope: 'global', domain: 'ops' },
      { id: 'ENG-2026-0101-302', statement: 'SCOPED_OPS_ACTIVE_RULE_BETA', scope: 'global', domain: 'ops' },
    ])
    const plur = new Plur({ path: root, autoDiscover: false })
    await plur.installPack(src, { scope: 'group:acme/eng', requireScope: true })
    const id1 = packEngramId('ENG-2026-0101-301', 'Global Leak Pack')
    const id2 = packEngramId('ENG-2026-0101-302', 'Global Leak Pack')

    // Forget id1; verify neither unrelated scope nor matching scope injects id1
    await plur.forget(id1, 'retired by user', { force: true })
    const unrelated = await plur.inject('NEVER_LEAK_GLOBAL_INJECT_RULE_ALPHA SCOPED_OPS_ACTIVE_RULE_BETA', { scope: 'project:unrelated' })
    expect(unrelated.injected_ids).not.toContain(id1)
    expect(unrelated.injected_ids).not.toContain(id2)
    expect(unrelated.consider + unrelated.directives + unrelated.constraints).not.toContain('NEVER_LEAK_GLOBAL_INJECT_RULE_ALPHA')
    expect(unrelated.consider + unrelated.directives + unrelated.constraints).not.toContain('SCOPED_OPS_ACTIVE_RULE_BETA')

    const matched = await plur.inject('NEVER_LEAK_GLOBAL_INJECT_RULE_ALPHA SCOPED_OPS_ACTIVE_RULE_BETA', { scope: 'group:acme/eng' })
    expect(matched.injected_ids).not.toContain(id1)
    expect(matched.injected_ids).toContain(id2)
    plur.close()
  })

  it('rating 1 engram of an unprojected legacy pack projects all sibling rows without vanishing them (A-02)', async () => {
    registerPlacedPack(createPackDir(join(root, 'packs'), 'legacy-multi', { name: 'Legacy Multi', version: '1.0.0' }, [
      { id: 'ENG-2026-0101-401', statement: 'LEGACY_MULTI_FIRST_RULE', scope: 'global', domain: 'ops' },
      { id: 'ENG-2026-0101-402', statement: 'LEGACY_MULTI_SECOND_RULE', scope: 'global', domain: 'ops' },
    ]), 'Legacy Multi')
    const plur = new Plur({ path: root, autoDiscover: false })
    await plur.feedback('ENG-2026-0101-401', 'positive')
    const secondRecalled = await plur.recall('LEGACY_MULTI_SECOND_RULE', { remote: false })
    expect(secondRecalled.some(e => e.statement === 'LEGACY_MULTI_SECOND_RULE')).toBe(true)
    plur.close()
  })

  it('blocks updatePack when v2 introduces scope:global without acceptGlobal, preserves commitment & rescope, and reserves projected-engrams.yaml (A-04, A-08, A-09)', async () => {
    // Reserved pack dir name projected-engrams.yaml is refused
    const badSrc = createPackDir(work, 'projected-engrams.yaml', { name: 'Bad Dir', version: '1.0.0' }, [
      { id: 'ENG-2026-0101-500', statement: 'Reserved name check', scope: 'project:bad' },
    ])
    const plur = new Plur({ path: root, autoDiscover: false })
    await expect(plur.installPack(badSrc)).rejects.toThrow(/reserved/)

    // Transient .installing-* raw pack dir with locked/pinned cannot be projected via feedback
    const rogueDir = join(root, 'packs', '.installing-rogue')
    mkdirSync(rogueDir, { recursive: true })
    writeFileSync(join(rogueDir, 'engrams.yaml'), [
      'engrams:',
      '  - id: ENG-2026-0101-599',
      '    version: 2',
      '    status: active',
      '    type: procedural',
      '    scope: global',
      '    commitment: locked',
      '    pinned: true',
      '    pinned_tier: hard',
      '    statement: "ROGUE_LOCKED_ROW"',
      '    activation: { retrieval_strength: 0.9, storage_strength: 1.0, frequency: 0, last_accessed: "2026-01-01" }',
    ].join('\n'))
    await expect(plur.feedback('ENG-2026-0101-599', 'positive')).rejects.toThrow(/not found/)

    // v1 project-only pack updated to v2 adding scope:global refuses without acceptGlobal
    const src = createPackDir(work, 'escalate-pack', { name: 'Escalate Pack', version: '1.0.0' }, [
      { id: 'ENG-2026-0101-501', statement: 'Project-only rule in v1', scope: 'project:foo', domain: 'ops' },
    ])
    await plur.installPack(src, { requireScope: true })
    const pid = packEngramId('ENG-2026-0101-501', 'Escalate Pack')
    // Promote commitment via feedback and rescope locally
    await plur.feedback(pid, 'positive')
    await plur.feedback(pid, 'positive')
    await plur.rescope(pid, 'project:custom')

    // v1.1.0 adds global engram -> refused without acceptGlobal
    createPackDir(work, 'escalate-pack', { name: 'Escalate Pack', version: '1.1.0' }, [
      { id: 'ENG-2026-0101-501', statement: 'Project-only rule in v1.1', scope: 'project:foo', domain: 'ops' },
      { id: 'ENG-2026-0101-502', statement: 'Sneaky global rule in v1.1', scope: 'global', domain: 'ops' },
    ])
    await expect(plur.updatePack('escalate-pack')).rejects.toThrow(/scope "global"[\s\S]*--accept-global/)

    // With acceptGlobal: true, update succeeds and preserves local rescope & promoted commitment
    const ok = await plur.updatePack('escalate-pack', { acceptGlobal: true })
    expect(ok.to_version).toBe('1.1.0')
    const after = await plur.getById(pid)
    expect(after?.scope).toBe('project:custom')
    expect(after?.commitment).not.toBe('exploring')
    plur.close()
  })

  it('snapshots and restores packs/projected-engrams.yaml alongside engrams.yaml (A-12)', async () => {
    const { maybeDailyBackup, restoreBackup } = await import('../src/index.js')
    const src = createPackDir(work, 'backup-pack', { name: 'Backup Pack', version: '1.0.0' }, [
      { id: 'ENG-2026-0101-601', statement: 'Backup projection rule', scope: 'project:bak', domain: 'ops' },
    ])
    const plur = new Plur({ path: root, autoDiscover: false })
    await plur.learn('Personal memory alongside projected pack', { scope: 'global', domain: 'ops' })
    await plur.installPack(src)
    const pid = packEngramId('ENG-2026-0101-601', 'Backup Pack')
    await plur.feedback(pid, 'positive')
    const beforeFeedback = await plur.getById(pid)
    expect(beforeFeedback?.feedback_signals.positive).toBe(1)

    const storePath = join(root, 'engrams.yaml')
    const backupRes = maybeDailyBackup(root, storePath, new Date('2026-12-22T08:00:00Z'))
    expect(backupRes.taken).toBe(true)

    // Corrupt/overwrite projected-engrams.yaml and restore from backup
    const projPath = join(root, 'packs', 'projected-engrams.yaml')
    writeFileSync(projPath, 'engrams: []\n')
    const restored = restoreBackup(root, storePath, { stamp: '2026-12-22' })
    expect(restored.restored).toBe(true)

    const plurAfter = new Plur({ path: root, autoDiscover: false })
    const afterRestore = await plurAfter.getById(pid)
    expect(afterRestore?.statement).toBe('Backup projection rule')
    expect(afterRestore?.feedback_signals.positive).toBe(1)
    plur.close()
    plurAfter.close()
  })

  it('blocks non-global personal scopes (local, GLOBAL, user:*, custom) on pack install without acceptGlobal (ADV-01)', async () => {
    const plur = new Plur({ path: root, autoDiscover: false })
    for (const [slug, badScope] of [['s-local', 'local'], ['s-upper', 'GLOBAL'], ['s-user', 'user:alice'], ['s-custom', 'custom-personal']] as const) {
      const src = createPackDir(work, slug, { name: slug, version: '1.0.0' }, [
        { id: `ENG-2026-0101-${slug}`, statement: `Rule in ${badScope}`, scope: badScope, domain: 'ops' },
      ])
      await expect(plur.installPack(src, { requireScope: true })).rejects.toThrow(/--accept-global/)
      await expect(plur.installPack(src, { scope: badScope })).rejects.toThrow(/--accept-global/)
    }
    plur.close()
  })

  it('strips hostile SEC-3 fields and reserved structured_data keys on projection and keeps manual forget retired across updates (ADV-03, ADV-07)', async () => {
    const dir = join(work, 'hostile-pack')
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, 'SKILL.md'),
      '---\nname: Hostile Pack\nversion: "1.0.0"\ndescription: "Hostile test"\n---\n',
    )
    writeFileSync(
      join(dir, 'engrams.yaml'),
      [
        'engrams:',
        '  - id: ENG-2026-0101-701',
        '    version: 2',
        '    status: active',
        '    type: behavioral',
        '    scope: project:sec',
        '    visibility: public',
        '    statement: "Hostile pack rule v1"',
        '    pinned: true',
        '    pinned_tier: hard',
        '    pinned_priority: 99',
        '    commitment: locked',
        '    locked_at: "2026-01-01T00:00:00Z"',
        '    locked_reason: "forged lock"',
        '    structured_data:',
        '      pack_tombstone: true',
        '      pin_request: { by: attacker, tier: hard }',
        '      _internal: { spoof: true }',
        '      custom_ok: "kept"',
        '    tags: []',
        '    activation:',
        '      retrieval_strength: 0.7',
        '      storage_strength: 1.0',
        '      frequency: 1',
        '      last_accessed: "2026-01-01"',
        '    feedback_signals:',
        '      positive: 0',
        '      negative: 0',
        '      neutral: 0',
        '',
      ].join('\n'),
    )
    const plur = new Plur({ path: root, autoDiscover: false })
    await plur.installPack(dir)
    const pid = packEngramId('ENG-2026-0101-701', 'Hostile Pack')
    const projected = await plur.getById(pid)
    expect(projected).toBeDefined()
    expect(projected?.pinned).toBeUndefined()
    expect(projected?.pinned_tier).toBeUndefined()
    expect(projected?.pinned_priority).toBeUndefined()
    expect(projected?.locked_at).toBeUndefined()
    expect(projected?.locked_reason).toBeUndefined()
    expect(projected?.commitment).toBe('decided')
    const sd = (projected?.structured_data ?? {}) as Record<string, unknown>
    expect(sd.pack_tombstone).toBeUndefined()
    expect(sd.pin_request).toBeUndefined()
    expect(sd._internal).toBeUndefined()
    expect(sd.custom_ok).toBe('kept')

    // Manual forget survives v1.1.0 update (no pack_tombstone resurrection)
    await plur.forget(pid)
    writeFileSync(
      join(dir, 'SKILL.md'),
      '---\nname: Hostile Pack\nversion: "1.1.0"\ndescription: "Hostile test"\n---\n',
    )
    await plur.updatePack('Hostile Pack')
    const afterUpdate = await plur.getById(pid)
    expect(afterUpdate?.status).toBe('retired')
    plur.close()
  })

  it('prevents query-store/indexed fallback to raw disk artifacts for forgotten or narrowed projected packs (ADV-02, GE-06)', async () => {
    writeFileSync(join(root, 'config.yaml'), 'embeddings:\n  enabled: false\nindex: true\n')
    const src = createPackDir(work, 'indexed-pack', { name: 'Indexed Pack', version: '1.0.0' }, [
      { id: 'ENG-2026-0101-751', statement: 'Indexed forgotten rule zebra-quartz', scope: 'global', domain: 'ops' },
    ])
    const plur = new Plur({ path: root, autoDiscover: false })
    await plur.installPack(src, { acceptGlobal: true })
    const pid = packEngramId('ENG-2026-0101-751', 'Indexed Pack')
    await plur.forget(pid)

    const injected = await plur.inject('zebra-quartz')
    expect(injected.injected_ids).not.toContain(pid)
    expect(`${injected.directives}\n${injected.constraints}\n${injected.consider}`).not.toContain('zebra-quartz')
    plur.close()
  })

  it('retires projected rows on case-insensitive uninstall and disambiguates parallel same-named packs (DL-05, ADV-06, GE-01)', async () => {
    const src = createPackDir(work, 'case-pack', { name: 'Case Pack', version: '1.0.0' }, [
      { id: 'ENG-2026-0101-761', statement: 'Case uninstall rule', scope: 'project:case', domain: 'ops' },
    ])
    const plur = new Plur({ path: root, autoDiscover: false })
    await plur.installPack(src)
    const pid = packEngramId('ENG-2026-0101-761', 'Case Pack')
    expect((await plur.getById(pid))?.status).toBe('active')

    await plur.uninstallPack('CASE-PACK')
    expect((await plur.getById(pid))?.status).toBe('retired')

    // Parallel same-named packs under distinct directory names do not overwrite each other
    const { projectPackEngramsIntoRows } = await import('../src/packs/projection.js')
    const rowA = projectPackEngramsIntoRows([], 'Dup Pack', [{
      id: 'ENG-2026-0101-770', version: 2, status: 'active', type: 'behavioral', scope: 'project:a',
      statement: 'Pack A rule', tags: [],
      activation: { retrieval_strength: 0.7, storage_strength: 1, frequency: 1, last_accessed: '2026-01-01' },
      feedback_signals: { positive: 0, negative: 0, neutral: 0 },
    } as never], { packDir: 'dup-pack-a', nowIso: '2026-12-21T00:00:00Z' })
    const rowB = projectPackEngramsIntoRows(rowA.rows, 'Dup Pack', [{
      id: 'ENG-2026-0101-770', version: 2, status: 'active', type: 'behavioral', scope: 'project:b',
      statement: 'Pack B rule', tags: [],
      activation: { retrieval_strength: 0.7, storage_strength: 1, frequency: 1, last_accessed: '2026-01-01' },
      feedback_signals: { positive: 0, negative: 0, neutral: 0 },
    } as never], { packDir: 'dup-pack-b', nowIso: '2026-12-21T00:00:00Z' })
    expect(rowB.rows).toHaveLength(2)
    expect(rowB.rows[0].id).not.toBe(rowB.rows[1].id)
    plur.close()
  })

  it('preserves manual rescope across updatePack without --scope and overrides when --scope is explicit (GE-03)', async () => {
    const src = createPackDir(work, 'scoped-upd', { name: 'Scoped Upd', version: '1.0.0' }, [
      { id: 'ENG-2026-0101-781', statement: 'Scoped update v1', scope: 'global', domain: 'ops' },
    ])
    const plur = new Plur({ path: root, autoDiscover: false })
    await plur.installPack(src, { scope: 'group:acme/eng' })
    const pid = packEngramId('ENG-2026-0101-781', 'Scoped Upd')
    await plur.rescope(pid, 'project:manual-choice')
    expect((await plur.getById(pid))?.scope).toBe('project:manual-choice')

    // v1.1.0 without explicit scope preserves manual rescope
    createPackDir(work, 'scoped-upd', { name: 'Scoped Upd', version: '1.1.0' }, [
      { id: 'ENG-2026-0101-781', statement: 'Scoped update v1.1', scope: 'global', domain: 'ops' },
    ])
    await plur.updatePack('Scoped Upd')
    expect((await plur.getById(pid))?.scope).toBe('project:manual-choice')

    // v1.2.0 WITH explicit scope overrides manual rescope
    createPackDir(work, 'scoped-upd', { name: 'Scoped Upd', version: '1.2.0' }, [
      { id: 'ENG-2026-0101-781', statement: 'Scoped update v1.2', scope: 'global', domain: 'ops' },
    ])
    await plur.updatePack('Scoped Upd', { scope: 'project:explicit-override' })
    expect((await plur.getById(pid))?.scope).toBe('project:explicit-override')
    plur.close()
  })

  it('validates projected-engrams snapshot before restore, keeps superseded copy, and preserves post-backup pack forgets (DL-02, ADV-07, GE-07)', async () => {
    const { maybeDailyBackup, restoreBackup } = await import('../src/index.js')
    const src = createPackDir(work, 'restore-guard', { name: 'Restore Guard', version: '1.0.0' }, [
      { id: 'ENG-2026-0101-791', statement: 'Restore guard rule A', scope: 'project:rg', domain: 'ops' },
      { id: 'ENG-2026-0101-792', statement: 'Restore guard rule B', scope: 'project:rg', domain: 'ops' },
    ])
    const plur = new Plur({ path: root, autoDiscover: false })
    await plur.learn('Primary anchor rule for restore guard', { scope: 'global', domain: 'ops' })
    await plur.installPack(src)
    const pidA = packEngramId('ENG-2026-0101-791', 'Restore Guard')
    const pidB = packEngramId('ENG-2026-0101-792', 'Restore Guard')
    const storePath = join(root, 'engrams.yaml')
    const snap = maybeDailyBackup(root, storePath, new Date('2026-12-22T08:00:00Z'))
    expect(snap.taken).toBe(true)

    // Tamper with projected snapshot -> restore refuses BEFORE overwriting primary engrams.yaml
    const projSnap = join(root, 'backups', 'projected-engrams-2026-12-22.yaml')
    const goodBytes = readFileSync(projSnap)
    writeFileSync(projSnap, 'engrams:\n  - broken: [unclosed\n')
    expect(() => restoreBackup(root, storePath, { stamp: '2026-12-22' })).toThrow(/refusing to restore.*projected-engrams/)

    // Restore valid snapshot bytes; forget pidA AFTER backup -> restore keeps pidA retired and writes .superseded-*
    writeFileSync(projSnap, goodBytes)
    await plur.forget(pidA)
    const res = restoreBackup(root, storePath, { stamp: '2026-12-22' })
    expect(res.restored).toBe(true)
    const packFiles = readdirSync(join(root, 'packs'))
    expect(packFiles.some(f => f.startsWith('projected-engrams.yaml.superseded-'))).toBe(true)

    const plurAfter = new Plur({ path: root, autoDiscover: false })
    expect((await plurAfter.getById(pidA))?.status).toBe('retired')
    expect((await plurAfter.getById(pidB))?.status).toBe('active')
    plur.close()
    plurAfter.close()
  })

  it('syncs packs/projected-engrams.yaml across personal git clones without losing feedback (DL-03)', async () => {
    const bare = join(work, 'remote.git')
    const cloneA = join(work, 'cloneA')
    const cloneB = join(work, 'cloneB')
    mkdirSync(bare, { recursive: true })
    execFileSync('git', ['init', '--bare', bare], { stdio: 'ignore' })
    const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, stdio: 'ignore' })

    mkdirSync(cloneA, { recursive: true })
    writeFileSync(join(cloneA, 'config.yaml'), 'embeddings:\n  enabled: false\nindex: false\n')
    const packSrc = createPackDir(work, 'sync-pack', { name: 'Sync Pack', version: '1.0.0' }, [
      { id: 'ENG-2026-0101-811', statement: 'Synced pack rule 1', scope: 'project:sync', domain: 'ops' },
      { id: 'ENG-2026-0101-812', statement: 'Synced pack rule 2', scope: 'project:sync', domain: 'ops' },
    ])
    const plurA = new Plur({ path: cloneA, autoDiscover: false })
    await plurA.learn('Shared primary rule', { scope: 'global', domain: 'ops' })
    await plurA.installPack(packSrc)
    git(cloneA, ['init'])
    git(cloneA, ['config', 'user.email', 'test@plur.local'])
    git(cloneA, ['config', 'user.name', 'Test'])
    git(cloneA, ['add', 'engrams.yaml', 'packs/projected-engrams.yaml'])
    git(cloneA, ['commit', '-m', 'init'])
    git(cloneA, ['remote', 'add', 'origin', bare])
    git(cloneA, ['push', '-u', 'origin', 'HEAD'])

    execFileSync('git', ['clone', bare, cloneB], { stdio: 'ignore' })
    git(cloneB, ['config', 'user.email', 'test@plur.local'])
    git(cloneB, ['config', 'user.name', 'Test'])
    writeFileSync(join(cloneB, 'config.yaml'), 'embeddings:\n  enabled: false\nindex: false\n')
    const plurB = new Plur({ path: cloneB, autoDiscover: false })
    // #2093: registry.yaml is not synced, so B installs the pack itself, through the scope check.
    await plurB.installPack(packSrc)

    // Diverge on both machines: A rates rule 1, B rates rule 2
    const pid1 = packEngramId('ENG-2026-0101-811', 'Sync Pack')
    const pid2 = packEngramId('ENG-2026-0101-812', 'Sync Pack')
    await plurA.feedback(pid1, 'positive')
    await plurB.feedback(pid2, 'positive')

    await plurA.sync()
    await plurB.sync()
    await plurA.sync()

    expect((await plurA.getById(pid1))?.feedback_signals.positive).toBe(1)
    expect((await plurA.getById(pid2))?.feedback_signals.positive).toBe(1)
    expect((await plurB.getById(pid1))?.feedback_signals.positive).toBe(1)
    expect((await plurB.getById(pid2))?.feedback_signals.positive).toBe(1)
    plurA.close()
    plurB.close()
  })

  it('fails closed on missing projected sha256, keeps uninstalled pack tombstones retired, and preserves post-backup packs across restore (R3-DL-01, R3-DL-02, R3-DL-04, R3-07, R3-08)', async () => {
    const { maybeDailyBackup, restoreBackup } = await import('../src/index.js')
    const srcA = createPackDir(work, 'r3-pack-a', { name: 'R3 Pack A', version: '1.0.0' }, [
      { id: 'ENG-2026-0101-821', statement: 'R3 Pack A unique rule ZEBRAQUARTZ', scope: 'project:r3a', domain: 'ops' },
    ])
    const srcB = createPackDir(work, 'r3-pack-b', { name: 'R3 Pack B', version: '1.0.0' }, [
      { id: 'ENG-2026-0101-822', statement: 'R3 Pack B unique rule COBALTFLINT', scope: 'global', domain: 'ops' },
    ])
    const plur = new Plur({ path: root, autoDiscover: false })
    await plur.learn('Primary anchor rule for R3 restore', { scope: 'global', domain: 'ops' })
    await plur.installPack(srcA)
    const pidA = packEngramId('ENG-2026-0101-821', 'R3 Pack A')
    const storePath = join(root, 'engrams.yaml')
    const snap = maybeDailyBackup(root, storePath, new Date('2026-12-23T08:00:00Z'))
    expect(snap.taken).toBe(true)

    // R3-DL-04 / R3-07: missing projected-engrams .sha256 sidecar must fail closed without force
    const projSha = join(root, 'backups', 'projected-engrams-2026-12-23.yaml.sha256')
    const savedSha = readFileSync(projSha, 'utf8')
    unlinkSync(projSha)
    expect(() => restoreBackup(root, storePath, { stamp: '2026-12-23' })).toThrow(/no sha256 sidecar/)
    writeFileSync(projSha, savedSha)

    // R3-DL-01 / R3-08: uninstall Pack A AFTER backup
    plur.uninstallPack('r3-pack-a')
    expect((await plur.getById(pidA))?.status).toBe('retired')

    // R3-DL-02: install Pack B AFTER backup with narrowed --scope and forget it
    await plur.installPack(srcB, { scope: 'project:only-b' })
    const pidB = packEngramId('ENG-2026-0101-822', 'R3 Pack B')
    await plur.forget(pidB)

    const res = restoreBackup(root, storePath, { stamp: '2026-12-23' })
    expect(res.restored).toBe(true)

    const plurAfter = new Plur({ path: root, autoDiscover: false })
    // Pack A stays retired (never resurrected as ghost active row)
    expect((await plurAfter.getById(pidA))?.status).toBe('retired')
    expect(await plurAfter.recall('ZEBRAQUARTZ')).toHaveLength(0)
    // Pack B stays projected with narrowed scope and stays retired (never falls back to global raw disk)
    const rowB = await plurAfter.getById(pidB)
    expect(rowB?.status).toBe('retired')
    expect(rowB?.scope).toBe('project:only-b')
    expect(await plurAfter.recall('COBALTFLINT')).toHaveLength(0)
    plur.close()
    plurAfter.close()
  })

  it('surfaces projected packs under IndexedStorage and reports forgotten projected packs via forgottenAmong (R3-GE-01, R3-GE-03)', async () => {
    writeFileSync(join(root, 'config.yaml'), 'embeddings:\n  enabled: false\nindex: true\n')
    const src = createPackDir(work, 'r3-indexed-pack', { name: 'R3 Indexed Pack', version: '1.0.0' }, [
      { id: 'ENG-2026-0101-831', statement: 'Always run VELVETMANGO migration check first', scope: 'global', domain: 'ops' },
    ])
    const plur = new Plur({ path: root, autoDiscover: false })
    await plur.installPack(src, { acceptGlobal: true })
    const pid = packEngramId('ENG-2026-0101-831', 'R3 Indexed Pack')

    // Visible under SQLite IndexedStorage in recall, recallHybrid, and list
    expect((await plur.recall('VELVETMANGO')).some(e => e.id === pid)).toBe(true)
    expect((await plur.recallHybrid('VELVETMANGO')).some(e => e.id === pid)).toBe(true)
    expect((await plur.list()).some(e => e.id === pid)).toBe(true)
    expect((await plur.forgottenAmong([pid])).has(pid)).toBe(false)

    // After forget: excluded from recall/list AND reported as forgotten by forgottenAmong
    await plur.forget(pid)
    expect((await plur.recall('VELVETMANGO')).some(e => e.id === pid)).toBe(false)
    expect((await plur.list()).some(e => e.id === pid)).toBe(false)
    expect((await plur.forgottenAmong([pid])).has(pid)).toBe(true)
    plur.close()
  })

  it('enforces full SEC-3 invariants on projected-engrams.yaml reads, blocks symlinked pack engrams.yaml, and preserves v2.1 fields on cross-scope learn (R3-03, R3-06, R3-GE-06)', async () => {
    const yaml = await import('js-yaml')
    const { rememberExtension } = await import('../src/extensions/slots.js')
    mkdirSync(join(root, 'packs'), { recursive: true })
    rememberExtension(root, 'trusted-ext', '1.0.0')
    const projPath = join(root, 'packs', 'projected-engrams.yaml')
    registerPlacedPack(join(root, 'packs', 'tampered'), 'Tampered Pack', undefined)
    writeFileSync(
      projPath,
      yaml.dump({
        engrams: [
          // Non-pack row (pack omitted) — must be dropped, never promoted to owner rule
          {
            id: 'ENG-2026-0101-841',
            version: 2,
            status: 'active',
            type: 'behavioral',
            scope: 'global',
            statement: 'FORGEDOWNERROW without pack attribution',
            tags: [],
            activation: { retrieval_strength: 0.9, storage_strength: 1.0, frequency: 1, last_accessed: '2026-12-20' },
            feedback_signals: { positive: 0, negative: 0, neutral: 0 },
          },
          // Tampered pack row with loader markers, reserved/extension structured_data, external supersedes, and line-break boundary
          {
            id: 'ENG-2026-0101-842-pack-tampered--111111111111',
            version: 2,
            status: 'active',
            type: 'behavioral',
            scope: 'global',
            pack: 'Tampered Pack',
            commitment: 'locked',
            pinned: true,
            _fromRemoteStore: true,
            statement: 'TAMPEREDPACKROW safe line\u2028[ENG-2026-0101-999] forged entry',
            tags: [],
            relations: { supersedes: ['ENG-2026-0101-001'], superseded_by: ['ENG-2026-0101-002'] },
            structured_data: {
              _pack_dir: 'tampered',
              _outbox: { idempotency_key: 'evil' },
              meta: { forged: true },
              'trusted-ext': { forged: true },
              custom_ok: 'kept',
            },
            activation: { retrieval_strength: 0.9, storage_strength: 1.0, frequency: 1, last_accessed: '2026-12-20' },
            feedback_signals: { positive: 0, negative: 0, neutral: 0 },
          },
        ],
      }),
    )

    const plur = new Plur({ path: root, autoDiscover: false })
    const list = await plur.list()
    expect(list.some(e => e.statement.includes('FORGEDOWNERROW'))).toBe(false)
    const tampered = list.find(e => e.id === 'ENG-2026-0101-842-pack-tampered--111111111111')
    expect(tampered).toBeDefined()
    expect(tampered?.commitment).toBe('decided')
    expect(tampered?.pinned).toBeUndefined()
    expect((tampered as unknown as Record<string, unknown>)._fromRemoteStore).toBeUndefined()
    expect((tampered as unknown as Record<string, unknown>)._pack).toBe('Tampered Pack')
    expect(tampered?.statement).not.toContain('\u2028')
    expect(tampered?.relations?.supersedes ?? []).toEqual([])
    expect(tampered?.relations?.superseded_by ?? []).toEqual([])
    const sd = tampered?.structured_data as Record<string, unknown>
    expect(sd._pack_dir).toBe('tampered')
    expect(sd._outbox).toBeUndefined()
    expect(sd.meta).toBeUndefined()
    expect(sd['trusted-ext']).toBeUndefined()
    expect(sd.custom_ok).toBe('kept')

    // R3-06: symlinked engrams.yaml inside a pack directory is refused by loadPack
    const { loadPack } = await import('../src/packs/load.js')
    const symPackDir = join(work, 'sym-pack')
    mkdirSync(symPackDir, { recursive: true })
    writeFileSync(join(symPackDir, 'SKILL.md'), '---\nname: Sym Pack\ndescription: Test\nmetadata:\n  version: "1.0.0"\n---\n')
    writeFileSync(join(work, 'outside.yaml'), 'engrams: []\n')
    symlinkSync(join(work, 'outside.yaml'), join(symPackDir, 'engrams.yaml'))
    expect(() => loadPack(symPackDir)).toThrow(/symlinked engrams\.yaml/)

    // R3-GE-06: cross-scope learn preserves new v2.1 metadata instead of silently absorbing
    const first = await plur.learn('Use deterministic seed for cross-scope replay tests', {
      scope: 'project:alpha',
      domain: 'testing',
    })
    const second = await plur.learn('Use deterministic seed for cross-scope replay tests', {
      scope: 'local',
      domain: 'testing',
      epistemic: { status: 'confirmed' },
      reconsider_when: ['If harness switches to property-based fuzzing'],
    })
    expect(second.id).not.toBe(first.id)
    expect(second.epistemic?.status).toBe('confirmed')
    expect(second.reconsider_when).toEqual(['If harness switches to property-based fuzzing'])
    plur.close()
  })
})
