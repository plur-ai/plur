/** One folder-map write: read once, resolve once, revoke first, merge into the entry that was in effect (#1553 #1492 #1426 #1474 #1416). */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import yaml from 'js-yaml'
import { clearFolderTrust, issueFolderNonce, loadFolderMap, readLegacyTrustEntries, removeFolderEntry, resolveFolderPolicy, setFolderEntry, type FolderChange } from '../src/folders.js'

const disk = vi.hoisted(() => ({ full: false }))
vi.mock('../src/atomic-write.js', async original => {
  const real = await original<typeof import('../src/atomic-write.js')>()
  return { ...real, atomicWrite: (...a: Parameters<typeof real.atomicWrite>) => {
    if (disk.full && String(a[0]).endsWith('trust.yaml')) throw new Error('ENOSPC: no space left on device')
    return real.atomicWrite(...a)
  } }
})

let base: string, home: string, root: string, work: string
const opts = { configuredScopes: [] as string[] }
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'plur-map-write-')))
  home = join(base, 'home'); root = join(home, '.plur'); work = join(home, 'work')
  mkdirSync(root, { recursive: true }); mkdirSync(work)
})
afterEach(() => rmSync(base, { recursive: true, force: true }))
const file = () => join(root, 'folders.yaml')
const map = (text: string) => writeFileSync(file(), `version: 1\nfolders:\n${text}`)
const trust = (...paths: string[]) => writeFileSync(join(root, 'trust.yaml'), yaml.dump({ version: 1, trusted: paths }))

/** A change whose `trusted` field runs `effect` when the write reads it for the nth time. */
function during(change: FolderChange, nth: number, effect: () => void): FolderChange {
  let reads = 0
  return Object.defineProperty({ ...change }, 'trusted', {
    enumerable: true, get: () => { if (++reads === nth) effect(); return change.trusted },
  }) as FolderChange
}

describe('a hand edit', () => {
  it('that lands while a write is running survives it', () => {
    map(`  - path: ${work}\n    plur: ask\n`)
    let edits = 0
    setFolderEntry(root, work, during({ mode: 'on' }, 2, () => {
      edits++
      map(`  - path: ${work}\n    plur: ask\n  - path: ${home}/secret   # mine\n    plur: off\n`)
    }), opts)
    expect(edits).toBe(1)
    expect(loadFolderMap(root).folders).toEqual([{ path: work, plur: 'on' }, { path: `${home}/secret`, plur: 'off' }])
    expect(readFileSync(file(), 'utf8')).toContain('# mine')
  })

  it('that adds a key of its own survives a write, on the edited entry and on the others', () => {
    map(`  - path: ${work}\n    plur: ask\n    note: the client's\n  - path: ${home}/b\n    plur: off\n    note: keep\n`)
    setFolderEntry(root, work, { mode: 'on' }, opts)
    expect(yaml.load(readFileSync(file(), 'utf8'))).toEqual({ version: 1, folders: [
      { path: work, plur: 'on', note: 'the client\'s' }, { path: `${home}/b`, plur: 'off', note: 'keep' },
    ] })
  })

  it('keeps comments when an entry starting with trusted: has trusted removed (0.25.1 promise)', () => {
    map(`  # keep this comment\n  - trusted: true\n    path: ${work}   # inline\n    plur: on\n`)
    clearFolderTrust(root, work, home)
    const after = readFileSync(file(), 'utf8')
    expect(after).toContain('# keep this comment')
    expect(after).toContain('# inline')
    expect(loadFolderMap(root).folders).toEqual([{ path: work, plur: 'on' }])
  })
})

it.skipIf(process.platform === 'win32')('a link swapped while a write is running does not move the write to another folder', () => {
  const b = join(home, 'b'); mkdirSync(b)
  const link = join(home, 'link'); symlinkSync(work, link)
  const nonce = issueFolderNonce(root, 's', work, { trusted: true })
  for (const nth of [2, 3, 4, 5]) {
    const swap = () => { unlinkSync(link); symlinkSync(b, link) }
    try { setFolderEntry(root, link, during({ trusted: true }, nth, swap), { ...opts, nonce }) } catch { /* refused is fine */ }
    expect(loadFolderMap(root).folders.map(e => e.path)).not.toContain(b)
    unlinkSync(link); symlinkSync(work, link)
  }
})

describe('a revoked trust', () => {
  it.each([
    ['rm', () => removeFolderEntry(root, work, home)],
    ['untrust', () => clearFolderTrust(root, work, home)],
    ['set --no-trusted', () => setFolderEntry(root, work, { trusted: false }, { ...opts, home })],
  ])('%s leaves the map as it was when trust.yaml cannot be written, and works when run again', (_name, revoke) => {
    map(`  - path: ${work}\n    plur: on\n    trusted: true\n`)
    trust(work)
    const before = readFileSync(file(), 'utf8')
    disk.full = true
    expect(revoke).toThrow(/ENOSPC/)
    disk.full = false
    expect(readFileSync(file(), 'utf8')).toBe(before)
    revoke()
    expect(readLegacyTrustEntries(root)).toEqual([])
    expect(readFileSync(file(), 'utf8')).not.toContain('trusted')
  })

  it('rm clears a line an earlier, interrupted removal left behind', () => {
    map(`  - path: ${home}/other\n    plur: on\n`)
    trust(work, join(home, 'other-trusted'))
    expect(removeFolderEntry(root, work, home)).toBe(true)
    expect(readLegacyTrustEntries(root)).toEqual([join(home, 'other-trusted')])
    expect(removeFolderEntry(root, work, home)).toBe(false)
  })

  it.skipIf(process.platform === 'win32')('a grant that matched only by name and is merged away leaves no line', () => {
    const link = join(home, 'link'); symlinkSync(work, link)
    map(`  - path: ${link}\n    trusted: true\n`)
    trust(link)
    setFolderEntry(root, link, { mode: 'on' }, opts)
    expect(loadFolderMap(root).folders).toEqual([{ path: work, plur: 'on' }])
    expect(readLegacyTrustEntries(root)).toEqual([])
  })
})

describe('a merge keeps the entry that was in effect', () => {
  it('in its place, so a tie with a pattern is not lost', () => {
    const glob = `${work}*`
    map(`  - path: ${work}/\n    trusted: true\n  - path: ${JSON.stringify(glob)}\n    scope: project:glob\n  - path: ${work}\n    scope: project:own\n`)
    expect(resolveFolderPolicy(work, { root, home }).scope).toBe('project:own')
    setFolderEntry(root, work, { trusted: false }, { ...opts, home })
    expect(resolveFolderPolicy(work, { root, home }).scope).toBe('project:own')
  })

  it('a folder beats a pattern of the same length, whatever the order', () => {
    map(`  - path: ${work}\n    scope: project:own\n  - path: ${JSON.stringify(`${work}*`)}\n    scope: project:glob\n`)
    expect(resolveFolderPolicy(work, { root, home }).scope).toBe('project:own')
  })

  it.skipIf(process.platform === 'win32')('under a linked home, ~/work is as specific as its real path', () => {
    const linked = join(base, 'h'); symlinkSync(home, linked)
    map(`  - path: ~/work\n    scope: project:own\n  - path: ${JSON.stringify(`${home}/w*`)}\n    scope: project:glob\n`)
    expect(resolveFolderPolicy(work, { root, home: linked }).scope).toBe('project:own')
  })
})
