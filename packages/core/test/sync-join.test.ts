// Git sync: joining a remote that has history (#1793), a write during a sync (#1794), repacking (#1626).
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFileSync, spawnSync } from 'child_process'
import * as fs from 'fs'
import { tmpdir } from 'os'
import { delimiter, join } from 'path'
import * as yaml from 'js-yaml'
import { Plur } from '../src/index.js'
import { repackIfLarge, sync } from '../src/sync.js'

const win = process.platform === 'win32'
let base: string
const savedPath = process.env.PATH
const at = (...p: string[]) => join(base, ...p)
const git = (args: string[], cwd = base) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe', maxBuffer: 1 << 28 }).trim()
const row = (id: string, extra: object = {}) => ({ id, statement: `Fact ${id}`, type: 'behavioral', scope: 'global', status: 'active', ...extra })
type Row = ReturnType<typeof row> & { status: string }
const read = (d: string): Row[] => (yaml.load(fs.readFileSync(at(d, 'engrams.yaml'), 'utf8')) as { engrams: Row[] }).engrams
const onRemote = (): Row[] => (yaml.load(git(['show', 'main:engrams.yaml'], at('remote.git'))) as { engrams: Row[] }).engrams
const write = (d: string, engrams: object[]) => fs.writeFileSync(at(d, 'engrams.yaml'), yaml.dump({ engrams }))
const machine = (d: string, engrams: object[]) => {
  fs.mkdirSync(at(d))
  fs.writeFileSync(at(d, 'config.yaml'), 'embeddings:\n  enabled: false\nindex: false\n')
  write(d, engrams)
}
const open = (d: string) => new Plur({ path: at(d), autoDiscover: false })
const head = () => git(['rev-parse', 'main'], at('remote.git'))

const FIFTY = Array.from({ length: 50 }, (_, i) => row(`ENG-2026-1101-${String(i).padStart(3, '0')}`))
const LOCAL = [row('ENG-2026-1201-001'), row('ENG-2026-1201-002', { scope: 'local' })]

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'plur-sync-join-')))
  git(['init', '-q', '--bare', '-b', 'main', 'remote.git'])
  fs.mkdirSync(at('a')); git(['init', '-q', '-b', 'main'], at('a'))
  write('a', FIFTY)
  sync(at('a'), at('remote.git'))
})
afterEach(() => { process.env.PATH = savedPath; fs.rmSync(base, { recursive: true, force: true }) })

describe('a remote that already has history', () => {
  it('is not pushed over by a new machine, which is left as it was', () => {
    machine('b', LOCAL)
    const before = head()
    expect(() => sync(at('b'), at('remote.git'))).toThrow('--join')
    expect(head()).toBe(before)
    expect(fs.existsSync(at('b', '.git'))).toBe(false)
  })

  it('is not pushed over by a machine that already has a repository of its own', () => {
    machine('b', LOCAL)
    sync(at('b'))
    const before = head()
    expect(() => sync(at('b'), at('remote.git'))).toThrow('--join')
    expect(head()).toBe(before)
    expect(git(['remote'], at('b'))).toBe('')
  })

  it('--join ends with the remote\'s memories and this machine\'s, on top of the remote\'s history', async () => {
    for (const own of [false, true]) {
      const d = own ? 'b2' : 'b'
      const before = head(), had = onRemote().length
      machine(d, [row(`ENG-2026-12${own ? '03' : '02'}-001`), row('ENG-2026-1201-002', { scope: 'local' })])
      if (own) sync(at(d))
      await open(d).sync(at('remote.git'), { join: true })
      const ids = read(d).map(e => e.id)
      for (const e of FIFTY) expect(ids).toContain(e.id)
      expect(ids).toHaveLength(had + 2)
      // The remote's history is the parent, and the local-only memory stayed here.
      expect(git(['rev-parse', 'main^'], at('remote.git'))).toBe(before)
      expect(onRemote()).toHaveLength(had + 1)
      expect(git(['log', '--format=%s', 'main'], at('remote.git'))).not.toContain('Joined')
      expect((await open(d).sync()).action).toBe('up-to-date')
    }
  })

  it('keeps both memories that share an id, and one copy of a memory both hold', async () => {
    machine('b', [
      row(FIFTY[0].id, { statement: 'Another fact under the same id' }),
      row(FIFTY[1].id, { write_count: 7 }),
    ])
    await open('b').sync(at('remote.git'), { join: true })
    const rows = read('b')
    expect(rows).toHaveLength(51)
    expect(rows.map(e => e.statement)).toContain('Another fact under the same id')
    expect(rows.filter(e => e.statement === FIFTY[1].statement)).toHaveLength(1)
  })

  it('a memory forgotten on the other machine stays forgotten when this one has an old copy', async () => {
    write('a', [{ ...FIFTY[0], status: 'retired' }, ...FIFTY.slice(1)])
    sync(at('a'))
    machine('b', FIFTY)
    await open('b').sync(at('remote.git'), { join: true })
    expect(read('b').find(e => e.id === FIFTY[0].id)?.status).toBe('retired')
  })

  it('a side record here follows its memory to the fresh id, also when the remote has no such file', async () => {
    const id = 'ENG-2026-1101-001'
    machine('b', [row(id, { statement: 'Another memory of this machine', created_at: '2026-12-05T00:00:00.000Z' })])
    fs.writeFileSync(at('b', 'episodes.yaml'), yaml.dump([{ id: 'EP-1', summary: `About ${id}`, timestamp: '2026-12-05T00:00:00.000Z' }]))
    await open('b').sync(at('remote.git'), { join: true })
    const mine = read('b').find((e: any) => e.statement === 'Another memory of this machine')!
    expect(mine.id).not.toBe(id)
    expect((yaml.load(fs.readFileSync(at('b', 'episodes.yaml'), 'utf8')) as any[])[0].summary).toBe(`About ${mine.id}`)
  })

  it('refuses a remote that holds something else, or does not answer, and changes nothing', async () => {
    fs.mkdirSync(at('other')); git(['init', '-q', '-b', 'main'], at('other'))
    fs.writeFileSync(at('other', 'main.c'), 'int x;')
    git(['add', '.'], at('other')); git(['commit', '-qm', 'x'], at('other'))
    machine('b', LOCAL)
    const before = fs.readFileSync(at('b', 'engrams.yaml'), 'utf8')
    await expect(open('b').sync(at('other'), { join: true })).rejects.toThrow('files outside the engram store (main.c)')
    await expect(open('b').sync(at('nowhere'), { join: true })).rejects.toThrow()
    expect(fs.readFileSync(at('b', 'engrams.yaml'), 'utf8')).toBe(before)
    expect(fs.existsSync(at('b', '.git'))).toBe(false)
  })

  it('a remote that was removed and is added again is connected, not pushed over', () => {
    git(['remote', 'remove', 'origin'], at('a'))
    write('a', [...FIFTY, row('ENG-2026-1204-001')])
    sync(at('a'), at('remote.git'))
    expect(onRemote()).toHaveLength(51)
  })
})

/** A git first on PATH that runs `script` (sh; $n counts the calls) before the real one. */
function wrapGit(script: string): string {
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
  const dir = at('bin')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(at('count'), '0')
  fs.writeFileSync(join(dir, 'git'), `#!/bin/sh\nn=$(($(cat '${at('count')}') + 1)); echo $n > '${at('count')}'\n${script}\nexec '${real}' "$@"\n`)
  fs.chmodSync(join(dir, 'git'), 0o755)
  return [dir, savedPath].join(delimiter)
}

it.skipIf(win)('a join killed at any git command loses nothing, and running it again finishes it', () => {
  const script = `import('${join(__dirname, '..', 'dist', 'index.js')}').then(({ Plur }) => new Plur({ path: process.argv[1], autoDiscover: false }).sync(process.argv[2], { join: true }))`
  const run = (d: string, PATH: string | undefined) => spawnSync(process.execPath, ['-e', script, at(d), at('remote.git')], { env: { ...process.env, PATH }, encoding: 'utf8', timeout: 60_000 })
  let killed = 0
  for (let stop = 1; ; stop++) {
    const d = `c${stop}`, mine = row(`ENG-2026-1205-${String(stop).padStart(3, '0')}`), had = onRemote().map(e => e.id)
    machine(d, [mine, row('ENG-2026-1201-002', { scope: 'local' })])
    const before = head()
    // Kill the process that called git, as a crash or a closed laptop would.
    const r = run(d, wrapGit(`[ $n = ${stop} ] && kill -9 $PPID && exit 1`))
    if (r.status === 0) break
    killed++
    const now = read(d).map(e => e.id)
    expect(now, `killed at git call ${stop}`).toEqual(expect.arrayContaining([mine.id, 'ENG-2026-1201-002']))
    execFileSync('git', ['merge-base', '--is-ancestor', before, 'main'], { cwd: at('remote.git') })
    const again = run(d, savedPath)
    expect(again.status, again.stderr).toBe(0)
    const after = read(d).map(e => e.id)
    expect(after).toEqual(expect.arrayContaining([...had, mine.id, 'ENG-2026-1201-002']))
    expect(new Set(after).size).toBe(after.length)
    expect(onRemote().map(e => e.id).sort()).toEqual([...had, mine.id].sort())
  }
  expect(killed).toBeGreaterThan(20)
}, 600_000)

it.skipIf(win)('a write that lands during a sync is committed and pulled around, never reported as a conflict', () => {
  git(['clone', '-q', 'remote.git', 'b'])
  for (const moment of ['ls-remote', 'commit-tree']) {
    const n = moment === 'ls-remote' ? 1 : 2
    write('a', [...read('a'), row(`ENG-2026-1206-10${n}`)])
    process.env.PATH = savedPath
    sync(at('a'))
    const late = at('late.yaml')
    fs.writeFileSync(late, yaml.dump({ engrams: [...read('b'), row(`ENG-2026-1206-20${n}`)] }))
    process.env.PATH = wrapGit(`case \" $* \" in *\" ${moment} \"*) if [ -f '${late}' ]; then mv '${late}' '${at('b', 'engrams.yaml')}'; fi;; esac`)
    const result = sync(at('b'))
    expect(result.message).not.toContain('NOT')
    expect(read('b').map(e => e.id)).toEqual(expect.arrayContaining([`ENG-2026-1206-10${n}`, `ENG-2026-1206-20${n}`]))
    expect(onRemote().map(e => e.id)).toContain(`ENG-2026-1206-20${n}`)
    process.env.PATH = savedPath
    sync(at('a'))
  }
})

it('loose objects are packed once they pass the limit', () => {
  const size = () => Number(/^size: (\d+)$/m.exec(git(['count-objects', '-v'], at('a')))![1])
  for (let i = 0; i < 5; i++) { write('a', [...read('a'), row(`ENG-2026-1207-00${i}`)]); sync(at('a')) }
  expect(repackIfLarge(at('a'), 1 << 20)).toBe(false)
  const before = size()
  expect(before).toBeGreaterThan(8)
  expect(repackIfLarge(at('a'), 8)).toBe(true)
  expect(size()).toBeLessThan(before)
  git(['fsck', '--strict'], at('a'))
})
