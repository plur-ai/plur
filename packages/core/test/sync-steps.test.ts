// A sync stopped at any of its steps, what an older version left half-done, and repositories whose members set
// different kinds of remote.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFileSync, spawnSync } from 'child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { pathToFileURL } from 'url'
import * as yaml from 'js-yaml'
import { loadEngrams, saveEngrams } from '../src/engrams.js'
import { withLock } from '../src/file-lock.js'
import { Plur } from '../src/index.js'
import { getSyncStatus, repackIfLarge, sync } from '../src/sync.js'

let base: string
const at = (...p: string[]) => join(base, ...p)
const git = (args: string[], cwd = base) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim()
const row = (n: number, extra: object = {}) => ({ id: `ENG-2026-12-01-${String(n).padStart(3, '0')}`, version: 2, statement: `Fact ${n}`, type: 'behavioral', scope: 'global', status: 'active', created_at: `2026-12-01T10:00:00.${String(n).padStart(3, '0')}Z`, activation: { retrieval_strength: 0.7, storage_strength: 1, frequency: 0, last_accessed: '2026-12-01' }, ...extra })
const rows = (n: number, extra: object = {}) => Array.from({ length: n }, (_, i) => row(i + 1, extra))
const dump = (list: object[]) => yaml.dump({ engrams: list }, { lineWidth: 120, noRefs: true, quotingType: '"' })
const write = (d: string, list: object[]) => writeFileSync(at(d, 'engrams.yaml'), dump(list))
const parse = (text: string) => (yaml.load(text) as { engrams: any[] }).engrams
const read = (d: string) => parse(readFileSync(at(d, 'engrams.yaml'), 'utf8'))
const onRemote = () => parse(git(['show', 'main:engrams.yaml'], at('remote.git')))
const statements = (list: any[]) => list.map(r => r.statement).sort()
const CONFIG = 'index: false\nembeddings:\n  enabled: false\n'
const SHARED = { remoteType: 'shared' } as const

function twoMachines(list: object[], options: { remoteType?: 'shared' } = {}): void {
  git(['init', '-q', '--bare', '-b', 'main', 'remote.git'])
  git(['init', '-q', '-b', 'main', 'a'])
  write('a', list)
  sync(at('a'), at('remote.git'), options)
  git(['clone', '-q', 'remote.git', 'b'])
  for (const d of ['a', 'b']) writeFileSync(at(d, 'config.yaml'), CONFIG)
}
beforeEach(() => { base = realpathSync(mkdtempSync(join(tmpdir(), 'plur-sync-steps-'))) })
afterEach(() => { delete process.env.PLUR_SYNC_ACCEPT_REMOVALS; rmSync(base, { recursive: true, force: true }) })

/** Run `code` (with `Plur`) in its own process, which kills itself at its `n`th step: a git command, or a file put in place or removed. False when it had fewer. */
function killedAt(n: number, after: boolean, code: string): boolean {
  writeFileSync(at('steps.mjs'), `
import fs from 'fs'; import cp from 'child_process'; import { syncBuiltinESMExports } from 'module'
let n = 0
const step = (o, name, counts) => { const real = o[name]; o[name] = (...a) => {
  if (!counts(a) || ++n !== ${n}) return real(...a)
  if (${after}) try { real(...a) } catch {}
  fs.writeFileSync(${JSON.stringify(at('killed'))}, name + ' ' + a.flat().slice(0, 4).join(' '))
  process.kill(process.pid, 'SIGKILL'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
} }
const store = a => String(a[a.length > 1 && typeof a[1] === 'string' ? 1 : 0]).startsWith(${JSON.stringify(at('b'))}) && !/\\.lock/.test(String(a[0]))
step(cp, 'execFileSync', a => a[0] === 'git'); step(fs, 'renameSync', store); step(fs, 'rmSync', store)
syncBuiltinESMExports()`)
  rmSync(at('killed'), { force: true })
  writeFileSync(at('run.mjs'), `import { Plur } from ${JSON.stringify(pathToFileURL(join(__dirname, '..', 'dist', 'index.js')).href)}\n${code}`)
  spawnSync(process.execPath, ['--import', pathToFileURL(at('steps.mjs')).href, at('run.mjs')], { encoding: 'utf8', cwd: base, timeout: 60_000 })
  return existsSync(at('killed'))
}

describe('a sync killed at any step', () => {
  // Every second step each, before and after it ran.
  it.each([[false, 1], [true, 1], [false, 2], [true, 2]])('(after the step: %s, from step %i) leaves whole files, and the next save and sync have everything', async (after, from) => {
    twoMachines(rows(6))
    git(['clone', '-q', 'remote.git', 'mate']); writeFileSync(at('mate', 'config.yaml'), CONFIG)
    const want = new Set(statements(rows(6)))
    let k = 0
    for (let n = from as number; ; n += 2) {
      k++
      // The same id on both machines, a memory and an episode that stay here, and an episode about the clashing memory.
      const twin = row(1000 + k)
      write('mate', [...read('mate'), { ...twin, statement: `Mate ${k}`, created_at: `2026-12-02T10:00:00.000Z-${k}` }]); sync(at('mate'))
      write('b', [...read('b'), twin, row(5000 + k, { scope: 'local' })])
      const episodes = existsSync(at('b', 'episodes.yaml')) ? yaml.load(readFileSync(at('b', 'episodes.yaml'), 'utf8')) as object[] : []
      writeFileSync(at('b', 'episodes.yaml'), yaml.dump([...episodes, { id: `EP-${k}`, summary: `about ${twin.id}` }, { id: `EP-L${k}`, summary: `about ${row(5000 + k).id}` }]))
      for (const s of [`Mate ${k}`, `Fact ${1000 + k}`, `Fact ${5000 + k}`]) want.add(s)
      const killed = killedAt(n, after as boolean, `const p = new Plur({ path: ${JSON.stringify(at('b'))}, autoDiscover: false }); await p.ready(); await p.sync(); p.close()`)
      const where = `${n}: ${killed ? readFileSync(at('killed'), 'utf8') : 'not killed'}`
      const left = statements(read('b'))
      for (const s of want) if (!s.startsWith('Mate')) expect(left, where).toContain(s)

      const plur = new Plur({ path: at('b'), autoDiscover: false })
      const said = `Saved after interruption ${k} about topic ${k * 7919}`
      await plur.learn(said, { scope: 'global' })
      want.add(said)
      const result = await plur.sync()
      plur.close()
      expect(result.push_error, where).toBeUndefined()
      expect(statements(read('b')), where).toEqual([...want].sort())
      expect(statements(onRemote()), where).toEqual([...want].filter(s => !/^Fact 5\d\d\d$/.test(s)).sort())
      const mine = read('b').find(r => r.statement === twin.statement)!
      const ep = yaml.load(readFileSync(at('b', 'episodes.yaml'), 'utf8')) as any[]
      expect(ep.filter(e => e.id === `EP-${k}`), where).toEqual([{ id: `EP-${k}`, summary: `about ${mine.id}` }])
      expect(ep.filter(e => e.id === `EP-L${k}`), where).toHaveLength(1)
      if (!killed) break
    }
    expect(k).toBeGreaterThan(8)
  }, 600_000)

  it.each([[false], [true]])('a join (after the step: %s): run again, it has everything', after => {
    twoMachines(rows(6))
    let n = 1
    for (; ; n++) {
      rmSync(at('b'), { recursive: true, force: true }); mkdirSync(at('b')); writeFileSync(at('b', 'config.yaml'), CONFIG)
      write('b', [row(1, { statement: `Mine ${n}${after}`, created_at: '2026-12-03T00:00:00.000Z' }), row(900, { scope: 'local' })])
      const code = `const p = new Plur({ path: ${JSON.stringify(at('b'))}, autoDiscover: false }); await p.ready(); await p.sync(${JSON.stringify(at('remote.git'))}, { join: true }); p.close()`
      const killed = killedAt(n, after, code)
      expect(statements(read('b')), `${n}`).toEqual(expect.arrayContaining([`Mine ${n}${after}`, 'Fact 900']))
      killedAt(0, false, code)
      expect(statements(read('b')), `${n}`).toEqual([...statements(onRemote()), 'Fact 900'].sort())
      expect(statements(onRemote()), `${n}`).toEqual(expect.arrayContaining([`Mine ${n}${after}`, ...statements(rows(6))]))
      expect(git(['for-each-ref', '--format=%(refname)'], at('remote.git'))).toBe('refs/heads/main')
      if (!killed) break
    }
    expect(n).toBeGreaterThan(10)
  }, 600_000)
})

describe('what PLUR 0.24 left half-done', () => {
  const LOCAL = row(40, { scope: 'local' })
  /** b as 0.24 leaves it before `git pull`: its saves committed, what stays here in the recovery file, the work tree without it. */
  function held(): void {
    twoMachines(rows(6))
    git(['clone', '-q', 'remote.git', 'mate'])
    write('mate', [...read('mate'), row(20)]); git(['commit', '-qam', 'plur sync'], at('mate')); git(['push', '-q'], at('mate'))
    write('b', [...rows(6), row(30)]); git(['commit', '-qam', 'plur sync x'], at('b'))
    const file = { file: 'engrams.yaml', saved: dump([...rows(6), row(30), LOCAL]), staged: readFileSync(at('b', 'engrams.yaml'), 'utf8').trim(), held: [LOCAL] }
    writeFileSync(at('b', '.git', 'plur-held.json'), JSON.stringify({ version: 1, files: [file] }))
  }
  const ALL = statements([...rows(6), row(20), row(30), LOCAL])
  const done = () => {
    expect(statements(read('b'))).toEqual(ALL)
    expect(statements(onRemote())).toEqual(ALL.filter(s => s !== LOCAL.statement))
    expect(existsSync(at('b', '.git', 'plur-held.json'))).toBe(false)
    expect(git(['symbolic-ref', '--short', 'HEAD'], at('b'))).toBe('main')
  }
  const conflict = (...how: string[]) => { git(['fetch', '-q'], at('b')); expect(() => git([...how, 'origin/main'], at('b'))).toThrow() }

  it('the records it set aside are read meanwhile, and the next sync puts them back', () => {
    held()
    expect(loadEngrams(at('b', 'engrams.yaml')).map(e => e.statement)).toContain(LOCAL.statement)
    sync(at('b')); done()
  })
  it('a write before that sync keeps them once', () => {
    held()
    saveEngrams(at('b', 'engrams.yaml'), loadEngrams(at('b', 'engrams.yaml')))
    sync(at('b')); done()
  })
  it.each(['rebase', 'merge'])('a %s with conflict markers is ended, and the files are as before it', how => {
    held(); conflict(how)
    sync(at('b')); done()
  })
  it('a file git was still writing is not taken for the store', () => {
    held(); conflict('rebase')
    writeFileSync(at('b', 'engrams.yaml'), dump([...rows(6), row(20)]).slice(0, -90))
    git(['add', '-f', 'engrams.yaml'], at('b'))
    sync(at('b')); done()
  })
  it('something written into a file with markers: refused, and the message names a copy', () => {
    held(); conflict('rebase')
    writeFileSync(at('b', 'engrams.yaml'), readFileSync(at('b', 'engrams.yaml'), 'utf8') + dump([row(77)]).replace('engrams:\n', ''))
    expect(() => sync(at('b'))).toThrow(/git -C .* rebase --abort/)
    expect(() => sync(at('b'))).toThrow(/interrupted-sync-/)
    const copies = readdirSync(at('b', 'backups')).filter(n => n.startsWith('interrupted-sync-'))
    expect(copies).toHaveLength(1)
    for (const f of [at('b'), at('b', 'backups', copies[0])]) expect(readFileSync(join(f, 'engrams.yaml'), 'utf8')).toContain('Fact 77')
  })
  it('something saved since is kept, with what each side had', () => {
    held(); conflict('rebase')
    // As git left the files for a person who took the remote's side; 77 has the id of a memory that is not in them.
    const other = row(30, { statement: 'Fact 77', created_at: '2026-12-04T00:00:00.000Z' })
    const list = [...rows(6), { ...row(20), status: 'retired' }, other]
    write('b', list.slice(0, 7)); git(['add', '-f', 'engrams.yaml'], at('b'))
    // 0.24 goes on committing, on no branch.
    write('b', list); git(['commit', '-qam', 'plur sync y'], at('b'))
    sync(at('b'))
    expect(statements(read('b'))).toEqual([...ALL, 'Fact 77'].sort())
    expect(read('b').find(r => r.statement === 'Fact 20').status).toBe('retired')
    expect(statements(onRemote())).toEqual([...ALL, 'Fact 77'].filter(s => s !== LOCAL.statement).sort())
    expect(new Set(read('b').map(r => r.id)).size).toBe(read('b').length)
    expect(git(['symbolic-ref', '--short', 'HEAD'], at('b'))).toBe('main')
  })
  it('on no branch: the command it names keeps the files', () => {
    twoMachines(rows(3))
    git(['checkout', '-q', '--detach'], at('b')); write('b', rows(5)); git(['commit', '-qam', 'plur sync y'], at('b'))
    let said = ''
    try { sync(at('b')) } catch (err) { said = (err as Error).message }
    execFileSync('git', /git -C \S+ (symbolic-ref HEAD refs\/heads\/main)$/m.exec(said)![1].split(' '), { cwd: at('b') })
    sync(at('b'))
    expect(read('b')).toHaveLength(5)
    expect(onRemote()).toHaveLength(5)
  })
})

it('an unreadable store on the remote is refused, not taken over', () => {
  twoMachines(rows(3))
  for (const bad of ['engrams: [\n', yaml.dump(rows(3)), '']) {
    writeFileSync(at('b', 'engrams.yaml'), bad); git(['commit', '-qam', 'bad'], at('b')); git(['push', '-q'], at('b'))
    expect(() => sync(at('a'))).toThrow(/refusing to pull: engrams\.yaml on the remote cannot be read/)
    expect(read('a')).toHaveLength(3)
  }
  write('b', rows(4)); git(['commit', '-qam', 'good'], at('b')); git(['push', '-q'], at('b'))
  sync(at('a'))
  expect(read('a')).toHaveLength(4)
})

it('one member\'s remote type is personal, the other\'s shared: nobody\'s memories are removed or taken over', () => {
  const open = { scope: 'group:x', visibility: 'public' }
  twoMachines(rows(60, open))
  const ann = Array.from({ length: 8 }, (_, i) => row(200 + i))
  write('a', [...read('a'), ...ann, row(210, { scope: 'group:x', visibility: 'private' })]); sync(at('a'))
  write('b', [...read('b'), row(300, open), row(301)])
  for (let i = 0; i < 2; i++) { sync(at('b'), undefined, SHARED); sync(at('a')) }
  expect(statements(read('a'))).toEqual(statements([...rows(60), ...ann, row(210), row(300)]))
  expect(statements(read('b'))).toEqual(statements([...rows(60), row(210), row(300), row(301)]))
  expect(read('a').find(r => r.id === row(210).id).visibility).toBe('private')
  expect(sync(at('b'), undefined, SHARED).message).toBe('Already in sync.')
  expect(sync(at('a')).message).toBe('Already in sync.')
})

it('in a shared repository, a contradiction whose other memory is gone does not wait for the next one with its id', () => {
  const open = { scope: 'group:x', visibility: 'public' }
  twoMachines(rows(3, open), SHARED)
  const tension = { id: 'T-2026-1201-001', engram_a: row(1).id, engram_b: row(50).id, statement_a: 'x', statement_b: 'y', confidence: 1, reason: 'z', status: 'confirmed', detected_at: '2026-12-01T00:00:00.000Z', resolved_by: null, resolved_at: null, category: 'factual' }
  const push = () => { git(['add', '-Af', 'engrams.yaml', 'tensions.yaml'], at('a')); git(['commit', '-qm', 'x'], at('a')); git(['push', '-q'], at('a')) }
  writeFileSync(at('a', 'tensions.yaml'), yaml.dump([tension])); write('a', [...rows(3, open), row(50, open)]); git(['config', 'push.default', 'current'], at('a')); push()
  sync(at('b'), undefined, SHARED)
  write('a', rows(3, open)); push()
  sync(at('b'), undefined, SHARED)
  expect(yaml.load(readFileSync(at('b', 'tensions.yaml'), 'utf8'))).toEqual([])
})

it('a ref lock a killed git left does not stop the next syncs', () => {
  twoMachines(rows(3))
  for (const f of ['refs/heads/main.lock', 'refs/remotes/origin/main.lock', 'index.lock']) writeFileSync(at('a', '.git', f), '')
  write('a', rows(4)); sync(at('a'))
  write('b', [...rows(3), row(9)]); sync(at('b'))
  sync(at('a'))
  expect(statements(read('a'))).toEqual(statements([...rows(4), row(9)]))
  for (const f of ['refs/heads/main.lock', 'refs/remotes/origin/main.lock', 'index.lock']) utimesSync(at('a', '.git', f), 1, 1)
  sync(at('a'))
  expect(git(['rev-parse', 'HEAD'], at('a'))).toBe(git(['rev-parse', 'main'], at('remote.git')))
})

it('a reference that came with a memory is not turned to a local one that has the same id', () => {
  const related = (id: string) => ({ relations: { related: [id] } })
  // Everybody has row 1, which names a memory only its author had: row 70.
  twoMachines([row(1, related(row(70).id)), row(2)])
  write('a', [...read('a'), row(70)]); sync(at('a'))
  write('b', [...read('b'), row(70, { statement: 'Another one', created_at: '2026-12-05T00:00:00.000Z' }), row(80, related(row(70).id))]); sync(at('b'))
  const other = read('b').find(r => r.statement === 'Another one').id
  expect(other).not.toBe(row(70).id)
  expect(read('b').find(r => r.id === row(1).id).relations.related).toEqual([row(70).id])
  expect(read('b').find(r => r.id === row(80).id).relations.related).toEqual([other])
})

it.each(['packs', 'packs/p/engrams.yaml'])('waits for the program that is writing %s', name => {
  twoMachines(rows(2))
  const put = (dir: string, text: string) => {
    mkdirSync(at(dir, 'packs', 'p'), { recursive: true })
    writeFileSync(at(dir, 'packs/p/engrams.yaml'), text)
  }
  put('a', 'engrams: []\n'); sync(at('a')); sync(at('b'))
  put('a', 'engrams: [] # 2\n'); sync(at('a'))
  // Held by this process: refused at once, where another process is waited for.
  expect(() => withLock(at('b', name), () => sync(at('b')))).toThrow(/already holds it/)
  expect(readFileSync(at('b', 'packs/p/engrams.yaml'), 'utf8')).not.toContain('# 2')
  sync(at('b'))
  expect(readFileSync(at('b', 'packs/p/engrams.yaml'), 'utf8')).toContain('# 2')
})

it('a removal that was planned and did not happen does not count', () => {
  twoMachines(rows(8))
  // The pull would remove two; the push, four more: refused.
  write('b', rows(8).slice(2)); git(['commit', '-qam', 'x'], at('b')); git(['push', '-q'], at('b'))
  write('a', rows(8).slice(0, 4))
  expect(() => sync(at('a'))).toThrow(/the push would remove/)
  // Both put right.
  write('b', rows(8)); git(['commit', '-qam', 'x'], at('b')); git(['push', '-q'], at('b'))
  write('a', rows(8)); sync(at('a'))
  write('a', rows(8).slice(0, 6)); sync(at('a'))
  expect(onRemote()).toHaveLength(6)
})

it('only the rows of engrams.yaml go to a shared remote, not another key beside them', () => {
  const open = { scope: 'group:x', visibility: 'public' }
  twoMachines(rows(2, open), SHARED)
  writeFileSync(at('b', 'engrams.yaml'), `note: mine\n${dump(rows(3, open))}`)
  sync(at('b'), undefined, SHARED)
  expect(git(['show', 'main:engrams.yaml'], at('remote.git'))).not.toContain('mine')
  expect(onRemote()).toHaveLength(3)
  expect(readFileSync(at('b', 'engrams.yaml'), 'utf8')).toContain('note: mine')
})

it('a contradiction record deleted here stays in a shared repository, and stays away here', () => {
  twoMachines(rows(2, { scope: 'group:x', visibility: 'public' }), SHARED)
  const tension = (n: number) => ({ id: `T-${n}`, engram_a: row(1).id, engram_b: row(2).id, n })
  const tensions = (d: string) => yaml.load(readFileSync(at(d, 'candidates.yaml'), 'utf8'))
  writeFileSync(at('a', 'candidates.yaml'), yaml.dump([tension(1), tension(2)]))
  sync(at('a'), undefined, SHARED); sync(at('b'), undefined, SHARED)
  writeFileSync(at('b', 'candidates.yaml'), yaml.dump([tension(1)]))
  for (const d of ['b', 'a', 'b']) sync(at(d), undefined, SHARED)
  expect(tensions('b')).toHaveLength(1)
  expect(tensions('a')).toHaveLength(2)
})

describe('session notes (episodes.yaml) and a shared repository', () => {
  const open = { scope: 'group:x', visibility: 'public' }
  const notes = (d: string, ...ids: string[]) => writeFileSync(at(d, 'episodes.yaml'), yaml.dump(ids.map(id => ({ id, summary: `note ${id}` }))))
  const ids = (text: string) => (yaml.load(text) as any[]).map(e => e.id).sort()
  const here = (d: string) => ids(readFileSync(at(d, 'episodes.yaml'), 'utf8'))
  const there = () => ids(git(['show', 'main:episodes.yaml'], at('remote.git')))
  const share = (d: string, more = {}) => sync(at(d), undefined, { ...SHARED, ...more })

  it('a note that names no memory does not go there', () => {
    twoMachines(rows(2, open), SHARED)
    notes('a', 'EP-1')
    expect(share('a').warning).toBeUndefined()
    write('a', rows(3, open)); share('a')
    expect(onRemote()).toHaveLength(3)
    expect(git(['ls-tree', '-r', '--name-only', 'main'], at('remote.git'))).not.toContain('episodes.yaml')
    expect(here('a')).toEqual(['EP-1'])
  })

  it('a note about memories the repository has goes there; a session summary, or one that also names another memory, does not', () => {
    twoMachines([...rows(2, open), row(3)], SHARED)
    write('a', [...rows(2, open), row(3)])
    const note = (id: string, more: object = {}) => ({ id, summary: `applied ${row(1).id}`, ...more })
    const list = [note('EP-1'), note('EP-2', { summary: `${row(1).id} and ${row(3).id}` }), note('EP-3', { session_id: 's' }), note('EP-4', { channel: 'mcp' }), note('EP-5', { agent: 'openclaw' }), note('EP-6', { summary: 'Worked on my paperwork' })]
    writeFileSync(at('a', 'episodes.yaml'), yaml.dump(list))
    expect(share('a').notice).toBeUndefined()
    share('b')
    expect(there()).toEqual(['EP-1'])
    expect(here('b')).toEqual(['EP-1'])
    expect(share('a', { removeNotes: true }).files_changed).toBe(0)
    expect(here('a')).toHaveLength(6)
  })

  it('those an older version sent stay until their author takes them out; the author keeps them', () => {
    twoMachines(rows(2, open), SHARED)
    for (const [d, who] of [['a', 'ann'], ['b', 'bob']]) git(['config', 'user.email', `${who}@x`], at(d))
    const old = (d: string) => { git(['add', '-f', 'episodes.yaml'], at(d)); git(['commit', '-qm', 'plur sync'], at(d)); git(['push', '-q', 'origin', 'HEAD:main'], at(d)) }
    notes('a', 'EP-A1', 'EP-A2'); old('a')
    git(['pull', '-q'], at('b')); notes('b', 'EP-A1', 'EP-A2', 'EP-B'); old('b')
    git(['clone', '-q', 'remote.git', 'a2']); git(['config', 'user.email', 'ann@x'], at('a2'))

    expect(share('b').notice).toMatch(/3 other session note\(s\).*plur sync --remove-notes/s)
    expect(share('b').notice).toBeUndefined()
    notes('b', 'EP-B', 'EP-A1', 'EP-NEW'); share('b')
    expect(there()).toEqual(['EP-A1', 'EP-A2', 'EP-B'])
    share('a')
    expect(here('a')).toEqual(['EP-A1', 'EP-A2'])

    share('a', { removeNotes: true })
    expect(there()).toEqual(['EP-B'])
    expect(here('a')).toEqual(['EP-A1', 'EP-A2'])
    share('b'); share('a2')
    expect(here('b')).toEqual(['EP-B', 'EP-NEW'])
    expect(here('a2')).toEqual(['EP-A1', 'EP-A2', 'EP-B'])
    expect(there()).toEqual(['EP-B'])
  })
})

it.each([['forgotten', (r: object) => ({ ...r, status: 'retired' })], ['kept', (r: object) => r], ['gone', () => null], ['made local', (r: object) => ({ ...r, scope: 'local' })]])('a memory that is %s here does not take away another that got its id', (how, change) => {
  for (const options of [SHARED, {}]) {
    rmSync(base, { recursive: true, force: true }); mkdirSync(base)
    twoMachines(rows(40, { scope: 'group:x', visibility: 'public' }), options)
    const list = read('b')
    // The other machine forgot memory 40 too; the next one saved there got its id.
    const next = { ...list[39], statement: 'A new one', created_at: '2026-12-04T00:00:00.000Z' }
    write('a', list.slice(0, 39)); git(['commit', '-qam', `x\n\nplur-removed: ${next.id}`], at('a'))
    write('a', [...list.slice(0, 39), next]); git(['commit', '-qam', 'x'], at('a')); git(['push', '-q', 'origin', 'HEAD:main'], at('a'))
    write('b', [...list.slice(0, 39), change(list[39])].filter(r => r !== null))
    sync(at('b'), undefined, options); sync(at('a'), undefined, options)
    for (const l of [read('a'), read('b'), onRemote()]) expect(statements(l).filter(s => s === 'A new one'), how).toHaveLength(1)
    // On a shared remote a memory nobody here wrote goes when it leaves the repository.
    if (how === 'made local' && options !== SHARED) expect(statements(read('b'))).toContain('Fact 40')
  }
})

describe('the repository is the one in the store folder', () => {
  /** A project with a remote; its content is checked after each test. */
  const project = (dir: string): void => {
    git(['init', '-q', '--bare', '-b', 'main', 'project.git']); git(['init', '-q', '-b', 'main', dir])
    writeFileSync(at(dir, 'code.txt'), 'code'); git(['add', 'code.txt'], at(dir)); git(['commit', '-qm', 'one'], at(dir))
    git(['remote', 'add', 'origin', at('project.git')], at(dir)); git(['push', '-qu', 'origin', 'main'], at(dir))
  }
  const untouched = (dir: string) => {
    for (const d of [dir, 'project.git']) expect(git(['log', '--format=%s', '--name-only', 'main'], at(d)).split(/\s+/)).toEqual(['one', 'code.txt'])
  }
  it('also when git named another one to the program that runs PLUR', async () => {
    twoMachines(rows(2)); project('p')
    const set = { GIT_DIR: at('p', '.git'), GIT_WORK_TREE: at('p'), GIT_INDEX_FILE: at('p', '.git', 'index'), GIT_COMMON_DIR: at('p', '.git'), GIT_OBJECT_DIRECTORY: at('p', '.git', 'objects'), GIT_CONFIG_PARAMETERS: `'remote.origin.url'='${at('project.git')}'` }
    mkdirSync(at('c')); writeFileSync(at('c', 'config.yaml'), CONFIG); write('c', [row(50)])
    write('b', rows(3))
    Object.assign(process.env, set)
    try {
      sync(at('b'))
      expect(getSyncStatus(at('b')).remote).toBe(at('remote.git'))
      const plur = new Plur({ path: at('c'), autoDiscover: false })
      await plur.sync(at('remote.git'), { join: true }); plur.close()
      repackIfLarge(at('b'), 0)
    } finally { for (const k of Object.keys(set)) delete process.env[k] }
    untouched('p')
    expect(onRemote()).toHaveLength(4)
  })
  it('a git init that was stopped, in a folder under git: it is finished, and the folder above left alone', () => {
    project('home'); git(['init', '-q', '--bare', '-b', 'main', 'remote.git'])
    mkdirSync(at('home', 'store', '.git', 'refs'), { recursive: true }); writeFileSync(at('home', 'store', '.git', 'description'), 'x')
    write('home/store', rows(2))
    expect(getSyncStatus(at('home', 'store')).remote).toBeNull()
    sync(at('home', 'store'), at('remote.git'))
    untouched('home')
    expect(read('home/store')).toHaveLength(2)
    expect(git(['for-each-ref', '--format=%(refname)'], at('remote.git'))).not.toBe('')
  })
  it.each([
    ['a repository that lost a part', () => rmSync(at('b', '.git', 'HEAD'))],
    ['a link to another', () => { rmSync(at('b', '.git'), { recursive: true }); writeFileSync(at('b', '.git'), `gitdir: ${at('p', '.git')}\n`) }],
    ['one that keeps its files elsewhere', () => git(['config', 'core.worktree', at('p')], at('b'))],
    ['a part of another', () => writeFileSync(at('b', '.git', 'commondir'), at('p', '.git'))],
  ])('%s is refused', async (_, change) => {
    twoMachines(rows(2)); project('p')
    change(); write('b', rows(3))
    expect(() => sync(at('b'))).toThrow(/refusing to sync: .*\.git/)
    const plur = new Plur({ path: at('b'), autoDiscover: false })
    await expect(plur.sync()).rejects.toThrow(/refusing to sync: .*\.git/)
    plur.close()
    expect(getSyncStatus(at('b')).remote).toBeNull()
    untouched('p')
    expect(read('b')).toHaveLength(3)
  })
})

it.skipIf(process.platform === 'win32')('a join whose push arrived and whose answer did not: joining again has everything once', () => {
  twoMachines(rows(6))
  mkdirSync(at('c')); writeFileSync(at('c', 'config.yaml'), CONFIG)
  write('c', [row(1, { statement: 'Mine', created_at: '2026-12-03T00:00:00.000Z' }), row(900, { scope: 'local' })])
  mkdirSync(at('bin'))
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
  writeFileSync(at('bin', 'git'), `#!/bin/sh\n"${real}" "$@"; r=$?\nif [ "$1" = push ]; then exit 1; fi\nexit $r\n`, { mode: 0o755 })
  const path = process.env.PATH
  process.env.PATH = `${at('bin')}:${path}`
  try { sync(at('c'), at('remote.git'), { join: true }) } catch { /* reported as failed */ } finally { process.env.PATH = path }
  if (!existsSync(at('c', '.git'))) sync(at('c'), at('remote.git'), { join: true })
  sync(at('c'))
  expect(statements(read('c'))).toEqual([...statements(rows(6)), 'Fact 900', 'Mine'].sort())
  expect(statements(onRemote())).toEqual([...statements(rows(6)), 'Mine'].sort())
})

it('leaves no file of its own behind, and the index of the repository as git expects it', () => {
  twoMachines(rows(3))
  write('a', rows(4)); sync(at('a'))
  expect(readdirSync(at('a', '.git')).filter(f => f.startsWith('plur-sync-index'))).toEqual([])
  expect(git(['status', '--porcelain', '--untracked-files=no'], at('a'))).toBe('')
})
