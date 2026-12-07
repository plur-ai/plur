/** A recorded folder decision holds for real hooks: an `ask` against repository markers, and off or undecided for a session that ended badly. */
import { afterEach, beforeEach, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { issueFolderNonce } from '@plur-ai/core'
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

it('an entry that only sets a scope, or only trusts, does not hide an ask above it; trusting the folder does decide it', () => {
  writeFileSync(join(work, '.plur.yaml'), 'scope: project:x\n')
  for (const entry of ['scope: project:mine', 'trusted: true', 'trusted: true\n    scope: project:mine']) {
    map([home, 'plur: ask'], [work, entry])
    expect(prompt(work), entry).not.toContain('okapi linker is slow')
  }
  // "Yes, and trust", answered to the question the ask above leads to.
  map([home, 'plur: ask'])
  const nonce = issueFolderNonce(store, 'cx-yes', work, { trusted: true })
  expect(cli(['folders', 'set', work, '--trusted', '--nonce', nonce]).status).toBe(0)
  expect(prompt(work)).toContain('okapi linker is slow')
}, 90_000)

const DAY = 86_400_000
/** Leave a session of `cwd` that ended `days` ago without wrap-up; returns its file. */
function unfinished(cwd: string | undefined, days: number): string {
  mkdirSync(join(store, 'sessions'), { recursive: true })
  const cp = join(store, 'sessions', 'dead.checkpoint.json')
  const at = (ms: number) => new Date(Date.now() - ms).toISOString()
  writeFileSync(cp, JSON.stringify({ session_id: 'dead', cwd, stop_count: 12, started_at: at(days * DAY + 3_600_000), last_checkpoint: at(days * DAY) }))
  return cp
}
const saved = () => existsSync(join(store, 'episodes.yaml')) && readFileSync(join(store, 'episodes.yaml'), 'utf8').includes('without wrap-up')

it.each([
  ['off', 'plur: off', true], ['ask', 'plur: ask', true], ['undecided', '', true],
  ['off and gone', 'plur: off', false], ['ask and gone', 'plur: ask', false], ['undecided and gone', '', false], ['not recorded', null, true],
] as Array<[string, string | null, boolean]>)('a session that ended without wrap-up in a folder that is %s is not saved from another folder, and expires', (_name, entry, exists) => {
  map([other, 'plur: on'], ...(entry ? [[work, entry] as [string, string]] : []))
  if (!exists) rmSync(work, { recursive: true })
  const from = entry === null ? undefined : work
  const cp = unfinished(from, 1)
  const out = prompt(other)
  expect(out).toContain('okapi linker is slow')
  expect(out).not.toContain('ended without wrap-up')
  expect(existsSync(cp)).toBe(true)
  unfinished(from, 8)
  prompt(other)
  expect(existsSync(cp)).toBe(false)
  expect(saved()).toBe(false)
}, 90_000)

it('once the folder is on, such a session is saved as before', () => {
  map([other, 'plur: on'], [work, 'plur: on'])
  unfinished(work, 1)
  expect(prompt(other)).toContain('ended without wrap-up')
  expect(saved()).toBe(true)
}, 60_000)
