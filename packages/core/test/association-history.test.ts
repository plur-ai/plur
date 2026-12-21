// A recall that changes co-access links leaves a record of each strength, so a link's development can be read back (#2061).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur, readAssociationHistory, verifyChain } from '../src/index.js'
import { appendHistory, listHistoryMonths, readHistory, type HistoryEvent } from '../src/history.js'

let dir: string
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'plur-assoc-history-')) })
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

const open = (opts: Record<string, unknown> = {}) => new Plur({ path: dir, ...opts })
const events = (): HistoryEvent[] => listHistoryMonths(dir).flatMap(m => readHistory(dir, m)).filter(e => e.event === 'associations_changed')
const pair = async (plur: Plur) => [
  await plur.learn('Redis is used for the caching layer', { scope: 'global' }),
  await plur.learn('Redis requires memory monitoring', { scope: 'global' }),
]

describe('recording', () => {
  it('names each new link with no earlier strength, then each rise with both values', async () => {
    const plur = open()
    const [a, b] = await pair(plur)
    await plur.recall('Redis caching memory')
    await plur.recall('Redis caching memory')
    const [first, second] = events()
    expect(events()).toHaveLength(2)
    expect(first.engram_id).toBe('')
    expect(first.data.links).toEqual(expect.arrayContaining([[a.id, b.id, null, 0.3], [b.id, a.id, null, 0.3]]))
    expect(second.data.links).toEqual(expect.arrayContaining([[a.id, b.id, 0.3, 0.35], [b.id, a.id, 0.3, 0.35]]))
    expect(first.data.links).toHaveLength(2)
  })

  it('holds ids and numbers only', async () => {
    const plur = open()
    await pair(plur)
    await plur.recall('Redis caching memory')
    expect(Object.keys(events()[0].data)).toEqual(['links'])
    expect(JSON.stringify(events()[0])).not.toMatch(/Redis|caching|global/)
  })

  it('records nothing once every link is at its ceiling', async () => {
    const plur = open()
    await pair(plur)
    for (let i = 0; i < 18; i++) await plur.recall('Redis caching memory')
    const list = events()
    expect(list).toHaveLength(14) // 0.30 to 0.95 in steps of 0.05
    expect((list.at(-1)!.data.links as unknown[][])[0][3]).toBe(0.95)
  })

  it('records nothing for a single result, with co-access off, or from a read-only engine', async () => {
    const plur = open()
    const [a] = await pair(plur)
    await plur.recall('caching layer', { limit: 1 })
    expect(a.id).toBeTruthy()
    await open({ readonly: true }).recall('Redis caching memory')
    writeFileSync(join(dir, 'config.yaml'), 'injection:\n  co_access: false\n')
    await open().recall('Redis caching memory')
    expect(events()).toEqual([])
  })

  it('records nothing when the store write fails', async () => {
    const plur = open()
    await pair(plur)
    const store = plur._storeAt(join(dir, 'engrams.yaml'))
    const failing = vi.fn(async () => { throw new Error('disk full') })
    if (store.updateMany) store.updateMany = failing
    plur._writeEngrams = failing
    await plur.recall('Redis caching memory').catch(() => {})
    expect(failing).toHaveBeenCalled()
    expect(events()).toEqual([])
  })

  it('keeps the history chain verifiable', async () => {
    const plur = open()
    await pair(plur)
    await plur.recall('Redis caching memory')
    expect(verifyChain(dir)).toMatchObject({ status: 'verified', result: { ok: true, verified_events: 3 } })
  })
})

describe('reading', () => {
  const write = (timestamp: string, links: unknown) => appendHistory(dir, { event: 'associations_changed', engram_id: '', timestamp, data: { links } as Record<string, unknown> })

  it('gives one series per direction, in time order across months', () => {
    write('2026-10-31T10:00:00.000Z', [['A', 'B', null, 0.3]])
    write('2026-11-02T10:00:00.000Z', [['A', 'B', 0.3, 0.35], ['B', 'A', 0.5, 0.55]])
    expect(readAssociationHistory(dir)).toEqual([
      { source: 'A', target: 'B', points: [{ at: '2026-10-31T10:00:00.000Z', was: null, strength: 0.3 }, { at: '2026-11-02T10:00:00.000Z', was: 0.3, strength: 0.35 }] },
      { source: 'B', target: 'A', points: [{ at: '2026-11-02T10:00:00.000Z', was: 0.5, strength: 0.55 }] },
    ])
  })

  it('skips malformed lines, links and times, and reads an empty store as no history', () => {
    expect(readAssociationHistory(dir)).toEqual([])
    write('2026-11-02T10:00:00.000Z', [['A', 'B', null, 0.3], ['A', 'B', null], 'x', ['A', 5, null, 0.3], ['A', 'C', null, 7], ['A', 'D', 'x', 0.4]])
    write('not a time', [['A', 'E', null, 0.3]])
    write('2026-11-03T10:00:00.000Z', 'nothing')
    appendFileSync(join(dir, 'history', '2026-11.jsonl'), '{"event":"associations_changed"\n{"event":"associations_changed"}\nnull\n')
    expect(readAssociationHistory(dir).map(s => s.target)).toEqual(['B'])
  })
})

it('plur.associationHistory reads the store it was opened on', async () => {
  const plur = open()
  const [a, b] = await pair(plur)
  await plur.recall('Redis caching memory')
  const series = plur.associationHistory().find(s => s.source === a.id && s.target === b.id)
  expect(series?.points.map(p => p.strength)).toEqual([0.3])
})
