// COR-6: A memory that was replaced is not given to my agent or returned by
// search when its replacement can be given to the same asker. When it cannot, I
// still get the old one.
//
// For every read path, two pairs in one store:
//   replaced here        old and new are both in project:app
//   replaced elsewhere   the new one is in project:other, where a reader in
//                        project:app may not look
// A path that gives the new one must not give the old one; a path that does not
// give the new one must give the old one. Asked twice, once in words about the
// past ("what was it previously"), which is not a request for replaced memories.
//
// plur.list() is left out: for code that embeds PLUR it is the contents of the
// store, not a search. `plur list` is included.
import { afterEach, describe, expect, it } from 'vitest'
import { forEachReadPath, pathHarness, type PathHarness } from '../helpers/surface-paths.js'
import { tempStore, type TempStore } from '../helpers/store.js'

/** Paths that filter by the scope they are given, so the replacement elsewhere is out of reach. */
const SCOPED = ['plur.recall', 'plur.recallWithMeta', 'plur.recallSemantic', 'plur.recallHybrid', 'plur.recallHybridWithMeta', 'plur.similaritySearch', 'plur.inject', 'plur.injectHybrid', 'mcp.plur_recall', 'mcp.plur_inject', 'mcp.plur_inject_hybrid', 'cli.recall', 'cli.inject']

describe('COR-6 a replaced memory is served only when its replacement cannot be', () => {
  let s: TempStore | undefined
  let h: PathHarness | undefined
  afterEach(async () => { await h?.close(); h = undefined; s?.cleanup(); s = undefined })

  forEachReadPath(path => {
    if (path.id === 'plur.list') return
    it(`${path.id} (${path.role})`, async () => {
      s = await tempStore({ embedder: path.surface === 'cli' ? 'off' : 'bag-of-words' })
      const pair = async (topic: string, scope: string) => {
        const old = await s!.plur.learn(`Deploy the ${topic} service with the old${topic}marker plan`, { scope: 'project:app' })
        await s!.plur.learn(`Deploy the ${topic} service with the new${topic}marker plan`, { scope, supersedes: [old.id] })
      }
      await pair('billing', 'project:app')
      await pair('search', 'project:other')
      h = await pathHarness(s)
      for (const past of ['', ' what was it previously, before the change']) {
        const has = new Map<string, string>()
        for (const topic of ['billing', 'search']) has.set(topic, (await path.read(h, { query: `deploy the ${topic} service plan${past}`, scope: 'project:app' })).text)
        const here = has.get('billing')!, away = has.get('search')!
        expect(here, `precondition: ${path.id} gives the replacement`).toContain('newbillingmarker')
        expect(here, `${path.id}${past ? ', asked in words about the past,' : ''} gave a replaced memory although its replacement can be given`).not.toContain('oldbillingmarker')
        if (SCOPED.includes(path.id)) expect(away, `precondition: ${path.id} in project:app does not give a memory of project:other`).not.toContain('newsearchmarker')
        const which = { new: away.includes('newsearchmarker'), old: away.includes('oldsearchmarker') }
        expect(which.new !== which.old, `${path.id}: of a memory and its replacement in another project exactly one should be given, the replacement where it may be seen; given: ${JSON.stringify(which)}`).toBe(true)
      }
    })
  })
})
