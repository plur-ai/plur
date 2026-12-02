/**
 * #2001 follow-up: the Codex pin marker is folder state like any other. In a
 * folder where PLUR is off, `hook-codex-session-start` and
 * `hook-codex-session-end` change nothing on disk — no marker bump, no marker
 * delete (the editors probe: "off hook changed store/session state"). An
 * undecided folder or an unreadable folder map writes no marker either.
 */
import { afterEach, beforeEach, expect, it, describe } from 'vitest'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, relative } from 'path'
import { spawnSync } from 'child_process'
import { isolatedHomeEnv } from './helpers/isolated-env.js'
import { builtCliPath } from './helpers/built-cli.js'

const CLI = builtCliPath(join(__dirname, '..'))

let home: string, repo: string, root: string
beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'plur-codex-off-')))
  repo = join(home, 'repo'); root = join(home, '.plur')
  mkdirSync(repo); mkdirSync(root); mkdirSync(join(home, 'tmp'))
  writeFileSync(join(root, 'config.yaml'), JSON.stringify({ index: false, embeddings: { enabled: false } }))
})
afterEach(() => rmSync(home, { recursive: true, force: true }))

function folders(text: string) { writeFileSync(join(root, 'folders.yaml'), text) }
function setFolder(plur: 'on' | 'off') { folders(JSON.stringify({ version: 1, folders: [{ path: repo, plur }] })) }

function hook(command: string, extra: Record<string, unknown> = {}) {
  const r = spawnSync(process.execPath, [CLI, command], {
    cwd: home, encoding: 'utf8', timeout: 25_000,
    env: { ...isolatedHomeEnv(home), TMPDIR: join(home, 'tmp'), PLUR_DISABLE_EMBEDDINGS: '1', PLUR_HOOK_HYBRID: 'off' },
    input: JSON.stringify({ cwd: repo, session_id: 'codex-off-session', hook_event_name: 'SessionStart', source: 'startup', ...extra }),
  })
  expect(r.status, r.stderr).toBe(0)
  return r
}

/** Every file under the temp dir and the PLUR home, with its contents. */
function tree(): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (dir: string) => {
    let names: string[] = []
    try { names = readdirSync(dir) } catch { return }
    for (const n of names) {
      const p = join(dir, n)
      if (statSync(p).isDirectory()) walk(p)
      else out[relative(home, p)] = readFileSync(p, 'utf8')
    }
  }
  walk(join(home, 'tmp')); walk(root)
  return out
}
const pinFiles = () => Object.keys(tree()).filter(p => p.endsWith('.pins'))

describe('Codex hooks leave the pin marker alone where memory is not on (#2001)', () => {
  it('off: session start (every source) and session end change nothing', () => {
    setFolder('off')
    const before = tree()
    for (const source of ['startup', 'resume', 'clear', 'compact']) {
      hook('hook-codex-session-start', { source })
      expect(tree()).toEqual(before)
    }
    hook('hook-codex-session-end', { hook_event_name: 'SessionEnd' })
    expect(tree()).toEqual(before)
  }, 120_000)

  it('off: a marker written while the folder was on is not bumped or deleted', () => {
    setFolder('on')
    hook('hook-codex-session-start')
    hook('hook-codex-inject', { hook_event_name: 'UserPromptSubmit', prompt: 'deploy question' })
    expect(pinFiles().length).toBe(1)
    setFolder('off')
    const before = tree()
    hook('hook-codex-session-start', { source: 'compact' })
    hook('hook-codex-session-end', { hook_event_name: 'SessionEnd' })
    expect(tree()).toEqual(before)
  }, 120_000)

  it('undecided folder: no marker is written', () => {
    hook('hook-codex-session-start')
    hook('hook-codex-session-start', { source: 'compact' })
    expect(pinFiles()).toEqual([])
  }, 60_000)

  it('unreadable folder map: no marker is written', () => {
    folders('version: [this is not a folder map')
    hook('hook-codex-session-start')
    expect(pinFiles()).toEqual([])
    hook('hook-codex-session-end', { hook_event_name: 'SessionEnd' })
    expect(pinFiles()).toEqual([])
  }, 60_000)
})
