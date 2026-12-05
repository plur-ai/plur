/**
 * 0.24.1 review (3-F1): the pin-marker lock wait always ends.
 *
 * Every prompt hook takes `<marker>.lock` to record a pin delivery, and the
 * session-start hooks take it to bump the epoch. A lock path that cannot be
 * taken and cannot be cleared (a dangling symlink, an old directory) must
 * make the wait end at its deadline, like a busy lock: the hook fails open
 * (a bump writes anyway, a delivery records nothing) and exits.
 *
 * The hooks run in a child process with a timeout, because a wait that never
 * ends would otherwise stop the test worker itself.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, symlinkSync, utimesSync, readFileSync, existsSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { spawnSync } from 'child_process'
import { Plur } from '@plur-ai/core'
import { pinMarkerPath } from '../src/lib/pin-marker.js'
import { builtCliPath } from './helpers/built-cli.js'

const CLI = builtCliPath(join(__dirname, '..'))

describe('pin-marker lock: the wait always ends (0.24.1, 3-F1)', () => {
  let dir: string
  let env: NodeJS.ProcessEnv
  const prevTmp = process.env.TMPDIR

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'plur-pinlock-'))
    writeFileSync(join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { plur: { command: 'plur-mcp' } } }))
    mkdirSync(join(dir, 'tmp'), { recursive: true })
    env = {
      ...process.env,
      HOME: dir, USERPROFILE: dir, TMPDIR: join(dir, 'tmp'),
      PLUR_PATH: join(dir, '.plur'),
      PLUR_DISABLE_EMBEDDINGS: '1',
    }
    // The marker path as the hook will compute it (same TMPDIR).
    process.env.TMPDIR = join(dir, 'tmp')
  })
  afterEach(() => {
    if (prevTmp === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = prevTmp
    rmSync(dir, { recursive: true, force: true })
  })

  function resume(sid: string) {
    return spawnSync('node', [CLI, 'hook-session-resume'], {
      input: JSON.stringify({ cwd: dir, session_id: sid, hook_event_name: 'SessionStart', source: 'resume' }),
      encoding: 'utf-8', timeout: 20_000, env, cwd: dir,
    })
  }

  it.each([
    ['a dangling symlink', (lock: string) => symlinkSync(join(dir, 'nowhere', 'target'), lock)],
    ['an old directory', (lock: string) => {
      mkdirSync(lock)
      const old = new Date(Date.now() - 60_000)
      utimesSync(lock, old, old)
    }],
  ])('a lock path that is %s: the session-resume hook exits and still starts a new epoch', (_label, plant) => {
    const sid = `lockdeadline-${_label.replace(/\W+/g, '-')}`
    const marker = pinMarkerPath(sid)!
    expect(marker.startsWith(join(dir, 'tmp'))).toBe(true)
    plant(`${marker}.lock`)
    const t0 = Date.now()
    const r = resume(sid)
    expect(r.error, `hook did not exit: ${String(r.error)}`).toBeUndefined()
    expect(r.status).toBe(0)
    // The bump waits at most its 1 s lock deadline, then writes anyway (fail open).
    expect(Date.now() - t0).toBeLessThan(15_000)
    expect(existsSync(marker)).toBe(true)
    expect(JSON.parse(readFileSync(marker, 'utf8'))).toMatchObject({ session_id: sid, epoch: 1, pins_delivered: false })
  }, 30_000)

  it('a dangling-symlink lock: the first prompt still gets its pins, records no delivery, and the hook exits', async () => {
    const plur = new Plur({ path: join(dir, '.plur') })
    const pinId = (await plur.learn('PINLOCK always answer in plain language', { scope: 'global', type: 'behavioral', pinned: true } as never)).id
    const sid = 'lockdeadline-prompt'
    const marker = pinMarkerPath(sid)!
    symlinkSync(join(dir, 'nowhere', 'target'), `${marker}.lock`)
    const r = spawnSync('node', [CLI, 'hook-inject'], {
      input: JSON.stringify({ cwd: dir, session_id: sid, hook_event_name: 'UserPromptSubmit', prompt: 'plain language answer please' }),
      encoding: 'utf-8', timeout: 25_000, env, cwd: dir,
    })
    expect(r.error, `hook did not exit: ${String(r.error)}`).toBeUndefined()
    expect(r.status).toBe(0)
    expect(r.stdout).toContain(pinId)
    // Fail open: the lock was never taken, so no delivery is recorded and the next event offers the pins again.
    expect(existsSync(marker) ? JSON.parse(readFileSync(marker, 'utf8')).pins_delivered : false).toBe(false)
  }, 40_000)
})
