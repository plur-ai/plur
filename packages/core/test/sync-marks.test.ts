// Who can take a memory out of a shared repository, marks that arrive from one, reader lists that meet, and removals
// that add up over several syncs.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'child_process'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import * as yaml from 'js-yaml'
import { Plur } from '../src/index.js'
import { sync } from '../src/sync.js'

let base: string
const at = (...p: string[]) => join(base, ...p)
const git = (args: string[], cwd = base) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim()
const row = (n: number, extra: object = {}) => ({ id: `ENG-2026-12-01-${String(n).padStart(3, '0')}`, statement: `Fact ${n}`, type: 'behavioral', scope: 'global', status: 'active', created_at: `2026-12-01T10:00:00.${String(n).padStart(3, '0')}Z`, ...extra })
const rows = (n: number, extra: object = {}) => Array.from({ length: n }, (_, i) => row(i + 1, extra))
const write = (d: string, list: object[]) => writeFileSync(at(d, 'engrams.yaml'), yaml.dump({ engrams: list }, { lineWidth: 120, noRefs: true }))
const parse = (text: string) => (yaml.load(text) as { engrams: any[] }).engrams
const read = (d: string) => parse(readFileSync(at(d, 'engrams.yaml'), 'utf8'))
const onRemote = () => parse(git(['show', 'main:engrams.yaml'], at('remote.git')))
const one = (list: any[], n: number) => list.find(r => r.id === row(n).id)
const pushRaw = (d: string) => { git(['commit', '-qam', 'by hand'], at(d)); git(['push', '-q', 'origin', 'HEAD'], at(d)) }
const iAm = (d: string, name: string) => writeFileSync(at(d, 'config.yaml'), `provenance:\n  identity: ${name}\n`)
const SHARED = { remoteType: 'shared' } as const

function twoMachines(list: object[], options: { remoteType?: 'shared' } = {}): void {
  git(['init', '-q', '--bare', '-b', 'main', 'remote.git'])
  git(['init', '-q', '-b', 'main', 'a'])
  write('a', list)
  sync(at('a'), at('remote.git'), options)
  git(['clone', '-q', 'remote.git', 'b'])
}
beforeEach(() => { base = realpathSync(mkdtempSync(join(tmpdir(), 'plur-sync-marks-'))) })
afterEach(() => { delete process.env.PLUR_SYNC_ACCEPT_REMOVALS; rmSync(base, { recursive: true, force: true }) })

describe('a shared repository', () => {
  const open = { scope: 'group:x', visibility: 'public', attribution: { asserted_by: 'ana' } }
  const marks: Array<[string, object]> = [
    ['private', { visibility: 'private' }], ['named readers', { readers: { mode: 'named', principals: ['bo'] } }],
    ['a draft', { commitment: 'draft' }], ['a personal scope', { scope: 'global' }],
  ]
  const change = (d: string, n: number, extra: object) => write(d, read(d).map(r => r.id === row(n).id ? { ...r, ...extra } : r))

  it.each(marks)('%s on a teammate\'s memory stays on the machine that set it', (_, mark) => {
    twoMachines(rows(4, open), SHARED)
    iAm('b', 'bo')
    change('b', 1, mark)
    sync(at('b'), undefined, SHARED)
    expect(one(onRemote(), 1)).toEqual(row(1, open))
    // The author's later edit arrives, the mark stays.
    change('a', 1, { domain: 'ops' })
    sync(at('a'), undefined, SHARED)
    sync(at('b'), undefined, SHARED)
    expect(one(read('b'), 1)).toEqual({ ...row(1, open), domain: 'ops', ...mark })
    expect(read('b')).toHaveLength(4)
    sync(at('a'), undefined, SHARED)
    expect(read('a')).toEqual([{ ...row(1, open), domain: 'ops' }, ...rows(4, open).slice(1)])
  })

  it.each(marks)('%s set by the author takes it out of the repository', (_, mark) => {
    twoMachines(rows(4, open), SHARED)
    iAm('a', 'ana')
    change('a', 1, mark)
    sync(at('a'), undefined, SHARED)
    expect(one(onRemote(), 1)).toBeUndefined()
    expect(one(read('a'), 1)).toMatchObject(mark)
    sync(at('b'), undefined, SHARED)
    expect(read('b')).toHaveLength(3)
  })

  it('with no name on it, the machine that saved it is the author and another is not', async () => {
    git(['init', '-q', '--bare', '-b', 'main', 'remote.git'])
    git(['init', '-q', '-b', 'main', 'a'])
    writeFileSync(at('a', 'config.yaml'), 'index: false\nembeddings:\n  enabled: false\n')
    const plur = new Plur({ path: at('a'), autoDiscover: false })
    for (const s of ['Deploys run on Friday', 'Backups run nightly']) await plur.learn(s, { scope: 'group:x', visibility: 'public' })
    plur.close()
    sync(at('a'), at('remote.git'), SHARED)
    git(['clone', '-q', 'remote.git', 'b'])
    const mark = (d: string, s: string) => write(d, read(d).map(r => r.statement === s ? { ...r, visibility: 'private' } : r))
    mark('b', 'Deploys run on Friday')
    sync(at('b'), undefined, SHARED)
    expect(onRemote()).toHaveLength(2)
    mark('a', 'Backups run nightly')
    sync(at('a'), undefined, SHARED)
    expect(onRemote().map(r => r.statement)).toEqual(['Deploys run on Friday'])
  })

  it.each([['named readers', { readers: { mode: 'named', principals: ['mallory'] } }], ...marks.slice(0, 1), ...marks.slice(2)] as Array<[string, object]>)(
    '%s pushed by hand on every row is not applied, and the next sync repairs it', (_, mark) => {
      twoMachines(rows(8, open), SHARED)
      iAm('a', 'ana')
      write('b', read('b').map(r => ({ ...r, ...mark })))
      pushRaw('b')
      sync(at('a'), undefined, SHARED)
      expect(read('a')).toEqual(rows(8, open))
      expect(onRemote()).toEqual(rows(8, open))
    })

  it('the same when both sides changed the file', () => {
    twoMachines(rows(8, open), SHARED)
    iAm('a', 'ana')
    write('b', read('b').map(r => ({ ...r, readers: { mode: 'named', principals: ['mallory'] } })))
    pushRaw('b')
    change('a', 1, { domain: 'ops' })
    sync(at('a'), undefined, SHARED)
    expect(read('a')).toEqual([{ ...row(1, open), domain: 'ops' }, ...rows(8, open).slice(1)])
    expect(onRemote()).toEqual(read('a'))
  })

  it('a forget takes a memory out for everyone, however many, and teammates need no override', () => {
    twoMachines(rows(8, open), SHARED)
    write('b', read('b').map((r, i) => i < 6 ? { ...r, status: 'retired' } : r))
    sync(at('b'), undefined, SHARED)
    expect(onRemote()).toHaveLength(2)
    sync(at('a'), undefined, SHARED)
    expect(read('a')).toHaveLength(2)
  })
})

describe('reader lists with nobody in common on your own machines', () => {
  const named = (p: string) => ({ readers: { mode: 'named', principals: [p] } })
  const meet = (extra: object, a: object = named('ana'), b: object = named('bo')) => {
    twoMachines([row(1, extra), ...rows(4).slice(1)])
    write('b', [row(1, { ...extra, ...b }), ...rows(4).slice(1), row(6)]); sync(at('b'))
    write('a', [row(1, { ...extra, ...a }), ...rows(4).slice(1), row(5)]); sync(at('a'))
    sync(at('b'))
    expect(one(read('b'), 1)).toEqual(one(read('a'), 1))
    return one(read('a'), 1).readers
  }
  it('leave the author', () => { expect(meet({ attribution: { asserted_by: 'ana' } })).toEqual({ mode: 'author' }) })
  it.each([{}, { attribution: { asserted_by: 'unidentified' } }])('with no known author (%j), leave the syncing machine\'s list', extra => {
    expect(meet(extra)).toEqual(named('ana').readers)
  })
  it('an author-only mark without an author does not win', () => {
    expect(meet({}, named('ana'), { readers: { mode: 'author' } })).toEqual(named('ana').readers)
  })
})

describe('removals nobody recorded', () => {
  it('add up over several syncs, for the machine that pushes and the one that pulls', () => {
    twoMachines(rows(8))
    write('b', read('b').slice(2)); sync(at('b')); sync(at('a'))
    write('b', read('b').slice(2))
    expect(() => sync(at('b'))).toThrow(/the push would remove 4 of 8/)
    pushRaw('b')
    expect(() => sync(at('a'))).toThrow(/the pull would remove 4 of 8/)
    expect(read('a')).toHaveLength(6)
    // Accepted once, the count starts again.
    process.env.PLUR_SYNC_ACCEPT_REMOVALS = '1'
    sync(at('a'))
    delete process.env.PLUR_SYNC_ACCEPT_REMOVALS
    write('a', read('a').slice(2)); sync(at('a'))
    expect(onRemote()).toHaveLength(2)
  })

  it('a memory that came back no longer counts', () => {
    twoMachines(rows(8))
    write('a', rows(8).slice(2)); sync(at('a'))
    write('a', rows(8)); sync(at('a'))
    write('a', rows(8).slice(0, 6)); sync(at('a'))
    expect(onRemote()).toHaveLength(6)
  })

  it('forgotten and compacted before the sync is a recorded removal, here and on the other machine', async () => {
    git(['init', '-q', '--bare', '-b', 'main', 'remote.git']); git(['init', '-q', '-b', 'main', 'a'])
    writeFileSync(at('a', 'config.yaml'), 'index: false\nembeddings:\n  enabled: false\n')
    const plur = new Plur({ path: at('a'), autoDiscover: false })
    const ids: string[] = []
    for (const r of rows(8)) ids.push((await plur.learn(`${r.statement} is about topic ${r.id}`, { scope: 'global' })).id)
    await plur.sync(at('remote.git'))
    git(['clone', '-q', 'remote.git', 'b'])
    for (const id of ids.slice(0, 6)) await plur.forget(id, 'x', { force: true })
    await plur.compact()
    await plur.sync()
    plur.close()
    sync(at('b'))
    expect(read('b')).toHaveLength(2)
  })

  it.each([
    ['used again later', { engram_ids: rows(8).map(r => r.id) }, '2026-01-01T00:00:00.000Z'],
    ['of other words', { engram_ids: rows(8).map(r => r.id), removed: rows(8).map(r => ({ id: r.id, content_hash: 'x', created_at: '2026-12-01T09:00:00.000Z' })) }, '2026-12-02T00:00:00.000Z'],
  ])('an id this machine compacted, %s, is not a record of this removal', (_, data, timestamp) => {
    twoMachines(rows(8))
    mkdirSync(at('a', 'history'), { recursive: true })
    appendFileSync(at('a', 'history', '2026-12.jsonl'), JSON.stringify({ event: 'store_compacted', engram_id: '', timestamp, data }) + '\n')
    write('b', []); pushRaw('b')
    expect(() => sync(at('a'))).toThrow(/would remove 8 of 8/)
  })
})

it('a refused reconnect leaves no remote behind', () => {
  twoMachines(rows(8))
  git(['remote', 'remove', 'origin'], at('a'))
  write('a', rows(1))
  expect(sync(at('a')).action).toBe('committed')
  expect(() => sync(at('a'), at('remote.git'))).toThrow(/the push would remove 7 of 8/)
  expect(git(['remote'], at('a'))).toBe('')
  write('a', rows(9))
  sync(at('a'), at('remote.git'))
  expect(onRemote()).toHaveLength(9)
  expect(existsSync(at('a', '.git', 'plur-held.json'))).toBe(false)
})
