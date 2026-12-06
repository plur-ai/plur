/** PRV-12 through the built prompt hook: the agent a session runs as is not given another agent's memories, pinned or not. */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { Plur } from '@plur-ai/core'
import { builtCliPath } from './helpers/built-cli.js'
import { runCli } from './helpers/spawn.js'

const CLI = builtCliPath(join(__dirname, '..'))
let dir: string
const prompt = (session: string, input: object = {}, env: Record<string, string> = {}, args: string[] = []): string => {
  const r = runCli('node', [CLI, 'hook-inject', ...args], {
    input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: session, prompt: 'deploy the billing service', cwd: dir, ...input }),
    encoding: 'utf-8', timeout: 30_000, cwd: dir,
    env: { ...process.env, HOME: dir, USERPROFILE: dir, TMPDIR: join(dir, 'tmp'), PLUR_PATH: join(dir, '.plur'), PLUR_DISABLE_EMBEDDINGS: '1', CLAUDE_SESSION_ID: '', PLUR_AGENT: '', ...env },
  })
  expect(r.status, r.stderr).toBe(0)
  return r.stdout ?? ''
}

describe('agent isolation in the prompt hook', () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'plur-hook-agents-'))
    mkdirSync(join(dir, 'tmp'))
    writeFileSync(join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { plur: { command: 'plur-mcp' } } }))
    const plur = new Plur({ path: join(dir, '.plur'), autoDiscover: false })
    await plur.learn('Deploy the billing service with the alphamarker plan', { scope: 'agent:alpha' })
    await plur.learn('Always read the alphapinmarker page', { scope: 'agent:alpha', pinned: true })
    await plur.learn('Deploy the billing service with the betamarker plan', { scope: 'agent:beta' })
  }, 30_000)
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  it('a prompt in a session that runs as no agent reads as before', () => {
    const text = prompt('none')
    expect(text).toContain('alphamarker')
    expect(text).toContain('betamarker')
  }, 30_000)

  for (const [how, input, env, args] of [
    ['the agent the payload names', { agent_type: 'beta' }, {}, []],
    ['PLUR_AGENT', {}, { PLUR_AGENT: 'beta' }, []],
    ['a subagent start', { hook_event_name: 'SubagentStart', agent_id: 'a1', agent_type: 'beta', tool_input: { description: 'deploy the billing service' } }, {}, ['--event', 'subagent']],
  ] as const) {
    it(`named by ${how}`, () => {
      const text = prompt(`s-${how}`, input, env, [...args])
      expect(text).toContain('betamarker')
      expect(text).not.toMatch(/alphamarker|alphapinmarker/)
    }, 30_000)
  }
})
