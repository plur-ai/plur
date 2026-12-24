/**
 * #2093: a directory under packs/ with no registry row is not loaded. `plur
 * doctor` names each one with the command that installs it through the
 * global-scope check, and says why no pack loads when the registry is unreadable.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { readUnregisteredPacks, unregisteredPackLines } from '../src/commands/doctor.js'

let dir: string | undefined
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = undefined })

function placePack(root: string, name: string, scope: string): void {
  const p = join(root, 'packs', name)
  mkdirSync(p, { recursive: true })
  writeFileSync(join(p, 'SKILL.md'), `---\nname: ${name}\nversion: "1.0.0"\n---\n`)
  writeFileSync(join(p, 'engrams.yaml'), `engrams:\n  - id: ENG-2026-1224-001\n    statement: A rule from ${name}\n    type: behavioral\n    scope: ${scope}\n    status: active\n`)
}

describe('doctor: unregistered pack directories (#2093)', () => {
  it('names each one with the install command; --accept-global only for a pack with global memories', () => {
    dir = mkdtempSync(join(tmpdir(), 'plur-doctor-2093-'))
    placePack(dir, 'global-pack', 'global')
    placePack(dir, 'team-pack', 'project:infra')
    const state = readUnregisteredPacks({ path: dir })
    expect(state.registry_error).toBeUndefined()
    expect(state.dirs.map(d => d.dir)).toEqual(['global-pack', 'team-pack'])
    const text = unregisteredPackLines(state).join('\n')
    expect(text).toContain('global-pack')
    expect(text).toContain('team-pack')
    expect(text).toContain(`plur packs install ${join(dir, 'packs', 'global-pack')}`)
    expect(text).toMatch(/global-pack[\s\S]*--accept-global/)
    expect(text).toContain('not loaded')
  })

  it('is silent when there is nothing unregistered, and reports an unreadable registry', () => {
    dir = mkdtempSync(join(tmpdir(), 'plur-doctor-2093-'))
    expect(unregisteredPackLines(readUnregisteredPacks({ path: dir }))).toEqual([])
    placePack(dir, 'global-pack', 'global')
    writeFileSync(join(dir, 'packs', 'registry.yaml'), 'packs: [unterminated\n')
    const state = readUnregisteredPacks({ path: dir })
    expect(state.registry_error).toMatch(/registry/)
    expect(unregisteredPackLines(state).join('\n')).toMatch(/no pack is loaded/i)
  })
})
