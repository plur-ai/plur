/** A recorded folder decision holds for real hooks: an `ask` against repository markers, and off or undecided for a session that ended badly. */
import { afterEach, beforeEach, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { runCli } from './helpers/spawn.js'
import { builtCliPath } from './helpers/built-cli.js'
import { isolatedHomeEnv } from './helpers/isolated-env.js'

const CLI = builtCliPath(join(__dirname, '..'))
let home: string, store: string, work: string, other: string
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'plur-cx-folders-')))
  store = join(home, '.plur'); work = join(home, 'work'); other = join(home, 'other')
  for (const d of [store, join(home, 'tmp'), join(work, '.git'), other]) mkdirSync(d, { recursive: true })
  writeFileSync(join(store, 'config.yaml'), 'embeddings:\n  enabled: false\nindex: false\n')
  expect(cli(['learn', 'The okapi linker is slow', '--scope', 'global'], undefined, home).status).toBe(0)
})
afterEach(() => rmSync(home, { recursive: true, force: true }))
const cli = (args: string[], input?: unknown, cwd = work) => runCli(process.execPath, [CLI, ...args], {
  encoding: 'utf-8', cwd, input: input ? JSON.stringify(input) : '', env: { ...isolatedHomeEnv(home), TMPDIR: join(home, 'tmp'), PLUR_HOOK_HYBRID: 'off' },
})
const map = (...entries: Array<[string, string]>) =>
  writeFileSync(join(store, 'folders.yaml'), `version: 1\nfolders:\n${entries.map(([p, f]) => `  - path: ${JSON.stringify(p)}\n    ${f}\n`).join('')}`)
/** The first prompt of a new session in `cwd`. */
let sessions = 0
const prompt = (cwd: string) => cli(['hook-inject'], { session_id: `cx-${++sessions}`, cwd, hook_event_name: 'UserPromptSubmit', prompt: 'is the okapi linker slow?' }, cwd).stdout

const MARKERS: Array<[string, () => void]> = [
  ['an empty .plur.yaml', () => writeFileSync(join(work, '.plur.yaml'), '')],
  ['a .plur.yaml with a scope', () => writeFileSync(join(work, '.plur.yaml'), 'scope: project:x\n')],
  ['an MCP configuration naming plur', () => writeFileSync(join(work, '.mcp.json'), '{"mcpServers":{"plur":{"command":"plur-mcp"}}}')],
]
it.each(MARKERS)('an ask the user recorded, for the folder or above it, holds against %s', (_name, marker) => {
  marker()
  for (const at of [work, home]) {
    map([at, 'plur: ask'])
    const out = prompt(work)
    expect(out, at).not.toContain('okapi linker is slow')
    expect(out, at).toContain('no decision for this folder yet')
    expect(cli(['recall', 'okapi linker', '--fast']).status).toBe(1)
  }
  // A closer decision of the user's still wins over an ask above it.
  map([home, 'plur: ask'], [work, 'plur: on'])
  expect(prompt(work)).toContain('okapi linker is slow')
}, 90_000)

it.each([['off', 'plur: off'], ['ask', 'plur: ask'], ['undecided', '']])('a session that ended without wrap-up in a folder that is now %s is not saved from another folder', (_name, entry) => {
  const cp = join(store, 'sessions', 'dead.checkpoint.json')
  mkdirSync(join(store, 'sessions'))
  writeFileSync(cp, JSON.stringify({ session_id: 'dead', cwd: work, stop_count: 12, started_at: '2026-12-01T00:00:00Z', last_checkpoint: '2026-12-01T01:00:00Z' }))
  map([other, 'plur: on'], ...(entry ? [[work, entry] as [string, string]] : []))
  const out = prompt(other)
  expect(out).toContain('okapi linker is slow')
  expect(out).not.toContain('ended without wrap-up')
  expect(existsSync(cp)).toBe(true)
  expect(existsSync(join(store, 'episodes.yaml')) ? readFileSync(join(store, 'episodes.yaml'), 'utf8') : '').not.toContain('without wrap-up')
  // Once the folder is on, the session is recovered as before.
  map([other, 'plur: on'], [work, 'plur: on'])
  expect(prompt(other)).toContain('ended without wrap-up')
}, 90_000)
