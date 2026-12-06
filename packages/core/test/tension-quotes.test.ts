// No tension record quotes a memory that was forgotten or replaced.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFileSync } from 'child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import * as yaml from 'js-yaml'
import { Plur, runMigrations } from '../src/index.js'

const SECRET = 'The otter project is codenamed marmalade'
let dir: string, plur: Plur, gone: string, kept: string, tension: string
const file = () => readFileSync(join(dir, 'tensions.yaml'), 'utf8')
const records = () => yaml.load(file()) as any[]
const open = (o: object = {}) => new Plur({ path: dir, autoDiscover: false, ...o })

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'plur-quotes-'))
  writeFileSync(join(dir, 'config.yaml'), 'embeddings:\n  enabled: false\nindex: false\n')
  plur = open()
  await plur.ready()
  gone = (await plur.learn(SECRET, { scope: 'global' })).id
  kept = (await plur.learn('The otter project has no codename', { scope: 'global' })).id
  const { records: r } = await plur.recordTensions([{ id_a: gone, id_b: kept, statement_a: SECRET, statement_b: 'The otter project has no codename', confidence: 0.9, reason: 'marmalade against none' }])
  tension = r[0].id
})
afterEach(() => { plur.close(); rmSync(dir, { recursive: true, force: true }) })

const ways: Array<[string, () => Promise<unknown>]> = [
  ['a forget', () => plur.forget(gone, 'no', { force: true })],
  ['an update that retires it', async () => plur.updateEngram({ ...(await plur.rowForChange(gone))!, status: 'retired' })],
  ['a memory that replaces it', () => plur.learn('The otter project is codenamed plum', { scope: 'global', supersedes: [gone] })],
  ['a resolution against it', () => plur.resolveTension(tension, kept)],
]
it.each(ways)('%s drops the quote and the reason; ids, the other side and the resolution stay', async (name, change) => {
  await change()
  expect(file()).not.toContain('marmalade')
  expect(records()).toMatchObject([{
    id: tension, engram_a: gone, engram_b: kept, statement_b: 'The otter project has no codename',
    status: name.startsWith('a resolution') ? 'resolved' : 'detected', ...(name.startsWith('a resolution') ? { resolved_by: kept } : {}),
  }])
  expect(plur.listTensions()).toHaveLength(1)
})

it('a memory saved several times and forgotten once keeps its quote', async () => {
  await plur.learn(SECRET, { scope: 'global' })
  await plur.forget(gone)
  expect(file()).toContain('marmalade')
})

describe('quotes an older version left', () => {
  /** A 0.24 store: the memory is forgotten, the record still quotes it. */
  const legacy = async (compacted = false) => {
    const before = file()
    await plur.forget(gone, 'no', { force: true })
    if (compacted) await plur.compact()
    writeFileSync(join(dir, 'tensions.yaml'), before + `- id: broken\n  engram_a: ${gone}\n  statement_a: ${SECRET}\n`)
    writeFileSync(join(dir, 'candidates.yaml'), yaml.dump([{ engram_a: gone, engram_b: kept, statement_a: SECRET, reason: 'marmalade' }]))
    rmSync(join(dir, 'cache', 'quotes-checked'), { force: true })
  }
  const clean = () => {
    expect(file()).not.toContain('marmalade')
    expect(readFileSync(join(dir, 'candidates.yaml'), 'utf8')).not.toContain('marmalade')
    expect(records()).toHaveLength(2)
  }

  it.each([false, true])('are gone once the server has opened the store (compacted: %s)', async compacted => {
    await legacy(compacted)
    await open({ readonly: true }).ready()
    expect(file()).toContain('marmalade')
    await open({ autoMigrate: true }).ready()
    clean()
  })

  it('are gone after `plur migrate`, also on an up-to-date store', async () => {
    await legacy()
    runMigrations(join(dir, 'engrams.yaml'), join(dir, 'config.yaml'))
    clean()
  })

  it('compact cleans them', async () => {
    await legacy()
    await plur.compact()
    clean()
  })
})

it('a memory forgotten while a scan ran is not quoted', async () => {
  const other = (await plur.learn('Otters eat fish', { scope: 'global' })).id
  await plur.forget(gone, 'no', { force: true })
  await plur.recordTensions([{ id_a: other, id_b: gone, statement_a: 'Otters eat fish', statement_b: SECRET, confidence: 0.9, reason: 'marmalade' }])
  expect(records()).toHaveLength(2)
  expect(file()).not.toContain('marmalade')
})

it('a sync does not bring back a quote, nor keep one another machine recorded', async () => {
  const bare = mkdtempSync(join(tmpdir(), 'plur-quotes-remote-')), there = mkdtempSync(join(tmpdir(), 'plur-quotes-b-'))
  const git = (...a: string[]) => execFileSync('git', a, { stdio: 'pipe' })
  let b: Plur | undefined
  try {
    git('init', '--bare', bare)
    await plur.sync(bare)
    rmSync(there, { recursive: true })
    git('clone', '-b', git('-C', dir, 'branch', '--show-current').toString().trim(), bare, there)
    writeFileSync(join(there, 'config.yaml'), 'embeddings:\n  enabled: false\nindex: false\n')
    b = new Plur({ path: there, autoDiscover: false })
    const other = (await b.learn('Otters eat fish', { scope: 'global' })).id
    await b.recordTensions([{ id_a: other, id_b: gone, statement_a: 'Otters eat fish', statement_b: SECRET, confidence: 0.9, reason: 'marmalade' }])
    await b.sync()
    await plur.forget(gone, 'no', { force: true })
    await plur.sync()
    expect(records()).toHaveLength(2)
    expect(file()).not.toContain('marmalade')
    await plur.sync()
    await b.sync()
    expect(readFileSync(join(there, 'tensions.yaml'), 'utf8')).not.toContain('marmalade')
  } finally { b?.close(); rmSync(bare, { recursive: true, force: true }); rmSync(there, { recursive: true, force: true }) }
})
