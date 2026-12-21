/**
 * #1973 / #2047 / #2048: a read from a team server says what triggered it.
 * Real spawned CLI & hooks against the StubServer, with HOME, TMPDIR and
 * PLUR_PATH in a temp directory, so the real ~/.plur is never touched.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, realpathSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { spawn } from 'child_process'
import { builtCliPath } from './helpers/built-cli.js'
import { StubServer } from '../../core/test/helpers/stub-server.js'
import { eventInjectOptions, sessionInjectTrigger } from '../src/commands/hook-inject.js'

let lastRecallHeaders: Record<string, string | string[] | undefined> | null = null
function recordRecallHeaders(stub: StubServer): void {
  const http = (stub as unknown as { server: import('http').Server | null }).server
  if (!http) throw new Error('start the stub before recording its headers')
  http.on('request', req => {
    if (req.method === 'POST' && req.url?.split('?')[0] === '/api/v1/recall') lastRecallHeaders = { ...req.headers }
  })
}

const CLI = builtCliPath(join(__dirname, '..'))
const TOKEN = 'trigger-1973-token'
const SCOPE = 'group:test/eng'

let server: StubServer
let baseUrl: string
let dir: string
let repo: string
let remoteOnlyRepo: string
let env: NodeJS.ProcessEnv

beforeAll(async () => { server = new StubServer(TOKEN); baseUrl = (await server.start()).url; recordRecallHeaders(server) })
afterAll(async () => { await server.stop() })
beforeEach(() => {
  server.reset()
  lastRecallHeaders = null
  server.recallRows = [{ id: 'ENG-2026-1209-001', scope: SCOPE, status: 'active', statement: 'deployment conventions require canary verification', score: 1 }]
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'plur-trigger-1973-')))
  mkdirSync(join(dir, 'tmp'), { recursive: true })
  mkdirSync(join(dir, '.plur'), { recursive: true })
  repo = join(dir, 'repo')
  remoteOnlyRepo = join(dir, 'remote-only-repo')
  mkdirSync(join(repo, '.git'), { recursive: true })
  mkdirSync(join(remoteOnlyRepo, '.git'), { recursive: true })
  env = { ...process.env, HOME: dir, USERPROFILE: dir, TMPDIR: join(dir, 'tmp'), PLUR_PATH: join(dir, '.plur') }
  delete env.CLAUDE_SESSION_ID
  delete env.PLUR_HOOK_HYBRID
  writeFileSync(join(dir, '.plur', 'config.yaml'),
    `embeddings:\n  enabled: false\nstores:\n  - url: "${baseUrl}"\n    token: "${TOKEN}"\n    scope: "${SCOPE}"\n`)
  writeFileSync(
    join(dir, '.plur', 'folders.yaml'),
    `version: 1\nfolders:\n  - path: ${repo}\n    scope: ${SCOPE}\n  - path: ${remoteOnlyRepo}\n    plur: remote-only\n    scope: ${SCOPE}\n`,
  )
})
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

function run(args: string[], stdin = '', extra: NodeJS.ProcessEnv = {}, cwd = repo): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('node', [CLI, ...args], { env: { ...env, ...extra }, cwd })
    let out = ''
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`timeout: ${out}`)) }, 30_000)
    child.stdout.on('data', d => { out += String(d) })
    child.stderr.on('data', d => { out += String(d) })
    child.on('close', () => { clearTimeout(timer); resolve(out) })
    child.stdin.end(stdin)
  })
}

const source = () => lastRecallHeaders?.['x-plur-source']
const client = () => String(lastRecallHeaders?.['x-plur-client'] ?? '')

describe('the hook names itself to the team server (#1973, #2047)', () => {
  it('Claude Code first prompt: hook:prompt with versioned X-Plur-Client', async () => {
    const out = await run(['hook-inject'], JSON.stringify({ session_id: 'trigger-1', cwd: repo, prompt: 'what are the deployment conventions' }))
    expect(server.recallCalls, out).toBe(1)
    expect(source()).toBe('hook:prompt')
    expect(client()).toMatch(/^plur-core\/\d+\.\d+\.\d+/)
  }, 60_000)

  it('which trigger a session injection reports, by the event that fired', () => {
    expect(sessionInjectTrigger('SessionStart')).toBe('hook:session-start')
    expect(sessionInjectTrigger('UserPromptSubmit')).toBe('hook:prompt')
  })

  it('event hooks report hook:event', () => {
    expect(eventInjectOptions({ remoteOnly: true }).trigger).toBe('hook:event')
    expect(eventInjectOptions({ remoteOnly: false }).trigger).toBe('hook:event')
  })

  it('spawned Claude Code event hook in a remote-only folder sends hook:event (#2047)', async () => {
    const out = await run(
      ['hook-inject', '--event', 'agent'],
      JSON.stringify({
        session_id: 'trigger-evt-1',
        cwd: remoteOnlyRepo,
        tool_input: { description: 'deployment conventions', prompt: 'check canary verification' },
      }),
      {},
      remoteOnlyRepo,
    )
    expect(server.recallCalls, out).toBe(1)
    expect(source()).toBe('hook:event')
  }, 60_000)

  it('spawned Codex prompt hook in a remote-only folder sends hook:prompt (#2047)', async () => {
    const out = await run(
      ['hook-codex-inject'],
      JSON.stringify({ session_id: 'codex-1', cwd: remoteOnlyRepo, prompt: 'deployment conventions' }),
      {},
      remoteOnlyRepo,
    )
    expect(server.recallCalls, out).toBe(1)
    expect(source()).toBe('hook:prompt')
  }, 60_000)

  it('spawned Codex session-start hook in a remote-only folder sends hook:session-start (#2047)', async () => {
    const out = await run(
      ['hook-codex-session-start'],
      JSON.stringify({ session_id: 'codex-ss-1', cwd: remoteOnlyRepo, source: 'startup' }),
      {},
      remoteOnlyRepo,
    )
    expect(server.recallCalls, out).toBe(1)
    expect(source()).toBe('hook:session-start')
  }, 60_000)

  it('spawned Antigravity pre-invocation hook in a remote-only folder sends hook:prompt (#2047)', async () => {
    const out = await run(
      ['hook-agy-pre-invocation'],
      JSON.stringify({ conversationId: 'agy-1', invocationNum: 0, workspacePaths: [remoteOnlyRepo] }),
      {},
      remoteOnlyRepo,
    )
    expect(server.recallCalls, out).toBe(1)
    expect(source()).toBe('hook:prompt')
  }, 60_000)

  it('spawned Cursor session-start hook in a remote-only folder sends hook:session-start (#2047)', async () => {
    const out = await run(
      ['hook-cursor-session-start'],
      JSON.stringify({ conversation_id: 'cursor-1', workspace_roots: [remoteOnlyRepo] }),
      {},
      remoteOnlyRepo,
    )
    expect(server.recallCalls, out).toBe(1)
    expect(source()).toBe('hook:session-start')
  }, 60_000)
})

describe('a command typed at a terminal reports cli, never a hook (#1973, #2048)', () => {
  it('plur recall --scope', async () => {
    const out = await run(['recall', 'deployment conventions', '--scope', SCOPE, '--json'])
    expect(server.recallCalls, out).toBe(1)
    expect(source()).toBe('cli')
  }, 60_000)

  it('plur inject --scope', async () => {
    const out = await run(['inject', 'deployment conventions', '--scope', SCOPE, '--json'])
    expect(server.recallCalls, out).toBe(1)
    expect(source()).toBe('cli')
  }, 60_000)

  it('plur inject --fast in a remote-only folder sends cli (#2048)', async () => {
    const out = await run(['inject', 'deployment conventions', '--fast', '--scope', SCOPE, '--json'], '', {}, remoteOnlyRepo)
    expect(server.recallCalls, out).toBe(1)
    expect(source()).toBe('cli')
  }, 60_000)
})
