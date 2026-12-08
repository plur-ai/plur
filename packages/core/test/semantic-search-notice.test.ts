/**
 * The embedding library no longer comes with PLUR's packages. A machine that
 * loses it is told once, in one conversation, with the command that brings it
 * back; status and doctor surfaces say it every time.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const state = vi.hoisted(() => ({ library: null as unknown }))
vi.mock('../src/embedders/library.js', async original => ({ ...await original<object>(), embeddingLibrary: () => state.library }))

const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
let home: string
/** A new process: module state starts over, the home stays. */
const load = async () => { vi.resetModules(); return import('../src/embeddings.js') }
beforeEach(() => {
  state.library = null
  home = mkdtempSync(join(tmpdir(), 'plur-notice-'))
  process.env.HOME = home; process.env.USERPROFILE = home
})
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  rmSync(home, { recursive: true, force: true })
})

it('one conversation per machine carries the notice, and it names the command', async () => {
  const m = await load()
  expect(m.semanticSearchNotice('a')).toContain('npx @plur-ai/plur init')
  // The same conversation, whose prompt is built again before the answer.
  expect(m.semanticSearchNotice('a')).toContain('Tell the user, once')
  expect(m.semanticSearchNotice('b')).toBeNull()
  expect((await load()).semanticSearchNotice('c')).toBeNull()
})

it('status says it every time; a library, or embeddings turned off, silences both', async () => {
  const m = await load()
  expect(m.semanticSearchProblem()).toContain('npx @plur-ai/plur init')
  expect(m.semanticSearchProblem()).toContain('keyword only')
  m.setEmbeddingsEnabled(false)
  expect([m.semanticSearchProblem(), m.semanticSearchNotice('a')]).toEqual([null, null])
  m.setEmbeddingsEnabled(true)
  state.library = { source: 'embedder', path: 'x' }
  expect([m.semanticSearchProblem(), m.semanticSearchNotice('a')]).toEqual([null, null])
})
