/**
 * Who can read a store on a shared computer: what PLUR creates in its own
 * store is the owner's only, and an older store's folder is closed at the
 * next write. A folder shared on purpose, and a store in a repository, keep
 * the access they have.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from 'fs'
import { tmpdir } from 'os'
import { join, relative } from 'path'
import { Plur } from '../src/index.js'
import { sharedOnPurpose } from '../src/store-access.js'

const mode = (p: string) => statSync(p).mode & 0o777

describe.skipIf(process.platform === 'win32')('access to the store on disk', () => {
  let base: string, umask: number
  beforeEach(() => { umask = process.umask(0o022); base = realpathSync(mkdtempSync(join(tmpdir(), 'plur-access-'))) })
  afterEach(() => { process.umask(umask); rmSync(base, { recursive: true, force: true }) })

  async function use(path: string): Promise<Plur> {
    const plur = new Plur({ path, autoDiscover: false })
    const e = await plur.learn('Deploys go out on Tuesday', { scope: 'global', session_id: 's1' })
    plur.capture('Wrote the release notes', { session_id: 's1' })
    plur.recordRecall({ session_id: 's1', ids: [e.id], query: 'deploys' })
    await plur.feedback(e.id, 'positive')
    await plur.recall('deploys')
    await plur.waitForIndex()
    return plur
  }
  /** Every file and folder another account could read by its own mode. A lock's database holds nothing. */
  function open(dir: string, root = dir): string[] {
    return readdirSync(dir, { withFileTypes: true }).filter(d => !d.name.endsWith('.lockdb')).flatMap(d => {
      const p = join(dir, d.name)
      return [...((mode(p) & 0o077) !== 0 ? [relative(root, p)] : []), ...(d.isDirectory() ? open(p, root) : [])]
    })
  }

  it.each([0o022, 0o002])('a new store is 600 files in 700 folders (umask %o)', async mask => {
    process.umask(mask)
    const root = join(base, 'new')
    await use(root)
    expect(mode(root)).toBe(0o700)
    expect(readdirSync(root)).toEqual(expect.arrayContaining(['engrams.yaml', 'episodes.yaml', 'history', 'backups']))
    expect(open(root)).toEqual([])
  })

  it.each(process.getgid?.() === process.getuid?.() ? [0o755, 0o775] : [0o755])('an older store (%o): opening and reading change nothing, the next write closes the folder', async was => {
    const root = join(base, 'old')
    await use(root)
    const file = join(root, 'engrams.yaml')
    chmodSync(file, 0o644); chmodSync(root, was)
    const plur = new Plur({ path: root, autoDiscover: false, readonly: true })
    await plur.list()
    expect(mode(root)).toBe(was)
    await new Plur({ path: root, autoDiscover: false }).learn('Invoices are sent on Friday', { scope: 'global' })
    expect(mode(root)).toBe(0o700)
    expect(mode(file)).toBe(0o644)
  })

  it('a store the user shares keeps its folder, and new files in it stay readable for the others', async () => {
    const root = join(base, 'shared')
    mkdirSync(root)
    chmodSync(root, 0o2775)
    await use(root)
    expect(statSync(root).mode & 0o7777).toBe(0o2775)
    expect(mode(join(root, 'engrams.yaml'))).toBe(0o644)
    expect(mode(join(root, 'history'))).toBe(0o755)
  })

  it('a store inside a repository is left alone; a store that is itself a repository (sync) is not', async () => {
    const project = join(base, 'repo')
    mkdirSync(join(project, '.git'), { recursive: true })
    mkdirSync(join(project, '.plur'))
    await use(join(project, '.plur'))
    expect(mode(join(project, '.plur'))).toBe(0o755)
    expect(mode(join(project, '.plur', 'engrams.yaml'))).toBe(0o644)
    const synced = join(base, 'synced')
    mkdirSync(join(synced, '.git'), { recursive: true })
    await use(synced)
    expect(mode(synced)).toBe(0o700)
  })

  it('what counts as shared: group-writable for a group that is not the user\'s own, setgid, or writable by everyone', () => {
    const at = (m: number, gid = 1000) => sharedOnPurpose({ mode: m, uid: 1000, gid })
    expect([at(0o755), at(0o775), at(0o750, 50)]).toEqual([false, false, false])
    expect([at(0o775, 50), at(0o2775), at(0o2755), at(0o777)]).toEqual([true, true, true, true])
    // The temp folder: writable by everyone, but each keeps their own files.
    expect(at(0o1777, 0)).toBe(false)
  })

  it('a file the owner closed further stays closed', async () => {
    const root = join(base, 'tight')
    await use(root)
    chmodSync(join(root, 'engrams.yaml'), 0o400)
    await new Plur({ path: root, autoDiscover: false }).learn('Invoices are sent on Friday', { scope: 'global' })
    expect(mode(join(root, 'engrams.yaml'))).toBe(0o400)
  })
})
