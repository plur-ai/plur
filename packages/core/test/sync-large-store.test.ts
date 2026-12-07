// Two devices merge a store larger than 1 MB (Node's default limit for a command's output) without losing a memory,
// a git read that fails is not taken for an empty file, and an emptied store does not spread.
import { afterEach, beforeEach, expect, it } from 'vitest'
import { execFileSync } from 'child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { delimiter, join } from 'path'
import * as yaml from 'js-yaml'
import { sync } from '../src/sync.js'

const win = process.platform === 'win32'
const savedPath = process.env.PATH
let base: string
const at = (...p: string[]) => join(base, ...p)
const git = (args: string[], cwd = base) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe', maxBuffer: 1 << 30 }).trim()
const row = (id: string, extra: object = {}) => ({ id, statement: `Fact ${id} ${'x'.repeat(400)}`, type: 'behavioral', scope: 'global', status: 'active', ...extra })
const many = (n: number) => Array.from({ length: n }, (_, i) => row(`ENG-2026-1201-${String(i).padStart(5, '0')}`))
const write = (d: string, rows: object[]) => writeFileSync(at(d, 'engrams.yaml'), yaml.dump({ engrams: rows }, { lineWidth: 120 }))
const ids = (text: string) => (yaml.load(text) as { engrams: Array<{ id: string }> }).engrams.map(e => e.id)
const read = (d: string) => ids(readFileSync(at(d, 'engrams.yaml'), 'utf8'))
const onRemote = () => ids(git(['show', 'main:engrams.yaml'], at('remote.git')))

/** Machines a and b share a store of `rows` through remote.git. */
function twoMachines(rows: object[]): void {
  git(['init', '-q', '--bare', '-b', 'main', 'remote.git'])
  git(['init', '-q', '-b', 'main', 'a'])
  write('a', rows)
  sync(at('a'), at('remote.git'))
  git(['clone', '-q', 'remote.git', 'b'])
}

beforeEach(() => { base = realpathSync(mkdtempSync(join(tmpdir(), 'plur-sync-large-'))) })
afterEach(() => {
  process.env.PATH = savedPath
  delete process.env.PLUR_SYNC_ACCEPT_REMOVALS
  rmSync(base, { recursive: true, force: true })
})

it('a merge of two offline saves keeps a 1.5 MB store whole, local-only memories included', () => {
  const rows = many(3000)
  twoMachines(rows)
  write('a', [...rows, row('ENG-2026-1202-001')])
  write('b', [...rows, row('ENG-2026-1202-002'), row('ENG-2026-1202-003', { scope: 'local' })])
  sync(at('a'))
  expect(sync(at('b')).message).toContain('pushed')
  expect(read('b')).toHaveLength(3003)
  expect(onRemote()).toHaveLength(3002)
}, 120_000)

it.skipIf(win)('a git read that fails stops the sync: nothing is written, nothing is pushed', () => {
  const rows = many(20)
  twoMachines(rows)
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
  mkdirSync(at('bin'))
  let n = 0
  // The last common version, and the remote's.
  for (const what of ['merge-base', 'main']) {
    n++
    write('a', [...read('a').map(id => row(id)), row(`ENG-2026-1203-00${n}`)])
    sync(at('a'))
    write('b', [...read('b').filter(id => id !== 'ENG-2026-1203-900').map(id => row(id)), row(`ENG-2026-1204-00${n}`), row('ENG-2026-1203-900', { scope: 'local' })])
    const before = { b: read('b'), remote: git(['rev-parse', 'main'], at('remote.git')) }
    git(['fetch', '-q'], at('b'))
    const blob = git(['rev-parse', `${what === 'main' ? 'origin/main' : git(['merge-base', 'HEAD', 'origin/main'], at('b'))}:engrams.yaml`], at('b'))
    writeFileSync(at('bin', 'git'), `#!/bin/sh\nif [ "$1 $3" = 'cat-file ${blob}' ]; then exit 128; fi\nexec '${real}' "$@"\n`)
    chmodSync(at('bin', 'git'), 0o755)
    process.env.PATH = [at('bin'), savedPath].join(delimiter)
    expect(() => sync(at('b')), what).toThrow('git could not read engrams.yaml')
    process.env.PATH = savedPath
    expect(git(['rev-parse', 'main'], at('remote.git')), what).toBe(before.remote)
    // The next sync, with git working again, has everything.
    sync(at('b'))
    expect(read('b').sort(), what).toEqual([...new Set([...before.b, ...read('a')])].sort())
    sync(at('a'))
  }
}, 120_000)

it('a store another machine emptied is not taken over, with or without changes of one\'s own', () => {
  const rows = many(40)
  twoMachines(rows)
  git(['clone', '-q', 'remote.git', 'c'])
  // What 0.24.1 committed and pushed.
  write('a', [])
  git(['commit', '-qam', 'emptied'], at('a')); git(['push', '-q', 'origin', 'main'], at('a'))
  const remote = git(['rev-parse', 'main'], at('remote.git'))
  write('c', [...rows, row('ENG-2026-1205-001')])
  for (const [d, n] of [['b', 40], ['c', 41]] as const) {
    expect(() => sync(at(d)), d).toThrow('would remove 40 of 40 memories')
    expect(read(d), d).toHaveLength(n)
  }
  expect(git(['rev-parse', 'main'], at('remote.git'))).toBe(remote)
  process.env.PLUR_SYNC_ACCEPT_REMOVALS = '1'
  sync(at('b'))
  expect(read('b')).toEqual([])
})

it('forgotten memories compacted away on another machine are still removed here', () => {
  const rows = many(40)
  const half = [...rows.slice(0, 20).map(r => ({ ...r, status: 'retired' })), ...rows.slice(20)]
  twoMachines(half)
  write('a', rows.slice(20))
  sync(at('a'))
  sync(at('b'))
  expect(read('b')).toHaveLength(20)
})
