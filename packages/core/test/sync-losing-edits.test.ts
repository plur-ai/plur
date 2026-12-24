// What one machine wrote and a sync does not keep is in a file the sync names. And packs in a shared repository.
import { afterEach, beforeEach, expect, it } from 'vitest'
import { execFileSync } from 'child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import yaml from 'js-yaml'
import { Plur } from '../src/index.js'
import { sync, type SyncResult } from '../src/sync.js'

let base: string
const at = (...p: string[]) => join(base, ...p)
const git = (...args: string[]) => execFileSync('git', args, { cwd: base, encoding: 'utf8', stdio: 'pipe' }).trim()
const row = (n: number, extra: object = {}) => ({ id: `ENG-2026-12-01-00${n}`, statement: `Fact ${n}`, type: 'behavioral', scope: 'global', status: 'active', visibility: 'public', created_at: `2026-12-01T10:00:00.00${n}Z`, ...extra })
const dump = (list: object[]) => yaml.dump({ engrams: list }, { skipInvalid: true, lineWidth: 120, noRefs: true, quotingType: '"' })
const put = (d: string, file: string, text: string) => { mkdirSync(dirname(at(d, file)), { recursive: true }); writeFileSync(at(d, file), text) }
const write = (d: string, list: object[], file = 'engrams.yaml') => put(d, file, dump(list))
const read = (d: string, file = 'engrams.yaml') => (yaml.load(readFileSync(at(d, file), 'utf8')) as { engrams: any[] }).engrams
const there = (file: string) => git('-C', 'remote.git', 'show', `main:${file}`)
const tree = () => git('-C', 'remote.git', 'ls-tree', '-r', '--name-only', 'main')
/** Every path in any commit of the remote. */
const onlyNames = () => git('-C', 'remote.git', 'log', '--all', '--name-only', '--format=')
const SHARED = { remoteType: 'shared' } as const
/** The text of the file or folder the notice names. */
const kept = (r: SyncResult, file = '') => readFileSync(join(/(\S*sync-kept-[0-9a-f]+\S*)/.exec(r.notice ?? '')![1].replace(/[.,]$/, ''), file), 'utf8')
const PACK = 'packs/p/engrams.yaml'

function two(list: object[], pack?: object[], options = {}): void {
  git('init', '-q', '--bare', '-b', 'main', 'remote.git'); git('init', '-q', '-b', 'main', 'a')
  write('a', list)
  if (pack) { write('a', pack, PACK); put('a', 'packs/p/SKILL.md', 'one') }
  sync(at('a'), at('remote.git'), options)
  git('clone', '-q', 'remote.git', 'b')
}
beforeEach(() => { base = realpathSync(mkdtempSync(join(tmpdir(), 'plur-losing-'))) })
afterEach(() => { rmSync(base, { recursive: true, force: true }) })

it.each([['personal', {}], ['shared', SHARED]])('%s: the same memory reworded on two machines: the sync names it and keeps the other text', (_, options) => {
  const open = { scope: 'group:x' }
  two([row(1, { ...open, rationale: 'r' }), row(2, open)], undefined, options)
  write('a', [row(1, { ...open, statement: 'From a', rationale: 'why a', updated_at: '2026-12-02' }), row(2, open)])
  expect(sync(at('a'), undefined, options).notice).toBeUndefined()
  write('b', [row(1, { ...open, statement: 'From b', rationale: 'why b', updated_at: '2026-12-03' }), row(2, open)])
  const r = sync(at('b'), undefined, options)
  expect(r.notice).toContain(row(1).id)
  expect(read('b')[0].statement).toBe('From b')
  for (const text of ['From a', 'why a']) expect(kept(r, 'conflicts.yaml')).toContain(text)
  expect(kept(r, 'conflicts.yaml')).not.toContain('updated_at')
  expect(sync(at('b'), undefined, options).notice).toBeUndefined()
})

it('structured_data is text too, except its own keys', () => {
  const data = (x: string) => ({ structured_data: { body: `body ${x}`, outcome: `outcome ${x}`, _mark: `mark ${x}` } })
  two([row(1, data('0'))])
  write('a', [row(1, data('a'))]); sync(at('a')); write('b', [row(1, data('b'))])
  const text = kept(sync(at('b')), 'conflicts.yaml')
  for (const x of ['body a', 'outcome a']) expect(text).toContain(x)
  expect(text).not.toContain('mark')
})

it('changes to different things, and different edits that agree, are no conflict', () => {
  two([row(1, { rationale: 'r' })])
  write('a', [row(1, { statement: 'New', activation: { last_accessed: '2026-12-02' } })]); sync(at('a'))
  write('b', [row(1, { statement: 'New', rationale: 'r', domain: 'd', activation: { last_accessed: '2026-12-03' } })])
  expect(sync(at('b')).notice).toBeUndefined()
})

it('memories that went without a record are named and kept, also when they are few', () => {
  two([row(1), row(2), row(3)])
  write('a', [row(1), row(2)]); git('-C', 'a', 'commit', '-qam', 'older version'); git('-C', 'a', 'push', '-q', 'origin', 'HEAD:main')
  const pulled = sync(at('b'))
  expect(pulled.notice).toContain(row(3).id)
  expect(kept(pulled, 'removed.yaml')).toContain('Fact 3')
  write('b', [row(1)])
  expect(kept(sync(at('b')), 'removed.yaml')).toContain('Fact 2')
})

it('a pack changed on two machines: the remote\'s is taken whole, and the copy from here is kept and named', () => {
  type Change = (d: string) => void
  const gone: Change = d => rmSync(at(d, 'packs', 'p'), { recursive: true })
  const cases: Array<[string, Change, Change]> = [
    ['a row added on each', d => write(d, [row(5), row(6), row(7)], PACK), d => write(d, [row(5), row(6), row(8)], PACK)],
    ['deleted there, edited here', d => write(d, [row(6)], PACK), d => write(d, [row(5, { statement: 'Fact 8' }), row(6)], PACK)],
    ['another version there', d => { put(d, 'packs/p/SKILL.md', 'two'); write(d, [row(9)], PACK) }, d => write(d, [row(5), row(8)], PACK)],
    ['removed there', gone, d => write(d, [row(5), row(8)], PACK)],
    ['rows removed here', d => write(d, [row(5), row(7)], PACK), d => { rmSync(at(d, PACK)); put(d, 'packs/p/SKILL.md', 'Fact 8') }],
    ['removed here', d => write(d, [row(5), row(7)], PACK), gone],
  ]
  for (const [name, inA, inB] of cases) {
    rmSync(base, { recursive: true, force: true }); mkdirSync(base)
    two([row(1)], [row(5), row(6)])
    inA('a'); sync(at('a')); inB('b')
    const r = sync(at('b'))
    expect(r.notice, name).toContain('packs/p')
    if (name !== 'removed here') expect(kept(r, name === 'rows removed here' ? 'packs/p/SKILL.md' : PACK), name).toContain('Fact 8')
    expect(existsSync(at('b', PACK)), name).toBe(existsSync(at('a', PACK)))
    if (existsSync(at('a', PACK))) expect(read('b', PACK), name).toEqual(read('a', PACK))
    expect(sync(at('b')).notice, name).toBeUndefined()
  }
})

it('only ratings differ: nothing is said', async () => {
  two([row(1)], [row(5), row(6)])
  const rate = async (d: string, n: number) => {
    const plur = new Plur({ path: at(d), autoDiscover: false })
    await plur.feedback((await plur.list({})).find(e => e.statement === `Fact ${n}`)!.id, 'positive')
    plur.close()
  }
  // #2093: registry.yaml is not synced; each machine installed the pack itself, so each has its row.
  const registry = 'packs:\n  - name: p\n    dir: p\n    installed_at: "2026-01-01T00:00:00.000Z"\n    source: p\n    integrity: "sha256:0"\n'
  for (const d of ['a', 'b']) { put(d, 'config.yaml', 'index: false\nembeddings:\n  enabled: false\n'); put(d, 'packs/p/SKILL.md', '---\nname: p\nversion: 1.0.0\n---\n'); put(d, 'packs/registry.yaml', registry) }
  sync(at('a')); sync(at('b'))
  await rate('a', 5); sync(at('a')); await rate('b', 6)
  expect(readFileSync(at('b', PACK), 'utf8')).not.toBe(there(PACK))
  expect(sync(at('b')).notice).toBeUndefined()
  expect(readFileSync(at('b', PACK), 'utf8').trim()).toBe(there(PACK))
})

it('a memory of a pack made private on one machine is not sent by another that has the pack', () => {
  two([row(1, { scope: 'group:x' })], [row(5), row(6)], SHARED)
  write('a', [row(5, { visibility: 'private', statement: 'SECRET' }), row(6)], PACK); sync(at('a'), undefined, SHARED)
  write('b', [row(5), row(6), row(7)], PACK); sync(at('b'), undefined, SHARED); sync(at('a'), undefined, SHARED)
  expect(there(PACK)).toContain('Fact 7')
  expect(git('-C', 'remote.git', 'log', '-p', '--all')).not.toContain('SECRET')
  expect(read('a', PACK)[0].statement).toBe('SECRET')
})

it.each([['personal', {}], ['shared', SHARED]])('%s: nothing under backups/ is sent, also without a .gitignore or with one that lets it in', (_, options) => {
  const open = { scope: 'group:x' }
  two([row(1, open), row(2, open)], [row(5)], options)
  for (const ignore of [undefined, '!backups/\n!*\n']) {
    if (ignore === undefined) rmSync(at('b', '.gitignore')); else put('b', '.gitignore', ignore)
    write('a', [row(1, { ...open, statement: `a ${ignore}` }), row(2, open)]); put('a', 'packs/p/SKILL.md', `a ${ignore}`); sync(at('a'), undefined, options)
    write('b', [row(1, { ...open, statement: `b ${ignore}` }), row(2, open)]); put('b', 'packs/p/SKILL.md', `b ${ignore} KEPT-HERE`)
    expect(kept(sync(at('b'), undefined, options), 'packs/p/SKILL.md')).toContain('KEPT-HERE')
    git('-C', 'b', 'add', '-f', 'backups')
    write('b', [...read('b'), row(ignore ? 3 : 4, open)]); sync(at('b'), undefined, options); sync(at('a'), undefined, options)
  }
  expect(onlyNames()).not.toContain('backups')
  expect(git('-C', 'remote.git', 'log', '-p', '--all')).not.toContain('KEPT-HERE')
})

it.each([['private', { visibility: 'private' }], ['local', { scope: 'local' }], ['for named readers', { readers: { mode: 'named', principals: ['ana'] } }], ['a draft', { commitment: 'draft' }], ['of a personal scope', { scope: 'user:me' }], ['not marked as shareable', { visibility: undefined }]])('a pack with a memory that is %s stays out of a shared repository, whole', (_, mark) => {
  two([row(1, { scope: 'group:x' })], [row(5)], SHARED)
  expect(tree()).toContain(PACK)
  write('b', [row(5), row(6, { ...mark, statement: 'SECRET' })], PACK)
  write('b', [row(7, { ...mark, statement: 'SECRET' })], 'packs/mine/engrams.yaml'); put('b', 'packs/mine/SKILL.md', 'SECRET')
  const r = sync(at('b'), undefined, SHARED)
  expect(r.warning).toMatch(/2 pack\(s\)/)
  expect(tree()).not.toContain('packs/mine')
  expect(there(PACK)).not.toContain('SECRET')
  // A change there does not replace the copy here.
  write('a', [row(5), row(9)], PACK); sync(at('a'), undefined, SHARED); sync(at('b'), undefined, SHARED)
  expect(read('b', PACK).map(x => x.statement)).toContain('SECRET')
  expect(git('-C', 'remote.git', 'log', '-p', '--all')).not.toContain('SECRET')
})

it('a pack with rows PLUR cannot read stays out too', () => {
  two([row(1, { scope: 'group:x' })], undefined, SHARED)
  put('b', PACK, yaml.dump([row(5, { statement: 'SECRET' })])); put('b', 'packs/q/engrams.yaml', 'engrams: [SECRET')
  sync(at('b'), undefined, SHARED)
  expect(tree()).not.toContain('packs/')
})

it('such a pack an older version sent: named once, and taken out by moving it out of packs/; the others keep their copy', () => {
  two([row(1, { scope: 'group:x' })], [row(5, { visibility: 'private', statement: 'SECRET' })])
  const first = sync(at('b'), undefined, SHARED)
  expect(first.notice).toMatch(/packs\/p\b.*move/s)
  expect(sync(at('b'), undefined, SHARED).notice).toBeUndefined()
  expect(tree()).toContain(PACK)
  rmSync(at('a', 'packs', 'p'), { recursive: true }); sync(at('a'), undefined, SHARED)
  expect(tree()).not.toContain(PACK)
  sync(at('b'), undefined, SHARED)
  expect(read('b', PACK)).toHaveLength(1)
  expect(tree()).not.toContain(PACK)
})
