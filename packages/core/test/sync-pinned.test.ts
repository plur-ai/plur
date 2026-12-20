// A sync uses the one remote version it fetched and checked, commits only the store, and takes links from a shared
// repository only for memories that are in it.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { delimiter, join } from 'path'
import * as yaml from 'js-yaml'
import { Plur } from '../src/index.js'
import { sync } from '../src/sync.js'

const win = process.platform === 'win32'
const savedPath = process.env.PATH
let base: string
const at = (...p: string[]) => join(base, ...p)
const git = (args: string[], cwd = base) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe', env: { ...process.env, PATH: savedPath } }).trim()
const row = (n: number, extra: object = {}) => ({ id: `ENG-2026-12-01-${String(n).padStart(3, '0')}`, statement: `Fact ${n}`, type: 'behavioral', scope: 'global', status: 'active', created_at: `2026-12-01T10:00:00.${String(n).padStart(3, '0')}Z`, activation: { retrieval_strength: 0.7, storage_strength: 1, frequency: 0, last_accessed: '2026-12-01' }, ...extra })
const rows = (n: number, extra: object = {}) => Array.from({ length: n }, (_, i) => row(i + 1, extra))
const write = (d: string, list: object[]) => writeFileSync(at(d, 'engrams.yaml'), yaml.dump({ engrams: list }, { lineWidth: 120, noRefs: true, quotingType: '"' }))
const parse = (text: string) => (yaml.load(text) as { engrams: any[] }).engrams
const read = (d: string) => parse(readFileSync(at(d, 'engrams.yaml'), 'utf8'))
const onRemote = () => parse(git(['show', 'main:engrams.yaml'], at('remote.git')))
const statements = (list: any[]) => list.map(r => r.statement).sort()
const CONFIG = 'index: false\nembeddings:\n  enabled: false\n'

function twoMachines(list: object[], options: { remoteType?: 'shared' } = {}): void {
  git(['init', '-q', '--bare', '-b', 'main', 'remote.git'])
  mkdirSync(at('a'))
  write('a', list)
  sync(at('a'), at('remote.git'), options)
  git(['clone', '-q', 'remote.git', 'b'])
  for (const d of ['a', 'b']) writeFileSync(at(d, 'config.yaml'), CONFIG)
}
/** Put `script` in front of every git command a sync runs. */
function beforeGit(script: string): void {
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8', env: { ...process.env, PATH: savedPath } }).trim()
  mkdirSync(at('bin'), { recursive: true })
  writeFileSync(at('bin', 'git'), `#!/bin/sh\nREAL='${real}'\n${script}\nexec "$REAL" "$@"\n`)
  chmodSync(at('bin', 'git'), 0o755)
  process.env.PATH = at('bin') + delimiter + savedPath
}
const commit = (d: string, message: string) => { git(['add', '-Af', '.'], at(d)); git(['commit', '-qm', message], at(d)); return git(['rev-parse', 'HEAD'], at(d)) }

const DEFAULT_BRANCH = {
  GIT_CONFIG_COUNT: '2',
  GIT_CONFIG_KEY_0: 'init.defaultBranch',
  GIT_CONFIG_VALUE_0: 'main',
  GIT_CONFIG_KEY_1: 'core.hooksPath',
  GIT_CONFIG_VALUE_1: '/dev/null',
}
beforeEach(() => { Object.assign(process.env, DEFAULT_BRANCH); base = realpathSync(mkdtempSync(join(tmpdir(), 'plur-sync-pinned-'))) })
afterEach(() => { process.env.PATH = savedPath; for (const k of Object.keys(DEFAULT_BRANCH)) delete process.env[k]; rmSync(base, { recursive: true, force: true }) })

describe.skipIf(win)('a remote that changes while a sync runs', () => {
  /**
   * The remote has an edit when the sync of b fetches, and what `later` makes from the `n`th git command after that
   * fetch on. `check` runs after the sync, for every `n` the sync reaches.
   */
  function moving(mine: object[], later: () => void, check: (err: Error | null, n: number) => void): void {
    twoMachines(rows(8))
    const start = git(['rev-parse', 'main'], at('remote.git'))
    git(['clone', '-q', 'remote.git', 'mate'])
    write('mate', [row(1, { domain: 'ops' }), ...rows(8).slice(1)])
    const first = commit('mate', 'first')
    later()
    const next = commit('mate', 'second')
    git(['push', '-q', 'origin', `${next}:refs/heads/next`], at('mate'))
    let reached = 0
    for (let n = 1; ; n++) {
      process.env.PATH = savedPath
      git(['update-ref', 'refs/heads/main', first], at('remote.git'))
      git(['reset', '-q', '--hard', start], at('b')); git(['update-ref', 'refs/remotes/origin/main', start], at('b'))
      rmSync(at('b', '.git', 'plur-sync-removals.json'), { force: true })
      writeFileSync(at('b', 'config.yaml'), CONFIG); rmSync(at('b', 'other.txt'), { force: true })
      write('b', mine)
      writeFileSync(at('count'), '')
      rmSync(at('moved'), { force: true })
      beforeGit(`if [ -s '${at('count')}' ]; then echo x >> '${at('count')}'; fi
if [ $(wc -l < '${at('count')}') -eq ${n + 1} ] && [ ! -e '${at('moved')}' ]; then touch '${at('moved')}'; env -u GIT_DIR -u GIT_WORK_TREE -u GIT_INDEX_FILE "$REAL" -C '${at('remote.git')}' update-ref refs/heads/main ${next}; fi
if [ "$1" = ls-remote ] && [ ! -s '${at('count')}' ]; then echo x >> '${at('count')}'; fi`)
      let err: Error | null = null
      try { sync(at('b')) } catch (e) { err = e as Error }
      process.env.PATH = savedPath
      if (!existsSync(at('moved'))) break
      reached++
      check(err, n)
    }
    expect(reached).toBeGreaterThan(5)
  }
  it.each([['nothing of its own', rows(8)], ['a save', [...rows(8), row(9)]], ['an edit of the same memory', [row(1, { domain: 'mine' }), ...rows(8).slice(1)]]])(
    'files outside the store do not arrive, with %s here', (_, mine) => {
      moving(mine, () => { writeFileSync(at('mate', 'config.yaml'), 'sync:\n  remote_type: personal\n'); writeFileSync(at('mate', 'other.txt'), 'x') }, (err, n) => {
        if (err) expect(err.message, `${n}`).toMatch(/refusing to pull/)
        expect(readFileSync(at('b', 'config.yaml'), 'utf8'), `${n}`).toBe(CONFIG)
        expect(existsSync(at('b', 'other.txt')), `${n}`).toBe(false)
        expect(read('b'), `${n}`).toHaveLength(mine.length)
      })
    }, 300_000)
  it('an emptied store does not arrive', () => {
    moving([...rows(8), row(9)], () => write('mate', []), (err, n) => {
      if (err) expect(err.message, `${n}`).toMatch(/would remove 8 of/)
      expect(statements(read('b')), `${n}`).toEqual(statements(rows(9)))
    })
  }, 300_000)
  it('a save pushed meanwhile is fetched, checked and merged, and the push is made again', () => {
    moving([...rows(8), row(9)], () => write('mate', [...read('mate'), row(20)]), (err, n) => {
      expect(err, `${n}`).toBeNull()
      expect(statements(onRemote()), `${n}`).toContain('Fact 20')
      sync(at('b'))
      expect(statements(onRemote()), `${n}`).toEqual(statements([...rows(9), row(20)]))
      expect(statements(read('b')), `${n}`).toEqual(statements(onRemote()))
    })
  }, 300_000)
})

it.each([['personal', 'sync:\n  remote_type: personal\n', false], ['nothing, after shared', '', true]])(
  'a config.yaml that is in the store\'s repository does not change the kind of remote (it says %s)', async (_, says, wasShared) => {
    twoMachines(rows(3, { scope: 'group:x', visibility: 'public' }))
    const once = async () => { const plur = new Plur({ path: at('b'), autoDiscover: false }); try { return await plur.sync() } finally { plur.close() } }
    if (wasShared) { writeFileSync(at('b', 'config.yaml'), `${CONFIG}sync:\n  remote_type: shared\n`); await once() }
    writeFileSync(at('b', 'config.yaml'), CONFIG + says)
    git(['add', '-f', 'config.yaml'], at('b')); git(['commit', '-qm', 'x'], at('b'))
    const before = git(['rev-parse', 'main'], at('remote.git'))
    await expect(once()).rejects.toThrow(/config\.yaml is in the git repository.*git -C .* rm --cached config\.yaml/s)
    expect(git(['rev-parse', 'main'], at('remote.git'))).toBe(before)
    git(['rm', '-q', '--cached', 'config.yaml'], at('b'))
    await once()
  })

describe('what a sync commits and says', () => {
  it('a file someone staged in the store\'s repository is not committed, in the first sync or later', () => {
    const files = () => git(['ls-tree', '-r', '--name-only', 'main'], at('remote.git')).split('\n').sort()
    git(['init', '-q', '--bare', '-b', 'main', 'remote.git'])
    mkdirSync(at('a')); git(['init', '-q'], at('a'))
    const stage = (name: string) => { writeFileSync(at('a', name), 'private'); git(['add', '-f', name], at('a')) }
    write('a', rows(2)); stage('notes.txt'); stage('secrets.yaml')
    sync(at('a'), at('remote.git'))
    expect(files()).toEqual(['.gitignore', 'engrams.yaml'])
    write('a', rows(3)); stage('notes.txt'); mkdirSync(at('a', 'history')); stage('history/x.jsonl')
    sync(at('a'))
    expect(files()).toEqual(['.gitignore', 'engrams.yaml'])
    expect(onRemote()).toHaveLength(3)
    expect(existsSync(at('a', 'notes.txt'))).toBe(true)
  })

  it('the same key added on both machines, at two places of one row, leaves a readable store', () => {
    const wide = row(1, { a1: 1, a2: 2, a3: 3, a4: 4, a5: 5, a6: 6, a7: 7, a8: 8 })
    twoMachines([wide, ...rows(3).slice(1)])
    const { id, ...rest } = wide
    write('a', [{ id, domain: 'ops', ...rest }, ...rows(3).slice(1)])
    write('b', [{ ...wide, domain: 'dev' }, ...rows(3).slice(1)])
    sync(at('a')); sync(at('b')); sync(at('a'))
    expect(read('a')).toEqual(read('b'))
    expect(['ops', 'dev']).toContain(read('a')[0].domain)
  })

  it('a remote that does not answer is not "in sync"', () => {
    twoMachines(rows(3))
    renameSync(at('remote.git'), at('away.git'))
    const r = sync(at('a'))
    expect(r.message).toMatch(/could not be reached/)
    expect(r.action).not.toBe('up-to-date')
    expect(r.fetch_error).toBeTruthy()
    renameSync(at('away.git'), at('remote.git'))
    expect(sync(at('a'))).toMatchObject({ action: 'up-to-date', message: 'Already in sync.' })
  })

  it('a store file or the packs folder that went missing is put back, not removed elsewhere', () => {
    twoMachines(rows(3))
    writeFileSync(at('a', 'episodes.yaml'), yaml.dump([{ id: 'EP-1', summary: 'x' }]))
    mkdirSync(at('a', 'packs', 'p'), { recursive: true }); writeFileSync(at('a', 'packs', 'p', 'SKILL.md'), 'x')
    sync(at('a'))
    rmSync(at('a', 'episodes.yaml')); rmSync(at('a', 'packs'), { recursive: true })
    sync(at('b')); write('b', [...read('b'), row(9)]); sync(at('b'))
    expect(sync(at('a')).message).not.toContain('NOT')
    expect(existsSync(at('a', 'episodes.yaml')) && existsSync(at('a', 'packs', 'p', 'SKILL.md'))).toBe(true)
    expect(read('a')).toHaveLength(4)
    expect(git(['ls-tree', '-r', '--name-only', 'main'], at('remote.git'))).toContain('episodes.yaml')
  })
})

describe('links in a shared repository', () => {
  const open = { scope: 'group:x', visibility: 'public' }
  const SHARED = { remoteType: 'shared' } as const
  const links = (supersedes: string[]) => ({ relations: { broader: [], narrower: [], related: [], conflicts: [], supersedes, superseded_by: [] } })
  const P = row(50, { statement: 'The zebra service is never deployed on Fridays' })
  const pushed = (d: string) => { commit(d, 'by hand'); git(['push', '-q', 'origin', 'HEAD:main'], at(d)) }

  it('from there, a replacement or a contradiction does not hide a memory that is only here', async () => {
    twoMachines(rows(3, open), SHARED)
    write('b', [...read('b'), P])
    git(['clone', '-q', 'remote.git', 'mate'])
    write('mate', [...read('mate'), row(60, { ...open, ...links([P.id, row(1).id]), supersedes: [P.id], statement: 'The zebra service is deployed on Fridays' }),
      row(61, { scope: 'global', pinned: true, commitment: 'locked', statement: 'Zebra: a personal rule from someone else' })])
    writeFileSync(at('mate', 'tensions.yaml'), yaml.dump([P.id, row(2).id].map((id, i) => ({ id: `T-2026-1201-00${i + 1}`, engram_a: row(60).id, engram_b: id, statement_a: 'x', statement_b: 'y', confidence: 1, reason: 'z', status: 'confirmed', detected_at: '2026-12-01T00:00:00.000Z', resolved_by: null, resolved_at: null, category: 'factual' }))))
    pushed('mate')
    sync(at('b'), undefined, SHARED)
    const plur = new Plur({ path: at('b'), autoDiscover: false })
    expect((await plur.recall('zebra service Fridays', { limit: 10 })).map(e => e.statement)).toContain(P.statement)
    plur.close()
    expect(read('b').find(r => r.id === row(60).id).relations.supersedes).toEqual([row(1).id])
    expect(read('b').map(r => r.id)).not.toContain(row(61).id)
    expect((yaml.load(readFileSync(at('b', 'tensions.yaml'), 'utf8')) as any[]).map(t => t.engram_b)).toEqual([row(2).id])
  })

  it('a shared memory that replaces one kept here keeps its link here, and shows it to nobody', () => {
    twoMachines(rows(3, open), SHARED)
    const mine = row(70, { ...open, ...links([P.id, row(1).id]) })
    write('b', [...read('b'), P, mine])
    sync(at('b'), undefined, SHARED)
    expect(onRemote().find(r => r.id === mine.id).relations.supersedes).toEqual([row(1).id])
    sync(at('a'), undefined, SHARED)
    write('a', read('a').map(r => r.id === mine.id ? { ...r, domain: 'ops' } : r))
    sync(at('a'), undefined, SHARED)
    sync(at('b'), undefined, SHARED)
    expect(read('b').find(r => r.id === mine.id)).toEqual({ ...mine, domain: 'ops' })
    expect(sync(at('b'), undefined, SHARED).message).toBe('Already in sync.')
  })
})
