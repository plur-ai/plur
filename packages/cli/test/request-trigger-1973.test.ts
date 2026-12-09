/**
 * #1973: a read from a team server says what triggered it. The Claude Code
 * hook sends `hook:prompt` on the first prompt and `hook:session-start` when
 * it rehydrates; event hooks send `hook:event`; `plur recall` and
 * `plur inject` typed at a terminal send `cli`.
 *
 * Real spawned CLI against the StubServer, with HOME, TMPDIR and PLUR_PATH in
 * a temp directory, so the real ~/.plur is never touched.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, realpathSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { spawn } from 'child_process'
import { builtCliPath } from './helpers/built-cli.js'
import { StubServer } from '../../core/test/helpers/stub-server.js'

/**
 * The headers of the last POST /api/v1/recall the stub received. Read from the
 * stub's own HTTP server, so the shared helper stays as it is.
 */
let lastRecallHeaders: Record<string, string | string[] | undefined> | null = null
function recordRecallHeaders(stub: StubServer): void {
  const http = (stub as unknown as { server: import('http').Server | null }).server
  if (!http) throw new Error('start the stub before recording its headers')
  http.on('request', req => {
    if (req.method === 'POST' && req.url?.split('?')[0] === '/api/v1/recall') lastRecallHeaders = { ...req.headers }
  })
}
import { eventInjectOptions, sessionInjectTrigger } from '../src/commands/hook-inject.js'

const CLI = builtCliPath(join(__dirname, '..'))
const TOKEN = 'trigger-1973-token'
const SCOPE = 'group:test/eng'

let server: StubServer
let baseUrl: string
let dir: string
let repo: string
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
  mkdirSync(join(repo, '.git'), { recursive: true })
  env = { ...process.env, HOME: dir, USERPROFILE: dir, TMPDIR: join(dir, 'tmp'), PLUR_PATH: join(dir, '.plur') }
  delete env.CLAUDE_SESSION_ID
  delete env.PLUR_HOOK_HYBRID // the remote leg rides the hybrid search
  writeFileSync(join(dir, '.plur', 'config.yaml'),
    `embeddings:\n  enabled: false\nstores:\n  - url: "${baseUrl}"\n    token: "${TOKEN}"\n    scope: "${SCOPE}"\n`)
  // The folder is mapped to the team scope, so the hook dials its store.
  writeFileSync(join(dir, '.plur', 'folders.yaml'), `version: 1\nfolders:\n  - path: ${repo}\n    scope: ${SCOPE}\n`)
})
afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

function run(args: string[], stdin = '', extra: NodeJS.ProcessEnv = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('node', [CLI, ...args], { env: { ...env, ...extra }, cwd: repo })
    let out = ''
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`timeout: ${out}`)) }, 30_000)
    child.stdout.on('data', d => { out += String(d) })
    child.stderr.on('data', d => { out += String(d) })
    child.on('close', () => { clearTimeout(timer); resolve(out) })
    child.stdin.end(stdin)
  })
}

const source = () => lastRecallHeaders?.['x-plur-source']

describe('the hook names itself to the team server (#1973)', () => {
  it('first prompt: hook:prompt', async () => {
    const out = await run(['hook-inject'], JSON.stringify({ session_id: 'trigger-1', cwd: repo, prompt: 'what are the deployment conventions' }))
    expect(server.recallCalls, out).toBe(1)
    expect(source()).toBe('hook:prompt')
    expect(String(lastRecallHeaders?.['x-plur-client'])).toMatch(/^plur-core/)
  }, 60_000)

  it('which trigger a session injection reports, by the event that fired', () => {
    expect(sessionInjectTrigger('SessionStart')).toBe('hook:session-start')
    expect(sessionInjectTrigger('UserPromptSubmit')).toBe('hook:prompt')
  })

  it('event hooks report hook:event', () => {
    expect(eventInjectOptions({ remoteOnly: true }).trigger).toBe('hook:event')
    expect(eventInjectOptions({ remoteOnly: false }).trigger).toBe('hook:event')
  })
})

describe('a command typed at a terminal reports cli, never a hook (#1973)', () => {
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
})
