import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readdirSync, readFileSync, existsSync } from 'fs'
import { join } from 'path'
import { tmpdir, hostname } from 'os'
import { runCli } from './helpers/spawn.js'
import { builtCliPath } from './helpers/built-cli.js'

const CLI = builtCliPath(join(__dirname, '..'))
const SLOW_LOCK = join(__dirname, 'helpers', 'slow-store-lock.mjs')
const EXIT_INSIDE_LOCK = join(__dirname, 'exit-inside-store-lock.mjs')

/**
 * #1343: every hook that force-exits must not leave the store lock behind.
 *
 * `process.exit()` does not wait for in-flight async work. When the process is
 * inside a store write at that moment, the lock file stays. Before #1354 it was
 * an EMPTY one (the O_EXCL create landed, the token write had not), which core
 * waited out for its 60s stale threshold; on the Claude Code hook that cost
 * every later first prompt its memory (#1313). Core now publishes the lock with
 * its token by hard link, so what stays is a lock naming this (dead) pid — taken
 * over at once on this host, but still 60s for a waiter that cannot probe it.
 *
 * In the Codex and Antigravity hooks the write at risk is the abandoned hybrid
 * search's injection counter: the BM25 fallback that serves the turn writes
 * nothing. The preload exit-inside-store-lock.mjs brings the hook to its exit
 * step while that write is taking the lock, and logs that it did.
 *
 * Every test runs against a temp HOME / PLUR_PATH / TMPDIR — never ~/.plur.
 */

let dir: string
let store: string

function baseEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: dir, USERPROFILE: dir, TMPDIR: join(dir, 'tmp'), PLUR_PATH: store,
  }
  // Without the embedder the hybrid leg ranks by keywords and then writes its
  // counter, so the write comes every time and needs no model.
  env.PLUR_DISABLE_EMBEDDINGS = '1'
  delete env.PLUR_HOOK_HYBRID
  delete env.PLUR_CODEX_HYBRID
  delete env.PLUR_HOOK_NO_EXIT
  return { ...env, ...extra }
}

// The lock, and anything else the lock protocol leaves beside it: a private
// publish file (#1354), a takeover claim or a guard slot. None should survive
// an exit that waited for the store to go idle.
function locksLeft(): string[] {
  if (!existsSync(store)) return []
  return readdirSync(store).filter(f => f.startsWith('engrams.yaml.lock'))
}

function runHook(hook: string, payload: Record<string, unknown>, extra: Record<string, string>, preload = SLOW_LOCK) {
  return runCli('node', ['--import', preload, CLI, hook], {
    input: JSON.stringify(payload),
    encoding: 'utf-8', timeout: 40_000, env: baseEnv(extra), cwd: dir,
  })
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'plur-force-exit-lock-'))
  store = join(dir, '.plur')
  mkdirSync(join(dir, 'tmp'), { recursive: true })
  writeFileSync(join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { plur: { command: 'plur-mcp' } } }))
  const seeded = runCli('node', [CLI, 'learn', 'codeword basalt-heron: at a general session start, check the force-exit lock', '--json'], {
    encoding: 'utf-8', timeout: 20_000, env: { ...baseEnv({}), PLUR_DISABLE_EMBEDDINGS: '1' }, cwd: dir,
  })
  expect(seeded.status).toBe(0)
})

afterEach(() => {
  rmSync(dir, { recursive: true, force: true })
})

/** Run a Codex / Antigravity hook that reaches its exit inside its own lock acquisition. */
function runExitingInsideLock(hook: string, payload: Record<string, unknown>, at: 'held' | 'in-flight') {
  const log = join(dir, 'exit.log')
  const r = runHook(hook, payload,
    { PLUR_HOOK_HYBRID_DEADLINE_MS: '1', PLUR_TEST_EXIT_AT: at, PLUR_TEST_EXIT_LOG: log }, EXIT_INSIDE_LOCK)
  // The hook was ready to exit first, and the acquisition still finished.
  expect(existsSync(log) ? readFileSync(log, 'utf-8') : 'the hook never took the store lock').toBe('exit-step\nacquired\n')
  return r
}

describe('force-exiting hooks leave no store lock behind (#1343)', () => {
  it('hook-codex-inject, exiting past a missed hybrid deadline', () => {
    const r = runExitingInsideLock('hook-codex-inject',
      { session_id: 'codex-inject-1', hook_event_name: 'UserPromptSubmit', prompt: 'basalt-heron codeword' },
      'held')
    expect(r.status).toBe(0)
    expect(r.stderr).toContain('hybrid injection exceeded 1ms')
    expect(JSON.parse(r.stdout).hookSpecificOutput.additionalContext).toContain('basalt-heron')
    expect(locksLeft()).toEqual([])
  }, 60_000)

  it('hook-codex-session-start, exiting past a missed hybrid deadline', () => {
    const r = runExitingInsideLock('hook-codex-session-start',
      { session_id: 'codex-start-1', hook_event_name: 'SessionStart', source: 'startup' },
      'held')
    expect(r.status).toBe(0)
    expect(r.stderr).toContain('hybrid injection exceeded 1ms')
    expect(JSON.parse(r.stdout).hookSpecificOutput.additionalContext).toContain('session started')
    expect(locksLeft()).toEqual([])
  }, 60_000)

  it('hook-agy-pre-invocation, exiting past a missed hybrid deadline', () => {
    const transcript = join(dir, 'transcript.jsonl')
    writeFileSync(transcript, JSON.stringify({
      step_index: 0, type: 'USER_INPUT', content: '<USER_REQUEST>\nbasalt-heron codeword\n</USER_REQUEST>',
    }) + '\n')
    const r = runExitingInsideLock('hook-agy-pre-invocation',
      { conversationId: 'agy-1', invocationNum: 0, transcriptPath: transcript, workspacePaths: [dir] },
      'held')
    expect(r.status).toBe(0)
    expect(r.stderr).toContain('hybrid injection exceeded 1ms')
    expect(r.stdout).toContain('basalt-heron')
    expect(locksLeft()).toEqual([])
  }, 60_000)

  it('hook-codex-inject, exiting while its next lock acquisition is issued but not yet on disk', () => {
    // The lock publish (the hard link) is issued, with NO file on disk. A
    // disk-only check passes, and exiting there lands the lock. Only an
    // in-process count of lock operations can see it (core's pendingStoreLockOps).
    const r = runExitingInsideLock('hook-codex-inject',
      { session_id: 'codex-inject-inflight', hook_event_name: 'UserPromptSubmit', prompt: 'basalt-heron codeword' },
      'in-flight')
    expect(r.status).toBe(0)
    expect(r.stderr).toContain('hybrid injection exceeded 1ms')
    expect(JSON.parse(r.stdout).hookSpecificOutput.additionalContext).toContain('basalt-heron')
    expect(locksLeft()).toEqual([])
  }, 60_000)

  it('hook-inject, when its watchdog fires mid-write', () => {
    // BM25 only, so the one store write is the awaited injection counter —
    // and the watchdog (1s) fires while that acquisition is still in progress
    // (1.8s after its lock lands).
    const r = runHook('hook-inject',
      { session_id: 'claude-watchdog-1', hook_event_name: 'UserPromptSubmit', prompt: 'basalt-heron codeword' },
      { PLUR_HOOK_HYBRID: '0', PLUR_HOOK_CEILING_MS: '1000', PLUR_TEST_LOCK_ACQUIRE_DELAYS_MS: '1800' })
    expect(r.status).toBe(0)
    // A stopped run prints nothing, even though the watchdog now waits for the
    // write in flight before exiting.
    expect(r.stdout).toBe('')
    expect(locksLeft()).toEqual([])
  }, 60_000)
})

describe('the shared exit wait (#1343)', () => {
  it('runCodexHook — the exit of every Codex and Antigravity hook — waits for its own store lock', async () => {
    // Pins the hooks that never open the store today (codex guard / post-tool /
    // session-end, agy guard): they exit through the same wait, so a store
    // write added to any of them later is covered without remembering to.
    const { runCodexHook } = await import('../src/lib/codex-hook-io.js')
    const { createPlur } = await import('../src/plur.js')
    const saved = { HOME: process.env.HOME, NO_EXIT: process.env.PLUR_HOOK_NO_EXIT }
    process.env.HOME = dir
    process.env.PLUR_HOOK_NO_EXIT = '1'
    try {
      const plur = createPlur({ path: store })
      const lock = join(plur.storageRoot, 'engrams.yaml.lock')
      writeFileSync(lock, `${hostname()}:${process.pid}:${Date.now()}:0`)
      setTimeout(() => rmSync(lock, { force: true }), 300)
      const t = Date.now()
      await runCodexHook('test', async () => {})
      expect(Date.now() - t).toBeGreaterThanOrEqual(250)
      expect(locksLeft()).toEqual([])
    } finally {
      process.env.HOME = saved.HOME
      if (saved.NO_EXIT === undefined) delete process.env.PLUR_HOOK_NO_EXIT
      else process.env.PLUR_HOOK_NO_EXIT = saved.NO_EXIT
    }
  })

  it('the Claude Code watchdog, waiting for its lock, still exits before the harness kills the hook', async () => {
    const { HOOK_CEILING_DEFAULT_MS, WATCHDOG_LOCK_WAIT_MS } = await import('../src/commands/hook-inject.js')
    const { CLAUDE_INJECT_TIMEOUT_S } = await import('../src/lib/claude-inject-budget.js')
    expect(HOOK_CEILING_DEFAULT_MS + WATCHDOG_LOCK_WAIT_MS).toBeLessThanOrEqual(CLAUDE_INJECT_TIMEOUT_S * 1000 - 2_000)
  })
})
