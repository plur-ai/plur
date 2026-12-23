import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import yaml from 'js-yaml'
import { Plur } from '../src/index.js'
import { EngramSchema } from '../src/schemas/engram.js'
import { exportPack } from '../src/packs.js'
import { loadPack } from '../src/packs/load.js'

const REPO_ROOT = resolve(__dirname, '..', '..', '..')

describe('Agent Skills metadata.version (#2016) & pack export options (#1028)', () => {
  let tmp: string
  let storeDir: string
  let plur: Plur

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), 'plur-2016-1028-'))
    storeDir = join(tmp, 'store')
    mkdirSync(storeDir, { recursive: true })
    writeFileSync(join(storeDir, 'config.yaml'), 'index: false\nembeddings:\n  enabled: false\n')
    plur = new Plur({ path: storeDir, autoDiscover: false })
  })

  afterEach(() => {
    plur.close()
    rmSync(tmp, { recursive: true, force: true })
  })

  it('installs a pack with metadata.version only (no top-level version) using that version', async () => {
    const src = join(tmp, 'meta-only-pack')
    mkdirSync(src, { recursive: true })
    writeFileSync(join(src, 'SKILL.md'), [
      '---',
      'name: meta-only-pack',
      'description: Agent Skills conformant pack',
      'license: cc-by-4.0',
      'metadata:',
      '  version: "2.4.1"',
      '---',
      '',
      '# meta-only-pack',
    ].join('\n'))
    writeFileSync(join(src, 'engrams.yaml'), yaml.dump({
      engrams: [EngramSchema.parse({
        id: 'ENG-2026-1220-001',
        statement: 'Keep skill versions inside metadata.version as quoted strings',
        type: 'procedural',
        domain: 'skills',
        scope: 'global',
        status: 'active',
        tags: ['skills'],
      })],
    }))

    const loaded = loadPack(src)
    expect(loaded.manifest.version).toBe('2.4.1')
    expect(loaded.manifest.metadata?.version).toBe('2.4.1')

    const installed = await plur.installPack(src, { acceptGlobal: true })
    expect(installed.name).toBe('meta-only-pack')
    expect(installed.installed).toBe(1)
    const listed = plur.listPacks().find(p => p.name === 'meta-only-pack')
    expect(listed?.manifest?.version).toBe('2.4.1')
  })

  it('continues to load and install packs with legacy top-level version', async () => {
    const src = join(tmp, 'legacy-ver-pack')
    mkdirSync(src, { recursive: true })
    writeFileSync(join(src, 'SKILL.md'), '---\nname: legacy-ver-pack\nversion: "1.3.0"\n---\n')
    writeFileSync(join(src, 'engrams.yaml'), yaml.dump({
      engrams: [EngramSchema.parse({
        id: 'ENG-2026-1220-002',
        statement: 'Legacy top-level version field remains readable',
        type: 'procedural',
        domain: 'skills',
        scope: 'global',
        status: 'active',
        tags: ['legacy'],
      })],
    }))

    const loaded = loadPack(src)
    expect(loaded.manifest.version).toBe('1.3.0')
    await plur.installPack(src, { acceptGlobal: true })
    expect(plur.listPacks().find(p => p.name === 'legacy-ver-pack')?.manifest?.version).toBe('1.3.0')
  })

  it('exportPack writes metadata.version, tags, and metadata.domain without top-level version', async () => {
    const e = await plur.learn('Use explicit semantic versions when publishing knowledge packs', {
      domain: 'ops.packs',
      scope: 'global',
      tags: ['release', 'packs'],
      visibility: 'public',
    })
    const outDir = join(tmp, 'exported-pack')
    const result = exportPack([e], outDir, {
      name: 'ops-pack',
      version: '2.1.0',
      description: 'Operations pack',
      creator: 'test-author',
      license: 'cc-by-4.0',
      domain: 'ops.packs',
      tags: ['release', 'ops'],
    })
    expect(result.engram_count).toBe(1)

    const rawSkill = readFileSync(join(outDir, 'SKILL.md'), 'utf8')
    const fm = yaml.load(/^---\n([\s\S]*?)\n---/.exec(rawSkill)![1]) as Record<string, any>
    expect(fm.version).toBeUndefined()
    expect(fm.metadata.version).toBe('2.1.0')
    expect(fm.metadata.domain).toBe('ops.packs')
    expect(fm.tags).toEqual(['release', 'ops'])

    const loaded = loadPack(outDir)
    expect(loaded.manifest.version).toBe('2.1.0')
    expect(loaded.manifest.tags).toEqual(['release', 'ops'])
    expect(loaded.manifest.metadata?.domain).toBe('ops.packs')
  })

  it('repo skills/*/SKILL.md pass scripts/check-skills.mjs conformance check', () => {
    const out = execFileSync(process.execPath, [join(REPO_ROOT, 'scripts', 'check-skills.mjs')], { encoding: 'utf8' })
    expect(out).toMatch(/conform to Agent Skills specification/)
  })
})
