// A sync uses the one remote version it fetched and checked, undoes its own unfinished work, and takes links from a
// shared repository only for memories that are in it.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFileSync, spawn, spawnSync } from 'child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, utimesSync, writeFileSync } from 'fs'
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

const DEFAULT_BRANCH = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'init.defaultBranch', GIT_CONFIG_VALUE_0: 'main' }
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
if [ $(wc -l < '${at('count')}') -eq ${n + 1} ] && [ ! -e '${at('moved')}' ]; then touch '${at('moved')}'; "$REAL" -C '${at('remote.git')}' update-ref refs/heads/main ${next}; fi
if [ "$1" = fetch ] && [ ! -s '${at('count')}' ]; then echo x >> '${at('count')}'; fi`)
      let err: Error | null = null
      try { sync(at('b')) } catch (e) { err = e as Error }
      process.env.PATH = savedPath
      if (!existsSync(at('moved'))) break
      reached++
      check(err, n)
    }
    expect(reached).toBeGreaterThan(8)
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

describe.skipIf(win)('a sync that was interrupted', () => {
  /** A sync of b in its own process, killed as it starts its `n`th git command; false when it had fewer. */
  const child = (n: number, signal: string, after: boolean): boolean => {
    rmSync(at('count'), { force: true }); rmSync(at('killed'), { force: true })
    const kill = `touch '${at('killed')}'; kill -${signal} $PPID; exit 1`
    beforeGit(`n=$(cat '${at('count')}' 2>/dev/null || echo 0); n=$((n+1)); echo $n > '${at('count')}'
if [ $n -eq ${n} ]; then ${after ? `"$REAL" "$@" >/dev/null 2>&1; ` : ''}${kill}; fi`)
    const script = at('run.mts')
    writeFileSync(script, `import { Plur } from '${join(__dirname, '..', 'dist', 'index.js')}'\nconst p = new Plur({ path: process.argv[2], autoDiscover: false })\nawait p.sync()\np.close()\n`.replace(/: string/g, ''))
    spawnSync(process.execPath, [script, at('b')], { encoding: 'utf8', env: process.env, cwd: base })
    process.env.PATH = savedPath
    return existsSync(at('killed'))
  }
  // Every third command each, so together every one.
  it.each([['KILL', false, 1], ['KILL', true, 2], ['INT', true, 3]] as const)('%s at a git command (after it ran: %s, from command %i): the next save and sync work, and no memory is lost', async (signal, after, from) => {
    twoMachines(rows(6))
    git(['clone', '-q', 'remote.git', 'mate'])
    const want = new Set(statements(rows(6)))
    let k = 0
    for (let n = from as number; ; n += 3) {
      // Both sides changed the file, and one memory stays on this machine.
      write('mate', [...(git(['pull', '-q'], at('mate')), read('mate')), row(1000 + ++k)]); commit('mate', 'm'); git(['push', '-q'], at('mate'))
      write('b', [...read('b'), row(3000 + k), row(5000 + k, { scope: 'local' })])
      for (const i of [1000, 3000, 5000]) want.add(`Fact ${i + k}`)
      const killed = child(n, signal, after)
      const plur = new Plur({ path: at('b'), autoDiscover: false })
      const said = `Saved after interruption ${k} about topic ${k * 7919}`
      await plur.learn(said, { scope: 'global' })
      want.add(said)
      const result = await plur.sync()
      plur.close()
      expect(result.push_error, `${n}`).toBeUndefined()
      expect(result.message, `${n}`).not.toContain('NOT')
      expect(statements(read('b')), `killed at ${n}`).toEqual([...want].sort())
      expect(statements(onRemote()), `killed at ${n}`).toEqual([...want].filter(s => !/^Fact 5\d\d\d$/.test(s)).sort())
      expect(git(['status', '--porcelain', '--untracked-files=no'], at('b')).replace(/^M?\s*M? engrams\.yaml$/m, '').trim()).toBe('')
      if (!killed) break
    }
    expect(k).toBeGreaterThan(20)
  }, 600_000)

  /** The sync of b in its own process, killed right after the first git command that has `word` among its arguments. */
  const killedAfter = (word: string, remoteType?: 'shared'): void => {
    rmSync(at('killed'), { force: true })
    beforeGit(`case " $* " in *" ${word} "*) "$REAL" "$@" >/dev/null 2>&1; touch '${at('killed')}'; kill -KILL $PPID; exit 1;; esac`)
    writeFileSync(at('run.mjs'), `import { Plur } from '${join(__dirname, '..', 'dist', 'index.js')}'\nawait new Plur({ path: process.argv[2], autoDiscover: false }).sync(undefined, ${JSON.stringify({ remoteType })})\n`)
    spawnSync(process.execPath, [at('run.mjs'), at('b')], { encoding: 'utf8', env: process.env, cwd: base })
    process.env.PATH = savedPath
    expect(existsSync(at('killed'))).toBe(true)
  }
  /** b has a save of its own and one that stays here; the remote has another save. */
  const bothChanged = (): void => {
    twoMachines(rows(6))
    git(['clone', '-q', 'remote.git', 'mate'])
    write('mate', [...read('mate'), row(20)]); commit('mate', 'm'); git(['push', '-q'], at('mate'))
    write('b', [...read('b'), row(30), row(40, { scope: 'local' })])
  }

  it('right after it took over a shared version: what came with it is still checked', () => {
    const open = { scope: 'group:x', visibility: 'public' }
    twoMachines(rows(4, open), { remoteType: 'shared' })
    git(['clone', '-q', 'remote.git', 'mate'])
    write('mate', read('mate').map(r => ({ ...r, readers: { mode: 'named', principals: ['someone'] } }))); commit('mate', 'm'); git(['push', '-q'], at('mate'))
    write('b', [...read('b'), row(40)])
    killedAfter('rebase', 'shared')
    sync(at('b'), undefined, { remoteType: 'shared' })
    expect(read('b')).toEqual([...rows(4, open), row(40)])
    expect(onRemote()).toEqual(rows(4, open))
  })

  it('a repair that fails half-way, then a save: the next sync has everything', async () => {
    bothChanged()
    writeFileSync(at('b', 'episodes.yaml'), yaml.dump([{ id: 'EP-1', summary: 'x' }]))
    killedAfter('merge')
    beforeGit(`case " $* " in *" checkout-index "*episodes.yaml*) exit 1;; esac`)
    const plur = new Plur({ path: at('b'), autoDiscover: false })
    await plur.learn('Saved between two repairs', { scope: 'global' })
    plur.close()
    process.env.PATH = savedPath
    sync(at('b'))
    expect(statements(read('b'))).toEqual([...statements([...rows(6), row(20), row(30), row(40)]), 'Saved between two repairs'].sort())
    expect(yaml.load(readFileSync(at('b', 'episodes.yaml'), 'utf8'))).toHaveLength(1)
  })

  it.skipIf(process.platform !== 'linux')('a git command that outlived it keeps its lock', () => {
    bothChanged()
    killedAfter('merge')
    const lock = at('b', '.git', 'index.lock')
    writeFileSync(lock, ''); utimesSync(lock, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000))
    const alive = spawn('git', ['cat-file', '--batch'], { cwd: at('b'), stdio: ['pipe', 'ignore', 'ignore'] })
    try {
      expect(() => sync(at('b'))).toThrow(/still running/)
      expect(existsSync(lock)).toBe(true)
    } finally { alive.kill('SIGKILL') }
    spawnSync('sleep', ['0.3'])
    sync(at('b'))
    expect(statements(read('b'))).toEqual(statements([...rows(6), row(20), row(30), row(40)]))
  }, 60_000)

  it('work of another program in the repository is not undone: the message names the command', () => {
    twoMachines(rows(3))
    git(['clone', '-q', 'remote.git', 'mate'])
    write('mate', [row(1, { domain: 'a' }), ...rows(3).slice(1)]); commit('mate', 'm'); git(['push', '-q'], at('mate'))
    write('b', [row(1, { domain: 'b' }), ...rows(3).slice(1)]); git(['commit', '-qam', 'mine'], at('b'))
    expect(() => git(['pull', '--rebase', '-q'], at('b'))).toThrow()
    expect(() => sync(at('b'))).toThrow(/git -C .* rebase --abort/)
    git(['rebase', '--abort'], at('b'))
    sync(at('b'))
  })
})

describe('what a sync commits and says', () => {
  it('a file someone staged in the store\'s repository is not committed, in the first sync or later', () => {
    const files = () => git(['ls-tree', '-r', '--name-only', 'main'], at('remote.git')).split('\n').sort()
    git(['init', '-q', '--bare', '-b', 'main', 'remote.git'])
    mkdirSync(at('a')); git(['init', '-q'], at('a'))
    const stage = (name: string) => { writeFileSync(at('a', name), 'private'); git(['add', '-f', name], at('a')) }
    write('a', rows(2)); stage('notes.txt'); stage('secrets.yaml')
    sync(at('a'), at('remote.git'))
    expect(files()).toEqual(['engrams.yaml'])
    write('a', rows(3)); stage('notes.txt'); mkdirSync(at('a', 'history')); stage('history/x.jsonl')
    sync(at('a'))
    expect(files()).toEqual(['engrams.yaml'])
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
