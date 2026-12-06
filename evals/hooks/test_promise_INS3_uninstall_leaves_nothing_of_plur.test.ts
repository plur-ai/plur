// INS-3: Uninstalling PLUR removes every hook and MCP registration written by
// setup without breaking unrelated client settings.
//
// A home folder where every client PLUR sets up is already in use, with my own
// settings in each. `plur init` (and, separately, `plur-mcp init`) runs, then
// `plur uninstall`. Compared file by file with what was there BEFORE setup:
//   - no config file may still start PLUR (a plur MCP server or a plur hook);
//   - every setting of mine is still there, with the same value.
// Which files setup writes is not listed here: it is every file that differs
// after setup.
//
// Instruction text (CLAUDE.md, AGENTS.md, skills) and my memories (~/.plur) are outside
// the sentence: they are neither hooks nor registrations.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { hookHome, runSource, type HookHome } from '../helpers/agent-tools-hooks-cli.js'

const MINE: Record<string, unknown> = {
  '.claude.json': { theme: 'dark', mcpServers: { github: { type: 'stdio', command: 'github-mcp', args: ['--readonly'] } } },
  '.claude/settings.json': {
    model: 'opus', permissions: { allow: ['Bash(ls:*)'] },
    hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: '/opt/tools/prompt-audit --log' }] }], PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: '/opt/tools/bash-guard' }] }] },
  },
  '.cursor/mcp.json': { mcpServers: { notes: { command: 'notes-mcp', args: [] } } },
  '.config/opencode/opencode.json': { theme: 'night', mcp: { notes: { type: 'local', command: ['notes-mcp'] } } },
}
const CODEX = 'model = "my-model"\n\n[mcp_servers.notes]\ncommand = "notes-mcp"\n'

/** Config files under the home, outside PLUR's own folders and caches. */
function configs(home: string): Record<string, string> {
  const out: Record<string, string> = {}
  const walk = (d: string): void => {
    for (const name of readdirSync(d)) {
      const p = join(d, name), rel = relative(home, p)
      if (['.plur', 'tmp', '.cache', '.npm', 'node_modules', join('.claude', 'skills')].includes(rel) || name === 'node_modules') continue
      if (statSync(p).isDirectory()) walk(p)
      else if (/\.(json|jsonc|toml|ya?ml)$/.test(name) && !/backup|\.bak/i.test(rel)) out[rel] = readFileSync(p, 'utf8')
    }
  }
  walk(home)
  return out
}
/** Lines of a config that start PLUR: its MCP server, or one of its hook commands. */
const startsPlur = (text: string): string[] => text.split('\n').filter(l => /plur-mcp|plur-ai|mcp_servers\.plur|"plur"\s*:|plur(?:\.js|\.cmd|["'])?\s+hook-|\bhook-(?:inject|session|learn|observe|codex|cursor|agy|correction|auto|revert)/.test(l)).map(l => l.trim().slice(0, 120))

/** Every value of `mine` is in `now`, at the same place (arrays: as a member). Returns the first path that is not. */
function missing(mine: unknown, now: unknown, at = ''): string | null {
  if (Array.isArray(mine)) {
    if (!Array.isArray(now)) return at
    const gone = mine.findIndex(m => !now.some(n => missing(m, n) === null))
    return gone === -1 ? null : `${at}[${gone}]`
  }
  if (mine !== null && typeof mine === 'object') {
    for (const [k, v] of Object.entries(mine)) {
      const m = missing(v, (now as Record<string, unknown> | null | undefined)?.[k], at ? `${at}.${k}` : k)
      if (m !== null) return m || k
    }
    return null
  }
  return mine === now ? null : at || String(mine)
}

describe('INS-3 uninstalling removes every hook and MCP registration and keeps my own settings', () => {
  let h: HookHome | undefined
  afterEach(() => { h?.cleanup(); h = undefined })

  for (const installer of ['plur init', 'plur-mcp init'] as const) {
    it(`set up with ${installer}, then plur uninstall`, () => {
      h = hookHome()
      // hookHome's own project marker is a PLUR registration this eval did not get from setup.
      writeFileSync(join(h.home, '.mcp.json'), JSON.stringify({ mcpServers: { notes: { command: 'notes-mcp' } } }))
      for (const [file, value] of Object.entries(MINE)) {
        mkdirSync(dirname(join(h.home, file)), { recursive: true })
        writeFileSync(join(h.home, file), JSON.stringify(value, null, 2))
      }
      mkdirSync(join(h.home, '.codex'), { recursive: true })
      writeFileSync(join(h.home, '.codex', 'config.toml'), CODEX)
      const env = { ...h.env, OPENCODE_CONFIG_DIR: join(h.home, '.config', 'opencode') }
      const before = configs(h.home)
      expect(Object.values(before).flatMap(startsPlur), 'precondition: nothing starts PLUR before setup').toEqual([])

      const init = installer === 'plur init'
        ? runSource('cli', ['init', '--global', '--no-prompt'], { env, cwd: h.home, timeoutMs: 120_000 })
        : runSource('mcp', ['init'], { env, cwd: h.home, timeoutMs: 120_000 })
      expect(init.status, `precondition: ${installer} works; it said ${init.stderr.slice(-400)}`).toBe(0)
      const during = configs(h.home)
      const written = Object.keys(during).filter(f => startsPlur(during[f]).length > 0)
      expect(written, 'precondition: setup registered PLUR with Claude Code (server and hooks)').toEqual(expect.arrayContaining(['.claude.json', '.claude/settings.json']))

      const gone = runSource('cli', ['uninstall', '--global', '--yes'], { env, cwd: h.home, timeoutMs: 120_000 })
      const said = `exit ${gone.status}: ${(gone.stderr + gone.stdout).trim().slice(0, 300)}`
      const after = configs(h.home)
      const left = Object.keys(after).filter(f => startsPlur(after[f]).length > 0)
      expect(left, `after \`plur uninstall\` (${said}) these files still start PLUR: ${left.map(f => `${f}: ${startsPlur(after[f])[0]}`).join(' | ')}. Setup had written ${written.join(', ')}`).toEqual([])
      expect(gone.status, `plur uninstall did not report success (${said})`).toBe(0)

      for (const [file, value] of Object.entries(MINE)) {
        expect(existsSync(join(h.home, file)), `uninstalling deleted my ${file}`).toBe(true)
        const lost = missing(value, JSON.parse(readFileSync(join(h.home, file), 'utf8')))
        expect(lost, `uninstalling changed or removed my own setting "${lost}" in ${file}`).toBeNull()
      }
      const codex = readFileSync(join(h.home, '.codex', 'config.toml'), 'utf8')
      for (const line of CODEX.split('\n').filter(Boolean)) expect(codex, `uninstalling removed my line ${line} from .codex/config.toml`).toContain(line)
    }, 300_000)
  }
})
