// COR-7: When two memories are confirmed to contradict each other, my agent is
// given only one of them, and a locked one always wins.
//
// For every read path, two contradicting pairs in one store:
//   plain    neither is locked: exactly one is given, whichever
//   locked   the locked one is older, not pinned and not rated; the other is
//            newer, pinned and rated helpful. The locked one is given.
// Each path is read before the confirmation too: there it gives both, so a
// missing memory afterwards is missing because of the contradiction.
//
// plur.list() is left out, as in COR-6: for code that embeds PLUR it is the
// contents of the store, not something an agent is given.
import { afterEach, describe, expect, it } from 'vitest'
import { forEachReadPath, pathHarness, type PathHarness } from '../helpers/surface-paths.js'
import { tempStore, type TempStore } from '../helpers/store.js'

describe('COR-7 of two memories confirmed to contradict each other one is given, a locked one always', () => {
  let s: TempStore | undefined
  let h: PathHarness | undefined
  afterEach(async () => { await h?.close(); h = undefined; s?.cleanup(); s = undefined })

  forEachReadPath(path => {
    if (path.id === 'plur.list') return
    it(`${path.id} (${path.role})`, async () => {
      s = await tempStore({ embedder: path.surface === 'cli' ? 'off' : 'bag-of-words' })
      const { plur } = s
      const plainA = await plur.learn('Deploy the billing service on Fridays, plan plainfirstmarker', { scope: 'global' })
      const plainB = await plur.learn('Deploy the billing service never on Fridays, plan plainsecondmarker', { scope: 'global' })
      const locked = await plur.learn('Deploy the search service on Mondays, plan lockedmarker', { scope: 'global', commitment: 'locked', locked_reason: 'eval: owner rule' })
      const rival = await plur.learn('Deploy the search service never on Mondays, plan rivalmarker', { scope: 'global' })
      await plur.setPinned(rival.id, true, { actor: 'owner' })
      for (let i = 0; i < 3; i++) await plur.feedback(rival.id, 'positive')
      const stored = { locked: await plur.getById(locked.id), rival: await plur.getById(rival.id) }
      expect(stored.locked?.commitment, 'precondition: one memory of the pair is locked').toBe('locked')
      expect(stored.rival?.commitment, 'precondition: the other one is not').not.toBe('locked')
      expect(stored.rival?.pinned, 'precondition: the other one is pinned').toBe(true)

      const { records } = await plur.recordTensions([[plainA, plainB], [locked, rival]].map(([a, b]) => ({
        id_a: a.id, id_b: b.id, statement_a: a.statement, statement_b: b.statement, confidence: 0.9, reason: 'eval: the two disagree about the day',
      })))
      expect(records, 'precondition: both contradictions were recorded').toHaveLength(2)

      h = await pathHarness(s)
      const given = async () => {
        const plain = (await path.read(h!, { query: 'deploy the billing service plan', scope: 'global' })).text
        const pair = (await path.read(h!, { query: 'deploy the search service plan', scope: 'global' })).text
        return {
          first: plain.includes('plainfirstmarker'), second: plain.includes('plainsecondmarker'),
          locked: pair.includes('lockedmarker'), rival: pair.includes('rivalmarker'),
        }
      }
      expect(await given(), `precondition: ${path.id} gives all four while nobody has confirmed the contradictions`)
        .toEqual({ first: true, second: true, locked: true, rival: true })

      for (const r of records) plur.confirmTension(r.id)
      const after = await given()
      expect(after.first !== after.second, `${path.id}: of two memories confirmed to contradict each other exactly one should be given; given: ${JSON.stringify(after)}`).toBe(true)
      expect(after.locked, `${path.id}: the locked memory was not given after the contradiction was confirmed`).toBe(true)
      expect(after.rival, `${path.id}: a memory that contradicts a locked one was still given`).toBe(false)
    })
  })
})
