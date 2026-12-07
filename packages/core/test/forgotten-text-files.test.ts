// The text of a forgotten memory leaves the change journal and the plan files PLUR wrote (#1942).
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur } from '../src/index.js'
import { changeJournalPath } from '../src/change-journal.js'
import { notePlanFile } from '../src/plan-files.js'

const SECRET = 'The otter project is codenamed marmalade'
let dir: string, out: string, plur: Plur, gone: string, kept: string
const plan = (name = 'plan.json') => join(out, name)
const write = (file: string, value: object) => { writeFileSync(file, JSON.stringify(value, null, 2), { mode: 0o600 }); notePlanFile(dir, file) }
const read = (file: string) => readFileSync(file, 'utf8')

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'plur-1942-')); out = mkdtempSync(join(tmpdir(), 'plur-1942-out-'))
  writeFileSync(join(dir, 'config.yaml'), 'embeddings:\n  enabled: false\nindex: false\n')
  plur = new Plur({ path: dir, autoDiscover: false })
  gone = (await plur.learn(SECRET, { scope: 'global' })).id
  kept = (await plur.learn('Badgers dig at night', { scope: 'global' })).id
})
afterEach(() => { plur.close(); for (const d of [dir, out]) rmSync(d, { recursive: true, force: true }) })

/** The ways a memory is forgotten. */
const ways: Array<[string, () => Promise<unknown>]> = [
  ['forget', () => plur.forget(gone, 'no', { force: true })],
  ['an update that retires it', async () => plur.updateEngram({ ...(await plur.rowForChange(gone))!, status: 'retired' })],
  ['a tension resolved against it', async () => {
    const { records } = await plur.recordTensions([{ id_a: gone, id_b: kept, statement_a: SECRET, statement_b: 'Badgers dig at night', confidence: 0.9, reason: 'x' }])
    await plur.resolveTension(records[0].id, kept)
  }],
]

describe.each(ways)('after %s', (_name, forget) => {
  it('a torn journal line that names nothing is gone', async () => {
    await plur.beginChange('test', {}).apply(tx => { tx.put({ ...tx.get(kept)!, tags: ['x'] }) })
    // Cut inside a merged text by a crash: no id, not the whole statement.
    appendFileSync(changeJournalPath(dir), `{"v":1,"state":"begun","id":"CHG-torn","meta":{"merged_statement":"${SECRET.slice(0, 35)}`)
    await forget()
    expect(read(changeJournalPath(dir))).not.toContain('marmal')
    expect(read(changeJournalPath(dir))).not.toContain(SECRET.slice(0, 35))
    expect(plur.listChanges()).toHaveLength(1)
  })

  it('plan files drop the entries about it and keep the rest', async () => {
    write(plan(), { kind: 'plur.rescope-plan', version: 1, items: [{ id: gone, statement: SECRET }, { id: kept, statement: 'Badgers dig at night' }], unmapped: { count: 1, ids: [gone] } })
    write(plan('clusters.json'), { kind: 'plur.consolidation-plan', clusters: [{ members: [{ id: kept }, { id: gone }], merged_statement: `${SECRET}, says the team` }, { members: [{ id: kept }] }] })
    await forget()
    for (const f of [plan(), plan('clusters.json')]) expect(read(f)).not.toContain('marmalade')
    expect(JSON.parse(read(plan())).items).toEqual([{ id: kept, statement: 'Badgers dig at night' }])
    expect(JSON.parse(read(plan('clusters.json'))).clusters).toHaveLength(1)
    if (process.platform !== 'win32') expect(statSync(plan()).mode & 0o777).toBe(0o600)
  })
})

it('touches only plan files PLUR wrote: not a link, not a file that became something else, not an unlisted one', async () => {
  const other = join(out, 'notes.json'), unlisted = join(out, 'unlisted.json')
  writeFileSync(other, JSON.stringify({ note: SECRET })); writeFileSync(unlisted, JSON.stringify({ kind: 'plur.rescope-plan', items: [{ id: gone, statement: SECRET }] }))
  notePlanFile(dir, other)
  write(plan('link.json'), { kind: 'plur.rescope-plan', items: [] })
  rmSync(plan('link.json')); symlinkSync(unlisted, plan('link.json'))
  write(plan('deleted.json'), { kind: 'plur.rescope-plan', items: [] }); rmSync(plan('deleted.json'))
  await plur.forget(gone, 'no', { force: true })
  for (const f of [other, unlisted]) expect(read(f)).toContain('marmalade')
  expect(existsSync(plan('deleted.json'))).toBe(false)
})

it('a memory that is still active after forget (saved several times) keeps its entries', async () => {
  await plur.learn(SECRET, { scope: 'global' })
  write(plan(), { kind: 'plur.rescope-plan', items: [{ id: gone, statement: SECRET }] })
  await plur.forget(gone)
  expect((await plur.rowForChange(gone))!.status).toBe('active')
  expect(read(plan())).toContain('marmalade')
})
