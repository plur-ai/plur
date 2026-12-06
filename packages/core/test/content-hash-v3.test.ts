// Normalizer v3 (#1102, #995): a comparison or a sign is part of what a statement says.
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import * as yaml from 'js-yaml'
import { MemoryPrimaryStore, Plur } from '../src/index.js'
import { computeContentHash, isHashable, legacyContentHash, normalizeStatement, sameContent } from '../src/content-hash.js'

const DIFFERENT: Array<[string, string]> = [
  ['roll back if error rate > 1%', 'roll back if error rate < 1%'],
  ['set retries to 5', 'set retries to -5'],
  ['retry when status != 200', 'retry when status = 200'],
  ['keep it >= 10', 'keep it <= 10'],
  ['keep it > 10', 'keep it >= 10'],
  ['cap at 10%', 'cap at 10'],
  ['write it in C++', 'write it in C'],
  ['retry 1-5 times', 'retry 15 times'],
  ['timeout is 1.5 seconds', 'timeout is 15 seconds'],
  ['错误率＞1%时回滚', '错误率＜1%时回滚'],
]
// Each pair was one memory under v2 and stays one.
const SAME: Array<[string, string]> = [
  ['Deploy on Mondays.', 'deploy on mondays'],
  ['error rate > 1%', 'error rate >1 %'],
  ['error rate ≥ 1%', 'error rate >= 1%'],
  ['use gpt-4 for e-mail', 'use gpt4 for email'],
  ['Released 2026-12-06', 'Released 2026/12/06'],
  ['Released 2026-12-06', 'Released 20261206'],
  ['build -> test', 'build → test'],
  ['build => test', 'build test'],
  ['- item one', 'item one'],
  ['> quoted rule', 'quoted rule'],
  ['React + Vite', 'React & Vite'],
  ['Budget is 1,000', 'Budget is 1000'],
  ['x === y', 'x == y'],
  ['错误率＞1%', '错误率>1%'],
]

describe('normalizeStatement v3', () => {
  it.each(DIFFERENT)('%s / %s are two statements', (a, b) => {
    expect(computeContentHash(a)).not.toBe(computeContentHash(b))
    expect(sameContent(a)!({ statement: b, content_hash: legacyContentHash(b) })).toBe(false)
  })
  it.each(SAME)('%s / %s stay one statement', (a, b) => {
    expect(normalizeStatement(a)).toBe(normalizeStatement(b))
  })
  it('composed and decomposed text are one statement', () => {
    const word = 'Café opens at 9'
    expect(computeContentHash(word)).toBe(computeContentHash(word.normalize('NFD')))
  })
  it('a long run of one character does not slow it down', () => {
    for (const run of [' ', '\n', '-', '=', '>', '1']) {
      const start = performance.now()
      normalizeStatement(`a${run.repeat(50_000)}b`)
      expect(performance.now() - start, JSON.stringify(run)).toBeLessThan(2_000)
    }
  })
  it('signs alone do not make a statement hashable', () => {
    for (const s of ['+++', '>= <=', '-%', '!!!']) expect(isHashable(s), s).toBe(false)
  })
})

describe('saving', () => {
  let root: string
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'plur-hash-v3-'))
    writeFileSync(join(root, 'config.yaml'), 'embeddings:\n  enabled: false\nindex: false\n')
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('the opposite rule is saved, not absorbed', async () => {
    const plur = new Plur({ path: root, autoDiscover: false })
    const a = await plur.learn('roll back if error rate > 1%', { scope: 'global' })
    const b = await plur.learn('roll back if error rate < 1%', { scope: 'global' })
    expect(b.id).not.toBe(a.id)
  })

  // What a 0.24 process writes while 0.25 runs, or a store nobody may migrate.
  const asOldVersion = () => {
    const file = join(root, 'engrams.yaml')
    const doc = yaml.load(readFileSync(file, 'utf8')) as { engrams: Array<{ statement: string; content_hash: string }> }
    for (const e of doc.engrams) e.content_hash = legacyContentHash(e.statement)
    writeFileSync(file, yaml.dump(doc))
  }

  it('a memory stored with the older hash is still recognised, so no duplicate appears', async () => {
    const a = await new Plur({ path: root, autoDiscover: false }).learn('roll back if error rate > 1%', { scope: 'global' })
    asOldVersion()
    const plur = new Plur({ path: root, autoDiscover: false })
    expect((await plur.learn('Roll back if error rate >1%.', { scope: 'global' })).id).toBe(a.id)
    expect((await plur.learn('roll back if error rate 1', { scope: 'global' })).id).not.toBe(a.id)
  })

  it('the same through a store with its own hash lookup', async () => {
    const store = new MemoryPrimaryStore()
    const plur = new Plur({ path: root, autoDiscover: false, store })
    const a = await plur.learn('roll back if error rate > 1%', { scope: 'global' })
    const rows = await store.load()
    for (const e of rows as Array<{ statement: string; content_hash?: string }>) e.content_hash = legacyContentHash(e.statement)
    await store.save(rows)
    expect((await plur.learn('roll back if error rate > 1%', { scope: 'global' })).id).toBe(a.id)
    expect((await plur.learn('roll back if error rate < 1%', { scope: 'global' })).id).not.toBe(a.id)
  })
})
