/**
 * Mistral Vibe and GitHub Copilot CLI: `plur init` wires them, the hooks speak
 * each tool's own output format, and `plur uninstall` gives the files back.
 * Everything runs the built CLI against a temp HOME.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import { tmpdir } from 'os'
import { getStaticTOMLValue, parseTOML } from 'toml-eslint-parser'
import { runCli } from './helpers/spawn.js'
import { builtCliPath } from './helpers/built-cli.js'
import { isolatedHomeEnv } from './helpers/isolated-env.js'

const CLI = builtCliPath(join(__dirname, '..'))
const FACT = 'Always run the zebra-quartz migration before deploying the invoice service'
let root: string, home: string, project: string
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'plur-vibe-')))
  home = join(root, 'home'); project = join(home, 'work', 'app')
  mkdirSync(project, { recursive: true })
  mkdirSync(join(home, '.plur'), { recursive: true })
  mkdirSync(join(root, 'tmp'))
  writeFileSync(join(home, '.plur', 'folders.yaml'), JSON.stringify({ version: 1, folders: [{ path: home, plur: 'on' }] }))
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

const env = (): NodeJS.ProcessEnv => {
  const e: NodeJS.ProcessEnv = { ...isolatedHomeEnv(home), TMPDIR: join(root, 'tmp'), PLUR_DISABLE_EMBEDDINGS: '1' }
  for (const k of ['VIBE_HOME', 'COPILOT_HOME', 'CODEX_HOME']) delete e[k]
  return e
}
const cli = (args: string[], input: unknown = '') => {
  const r = runCli(process.execPath, [CLI, ...args], {
    encoding: 'utf8', input: typeof input === 'string' ? input : JSON.stringify(input), cwd: project, env: env(), timeout: 60_000,
  })
  return { stdout: r.stdout ?? '', out: `${r.stdout}${r.stderr}`, status: r.status }
}
const init = (...flags: string[]) => cli(['init', ...flags, '--no-claude', '--no-desktop', '--no-embedder', '--no-prompt'])
const put = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text) }
const read = (...p: string[]) => readFileSync(join(home, ...p), 'utf8')
const toml = (...p: string[]) => getStaticTOMLValue(parseTOML(read(...p), { tomlVersion: '1.0' })) as Record<string, any>
const learn = () => expect(cli(['learn', FACT]).status).toBe(0)

describe('plur init --vibe', { timeout: 120_000 }, () => {
  it('writes the MCP server, the hooks and the instructions; a second run changes nothing', () => {
    expect(init('--vibe').out).toMatch(/Vibe: hooks installed/)
    const server = toml('.vibe', 'config.toml').mcp_servers.find((s: any) => s.name === 'plur')
    expect(server).toMatchObject({ name: 'plur', transport: 'stdio' })
    expect(typeof server.command).toBe('string')
    const hooks = toml('.vibe', 'hooks.toml').hooks
    expect(hooks.map((h: any) => h.type).sort()).toEqual(['post_agent', 'post_tool', 'pre_agent', 'session_end', 'session_start'])
    expect(new Set(hooks.map((h: any) => h.name)).size).toBe(hooks.length)
    for (const h of hooks) expect(h.command).toMatch(/ hook-(host vibe|auto-rate vibe)/)
    expect(read('.vibe', 'AGENTS.md')).toContain('## PLUR Memory')

    const before = [read('.vibe', 'config.toml'), read('.vibe', 'hooks.toml')]
    expect(init('--vibe').out).toMatch(/Vibe: hooks already up to date/)
    expect([read('.vibe', 'config.toml'), read('.vibe', 'hooks.toml')]).toEqual(before)
  })

  it('is detected from ~/.vibe, and --no-vibe leaves it alone', () => {
    mkdirSync(join(home, '.vibe'))
    init('--no-vibe')
    expect(existsSync(join(home, '.vibe', 'hooks.toml'))).toBe(false)
    init()
    expect(existsSync(join(home, '.vibe', 'hooks.toml'))).toBe(true)
  })

  it.each([
    ['tables', 'model = "x" # mine\n\n[[mcp_servers]]\nname = "other"\ntransport = "stdio"\ncommand = "o"\n\n[ui]\na = 1\n', '# mine\n[[hooks]]\nname = "lint"\ntype = "post_tool"\ncommand = "./lint.sh"\n'],
    ['empty inline arrays', 'mcp_servers = []\nmodel = "x"\n', 'hooks = []\n'],
    ['filled inline arrays', 'mcp_servers = [\n  { name = "other", transport = "stdio", command = "o" }, # mine\n]\n', 'hooks = [{ name = "lint", type = "post_tool", command = "./lint.sh" }]\n'],
  ])('keeps the user\'s settings and uninstall returns the bytes: %s', (_n, config, hooks) => {
    put(join(home, '.vibe', 'config.toml'), config)
    put(join(home, '.vibe', 'hooks.toml'), hooks)
    put(join(home, '.vibe', 'AGENTS.md'), 'Rules.\n')
    init('--vibe')
    expect(toml('.vibe', 'config.toml').mcp_servers.some((s: any) => s.name === 'plur')).toBe(true)
    expect(toml('.vibe', 'hooks.toml').hooks.filter((h: any) => h.name.startsWith('plur-'))).toHaveLength(5)
    const r = cli(['uninstall'])
    expect(r.out).not.toMatch(/Kept|FAILED/)
    expect(read('.vibe', 'config.toml')).toBe(config)
    expect(read('.vibe', 'hooks.toml')).toBe(hooks)
    expect(read('.vibe', 'AGENTS.md')).toBe('Rules.\n')
  })

  it('leaves a hand-made PLUR setup and a broken file alone, and says so', () => {
    const own = '[[hooks]]\nname = "plur-inject"\ntype = "pre_agent"\ncommand = "python3 /x/plur_adapter.py inject"\n'
    put(join(home, '.vibe', 'hooks.toml'), own)
    put(join(home, '.vibe', 'config.toml'), 'not toml [\n')
    const { out } = init('--vibe')
    expect(out).toMatch(/hooks skipped — .*own PLUR hooks/)
    expect(out).toMatch(/MCP server: skipped — .*not valid TOML/)
    expect(read('.vibe', 'hooks.toml')).toBe(own)
    expect(read('.vibe', 'config.toml')).toBe('not toml [\n')
  })

  it('refreshes an old PLUR server entry and keeps its other settings', () => {
    put(join(home, '.vibe', 'config.toml'), '[[mcp_servers]]\nname = "plur"\ntransport = "stdio"\ncommand = "npx"\nargs = ["-y", "@plur-ai/mcp@0.19.4"]\ntool_timeout_sec = 90\n')
    init('--vibe')
    const [server] = toml('.vibe', 'config.toml').mcp_servers
    expect(JSON.stringify(server)).not.toContain('0.19.4')
    expect(server.tool_timeout_sec).toBe(90)
  })
})

describe('plur init --copilot', { timeout: 120_000 }, () => {
  it('writes hooks, MCP server and instructions, and uninstall removes them', () => {
    put(join(home, '.copilot', 'mcp-config.json'), JSON.stringify({ mcpServers: { other: { command: 'o' } } }, null, 2) + '\n')
    const before = read('.copilot', 'mcp-config.json')
    expect(init('--copilot').out).toMatch(/Copilot \(VS Code and Copilot CLI\): hooks installed/)
    const hooks = JSON.parse(read('.copilot', 'hooks', 'plur.json'))
    expect(hooks.version).toBe(1)
    // No PreToolUse: Copilot denies the tool when that hook cannot start.
    expect(Object.keys(hooks.hooks).sort()).toEqual(['PostToolUse', 'SessionEnd', 'SessionStart'])
    const mcp = JSON.parse(read('.copilot', 'mcp-config.json')).mcpServers
    expect(mcp.other).toEqual({ command: 'o' })
    expect(mcp.plur).toMatchObject({ type: 'stdio', tools: ['*'] })
    expect(read('.copilot', 'copilot-instructions.md')).toContain('## PLUR Memory')

    expect(cli(['uninstall']).out).not.toMatch(/Kept|FAILED/)
    expect(existsSync(join(home, '.copilot', 'hooks', 'plur.json'))).toBe(false)
    expect(read('.copilot', 'mcp-config.json')).toBe(before)
  })
})

describe('VS Code, which runs the same Copilot files', { timeout: 120_000 }, () => {
  const vscodeUser = () => process.platform === 'darwin' ? join(home, 'Library', 'Application Support', 'Code', 'User') : join(home, '.config', 'Code', 'User')
  const wired = () => existsSync(join(home, '.copilot', 'hooks', 'plur.json'))

  it('is detected without a ~/.copilot folder; --no-vscode leaves it alone', () => {
    mkdirSync(vscodeUser(), { recursive: true })
    init('--no-vscode')
    expect(wired()).toBe(false)
    expect(init().out).toMatch(/Copilot \(VS Code and Copilot CLI\): hooks installed/)
    expect(wired()).toBe(true)
  })

  it('--vscode forces it', () => {
    init('--vscode')
    expect(wired()).toBe(true)
  })
})

describe('hook-host speaks each tool\'s format', { timeout: 120_000 }, () => {
  it('vibe: recall for the prompt, in snake_case', () => {
    learn()
    const r = cli(['hook-host', 'vibe', 'inject'], { session_id: 'v1', cwd: project, hook_event_name: 'pre_agent', input_kind: 'user', prompt: 'deploy the invoice service migration' })
    const o = JSON.parse(r.stdout)
    expect(Object.keys(o)).toEqual(['hook_specific_output'])
    expect(o.hook_specific_output.additional_context).toContain('zebra-quartz')
  })

  it('copilot: recall for the first prompt at session start, as top-level additionalContext', () => {
    learn()
    const r = cli(['hook-host', 'copilot', 'session-start'], { session_id: 'c1', cwd: project, hook_event_name: 'SessionStart', source: 'new', initial_prompt: 'deploy the invoice service migration' })
    const o = JSON.parse(r.stdout)
    expect(Object.keys(o)).toEqual(['additionalContext'])
    expect(o.additionalContext).toContain('zebra-quartz')
  })

  it('prints nothing and exits 0 in a folder where memory is off, on bad input and on an unknown event', () => {
    learn()
    writeFileSync(join(home, '.plur', 'folders.yaml'), JSON.stringify({ version: 1, folders: [{ path: home, plur: 'off' }] }))
    for (const [args, input] of [
      [['vibe', 'inject'], { session_id: 'v2', cwd: project, prompt: 'deploy the invoice service' }],
      [['copilot', 'session-start'], 'not json'],
      [['vibe', 'nope'], {}],
      [['nope', 'inject'], {}],
    ] as const) {
      const r = cli(['hook-host', ...args], input)
      expect([r.stdout, r.status]).toEqual(['', 0])
    }
  })

  it('does not count as a Codex hook run', () => {
    cli(['hook-host', 'vibe', 'session-start'], { session_id: 'v3', cwd: project, source: 'startup' })
    const runs = JSON.parse(read('.plur', 'hook-runs.json'))
    expect(runs.vibe).toBeTruthy()
    expect(runs.codex).toBeUndefined()
  })
})

describe('plur doctor', { timeout: 120_000 }, () => {
  it('reports both tools as wired or not', () => {
    mkdirSync(join(home, '.vibe')); mkdirSync(join(home, '.copilot'))
    const report = () => JSON.parse(cli(['doctor', '--json', '--no-handshake']).stdout)
    expect(report()).toMatchObject({ vibeDetected: true, vibeWired: false, copilotDetected: true, copilotWired: false })
    init()
    expect(report()).toMatchObject({ vibeWired: true, copilotWired: true })
    writeFileSync(join(home, '.vibe', 'hooks.toml'), 'hooks = [')
    expect(report()).toMatchObject({ vibeWired: false, copilotWired: true })
  })
})
