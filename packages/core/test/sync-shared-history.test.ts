/**
 * Connecting a shared remote to a store whose local git history holds private
 * memories: nothing of that history is pushed. The sync is refused with the
 * one command that pushes a clean history, and that command keeps the old
 * history on this machine. Every object in the remote is read, not only HEAD.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'child_process'
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import yaml from 'js-yaml'
import { sync, SyncSharedHistoryError } from '../src/sync.js'
import { isolateGitConfig } from './helpers/git-isolation.js'

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 1 << 28 }).trim()
const e = (n: number, statement: string, extra: Record<string, unknown> = {}) => ({ id: `ENG-2026-12-06-00${n}`, statement, scope: 'group:acme/eng', status: 'active', visibility: 'public', ...extra })
const PUBLIC = e(1, 'CANARY-PUBLIC use conventional commits')
const PRIVATE = e(2, 'CANARY-PRIVATE my salary talk', { scope: 'global', visibility: 'private' })
const LOCAL = e(3, 'CANARY-LOCAL only here', { scope: 'local' })

describe('a shared remote never receives private history', () => {
  isolateGitConfig()
  let base: string, dir: string, remote: string
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'plur-sharedhist-'))
    dir = join(base, 'store'); remote = join(base, 'remote.git')
    mkdirSync(dir)
    git(base, 'init', '-q', '--bare', remote)
  })
  afterEach(() => rmSync(base, { recursive: true, force: true }))

  const write = (...rows: unknown[]) => writeFileSync(join(dir, 'engrams.yaml'), yaml.dump({ engrams: rows }))
  const episodes = (text: string) => writeFileSync(join(dir, 'episodes.yaml'), yaml.dump([{ id: 'EP-1', summary: text }]))
  /** The content of every object the remote holds, reachable or not. */
  const everything = (): string => git(remote, 'cat-file', '--batch-all-objects', '--batch-check=%(objectname) %(objecttype)')
    .split('\n').filter(l => l.endsWith(' blob')).map(l => git(remote, 'cat-file', 'blob', l.split(' ')[0])).join('\n')

  it('refuses the first connection, then --fresh-history pushes only what may be shared', () => {
    write(PUBLIC, PRIVATE, LOCAL)
    episodes(`CANARY-EPISODE about ${PRIVATE.id}`)
    sync(dir) // local repository, personal: private memories go into its history
    const before = git(dir, 'rev-parse', 'HEAD')
    expect(git(dir, 'show', 'HEAD:engrams.yaml')).toContain('CANARY-PRIVATE')

    let err: unknown
    try { sync(dir, remote, { remoteType: 'shared' }) } catch (x) { err = x }
    expect(err).toBeInstanceOf(SyncSharedHistoryError)
    expect((err as Error).message).toMatch(/plur .*sync .*remote\.git --fresh-history/)
    expect(everything()).toBe('')
    expect(git(dir, 'remote')).toBe('')

    const r = sync(dir, remote, { remoteType: 'shared', freshHistory: true })
    expect(r.message).toContain('plur-history-')
    const all = everything()
    expect(all).toContain('CANARY-PUBLIC')
    expect(all).not.toMatch(/CANARY-(PRIVATE|LOCAL|EPISODE)/)
    // The old history is still here, under its own branch, and the store is untouched.
    const kept = git(dir, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/plur-history-*')
    expect(git(dir, 'merge-base', before, kept)).toBe(before)
    expect(git(dir, 'log', '-p', kept)).toContain('CANARY-PRIVATE')

    // And syncing goes on as usual, without the flag.
    write(PUBLIC, PRIVATE, LOCAL, e(4, 'CANARY-SECOND public tip'))
    sync(dir, undefined, { remoteType: 'shared' })
    expect(everything()).toContain('CANARY-SECOND')
    expect(everything()).not.toMatch(/CANARY-(PRIVATE|LOCAL|EPISODE)/)
  })

  it('looks past HEAD: a private memory removed since is still in the history', () => {
    write(PUBLIC, PRIVATE); sync(dir)
    write(PUBLIC); sync(dir)
    expect(git(dir, 'show', 'HEAD:engrams.yaml')).not.toContain('CANARY-PRIVATE')
    expect(() => sync(dir, remote, { remoteType: 'shared' })).toThrow(SyncSharedHistoryError)
    expect(everything()).toBe('')
  })

  it('a file outside the store in an old commit counts too', () => {
    write(PUBLIC); sync(dir)
    writeFileSync(join(dir, 'config.yaml'), 'note: CANARY-CONFIG\n')
    git(dir, 'add', '-f', 'config.yaml'); git(dir, 'commit', '-qm', 'old client')
    expect(() => sync(dir, remote, { remoteType: 'shared' })).toThrow(SyncSharedHistoryError)
    sync(dir, remote, { remoteType: 'shared', freshHistory: true })
    expect(everything()).toContain('CANARY-PUBLIC')
    expect(everything()).not.toContain('CANARY-CONFIG')
  })

  it('a connected shared remote: private commits made in between are not pushed either', () => {
    write(PUBLIC)
    sync(dir, remote, { remoteType: 'shared' })
    const shared = git(remote, 'rev-parse', 'HEAD')
    // A commit made as if the remote were personal, not pushed.
    write(PUBLIC, PRIVATE)
    git(dir, 'add', '-f', 'engrams.yaml'); git(dir, 'commit', '-qm', 'plur sync')
    expect(() => sync(dir, undefined, { remoteType: 'shared' })).toThrow(SyncSharedHistoryError)
    expect(git(remote, 'rev-parse', 'HEAD')).toBe(shared)
    write(PUBLIC, PRIVATE, e(4, 'CANARY-SECOND public tip'))
    sync(dir, undefined, { remoteType: 'shared', freshHistory: true })
    expect(git(remote, 'merge-base', shared, 'HEAD'), 'built on what the team already has').toBe(shared)
    expect(everything()).toContain('CANARY-SECOND')
    expect(everything()).not.toContain('CANARY-PRIVATE')
  })

  it('a personal remote swapped for a shared one gets none of the old history', () => {
    write(PUBLIC, PRIVATE)
    sync(dir, remote)
    const team = join(base, 'team.git')
    git(base, 'init', '-q', '--bare', team)
    git(dir, 'remote', 'set-url', 'origin', team)
    write(PUBLIC, PRIVATE, e(4, 'CANARY-SECOND public tip'))
    expect(() => sync(dir, undefined, { remoteType: 'shared' })).toThrow(SyncSharedHistoryError)
    expect(git(team, 'for-each-ref')).toBe('')
  })

  for (const [how, now] of [
    ['marked private', [{ ...PUBLIC, id: 'ENG-2026-12-06-005', statement: 'CANARY-WITHDRAWN plan', visibility: 'private' }]],
    ['forgotten', [{ ...PUBLIC, id: 'ENG-2026-12-06-005', statement: 'CANARY-WITHDRAWN plan', status: 'retired' }]],
    ['forgotten and compacted away', []],
    ['reworded', [{ ...PUBLIC, id: 'ENG-2026-12-06-005', statement: 'the plan, without the name' }]],
  ] as Array<[string, unknown[]]>) {
    it(`a memory committed while public, not pushed (offline), then ${how}: its old text is never pushed`, () => {
      write(PUBLIC)
      sync(dir, remote, { remoteType: 'shared' })
      const shared = git(remote, 'rev-parse', 'HEAD')
      renameSync(remote, `${remote}.away`)
      write(PUBLIC, e(5, 'CANARY-WITHDRAWN plan'))
      episodes('CANARY-EPISODE about ENG-2026-12-06-005')
      expect(sync(dir, undefined, { remoteType: 'shared' }).push_error).toBeTruthy()
      expect(git(dir, 'show', 'HEAD:engrams.yaml'), 'precondition: committed here').toContain('CANARY-WITHDRAWN')
      renameSync(`${remote}.away`, remote)

      write(PUBLIC, ...now, e(4, 'CANARY-SECOND public tip'))
      if (how !== 'reworded') episodes('nothing to see')
      const r = sync(dir, undefined, { remoteType: 'shared' })
      expect(everything()).toContain('CANARY-SECOND')
      expect(everything()).not.toContain('CANARY-WITHDRAWN')
      if (how !== 'reworded') expect(everything()).not.toContain('CANARY-EPISODE')
      expect(git(remote, 'merge-base', shared, 'HEAD'), 'built on what the team already has').toBe(shared)
      // Not done silently, and nothing is lost here.
      expect(r.message).toContain('plur-history-')
      expect(git(dir, 'log', '--branches=plur-history-*', '-p')).toContain('CANARY-WITHDRAWN')
      expect(sync(dir, undefined, { remoteType: 'shared' }).message).not.toContain('plur-history-')
    })
  }

  it('ordinary offline work is pushed as it was committed', () => {
    write(PUBLIC)
    sync(dir, remote, { remoteType: 'shared' })
    renameSync(remote, `${remote}.away`)
    write(PUBLIC, e(4, 'CANARY-SECOND public tip')); sync(dir, undefined, { remoteType: 'shared' })
    const offline = git(dir, 'rev-parse', 'HEAD')
    renameSync(`${remote}.away`, remote)
    write({ ...PUBLIC, commitment: 'decided' }, e(4, 'CANARY-SECOND public tip'), e(6, 'third tip'))
    expect(sync(dir, undefined, { remoteType: 'shared' }).message).not.toContain('plur-history-')
    expect(git(remote, 'merge-base', offline, 'HEAD')).toBe(offline)
  })

  it('only the checked branch is pushed, whatever the push settings say', () => {
    write(PUBLIC)
    sync(dir, remote, { remoteType: 'shared' })
    git(dir, 'checkout', '-q', '-b', 'side')
    write(PRIVATE)
    git(dir, 'add', '-f', 'engrams.yaml'); git(dir, 'commit', '-qm', 'x'); git(dir, 'tag', '-a', 'v1', '-m', 'x')
    git(dir, 'checkout', '-q', '-')
    appendFileSync(join(dir, '.git', 'config'), '[push]\n\tfollowTags = true\n[remote "origin"]\n\tpush = refs/heads/*:refs/heads/*\n')
    write(PUBLIC, e(4, 'CANARY-SECOND public tip'))
    sync(dir, undefined, { remoteType: 'shared' })
    expect(everything()).toContain('CANARY-SECOND')
    expect(everything()).not.toContain('CANARY-PRIVATE')
  })

  it('a personal remote still gets the whole history, and clean history needs no flag', () => {
    write(PUBLIC, PRIVATE); sync(dir)
    sync(dir, remote)
    expect(everything()).toContain('CANARY-PRIVATE')
    expect(() => sync(dir, undefined, { freshHistory: true })).toThrow(/only for a shared remote/)
    rmSync(dir, { recursive: true }); mkdirSync(dir); git(base, 'init', '-q', '--bare', `${remote}2`)
    write(PUBLIC); sync(dir)
    expect(sync(dir, `${remote}2`, { remoteType: 'shared' }).action).toBe('synced')
  })
})
