// What two machines that sync can lose or share by mistake: rows replaced by as many others, two rows under one id,
// an emptied store on its way out, and marks set differently on each side.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'child_process'
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import * as yaml from 'js-yaml'
import { sync } from '../src/sync.js'

let base: string
const at = (...p: string[]) => join(base, ...p)
const git = (args: string[], cwd = base) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim()
const row = (n: number | string, extra: object = {}) => ({ id: `ENG-2026-12-01-${String(n).padStart(3, '0')}`, statement: `Fact ${n}`, type: 'behavioral', scope: 'global', status: 'active', created_at: `2026-12-01T10:00:00.${String(n).padStart(3, '0')}Z`, ...extra })
const rows = (n: number) => Array.from({ length: n }, (_, i) => row(i + 1))
const write = (d: string, list: object[], opts: yaml.DumpOptions = {}) => writeFileSync(at(d, 'engrams.yaml'), yaml.dump({ engrams: list }, { lineWidth: 120, ...opts }))
const parse = (text: string) => (yaml.load(text) as { engrams: any[] }).engrams
const read = (d: string) => parse(readFileSync(at(d, 'engrams.yaml'), 'utf8'))
const statements = (list: any[]) => list.map(r => r.statement).sort()
const onRemote = () => parse(git(['show', 'main:engrams.yaml'], at('remote.git')))
const tip = () => git(['rev-parse', 'main'], at('remote.git'))
/** A commit and push without PLUR, as an older version would leave the remote. */
const pushRaw = (d: string) => { git(['commit', '-qam', 'older version'], at(d)); git(['push', '-q', 'origin', 'HEAD'], at(d)) }

function twoMachines(list: object[]): void {
  git(['init', '-q', '--bare', '-b', 'main', 'remote.git'])
  git(['init', '-q', '-b', 'main', 'a'])
  write('a', list)
  sync(at('a'), at('remote.git'))
  git(['clone', '-q', 'remote.git', 'b'])
}

beforeEach(() => { base = realpathSync(mkdtempSync(join(tmpdir(), 'plur-sync-gaps-'))) })
afterEach(() => { delete process.env.PLUR_SYNC_ACCEPT_REMOVALS; rmSync(base, { recursive: true, force: true }) })

describe('a store that lost its memories and saved as many new ones', () => {
  const fresh = (id: (i: number) => object) => rows(8).map((r, i) => ({ ...r, statement: `New ${i}`, created_at: '2026-12-02T10:00:00.000Z', ...id(i) }))
  const cases: Array<[string, object[], yaml.DumpOptions]> = [
    ['new ids', fresh(i => ({ id: `ENG-2026-12-02-00${i + 1}` })), {}],
    ['the same ids, given out again', fresh(() => ({})), {}],
    ['new ids, a file in another layout', fresh(i => ({ id: `ENG-2026-12-02-00${i + 1}` })), { indent: 4, flowLevel: 2 }],
    ['new ids, and text that looks like the old rows', fresh(i => ({ id: `ENG-2026-12-02-00${i + 1}`, statement: rows(8).map(r => `  - id: ${r.id}\n    statement: x`).join('\n') })), {}],
  ]
  it.each(cases)('%s: not taken over', (_, list, opts) => {
    twoMachines(rows(8))
    write('b', list, opts)
    pushRaw('b')
    expect(() => sync(at('a'))).toThrow(/would remove 8 of 8/)
    expect(statements(read('a'))).toEqual(statements(rows(8)))
  })
  it.each(cases)('%s: not pushed', (_, list, opts) => {
    twoMachines(rows(8))
    const before = tip()
    write('b', list, opts)
    expect(() => sync(at('b'))).toThrow(/the push would remove 8 of 8/)
    expect(tip()).toBe(before)
    process.env.PLUR_SYNC_ACCEPT_REMOVALS = '1'
    sync(at('b'))
    expect(onRemote()).toHaveLength(8)
    expect(tip()).not.toBe(before)
  })
})

it('an emptied or missing store is not pushed, also when it was committed before', () => {
  twoMachines(rows(8))
  const before = tip()
  write('b', [])
  expect(() => sync(at('b'))).toThrow(/the push would remove 8 of 8/)
  git(['commit', '-qam', 'older version'], at('b'))
  expect(() => sync(at('b'))).toThrow(/the push would remove 8 of 8/)
  rmSync(at('b', 'engrams.yaml'))
  expect(() => sync(at('b'))).toThrow(/the push would remove 8 of 8/)
  expect(tip()).toBe(before)
  write('b', rows(9))
  sync(at('b'))
  expect(onRemote()).toHaveLength(9)
})

it('edits, forgets and a few removals still sync', () => {
  twoMachines(rows(8))
  write('b', rows(8).slice(1).map((r, i) => ({ ...r, statement: `${r.statement}, edited`, ...(i < 5 ? { status: 'retired' } : {}) })))
  sync(at('b')); sync(at('a'))
  expect(read('a')).toEqual(read('b'))
  expect(read('a')).toHaveLength(7)
})

it('on a shared remote, memories made private or forgotten are no loss', () => {
  const shared = { remoteType: 'shared' } as const
  git(['init', '-q', '--bare', '-b', 'main', 'remote.git'])
  git(['init', '-q', '-b', 'main', 'a'])
  // The author's own: only the author takes a memory out of a shared repository.
  writeFileSync(at('a', 'config.yaml'), 'provenance:\n  identity: ana\n')
  const open = rows(8).map(r => ({ ...r, scope: 'group:x', visibility: 'public', attribution: { asserted_by: 'ana' } }))
  write('a', open)
  sync(at('a'), at('remote.git'), shared)
  write('a', open.map((r, i) => i < 3 ? { ...r, visibility: 'private' } : i < 6 ? { ...r, status: 'retired' } : r))
  sync(at('a'), undefined, shared)
  expect(onRemote()).toHaveLength(2)
})

it.each(['b', 'a'])('two memories under one id in the file of %s both survive the merge', twin => {
  twoMachines(rows(4))
  const other = twin === 'b' ? 'a' : 'b'
  write(other, [row(1, { domain: 'one' }), ...rows(4).slice(1)])
  write(twin, [row(1, { domain: 'two' }), ...rows(4).slice(1), row(9, { statement: 'Twin one' }), row(9, { statement: 'Twin two' })])
  sync(at('a')); sync(at('b')); sync(at('a'))
  for (const d of ['a', 'b']) {
    expect(statements(read(d)), d).toEqual(['Fact 1', 'Fact 2', 'Fact 3', 'Fact 4', 'Twin one', 'Twin two'])
  }
})

it('the same ids given out on two machines, at two ends of the file, are no loss', () => {
  twoMachines(rows(20))
  const added = (who: string) => [1, 2, 3, 4].map(n => row(100 + n, { statement: `${who} ${n}`, created_at: `2026-12-02T10:00:00.00${n}Z${who}` }))
  write('a', [...rows(20), ...added('a')])
  write('b', [...added('b'), ...rows(20)])
  for (const d of ['a', 'b', 'a', 'b']) expect(sync(at(d)).message, d).not.toContain('NOT')
  expect(statements(onRemote())).toEqual(statements([...rows(20), ...added('a'), ...added('b')]))
})

it.each([false, true])('an older version that put another memory before one everybody has, under its id, loses neither (given a fresh id there: %s)', renamed => {
  twoMachines(rows(20))
  const twins = [1, 2, 3, 4].map(n => row(n, { statement: `Twin ${n}`, created_at: `2026-12-02T10:00:00.00${n}Z` }))
  write('a', [...twins, ...rows(20)].map((r, i) => renamed && i >= 4 && i < 8 ? { ...r, id: `${r.id}-D0123456${i}` } : r)); pushRaw('a')
  write('b', [...rows(20), row(50)])
  sync(at('b')); sync(at('a')); sync(at('b'))
  for (const d of ['a', 'b']) expect(statements(read(d)), d).toEqual(statements([...rows(20), ...twins, row(50)]))
  expect(new Set(read('b').map(r => r.id)).size).toBe(25)
})

it('two side records under one id both survive the merge', () => {
  twoMachines(rows(4))
  const episodes = (d: string, list: object[]) => writeFileSync(at(d, 'episodes.yaml'), yaml.dump(list))
  episodes('a', [{ id: 'EP-1', summary: 'a' }])
  sync(at('a'))
  episodes('b', [{ id: 'EP-2', summary: 'twin one' }, { id: 'EP-2', summary: 'twin two' }])
  sync(at('b'))
  expect((yaml.load(readFileSync(at('b', 'episodes.yaml'), 'utf8')) as any[]).map(e => e.summary).sort()).toEqual(['a', 'twin one', 'twin two'])
})

it('a draft stays off a shared remote', () => {
  git(['init', '-q', '--bare', '-b', 'main', 'remote.git'])
  git(['init', '-q', '-b', 'main', 'a'])
  const open = { scope: 'group:x', visibility: 'public' }
  write('a', [row(1, open), row(2, { ...open, commitment: 'draft' })])
  sync(at('a'), at('remote.git'), { remoteType: 'shared' })
  expect(statements(onRemote())).toEqual(['Fact 1'])
  expect(read('a')).toHaveLength(2)
})

describe('marks changed on both machines', () => {
  const named = (...principals: string[]) => ({ mode: 'named', principals })
  const cases: Array<[string, object, object, object, object]> = [
    // what, before, one side, other side, after
    ['private beats public', {}, { visibility: 'private' }, { visibility: 'public' }, { visibility: 'private' }],
    ['no mark beats public', { visibility: 'template' }, {}, { visibility: 'public' }, {}],
    ['template beats public', {}, { visibility: 'template' }, { visibility: 'public' }, { visibility: 'template' }],
    ['the author alone beats named readers', {}, { readers: { mode: 'author' } }, { readers: named('ana') }, { readers: { mode: 'author' } }],
    ['named readers beat everyone', { readers: named('ana', 'bo') }, { readers: named('ana') }, {}, { readers: named('ana') }],
    ['two lists: who is on both', {}, { readers: named('ana', 'bo') }, { readers: named('bo', 'cy') }, { readers: named('bo') }],
    ['two lists with nobody in common: the author', {}, { readers: named('ana') }, { readers: named('cy') }, { readers: { mode: 'author' } }],
    ['one machine alone may open it', { visibility: 'private', readers: named('ana') }, { visibility: 'public' }, { visibility: 'private', readers: named('ana'), domain: 'x' }, { visibility: 'public', domain: 'x' }],
  ]
  const run = (before: object, a: object, b: object) => {
    const by = { attribution: { asserted_by: 'zoe' } }
    twoMachines([row(1, { ...by, ...before }), ...rows(4).slice(1)])
    write('a', [row(1, { ...by, ...a }), ...rows(4).slice(1), row(5)])
    write('b', [row(1, { ...by, ...b }), ...rows(4).slice(1), row(6)])
    sync(at('a')); sync(at('b')); sync(at('a'))
    expect(read('a')).toEqual(read('b'))
    const { visibility, readers, domain } = read('a').find(r => r.statement === 'Fact 1')
    return JSON.parse(JSON.stringify({ visibility, readers, domain }))
  }
  it.each(cases)('%s', (_, before, one, other, after) => { expect(run(before, one, other)).toEqual(after) })
  it.each(cases)('%s, the other way round', (_, before, one, other, after) => { expect(run(before, other, one)).toEqual(after) })
})
