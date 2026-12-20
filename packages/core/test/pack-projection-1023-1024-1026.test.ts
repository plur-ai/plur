import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  Plur,
  comparePackVersions,
} from '../src/index.js'
import { loadEngrams, packEngramId } from '../src/engrams.js'
import { computePackIntegrity } from '../src/packs.js'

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
})
