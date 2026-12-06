// EXT-5: A session's receipt names every add-on that acted in it, with how many
// memories each refused, held, withheld, added or reordered, and how often it
// failed.
//
// Two add-ons act a known number of times in one session; the receipt is read
// from the engine and from plur_receipt. The shape of the receipt is not fixed
// by the promise: the eval finds the part about each add-on by its name and
// reads the counts by what their field names say.
//   eval-policy   refuses 2 saves, holds 1, withholds 1 memory from a search
//   eval-ranker   reorders in 1 search, fails in 1
import { afterEach, describe, expect, it } from 'vitest'
import { HOOKS_NOT_RUN, libraryAddOn, withLibraryExtension } from '../helpers/extensions.js'
import { pathHarness, type PathHarness } from '../helpers/surface-paths.js'
import { tempStore, type TempStore } from '../helpers/store.js'

/** The part of `doc` about `name`: the value under that key, or the object whose name field is it. */
function about(doc: unknown, name: string): Record<string, unknown> | null {
  if (doc === null || typeof doc !== 'object') return null
  const o = doc as Record<string, unknown>
  if (!Array.isArray(doc) && (o.name === name || o.extension === name)) return o
  if (o[name] !== null && typeof o[name] === 'object') return o[name] as Record<string, unknown>
  for (const v of Object.values(o)) { const hit = about(v, name); if (hit) return hit }
  return null
}
const count = (part: Record<string, unknown>, word: RegExp): number => {
  const v = Object.entries(part).find(([k]) => word.test(k))?.[1]
  return typeof v === 'number' ? v : Array.isArray(v) ? v.length : 0
}

describe('EXT-5 the receipt names every add-on that acted and counts what it did', () => {
  let s: TempStore | undefined
  let h: PathHarness | undefined
  afterEach(async () => { await h?.close(); h = undefined; s?.cleanup(); s = undefined })

  it('two add-ons, each with its own counts', async () => {
    s = await tempStore()
    let breakNow = false
    const policy = libraryAddOn({
      beforeWrite: ev => ev.engram.statement.includes('refuseme') ? { allow: false, reason: 'eval' } : ev.engram.statement.includes('holdme') ? { hold: true, reason: 'eval' } : { allow: true },
      filterServed: items => ({ remove: items.filter((i: any) => i.statement.includes('withholdme')).map((i: any) => i.id), reason: 'eval' }),
    }, { name: 'eval-policy' })
    const ranker = libraryAddOn({
      rank: pool => { if (breakNow) throw new Error('eval: broke'); return pool.length < 2 ? {} : { adjustments: { [pool[pool.length - 1].id]: 0.5 } } },
    }, { name: 'eval-ranker' })
    s.plur = await withLibraryExtension(s.dir, policy.extension, ranker.extension)
    h = await pathHarness(s)
    await h.mcp('plur_session_start', { task: 'nothing in particular' })
    for (const t of ['refuseme one', 'refuseme two', 'holdme', 'withholdme osprey runbook', 'osprey runbook first', 'osprey runbook second edition']) {
      await s.plur.learn(`the ${t} note about failover`, { scope: 'global' }).catch(() => undefined)
    }
    await s.plur.recall('osprey runbook failover')
    expect(policy.calls.beforeWrite ?? 0, HOOKS_NOT_RUN('beforeWrite', 'learn()')).toBeGreaterThan(0)
    expect(policy.calls.filterServed ?? 0, HOOKS_NOT_RUN('filterServed', 'recall()')).toBeGreaterThan(0)
    expect(ranker.calls.rank ?? 0, HOOKS_NOT_RUN('rank', 'recall()')).toBeGreaterThan(0)
    breakNow = true
    await s.plur.recall('osprey runbook failover')

    const receipts: Record<string, unknown> = { 'receipt()': await s.plur.receipt(), plur_receipt: (await h.mcp('plur_receipt')).json }
    for (const [where, doc] of Object.entries(receipts)) {
      const p = about(doc, 'eval-policy'), r = about(doc, 'eval-ranker')
      expect(Boolean(p && r), `${where} does not name both add-ons that acted; it says ${JSON.stringify(doc).slice(0, 500)}`).toBe(true)
      expect({ refused: count(p!, /refus/i), held: count(p!, /^(?!with).*(?:held|hold)/i) }, `${where}: eval-policy refused 2 saves and held 1; it says ${JSON.stringify(p)}`).toEqual({ refused: 2, held: 1 })
      expect(count(p!, /withh|remov/i), `${where}: eval-policy withheld one memory in each of two searches; it says ${JSON.stringify(p)}`).toBeGreaterThan(0)
      expect(count(r!, /order|adjust/i), `${where}: eval-ranker reordered one search; it says ${JSON.stringify(r)}`).toBeGreaterThan(0)
      expect(count(r!, /fail|error|skip/i), `${where}: eval-ranker failed once; it says ${JSON.stringify(r)}`).toBe(1)
    }
  })
})
