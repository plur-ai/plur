/**
 * A memory that was replaced is not given on any way of reading, as long as its
 * replacement can be given to the same asker (#203). `include_replaced` shows
 * it, marked. A confirmed contradiction is applied the same way: one side is
 * given.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur } from '../src/index.js'
import type { Engram } from '../src/schemas/engram.js'
import type { RecallOptions } from '../src/types.js'

const dirs: string[] = []
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })

function open(opts: { index?: boolean; mode?: 'unified' | 'legacy'; now?: () => Date } = {}): Plur {
  const dir = mkdtempSync(join(tmpdir(), 'plur-replaced-'))
  dirs.push(dir)
  writeFileSync(join(dir, 'config.yaml'), `embeddings:\n  enabled: false\nindex: ${opts.index ?? false}\ninjection:\n  mode: ${opts.mode ?? 'unified'}\n`)
  return new Plur({ path: dir, autoDiscover: false, ...(opts.now ? { now: opts.now } : {}) })
}

const READS: Array<[string, (p: Plur, q: string, o?: RecallOptions) => Promise<Engram[]>]> = [
  ['recall', (p, q, o) => p.recall(q, o)],
  ['recallHybrid', (p, q, o) => p.recallHybrid(q, o)],
  ['recallAutoSearch', async (p, q, o) => (await p.recallAutoSearch(q, o)).results],
  ['list', (p, _q, o) => p.list({ include_replaced: false, ...o })],
]
const ids = (rows: Engram[]) => rows.map(e => e.id)
const Q = 'deploy zorbex'

describe('a replaced memory is hidden when its replacement can be given', () => {
  for (const index of [false, true]) {
    for (const [name, read] of READS) {
      it(`${name} (index: ${index}): gives the correction only, and both with include_replaced`, async () => {
        const plur = open({ index })
        const old = await plur.learn('Deploy zorbex with the ftp script', { scope: 'global' })
        const neu = await plur.learn('Deploy zorbex with the release pipeline', { scope: 'global', supersedes: [old.id] })
        expect(ids(await read(plur, Q))).toEqual([neu.id])
        expect(ids(await read(plur, Q, { include_replaced: true })).sort()).toEqual([old.id, neu.id].sort())
      })

      it(`${name} (index: ${index}): keeps the old memory when the correction cannot be given here`, async () => {
        const plur = open({ index })
        const old = await plur.learn('Deploy zorbex with the ftp script', { scope: 'global' })
        await plur.learn('Deploy zorbex with the release pipeline', { scope: 'project:other', supersedes: [old.id] })
        expect(ids(await read(plur, Q, { scope: 'project:mine' }))).toEqual([old.id])
        expect(ids(await read(plur, Q, { scopes: ['global'] }))).toEqual([old.id])
      })
    }
  }

  it('a draft correction does not hide the memory it wants to replace', async () => {
    const plur = open()
    const old = await plur.learn('Deploy zorbex with the ftp script', { scope: 'global' })
    await plur.learn('Deploy zorbex with the release pipeline', { scope: 'global', supersedes: [old.id], commitment: 'draft' })
    expect(ids(await plur.recall(Q))).toContain(old.id)
  })

  it('a correction in another domain still counts in a search by domain', async () => {
    const plur = open()
    const old = await plur.learn('Deploy zorbex with the ftp script', { scope: 'global', domain: 'ops' })
    await plur.learn('Deploy zorbex with the release pipeline', { scope: 'global', domain: 'release', supersedes: [old.id] })
    expect(ids(await plur.list({ domain: 'ops', include_replaced: false }))).toEqual([])
  })

  it('a lookup by id gives the correction\'s id, and the old text only when asked', async () => {
    const plur = open()
    const old = await plur.learn('Deploy zorbex with the ftp script', { scope: 'global' })
    const neu = await plur.learn('Deploy zorbex with the release pipeline', { scope: 'global', supersedes: [old.id] })
    expect(ids(await plur.getByIds([old.id, neu.id]))).toEqual([neu.id])
    expect(ids(await plur.getByIds([old.id], { include_replaced: true }))).toEqual([old.id])
  })

  for (const mode of ['unified', 'legacy'] as const) {
    it(`${mode} injection: the wording of the prompt does not bring a replaced memory back`, async () => {
      const plur = open({ mode })
      const old = await plur.learn('Deploy zorbex with the ftp script', { scope: 'global' })
      const neu = await plur.learn('Deploy zorbex with the release pipeline', { scope: 'global', supersedes: [old.id] })
      const given = (await plur.inject('how was zorbex deploy done before, previously, in the old days')).injected_ids
      expect(given).toContain(neu.id)
      expect(given).not.toContain(old.id)
    })
  }
})

describe('a confirmed contradiction: one side is given', () => {
  const day = (n: number) => new Date(Date.UTC(2026, 0, n, 12))
  async function pair(plur: Plur, setNow: (d: Date) => void, a: Record<string, unknown> = {}, b: Record<string, unknown> = {}) {
    setNow(day(1))
    const older = await plur.learn('Zorbex deploys happen on Fridays', { scope: 'global', ...a })
    setNow(day(5))
    const newer = await plur.learn('Zorbex deploys never happen on Fridays', { scope: 'global', ...b })
    const { records } = await plur.recordTensions([{
      id_a: older.id, id_b: newer.id, statement_a: older.statement, statement_b: newer.statement, confidence: 0.9, reason: 'they disagree',
    }])
    return { older, newer, tension: records[0].id }
  }
  const setup = (mode: 'unified' | 'legacy' = 'unified') => {
    let now = day(1)
    return { plur: open({ mode, now: () => now }), setNow: (d: Date) => { now = d } }
  }
  const QT = 'zorbex deploys Fridays'

  it('an unreviewed detection hides nothing', async () => {
    const { plur, setNow } = setup()
    const { older, newer } = await pair(plur, setNow)
    expect(ids(await plur.recall(QT)).sort()).toEqual([older.id, newer.id].sort())
  })

  for (const mode of ['unified', 'legacy'] as const) {
    it(`once confirmed, the newer side is given in search and ${mode} injection, and the other side's text is not quoted`, async () => {
      const { plur, setNow } = setup(mode)
      const { older, newer, tension } = await pair(plur, setNow)
      plur.confirmTension(tension)
      expect(ids(await plur.recall(QT))).toEqual([newer.id])
      expect(ids(await plur.recall(QT, { include_replaced: true })).sort()).toEqual([older.id, newer.id].sort())
      const result = await plur.inject(QT)
      expect(result.injected_ids).toEqual([newer.id])
      expect(result.warnings?.join('\n')).toContain(tension)
      expect(result.warnings?.join('\n')).not.toContain(older.statement)
    })
  }

  it('a locked side always wins, and so does a pinned one over one that is not', async () => {
    for (const keep of [{ commitment: 'locked' }, { pinned: true }]) {
      const { plur, setNow } = setup()
      const { older, tension } = await pair(plur, setNow, keep)
      plur.confirmTension(tension)
      expect(ids(await plur.recall(QT))).toEqual([older.id])
    }
  })

  it('two locked sides, and rules of two different projects, are both given', async () => {
    for (const [a, b] of [[{ commitment: 'locked' }, { commitment: 'locked' }], [{ scope: 'project:a' }, { scope: 'project:b' }]]) {
      const { plur, setNow } = setup()
      const { older, newer, tension } = await pair(plur, setNow, a, b)
      plur.confirmTension(tension)
      expect(ids(await plur.recall(QT)).sort()).toEqual([older.id, newer.id].sort())
    }
  })

  it('asked in a project, the project\'s own rule wins over a newer general one', async () => {
    const { plur, setNow } = setup()
    const { older, newer, tension } = await pair(plur, setNow, { scope: 'project:a' })
    plur.confirmTension(tension)
    expect(ids(await plur.recall(QT, { scope: 'project:a' }))).toEqual([older.id])
    expect(ids(await plur.recall(QT))).toEqual([newer.id])
  })

  it('a resolution whose winner is neither side hides neither', async () => {
    const { plur, setNow } = setup()
    const { older, newer, tension } = await pair(plur, setNow)
    plur._mutateTension(tension, r => { r.status = 'resolved'; r.resolved_by = 'ENG-2020-01-01-001' })
    expect(ids(await plur.recall(QT)).sort()).toEqual([older.id, newer.id].sort())
  })

  it('dismissing the contradiction brings the hidden side back', async () => {
    const { plur, setNow } = setup()
    const { older, newer, tension } = await pair(plur, setNow)
    plur.confirmTension(tension)
    expect(ids(await plur.recall(QT))).toEqual([newer.id])
    plur.dismissTension(tension)
    expect(ids(await plur.recall(QT))).toContain(older.id)
  })
})
