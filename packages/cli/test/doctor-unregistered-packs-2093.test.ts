/**
 * #2093: a directory under packs/ with no registry row is not loaded. `plur
 * doctor` names each one with the command that installs it through the
 * global-scope check, and says why no pack loads when the registry is unreadable.
 */
import { describe, it, expect, afterEach } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { execFileSync } from 'child_process'
import { createHash } from 'crypto'
import { overallResult, packChecksPass, readUnregisteredPacks, unregisteredPackLines } from '../src/commands/doctor.js'
import { builtCliPath } from './helpers/built-cli.js'

let dir: string | undefined
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = undefined })

const CLI = builtCliPath(join(__dirname, '..'))

/** The integrity file an exported pack carries, so the CLI install does not refuse it for lacking one. */
function seal(packDir: string): void {
  const hash = createHash('sha256')
  for (const f of ['SKILL.md', 'engrams.yaml']) if (existsSync(join(packDir, f))) hash.update(readFileSync(join(packDir, f)))
  writeFileSync(join(packDir, 'INTEGRITY'), `sha256:${hash.digest('hex')}\n`)
}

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

  it('the command doctor suggests for a user: scoped pack installs it through the CLI', () => {
    dir = mkdtempSync(join(tmpdir(), 'plur-doctor-2093-'))
    placePack(dir, 'bob-pack', 'user:bob')
    seal(join(dir, 'packs', 'bob-pack'))
    const [d] = readUnregisteredPacks({ path: dir }).dirs
    expect(d.command).toBe(`plur packs install ${d.path} --accept-global`)
    execFileSync(process.execPath, [CLI, 'packs', 'install', d.path, '--accept-global', '--path', dir, '--json'], {
      encoding: 'utf-8', timeout: 30000, env: { PATH: process.env.PATH ?? '', HOME: dir, PLUR_OFFLINE: '1', PLUR_DISABLE_EMBEDDINGS: '1' },
    })
    expect(readUnregisteredPacks({ path: dir }).dirs).toEqual([])
  }, 60_000)

  it('an unreadable registry fails the overall verdict; an unregistered folder alone does not', () => {
    dir = mkdtempSync(join(tmpdir(), 'plur-doctor-2093-'))
    placePack(dir, 'global-pack', 'global')
    const verdict = (pass: boolean) => overallResult({ staticChecksPass: pass, skipHandshake: true, handshakeOk: false, remoteStores: [] })
    expect(packChecksPass(readUnregisteredPacks({ path: dir }))).toBe(true)
    expect(verdict(packChecksPass(readUnregisteredPacks({ path: dir })))).toBe('unverified')
    writeFileSync(join(dir, 'packs', 'registry.yaml'), 'packs: [unterminated\n')
    expect(packChecksPass(readUnregisteredPacks({ path: dir }))).toBe(false)
    expect(verdict(packChecksPass(readUnregisteredPacks({ path: dir })))).toBe('fail')
  })

  // Review round 2: the printed command runs as printed for a folder with no INTEGRITY file, and --force keeps the scope gate.
  for (const scope of ['global', 'user:alice', 'local', 'project:demo', 'group:acme/eng']) {
    it(`a folder with no integrity file at scope ${scope}: the printed command installs it`, () => {
      dir = mkdtempSync(join(tmpdir(), 'plur-doctor-2093-'))
      placePack(dir, 'bare-pack', scope)
      const [d] = readUnregisteredPacks({ path: dir }).dirs
      expect(d.integrity).toBe('absent')
      const text = unregisteredPackLines({ dirs: [d] }).join('\n')
      expect(text).toMatch(/no integrity file/)
      expect(text).toMatch(/original source/)
      expect(text).toMatch(/only if you trust/)
      expect(d.command.startsWith('plur packs install ')).toBe(true)
      const args = d.command.slice('plur '.length).split(' ')
      expect(args[2]).toBe(d.path)
      execFileSync(process.execPath, [CLI, ...args, '--path', dir, '--json'], {
        encoding: 'utf-8', timeout: 30000, env: { PATH: process.env.PATH ?? '', HOME: dir, PLUR_OFFLINE: '1', PLUR_DISABLE_EMBEDDINGS: '1' },
      })
      expect(readUnregisteredPacks({ path: dir }).dirs).toEqual([])
    }, 60_000)
  }

  it('--force does not open the scope gate: without --accept-global a global pack is still refused', () => {
    dir = mkdtempSync(join(tmpdir(), 'plur-doctor-2093-'))
    placePack(dir, 'bare-pack', 'global')
    const [d] = readUnregisteredPacks({ path: dir }).dirs
    let err = ''
    try {
      execFileSync(process.execPath, [CLI, 'packs', 'install', d.path, '--force', '--path', dir, '--json'], {
        encoding: 'utf-8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH ?? '', HOME: dir, PLUR_OFFLINE: '1', PLUR_DISABLE_EMBEDDINGS: '1' },
      })
    } catch (e: any) { err = `${e.stdout ?? ''}${e.stderr ?? ''}` }
    expect(err).toMatch(/--accept-global/)
    expect(readUnregisteredPacks({ path: dir }).dirs.map(x => x.dir)).toEqual(['bare-pack'])
  }, 60_000)
})

