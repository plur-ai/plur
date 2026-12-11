/**
 * #1269: editor hooks and `plur sync` flush the outbox.
 *
 * An enterprise deployment reported engrams that stayed on laptops: queued
 * team writes were only retried by MCP session start / sync / outbox and by
 * `plur outbox --flush`. No editor hook flushed, and `plur sync` did not
 * either, although `plur outbox` said it did.
 *
 * Driven end to end: a real spawned CLI process against a real-HTTP stub, so
 * "the hook exits promptly" is measured on the wall clock the harness sees.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, utimesSync, readFileSync } from 'fs'
import { join } from 'path'
import { tmpdir, hostname } from 'os'
import { spawn } from 'child_process'
import { createServer, type Socket, type AddressInfo } from 'net'
import { Plur } from '@plur-ai/core'
import { StubServer } from '../../core/test/helpers/stub-server.js'
import { isolateGitConfig } from '../../core/test/helpers/git-isolation.js'
import { builtCliPath } from './helpers/built-cli.js'
import { outboxMayHaveEntries } from '../src/lib/hook-outbox-flush.js'

const CLI = builtCliPath(join(__dirname, '..'))
const TOKEN = 'hook-outbox-token'
const SCOPE = 'group:test'

let server: StubServer
let baseUrl: string

beforeAll(async () => {
  server = new StubServer(TOKEN)
  baseUrl = (await server.start()).url
})
afterAll(async () => { await server.stop() })

interface Ran { code: number | null; stdout: string; stderr: string; ms: number }

/** Async spawn: the stub server lives in THIS process and must keep answering. */
function runCli(args: string[], opts: { cwd: string; env: Record<string, string>; input?: string }): Promise<Ran> {
  return new Promise((resolve, reject) => {
    const t0 = Date.now()
    const child = spawn('node', [CLI, ...args], {
      cwd: opts.cwd,
      env: { ...process.env, ...opts.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', d => { stdout += d })
    child.stderr.on('data', d => { stderr += d })
    const killer = setTimeout(() => child.kill('SIGKILL'), 60_000)
    child.on('error', reject)
    child.on('close', code => {
      clearTimeout(killer)
      resolve({ code, stdout, stderr, ms: Date.now() - t0 })
    })
    child.stdin.end(opts.input ?? '')
  })
}

async function waitFor(pred: () => Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const until = Date.now() + timeoutMs
  while (!(await pred())) {
    if (Date.now() > until) throw new Error('waitFor timed out')
    await new Promise(r => setTimeout(r, 10))
  }
}

describe('outbox flush from hooks and plur sync (#1269)', () => {
  // `plur sync` commits, and the spawned CLI inherits process.env: give its
  // git an identity (and no developer config), or `git commit` fails on CI
  // runners that have no account name to fall back on.
  isolateGitConfig()

  let root: string
  let project: string
  let store: string
  let env: Record<string, string>

  beforeEach(() => {
    server.reset()
    root = mkdtempSync(join(tmpdir(), 'plur-hook-outbox-'))
    project = join(root, 'project')
    store = join(root, 'store')
    mkdirSync(project, { recursive: true })
    mkdirSync(store, { recursive: true })
    // Marks the project plur-enabled for every harness's configured-guard.
    writeFileSync(join(project, '.mcp.json'), JSON.stringify({ mcpServers: { plur: { command: 'plur-mcp' } } }))
    writeFileSync(
      join(store, 'config.yaml'),
      `index: false\nembeddings:\n  enabled: false\nstores:\n  - url: "${baseUrl}"\n    token: "${TOKEN}"\n    scope: "${SCOPE}"\n    shared: true\n    readonly: false\n`,
    )
    env = {
      PLUR_PATH: store,
      HOME: join(root, 'home'),
      CODEX_HOME: join(root, 'codex'),
    }
    mkdirSync(env.HOME, { recursive: true })
  })
  afterEach(() => { rmSync(root, { recursive: true, force: true }) })

  /** Queue `n` team writes by making the remote refuse them at learn time. */
  async function queue(n: number): Promise<void> {
    const plur = new Plur({ path: store })
    server.appendErrorResponse = { status: 503, body: 'down for the test' }
    for (let i = 0; i < n; i++) {
      await plur.learnRouted(`hook outbox engram ${i}`, { scope: SCOPE, type: 'behavioral' })
    }
    await waitFor(async () => (await plur.listOutbox()).length === n
      && (await plur.listOutbox()).every(e => e.attempt_count >= 1))
    server.appendErrorResponse = null
  }

  async function pending(): Promise<number> {
    return new Plur({ path: store }).outboxCount()
  }

  const HOOKS: Array<{ name: string; args: string[]; input: string }> = [
    { name: 'Claude Code session-end', args: ['hook-session-end'], input: JSON.stringify({ session_id: 'cc-outbox-1', cwd: '' }) },
    { name: 'Codex session-end', args: ['hook-codex-session-end'], input: JSON.stringify({ session_id: 'codex-outbox-1' }) },
    { name: 'Cursor stop', args: ['hook-cursor-stop'], input: JSON.stringify({ conversation_id: 'cursor-outbox-1', status: 'completed' }) },
  ]

  for (const hook of HOOKS) {
    describe(hook.name, () => {
      it('drains the outbox when the remote is healthy', async () => {
        await queue(2)
        const r = await runCli(hook.args, { cwd: project, env, input: hook.input })
        expect(r.code, r.stderr).toBe(0)
        expect(await pending()).toBe(0)
        expect(server.engramCount).toBe(2)
      })

      it('leaves entries queued and still exits 0 when the remote fails', async () => {
        await queue(1)
        server.appendErrorResponse = { status: 500, body: 'still broken' }
        const r = await runCli(hook.args, { cwd: project, env, input: hook.input })
        expect(r.code, r.stderr).toBe(0)
        expect(await pending()).toBe(1)
      })

      it('cuts a slow remote at the budget and exits 0 promptly, entries still queued', async () => {
        await queue(2)
        server.appendDelayMs = 30_000
        const r = await runCli(hook.args, {
          cwd: project,
          env: { ...env, PLUR_HOOK_OUTBOX_FLUSH_MS: '500' },
          input: hook.input,
        })
        expect(r.code, r.stderr).toBe(0)
        // Well inside every harness budget (3s for Codex and Cursor) and far
        // short of the 30s the remote would have held the request.
        expect(r.ms).toBeLessThan(6_000)
        expect(await pending()).toBe(2)
      })
    })
  }

  // #1448, #1490: these payloads stopped the hook before the flush. The last one
  // has a folder where its checkpoint file belongs.
  it.each(['{"session_id":123}', '{"session_id":{}}', 'null', '{"session_id":"cc-dir"}'])('Claude Code session-end with the payload %s still drains the outbox', async input => {
    await queue(1)
    mkdirSync(join(store, 'sessions', 'cc-dir.checkpoint.json'), { recursive: true })
    const r = await runCli(['hook-session-end'], { cwd: project, env, input })
    expect(r.code, r.stderr).toBe(0)
    expect(await pending()).toBe(0)
  })

  // A store host that never finishes connecting (a VPN-only store while the
  // VPN is down) left the connect pending after the hook's budget ran out:
  // undici rejects an aborted fetch but keeps its connector going until its
  // own 10s connect timeout. That open handle kept node alive — measured 16s
  // on macOS against Claude Code's 5s SessionEnd budget, which reports the hook
  // as "Hook cancelled". A local socket that accepts and never answers the TLS
  // handshake holds the request in the same connect phase, deterministically.
  it('Claude Code session-end exits within its budget when the store never finishes connecting', async () => {
    await queue(1)
    const held: Socket[] = []
    const silent = createServer(sock => { held.push(sock) })
    await new Promise<void>(r => silent.listen(0, '127.0.0.1', () => r()))
    const port = (silent.address() as AddressInfo).port
    try {
      writeFileSync(
        join(store, 'config.yaml'),
        `index: false\nembeddings:\n  enabled: false\nstores:\n  - url: "https://127.0.0.1:${port}"\n    token: "${TOKEN}"\n    scope: "${SCOPE}"\n    shared: true\n    readonly: false\n`,
      )
      const r = await runCli(['hook-session-end'], {
        cwd: project,
        env: { ...env, PLUR_HOOK_OUTBOX_FLUSH_MS: '500' },
        input: JSON.stringify({ session_id: 'cc-silent-1', cwd: '' }),
      })
      expect(r.code, r.stderr).toBe(0)
      expect(r.ms).toBeLessThan(4_000)
      expect(await pending()).toBe(1)
    } finally {
      for (const sock of held) sock.destroy()
      await new Promise<void>(r => silent.close(() => r()))
    }
  })

  it('Cursor stop fires every turn, so it retries at most once per interval', async () => {
    await queue(1)
    server.appendErrorResponse = { status: 500, body: 'still broken' }
    const first = await runCli(HOOKS[2].args, { cwd: project, env, input: HOOKS[2].input })
    expect(first.code, first.stderr).toBe(0)
    expect(await pending()).toBe(1)

    // The remote recovers, but the next turn is inside the interval: no retry,
    // so a dead store costs one flush per interval rather than one per turn.
    server.appendErrorResponse = null
    const second = await runCli(HOOKS[2].args, { cwd: project, env, input: HOOKS[2].input })
    expect(second.code, second.stderr).toBe(0)
    expect(await pending()).toBe(1)

    // Session-end hooks are not throttled.
    const end = await runCli(HOOKS[0].args, { cwd: project, env, input: HOOKS[0].input })
    expect(end.code, end.stderr).toBe(0)
    expect(await pending()).toBe(0)
  })

  it('a throttle marker dated in the future (clock skew) does not block the Cursor stop flush', async () => {
    await queue(1)
    const marker = join(store, 'cache', 'hook-cursor-stop.outbox-flush')
    mkdirSync(join(store, 'cache'), { recursive: true })
    writeFileSync(marker, 'from a clock two days ahead')
    const future = new Date(Date.now() + 2 * 86_400_000)
    utimesSync(marker, future, future)

    const r = await runCli(HOOKS[2].args, { cwd: project, env, input: HOOKS[2].input })
    expect(r.code, r.stderr).toBe(0)
    expect(await pending()).toBe(0)
  })

  // Decision C4 changed this test: the next flush simply retries (no lookup),
  // with the key persisted on the row before the first POST — so a
  // key-honouring server keeps exactly one row.
  it('a hook abandoned after its POST landed is retried with the same key; a key-honouring server keeps one row', async () => {
    server.honourIdempotency = true
    await queue(1)
    // Another writer takes the store lock once the POST has arrived (the flush
    // needs the lock itself before it, to count the send), so the merge-back
    // waits and the Codex hook's outer timer gives up and force-exits.
    const lock = join(store, 'engrams.yaml.lock')
    server.appendHook = async () => { writeFileSync(lock, `${hostname()}:${process.pid}:${Date.now()}:0`) }
    try {
      const r = await runCli(HOOKS[1].args, { cwd: project, env, input: HOOKS[1].input })
      expect(r.code, r.stderr).toBe(0)
      expect(server.engramCount).toBe(1)
      // Abandoned before the merge-back: still queued here.
      expect(await pending()).toBe(1)
    } finally {
      server.appendHook = null
      rmSync(lock, { force: true })
    }

    // Next flush: re-posts with the same key; the server collapses it.
    const result = await new Plur({ path: store }).flushOutbox()
    expect(result.flushed).toBe(1)
    expect(server.engramCount).toBe(1)
    expect(new Set(server.appendKeys.filter(Boolean)).size).toBe(1)
    expect(await pending()).toBe(0)
  })

  it('an empty PLUR_PATH counts as unset: the hook flushes ~/.plur, not a store in the current directory', async () => {
    // The store under the (temp) HOME, where an unset PLUR_PATH points.
    const homeStore = join(env.HOME, '.plur')
    mkdirSync(homeStore, { recursive: true })
    writeFileSync(join(homeStore, 'config.yaml'), readFileSync(join(store, 'config.yaml'), 'utf8'))
    const plur = new Plur({ path: homeStore })
    server.appendErrorResponse = { status: 503, body: 'down for the test' }
    await plur.learnRouted('queued under the home store', { scope: SCOPE, type: 'behavioral' })
    server.appendErrorResponse = null
    expect(await plur.outboxCount()).toBe(1)

    const r = await runCli(HOOKS[0].args, { cwd: project, env: { ...env, PLUR_PATH: '' }, input: HOOKS[0].input })
    expect(r.code, r.stderr).toBe(0)
    expect(await new Plur({ path: homeStore }).outboxCount()).toBe(0)
  })

  it('the kill-switch turns the hook flush off', async () => {
    await queue(1)
    const r = await runCli(['hook-session-end'], {
      cwd: project,
      env: { ...env, PLUR_HOOK_OUTBOX_FLUSH: '0' },
      input: HOOKS[0].input,
    })
    expect(r.code, r.stderr).toBe(0)
    expect(await pending()).toBe(1)
  })

  it('plur sync flushes the outbox and reports it', async () => {
    await queue(2)
    const r = await runCli(['sync', '--json'], { cwd: project, env })
    expect(r.code, r.stderr).toBe(0)
    const out = JSON.parse(r.stdout.trim().split('\n').pop()!)
    expect(out.outbox).toMatchObject({ flushed: 2, pending: 0 })
    expect(await pending()).toBe(0)
  })

  it('plur sync leaves entries queued when the remote fails, and says so', async () => {
    await queue(1)
    server.appendErrorResponse = { status: 500, body: 'still broken' }
    const r = await runCli(['sync', '--json'], { cwd: project, env })
    expect(r.code, r.stderr).toBe(0)
    const out = JSON.parse(r.stdout.trim().split('\n').pop()!)
    expect(out.outbox).toMatchObject({ flushed: 0, pending: 1 })
    expect(await pending()).toBe(1)
  })

  it('plur sync reports writes skipped behind an open circuit breaker, and why', async () => {
    await queue(1)
    // Fail until the host's breaker opens.
    server.appendErrorResponse = { status: 503, body: 'still broken' }
    const plur = new Plur({ path: store })
    for (let i = 0; i < 5; i++) {
      const res = await plur.flushOutbox()
      if (res.expired_warnings.some(w => /circuit breaker/.test(w))) break
    }
    server.appendErrorResponse = null

    const r = await runCli(['sync', '--json'], { cwd: project, env })
    expect(r.code, r.stderr).toBe(0)
    const out = JSON.parse(r.stdout.trim().split('\n').pop()!)
    expect(out.outbox).toMatchObject({ flushed: 0, skipped: 1, pending: 1 })
    expect(out.outbox.warnings.join('\n')).toMatch(/circuit breaker open/)
    expect(await pending()).toBe(1)
  })

  describe('outboxMayHaveEntries (the no-load fast path)', () => {
    it('is false for a missing store and a store with no queued writes', async () => {
      expect(outboxMayHaveEntries(join(root, 'nope'))).toBe(false)
      const plur = new Plur({ path: store })
      await plur.learn('purely local', { type: 'behavioral' })
      expect(outboxMayHaveEntries(store)).toBe(false)
    })

    it('is true once a write is queued', async () => {
      await queue(1)
      expect(outboxMayHaveEntries(store)).toBe(true)
    })

    it('detects legacy _outbox and _retireRemote markers spanning a 64 KB chunk boundary', () => {
      const scanDir = join(root, 'chunk-scan')
      mkdirSync(scanDir, { recursive: true })
      const engramsFile = join(scanDir, 'engrams.yaml')
      const chunk = 64 * 1024

      // Large file without markers stays false.
      writeFileSync(engramsFile, 'a'.repeat(chunk * 2 + 123))
      expect(outboxMayHaveEntries(scanDir)).toBe(false)

      // `_outbox` split across the 64 KB boundary (`_out` at end of chunk 1, `box` at start of chunk 2).
      writeFileSync(engramsFile, 'x'.repeat(chunk - 4) + '_outbox' + 'y'.repeat(1024))
      expect(outboxMayHaveEntries(scanDir)).toBe(true)

      // `_retireRemote` split across the 128 KB boundary.
      writeFileSync(engramsFile, 'x'.repeat(chunk * 2 - 6) + '_retireRemote' + 'y'.repeat(1024))
      expect(outboxMayHaveEntries(scanDir)).toBe(true)
    })
  })
})
