// Removing records leaves a chained event, and verify names the removal (#1103).
import { afterEach, beforeEach, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur } from '../src/index.js'
import { emitCheckpoint, readHistory, listHistoryMonths } from '../src/history.js'
import { computeRecordHashV1 } from '../src/session-manifest.js'
import { verifyChain } from '../src/verify-chain.js'

let dir: string, plur: Plur
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'plur-removal-'))
  writeFileSync(join(dir, 'config.yaml'), 'embeddings:\n  enabled: false\nindex: false\nprovenance:\n  identity: local:ana\n')
  plur = new Plur({ path: dir, autoDiscover: false })
})
afterEach(() => { plur.close(); rmSync(dir, { recursive: true, force: true }) })
const events = (name: string) => listHistoryMonths(dir).flatMap(m => readHistory(dir, m)).filter(e => e.event === name)
const verified = () => {
  const v = verifyChain(dir)
  if (v.status === 'cannot_verify') throw new Error(v.reason)
  return v.result
}

it('compact inside a checkpointed period: verify is ok and names what was removed, by whom and when', async () => {
  await plur.learn('A fact that stays', { scope: 'global' })
  const gone = await plur.learn('A fact that goes', { scope: 'global' })
  await plur.forget(gone.id, 'outdated', { force: true })
  emitCheckpoint(dir, join(dir, 'engrams.yaml'), 'cli')
  const row = (await plur.rowForChange(gone.id))!
  await plur.compact()

  const [event] = events('store_compacted')
  expect(event.data.removed).toEqual([{ id: gone.id, record_hash: computeRecordHashV1(row), content_hash: row.content_hash, created_at: row.created_at }])
  expect(event.reason).toContain('compact')
  expect(JSON.stringify(event)).not.toContain('A fact that goes')
  const r = verified()
  expect(r.ok).toBe(true)
  expect(r.removals).toEqual([{ kind: 'compacted', engram_ids: [gone.id], at: event.timestamp, by: 'local:ana', reason: event.reason, month: event.timestamp.slice(0, 7), index: expect.any(Number) }])
})

it('purging old conflict links leaves an event with the ids, and verify names it', async () => {
  const a = await plur.learn('One fact', { scope: 'global' })
  const b = await plur.learn('Another fact', { scope: 'global' })
  const rows = await plur.primaryStore.load()
  rows.find(e => e.id === a.id)!.relations = { broader: [], narrower: [], related: [], conflicts: [b.id], supersedes: [], superseded_by: [] }
  await plur.primaryStore.save(rows)
  await plur.purgeTensions()
  const [event] = events('conflicts_purged')
  expect(event.data).toMatchObject({ engram_ids: [a.id], links: 1 })
  expect(verified().removals).toMatchObject([{ kind: 'conflicts', engram_ids: [a.id], by: 'local:ana' }])
  // Nothing to purge: no event.
  await plur.purgeTensions()
  expect(events('conflicts_purged')).toHaveLength(1)
})

it('a history with no removals reports none', async () => {
  await plur.learn('One fact', { scope: 'global' })
  expect(verified().removals).toEqual([])
})
