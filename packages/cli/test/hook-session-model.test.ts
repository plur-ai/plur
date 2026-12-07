import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readdirSync, realpathSync, statSync, readFileSync, utimesSync } from 'fs'
import { createHash } from 'crypto'
import { spawn } from 'child_process'
import { join } from 'path'
import { tmpdir } from 'os'
import { Plur } from '@plur-ai/core'
import { getToolDefinitions, _resetSessionTelemetry } from '../../mcp/src/tools.js'
import { runCli } from './helpers/spawn.js'
import { builtCliPath } from './helpers/built-cli.js'

const CLI = builtCliPath(join(__dirname, '..'))

/** The session rule of packages/core/src/session-files.ts, through the built hooks (#1345 #1444 #1446 #1448 #1449 #1486 #1490). */
describe('one session model for the hooks', () => {
  let home: string
  let state: string
  let sessions: string
  const SID = '5f0c2f7e-1111-4222-8333-444455556666'

  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'plur-session-model-')))
    for (const d of ['tmp', '.plur']) mkdirSync(join(home, d))
    state = join(home, 'tmp', 'plur-sessions')
    sessions = join(home, '.plur', 'sessions')
    writeFileSync(join(home, '.mcp.json'), JSON.stringify({ mcpServers: { plur: { command: 'plur-mcp' } } }))
  })
  afterEach(() => rmSync(home, { recursive: true, force: true }))

  const env = (extra: Record<string, string> = {}) => ({
    ...process.env, HOME: home, USERPROFILE: home, TMPDIR: join(home, 'tmp'), PLUR_PATH: join(home, '.plur'),
    PLUR_DISABLE_EMBEDDINGS: '1', CLAUDE_SESSION_ID: '', ...extra,
  })
  const hook = (args: string | string[], input: unknown, extra: Record<string, string> = {}) =>
    runCli('node', [CLI, ...[args].flat()], { input: JSON.stringify(input), encoding: 'utf-8', cwd: home, env: env(extra) })

  function checkpoint(key: string): string {
    mkdirSync(sessions, { recursive: true, mode: 0o700 })
    const path = join(sessions, `${key}.checkpoint.json`)
    const now = new Date().toISOString()
    writeFileSync(path, JSON.stringify({ session_id: key, started_at: now, last_checkpoint: now, stop_count: 10, cwd: home }))
    return path
  }
  /** Every file left for the session, in the temp folder and the store. */
  const filesOf = (id: string) => [join(home, 'tmp'), state, join(home, 'tmp', 'plur-codex-sessions'), sessions, join(home, '.plur', 'folder-nonces')]
    .flatMap(d => existsSync(d) ? readdirSync(d).filter(n => n.includes(id.slice(0, 30))).map(n => join(d, n)) : [])

  it('a new session is injected beside a stale marker of the hook\'s parent process', () => {
    mkdirSync(state, { mode: 0o700 })
    for (const pid of [process.pid, process.ppid]) writeFileSync(join(state, `${pid}.marker`), JSON.stringify({ task: 't', sessionId: 'STALE' }))
    const r = hook('hook-inject', { session_id: SID, prompt: 'first' })
    expect(r.stdout).toContain('session started')
    expect(r.stdout).not.toContain('STALE')
  }, 60_000)

  it('SessionEnd never closes another session\'s checkpoint, whatever the environment says', () => {
    const others = ['env-other', String(process.pid), String(process.ppid), 'default'].map(checkpoint)
    hook('hook-session-end', { session_id: SID, cwd: home }, { CLAUDE_SESSION_ID: 'env-other' })
    hook('hook-session-end', { session_id: SID, cwd: home }, { CLAUDE_SESSION_ID: '@@@' })
    hook('hook-session-end', { session_id: SID, cwd: home })
    for (const cp of others) expect(existsSync(cp), cp).toBe(true)
  }, 60_000)

  describe('plur_session_end with PLUR\'s own session id', () => {
    const saved = { PLUR_PATH: process.env.PLUR_PATH, CLAUDE_SESSION_ID: process.env.CLAUDE_SESSION_ID }
    afterEach(() => {
      for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v
      _resetSessionTelemetry()
    })
    const call = async (name: string, args: Record<string, unknown>): Promise<any> => {
      process.env.PLUR_PATH = join(home, '.plur')
      delete process.env.CLAUDE_SESSION_ID
      return getToolDefinitions('full').find(t => t.name === name)!.handler(args, new Plur({ path: join(home, '.plur') }))
    }

    it.each([
      ['a list of content blocks', (r: unknown) => [{ type: 'text', text: JSON.stringify(r) }]],
      ['a result object', (r: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(r, null, 2) }] })],
      ['plain text', (r: unknown) => JSON.stringify(r, null, 2)],
    ])('removes the Stop checkpoint of the editor session (tool response: %s)', async (_shape, wrap) => {
      const started = await call('plur_session_start', { task: 'link the sessions' })
      hook('hook-session-mark', { session_id: SID, cwd: home, tool_name: 'mcp__plur__plur_session_start', tool_response: wrap(started) })
      const mine = checkpoint(SID)
      const other = checkpoint('another-session')
      await call('plur_session_end', { summary: 'done', session_id: started.session_id })
      expect(existsSync(mine)).toBe(false)
      expect(existsSync(other)).toBe(true)
    }, 60_000)

    it('works for the id the first injection printed, too', async () => {
      const id = /Session ID: ([0-9a-f-]{36})/.exec(hook('hook-inject', { session_id: SID, prompt: 'first' }).stdout)![1]
      const mine = checkpoint(SID)
      await call('plur_session_end', { summary: 'done', session_id: id })
      expect(existsSync(mine)).toBe(false)
    }, 60_000)

    it('leaves another session\'s checkpoint alone when the id is not linked (an older hook ran)', async () => {
      const other = [process.ppid, process.pid].map(p => checkpoint(String(p)))
      const started = await call('plur_session_start', { task: 'no link' })
      await call('plur_session_end', { summary: 'done', session_id: started.session_id })
      for (const cp of other) expect(existsSync(cp)).toBe(true)
    }, 60_000)
  })

  it('SessionEnd removes every file of the session and no other', () => {
    for (const id of [SID, 'other-session']) {
      hook('hook-inject', { session_id: id, prompt: 'first' })
      hook('hook-inject', { session_id: id, prompt: 'second' })
      hook(['hook-inject', '--event', 'subagent'], { session_id: id, agent_id: 'a1', agent_type: 'Explore', hook_event_name: 'SubagentStart' })
      hook('hook-session-resume', { session_id: id, cwd: home, hook_event_name: 'SessionStart', source: 'resume' })
      hook('hook-session-guard', { session_id: id, cwd: home, tool_name: 'Bash' })
      hook('hook-session-mark', { session_id: id, cwd: home, tool_response: '{"session_id":"plur-side-id"}' })
      hook('hook-learn-check', { session_id: id, cwd: home }, { PLUR_CHECKPOINT_INTERVAL: '1' })
      // Files whose cause is hard to stage here: an asked folder, a subagent's pins, a lock left by a killed hook.
      for (const ext of ['0123456789abcdef.folder-asked', 'folder-asked', 'attempts', 'event-hybrid']) writeFileSync(join(state, `${id}.${ext}`), '')
    }
    const others = filesOf('other-session').sort()
    expect(filesOf(SID).length).toBe(others.length)
    expect(others.length).toBeGreaterThan(8)
    const foreign = [`${SID}.json`, 'notes.txt'].map(n => join(state, n))
    for (const f of foreign) { writeFileSync(f, ''); utimesSync(f, 1, 1) }
    hook('hook-session-end', { session_id: SID, cwd: home })
    hook('hook-inject', { session_id: 'third', prompt: 'first' }) // sweeps
    for (const f of foreign) { expect(existsSync(f), 'not a file PLUR wrote').toBe(true); rmSync(f) }
    expect(filesOf(SID)).toEqual([])
    expect(filesOf('other-session').sort()).toEqual(others)
  }, 120_000)

  it('SessionEnd removes a subagent\'s pin marker with the session\'s', async () => {
    const { bumpPinEpoch, pinMarkerPath } = await import('../src/lib/pin-marker.js')
    const tmp = process.env.TMPDIR
    process.env.TMPDIR = join(home, 'tmp')
    try {
      for (const ctx of [SID, `${SID}#agent:a1`]) {
        expect(bumpPinEpoch(ctx)).not.toBeNull()
        expect(existsSync(pinMarkerPath(ctx)!)).toBe(true)
      }
      hook('hook-session-end', { session_id: SID, cwd: home })
      expect(readdirSync(state)).toEqual([])
    } finally {
      if (tmp === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = tmp
    }
  }, 60_000)

  it('two first prompts that race inject once', async () => {
    // The second hook starts while the first holds the lock and gets there after the first is done.
    const start = (prompt: string, extra: Record<string, string> = {}) => new Promise<string>((resolve, reject) => {
      const p = spawn('node', [CLI, 'hook-inject'], { cwd: home, env: env(extra) })
      let out = ''
      p.stdout.on('data', d => { out += d })
      p.on('error', reject)
      p.on('close', () => resolve(out))
      p.stdin.end(JSON.stringify({ session_id: SID, prompt }))
    })
    // Pause hook two between its first look at the marker and the lock.
    const preload = join(home, 'pause.mjs')
    writeFileSync(preload, `
      import fs from 'fs'; import { syncBuiltinESMExports } from 'module'
      const open = fs.openSync
      fs.openSync = (p, ...a) => {
        if (String(p).endsWith('.injecting')) {
          fs.writeFileSync(${JSON.stringify(join(home, 'paused'))}, '')
          const end = Date.now() + 40_000
          while (!fs.existsSync(${JSON.stringify(join(home, 'go'))}) && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50)
        }
        return open(p, ...a)
      }
      syncBuiltinESMExports()`)
    const second = start('no, from now on always use pnpm', { NODE_OPTIONS: `--import ${preload}`, PLUR_HOOK_CEILING_MS: '50000' })
    while (!existsSync(join(home, 'paused'))) await new Promise(r => setTimeout(r, 50))
    const first = await start('first')
    writeFileSync(join(home, 'go'), '')
    expect(first).toContain('session started')
    const out = await second
    expect(out).not.toContain('session started')
    expect(out).toContain('CORRECTION SIGNAL') // its own correction is not lost
  }, 90_000)

  it.skipIf(process.platform === 'win32')('a 5,000 character prompt leaves a short, owner-only marker', () => {
    hook('hook-inject', { session_id: SID, prompt: 'x'.repeat(5000) })
    const marker = join(state, `${SID}.marker`)
    expect(statSync(marker).size).toBeLessThan(1200)
    expect(statSync(marker).mode & 0o777).toBe(0o600)
  }, 60_000)

  it('a session started by 0.24 hooks carries on: no second injection, its checkpoint closed, its files removed', () => {
    mkdirSync(state, { mode: 0o755 })
    writeFileSync(join(state, `${SID}.marker`), JSON.stringify({ task: 'x'.repeat(5000), sessionId: 'PLUR-024' }), { mode: 0o644 })
    writeFileSync(join(state, `${SID}.guard-count`), '1')
    const subagentPins = `${SID}#agent:a1`.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40) + '-' + createHash('sha256').update(`${SID}#agent:a1`).digest('hex').slice(0, 20)
    writeFileSync(join(state, `${subagentPins}.pins`), '{}')
    const cp = checkpoint(SID)
    expect(hook('hook-inject', { session_id: SID, prompt: 'next' }).stdout).not.toContain('session started')
    hook('hook-session-end', { session_id: SID, cwd: home })
    expect(existsSync(cp)).toBe(false)
    expect(readdirSync(state)).toEqual([`${subagentPins}.pins`]) // an old name nothing reads; the weekly sweep takes it
    const old = new Date(Date.now() - 8 * 86_400_000)
    utimesSync(join(state, `${subagentPins}.pins`), old, old)
    hook('hook-inject', { session_id: 'later-session', prompt: 'first' })
    expect(existsSync(join(state, `${subagentPins}.pins`))).toBe(false)
  }, 60_000)

  it('the guard refuses one tool call per session, also when calls arrive together', async () => {
    const runs = await Promise.all(Array.from({ length: 4 }, () => new Promise<string>((resolve, reject) => {
      const p = spawn('node', [CLI, 'hook-session-guard'], { cwd: home, env: env() })
      let out = ''
      p.stdout.on('data', d => { out += d })
      p.on('error', reject)
      p.on('close', () => resolve(out))
      p.stdin.end(JSON.stringify({ session_id: SID, cwd: home, tool_name: 'Bash' }))
    })))
    expect(runs.filter(o => o.includes('deny'))).toHaveLength(1)
  }, 60_000)

  it('an observed tool call names the editor session', () => {
    hook('hook-observe', { session_id: SID, cwd: home, tool_name: 'Bash', tool_input: { command: 'ls' } })
    const dir = join(home, '.plur', 'observations')
    expect(JSON.parse(readFileSync(join(dir, readdirSync(dir)[0]), 'utf8')).session).toBe(SID)
  }, 60_000)
})
