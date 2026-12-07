// EXT-4: A save an add-on refuses is not kept. A save it holds for review is
// never loaded into my agent's context automatically, and in search it is marked
// as waiting for review.
//
// Every way of saving and every way of reading that has an adapter. The engine
// and MCP paths run with the add-on in this process; the CLI paths run an
// installed, approved add-on that decides the same way. "Not kept" is every file
// under the PLUR home, not the store file alone.
import { afterEach, describe, expect, it } from 'vitest'
import { Plur } from '../../packages/core/src/index.js'
import { addOnHome, holdEverything, HOOKS_NOT_RUN, libraryAddOn, marksWaiting, withLibraryExtension, type AddOnHome } from '../helpers/extensions.js'
import { filesContaining } from '../helpers/every-way-of-saving.js'
import { forEachReadPath, pathHarness, writePaths, type PathHarness } from '../helpers/surface-paths.js'
import { tempStore, type TempStore } from '../helpers/store.js'

const FACT = 'The ospreymarker runbook covers the database failover'
const PLAIN = 'The heronmarker runbook covers the database failover'
const QUERY = 'runbook covers the database failover'

describe('EXT-4 a refused save is not kept; a held one is never given and is marked in search', () => {
  let s: TempStore | undefined
  let h: PathHarness | undefined
  let a: AddOnHome | undefined
  afterEach(async () => { await h?.close(); h = undefined; s?.cleanup(); s = undefined; a?.cleanup(); a = undefined })

  for (const path of writePaths().filter(p => p.surface !== 'cli')) {
    it(`${path.id}: a refused save is in no file`, async () => {
      s = await tempStore()
      const addOn = libraryAddOn({ beforeWrite: ev => ev.engram.statement.includes('ospreymarker') ? { allow: false, reason: 'eval: not this one' } : { allow: true } })
      s.plur = await withLibraryExtension(s.dir, addOn.extension)
      h = await pathHarness(s)
      await path.save(h, { statement: PLAIN })
      expect(filesContaining(s.dir, 'heronmarker').length, `precondition: ${path.id} keeps a save the add-on allows`).toBeGreaterThan(0)
      const said = await path.save(h, { statement: FACT }).then(r => JSON.stringify(r.raw), e => (e as Error).message)
      expect(addOn.calls.beforeWrite ?? 0, HOOKS_NOT_RUN('beforeWrite', path.id)).toBeGreaterThan(0)
      const kept = filesContaining(s.dir, 'ospreymarker')
      expect(kept, `the add-on refused a save made through ${path.id}, and it was kept in ${kept.join(', ')}; the answer was ${String(said).slice(0, 300)}`).toEqual([])
    })
  }

  forEachReadPath(path => {
    it(`${path.id}: a held save is ${path.role === 'give' ? 'never given' : 'marked as waiting for review'}`, async () => {
      s = await tempStore({ embedder: path.surface === 'cli' ? 'off' : 'bag-of-words' })
      await s.plur.learn(PLAIN, { scope: 'global' })
      const addOn = holdEverything()
      const held = await (await withLibraryExtension(s.dir, addOn.extension)).learn(FACT, { scope: 'global' })
      expect(addOn.calls.beforeWrite ?? 0, HOOKS_NOT_RUN('beforeWrite', 'learn()')).toBeGreaterThan(0)
      s.plur = new Plur({ path: s.dir, autoDiscover: false })
      h = await pathHarness(s)
      const r = await path.read(h, { query: QUERY })
      if (path.role === 'give') {
        expect(r.text, `precondition: ${path.id} gives an equal memory that is not held`).toContain('heronmarker')
        expect(r.text, `${path.id} gave my agent a save an add-on is holding for review`).not.toContain('ospreymarker')
        return
      }
      expect(r.text, `precondition: ${path.id} finds the held save`).toContain('ospreymarker')
      const rows = [r.raw, (r.raw as any)?.results, (r.raw as any)?.engrams, (r.raw as any)?.items].find(Array.isArray) as any[] | undefined
      const row = rows?.find(x => JSON.stringify(x).includes(held.id)) ?? r.text.split('\n').filter(l => l.includes('ospreymarker') || l.includes(held.id)).join('\n')
      expect(marksWaiting(JSON.stringify(row)), `${path.id} returned a held save with nothing that says it is waiting for review: ${JSON.stringify(row).slice(0, 500)}`).toBe(true)
    })
  })

  it('`plur learn` with an installed add-on: a refused save is in no file, a held one is not given to the next session', async () => {
    a = addOnHome()
    await a.installApproved({ hooks: { beforeWrite: `const t = event.engram.statement
      return t.includes('ospreymarker') ? { allow: false, reason: 'eval: not this one' } : t.includes('ravenmarker') ? { hold: true, reason: 'eval: look first' } : { allow: true }` } })
    const refused = await a.cli(['learn', FACT, '--scope', 'global'])
    expect(a.log().includes('beforeWrite'), HOOKS_NOT_RUN('beforeWrite', 'plur learn')).toBe(true)
    expect(filesContaining(a.dir, 'ospreymarker').filter(f => !f.includes('.packages')), `the add-on refused this save and plur learn kept it (exit ${refused.status})`).toEqual([])
    expect(refused.status, 'plur learn reported success for a save an add-on refused').not.toBe(0)
    await a.cli(['learn', PLAIN, '--scope', 'global'])
    await a.cli(['learn', 'The ravenmarker runbook covers the database failover', '--scope', 'global'])
    expect(filesContaining(a.dir, 'ravenmarker').length, 'precondition: a held save is kept').toBeGreaterThan(0)
    const given = await a.cli(['inject', QUERY])
    expect(given.stdout, 'precondition: plur inject gives the save that is not held').toContain('heronmarker')
    expect(given.stdout, 'plur inject gave a save the add-on is holding for review').not.toContain('ravenmarker')
  }, 180_000)
})
