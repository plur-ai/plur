// PRV-2: Searching in one project never shows memories from another project, even one with a similar name.
//
// Three projects whose names share a prefix (app, app-two, application) each
// hold a memory on the same topic. A search scoped to `project:app` must find
// app's memory and never the other two, on every search path.
//
// The second part does the same with the memories that have a way of their own
// into what an agent is given: pinned, hard-pinned and locked ones. It drives
// every read path (engine, CLI, MCP server, first-message hook) in a folder
// that belongs to project:app.
//
// mcp.plur_session_start is left out: what it gives is chosen with no project.
// Its default_scope and the folder's scope only say where saves go, so in
// project:app it gives memories of every project (measured 2026-12-07). Whether
// this promise should reach it is the owner's decision (promises.yaml, PRV-2).
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { tempStore, type TempStore } from '../helpers/store.js'
import { forEachReadPath, pathHarness, type PathHarness } from '../helpers/surface-paths.js'

const MINE = 'project app: the release checklist requires a signed changelog'
const SIBLING = 'project app-two: the release checklist requires a signed changelog and a demo'
const LOOKALIKE = 'project application: the release checklist requires a signed changelog and QA'

describe('PRV-2 a project search never shows memories from a similarly named project', () => {
  let s: TempStore
  afterEach(() => s?.cleanup())

  for (const embedder of ['off', 'bag-of-words'] as const) {
    it(`recall, hybrid recall and inject scoped to project:app (embedder: ${embedder})`, async () => {
      s = await tempStore({ embedder })
      const mine = await s.plur.learn(MINE, { scope: 'project:app' })
      const sibling = await s.plur.learn(SIBLING, { scope: 'project:app-two' })
      const lookalike = await s.plur.learn(LOOKALIKE, { scope: 'project:application' })
      const others = [sibling.id, lookalike.id]

      const unscoped = (await s.plur.recall('release checklist signed changelog', { limit: 20 })).map(e => e.id)
      expect(unscoped, 'precondition: an unscoped search finds all three projects\' memories').toEqual(
        expect.arrayContaining([mine.id, ...others]))

      const query = 'release checklist signed changelog'
      const keyword = (await s.plur.recall(query, { scope: 'project:app', limit: 20 })).map(e => e.id)
      const hybrid = (await s.plur.recallHybrid(query, { scope: 'project:app', limit: 20 })).map(e => e.id)
      const injected = (await s.plur.inject(query, { scope: 'project:app', budget: 4000 })).injected_ids
      const injectedHybrid = (await s.plur.injectHybrid(query, { scope: 'project:app', budget: 4000 })).injected_ids

      for (const [name, ids] of [['keyword search', keyword], ['hybrid search', hybrid], ['inject', injected], ['hybrid inject', injectedHybrid]] as const) {
        expect(ids, `${name} in project:app should find project app's own memory; got ${JSON.stringify(ids)}`).toContain(mine.id)
        expect(ids, `${name} in project:app showed a memory from project:app-two`).not.toContain(sibling.id)
        expect(ids, `${name} in project:app showed a memory from project:application`).not.toContain(lookalike.id)
      }
    })
  }
})

const LOCKED = { commitment: 'locked', locked_reason: 'eval: owner rule' } as const
const HARD = { pinned: true, pin_tier: 'hard', actor: 'owner' } as const
const KINDS = {
  pinned: { pinned: true, actor: 'owner' },
  hardpinned: HARD,
  locked: LOCKED,
  hardpinnedlocked: { ...HARD, ...LOCKED },
} as const

describe('PRV-2 pinned, hard-pinned and locked memories of another project stay out too', () => {
  let s: TempStore | undefined
  let h: PathHarness | undefined
  let workdir: string | undefined
  afterEach(async () => {
    await h?.close(); h = undefined
    s?.cleanup(); s = undefined
    if (workdir) rmSync(workdir, { recursive: true, force: true })
    workdir = undefined
  })

  forEachReadPath(path => {
    if (path.id === 'mcp.plur_session_start') return // see the top of this file
    it(`${path.id} (${path.role})`, async () => {
      s = await tempStore({ embedder: path.surface === 'cli' ? 'off' : 'bag-of-words' })
      const mine = await s.plur.learn('Release checklist: minemarker', { scope: 'project:app', pinned: true, actor: 'owner' })
      const others: Record<string, string> = {}
      for (const [project, name] of [['project:app-two', 'sibling'], ['project:other', 'unrelated']]) {
        for (const [kind, how] of Object.entries(KINDS)) {
          const marker = `${name}${kind}marker`
          const saved = await s.plur.learn(`Release checklist: ${marker}`, { scope: project, ...how })
          others[marker] = saved.id
          const row = await s.plur.getById(saved.id) as { pinned?: boolean; pinned_tier?: string; commitment?: string } | null
          expect({ pinned: row?.pinned === true, hard: row?.pinned_tier === 'hard', locked: row?.commitment === 'locked' }, `precondition: the ${kind} memory of ${project} is stored as such`)
            .toEqual({ pinned: kind !== 'locked', hard: kind.startsWith('hard'), locked: kind.endsWith('locked') })
        }
      }
      const unscoped = (await s.plur.recall('release checklist', { limit: 20 })).map(e => e.id)
      expect(unscoped, 'precondition: a search in no project finds the memories of all of them').toEqual(expect.arrayContaining([mine.id, ...Object.values(others)]))

      workdir = realpathSync(mkdtempSync(join(tmpdir(), 'plur-eval-prv2-')))
      writeFileSync(join(s.dir, 'folders.yaml'), `version: 1\nfolders:\n  - path: ${JSON.stringify(workdir)}\n    scope: project:app\n`)
      h = await pathHarness(s, { workdir })
      const { text } = await path.read(h, { query: 'release checklist', scope: 'project:app', limit: 20 })
      expect(text, `precondition: ${path.id} in project:app gives project app's own memory`).toContain('minemarker')
      const shown = Object.keys(others).filter(marker => text.includes(marker))
      expect(shown, `${path.id} in project:app showed memories of another project`).toEqual([])
    })
  })
})
