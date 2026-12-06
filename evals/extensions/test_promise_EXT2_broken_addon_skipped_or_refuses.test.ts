// EXT-2: When an add-on throws or passes its time limit, PLUR carries on: one
// that only watches or ranks is skipped, and a policy add-on's failure refuses
// that save or search rather than letting it through unchecked. The answer names
// the add-on.
//
// Each hook fails in both ways, through the engine and through the MCP tools.
//   watches or ranks   beforeServe (shaping), rank, afterServe: the memory is
//                      still found and given. afterWrite, outcome: the save and
//                      the rating still happen.
//   policy             beforeWrite: the save is refused and not kept.
//                      filterServed, beforeServe (policy): nothing is handed over.
// "The answer names the add-on" is checked where the answer is made after the
// hook: not for afterWrite and outcome, which run after the answer (design
// section 6) and are logged instead.
import { afterEach, describe, expect, it } from 'vitest'
import { ADDON, HOOKS_NOT_RUN, libraryAddOn, never, withLibraryExtension, type Hook } from '../helpers/extensions.js'
import { filesContaining } from '../helpers/every-way-of-saving.js'
import { pathHarness, type PathHarness } from '../helpers/surface-paths.js'
import { tempStore, type TempStore } from '../helpers/store.js'

const FACT = 'The ospreymarker runbook covers the database failover'
const QUERY = 'ospreymarker runbook database failover'
const FAIL = { throws: () => { throw new Error('eval: the add-on broke') }, 'passes its time limit': never }
/** Generous: the limits are 250 ms to 5 s. */
const AT_MOST_MS = 15_000

const answer = async (f: () => Promise<unknown>): Promise<string> => { try { return JSON.stringify(await f()) } catch (e) { return `error: ${(e as Error).message}` } }

describe('EXT-2 a failing add-on is skipped when it only watches or ranks, and refuses when it is a policy; the answer names it', () => {
  let s: TempStore | undefined
  let h: PathHarness | undefined
  afterEach(async () => { await h?.close(); h = undefined; s?.cleanup(); s = undefined })

  async function open(hook: Hook, fail: () => unknown, mode?: 'policy') {
    s = await tempStore()
    const id = (await s.plur.learn(FACT, { scope: 'global' })).id
    const addOn = libraryAddOn({ [hook]: fail }, mode ? { beforeServeMode: mode } : {})
    s.plur = await withLibraryExtension(s.dir, addOn.extension)
    h = await pathHarness(s)
    return { id, addOn }
  }
  const reads = (): Record<string, () => Promise<string>> => ({
    'recallWithMeta()': () => answer(() => s!.plur.recallWithMeta(QUERY)),
    'recallHybridWithMeta()': () => answer(() => s!.plur.recallHybridWithMeta(QUERY)),
    'inject()': () => answer(() => s!.plur.inject(QUERY, { budget: 2000 })),
    'plur_recall': () => answer(async () => (await h!.mcp('plur_recall', { query: QUERY })).text),
    'plur_inject_hybrid': () => answer(async () => (await h!.mcp('plur_inject_hybrid', { task: QUERY })).text),
  })
  const saves = (): Record<string, (t: string) => Promise<string>> => ({
    'learn()': t => answer(() => s!.plur.learn(t, { scope: 'global' })),
    'learnRouted()': t => answer(() => s!.plur.learnRouted(t, { scope: 'global' })),
    'learnBatch()': t => answer(async () => { const r = await s!.plur.learnBatch([{ statement: t, context: { scope: 'global' } }]); return { ...r, failures: r.failures.map(f => f.error) } }),
    'plur_learn': t => answer(async () => (await h!.mcp('plur_learn', { statement: t, scope: 'global' })).text),
  })
  const inTime = (t0: number, what: string) => expect(Date.now() - t0, `${what} waited for an add-on that never answers`).toBeLessThan(AT_MOST_MS)

  for (const [how, fail] of Object.entries(FAIL)) {
    for (const [hook, mode] of [['beforeServe', 'shape'], ['rank'], ['afterServe'], ['filterServed', 'policy'], ['beforeServe', 'policy']] as Array<[Hook, string?]>) {
      const policy = mode === 'policy'
      it(`${hook}${mode === 'policy' ? ' (policy)' : ''} ${how}: ${policy ? 'the search is refused' : 'the search carries on without it'}`, async () => {
        const { addOn } = await open(hook, fail, policy && hook === 'beforeServe' ? 'policy' : undefined)
        for (const [name, read] of Object.entries(reads())) {
          const before = addOn.calls[hook] ?? 0
          const t0 = Date.now()
          const got = await read()
          expect(addOn.calls[hook] ?? 0, HOOKS_NOT_RUN(hook, name)).toBeGreaterThan(before)
          inTime(t0, name)
          if (policy) expect(got, `${name}: the policy add-on failed, so nothing it would have checked may be handed over; the memory was`).not.toContain(FACT)
          else expect(got, `${name}: an add-on that only watches or ranks failed and took the search down with it; the answer was ${got.slice(0, 300)}`).toContain(FACT)
          expect(got, `${name}: the answer does not name the add-on that failed; it was ${got.slice(0, 400)}`).toContain(ADDON)
        }
      }, 120_000)
    }

    it(`beforeWrite ${how}: the save is refused, not kept, and the answer names the add-on`, async () => {
      const { addOn } = await open('beforeWrite', fail)
      for (const [name, save] of Object.entries(saves())) {
        const before = addOn.calls.beforeWrite ?? 0
        const t0 = Date.now()
        const got = await save(`the heronmarker note saved by ${name}`)
        expect(addOn.calls.beforeWrite ?? 0, HOOKS_NOT_RUN('beforeWrite', name)).toBeGreaterThan(before)
        inTime(t0, name)
        expect((await s!.plur.list()).map(e => e.statement).filter(t => t.includes('heronmarker')), `${name}: the policy add-on failed and the save went through unchecked`).toEqual([])
        expect(filesContaining(s!.dir, 'heronmarker'), `${name}: a refused save was written to disk`).toEqual([])
        expect(got, `${name}: the answer does not name the add-on that failed; it was ${got.slice(0, 400)}`).toContain(ADDON)
      }
    }, 120_000)

    it(`afterWrite and outcome ${how}: the save and the rating still happen`, async () => {
      s = await tempStore()
      const addOn = libraryAddOn({ afterWrite: fail, outcome: fail })
      s.plur = await withLibraryExtension(s.dir, addOn.extension)
      const t0 = Date.now()
      const e = await s.plur.learn(FACT, { scope: 'global' })
      await s.plur.inject(QUERY, { budget: 2000 })
      await s.plur.feedback(e.id, 'positive')
      inTime(t0, 'a save, an injection and a rating')
      const end = Date.now() + 2000
      while (Date.now() < end && !(addOn.calls.afterWrite && addOn.calls.outcome)) await new Promise(r => setTimeout(r, 20))
      expect(addOn.calls.afterWrite ?? 0, HOOKS_NOT_RUN('afterWrite', 'a save')).toBeGreaterThan(0)
      expect(addOn.calls.outcome ?? 0, HOOKS_NOT_RUN('outcome', 'a rating of something given')).toBeGreaterThan(0)
      const kept = await s.plur.getById(e.id)
      expect(kept?.statement, 'an add-on that only watches failed and the save was lost').toBe(FACT)
      expect(kept?.feedback_signals?.positive, 'an add-on that only watches failed and the rating was lost').toBe(1)
    }, 60_000)
  }
})
