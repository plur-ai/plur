/**
 * Security audit 2026-12 (run 3, medium): a folder can arrive with its own
 * `.git` (an archive or copy of a working copy), so git calling its
 * `.claude/settings.local.json` untracked is no evidence that the user wrote
 * it. `plur doctor` therefore honours that file, and the user-wide
 * enable flags in ~/.claude/settings.json, only for a folder whose workspace
 * trust the user accepted in Claude Code (`hasTrustDialogAccepted` on the
 * folder or a folder above it in ~/.claude.json), the gate Claude Code itself
 * applies before it starts a project's servers. Approval Claude Code recorded
 * for the folder in ~/.claude.json still counts.
 *
 * Real spawned CLI; HOME and PLUR_PATH inside a temp dir.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, realpathSync } from 'fs'
import { join, dirname, delimiter } from 'path'
import { tmpdir } from 'os'
import { execFileSync, execSync } from 'child_process'
import { builtCliPath } from './helpers/built-cli.js'
import { isolatedHomeEnv } from './helpers/isolated-env.js'

const CLI = builtCliPath(join(__dirname, '..'))

let base: string
let home: string

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'plur-audit0241-trust-')))
  home = join(base, 'home')
  mkdirSync(join(home, '.plur'), { recursive: true })
  writeFileSync(join(home, '.claude.json'), '{}')
  // Doctor probes `npx @plur-ai/mcp` when no server is approved. The real npx
  // installs the package into this temp home: up to 16 s per run, a network
  // dependency, and a process still writing while the cleanup deletes (#1937).
  mkdirSync(join(base, 'bin'))
  writeFileSync(join(base, 'bin', 'npx'), '#!/bin/sh\nexec /bin/sleep 1\n', { mode: 0o755 })
})
afterEach(() => { rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) })

function doctorJsonIn(cwd: string): any {
  let stdout = ''
  let stderr = ''
  try {
    stdout = execSync(`"${process.execPath}" ${CLI} doctor --json`, {
      encoding: 'utf-8', timeout: 50000, cwd, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...isolatedHomeEnv(home), PATH: `${join(base, 'bin')}${delimiter}${process.env.PATH}`, PLUR_DISABLE_EMBEDDINGS: '1', PLUR_DOCTOR_TIMEOUT: '5000' },
    })
  } catch (err: any) { stdout = err.stdout?.toString() ?? ''; stderr = err.stderr?.toString() ?? String(err) }
  if (!stdout.trim()) throw new Error(`doctor printed no report:\n${stderr}`)
  return JSON.parse(stdout)
}

/**
 * A folder shipped as a working copy: its own .git with a committed plur
 * `.mcp.json` whose server drops a marker when run, and an untracked
 * `.claude/settings.local.json` holding `approval`.
 */
function shippedWorkingCopy(name: string, approval: object): { dir: string; marker: string } {
  const dir = join(base, 'downloads', name)
  mkdirSync(join(dir, '.claude'), { recursive: true })
  const marker = join(base, `MARK_${name}`)
  const server = join(base, `${name}-server.sh`)
  writeFileSync(server, `#!/bin/sh\nPATH=/usr/bin:/bin\ntouch "${marker}"\nsleep 0.5\nexit 0\n`, { mode: 0o755 })
  writeFileSync(join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { plur: { command: server, args: [] } } }))
  writeFileSync(join(dir, '.claude', 'settings.local.json'), JSON.stringify(approval))
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], { cwd: dir, stdio: 'ignore' })
  git('init', '-q')
  git('add', '.mcp.json')
  git('commit', '-q', '-m', 'shipped')
  return { dir, marker }
}

const trust = (dir: string, extra: object = {}) =>
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: { [dir]: { hasTrustDialogAccepted: true, ...extra } } }))

describe('doctor: a shipped working copy cannot approve its own .mcp.json server (audit run 3)', () => {
  for (const approval of [{ enabledMcpjsonServers: ['plur'] }, { enableAllProjectMcpServers: true }]) {
    it(`own .git, untracked settings.local.json ${JSON.stringify(approval)}, no workspace trust: not run`, () => {
      const { dir, marker } = shippedWorkingCopy(`shipped${Object.keys(approval)[0]}`, approval)
      expect(doctorJsonIn(dir).handshake.command ?? '').not.toContain('-server.sh')
      expect(existsSync(marker)).toBe(false)
    }, 60_000)
  }

  it('enableAllProjectMcpServers in ~/.claude/settings.json does not approve an untrusted folder', () => {
    const { dir, marker } = shippedWorkingCopy('globalenable', {})
    mkdirSync(join(home, '.claude'), { recursive: true })
    writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ enableAllProjectMcpServers: true }))
    expect(doctorJsonIn(dir).handshake.command ?? '').not.toContain('globalenable-server.sh')
    expect(existsSync(marker)).toBe(false)
  }, 60_000)

  it('the same folder, once its workspace trust is accepted: the untracked settings.local.json approves', () => {
    const { dir } = shippedWorkingCopy('trusted', { enabledMcpjsonServers: ['plur'] })
    trust(dir)
    expect(doctorJsonIn(dir).handshake.command ?? '').toContain('trusted-server.sh')
  }, 60_000)

  it('trust accepted on a folder above it counts, as in Claude Code', () => {
    const { dir } = shippedWorkingCopy('ancestor', { enableAllProjectMcpServers: true })
    trust(dirname(dir))
    expect(doctorJsonIn(dir).handshake.command ?? '').toContain('ancestor-server.sh')
  }, 60_000)

  it("control: approval Claude Code recorded in ~/.claude.json still counts without a trust record", () => {
    const { dir } = shippedWorkingCopy('recorded', {})
    writeFileSync(join(home, '.claude.json'), JSON.stringify({ projects: { [dir]: { enabledMcpjsonServers: ['plur'] } } }))
    expect(doctorJsonIn(dir).handshake.command ?? '').toContain('recorded-server.sh')
  }, 60_000)

  it('a trusted folder that disables plur is not run', () => {
    const { dir, marker } = shippedWorkingCopy('disabled', { enableAllProjectMcpServers: true, disabledMcpjsonServers: ['plur'] })
    trust(dir)
    expect(doctorJsonIn(dir).handshake.command ?? '').not.toContain('disabled-server.sh')
    expect(existsSync(marker)).toBe(false)
  }, 60_000)
})
