/**
 * #2001 — same pins and injection budget in every harness, through the built
 * CLI hooks:
 *
 *  - every hook injects with config.yaml `injection_budget` (default 4000),
 *    never a hard-coded 2000 or 3000. A store whose config says 300 must get
 *    a 300-token block from every hook;
 *  - Codex sends pins once per context: a second prompt in the same context
 *    carries no pins, and a prompt after SessionStart with source compact,
 *    clear or resume carries them again. Codex keeps what a hook injected in
 *    the conversation, like Claude Code, so a second copy is wasted budget.
 *    SessionStart opens the context; the prompt hook is the one place that
 *    delivers the pins, once per context;
 *  - the Codex marker is keyed apart from Claude Code's, so the same session
 *    id in both harnesses cannot make one skip pins the other delivered;
 *  - `plur inject --no-pins` leaves the pins out and the JSON says whether a
 *    block held pins (the Hermes adapter's once-per-context channel).
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { Plur } from '@plur-ai/core'
import { runCli } from './helpers/spawn.js'
import { builtCliPath } from './helpers/built-cli.js'
import { buildLargeFixture, writeFixtureStore, LARGE_QUERY } from '../../core/test/helpers/injection-fixture.js'
import { eventInjectOptions } from '../src/commands/hook-inject.js'

const CLI = builtCliPath(join(__dirname, '..'))

interface Sandbox { dir: string; env: NodeJS.ProcessEnv }

function sandbox(prefix: string): Sandbox {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  mkdirSync(join(dir, 'tmp'), { recursive: true })
  writeFileSync(join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { plur: { command: 'plur-mcp' } } }))
  return {
    dir,
    env: {
      ...process.env,
      HOME: dir, USERPROFILE: dir, TMPDIR: join(dir, 'tmp'),
      PLUR_PATH: join(dir, '.plur'),
      PLUR_DISABLE_EMBEDDINGS: '1',
    },
  }
}

function hook(s: Sandbox, args: string[], input: object): string {
  const r = runCli('node', [CLI, ...args], {
    input: JSON.stringify({ cwd: s.dir, ...input }), encoding: 'utf-8', timeout: 60_000, env: s.env, cwd: s.dir,
  })
  expect(r.status).toBe(0)
  const out = (r.stdout ?? '').trim()
  if (!out) return ''
  const parsed = JSON.parse(out) as { hookSpecificOutput?: { additionalContext?: string }; additional_context?: string }
  return parsed.hookSpecificOutput?.additionalContext ?? parsed.additional_context ?? ''
}

/** Fixture statements in a block: each is about 50 tokens. */
function fixtureEngrams(block: string): number {
  return (block.match(/Pinned situational rule \d+|Vendor export rule \d+/g) ?? []).length
}

describe('every CLI hook uses the configured injection_budget (#2001)', () => {
  let s: Sandbox
  beforeAll(() => {
    s = sandbox('plur-parity-budget-')
    writeFixtureStore(join(s.dir, '.plur'), buildLargeFixture(300).engrams, 'injection_budget: 300\nembeddings:\n  enabled: false\nindex: false\n')
  }, 60_000)
  afterAll(() => { rmSync(s.dir, { recursive: true, force: true }) })

  // 300 tokens hold at most about six 50-token fixture engrams; the old fixed
  // 2000 and 3000 budgets held thirty and more.
  const SMALL = 8

  it('Claude Code first prompt', () => {
    const block = hook(s, ['hook-inject'], { session_id: 'cc-budget', hook_event_name: 'UserPromptSubmit', prompt: LARGE_QUERY })
    expect(block).toContain('PLUR Memory')
    expect(fixtureEngrams(block)).toBeLessThanOrEqual(SMALL)
  }, 120_000)

  it('Claude Code skill / agent / plan-mode events: the configured budget, no 3000 floor', () => {
    expect(eventInjectOptions({ remoteOnly: false, configBudget: 300 }).budget).toBe(300)
    expect(eventInjectOptions({ remoteOnly: false, configBudget: 2500 }).budget).toBe(2500)
  })

  it('Codex prompt', () => {
    const block = hook(s, ['hook-codex-inject'], { session_id: 'cx-budget', hook_event_name: 'UserPromptSubmit', prompt: LARGE_QUERY })
    expect(block).toContain('PLUR Memory')
    expect(fixtureEngrams(block)).toBeLessThanOrEqual(SMALL)
  }, 120_000)

  it('Codex session start', () => {
    const block = hook(s, ['hook-codex-session-start'], { session_id: 'cx-budget-ss', hook_event_name: 'SessionStart', source: 'startup' })
    expect(block).toContain('session started')
    expect(fixtureEngrams(block)).toBeLessThanOrEqual(SMALL)
  }, 120_000)

  it('Cursor session start', () => {
    const block = hook(s, ['hook-cursor-session-start'], { conversation_id: 'cur-budget', is_background_agent: false, workspace_roots: [s.dir] })
    expect(block).toContain('session started')
    expect(fixtureEngrams(block)).toBeLessThanOrEqual(SMALL)
  }, 120_000)
})

describe('Codex: pins once per context (#2001)', () => {
  let s: Sandbox
  let pinId: string
  let otherId: string

  beforeAll(async () => {
    s = sandbox('plur-parity-pins-')
    const plur = new Plur({ path: join(s.dir, '.plur') })
    pinId = (await plur.learn('PINMARK always answer in plain language', { scope: 'global', type: 'behavioral', pinned: true } as never)).id
    otherId = (await plur.learn('The zephyr-quartz exporter retries failed ledger uploads three times', { scope: 'global', type: 'behavioral' })).id
  }, 30_000)
  afterAll(() => { rmSync(s.dir, { recursive: true, force: true }) })
  beforeEach(() => {
    rmSync(join(s.dir, 'tmp', 'plur-sessions'), { recursive: true, force: true })
    rmSync(join(s.dir, 'tmp', 'plur-codex-sessions'), { recursive: true, force: true })
  })

  const prompt = (sid: string) => hook(s, ['hook-codex-inject'], { session_id: sid, hook_event_name: 'UserPromptSubmit', prompt: 'zephyr-quartz exporter ledger uploads' })
  const start = (sid: string, source: string) => hook(s, ['hook-codex-session-start'], { session_id: sid, hook_event_name: 'SessionStart', source })

  it('the first prompt carries the pins; the second prompt in the same context does not', () => {
    const first = prompt('cx-1')
    expect(first).toContain(pinId)
    const second = prompt('cx-1')
    expect(second).toContain(otherId)
    expect(second).not.toContain(pinId)
  }, 120_000)

  it('session start starts the context and leaves the pins to the first prompt, which carries them once', () => {
    const ss = start('cx-2', 'startup')
    expect(ss).toContain('session started')
    expect(ss).not.toContain(pinId)
    expect(prompt('cx-2')).toContain(pinId)
    expect(prompt('cx-2')).not.toContain(pinId)
  }, 120_000)

  it.each(['compact', 'clear', 'resume'])('after SessionStart(%s) the next prompt carries the pins again, once', (source) => {
    const sid = `cx-3-${source}`
    expect(prompt(sid)).toContain(pinId)
    expect(prompt(sid)).not.toContain(pinId)
    expect(start(sid, source)).not.toContain(pinId)
    expect(prompt(sid)).toContain(pinId)
    expect(prompt(sid)).not.toContain(pinId)
  }, 180_000)

  it('the Codex marker is not Claude Code\'s: the same session id in both harnesses keeps pins in each', () => {
    const sid = 'shared-session-id'
    const cc = hook(s, ['hook-inject'], { session_id: sid, hook_event_name: 'UserPromptSubmit', prompt: 'zephyr-quartz exporter ledger uploads' })
    expect(cc).toContain(pinId)
    // Claude Code recorded a delivery for its context; Codex has its own.
    expect(prompt(sid)).toContain(pinId)
    // And the Codex delivery does not make a Claude Code skill event drop them
    // when Claude Code never delivered (fresh id).
    const sid2 = 'shared-session-id-2'
    expect(prompt(sid2)).toContain(pinId)
    const skill = hook(s, ['hook-inject', '--event', 'skill'], { session_id: sid2, hook_event_name: 'PreToolUse', tool_name: 'Skill', tool_input: { skill: 'zephyr-quartz' } })
    expect(skill).toContain(pinId)
  }, 180_000)
})

describe('plur inject --no-pins (#2001)', () => {
  let s: Sandbox
  let pinId: string
  beforeAll(async () => {
    s = sandbox('plur-parity-nopins-')
    const plur = new Plur({ path: join(s.dir, '.plur') })
    pinId = (await plur.learn('PINMARK always answer in plain language', { scope: 'global', type: 'behavioral', pinned: true } as never)).id
    await plur.learn('The zephyr-quartz exporter retries failed ledger uploads three times', { scope: 'global', type: 'behavioral' })
  }, 30_000)
  afterAll(() => { rmSync(s.dir, { recursive: true, force: true }) })

  function inject(extra: string[]): Record<string, unknown> {
    const r = runCli('node', [CLI, 'inject', 'zephyr-quartz exporter ledger uploads', '--json', '--fast', ...extra], { encoding: 'utf-8', timeout: 60_000, env: s.env, cwd: s.dir })
    expect(r.status).toBe(0)
    return JSON.parse((r.stdout ?? '').trim())
  }

  it('without the flag the block holds the pins and says so', () => {
    const out = inject([])
    expect(JSON.stringify(out)).toContain(pinId)
    expect(out.pins_delivered).toBe(true)
  }, 60_000)

  it('with the flag the pins are left out and pins_delivered is false', () => {
    const out = inject(['--no-pins'])
    expect(JSON.stringify(out)).not.toContain(pinId)
    expect(out.pins_delivered).toBe(false)
  }, 60_000)
})
