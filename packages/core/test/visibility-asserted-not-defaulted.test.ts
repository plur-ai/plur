/**
 * Visibility is asserted, not defaulted.
 *
 * A save that names no visibility stores no `visibility` field; an explicit
 * `private` / `public` / `template` is stored as given. Every rule that used
 * to read the stored default reads `effectiveVisibility()` instead, where an
 * absent field means private — so pack export and shared git sync publish
 * exactly what they published before.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { execSync } from 'child_process'
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import yaml from 'js-yaml'
import { Plur, effectiveVisibility, isStoredPrivate } from '../src/index.js'
import { EngramSchema } from '../src/schemas/engram.js'
import { scanPrivacy } from '../src/packs.js'
import { mergeEngrams } from '../../ext-consolidate/src/index.js'
import { buildProvenanceRecord } from '../src/provenance.js'
import { sync } from '../src/sync.js'
import { isolateGitConfig } from './helpers/git-isolation.js'

const TEAM = 'group:acme/eng'

function rows(dir: string): any[] {
  const file = join(dir, 'engrams.yaml')
  if (!existsSync(file)) return []
  return ((yaml.load(readFileSync(file, 'utf8')) as { engrams?: unknown[] } | null)?.engrams ?? []) as any[]
}

describe('what a save stores', () => {
  let dir: string
  let plur: Plur
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'plur-visibility-stored-'))
    writeFileSync(join(dir, 'config.yaml'), 'index: false\nembeddings:\n  enabled: false\n')
    plur = new Plur({ path: dir, autoDiscover: false })
  })
  afterEach(() => { plur.close(); rmSync(dir, { recursive: true, force: true }) })

  it('a plain team-scope learn stores no visibility field', async () => {
    const e = await plur.learn('Deploys go out on Tuesdays', { scope: TEAM })
    expect(e.visibility).toBeUndefined()
    const row = rows(dir).find(r => r.id === e.id)
    expect(row.scope).toBe(TEAM)
    expect('visibility' in row).toBe(false)
  })

  it('a plain personal learn stores no visibility field either, through learn and learnRouted', async () => {
    const a = await plur.learn('Prefer concise prose')
    const b = await plur.learnRouted('Prefer short commit subjects')
    for (const e of [a, b]) {
      expect(e.visibility).toBeUndefined()
      expect('visibility' in rows(dir).find(r => r.id === e.id)).toBe(false)
    }
  })

  it.each(['private', 'public', 'template'] as const)('an explicit %s is stored as given', async visibility => {
    const e = await plur.learn(`A memory saved as ${visibility}`, { scope: TEAM, visibility })
    expect(e.visibility).toBe(visibility)
    expect(rows(dir).find(r => r.id === e.id).visibility).toBe(visibility)
  })

  it('a row loaded without the field stays without it when the store is rewritten', async () => {
    const e = await plur.learn('A row that is later updated')
    const loaded = await plur.getById(e.id)
    expect(loaded!.visibility).toBeUndefined()
    await plur.updateEngram({ ...loaded!, rationale: 'now with a rationale' })
    const row = rows(dir).find(r => r.id === e.id)
    expect(row.rationale).toBe('now with a rationale')
    expect('visibility' in row).toBe(false)
  })

  it('a row already on disk with visibility: private keeps it (no migration)', async () => {
    const e = await plur.learn('A row from before this version')
    const data = rows(dir)
    data.find(r => r.id === e.id).visibility = 'private'
    writeFileSync(join(dir, 'engrams.yaml'), yaml.dump({ engrams: data }))
    plur.close()
    plur = new Plur({ path: dir, autoDiscover: false })
    expect((await plur.getById(e.id))!.visibility).toBe('private')
    await plur.learn('Another save rewrites the file')
    expect(rows(dir).find(r => r.id === e.id).visibility).toBe('private')
  })
})

describe('effectiveVisibility — the one reader', () => {
  it('reads an absent field as private and a stored value as itself', () => {
    expect(effectiveVisibility({})).toBe('private')
    expect(effectiveVisibility({ visibility: undefined })).toBe('private')
    expect(effectiveVisibility({ visibility: 'private' })).toBe('private')
    expect(effectiveVisibility({ visibility: 'public' })).toBe('public')
    expect(effectiveVisibility({ visibility: 'template' })).toBe('template')
  })

  it('reads anything that is not a known value as private (fail closed)', () => {
    expect(effectiveVisibility({ visibility: 'PUBLIC' })).toBe('private')
    expect(effectiveVisibility({ visibility: 7 })).toBe('private')
    expect(effectiveVisibility(null)).toBe('private')
  })

  it('isStoredPrivate is true only for a stored private, never for an absent field', () => {
    expect(isStoredPrivate({ visibility: 'private' })).toBe(true)
    expect(isStoredPrivate({})).toBe(false)
    expect(isStoredPrivate({ visibility: 'public' })).toBe(false)
    expect(isStoredPrivate(null)).toBe(false)
  })

  it('the schema no longer fills the field in', () => {
    const parsed = EngramSchema.parse({ id: 'ENG-2026-12-06-001', statement: 'x', type: 'behavioral', scope: 'global', status: 'active' })
    expect('visibility' in parsed).toBe(false)
  })
})

describe('rules that read the default keep their answers', () => {
  let dir: string
  let plur: Plur
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'plur-visibility-rules-'))
    writeFileSync(join(dir, 'config.yaml'), 'index: false\nembeddings:\n  enabled: false\n')
    plur = new Plur({ path: dir, autoDiscover: false })
  })
  afterEach(() => { plur.close(); rmSync(dir, { recursive: true, force: true }) })

  it('pack export excludes a memory with no visibility field and one marked private, and includes a public one', async () => {
    const plain = await plur.learn('Plain memory nobody cleared for sharing')
    const priv = await plur.learn('Memory the user marked private', { visibility: 'private' })
    const pub = await plur.learn('Memory the user cleared for sharing', { visibility: 'public' })
    // Precondition: the plain one really has no field, so the exclusion below
    // is the absent-means-private rule and not a stored default.
    expect('visibility' in rows(dir).find(r => r.id === plain.id)).toBe(false)

    const out = join(dir, 'exported')
    const result = plur.exportPack(await plur.list(), out, { name: 'visibility-pack', version: '1.0.0', license: 'cc-by-4.0' })
    expect(result.engram_count).toBe(1)
    const shipped = readFileSync(join(out, 'engrams.yaml'), 'utf8')
    expect(shipped).toContain(pub.statement)
    expect(shipped).not.toContain(plain.statement)
    expect(shipped).not.toContain(priv.statement)
    const flagged = result.privacy.issues.filter(i => i.type === 'private_visibility').map(i => i.engram_id).sort()
    expect(flagged).toEqual([plain.id, priv.id].sort())
  })

  it('the privacy scan flags an engram with no visibility field as private', () => {
    const bare = EngramSchema.parse({ id: 'ENG-2026-12-06-002', statement: 'no field', type: 'behavioral', scope: 'global', status: 'active' })
    expect(scanPrivacy([bare]).issues.map(i => i.type)).toContain('private_visibility')
  })

  it('provenance still counts a team-scope memory with no visibility field as withheld', () => {
    const bare = EngramSchema.parse({
      id: 'ENG-2026-12-06-003', statement: 'team memory', type: 'behavioral', scope: TEAM, status: 'active',
      content_hash: 'a'.repeat(64), provenance: { origin: 'x', license: 'cc-by-4.0' },
    })
    const record: any = buildProvenanceRecord(bare)
    const subject = record['@graph'].find((n: any) => String(n['@id']).startsWith('engram:ENG'))
    expect(subject['engram:maySharePlainly']).toBe(false)
    // The record does not claim a visibility nobody stated.
    expect('engram:visibility' in subject).toBe(false)
  })

  it('a merge of memories with no visibility field stores none; one stored private makes the merge private', () => {
    const base = (id: string, extra: Record<string, unknown> = {}) => EngramSchema.parse({
      id, statement: `statement ${id}`, type: 'behavioral', scope: 'global', status: 'active', ...extra,
    })
    const m = { id: 'ENG-2026-12-06-010', statement: 'merged', now: '2026-12-06T00:00:00.000Z', planId: 'p', clusterId: 'c' }
    const plain = mergeEngrams([base('ENG-2026-12-06-011'), base('ENG-2026-12-06-012')], m)
    expect('visibility' in plain).toBe(false)
    const withPrivate = mergeEngrams([base('ENG-2026-12-06-011'), base('ENG-2026-12-06-012', { visibility: 'private' })], m)
    expect(withPrivate.visibility).toBe('private')
    // Absent is as restrictive as private: a public member does not publish the merge.
    const withPublic = mergeEngrams([base('ENG-2026-12-06-011'), base('ENG-2026-12-06-012', { visibility: 'public' })], m)
    expect(effectiveVisibility(withPublic)).toBe('private')
    const allPublic = mergeEngrams([base('ENG-2026-12-06-011', { visibility: 'public' }), base('ENG-2026-12-06-012', { visibility: 'public' })], m)
    expect(allPublic.visibility).toBe('public')
  })
})

describe('shared git sync publishes what it published before', () => {
  let dir: string
  let bareRemote: string
  isolateGitConfig()

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'plur-visibility-sync-'))
    bareRemote = mkdtempSync(join(tmpdir(), 'plur-visibility-remote-'))
    execSync('git init --bare', { cwd: bareRemote })
    writeFileSync(join(dir, 'engrams.yaml'), [
      'engrams:',
      '  - id: ENG-TEAM-PUBLIC',
      `    scope: "${TEAM}"`,
      '    visibility: public',
      '    statement: team convention cleared for sharing',
      '  - id: ENG-TEAM-NOFIELD',
      `    scope: "${TEAM}"`,
      '    statement: team note with no visibility field',
      '  - id: ENG-TEAM-PRIVATE',
      `    scope: "${TEAM}"`,
      '    visibility: private',
      '    statement: team note marked private',
      '',
    ].join('\n'))
  })
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true })
    rmSync(bareRemote, { recursive: true, force: true })
  })

  it('a shared remote receives the public team memory and withholds the one with no visibility field and the private one', () => {
    sync(dir, bareRemote, { remoteType: 'shared' })
    const committed = execSync('git show HEAD:engrams.yaml', { cwd: dir, encoding: 'utf8' })
    expect(committed).toContain('ENG-TEAM-PUBLIC')
    expect(committed).not.toContain('ENG-TEAM-NOFIELD')
    expect(committed).not.toContain('ENG-TEAM-PRIVATE')
    // The working tree keeps all three.
    const local = readFileSync(join(dir, 'engrams.yaml'), 'utf8')
    for (const id of ['ENG-TEAM-PUBLIC', 'ENG-TEAM-NOFIELD', 'ENG-TEAM-PRIVATE']) expect(local).toContain(id)
  })
})
