/** The examples in docs/writing-extensions.md, installed, approved and run as printed. */
import { afterEach, beforeEach, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { heldBy, Plur, setFolderEntry } from '../../src/index.js'
import { setEmbeddingsEnabled } from '../../src/embeddings.js'
import { approveFake, installFake } from './installed-fixture.js'

const PAGE = readFileSync(new URL('../../../../docs/writing-extensions.md', import.meta.url), 'utf8').replaceAll('\r\n', '\n')
const example = (name: string): string => {
  const found = PAGE.split(`<!-- example: ${name} -->\n`)[1]?.match(/^```\w+\n([\s\S]*?)\n```/)
  if (!found) throw new Error(`no example "${name}" on the page`)
  return found[1]
}

let home: string, work: string, from: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'plur-ext-docs-'))
  work = mkdtempSync(join(tmpdir(), 'plur-ext-docs-work-'))
  writeFileSync(join(home, 'config.yaml'), 'backend: yaml\n')
  setFolderEntry(home, work, { mode: 'on' }, { configuredScopes: [] })
  setEmbeddingsEnabled(false, 'test')
  from = process.cwd()
})
afterEach(() => {
  process.chdir(from)
  setEmbeddingsEnabled(true)
  for (const d of [home, work]) rmSync(d, { recursive: true, force: true })
})
const open = (more: object = {}) => {
  process.chdir(work)
  return new Plur({ path: home, autoDiscover: false, configExtensions: true, ...more })
}

it('no status reports in team memory', async () => {
  const pkg = JSON.parse(example('no-status-reports package.json'))
  installFake(home, { name: pkg.name, version: pkg.version, code: example('no-status-reports index.js'), files: { [`node_modules/${pkg.name}/package.json`]: example('no-status-reports package.json') } })
  approveFake(home, pkg.name)
  const plur = open()
  for (const text of ['PR #12 was merged', 'Status: the release is out', 'Nightly run: 12 of 14 tests pass']) {
    await expect(plur.learn(text, { scope: 'group:acme/ops' }), text).rejects.toThrow(/status report/)
    await plur.learn(text, { scope: 'project:notes' })
  }
  await plur.learn('PR #12 was merged because the lock must be held during a flush', { scope: 'group:acme/ops' })
  await plur.learn('Deploys run after the database migrations finish', { scope: 'group:acme/ops' })
  expect(await plur.list()).toHaveLength(5)
  expect(plur.extensionProblems()).toEqual([])
})

it('the learning loop', async () => {
  installFake(home, { name: 'small-loop', declares: { hooks: ['outcome', 'rank'], permissions: ['memory-text', 'write-memories', 'model-calls', 'local-records'] }, code: example('small-loop index.js') })
  approveFake(home, 'small-loop')
  const plur = open({ extensionLlm: async () => 'The walrus cache lives for nine minutes' })
  const wrong = await plur.learn('The walrus cache lives for five minutes', { scope: 'global' })
  const right = await plur.learn('The walrus cache is cleared on deploy', { scope: 'global' })
  for (const payload of [{ value: -2 }, { value: -1 }]) {
    const { injection_id } = await plur.inject('walrus cache')
    await plur.feedback(wrong.id, 'neutral', undefined, { injectionId: injection_id, payload })
    await plur.extensionsSettled()
  }
  expect((await plur.recall('the walrus cache lives')).map(e => e.id)).toEqual(expect.arrayContaining([right.id, wrong.id]))
  expect((await plur.receipt()).extensions!['small-loop'].reordered).toBeGreaterThan(0)
  expect(await plur.runExtensionJobs()).toMatchObject([{ status: 'done', answer: { proposed: 1 } }])
  const [draft] = await plur.heldDrafts()
  expect(draft).toMatchObject({ statement: 'The walrus cache lives for nine minutes', held_by: 'small-loop' })
  expect(heldBy((await plur.rowForChange(draft.id))!)).toBe('small-loop')
  expect(await plur.runExtensionJobs()).toMatchObject([{ answer: { proposed: 0 } }])
  await plur.releaseHeldDraft(draft.id, { ownerConfirmed: true })
  expect((await plur.inject('how long does the walrus cache live')).injected_ids).not.toContain(wrong.id)
})
