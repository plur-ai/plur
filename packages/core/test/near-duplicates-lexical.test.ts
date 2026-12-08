/**
 * Without an embedding model, near-duplicates are scored by shared words and
 * reported as `lexical` (EXT-05e). The scale: 1 the same words, 0 none shared.
 */
import { afterEach, beforeEach, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { changeWarnings, Plur } from '../src/index.js'
import { lexicalSimilarity } from '../src/fts.js'

let root: string, plur: Plur
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'plur-lexical-'))
  writeFileSync(join(root, 'config.yaml'), 'index: false\nembeddings:\n  enabled: false\n')
  plur = new Plur({ path: root, autoDiscover: false })
})
afterEach(() => { plur.close(); rmSync(root, { recursive: true, force: true }) })

it.each([
  ['deploy staging before production', 'Deploy staging before production!', 1],
  ['deploy staging before production', 'deploy staging after production', 0.6],
  ['deploy staging', 'prefer tabs', 0],
])('%s / %s', (a, b, score) => expect(lexicalSimilarity(a, b)).toBeCloseTo(score, 1))

it('reports the closest memories with their score', async () => {
  const old = await plur.learn('Deploy staging before production')
  const same = await plur.nearDuplicates('deploy STAGING before production.')
  expect(same).toMatchObject({ mode: 'lexical', near_duplicates: [{ id: old.id, score: 1 }] })
  const added = await plur.learnAsync('Deploy staging before touching production')
  expect(added).toMatchObject({ decision: 'ADD', dedup: { mode: 'lexical', near_duplicates: [{ id: old.id }] } })
})

it('a statement past 600 characters gets a warning, one of 600 does not (#1784)', () => {
  expect(changeWarnings([], 'x'.repeat(600))).toEqual([])
  expect(changeWarnings([], 'x'.repeat(601))).toEqual([expect.stringMatching(/601 characters/)])
})
