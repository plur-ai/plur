// Self-test of helpers/backends.ts. Not a promise eval; run with
//   pnpm exec vitest run --config evals/vitest.diagnostics.config.ts evals/helpers/backends.unit.test.ts
//
// What it proves: a memory saved through each backend is found again through
// it, and a run labelled "sqlite" really read from the SQLite index. The proof
// is not the config value: one row is changed in the index file only, behind
// the engine's back, and the sqlite run returns the changed text. The yaml run
// has no index file at all, so the same read there can only come from YAML.
import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  backendStore, describeEachBackend, indexFacts, rewriteSqliteIndexRow, EVAL_BACKENDS, type BackendStore,
} from './backends.js'

const FACT = 'the harbour crane is serviced every second Thursday'
const QUERY = 'harbour crane serviced'

describe('helpers/backends: the list', () => {
  it('names the three embedded backends', () => {
    expect([...EVAL_BACKENDS]).toEqual(['yaml', 'sqlite', 'pglite'])
  })
})

const ran: string[] = []
describeEachBackend('helpers/backends: save and find', ({ backend, open }) => {
  let s: BackendStore | undefined
  afterEach(async () => { await s?.close(); s = undefined })

  it('a saved memory is found by keyword search, hybrid search and list', async () => {
    ran.push(backend)
    s = await open({ embedder: 'bag-of-words' })
    expect(s.backend).toBe(backend)
    const saved = await s.plur.learn(FACT, { scope: 'global' })
    const keyword = (await s.plur.recall(QUERY, { limit: 5 })).map(e => e.statement)
    const hybrid = (await s.plur.recallHybrid(QUERY, { limit: 5 })).map(e => e.statement)
    const listed = (await s.plur.list()).map(e => e.id)
    expect(keyword, `${backend}: keyword search did not find the saved memory`).toContain(FACT)
    expect(hybrid, `${backend}: hybrid search did not find the saved memory`).toContain(FACT)
    expect(listed, `${backend}: list did not show the saved memory`).toContain(saved.id)
    await s.plur.waitForIndex()

    // What is on disk differs per backend, and matches the label.
    const facts = indexFacts(s.dir)
    expect(facts.yaml, `${backend}: engrams.yaml is the source of truth on every backend`).toBe(true)
    if (backend === 'yaml') {
      expect(facts.sqliteIds, 'yaml: no SQLite index file should exist').toBeNull()
      expect(facts.pgliteFiles, 'yaml: no PGLite directory should exist').toBe(false)
    }
    if (backend === 'sqlite') {
      expect(facts.sqliteIds, 'sqlite: the index file should hold the saved memory').toContain(saved.id)
      expect(facts.pgliteFiles, 'sqlite: no PGLite directory should exist').toBe(false)
    }
    if (backend === 'pglite') {
      expect(facts.pgliteFiles, 'pglite: the PGLite data directory should exist and have files').toBe(true)
      expect(facts.sqliteIds, 'pglite: no SQLite index file should exist').toBeNull()
    }
  })
})

describe('helpers/backends: the sqlite run reads from the SQLite index', () => {
  const open: BackendStore[] = []
  afterEach(async () => { for (const s of open.splice(0)) await s.close() })

  it('describeEachBackend ran its suite once per backend', () => {
    expect(ran).toEqual(['yaml', 'sqlite', 'pglite'])
  })

  it('a row changed in the index file only is what a sqlite read returns', async () => {
    const s = await backendStore('sqlite', { embedder: 'off' })
    open.push(s)
    const saved = await s.plur.learn(FACT, { scope: 'global' })
    expect((await s.plur.recall(QUERY, { limit: 5 })).map(e => e.statement), 'precondition: the memory is found before the index is touched').toContain(FACT)

    rewriteSqliteIndexRow(s.dir, saved.id, row => ({ ...row, statement: 'the harbour crane is serviced ONLY IN THE INDEX' }))

    const after = (await s.plur.recall(QUERY, { limit: 5 })).map(e => e.statement)
    expect(after, `a sqlite read should come from the index file; it returned ${JSON.stringify(after)}`)
      .toContain('the harbour crane is serviced ONLY IN THE INDEX')
    // The YAML file was never touched: the changed text exists in the index alone.
    expect(readFileSync(join(s.dir, 'engrams.yaml'), 'utf8')).not.toContain('ONLY IN THE INDEX')
  })

  it('the yaml run has no index to read from', async () => {
    const s = await backendStore('yaml', { embedder: 'off' })
    open.push(s)
    await s.plur.learn(FACT, { scope: 'global' })
    expect((await s.plur.recall(QUERY, { limit: 5 })).map(e => e.statement)).toContain(FACT)
    expect(existsSync(join(s.dir, 'engrams.db')), 'yaml: a search must not create a SQLite index').toBe(false)
    expect(() => rewriteSqliteIndexRow(s.dir, 'ENG-x', r => r)).toThrow()
  })

  it('refuses a second backend line and an operator PLUR_BACKEND cannot redirect it', async () => {
    await expect(backendStore('sqlite', { config: 'backend: yaml\n' })).rejects.toThrow(/already has a "backend:" line/)
    process.env.PLUR_BACKEND = 'yaml'
    const s = await backendStore('sqlite', { embedder: 'off' })
    open.push(s)
    expect(process.env.PLUR_BACKEND, 'backendStore clears PLUR_BACKEND, which would beat config.yaml').toBeUndefined()
    expect(s.plur.backendSelection().reason).toBe('config-override')
  })
})
