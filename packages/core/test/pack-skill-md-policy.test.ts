import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, existsSync, readFileSync } from 'fs'
import { join, basename } from 'path'
import { tmpdir } from 'os'
import * as crypto from 'crypto'
import { computePackHash, installPack } from '../src/packs.js'
import { loadPack } from '../src/packs/load.js'

/**
 * Require a valid SKILL.md; deprecate manifest.yaml with auto-upgrade — #325.
 *
 * SKILL.md is the canonical pack manifest. manifest.yaml is deprecated: it still
 * loads (with a warning) and installPack auto-upgrades the installed copy to
 * SKILL.md. The legacy v1 §5.5 hash is SHA256(SKILL.md || engrams.yaml) —
 * manifest.yaml never enters it — and computePackChecksum delegates to
 * computePackHash so the two helpers cannot diverge (#316). The v2 value covers
 * manifest.yaml too (pack-integrity-v2.test.ts).
 */
describe('pack SKILL.md policy + manifest.yaml deprecation (#325)', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'plur-skillmd-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  const sha256 = (...parts: string[]) => {
    const h = crypto.createHash('sha256')
    for (const p of parts) h.update(Buffer.from(p))
    return h.digest('hex')
  }
  const skillMd = (name = 'demo', version = '1.0.0') =>
    `---\nname: ${name}\nversion: ${version}\n---\n\n# ${name}\n\nA demo pack.\n`
  const validEngrams = [
    'engrams:',
    '  - id: ENG-0001',
    '    version: 2',
    '    status: active',
    '    type: behavioral',
    '    scope: global',
    '    statement: test engram from pack',
    '    activation: { retrieval_strength: 0.7, storage_strength: 1.0, frequency: 0, last_accessed: "2024-01-01" }',
    '    feedback_signals: { positive: 0, negative: 0, neutral: 0 }',
  ].join('\n') + '\n'

  describe('hashing', () => {
    it('hash covers SKILL.md + engrams.yaml (single implementation)', () => {
      const s = skillMd(); const e = validEngrams
      writeFileSync(join(dir, 'SKILL.md'), s)
      writeFileSync(join(dir, 'engrams.yaml'), e)
      expect(computePackHash(dir)).toBe(sha256(s, e))
    })

    it('manifest.yaml does NOT contribute to the hash', () => {
      writeFileSync(join(dir, 'SKILL.md'), skillMd())
      writeFileSync(join(dir, 'engrams.yaml'), validEngrams)
      const before = computePackHash(dir)
      writeFileSync(join(dir, 'manifest.yaml'), 'name: ignored\nversion: 9\n')
      expect(computePackHash(dir)).toBe(before)
    })
  })

  describe('loadPack manifest validation', () => {
    it('loads a SKILL.md pack', () => {
      writeFileSync(join(dir, 'SKILL.md'), skillMd('my-pack', '2.1.0'))
      writeFileSync(join(dir, 'engrams.yaml'), validEngrams)
      const pack = loadPack(dir)
      expect(pack.manifest.name).toBe('my-pack')
      expect(pack.manifest.version).toBe('2.1.0')
      expect(pack.engrams).toHaveLength(1)
    })

    it('LOADS a manifest.yaml-only pack (deprecated, not rejected)', () => {
      writeFileSync(join(dir, 'manifest.yaml'), 'name: legacy\nversion: 1.0.0\n')
      writeFileSync(join(dir, 'engrams.yaml'), validEngrams)
      expect(() => loadPack(dir)).not.toThrow()
      expect(loadPack(dir).manifest.name).toBe('legacy')
    })

    it('rejects a SKILL.md with no frontmatter (empty manifest)', () => {
      writeFileSync(join(dir, 'SKILL.md'), '# Just a heading, no frontmatter\n')
      writeFileSync(join(dir, 'engrams.yaml'), validEngrams)
      expect(() => loadPack(dir)).toThrow(/frontmatter/i)
    })

    it('rejects a SKILL.md whose frontmatter fails manifest validation (missing version)', () => {
      writeFileSync(join(dir, 'SKILL.md'), '---\nname: incomplete\n---\n\n# incomplete\n')
      writeFileSync(join(dir, 'engrams.yaml'), validEngrams)
      expect(() => loadPack(dir)).toThrow(/failed validation|version/i)
    })

    it('rejects a pack with neither SKILL.md nor manifest.yaml', () => {
      writeFileSync(join(dir, 'engrams.yaml'), validEngrams)
      expect(() => loadPack(dir)).toThrow(/must ship a SKILL\.md/i)
    })
  })

  describe('installPack auto-upgrade', () => {
    it('upgrades a manifest.yaml-only pack to SKILL.md in the installed copy', async () => {
      const source = mkdtempSync(join(tmpdir(), 'plur-src-'))
      const packsDir = join(dir, 'packs')
      try {
        writeFileSync(join(source, 'manifest.yaml'), 'name: legacy-pack\nversion: 1.0.0\n')
        writeFileSync(join(source, 'engrams.yaml'), validEngrams)

        const result = await installPack(packsDir, source, undefined, { acceptGlobal: true })
        expect(result.installed).toBe(1)

        // installPack names the installed dir after the source basename.
        const dest = join(packsDir, basename(source))
        expect(existsSync(join(dest, 'SKILL.md'))).toBe(true)
        expect(existsSync(join(dest, 'manifest.yaml'))).toBe(false)
        // The upgraded SKILL.md re-parses to the same manifest.
        expect(loadPack(dest).manifest.name).toBe('legacy-pack')
        // Integrity recorded (v2) over the upgraded SKILL.md + engrams.yaml;
        // manifest.yaml is gone, so its part is spelled absent. Built here from
        // the §5.5 construction rather than by calling computePackIntegrity on
        // the same directory, which would only compare the function to itself.
        const part = (n: string, b: Buffer) => Buffer.concat([Buffer.from(`${n}\0${b.length}\0`), b])
        const expected = 'sha256:v2:' + crypto.createHash('sha256').update(Buffer.concat([
          part('SKILL.md', readFileSync(join(dest, 'SKILL.md'))),
          Buffer.from('manifest.yaml\0-\0'),
          part('engrams.yaml', readFileSync(join(dest, 'engrams.yaml'))),
        ])).digest('hex')
        expect(result.registry.integrity).toBe(expected)
      } finally {
        rmSync(source, { recursive: true, force: true })
      }
    })
  })
})
