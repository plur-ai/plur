/**
 * #1467: `plur init` puts the prompt hooks in user settings (~/.claude/settings.json)
 * by default, from any folder, and the MCP entry in ~/.claude.json.
 * `--global` matches the default; `--project` keeps project-level placement.
 *
 * Real spawned CLI, with HOME, USERPROFILE, TMPDIR and PLUR_PATH inside a
 * temp directory, so the real ~/.plur and ~/.claude are never touched.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, existsSync, realpathSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { runCli } from './helpers/spawn.js'
import { builtCliPath } from './helpers/built-cli.js'

const CLI = builtCliPath(join(__dirname, '..'))

interface Hook { command: string; timeout?: number }
interface Entry { matcher?: string; hooks: Hook[] }
interface Settings { hooks?: Record<string, Entry[]>; mcpServers?: Record<string, unknown>; [k: string]: unknown }

let home: string
let repo: string
let env: NodeJS.ProcessEnv

const userFile = () => join(home, '.claude', 'settings.json')
const repoFile = () => join(repo, '.claude', 'settings.json')
const read = (p: string): Settings => JSON.parse(readFileSync(p, 'utf8'))

function init(...args: string[]): string {
  const r = runCli('node', [CLI, 'init', '--claude', '--no-desktop', '--no-prompt', '--no-codex', '--no-cursor', '--no-antigravity', ...args], {
    encoding: 'utf-8', env, cwd: repo, input: '',
  })
  expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0)
  return r.stdout ?? ''
}

/** Every PLUR hook command in a settings file, per event. */
function plurCommands(s: Settings): string[] {
  const out: string[] = []
  for (const [event, entries] of Object.entries(s.hooks ?? {})) {
    for (const e of entries) for (const h of e.hooks) {
      if (h.command.includes('.plur/bin/plur-hook') || h.command.includes('@plur-ai/cli')) out.push(`${event}:${e.matcher ?? ''}:${h.command}`)
    }
  }
  return out.sort()
}

const hasPrompt = (s: Settings) => plurCommands(s).some(c => c.startsWith('UserPromptSubmit::') && c.endsWith(' hook-inject'))
const hasRehydrate = (s: Settings) => plurCommands(s).some(c => c.startsWith('SessionStart:compact:') && c.endsWith('hook-inject --rehydrate'))

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'plur-init-1467-')))
  mkdirSync(join(home, 'tmp'))
  repo = join(home, 'code', 'repo')
  mkdirSync(join(repo, '.git'), { recursive: true })
  env = { ...process.env, HOME: home, USERPROFILE: home, TMPDIR: join(home, 'tmp'), PLUR_PATH: join(home, '.plur') }
  delete env.CLAUDE_SESSION_ID
})
afterEach(() => { rmSync(home, { recursive: true, force: true }) })

describe('plur init writes the prompt hooks and the MCP entry to user settings (#1467)', () => {
  for (const withDotClaude of [false, true]) {
    it(`default, run inside a repo${withDotClaude ? ' that has a .claude/ folder' : ''}: user settings, nothing in the repo`, () => {
      if (withDotClaude) mkdirSync(join(repo, '.claude'))
      init()
      const user = read(userFile())
      expect(hasPrompt(user)).toBe(true)
      expect(hasRehydrate(user)).toBe(true)
      // #1561: the MCP server goes to ~/.claude.json, where Claude Code reads it.
      expect(user.mcpServers?.plur).toBeUndefined()
      expect(read(join(home, '.claude.json')).mcpServers?.plur).toBeDefined()
      expect(existsSync(repoFile())).toBe(false)
    })
  }

  it('--global does the same as the new default', () => {
    init('--global')
    const viaGlobal = plurCommands(read(userFile()))
    rmSync(join(home, '.claude'), { recursive: true, force: true })
    init()
    expect(plurCommands(read(userFile()))).toEqual(viaGlobal)
    expect(read(join(home, '.claude.json')).mcpServers?.plur).toBeDefined()
    expect(existsSync(repoFile())).toBe(false)
  })

  it('--project keeps the old placement: prompt hooks and MCP in the repo, enforcement in user settings', () => {
    init('--project')
    const project = read(repoFile())
    expect(hasPrompt(project)).toBe(true)
    expect(project.mcpServers?.plur).toBeDefined()
    const user = read(userFile())
    expect(hasPrompt(user)).toBe(false)
    expect(plurCommands(user).some(c => c.endsWith(' hook-session-end'))).toBe(true)
  })

  it('run from $HOME spelled through a symlink: user settings are not mistaken for a repo file', () => {
    // On macOS tmpdir() is /var/..., a symlink to /private/var/...; cwd comes
    // back resolved while HOME keeps the link. Twice, so the second run sees
    // PLUR hooks in "<cwd>/.claude/settings.json".
    const linked = mkdtempSync(join(tmpdir(), 'plur-init-1467-home-'))
    try {
      const e = { ...env, HOME: linked, USERPROFILE: linked, PLUR_PATH: join(linked, '.plur') }
      for (let i = 0; i < 2; i++) {
        const r = runCli('node', [CLI, 'init', '--claude', '--no-desktop', '--no-prompt', '--no-codex', '--no-cursor', '--no-antigravity'], {
          encoding: 'utf-8', env: e, cwd: linked, input: '',
        })
        expect(r.status, r.stderr).toBe(0)
      }
      expect(hasPrompt(read(join(linked, '.claude', 'settings.json')))).toBe(true)
      expect(existsSync(join(linked, '.plur', 'folders.yaml'))).toBe(false)
    } finally {
      rmSync(linked, { recursive: true, force: true })
    }
  })

  it('leaves a user hook in user settings alone', () => {
    mkdirSync(join(home, '.claude'), { recursive: true })
    const mine = { matcher: '*', hooks: [{ type: 'command', command: 'say done' }] }
    writeFileSync(userFile(), JSON.stringify({ theme: 'dark', hooks: { Stop: [mine] } }, null, 2))
    init()
    const user = read(userFile())
    expect(user.theme).toBe('dark')
    expect(user.hooks!.Stop[0]).toEqual(mine)
  })
})
