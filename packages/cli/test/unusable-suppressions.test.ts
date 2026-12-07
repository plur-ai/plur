/** A list of forgotten values that cannot be used stops every read. The agent, `plur doctor` and `plur status` say so. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur } from '@plur-ai/core'
import { printText } from '../src/commands/doctor.js'
import { run as runStatus } from '../src/commands/status.js'
import { builtCliPath } from './helpers/built-cli.js'
import { runCli } from './helpers/spawn.js'

const CLI = builtCliPath(join(__dirname, '..'))
const OFF = 'PLUR memory is off: the list of forgotten values cannot be read. Repair:'
let dir: string
const cli = (args: string[], input: object = {}) => runCli('node', [CLI, ...args], {
  input: JSON.stringify(input), encoding: 'utf-8', timeout: 60_000, cwd: dir,
  env: { ...process.env, HOME: dir, USERPROFILE: dir, TMPDIR: join(dir, 'tmp'), PLUR_PATH: join(dir, '.plur'), PLUR_DISABLE_EMBEDDINGS: '1', PLUR_OFFLINE: '1', CLAUDE_SESSION_ID: '', PLUR_AGENT: '' },
})
const hook = (name: string, session: string, input: object = {}, args: string[] = []): string => {
  const r = cli([name, ...args], { hook_event_name: 'UserPromptSubmit', session_id: session, conversation_id: session, prompt: 'deploy the billing service', cwd: dir, workspace_roots: [dir], ...input })
  expect(r.status, r.stderr).toBe(0)
  return r.stdout ?? ''
}
const list = () => join(dir, '.plur', 'suppressions.yaml')
const key = () => join(dir, '.plur', 'suppressions.key')

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'plur-unusable-list-'))
  mkdirSync(join(dir, 'tmp'))
  writeFileSync(join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { plur: { command: 'plur-mcp' } } }))
  const plur = new Plur({ path: join(dir, '.plur'), autoDiscover: false })
  await plur.learn('Deploy the billing service with the alphamarker plan')
  const gone = await plur.learn('The cellar key hangs behind the clock')
  await plur.forgetMatching('cellar key hangs', { ids: [gone.id] })
}, 30_000)
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('a list of forgotten values that cannot be used', () => {
  for (const [what, breakIt] of [
    ['damaged', () => writeFileSync(list(), '- nonsense\n')],
    ['without its key', () => unlinkSync(key())],
    ['with an emptied key', () => writeFileSync(key(), '')],
  ] as const) {
    it(`${what}: the prompt hook tells the agent once per session, and memory is back after the repair`, () => {
      breakIt()
      expect(hook('hook-inject', 's1')).toContain(OFF)
      expect(hook('hook-inject', 's1')).toBe('')
      expect(hook('hook-inject', 's1', { hook_event_name: 'PreToolUse', tool_input: { skill: 'deploy' } }, ['--event', 'skill'])).toBe('')
      expect(hook('hook-inject', 's2')).toContain(OFF)
      unlinkSync(list())
      expect(hook('hook-inject', 's1')).toContain('alphamarker')
    }, 90_000)
  }

  it('the Codex, Cursor and Antigravity hooks say it once too', () => {
    unlinkSync(key())
    expect(hook('hook-codex-session-start', 'c1', { hook_event_name: 'SessionStart', source: 'startup' })).toContain(OFF)
    expect(hook('hook-codex-inject', 'c1')).toBe('')
    expect(hook('hook-codex-inject', 'c2')).toContain(OFF)
    expect(hook('hook-codex-inject', 'c2')).toBe('')
    expect(hook('hook-cursor-session-start', 'u1')).toContain(OFF)
    const agy = { conversationId: 'a1', invocationNum: 0, workspacePaths: [dir] }
    expect(hook('hook-agy-pre-invocation', 'a1', agy)).toContain(OFF)
  }, 120_000)

  it('plur status and plur doctor name it', async () => {
    unlinkSync(key())
    let text = ''
    const out = vi.spyOn(process.stdout, 'write').mockImplementation(((c: string) => { text += c; return true }) as never)
    const report = JSON.parse(cli(['doctor', '--no-handshake', '--json']).stdout)
    try { await runStatus([], { path: join(dir, '.plur'), json: false }); printText(report) } finally { out.mockRestore() }
    expect(text.split(OFF)).toHaveLength(3)
    expect(text).toContain(`✗ ${OFF}`)
    expect(report).toMatchObject({ overall: 'fail', suppressionProblem: expect.stringContaining(OFF) })
    expect(JSON.parse(cli(['status', '--json']).stdout).store_errors.suppressions).toContain(OFF)
  }, 120_000)
})

it('no list and no key is no problem', () => {
  unlinkSync(list()); unlinkSync(key())
  expect(hook('hook-inject', 's1')).toContain('alphamarker')
  expect(JSON.parse(cli(['status', '--json']).stdout).store_errors).toBeUndefined()
  expect(JSON.parse(cli(['doctor', '--no-handshake', '--json']).stdout).suppressionProblem).toBeNull()
}, 90_000)
