// FDB-6: When two memories match my search equally, the one I rated helpful
// comes before the one I rated unhelpful, in keyword, meaning and combined
// search; an automatic rating moves a memory less than one rating of mine.
//
// Two memories with the same wording apart from one last word that is not in
// the query, so they match the query equally. The eval first checks they come
// back as the top two before any rating. Every ordering is then asked BOTH
// ways round, in two fresh stores with the ratings swapped: a search that
// ignores ratings returns the same order in both stores, so it cannot pass
// both by the luck of position.
//
// The three searches are the ones the engine exposes:
//   keyword   recall()          embeddings off
//   meaning   recallSemantic()  the deterministic bag-of-words embedder
//   combined  recallHybrid()    keyword + the same embedder
// A control proves the meaning arm really is answered by the embedder: with
// embeddings off it does not return the pair.
//
// Ratings go through the public feedback API. A rating of mine is
// feedback(id, signal); an automatic rating is the one the auto-rate hook
// sends, feedback(id, signal, undefined, { source: 'auto' }).
//
// "Less than one rating of mine", as orderings:
//   - one helpful rating of mine outranks one automatic helpful rating on an
//     equal memory;
//   - one automatic unhelpful rating does not outweigh one helpful rating of
//     mine: a memory carrying both still comes before an equal unrated one.
import { afterEach, describe, expect, it } from 'vitest'
import { tempStore, type EmbedderMode, type TempStore } from '../helpers/store.js'
import type { Plur } from '../../packages/core/src/index.js'

const QUERY = 'staging database password rotation'
const FIRST = 'Staging database password rotation happens every quarter per runbook alpha'
const SECOND = 'Staging database password rotation happens every quarter per runbook bravo'
const UNRELATED = ['Lunch orders go in the shared kitchen sheet', 'The office printer lives on the third floor']

type Search = 'keyword' | 'meaning' | 'combined'
const EMBEDDER: Record<Search, EmbedderMode> = { keyword: 'off', meaning: 'bag-of-words', combined: 'bag-of-words' }

async function search(plur: Plur, how: Search): Promise<string[]> {
  const found = how === 'keyword' ? await plur.recall(QUERY, { limit: 5 })
    : how === 'meaning' ? await plur.recallSemantic(QUERY, { limit: 5 })
      : await plur.recallHybrid(QUERY, { limit: 5 })
  return found.map(e => e.id)
}

describe('FDB-6 between equal matches, my helpful rating wins in every search; an automatic rating weighs less than mine', () => {
  const open: TempStore[] = []
  afterEach(() => { for (const s of open.splice(0)) s.cleanup() })

  /** A fresh store holding the equal pair plus two memories that do not match. */
  async function pair(how: Search): Promise<{ plur: Plur; first: string; second: string }> {
    const s = await tempStore({ embedder: EMBEDDER[how] })
    open.push(s)
    const first = await s.plur.learn(FIRST, { scope: 'global' })
    const second = await s.plur.learn(SECOND, { scope: 'global' })
    for (const u of UNRELATED) await s.plur.learn(u, { scope: 'global' })
    expect(first.id, 'precondition: the two statements were saved as two separate memories').not.toBe(second.id)
    const before = await search(s.plur, how)
    expect([...before.slice(0, 2)].sort(),
      `precondition: before any rating, ${how} search should return the two equal memories as its top two; it returned ${JSON.stringify(before)}`)
      .toEqual([first.id, second.id].sort())
    return { plur: s.plur, first: first.id, second: second.id }
  }

  /**
   * Apply `rate` so that `winner` is the memory expected first, then search.
   * Run once with the first-saved memory as the winner and once with the
   * second-saved one, each in its own store.
   */
  async function bothWays(
    how: Search,
    rate: (plur: Plur, winner: string, loser: string) => Promise<void>,
  ): Promise<Array<{ winnerWas: string; winner: string; loser: string; order: string[] }>> {
    const out = []
    for (const winnerWas of ['saved first', 'saved second'] as const) {
      const p = await pair(how)
      const [winner, loser] = winnerWas === 'saved first' ? [p.first, p.second] : [p.second, p.first]
      await rate(p.plur, winner, loser)
      out.push({ winnerWas, winner, loser, order: await search(p.plur, how) })
    }
    return out
  }

  function expectWinnerFirst(runs: Awaited<ReturnType<typeof bothWays>>, how: Search, what: string): void {
    for (const r of runs) {
      expect(r.order, `${how} search no longer returns both memories after rating; it returned ${JSON.stringify(r.order)}`)
        .toEqual(expect.arrayContaining([r.winner, r.loser]))
      expect(r.order.indexOf(r.winner) < r.order.indexOf(r.loser),
        `${how} search, ${what} (the memory ${r.winnerWas}): expected it first, but the order was ` +
        `${JSON.stringify(r.order)} with it at place ${r.order.indexOf(r.winner) + 1} and the other at place ${r.order.indexOf(r.loser) + 1}. ` +
        `Ratings did not decide the order between two equal matches.`)
        .toBe(true)
    }
  }

  for (const how of ['keyword', 'meaning', 'combined'] as const) {
    it(`${how} search: the memory I rated helpful comes before the equal one I rated unhelpful`, async () => {
      const runs = await bothWays(how, async (plur, winner, loser) => {
        await plur.feedback(winner, 'positive')
        await plur.feedback(loser, 'negative')
      })
      expectWinnerFirst(runs, how, 'the memory I rated helpful against the one I rated unhelpful')
    })
  }

  it('control: the meaning search is answered by the meaning model, not by keywords (embeddings off: the pair is not returned)', async () => {
    const s = await tempStore({ embedder: 'off' })
    open.push(s)
    const first = await s.plur.learn(FIRST, { scope: 'global' })
    const second = await s.plur.learn(SECOND, { scope: 'global' })
    let found: string[] = []
    try { found = (await s.plur.recallSemantic(QUERY, { limit: 5 })).map(e => e.id) } catch { found = [] }
    expect(found.includes(first.id) && found.includes(second.id),
      `expected meaning search with embeddings off NOT to return the pair (otherwise the meaning arm above measures keyword search); it returned ${JSON.stringify(found)}`)
      .toBe(false)
  })

  for (const how of ['keyword', 'meaning', 'combined'] as const) {
    it(`${how} search: one helpful rating of mine outranks one automatic helpful rating on an equal memory`, async () => {
      const runs = await bothWays(how, async (plur, winner, loser) => {
        await plur.feedback(winner, 'positive')
        await plur.feedback(loser, 'positive', undefined, { source: 'auto' })
      })
      expectWinnerFirst(runs, how, 'the memory with my helpful rating against the one with an automatic helpful rating')
    })

    it(`${how} search: an automatic unhelpful rating does not outweigh my helpful rating`, async () => {
      const runs = await bothWays(how, async (plur, winner) => {
        await plur.feedback(winner, 'positive')
        await plur.feedback(winner, 'negative', undefined, { source: 'auto' })
      })
      expectWinnerFirst(runs, how, 'the memory with my helpful rating and one automatic unhelpful rating against an equal unrated one')
    })
  }
})
