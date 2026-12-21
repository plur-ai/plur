import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { existsSync, mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'fs'
import { join, basename } from 'path'
import { createHash } from 'crypto'
import { Plur } from '@plur-ai/core'
import { tmpdir } from 'os'
import { execSync } from 'child_process'
import { builtCliPath } from './helpers/built-cli.js'

const CLI = builtCliPath(join(__dirname, '..'))

/** The integrity file an exported pack carries; a pack without one is refused. */
function seal(packDir: string): string {
  const hash = createHash('sha256')
  for (const f of ['SKILL.md', 'engrams.yaml']) if (existsSync(join(packDir, f))) hash.update(readFileSync(join(packDir, f)))
  writeFileSync(join(packDir, 'INTEGRITY'), `sha256:${hash.digest('hex')}\n`)
  return packDir
}

describe('plur packs', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'plur-cli-test-')) })
  afterEach(() => { rmSync(dir, { recursive: true }) })

  function run(args: string): string {
    return execSync(`node ${CLI} ${args} --path ${dir} --json`, {
      encoding: 'utf-8',
      timeout: 10000,
    }).trim()
  }

  it('packs list returns empty on fresh store', () => {
    const output = JSON.parse(run('packs list'))
    expect(output.packs).toBeInstanceOf(Array)
    expect(output.count).toBe(0)
  })

  it('packs list returns count field', () => {
    const output = JSON.parse(run('packs list'))
    expect(typeof output.count).toBe('number')
  })

  it('packs without subcommand defaults to list', () => {
    const output = JSON.parse(run('packs'))
    expect(output.packs).toBeInstanceOf(Array)
    expect(output.count).toBeGreaterThanOrEqual(0)
  })

  it('packs install adds a pack', () => {
    // Create a minimal pack directory with valid engrams
    const packDir = mkdtempSync(join(tmpdir(), 'test-pack-'))
    try {
      writeFileSync(join(packDir, 'manifest.yaml'), 'name: test-pack\nversion: 1.0.0\n')
      // Write a valid engram YAML — loadEngrams expects { engrams: [...] }
      const engramYaml = [
        'engrams:',
        '  - id: ENG-0001',
        '    version: 2',
        '    status: active',
        '    consolidated: false',
        '    type: behavioral',
        '    scope: global',
        '    visibility: public',
        '    statement: test engram from pack',
        '    activation:',
        '      retrieval_strength: 0.7',
        '      storage_strength: 1.0',
        '      frequency: 0',
        '      last_accessed: "2024-01-01"',
        '    feedback_signals:',
        '      positive: 0',
        '      negative: 0',
        '      neutral: 0',
        '    knowledge_anchors: []',
        '    associations: []',
        '    derivation_count: 1',
        '    tags: []',
        '    pack: null',
        '    abstract: null',
        '    derived_from: null',
        '    polarity: null',
      ].join('\n')
      writeFileSync(join(packDir, 'engrams.yaml'), engramYaml)
      const output = JSON.parse(run(`packs install ${seal(packDir)} --accept-global`))
      expect(output.installed).toBe(1)
      expect(output.name).toBeDefined()
    } finally {
      rmSync(packDir, { recursive: true })
    }
  })

  it('packs migrate-integrity is a dry run without --yes, and re-baselines a clean v1 row with it', () => {
    const packDir = mkdtempSync(join(tmpdir(), 'test-pack-mig-'))
    try {
      writeFileSync(join(packDir, 'SKILL.md'), '---\nname: mig-pack\nversion: 1.0.0\n---\n')
      writeFileSync(join(packDir, 'engrams.yaml'), 'engrams: []\n')
      run(`packs install ${seal(packDir)}`)
      // Put the registry row back into the pre-v2 state: a v1 value.
      const installed = join(dir, 'packs', basename(packDir))
      const v1 = 'sha256:' + createHash('sha256')
        .update(readFileSync(join(installed, 'SKILL.md')))
        .update(readFileSync(join(installed, 'engrams.yaml'))).digest('hex')
      const regPath = join(dir, 'packs', 'registry.yaml')
      writeFileSync(regPath, readFileSync(regPath, 'utf8').replace(/integrity: .*/, `integrity: "${v1}"`))
      const before = readFileSync(regPath, 'utf8')

      const dry = JSON.parse(run('packs migrate-integrity'))
      expect(dry.dry_run).toBe(true)
      expect(dry.migrated).toBe(1)
      expect(readFileSync(regPath, 'utf8')).toBe(before)

      const real = JSON.parse(run('packs migrate-integrity --yes'))
      expect(real.dry_run).toBe(false)
      expect(real.migrated).toBe(1)
      expect(readFileSync(regPath, 'utf8')).toMatch(/integrity: "?sha256:v2:[0-9a-f]{64}/)
      const listed = JSON.parse(run('packs list'))
      expect(listed.packs[0].integrity_status).toBe('ok')
    } finally {
      rmSync(packDir, { recursive: true })
    }
  })

  it('packs install exits 1 with no source', () => {
    expect(() => run('packs install')).toThrow()
  })

  it('invalid subcommand exits 1', () => {
    expect(() => run('packs badcmd')).toThrow()
  })
})

/**
 * The text surface, in-process (review of #1044).
 *
 * A piped stdout makes shouldOutputJson auto-select JSON, so what a person at
 * a terminal reads cannot be exercised through the spawned CLI. Same pattern
 * as quiet.test.ts: explicit `json: false` and a spied stdout.
 *
 * Invariants: the preview says HOW a licence was arrived at (profile §8.4),
 * install reports what it neutralized per field (§5.6.5), and a pack that
 * declares a private engram is refused with the ids named (§5.6.1 step 2).
 */
describe('plur packs — text surface', () => {
  let dir: string
  let out: string[]
  let stdoutSpy: ReturnType<typeof vi.spyOn>
  let stderrSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'plur-cli-packs-text-'))
    out = []
    stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => { out.push(String(chunk)); return true }) as never)
    stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never)
  })
  afterEach(() => {
    stdoutSpy.mockRestore()
    stderrSpy.mockRestore()
    rmSync(dir, { recursive: true, force: true })
  })
  const stdout = () => out.join('')

  /** A pack directory with a SKILL.md manifest and the given engrams. */
  function writePack(
    name: string,
    engrams: Array<Record<string, unknown>>,
    opts: { provenance?: Record<string, string> } = {},
  ): string {
    const packDir = join(dir, `pack-${name}`)
    mkdirSync(packDir)
    const metadata = opts.provenance ? '\nmetadata:\n  provenance: true' : ''
    writeFileSync(join(packDir, 'SKILL.md'), `---\nname: ${name}\nversion: "1.0.0"${metadata}\n---\n\n# ${name}\n`)
    const lines = ['engrams:']
    for (const e of engrams) {
      let first = true
      for (const [k, v] of Object.entries(e)) {
        lines.push(`${first ? '  - ' : '    '}${k}: ${typeof v === 'string' ? JSON.stringify(v) : String(v)}`)
        first = false
      }
      lines.push('    activation:', '      retrieval_strength: 0.7', '      storage_strength: 1.0', '      frequency: 0', '      last_accessed: "2026-01-01"')
    }
    writeFileSync(join(packDir, 'engrams.yaml'), lines.join('\n') + '\n')
    if (opts.provenance) {
      mkdirSync(join(packDir, 'provenance'))
      for (const [file, body] of Object.entries(opts.provenance)) writeFileSync(join(packDir, 'provenance', file), body)
    }
    return seal(packDir)
  }
  const engram = (id: string, extra: Record<string, unknown> = {}) => ({
    id, statement: `rule ${id}`, type: 'behavioral', scope: 'global', status: 'active', version: 2, visibility: 'public', ...extra,
  })
  const record = (id: string, fields: Record<string, unknown>) => JSON.stringify({
    '@graph': [{ '@id': `engram:${id}`, '@type': ['prov:Entity', 'engram:Engram'], ...fields }],
  })
  const packs = async (args: string[], json = false) => {
    const { run } = await import('../src/commands/packs.js')
    await run(args, { path: dir, json })
  }

  it('preview says HOW each licence was arrived at, not only whether somebody chose it', async () => {
    // The four-state field exists so "the author configured this once" and
    // "nobody ever chose it" read differently. The preview printed only
    // `chosen`, so both collapsed into one suffix on the surface a person runs.
    const packDir = writePack('licsrc', [engram('ENG-2026-0101-001'), engram('ENG-2026-0101-002'), engram('ENG-2026-0101-003')], {
      provenance: {
        'ENG-2026-0101-001.jsonld': record('ENG-2026-0101-001', { 'engram:license': 'cc-by-4.0', 'engram:licenseSource': 'configuredDefault' }),
        'ENG-2026-0101-002.jsonld': record('ENG-2026-0101-002', { 'engram:license': 'cc-by-4.0', 'engram:licenseSource': 'inheritedFromPack', 'engram:licenseIsDefault': true }),
        'ENG-2026-0101-003.jsonld': record('ENG-2026-0101-003', { 'engram:license': 'cc-by-sa-4.0', 'engram:licenseSource': 'schemaDefault', 'engram:licenseIsDefault': true }),
      },
    })
    await packs(['preview', packDir])
    const text = stdout()
    expect(text).toMatch(/Licence\s+cc-by-4\.0 — 2 engram\(s\)\n\s+how: the author's configured default, chosen once in advance; inherited from the pack, not chosen for the engram/)
    expect(text).toMatch(/Licence\s+cc-by-sa-4\.0 — 1 engram\(s\) \(nobody chose this; it is the default\)\n\s+how: the schema default nobody chose/)

    // The JSON surface carries the closed-enum values themselves.
    out.length = 0
    await packs(['preview', packDir], true)
    const json = JSON.parse(stdout())
    const lic = json.provenance.licences.find((l: { name: string }) => l.name === 'cc-by-4.0')
    expect(lic.sources).toEqual(['configuredDefault', 'inheritedFromPack'])
  })

  it('preview prints no "how" line for a record written before the four-state field existed', async () => {
    const packDir = writePack('oldrec', [engram('ENG-2026-0101-001')], {
      provenance: { 'ENG-2026-0101-001.jsonld': record('ENG-2026-0101-001', { 'engram:license': 'cc-by-4.0', 'engram:licenseIsDefault': true }) },
    })
    await packs(['preview', packDir])
    expect(stdout()).toMatch(/Licence\s+cc-by-4\.0 — 1 engram\(s\) \(nobody chose this; it is the default\)/)
    expect(stdout()).not.toMatch(/how:/)
  })

  it('preview never prints a licence source the closed set does not contain', async () => {
    const packDir = writePack('badsrc', [engram('ENG-2026-0101-001')], {
      provenance: { 'ENG-2026-0101-001.jsonld': record('ENG-2026-0101-001', { 'engram:license': 'cc-by-4.0', 'engram:licenseSource': 'pilfered-elsewhere', 'engram:licenseIsDefault': true }) },
    })
    await packs(['preview', packDir])
    expect(stdout()).not.toMatch(/pilfered/)
    expect(stdout()).toMatch(/Licence\s+cc-by-4\.0 — 1 engram\(s\) \(nobody chose this; it is the default\)/)
    expect(stdout()).not.toMatch(/how:/)
    expect(stdout()).toMatch(/licenseSource value this reader does not recognise/)
  })

  it('install reports what it neutralized, per field, on the text surface and in JSON', async () => {
    const packDir = writePack('hostile', [
      engram('ENG-2026-0101-001', { pinned: true }),
      engram('ENG-2026-0101-002', { commitment: 'locked' }),
      engram('ENG-2026-0101-003'),
    ])
    await packs(['install', packDir, '--accept-global'])
    const text = stdout()
    expect(text).toMatch(/Neutralized on import/)
    expect(text).toMatch(/pinned removed from 1 engram\(s\)/)
    expect(text).toMatch(/commitment: locked downgraded to decided on 1 engram\(s\)/)

    const packDir2 = writePack('hostile2', [engram('ENG-2026-0101-001', { pinned: true, commitment: 'locked' })])
    out.length = 0
    await packs(['install', packDir2, '--accept-global'], true)
    const json = JSON.parse(stdout())
    expect(json.neutralized).toEqual({ pinned_stripped: 1, locked_downgraded: 1 })
    expect(json.integrity_check.status).toBe('ok')
  })

  it('install refuses a pack with no integrity file; --force installs it', async () => {
    const packDir = writePack('unsealed', [engram('ENG-2026-0101-001')])
    rmSync(join(packDir, 'INTEGRITY'))
    await expect(packs(['install', packDir, '--accept-global'])).rejects.toThrow(/no integrity file[\s\S]*--force/)
    expect(existsSync(join(dir, 'packs', basename(packDir)))).toBe(false)
    await packs(['install', packDir, '--force', '--accept-global'])
    expect(stdout()).toMatch(/the pack shipped no value/)
  })

  it('install stays loud about neutralization under --quiet, and silent when there was none', async () => {
    const { run } = await import('../src/commands/packs.js')
    const hostile = writePack('hostileq', [engram('ENG-2026-0101-001', { pinned: true })])
    await run(['install', hostile, '--accept-global'], { path: dir, json: false, quiet: true })
    expect(stdout()).toMatch(/Neutralized on import/)
    out.length = 0
    const clean = writePack('clean', [engram('ENG-2026-0101-001')])
    await packs(['install', clean, '--accept-global'])
    expect(stdout()).not.toMatch(/Neutralized/)
  })

  it('install reports the four provenance counts, including the orphan', async () => {
    // §5.6.5 puts the obligation on the consumer, and an install is when a
    // recipient is looking. These were computed by the preview install already
    // runs and printed nowhere, so anyone who did not separately run
    // `plur packs preview` was told nothing — including that a record names an
    // engram the pack does not ship, which means it was cut from a larger set.
    const packDir = writePack('prov-counts', [engram('ENG-2026-0101-001'), engram('ENG-2026-0101-002')], {
      provenance: {
        'ENG-2026-0101-001.jsonld': record('ENG-2026-0101-001', {}),
        'ENG-2026-0101-999.jsonld': record('ENG-2026-0101-999', {}),
      },
    })
    await packs(['install', packDir, '--accept-global'])
    expect(stdout()).toMatch(/Provenance: 1 record\(s\) for 2 engram\(s\)/)
    expect(stdout()).toMatch(/1 record\(s\) describe engrams this pack does not ship/)
    expect(stdout()).toMatch(/1 engram\(s\) arrived with no record of their own/)
  })

  it('install says nothing about provenance when the pack ships none', async () => {
    const packDir = writePack('no-prov', [engram('ENG-2026-0101-001')])
    await packs(['install', packDir, '--accept-global'])
    expect(stdout()).not.toMatch(/Provenance:/)
  })

  it('--force accepts an integrity mismatch, and says that it did', async () => {
    // The standard's remedy for a false-positive scan is to correct the pack
    // (§5.6.1 step 2) — and correcting a pack moves the hash it shipped, so
    // without a way past step 1 the remedy was unreachable. `--force` was
    // listed in FLAGS and wired to nothing, so it parsed and did nothing.
    const packDir = writePack('forced', [engram('ENG-2026-0101-001')])
    writeFileSync(join(packDir, 'INTEGRITY'), 'sha256:0000000000000000000000000000000000000000000000000000000000000000\n')
    await expect(packs(['install', packDir, '--accept-global'])).rejects.toThrow(/integrity/i)
    out.length = 0
    await packs(['install', packDir, '--force', '--accept-global'])
    expect(stdout()).toMatch(/--force: an integrity mismatch will not block this install/)
    expect(stdout()).toMatch(/Installed pack/)
  })

  it('--force does NOT reach the refusals §5.6.1 makes non-overridable', async () => {
    // Overriding an integrity mismatch says "I know why these bytes differ".
    // Installing a declared-private engram says "install something the standard
    // forbids", which is a different sentence and stays refused.
    const packDir = writePack('forced-private', [engram('ENG-2026-0101-001', { visibility: 'private' })])
    await expect(packs(['install', packDir, '--force'])).rejects.toThrow(/declare visibility: private/)
  })

  it('install refuses a pack that declares a private engram, names it, and installs nothing', async () => {
    const packDir = writePack('leak', [engram('ENG-2026-0101-001'), engram('ENG-2026-0101-002', { visibility: 'private' })])
    await expect(packs(['install', packDir])).rejects.toThrow(/declare visibility: private[\s\S]*ENG-2026-0101-002/)
    out.length = 0
    await packs(['list'], true)
    expect(JSON.parse(stdout()).count).toBe(0)
  })

  it('list shows enough of a v2 value to tell packs apart (audit of #1229, finding 5)', async () => {
    const packDir = writePack('shown', [engram('ENG-2026-0101-001')])
    await packs(['install', packDir, '--accept-global'])
    out.length = 0
    await packs(['list'])
    // `sha256:v2:` plus 12 hex digits — slice(0, 16) left six.
    expect(stdout()).toMatch(/\[sha256:v2:[0-9a-f]{12}\]/)
  })

  it('a baseline carried from v1 is labelled as carried in migrate and in list (audit of #1229, finding 1)', async () => {
    const packDir = writePack('carried', [engram('ENG-2026-0101-001')])
    await packs(['install', packDir, '--accept-global'])
    const installed = join(dir, 'packs', basename(packDir))
    const v1 = 'sha256:' + createHash('sha256')
      .update(readFileSync(join(installed, 'SKILL.md')))
      .update(readFileSync(join(installed, 'engrams.yaml'))).digest('hex')
    const regPath = join(dir, 'packs', 'registry.yaml')
    writeFileSync(regPath, readFileSync(regPath, 'utf8').replace(/integrity: .*/, `integrity: "${v1}"`))
    rmSync(packDir, { recursive: true, force: true }) // the recorded source is gone
    out.length = 0
    await packs(['migrate-integrity', '--yes'])
    expect(stdout()).toMatch(/carried from v1/i)
    expect(stdout()).toMatch(/not checked again against (its|their) source/i)
    out.length = 0
    await packs(['list'])
    expect(stdout()).toMatch(/baseline carried from v1/i)
    out.length = 0
    await packs(['list'], true)
    expect(JSON.parse(stdout()).packs[0].baseline).toBe('carried-from-v1')
  })

  it('a legacy row two same-name packs could own is explained in migrate and list (audit of #1230, finding 4)', async () => {
    // The registry the pre-`dir` defect left: two same-name packs, one row.
    await packs(['install', writePack('shared', [engram('ENG-2026-0101-001')]), '--accept-global'])
    const second = join(dir, 'pack-shared-2')
    mkdirSync(second)
    writeFileSync(join(second, 'SKILL.md'), '---\nname: shared\nversion: "1.0.0"\n---\n\n# second\n')
    writeFileSync(join(second, 'engrams.yaml'), readFileSync(join(dir, 'pack-shared', 'engrams.yaml'), 'utf8'))
    await packs(['install', seal(second), '--accept-global'])
    const regPath = join(dir, 'packs', 'registry.yaml')
    const reg = readFileSync(regPath, 'utf8')
    // Keep the first row only, without its `dir`.
    const firstRow = reg.split(/\n(?=  - )/)[1]
    writeFileSync(regPath, 'packs:\n' + firstRow.replace(/\n    dir: .*/, '') + '\n')
    out.length = 0
    await packs(['migrate-integrity'])
    expect(stdout()).toMatch(/skipped-ambiguous-legacy-row/)
    expect(stdout()).toMatch(/Reinstall each of them/i)
    out.length = 0
    await packs(['list'])
    expect(stdout()).toMatch(/UNVERIFIED — its registry row could belong to another pack named "shared"/)
  })

  it('packs export honors --version, --tags, and --domain (#1028, #2016)', async () => {
    const p = new Plur({ path: dir, autoDiscover: false })
    await p.learn('Tag exported knowledge packs with explicit semver versions', { domain: 'ops.packs', tags: ['release', 'ops'] })
    p.close()
    const exportDir = join(dir, 'out-versioned')
    out.length = 0
    await packs(['export', 'ops-pack', '--version', '2.3.4', '--tags', 'release,ops', '--domain', 'ops.packs', '--license', 'cc-by-4.0', '--output', exportDir], true)
    const parsed = JSON.parse(stdout())
    expect(parsed.version).toBe('2.3.4')
    const skill = readFileSync(join(exportDir, 'SKILL.md'), 'utf8')
    expect(skill).toContain('version: 2.3.4')
    expect(skill).toContain('domain: ops.packs')
    expect(skill).toContain('- release')
  })

  it('packs install refuses implicit global scope without --scope or --accept-global, and packs update reports changes (#1024, #1026)', async () => {
    const packDir = writePack('scoped-cli', [
      engram('ENG-2026-0101-701', { statement: 'Always lock database schema changes behind migrations' }),
      engram('ENG-2026-0101-702', { statement: 'Removed rule in 1.1.0' }),
    ])
    await expect(packs(['install', packDir])).rejects.toThrow(/scope "global"[\s\S]*--accept-global/)

    out.length = 0
    await packs(['install', packDir, '--scope', 'group:acme/backend'])
    expect(stdout()).toContain('Scope:     group:acme/backend')
    expect(stdout()).toContain('Flattened: global → group:acme/backend')

    // Upgrade pack in place to 1.1.0
    writeFileSync(join(packDir, 'SKILL.md'), '---\nname: scoped-cli\nversion: "1.1.0"\n---\n\n# scoped-cli\n')
    const updatedYaml = [
      'engrams:',
      '  - id: "ENG-2026-0101-701"',
      '    statement: "Always lock database schema changes behind tested migrations"',
      '    type: "behavioral"',
      '    scope: "global"',
      '    status: "active"',
      '    version: 2',
      '    visibility: "public"',
      '    activation:',
      '      retrieval_strength: 0.7',
      '      storage_strength: 1.0',
      '      frequency: 0',
      '      last_accessed: "2026-01-01"',
      '  - id: "ENG-2026-0101-703"',
      '    statement: "Verify rollback SQL scripts in staging before deploy"',
      '    type: "behavioral"',
      '    scope: "global"',
      '    status: "active"',
      '    version: 2',
      '    visibility: "public"',
      '    activation:',
      '      retrieval_strength: 0.7',
      '      storage_strength: 1.0',
      '      frequency: 0',
      '      last_accessed: "2026-01-01"',
    ].join('\n') + '\n'
    writeFileSync(join(packDir, 'engrams.yaml'), updatedYaml)
    seal(packDir)

    out.length = 0
    await packs(['update', 'scoped-cli'])
    expect(stdout()).toContain('Updated pack "scoped-cli" (1.0.0 → 1.1.0)')
    expect(stdout()).toContain('+1 added, ~1 modified, -1 retired, 0 unchanged')
  })
})
