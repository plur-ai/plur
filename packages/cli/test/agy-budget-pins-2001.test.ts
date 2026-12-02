/**
 * #2001 — Antigravity: the configured injection budget on every turn (it was
 * 3000 on the first turn and 2000 after), and the pins offered on every
 * recall. Antigravity keeps only the LAST ephemeral message, so the previous
 * turn's copy of the pins is gone when the next block is built: pins go with
 * every block.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { rmSync, mkdtempSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { run } from '../src/commands/hook-agy-pre-invocation.js'
import { agySentinelPath, agyCounterPath } from '../src/lib/agy-hook-io.js'

const SID = 'agy-budget-pins-2001'
process.env.PLUR_HOOK_NO_EXIT = '1'

let injectCalls: Array<{ task: string; opts: Record<string, unknown> }>

vi.mock('../src/lib/codex-hook-io.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/codex-hook-io.js')>()
  return {
    ...actual,
    readStdinJson: () => (globalThis as Record<string, unknown>).__plurAgy2001Stdin ?? {},
    injectWithFallback: async (_plur: unknown, task: string, opts: Record<string, unknown>) => {
      injectCalls.push({ task, opts })
      return { result: { count: 1, directives: '[ENG-PIN] PINNED-LINE', constraints: '', consider: '' }, mode: 'hybrid' }
    },
  }
})

vi.mock('../src/plur.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/plur.js')>()
  return {
    ...actual,
    createPlur: () => ({ isDirectoryTrusted: () => true, bindFolderPolicy: () => {}, remoteOnlyFolder: () => null, injectionBudget: () => 777 }) as never,
  }
})

vi.mock('@plur-ai/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@plur-ai/core')>()
  return {
    ...actual,
    resolveProjectRemote: (_plur: unknown, startDir?: string) => ({ config: {}, configDir: startDir ?? null, remoteProject: null, refusedFrom: null }),
  }
})

let dir: string
let isoHome: string
let written: string[]
let stdout: ReturnType<typeof vi.spyOn>
let stderr: ReturnType<typeof vi.spyOn>
const savedEnv = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, PLUR_PATH: process.env.PLUR_PATH }

function transcript(...turns: Array<{ step: number; text: string }>): string {
  const p = join(dir, 'transcript.jsonl')
  writeFileSync(p, turns.map(t => JSON.stringify({ step_index: t.step, type: 'USER_INPUT', content: `<USER_REQUEST>\n${t.text}\n</USER_REQUEST>` })).join('\n'))
  return p
}
function emitted(): string | null {
  const last = written.at(-1)
  if (!last) return null
  return (JSON.parse(last) as { injectSteps?: Array<{ ephemeralMessage?: string }> }).injectSteps?.[0]?.ephemeralMessage ?? null
}
function clean() {
  for (const n of ['turncache', 'turncount', 'guard-count']) rmSync(agyCounterPath(SID, n), { force: true })
  rmSync(agySentinelPath(SID), { force: true })
}

beforeEach(() => {
  clean()
  isoHome = mkdtempSync(join(tmpdir(), 'plur-iso-home-'))
  process.env.HOME = isoHome
  process.env.USERPROFILE = isoHome
  process.env.PLUR_PATH = join(isoHome, '.plur')
  dir = mkdtempSync(join(tmpdir(), 'plur-agy-2001-'))
  written = []
  injectCalls = []
  stdout = vi.spyOn(process.stdout, 'write').mockImplementation(((c: unknown) => { if (String(c).length > 0) written.push(String(c)); return true }) as never)
  stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
})
afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
  stdout.mockRestore()
  stderr.mockRestore()
  rmSync(dir, { recursive: true, force: true })
  rmSync(isoHome, { recursive: true, force: true })
  clean()
})

describe('hook-agy-pre-invocation: configured budget and pins in every block (#2001)', () => {
  it('first and later turns both inject with injection_budget and offer the pins', async () => {
    ;(globalThis as Record<string, unknown>).__plurAgy2001Stdin = { conversationId: SID, invocationNum: 0, transcriptPath: transcript({ step: 0, text: 'first question' }) }
    await run([], {} as never)
    expect(emitted()).toContain('PINNED-LINE')

    written = []
    ;(globalThis as Record<string, unknown>).__plurAgy2001Stdin = {
      conversationId: SID, invocationNum: 3,
      transcriptPath: transcript({ step: 0, text: 'first question' }, { step: 5, text: 'second question' }),
    }
    await run([], {} as never)
    expect(emitted()).toContain('PINNED-LINE')

    expect(injectCalls).toHaveLength(2)
    for (const c of injectCalls) {
      expect(c.opts.budget).toBe(777)
      expect(c.opts.include_pinned).toBe(true)
    }
  })

  it('a mid-turn invocation replays the block, pins included', async () => {
    const t = transcript({ step: 0, text: 'first question' })
    ;(globalThis as Record<string, unknown>).__plurAgy2001Stdin = { conversationId: SID, invocationNum: 0, transcriptPath: t }
    await run([], {} as never)
    written = []
    ;(globalThis as Record<string, unknown>).__plurAgy2001Stdin = { conversationId: SID, invocationNum: 1, transcriptPath: t }
    await run([], {} as never)
    expect(emitted()).toContain('PINNED-LINE')
  })
})
