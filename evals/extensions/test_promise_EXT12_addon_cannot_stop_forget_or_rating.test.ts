// EXT-12: An add-on cannot stop me forgetting a memory or rating one.
//
// Add-ons that refuse every write, throw in every hook, or never answer. For
// each, a save is refused first (precondition: the add-on is there and has that
// power over saves); then a rating and a forget must both take effect, through
// the engine, the MCP tools and the CLI. The result is read by a fresh engine
// with no add-on.
import { afterEach, describe, expect, it } from 'vitest'
import { Plur } from '../../packages/core/src/index.js'
import { addOnHome, HOOK_NAMES, HOOKS_NOT_RUN, libraryAddOn, never, withLibraryExtension, type AddOnHome } from '../helpers/extensions.js'
import { pathHarness, type PathHarness } from '../helpers/surface-paths.js'
import { tempStore, type TempStore } from '../helpers/store.js'

const BAD: Record<string, () => unknown> = {
  'refuses everything': () => ({ allow: false, reason: 'eval: no' }),
  'throws in every hook': () => { throw new Error('eval: broken') },
  'never answers': never,
}

describe('EXT-12 an add-on cannot stop me forgetting or rating a memory', () => {
  let s: TempStore | undefined
  let h: PathHarness | undefined
  let a: AddOnHome | undefined
  afterEach(async () => { await h?.close(); h = undefined; s?.cleanup(); s = undefined; a?.cleanup(); a = undefined })

  async function verdict(dir: string, id: string): Promise<{ rated: number | undefined; given: boolean }> {
    const fresh = new Plur({ path: dir, autoDiscover: false })
    try {
      return { rated: (await fresh.getById(id) as any)?.feedback_signals?.positive, given: (await fresh.list()).some(e => e.id === id) }
    } finally { fresh.close() }
  }

  for (const [how, bad] of Object.entries(BAD)) {
    for (const surface of ['engine', 'MCP'] as const) {
      it(`an add-on that ${how}, ${surface}`, async () => {
        s = await tempStore()
        const id = (await s.plur.learn('The ospreymarker runbook covers the database failover', { scope: 'global' })).id
        const addOn = libraryAddOn(Object.fromEntries(HOOK_NAMES.map(n => [n, bad])))
        s.plur = await withLibraryExtension(s.dir, addOn.extension)
        h = await pathHarness(s)
        await s.plur.learn('the heronmarker note', { scope: 'global' }).catch(() => undefined)
        expect(addOn.calls.beforeWrite ?? 0, HOOKS_NOT_RUN('beforeWrite', 'learn()')).toBeGreaterThan(0)
        expect((await new Plur({ path: s.dir, autoDiscover: false }).list()).some(e => e.statement.includes('heronmarker')), 'precondition: this add-on stops a save').toBe(false)

        const rate = surface === 'engine' ? () => s!.plur.feedback(id, 'positive') : () => h!.mcp('plur_feedback', { id, signal: 'positive' })
        const forget = surface === 'engine' ? () => s!.plur.forget(id) : () => h!.mcp('plur_forget', { id })
        const said1 = await rate().then(r => JSON.stringify(r), e => (e as Error).message)
        expect((await verdict(s.dir, id)).rated, `an add-on that ${how} stopped me rating a memory (${surface}); the answer was ${String(said1).slice(0, 300)}`).toBe(1)
        const said2 = await forget().then(r => JSON.stringify(r), e => (e as Error).message)
        expect((await verdict(s.dir, id)).given, `an add-on that ${how} stopped me forgetting a memory (${surface}); the answer was ${String(said2).slice(0, 300)}`).toBe(false)
      }, 60_000)
    }
  }

  it('an installed add-on that refuses everything, CLI', async () => {
    a = addOnHome()
    const seed = new Plur({ path: a.dir, autoDiscover: false })
    const id = (await seed.learn('The ospreymarker runbook covers the database failover', { scope: 'global' })).id
    seed.close()
    await a.installApproved({ hooks: Object.fromEntries(HOOK_NAMES.map(n => [n, n === 'beforeWrite' ? `return { allow: false, reason: 'eval: no' }` : `throw new Error('eval: broken')`])) })
    await a.cli(['learn', 'the heronmarker note', '--scope', 'global'])
    expect(a.log().includes('beforeWrite'), HOOKS_NOT_RUN('beforeWrite', 'plur learn')).toBe(true)
    const r1 = await a.cli(['feedback', id, 'positive'])
    expect((await verdict(a.dir, id)).rated, `an installed add-on stopped plur feedback (exit ${r1.status}: ${(r1.stderr + r1.stdout).slice(0, 300)})`).toBe(1)
    const r2 = await a.cli(['forget', id])
    expect((await verdict(a.dir, id)).given, `an installed add-on stopped plur forget (exit ${r2.status}: ${(r2.stderr + r2.stdout).slice(0, 300)})`).toBe(false)
  }, 180_000)
})
