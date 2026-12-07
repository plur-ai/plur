/** The OpenClaw plugin does nothing where the folder map turns the workspace off, or cannot be read. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { spawnSync } from 'child_process'
import { tmpdir } from 'os'
import { join } from 'path'
import { PlurContextEngine } from '../src/context-engine.js'

let root: string, store: string, work: string, said: ReturnType<typeof vi.spyOn>
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'plur-claw-off-')))
  store = join(root, 'store'); work = join(root, 'work'); mkdirSync(store); mkdirSync(work)
  writeFileSync(join(store, 'config.yaml'), 'embeddings:\n  enabled: false\nindex: false\n')
  said = vi.spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => { said.mockRestore(); rmSync(root, { recursive: true, force: true }) })

const user = { role: 'user', content: 'No, always use the okapi linker for release builds' } as any
const assistant = { role: 'assistant', content: 'Done.\n---\n\u{1F9E0} I learned:\n- the okapi linker needs a warm cache\n---' } as any

async function session(): Promise<{ rows: number; episodes: number; context: string }> {
  const engine = new PlurContextEngine({ path: store, folder: work })
  await engine.plur.learn('okapi builds run on the slow linker', { scope: 'global' })
  const before = (await engine.plur.list({})).length
  const ids = { sessionId: 's', sessionFile: join(root, 's') }
  await engine.ingest({ ...ids, message: user })
  const built = await engine.assemble({ ...ids, messages: [user] })
  await engine.compact(ids)
  await engine.afterTurn({ ...ids, messages: [user, assistant], prePromptMessageCount: 0 })
  await engine.settle()
  const after = await engine.plur.status()
  return { rows: (await engine.plur.list({})).length - before, episodes: after.episode_count, context: JSON.stringify(built) }
}

it('control: an undecided workspace works, the installed plugin is the decision', async () => {
  const r = await session()
  expect(r.rows).toBeGreaterThan(0)
  expect(r.context).toContain('slow linker')
})

it.each([
  ['off', () => `version: 1\nfolders:\n  - path: ${JSON.stringify(work)}\n    plur: off\n`, /memory is off in this workspace/],
  ['remote-only', () => `version: 1\nfolders:\n  - path: ${JSON.stringify(work)}\n    plur: remote-only\n    scope: group:acme\n`, /remote-only[\s\S]*no memory/],
  ['a broken map', () => 'version: 1\nfolders:\n  - path: /x\n    plur: offf\n', /line 4[\s\S]*plur .*folders repair/],
])('%s: nothing is read, learned or captured, and the log says why once', async (_name, map, why) => {
  writeFileSync(join(store, 'folders.yaml'), map())
  expect(await session()).toMatchObject({ rows: 0, episodes: 0, context: expect.not.stringContaining('slow linker') })
  expect(said.mock.calls.filter((c: unknown[]) => why.test(String(c[0])))).toHaveLength(1)
})

it('the claw command refuses in an undecided folder without a terminal', () => {
  const r = spawnSync(process.execPath, [join(__dirname, '..', 'dist', 'cli.js'), 'learn', 'x'], { cwd: work, encoding: 'utf8', input: '', env: { ...process.env, HOME: root + '/home', PLUR_PATH: store } })
  expect(r.status).toBe(1)
  expect(r.stderr).toContain('no decision for this folder yet')
})
