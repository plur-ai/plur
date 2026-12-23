/**
 * #2085: with the PGLite index active, CLI commands exit when their work is done.
 *
 * The Plur constructor opens a PGLite derived index when `backend: pglite`
 * is configured (and for `backend: postgres` with no store, which falls back
 * to PGLite). Postgres inside PGLite arms an itimer through emscripten, a
 * ref'd Node timer of 10s that keeps the event loop alive. Nothing closed the
 * index, so a first `plur recall` took ~10s to exit and later ones printed
 * their result and never exited. The dispatcher now closes the index after
 * the command's background index work has drained.
 *
 * Each recall and inject run is spawned against the built CLI and must exit
 * within EXIT_BOUND_MS, which is below the 10s timer: before the fix every run
 * after the first hangs until killed. The opening `learn` creates the PGLite
 * database (initdb), so it gets the larger SETUP_BOUND_MS.
 *
 * This file belongs in SPAWN_SUITES (packages/cli/vitest.config.ts), which the
 * eval-separation gate keeps out of a source PR; until then it runs in the
 * parallel pool, and the bounds leave about 10x the local run time.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { spawn } from 'child_process'
import { builtCliPath } from './helpers/built-cli.js'

const CLI = builtCliPath(join(__dirname, '..'))
const EXIT_BOUND_MS = 8_000
const SETUP_BOUND_MS = 30_000

interface RunResult { code: number | null; killed: boolean; ms: number; stdout: string; stderr: string }

describe('CLI exits with the PGLite index active (#2085)', () => {
  let dir: string
  let store: string
  let home: string

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'plur-pglite-exit-'))
    store = join(dir, 'store')
    home = join(dir, 'home')
    mkdirSync(store, { recursive: true })
    mkdirSync(home, { recursive: true })
  })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  function run(args: string[], bound: number): Promise<RunResult> {
    const env: Record<string, string> = { PATH: process.env.PATH ?? '', HOME: home, USERPROFILE: home, PLUR_PATH: store, PLUR_OFFLINE: '1' }
    if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot
    return new Promise(resolve => {
      const t0 = Date.now()
      const child = spawn(process.execPath, [CLI, ...args, '--json'], { env, stdio: ['ignore', 'pipe', 'pipe'] })
      let stdout = ''
      let stderr = ''
      let killed = false
      child.stdout.on('data', d => { stdout += d })
      child.stderr.on('data', d => { stderr += d })
      const timer = setTimeout(() => { killed = true; child.kill('SIGKILL') }, bound)
      child.on('exit', code => {
        clearTimeout(timer)
        resolve({ code, killed, ms: Date.now() - t0, stdout, stderr })
      })
    })
  }

  async function expectExits(args: string[], bound = EXIT_BOUND_MS): Promise<RunResult> {
    const r = await run(args, bound)
    expect(r.killed, `plur ${args.join(' ')} did not exit within ${bound}ms (stderr: ${r.stderr.slice(-400)})`).toBe(false)
    expect(r.code, `plur ${args.join(' ')} stderr: ${r.stderr.slice(-400)}`).toBe(0)
    return r
  }

  for (const backend of ['pglite', 'postgres'] as const) {
    it(`learn, recall and inject exit on the first and second run (backend: ${backend})`, async () => {
      writeFileSync(join(store, 'config.yaml'), `backend: ${backend}\n`)
      await expectExits(['learn', 'Use pnpm for installs in this repository'], SETUP_BOUND_MS)
      // The derived index really is PGLite (the postgres tier falls back to it).
      expect(existsSync(join(store, 'store.pglite'))).toBe(true)
      for (const pass of [1, 2]) {
        const recall = await expectExits(['recall', 'pnpm'])
        expect(JSON.parse(recall.stdout).count, `recall pass ${pass}`).toBeGreaterThan(0)
        const inject = await expectExits(['inject', 'pnpm installs'])
        expect(JSON.parse(inject.stdout).injected_ids, `inject pass ${pass}`).toBeInstanceOf(Array)
      }
    }, 120_000)
  }

  // A command that builds more than one Plur in a run opens an index per
  // instance; each must be closed, not only the last one built. `rescope
  // --apply --yes` and `pin apply --yes` build a readonly instance for the
  // pinning-policy confirmation, then a writable one for the apply.
  async function learnUnderPglite(): Promise<string> {
    writeFileSync(join(store, 'config.yaml'), 'backend: pglite\n')
    const learned = await expectExits(['learn', 'Use pnpm for installs in this repository'], SETUP_BOUND_MS)
    const id = JSON.parse(learned.stdout).id as string
    expect(id).toMatch(/^ENG-/)
    return id
  }

  it('rescope --apply --yes exits, closing every instance it built (backend: pglite)', async () => {
    await learnUnderPglite()
    const planFile = join(dir, 'rescope-plan.json')
    await expectExits(['rescope', '--plan', '--out', planFile])
    expect(existsSync(planFile)).toBe(true)
    const rescoped = await expectExits(['rescope', '--apply', planFile, '--yes'])
    const result = JSON.parse(rescoped.stdout)
    expect(result.applied).toBeInstanceOf(Array)
    expect(result.refused).toBeInstanceOf(Array)
  }, 120_000)

  it('pin apply --yes exits, closing every instance it built (backend: pglite)', async () => {
    const id = await learnUnderPglite()
    const proposalFile = join(dir, 'pin-audit.json')
    writeFileSync(proposalFile, JSON.stringify({
      kind: 'plur.pins.audit', version: 1,
      items: [{ id, statement: 'Use pnpm for installs in this repository', action: 'keep' }],
    }))
    const applied = await expectExits(['pin', 'apply', proposalFile, '--yes'])
    const result = JSON.parse(applied.stdout)
    expect(result.outcomes.map((o: { id: string }) => o.id)).toEqual([id])
  }, 120_000)
})
