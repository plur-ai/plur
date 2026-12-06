// New history events name a memory by id and content hash, not by its words.
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur, readHistory, verifyChain } from '../src/index.js'
import { computeContentHash } from '../src/content-hash.js'
import * as embeddings from '../src/embeddings.js'

const SAID = 'The otter project is codenamed marmalade'
let dir: string, plur: Plur
const month = () => new Date().toISOString().slice(0, 7)
const raw = () => readFileSync(join(dir, 'history', `${month()}.jsonl`), 'utf8')
const of = (event: string) => readHistory(dir, month()).filter(e => e.event === event)

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'plur-history-words-'))
  writeFileSync(join(dir, 'config.yaml'), 'embeddings:\n  enabled: false\nindex: false\n')
  plur = new Plur({ path: dir, autoDiscover: false })
  await plur.ready()
})
afterEach(() => { vi.restoreAllMocks(); plur.close(); rmSync(dir, { recursive: true, force: true }) })

it('an absorbed duplicate', async () => {
  const { id } = await plur.learn(SAID, { scope: 'global' })
  await plur.learn(SAID, { scope: 'global' })
  expect(of('engram_duplicate_absorbed')).toMatchObject([{ engram_id: id, data: { matched_on: 'content_hash', content_hash: computeContentHash(SAID) } }])
  expect(raw()).not.toContain('marmalade')
})

it.each(['learn', 'learnAsync'] as const)('a near duplicate seen by %s', async way => {
  const old = await plur.learn('The otter project is codenamed plum', { scope: 'global' })
  vi.spyOn(embeddings, 'embeddingSearchWithScores').mockImplementation(async rows => rows.map(engram => ({ engram, score: 0.93 })) as never)
  if (way === 'learn') await plur.nearDuplicates(SAID, { scope: 'global' })
  else await plur.learnAsync(SAID, { scope: 'global' })
  expect(of('dedup_near_duplicate')[0]).toMatchObject({ engram_id: old.id, data: { content_hash: computeContentHash(SAID), top_score: 0.93 } })
  expect(raw()).not.toContain('marmalade')
})

it('a replacement the duplicate checker made', async () => {
  const old = await plur.learn('The otter project is codenamed plum', { scope: 'global' })
  const r = await plur.learnAsync(SAID, { scope: 'global', llm: async () => `DECISION: UPDATE\nTARGET: ${old.id}\nREASON: x` } as never)
  expect(r.decision).toBe('UPDATE')
  expect(of('engram_updated').find(e => e.data.superseded_by)).toMatchObject({ engram_id: old.id, data: { superseded_by: r.engram.id, content_hash: computeContentHash(SAID) } })
  expect(raw()).not.toContain('marmalade')
})

it('a contradiction; the views say nothing is withheld, and the chain is whole', async () => {
  const a = await plur.learn(SAID, { scope: 'global' })
  const b = await plur.learn('The otter project has no codename', { scope: 'global' })
  const { records } = await plur.recordTensions([{ id_a: a.id, id_b: b.id, statement_a: a.statement, statement_b: b.statement, confidence: 0.9, reason: 'marmalade against none' }])
  expect(records[0].reason, 'the open record keeps it').toContain('marmalade')
  expect(of('contradiction_detected')).toMatchObject([{ engram_id: a.id, data: { tension_id: records[0].id, engram_b: b.id } }])
  expect(raw()).not.toContain('marmalade')
  await plur.forget(a.id, 'no', { force: true })
  expect(JSON.stringify(plur.getEngramHistory(a.id))).not.toContain('text_withheld')
  expect(verifyChain(dir)).toMatchObject({ status: 'verified' })
})
