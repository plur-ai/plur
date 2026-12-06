/**
 * #1832 — `plur-mcp init` is `plur init`, so it follows a global upgrade: the
 * installed server is registered through `~/.plur/bin/plur-mcp`, which keeps
 * its path, and an npx entry an earlier version wrote (pinned, or `@latest`,
 * the #1069 shape) moves to it. A newer pin, a fork and a custom command stay.
 *
 * Real spawned `plur-mcp init` against a temp HOME.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, realpathSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import { spawnSync } from 'child_process'

const MCP = join(__dirname, '..', 'dist', 'index.js')

let home: string
let work: string

const userConfig = () => join(home, '.claude.json')
const plurEntry = () => JSON.parse(readFileSync(userConfig(), 'utf8')).mcpServers.plur

function init(): string {
  const r = spawnSync('node', [MCP, 'init'], {
    encoding: 'utf-8', cwd: work, timeout: 120_000, input: '',
    env: {
      ...process.env, HOME: home, USERPROFILE: home, TMPDIR: join(home, 'tmp'),
      XDG_CONFIG_HOME: join(home, '.config'), PLUR_PATH: join(home, '.plur'),
      PLUR_DISABLE_EMBEDDINGS: '1', PLUR_TELEMETRY: '', PLUR_BACKEND: '',
    },
  })
  expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0)
  return r.stdout ?? ''
}

function seed(plur: Record<string, unknown>): void {
  writeFileSync(userConfig(), JSON.stringify({ mcpServers: { plur } }), { mode: 0o600 })
}

const shim = () => join(home, '.plur', 'bin', 'plur-mcp')

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'plur-mcp-1832-')))
  mkdirSync(join(home, 'tmp'))
  work = join(home, 'work')
  mkdirSync(work, { recursive: true })
})
afterEach(() => { rmSync(home, { recursive: true, force: true }) })

describe.skipIf(process.platform === 'win32')('plur-mcp init follows a global upgrade (#1832)', { timeout: 300_000 }, () => {
  it('a fresh entry is the installed server, and the hooks run the installed CLI', () => {
    init()
    expect(plurEntry()).toEqual({ command: shim(), args: [] })
    const hooks = readFileSync(join(home, '.claude', 'settings.json'), 'utf8')
    expect(hooks).toContain(join(home, '.plur', 'bin', 'plur-hook'))
    expect(hooks).not.toContain('npx')
  })

  it('an older pin becomes the installed server, env kept', () => {
    seed({ command: 'npx', args: ['-y', '@plur-ai/mcp@0.0.1'], env: { PLUR_PATH: '/custom' } })
    const out = init()
    expect(plurEntry()).toEqual({ command: shim(), args: [], env: { PLUR_PATH: '/custom' } })
    expect(out).toContain('replaced the pinned npx entry (0.0.1) with the installed MCP server')
  })

  it('a newer pin, a fork, a custom command and a pinned entry with extra arguments stay', () => {
    for (const plur of [
      { command: 'npx', args: ['-y', '@plur-ai/mcp@999.0.0'] },
      { command: 'npx', args: ['-y', '@plur-ai/mcp-experimental@0.0.1'] },
      { command: '/opt/my-plur', args: [] },
      // Pinned, but not this command's argv: the extra arguments are the user's.
      { command: 'npx', args: ['-y', '@plur-ai/mcp@0.0.1', '--profile', 'full'] },
      { command: 'npx', args: ['-p', '@plur-ai/mcp@0.0.1', 'my-wrapper'] },
      { command: 'npx', args: ['--package', '@plur-ai/mcp@0.0.1', 'my-wrapper'] },
    ]) {
      seed(plur)
      init()
      expect(plurEntry()).toEqual(plur)
    }
  })

  it('@latest is still healed (#1069)', () => {
    seed({ command: 'npx', args: ['-y', '@plur-ai/mcp@latest'] })
    init()
    expect(plurEntry()).toEqual({ command: shim(), args: [] })
  })
})
