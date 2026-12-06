/**
 * #1310 — every editor's end-of-turn hook rates the engrams its inject hook
 * delivered, from the reply text, as ranking-only (`source: "auto"`) feedback.
 *
 * Each case drives the REAL inject hook for that editor (so the recording of
 * injected ids is exercised, not simulated), then the end-of-turn hook with a
 * reply that quotes the engram, then reads the store back.
 *
 * Everything runs against a temp HOME, PLUR_PATH and TMPDIR.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync, readdirSync, existsSync, realpathSync } from 'fs'
import { join } from 'path'
import { tmpdir, hostname } from 'os'
import { loadEngrams } from '@plur-ai/core'
import { namespaceEngramId } from '../../core/src/engrams.js'
import { runCli } from './helpers/spawn.js'
import { builtCliPath } from './helpers/built-cli.js'

const CLI = builtCliPath(join(__dirname, '..'))
const STATEMENT = 'Always run the zebra-quartz migration before deploying the invoice service'

interface Env { root: string; project: string; plurPath: string; env: NodeJS.ProcessEnv }

function setup(): Env {
  const root = mkdtempSync(join(tmpdir(), 'plur-auto-rate-'))
  const project = join(root, 'project')
  const plurPath = join(root, '.plur')
  mkdirSync(join(project, '.cursor'), { recursive: true })
  mkdirSync(join(root, 'tmp'), { recursive: true })
  const mcp = JSON.stringify({ mcpServers: { plur: { command: 'plur-mcp' } } })
  writeFileSync(join(project, '.mcp.json'), mcp)
  writeFileSync(join(project, '.cursor', 'mcp.json'), mcp)
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    TMPDIR: join(root, 'tmp'),
    PLUR_PATH: plurPath,
    PLUR_DISABLE_EMBEDDINGS: '1',
    PLUR_HOOK_HYBRID_DEADLINE_MS: '1',
  }
  delete env.CLAUDE_SESSION_ID
  delete env.PLUR_AUTO_RATE
  delete env.PLUR_AUTO_CAPTURE
  return { root, project, plurPath, env }
}

function cli(e: Env, args: string[], input: unknown, extraEnv: Record<string, string> = {}) {
  const r = runCli(process.execPath, [CLI, ...args], {
    input: typeof input === 'string' ? input : JSON.stringify(input),
    encoding: 'utf-8',
    timeout: 60_000,
    cwd: e.project,
    env: { ...e.env, ...extraEnv },
  })
  // The hook may hand its store work to a background worker; wait for it so
  // assertions read the settled store.
  if (args[0] === 'hook-auto-rate') waitIdle(e)
  return { stdout: r.stdout ?? '', stderr: r.stderr ?? '', status: r.status }
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** Block until no auto-rate turn is queued and no worker is running. */
function waitIdle(e: Env, timeoutMs = 90_000): void {
  const dir = join(e.root, 'tmp', 'plur-auto-rate')
  const t0 = Date.now()
  while (existsSync(dir) && readdirSync(dir).some(f => /\.(queue|worker)(?!db)/.test(f))) {
    if (Date.now() - t0 > timeoutMs) throw new Error(`auto-rate still busy: ${readdirSync(dir).join(', ')}`)
    sleepSync(100)
  }
}

/** A large store written straight to YAML (no Plur round trip). */
function writeLargeStore(e: Env, n: number, extra: string): string {
  const lines = ['engrams:']
  const words = ['deploy', 'billing', 'cache', 'queue', 'schema', 'review', 'release', 'index', 'token', 'budget']
  const entry = (id: string, st: string) => lines.push(
    `  - id: ${id}`, '    version: 2', '    status: active', '    consolidated: false', '    type: behavioral',
    '    scope: global', '    visibility: private', `    statement: "${st}"`, '    commitment: leaning',
    "    activation: { retrieval_strength: 0.7, storage_strength: 1.0, frequency: 0, last_accessed: '2026-09-01' }",
    '    feedback_signals: { positive: 0, negative: 0, neutral: 0 }', '    associations: []', '    derivation_count: 1',
    '    tags: []', '    pack: null', '    abstract: null', '    derived_from: null', '    reference_count: 1', '    sources: []')
  for (let i = 1; i <= n; i++) entry(`ENG-2026-0901-${String(i).padStart(5, '0')}`, `Rule ${i}: prefer ${words[i % 10]} ${words[(i * 7) % 10]} handling in module ${i % 97}`)
  const target = 'ENG-2026-0902-00001'
  entry(target, extra)
  mkdirSync(e.plurPath, { recursive: true })
  writeFileSync(join(e.plurPath, 'engrams.yaml'), lines.join('\n') + '\n')
  return target
}

function engrams(e: Env): Array<Record<string, any>> {
  return loadEngrams(join(e.plurPath, 'engrams.yaml')) as Array<Record<string, any>>
}

function history(e: Env): Array<Record<string, any>> {
  const dir = join(e.plurPath, 'history')
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter(f => f.endsWith('.jsonl'))
    .flatMap(f => readFileSync(join(dir, f), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l)))
}

function seed(e: Env, statement: string = STATEMENT): string {
  const r = cli(e, ['learn', statement, '--scope', 'global', '--json'], '')
  expect(r.status, r.stderr).toBe(0)
  const id = engrams(e).find(x => x.statement === statement)?.id
  expect(id).toBeTruthy()
  return id
}

const QUOTING_REPLY = `Following your note — ${STATEMENT}. Done, the deploy is green.`

describe('hook-auto-rate (#1310)', { timeout: 120_000 }, () => {
  let e: Env
  beforeEach(() => { e = setup() })
  afterEach(() => { rmSync(e.root, { recursive: true, force: true }) })

  function expectAutoPositive(id: string, commitmentBefore: unknown) {
    const after = engrams(e).find(x => x.id === id)!
    expect(after.feedback_signals?.positive).toBe(1)
    expect(after.commitment).toBe(commitmentBefore)
    const ev = history(e).find(h => h.event === 'feedback_received' && h.engram_id === id)
    expect(ev?.data).toMatchObject({ signal: 'positive', source: 'auto' })
  }

  it('Claude Code: UserPromptSubmit inject, then Stop with last_assistant_message', () => {
    const id = seed(e)
    const commitment = engrams(e).find(x => x.id === id)!.commitment
    const inj = cli(e, ['hook-inject'], { hook_event_name: 'UserPromptSubmit', session_id: 'cc-1', prompt: 'deploy the invoice service after the zebra-quartz migration' })
    expect(inj.stdout, inj.stderr).toContain('zebra-quartz')
    const stop = cli(e, ['hook-auto-rate', 'claude'], { hook_event_name: 'Stop', session_id: 'cc-1', cwd: e.project, stop_hook_active: false, last_assistant_message: QUOTING_REPLY })
    expect(stop.status).toBe(0)
    expect(stop.stdout).toBe('')
    expectAutoPositive(id, commitment)
  })

  it('Codex: UserPromptSubmit inject, then Stop with last_assistant_message', () => {
    const id = seed(e)
    const commitment = engrams(e).find(x => x.id === id)!.commitment
    const inj = cli(e, ['hook-codex-inject'], { hook_event_name: 'UserPromptSubmit', session_id: 'cx-1', cwd: e.project, prompt: 'deploy the invoice service after the zebra-quartz migration' }, { PLUR_HOOK_NO_EXIT: '' })
    expect(inj.stdout, inj.stderr).toContain('zebra-quartz')
    const stop = cli(e, ['hook-auto-rate', 'codex'], { hook_event_name: 'Stop', session_id: 'cx-1', cwd: e.project, stop_hook_active: false, last_assistant_message: QUOTING_REPLY })
    expect(stop.stdout).toBe('')
    expectAutoPositive(id, commitment)
  })

  it('Cursor: sessionStart inject, then afterAgentResponse with text', () => {
    // Cursor's sessionStart has no prompt: it recalls for "general session
    // start", so the engram has to be about that to be injected at all.
    const statement = 'At general session start, check the zebra-quartz migration status first'
    const id = seed(e, statement)
    const commitment = engrams(e).find(x => x.id === id)!.commitment
    cli(e, ['hook-cursor-session-start'], { conversation_id: 'cu-1' })
    const stop = cli(e, ['hook-auto-rate', 'cursor'], { conversation_id: 'cu-1', generation_id: 'g', text: `Sure. ${statement}. It is clean.` })
    expect(stop.stdout).toBe('')
    expectAutoPositive(id, commitment)
  })

  it('Antigravity: PreInvocation inject, then Stop with the reply read from the transcript', () => {
    const id = seed(e)
    const commitment = engrams(e).find(x => x.id === id)!.commitment
    const transcript = join(e.root, 'transcript.jsonl')
    writeFileSync(transcript, [
      JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\ndeploy the invoice service after the zebra-quartz migration\n</USER_REQUEST>' }),
    ].join('\n') + '\n')
    const base = { conversationId: 'ag-1', transcriptPath: transcript, workspacePaths: [e.project] }
    const inj = cli(e, ['hook-agy-pre-invocation'], { ...base, invocationNum: 0 })
    expect(inj.stdout, inj.stderr).toContain('zebra-quartz')
    writeFileSync(transcript, readFileSync(transcript, 'utf8') +
      JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: QUOTING_REPLY }) + '\n')
    const stop = cli(e, ['hook-auto-rate', 'agy'], { ...base, executionNum: 1, terminationReason: 'model_stop' })
    expect(stop.stdout).toBe('')
    expectAutoPositive(id, commitment)
  })

  it('rates each injected engram at most once per session', () => {
    const id = seed(e)
    cli(e, ['hook-inject'], { hook_event_name: 'UserPromptSubmit', session_id: 'cc-2', prompt: 'zebra-quartz migration invoice service' })
    const stopPayload = { hook_event_name: 'Stop', session_id: 'cc-2', cwd: e.project, last_assistant_message: QUOTING_REPLY }
    cli(e, ['hook-auto-rate', 'claude'], stopPayload)
    cli(e, ['hook-auto-rate', 'claude'], stopPayload)
    expect(engrams(e).find(x => x.id === id)!.feedback_signals?.positive).toBe(1)
  })

  describe('audit follow-up (#1318)', () => {
    it('a large store: the verdict lands exactly once and no store lock is left behind (audit M1)', () => {
      const id = writeLargeStore(e, 12_000, STATEMENT)
      mkdirSync(join(e.root, 'tmp', 'plur-auto-rate'), { recursive: true, mode: 0o700 })
      writeFileSync(join(e.root, 'tmp', 'plur-auto-rate', 'claude-big-1.injected'), `${id}\n`, { mode: 0o600 })
      const payload = { hook_event_name: 'Stop', session_id: 'big-1', cwd: e.project, last_assistant_message: QUOTING_REPLY }
      // A short ceiling models the harness cutting the hook off mid-way.
      cli(e, ['hook-auto-rate', 'claude'], payload, { PLUR_AUTO_RATE_CEILING_MS: '300' })
      cli(e, ['hook-auto-rate', 'claude'], payload, { PLUR_AUTO_RATE_CEILING_MS: '300' })
      expect(existsSync(join(e.plurPath, 'engrams.yaml.lock'))).toBe(false)
      const events = history(e).filter(h => h.event === 'feedback_received' && h.engram_id === id)
      expect(events).toHaveLength(1)
      expect(engrams(e).find(x => x.id === id)!.feedback_signals.positive).toBe(1)
    }, 240_000)

    it("a verdict waiting on another writer's lock is applied once, after the lock clears (audit F5)", () => {
      const a = seed(e)
      const teamDir = join(e.root, 'team')
      mkdirSync(teamDir, { recursive: true })
      const teamFile = join(teamDir, 'engrams.yaml')
      const B = 'Staging secrets live in the vault under the ops path'
      // JSON is valid YAML, so the fixtures need no YAML serializer.
      writeFileSync(teamFile, JSON.stringify({ engrams: [{
        id: 'ENG-2026-0901-001', version: 2, status: 'active', consolidated: false, type: 'behavioral',
        scope: 'project:x', visibility: 'private', statement: B,
        activation: { retrieval_strength: 0.7, storage_strength: 1.0, frequency: 0, last_accessed: '2026-09-01' },
        feedback_signals: { positive: 0, negative: 0, neutral: 0 }, associations: [], derivation_count: 1,
        tags: [], pack: null, abstract: null, derived_from: null, reference_count: 1, sources: [],
      }] }))
      writeFileSync(join(e.plurPath, 'config.yaml'), JSON.stringify({ index: false, stores: [{ path: teamFile, scope: 'project:x', shared: false }] }))
      const bId = namespaceEngramId('ENG-2026-0901-001', 'project:x')
      const rateDir = join(e.root, 'tmp', 'plur-auto-rate')
      mkdirSync(rateDir, { recursive: true, mode: 0o700 })
      writeFileSync(join(rateDir, 'claude-f5.injected'), `${a}\n${bId}\n`, { mode: 0o600 })
      const payload = { hook_event_name: 'Stop', session_id: 'f5', cwd: e.project, last_assistant_message: `Done. ${STATEMENT}. Also: ${B}.` }
      // Another live writer holds the team store's lock during turn 1.
      const lock = `${teamFile}.lock`
      writeFileSync(lock, `${hostname()}:${process.pid}:${Date.now()}:0`)
      const r1 = runCli(process.execPath, [CLI, 'hook-auto-rate', 'claude'], {
        input: JSON.stringify(payload), encoding: 'utf-8', timeout: 60_000, cwd: e.project,
        env: { ...e.env, PLUR_AUTO_RATE_CEILING_MS: '2000' },
      })
      expect(r1.status).toBe(0)
      rmSync(lock, { force: true })
      waitIdle(e)
      cli(e, ['hook-auto-rate', 'claude'], payload, { PLUR_AUTO_RATE_CEILING_MS: '2000' })
      const aEvents = history(e).filter(h => h.event === 'feedback_received' && h.engram_id === a)
      expect(aEvents).toHaveLength(1)
      const bStored = loadEngrams(teamFile)[0] as any
      expect(bStored.feedback_signals.positive).toBe(1)
    }, 120_000)
  })

  it('the watchdog ceiling counts from process start, so a slow start stays inside the 10s budget (#1318 review)', () => {
    const id = seed(e)
    const rateDir = join(e.root, 'tmp', 'plur-auto-rate')
    mkdirSync(rateDir, { recursive: true, mode: 0o700 })
    writeFileSync(join(rateDir, 'claude-slow-1.injected'), `${id}\n`, { mode: 0o600 })
    // Another live writer holds the store, so the inline path blocks until the watchdog.
    const lock = join(e.plurPath, 'engrams.yaml.lock')
    writeFileSync(lock, `${hostname()}:${process.pid}:${Date.now()}:0`)
    const preload = join(__dirname, 'helpers', 'slow-start-no-spawn.mjs')
    const t0 = Date.now()
    const r = runCli(process.execPath, ['--import', preload, CLI, 'hook-auto-rate', 'claude'], {
      input: JSON.stringify({ hook_event_name: 'Stop', session_id: 'slow-1', cwd: e.project, last_assistant_message: QUOTING_REPLY }),
      encoding: 'utf-8', timeout: 60_000, cwd: e.project,
      env: { ...e.env, PLUR_AUTO_RATE_CEILING_MS: '2000', PLUR_TEST_SLOW_START_MS: '3000' },
    })
    const elapsed = Date.now() - t0
    rmSync(lock, { force: true })
    expect(r.status).toBe(0)
    expect(r.stdout ?? '').toBe('')
    // Counted from process start: ~3s start + 0.8s store-idle wait. Counted
    // from arming, it would be 3s + 2s + 0.8s.
    expect(elapsed).toBeLessThan(4_800)
    // And the watchdog path really ran: the inline run waited on the held lock
    // (~0.8s past the 3s start) instead of exiting right after a worker spawn.
    expect(elapsed).toBeGreaterThanOrEqual(3_600)
  }, 60_000)

  describe('pending window (#1318 review)', () => {
    const MISS = 'Done. The build is green and nothing else changed.'
    const stopWith = (sid: string, reply: string) =>
      cli(e, ['hook-auto-rate', 'claude'], { hook_event_name: 'Stop', session_id: sid, cwd: e.project, last_assistant_message: reply })

    it('an engram used on a later turn inside the window is still rated', () => {
      const id = seed(e)
      cli(e, ['hook-inject'], { hook_event_name: 'UserPromptSubmit', session_id: 'pw-1', prompt: 'zebra-quartz migration invoice service' })
      stopWith('pw-1', MISS)
      stopWith('pw-1', QUOTING_REPLY)
      expect(engrams(e).find(x => x.id === id)!.feedback_signals?.positive).toBe(1)
    })

    it('an engram with no verdict for three turns is settled and no longer pending', () => {
      const id = seed(e)
      cli(e, ['hook-inject'], { hook_event_name: 'UserPromptSubmit', session_id: 'pw-2', prompt: 'zebra-quartz migration invoice service' })
      stopWith('pw-2', MISS)
      stopWith('pw-2', MISS)
      stopWith('pw-2', MISS)
      // Settled: the fourth turn takes the fast path and does not rate it.
      stopWith('pw-2', QUOTING_REPLY)
      expect(engrams(e).find(x => x.id === id)!.feedback_signals?.positive ?? 0).toBe(0)
    })
  })

  // The fresh-install run: in a folder the user said "yes" to, auto-rate
  // never rated, because it gated on a project marker (.plur.yaml/.mcp.json)
  // and never read the folder map. It must follow the map like every other hook.
  describe('folder map (#1347)', () => {
    function mapFolder(path: string, mode: 'on' | 'off'): void {
      mkdirSync(e.plurPath, { recursive: true })
      writeFileSync(join(e.plurPath, 'folders.yaml'), `version: 1\nfolders:\n  - path: ${path}\n    plur: ${mode}\n`)
    }

    it('rates in a folder the map has on, with no .plur.yaml or .mcp.json', () => {
      const dir = join(e.root, 'bare')
      mkdirSync(dir, { recursive: true })
      const real = realpathSync(dir)
      expect(existsSync(join(real, '.plur.yaml')) || existsSync(join(real, '.mcp.json'))).toBe(false)
      const id = seed(e)
      const commitment = engrams(e).find(x => x.id === id)!.commitment
      mapFolder(real, 'on')
      const inj = cli(e, ['hook-inject'], { hook_event_name: 'UserPromptSubmit', session_id: 'fm-on', cwd: real, prompt: 'deploy the invoice service after the zebra-quartz migration' })
      expect(inj.stdout, inj.stderr).toContain('zebra-quartz')
      const stop = cli(e, ['hook-auto-rate', 'claude'], { hook_event_name: 'Stop', session_id: 'fm-on', cwd: real, stop_hook_active: false, last_assistant_message: QUOTING_REPLY })
      expect(stop.status).toBe(0)
      expect(stop.stdout).toBe('')
      expectAutoPositive(id, commitment)
    })

    it('does nothing in a folder the map has off, even with a project marker', () => {
      // The project folder has .mcp.json, which the old gate read as "on".
      const real = realpathSync(e.project)
      const id = seed(e)
      const inj = cli(e, ['hook-inject'], { hook_event_name: 'UserPromptSubmit', session_id: 'fm-off', cwd: real, prompt: 'deploy the invoice service after the zebra-quartz migration' })
      expect(inj.stdout, inj.stderr).toContain('zebra-quartz')
      // The user turns the folder off mid-session: the end-of-turn hook must not rate.
      mapFolder(real, 'off')
      const before = readFileSync(join(e.plurPath, 'engrams.yaml'), 'utf8')
      const stop = cli(e, ['hook-auto-rate', 'claude'], { hook_event_name: 'Stop', session_id: 'fm-off', cwd: real, stop_hook_active: false, last_assistant_message: QUOTING_REPLY })
      expect(stop.status).toBe(0)
      expect(stop.stdout).toBe('')
      expect(readFileSync(join(e.plurPath, 'engrams.yaml'), 'utf8')).toBe(before)
      expect(engrams(e).find(x => x.id === id)!.feedback_signals?.positive ?? 0).toBe(0)
    })
  })

  it('writes nothing when nothing was injected this session', () => {
    const id = seed(e)
    const before = readFileSync(join(e.plurPath, 'engrams.yaml'), 'utf8')
    const stop = cli(e, ['hook-auto-rate', 'claude'], { hook_event_name: 'Stop', session_id: 'never-injected', cwd: e.project, last_assistant_message: QUOTING_REPLY })
    expect(stop.status).toBe(0)
    expect(readFileSync(join(e.plurPath, 'engrams.yaml'), 'utf8')).toBe(before)
    expect(engrams(e).find(x => x.id === id)!.feedback_signals?.positive ?? 0).toBe(0)
  })

  it('PLUR_AUTO_RATE=0 turns it off', () => {
    const id = seed(e)
    cli(e, ['hook-inject'], { hook_event_name: 'UserPromptSubmit', session_id: 'cc-3', prompt: 'zebra-quartz migration invoice service' }, { PLUR_AUTO_RATE: '0' })
    cli(e, ['hook-auto-rate', 'claude'], { hook_event_name: 'Stop', session_id: 'cc-3', cwd: e.project, last_assistant_message: QUOTING_REPLY }, { PLUR_AUTO_RATE: '0' })
    expect(engrams(e).find(x => x.id === id)!.feedback_signals?.positive ?? 0).toBe(0)
  })

  describe('auto-capture', () => {
    const LEARNING_REPLY = 'Done.\n\n---\n🧠 I learned:\n- The staging cluster rejects deploys on Fridays after noon\n---\n'

    it('writes nothing unless PLUR_AUTO_CAPTURE opts in', () => {
      seed(e)
      const count = engrams(e).length
      cli(e, ['hook-auto-rate', 'claude'], { hook_event_name: 'Stop', session_id: 'cap-1', cwd: e.project, last_assistant_message: LEARNING_REPLY })
      expect(engrams(e).length).toBe(count)
      expect(engrams(e).some(x => /staging cluster/.test(x.statement))).toBe(false)
    })

    it('with PLUR_AUTO_CAPTURE=1, stores the self-reported learning as inferred', () => {
      seed(e)
      cli(e, ['hook-auto-rate', 'claude'], { hook_event_name: 'Stop', session_id: 'cap-2', cwd: e.project, last_assistant_message: LEARNING_REPLY }, { PLUR_AUTO_CAPTURE: '1' })
      const captured = engrams(e).find(x => /staging cluster rejects deploys/.test(x.statement))
      expect(captured).toBeTruthy()
    })
  })
})
