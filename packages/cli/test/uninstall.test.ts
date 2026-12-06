/**
 * `plur uninstall` takes back what `plur init` wrote in every client, and
 * nothing else: the user's own files return to the bytes they had, memories
 * stay unless the owner asks for `--purge-data`, what the user edited is
 * reported instead of deleted, and a second run finds nothing to do.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'fs'
import { dirname, join, relative } from 'path'
import { tmpdir } from 'os'
import { runCli } from './helpers/spawn.js'
import { builtCliPath } from './helpers/built-cli.js'
import { isolatedHomeEnv } from './helpers/isolated-env.js'
import { ptyAvailable, runInPty } from './helpers/pty.js'

const CLI = builtCliPath(join(__dirname, '..'))
let root: string, home: string, project: string
const memoryOn = (store: string) => {
  mkdirSync(store, { recursive: true })
  writeFileSync(join(store, 'folders.yaml'), JSON.stringify({ version: 1, folders: [{ path: home, plur: 'on' }] }))
}
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'plur-uninst-')))
  home = join(root, 'home'); project = join(home, 'work', 'app')
  mkdirSync(project, { recursive: true })
  // Memory commands refuse in an undecided folder.
  memoryOn(join(home, '.plur'))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const AGENT_VARS = { CLAUDECODE: '', CODEX_SANDBOX: '', CODEX_THREAD_ID: '', CURSOR_AGENT: '', GEMINI_CLI: '', ANTIGRAVITY_AGENT: '', OPENCODE: '' }
const env = () => ({ ...isolatedHomeEnv(home), ...AGENT_VARS, PLUR_DISABLE_EMBEDDINGS: '1' })
const cli = (args: string[], cwd = project) => {
  const r = runCli(process.execPath, [CLI, ...args], { encoding: 'utf8', input: '', cwd, env: env() })
  return { out: `${r.stdout}${r.stderr}`, stdout: r.stdout, status: r.status }
}
const EVERYTHING = ['init', '--claude', '--desktop', '--cursor', '--codex', '--antigravity', '--opencode', '--no-prompt']
const put = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text) }
const desktop = () => process.platform === 'darwin'
  ? join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
  : join(home, '.config', 'Claude', 'claude_desktop_config.json')

/** Every file under the home except the store, backups and Codex's own state, with its bytes. */
function files(): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name), rel = relative(home, p)
      if (rel === '.plur' || name.includes('.plur-backup-')) continue
      if (lstatSync(p).isDirectory()) walk(p)
      else out[rel] = readFileSync(p, 'utf8')
    }
  }
  walk(home)
  return out
}

/** A home that already uses every client, with settings of its own in each file PLUR edits. */
function ownSettings(): void {
  const json = (v: unknown) => JSON.stringify(v, null, 2) + '\n'
  const mine = { type: 'command', command: '/opt/mine --x' }
  put(join(home, '.claude', 'settings.json'), json({ model: 'opus', hooks: { UserPromptSubmit: [{ hooks: [mine] }], Stop: [{ matcher: '*', hooks: [mine] }] }, env: { A: '1' } }))
  put(join(home, '.claude.json'), json({ theme: 'dark', mcpServers: { github: { command: 'gh-mcp' } }, projects: { '/x': { mcpServers: {} } } }))
  put(join(home, '.claude', 'CLAUDE.md'), '# Me\n\nBe brief.\n')
  put(join(home, '.claude', 'skills', 'mine', 'SKILL.md'), 'mine\n')
  put(desktop(), json({ mcpServers: { notes: { command: 'notes' } }, scale: 1 }))
  put(join(home, '.codex', 'hooks.json'), json({ description: 'Mine', hooks: { Stop: [{ hooks: [mine] }] } }))
  put(join(home, '.codex', 'AGENTS.md'), 'Rules.\n')
  put(join(home, '.codex', 'config.toml'), 'model = "x" # mine\n\n[mcp_servers.other]\ncommand = "o"\n\n[mcp_servers.plur]\ncommand = "npx"\nargs = ["-y", "@plur-ai/mcp@0.19.4"]\n\n[mcp_servers.plur.tools.plur_learn]\napproval_mode = "approve"\n\n[tui]\ntheme = "y"\n')
  put(join(home, '.gemini', 'config', 'hooks.json'), json({ mine: { enabled: true, Stop: [mine] } }))
  put(join(home, '.gemini', 'config', 'mcp_config.json'), json({ mcpServers: { other: { command: 'o' } } }))
  put(join(home, '.config', 'opencode', 'opencode.jsonc'), '{\n  // my plugins\n  "plugin": [\n    "mine" // keep me\n  ],\n  "mcp": {\n    "other": { "type": "local", "command": ["o"] }, // and me\n  },\n}\n')
  put(join(project, '.cursor', 'mcp.json'), json({ mcpServers: { other: { command: 'o' } } }))
  put(join(project, '.cursor', 'hooks.json'), json({ version: 1, hooks: { stop: [{ command: './mine.sh' }] } }))
  put(join(project, '.gitignore'), 'node_modules\n')
  put(join(project, 'AGENTS.md'), '# App\n\nText.\n')
}
const CODEX_TOML = 'model = "x" # mine\n\n[mcp_servers.other]\ncommand = "o"\n\n[tui]\ntheme = "y"\n'

describe('plur uninstall removes what init wrote and nothing else', { timeout: 120_000 }, () => {
  it('every client already in use: each file returns to the bytes it had', () => {
    ownSettings()
    const before = files()
    expect(cli(EVERYTHING).status).toBe(0)
    expect(files()).not.toEqual(before)
    const r = cli(['uninstall'])
    expect(r.out).not.toMatch(/Kept|FAILED/)
    expect(r.status).toBe(0)
    // Codex's table was PLUR's before this test's init too, so it goes.
    expect(files()).toEqual({ ...before, [join('.codex', 'config.toml')]: CODEX_TOML })
  })

  it('--project placement too, also when run from another folder', () => {
    ownSettings()
    put(join(project, '.claude', 'settings.json'), '{\n  "model": "haiku"\n}\n')
    const before = files()
    expect(cli([...EVERYTHING, '--project']).status).toBe(0)
    expect(readFileSync(join(project, 'AGENTS.md'), 'utf8')).toContain('## PLUR Memory')
    expect(cli(['uninstall'], home).status).toBe(0)
    expect(files()).toEqual({ ...before, [join('.codex', 'config.toml')]: CODEX_TOML })
  })

  it('an empty home: no PLUR hook, server, section, shim or skill is left, and a second run finds nothing', () => {
    // A registered server, so the Codex leg needs no `codex` program.
    put(join(home, '.codex', 'config.toml'), '[mcp_servers.plur]\ncommand = "npx"\nargs = ["-y", "@plur-ai/mcp@0.19.4"]\n')
    expect(cli(EVERYTHING).status).toBe(0)
    expect(cli(['learn', 'the deploy key rotates on Fridays']).status).toBe(0)
    expect(cli(['uninstall']).status).toBe(0)
    const left = files()
    for (const [file, text] of Object.entries(left)) expect(text, file).not.toMatch(/plur(?!-backup)/i)
    expect(existsSync(join(home, '.plur', 'bin'))).toBe(false)
    expect(readFileSync(join(home, '.plur', 'engrams.yaml'), 'utf8')).toContain('rotates on Fridays')
    const again = cli(['uninstall'])
    expect(again.out).toContain('Nothing to remove')
    expect(again.status).toBe(0)
    expect(files()).toEqual(left)
  })

  it('--dry-run shows the plan and changes nothing', () => {
    ownSettings()
    cli(EVERYTHING)
    const before = files()
    const r = cli(['uninstall', '--dry-run'])
    expect(r.out).toContain('Dry run')
    for (const path of [join(home, '.claude', 'settings.json'), join(home, '.claude.json'), join(home, '.codex', 'config.toml'), join(project, '.cursor', 'hooks.json')]) expect(r.out).toContain(path)
    expect(files()).toEqual(before)
    expect(existsSync(join(home, '.plur', 'bin', 'plur-hook')) || existsSync(join(home, '.plur', 'bin', 'plur-hook.cmd'))).toBe(true)
  })

  it('--json reports removed, kept and failed', () => {
    cli(['init', '--claude', '--no-prompt'])
    const r = JSON.parse(cli(['uninstall', '--json']).stdout)
    expect(r).toMatchObject({ dry_run: false, kept: [], failed: [] })
    expect(r.removed.map((x: { path: string }) => x.path)).toContain(join(home, '.claude', 'settings.json'))
  })
})

describe('what the user edited is reported, not deleted', { timeout: 120_000 }, () => {
  it('an MCP entry, an instruction section, a skill, a Cursor rule and a wrapped hook', () => {
    cli(['init', '--claude', '--cursor', '--no-prompt'])
    const claudeJson = join(home, '.claude.json')
    const cfg = JSON.parse(readFileSync(claudeJson, 'utf8'))
    cfg.mcpServers.plur.env = { PLUR_PATH: '/data/mine' }
    writeFileSync(claudeJson, JSON.stringify(cfg))
    const md = join(home, '.claude', 'CLAUDE.md')
    writeFileSync(md, readFileSync(md, 'utf8').replace('### Session Workflow', 'Our own rule.\n\n### Session Workflow'))
    const skills = join(home, '.claude', 'skills')
    const skill = join(skills, readdirSync(skills)[0], 'SKILL.md')
    writeFileSync(skill, readFileSync(skill, 'utf8') + 'mine\n')
    const rule = join(project, '.cursor', 'rules', 'plur-memory.mdc')
    writeFileSync(rule, readFileSync(rule, 'utf8') + 'mine\n')
    const settings = join(home, '.claude', 'settings.json')
    const s = JSON.parse(readFileSync(settings, 'utf8'))
    s.hooks.Stop.push({ hooks: [{ type: 'command', command: `MY=1 ${join(home, '.plur', 'bin', 'plur-hook')} hook-inject` }] })
    writeFileSync(settings, JSON.stringify(s))

    const before = Object.fromEntries([claudeJson, md, skill, rule].map(p => [p, readFileSync(p, 'utf8')]))
    const r = cli(['uninstall'])
    expect(r.status).toBe(0)
    for (const [p, text] of Object.entries(before)) {
      expect(readFileSync(p, 'utf8'), p).toBe(text)
      expect(r.out).toContain(p)
    }
    expect(r.out).toMatch(/Kept, because you changed/)
    expect(JSON.parse(readFileSync(settings, 'utf8')).hooks).toEqual({ Stop: [s.hooks.Stop.at(-1)] })
    expect(r.out).toContain('MY=1')
  })

  it('a file that is not valid JSON is left alone and named', () => {
    cli(['init', '--claude', '--no-prompt'])
    const settings = join(home, '.claude', 'settings.json')
    writeFileSync(settings, readFileSync(settings, 'utf8') + ',')
    const text = readFileSync(settings, 'utf8')
    const r = cli(['uninstall'])
    expect(readFileSync(settings, 'utf8')).toBe(text)
    expect(r.out).toContain(settings)
    expect(r.status).toBe(1)
  })

  it.skipIf(process.platform === 'win32')('a project file that is a symlink is not written through', () => {
    cli(['init', '--cursor', '--no-claude', '--no-prompt'])
    const hooks = join(project, '.cursor', 'hooks.json'), outside = join(root, 'outside.json')
    writeFileSync(outside, readFileSync(hooks, 'utf8')); rmSync(hooks); symlinkSync(outside, hooks)
    const text = readFileSync(outside, 'utf8')
    cli(['uninstall'])
    expect(readFileSync(outside, 'utf8')).toBe(text)
    expect(lstatSync(hooks).isSymbolicLink()).toBe(true)
  })

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('a file that cannot be written fails the run, and the rest is still removed', () => {
    cli(['init', '--claude', '--cursor', '--no-prompt'])
    chmodSync(join(home, '.claude', 'settings.json'), 0o400)
    const r = cli(['uninstall'])
    expect(r.status).toBe(1)
    expect(r.out).toMatch(/FAILED/)
    expect(existsSync(join(project, '.cursor', 'hooks.json'))).toBe(false)
    // The hooks that stayed still start: their shim is kept until they are gone.
    expect(existsSync(join(home, '.plur', 'bin', 'plur-hook'))).toBe(true)
  })
})

describe('--purge-data', { timeout: 120_000 }, () => {
  const store = () => join(home, '.plur')
  beforeEach(() => {
    cli(['init', '--claude', '--no-prompt'])
    cli(['learn', 'the deploy key rotates on Fridays'])
  })

  it('without the owner at a terminal: refused, and nothing at all is changed', () => {
    const before = files()
    const r = cli(['uninstall', '--purge-data'])
    expect(r.status).toBe(1)
    expect(r.out).toMatch(/needs the owner/)
    expect(files()).toEqual(before)
    expect(existsSync(join(store(), 'engrams.yaml'))).toBe(true)
  })

  it('--dry-run lists what would be deleted', () => {
    const r = cli(['uninstall', '--purge-data', '--dry-run'])
    expect(r.status).toBe(0)
    expect(r.out).toContain(store())
    expect(r.out).toContain('1 memory')
    expect(r.out).toContain('engrams.yaml')
    expect(existsSync(join(store(), 'engrams.yaml'))).toBe(true)
  })

  const ask = (answer: string, args: string[] = []) =>
    runInPty([process.execPath, CLI, ...args, 'uninstall', '--purge-data'], { env: env(), cwd: project, answer })

  it.skipIf(!ptyAvailable)('the owner says no: nothing is changed', async () => {
    const before = files()
    const r = await ask('no')
    expect(r.status).toBe(1)
    expect(files()).toEqual(before)
    expect(existsSync(join(store(), 'engrams.yaml'))).toBe(true)
  })

  it.skipIf(!ptyAvailable)('the owner says yes: the list comes first, then the store is gone', async () => {
    const r = await ask('yes')
    expect(r.output.indexOf('engrams.yaml')).toBeGreaterThan(-1)
    expect(r.output.indexOf('engrams.yaml')).toBeLessThan(r.output.indexOf('Type yes'))
    expect(r.status).toBe(0)
    expect(existsSync(store())).toBe(false)
  })

  it.skipIf(!ptyAvailable)('a store in a folder of its own choosing: files that are not PLUR\'s stay', async () => {
    const other = join(root, 'shared')
    put(join(other, 'thesis.txt'), 'mine')
    memoryOn(other)
    cli(['--path', other, 'learn', 'kept elsewhere'])
    const r = await ask('yes', ['--path', other])
    expect(r.status).toBe(0)
    expect(readdirSync(other)).toEqual(['thesis.txt'])
    expect(r.output).toContain('thesis.txt')
    expect(existsSync(join(store(), 'engrams.yaml'))).toBe(true)
  })

  it.skipIf(!ptyAvailable)('a ~/.plur that is a symlink: the memories behind it are deleted, not only the link', async () => {
    const real = join(root, 'dotplur')
    rmSync(store(), { recursive: true })
    memoryOn(real); symlinkSync(real, store())
    cli(['learn', 'behind a link'])
    expect(statSync(join(real, 'engrams.yaml')).size).toBeGreaterThan(0)
    expect((await ask('yes')).status).toBe(0)
    expect(existsSync(join(real, 'engrams.yaml'))).toBe(false)
  })
})
