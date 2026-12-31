import { existsSync, readFileSync, realpathSync, statSync, accessSync, constants } from 'fs'
import { join, dirname, resolve } from 'path'
import { homedir, platform } from 'os'
import { createRequire } from 'module'
import {
  type ConfigFile,
  hasDatacoreMcp,
  hasPlurMcp,
  knownConfigFiles,
  readConfig,
  claudeCodeUserConfigPath,
  claudeCodeGlobalSettingsPath,
} from '../../mcp-config.js'
import { hasPlurCursorHooks, readCursorHooksConfig } from '../../cursor-hooks.js'
import { isPlurHookCommand, isPlurHookSpec } from '../../lib/hook-command.js'
import { hasPlurCodexHooks, readCodexHooksConfig } from '../../codex-hooks.js'
import { vibeWiring } from '../../vibe-config.js'
import { hasPlurAgyHooks, readAgyHooksConfig } from '../../antigravity-hooks.js'
import { CLAUDE_INJECT_TIMEOUT_S, flatHooksShapeProblem, hooksShapeProblem } from '@plur-ai/gateway/harness'
import { opencodeConfigDir, opencodeConfigPath, readOpencodeConfig, PLUR_OPENCODE_PLUGIN } from '../../opencode-config.js'
import { offlineByEnv, npmLatest } from '@plur-ai/core'
import { gitFileTracked } from '../../lib/git-tracked.js'
import type {
  ClaudeCodeMcpReport,
  ConfigFileReport,
  HookShimReport,
  OpencodePluginLookup,
  OpencodeReport,
} from './types.js'

/**
 * Installation, config-file, shim, Claude Code MCP approval, and OpenCode
 * resolution checks for `plur doctor`.
 */

function hasAnyPlurHook(config: Record<string, unknown>): boolean {
  if (hooksShapeProblem(config.hooks)) return false
  const hooks = (config.hooks ?? {}) as Record<string, Array<{ hooks?: Array<{ command?: string; args?: unknown }> }>>
  for (const entries of Object.values(hooks)) {
    for (const entry of entries ?? []) {
      for (const h of entry.hooks ?? []) {
        if (isPlurHookSpec(h)) return true
      }
    }
  }
  return false
}

/** Test seam. */
export const _hasAnyPlurHook = hasAnyPlurHook

/** Every string under a `command` key, anywhere in a parsed hooks file. */
function collectHookCommands(value: unknown, out: string[] = []): string[] {
  if (Array.isArray(value)) for (const v of value) collectHookCommands(v, out)
  else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      if (k === 'command' && typeof v === 'string') out.push(v)
      else collectHookCommands(v, out)
    }
  }
  return out
}

/**
 * String-hook editors (Cursor, Codex, Antigravity) whose PLUR hook launcher
 * path holds whitespace or a shell metacharacter on Windows when no 8.3 short
 * path was available.
 */
export function windowsHookFallbackEditors(configs: ConfigFileReport[]): string[] {
  const editors: Array<[string, string]> = [
    ['Cursor', 'Cursor (.cursor/hooks.json)'],
    ['Codex', 'Codex (~/.codex/hooks.json)'],
    ['Antigravity', 'Antigravity (~/.gemini/config/hooks.json)'],
  ]
  const out: string[] = []
  for (const [name, label] of editors) {
    const c = configs.find((x) => x.label === label)
    if (!c?.exists) continue
    let parsed: unknown
    try { parsed = JSON.parse(readFileSync(c.path, 'utf8')) } catch { continue }
    const fallback = collectHookCommands(parsed).some((cmd) => {
      if (!isPlurHookCommand(cmd)) return false
      const launcher = cmd.slice(0, cmd.search(/\shook-[a-z0-9]/i))
      return /^&\s/.test(launcher) || /[\s'()&$`;,{}%^!]/.test(launcher)
    })
    if (fallback) out.push(name)
  }
  return out
}

/**
 * Claude Code event hooks (`plur hook-inject --event <type>`) installed with a
 * timeout below `CLAUDE_INJECT_TIMEOUT_S`.
 */
export function staleEventHookTimeouts(config: Record<string, unknown>): Array<{ event: string; hookEvent: string; matcher?: string; timeout?: number }> {
  const out: Array<{ event: string; hookEvent: string; matcher?: string; timeout?: number }> = []
  if (hooksShapeProblem(config.hooks)) return out
  const hooks = (config.hooks ?? {}) as Record<string, Array<{ matcher?: string; hooks?: Array<{ command?: string; timeout?: number }> }>>
  for (const [hookEvent, entries] of Object.entries(hooks)) {
    if (!Array.isArray(entries)) continue
    for (const entry of entries) {
      for (const h of entry?.hooks ?? []) {
        const m = typeof h?.command === 'string' ? h.command.match(/\bhook-inject\s+--event\s+([a-z_]+)/) : null
        if (!m) continue
        if (typeof h.timeout === 'number' && h.timeout < CLAUDE_INJECT_TIMEOUT_S) {
          out.push({ event: m[1], hookEvent, ...(entry.matcher ? { matcher: entry.matcher } : {}), timeout: h.timeout })
        }
      }
    }
  }
  return out
}

export function hasStaleNpxHooks(config: Record<string, unknown>): boolean {
  if (hooksShapeProblem(config.hooks)) return false
  const hooks = (config.hooks ?? {}) as Record<string, Array<{ hooks?: Array<{ command?: unknown }> }>>
  for (const entries of Object.values(hooks)) {
    for (const entry of entries ?? []) {
      for (const h of entry.hooks ?? []) {
        if (typeof h.command === 'string' && h.command.includes('npx') && h.command.includes('@plur-ai/cli')) return true
      }
    }
  }
  return false
}

export function hasStaleNpxMcp(config: Record<string, unknown>): boolean {
  const servers = (config.mcpServers ?? {}) as Record<string, { command?: string; args?: string[] }>
  const plur = servers.plur
  if (!plur) return false
  if (plur.command && plur.command.includes('npx')) return true
  const argsBlob = (plur.args ?? []).join(' ')
  return argsBlob.includes('npx') && argsBlob.includes('@plur-ai/mcp')
}

export function validateShim(kind: 'hook' | 'mcp'): HookShimReport {
  const base = kind === 'mcp' ? 'plur-mcp' : 'plur-hook'
  const path = join(homedir(), '.plur', 'bin', platform() === 'win32' ? `${base}.cmd` : base)

  if (!existsSync(path)) {
    const suffix = kind === 'mcp' ? ' (requires @plur-ai/mcp installed alongside CLI)' : ''
    return { valid: false, shimPath: path, error: `shim not found — run \`plur init\` to create it${suffix}` }
  }

  const content = readFileSync(path, 'utf-8')
  const match = content.match(/"([^"]+index\.js)"/)
  if (!match) {
    return { valid: false, shimPath: path, error: 'shim has unexpected format' }
  }

  if (!existsSync(match[1])) {
    return { valid: false, shimPath: path, error: `entrypoint missing: ${match[1]} — run \`plur init\` to fix` }
  }

  return { valid: true, shimPath: path }
}

/** Is `path` a regular executable file? */
export function commandIsExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) return false
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

export function inspectConfigs(): ConfigFileReport[] {
  return knownConfigFiles().map((cf: ConfigFile) => {
    if (!cf.exists) {
      return {
        label: cf.label,
        path: cf.path,
        exists: false,
        hasPlurMcp: false,
        hasDatacoreMcp: false,
        hasPlurHooks: false,
      }
    }
    if (cf.kind === 'cursor-hooks') {
      const hooksConfig = readCursorHooksConfig(cf.path)
      const hooksProblem = flatHooksShapeProblem(hooksConfig.hooks)
      return {
        label: cf.label,
        path: cf.path,
        exists: true,
        hasPlurMcp: false,
        hasDatacoreMcp: false,
        hasPlurHooks: !hooksProblem && hasPlurCursorHooks(hooksConfig),
        ...(hooksProblem ? { hooksProblem } : {}),
      }
    }
    if (cf.kind === 'vibe-hooks' || cf.kind === 'vibe-toml') {
      const hooks = cf.kind === 'vibe-hooks'
      const wired = vibeWiring(cf.path, hooks ? 'hooks' : 'mcp_servers')
      return { label: cf.label, path: cf.path, exists: true, hasPlurMcp: !hooks && wired, hasDatacoreMcp: false, hasPlurHooks: hooks && wired }
    }
    if (cf.kind === 'agy-hooks') {
      const hooksConfig = readAgyHooksConfig(cf.path)
      return {
        label: cf.label,
        path: cf.path,
        exists: true,
        hasPlurMcp: false,
        hasDatacoreMcp: false,
        hasPlurHooks: hasPlurAgyHooks(hooksConfig),
      }
    }
    if (cf.kind === 'codex-hooks') {
      const hooksConfig = readCodexHooksConfig(cf.path)
      const hooksProblem = hooksShapeProblem(hooksConfig.hooks)
      return {
        label: cf.label,
        path: cf.path,
        exists: true,
        hasPlurMcp: false,
        hasDatacoreMcp: false,
        hasPlurHooks: !hooksProblem && hasPlurCodexHooks(hooksConfig),
        ...(hooksProblem ? { hooksProblem } : {}),
      }
    }
    if (cf.kind === 'codex-toml') {
      // Narrow match: a commented-out table or `[mcp_servers.plurality]` does not count.
      // A commented-out Codex plur table or look-alike (e.g. plurality) must not count as registered.
      let hasPlur = false
      try {
        const raw = readFileSync(cf.path, 'utf8')
        hasPlur = /^\s*\[mcp_servers\.plur\]\s*$/m.test(raw)
          || /^\s*\[mcp_servers\]/m.test(raw) && /^\s*plur\s*=/m.test(raw)
      } catch { /* unreadable — report as absent */ }
      return {
        label: cf.label,
        path: cf.path,
        exists: true,
        hasPlurMcp: hasPlur,
        hasDatacoreMcp: false,
        hasPlurHooks: false,
      }
    }
    const config = readConfig(cf.path)
    const hooksProblem = hooksShapeProblem(config.hooks)
    return {
      label: cf.label,
      path: cf.path,
      exists: true,
      hasPlurMcp: hasPlurMcp(config),
      hasDatacoreMcp: hasDatacoreMcp(config),
      hasPlurHooks: hasAnyPlurHook(config),
      ...(hooksProblem ? { hooksProblem } : {}),
    }
  })
}

/** Config files Claude Code reads hooks and settings from, never MCP servers. */
export function isClaudeSettingsFile(path: string): boolean {
  return path === claudeCodeGlobalSettingsPath() || path === join(process.cwd(), '.claude', 'settings.json')
}

function claudeProjectRoot(dir: string): string {
  let cur = dir
  for (;;) {
    if (existsSync(join(cur, '.git'))) return cur
    const parent = dirname(cur)
    if (parent === cur) return dir
    cur = parent
  }
}

function localScopePlur(config: Record<string, unknown>, cwd: string): Record<string, unknown> | null {
  const projects = config.projects
  if (!projects || typeof projects !== 'object') return null
  const keys = new Set<string>([claudeProjectRoot(cwd), cwd])
  try {
    const real = realpathSync(cwd)
    keys.add(claudeProjectRoot(real))
    keys.add(real)
  } catch { /* keep cwd */ }
  for (const key of keys) {
    const p = (projects as Record<string, unknown>)[key] as { mcpServers?: unknown } | undefined
    const servers = p?.mcpServers
    if (servers && typeof servers === 'object' && !Array.isArray(servers) && 'plur' in (servers as object)) {
      return { mcpServers: { plur: (servers as Record<string, unknown>).plur } }
    }
  }
  return null
}

function workspaceTrusted(projects: Record<string, { hasTrustDialogAccepted?: unknown } | undefined>, dir: string): boolean {
  for (let cur = resolve(dir); ; cur = dirname(cur)) {
    if (projects[cur]?.hasTrustDialogAccepted === true) return true
    if (dirname(cur) === cur) return false
  }
}

/**
 * Has the user approved the `plur` server of this project `.mcp.json` in Claude Code?
 * Checks ~/.claude.json project approval, workspace trust for global/local settings,
 * Never runs an unapproved project `.mcp.json` command: requires Claude Code
 * approval, git-untracked verification on `.claude/settings.local.json`, and
 * `disabledMcpjsonServers` always wins.
 */
export function projectMcpServerApproved(mcpJsonPath: string): boolean {
  type Approval = { enabledMcpjsonServers?: unknown; disabledMcpjsonServers?: unknown; enableAllProjectMcpServers?: unknown; hasTrustDialogAccepted?: unknown }
  const dir = dirname(mcpJsonPath)
  const projectsRaw = (readConfig(claudeCodeUserConfigPath()) as Record<string, unknown>).projects
  const projects = (projectsRaw && typeof projectsRaw === 'object' ? projectsRaw : {}) as Record<string, Approval | undefined>
  const p = projects[dir]
  const trusted = workspaceTrusted(projects, dir)
  const userSettings = (trusted ? readConfig(claudeCodeGlobalSettingsPath()) : {}) as Approval
  const localPath = join('.claude', 'settings.local.json')
  const local = (trusted && existsSync(join(dir, localPath)) && gitFileTracked(dir, localPath) === false ? readConfig(join(dir, localPath)) : {}) as Approval
  const sources = [p, userSettings, local]
  const lists = (key: 'enabledMcpjsonServers' | 'disabledMcpjsonServers') =>
    sources.some(src => Array.isArray(src?.[key]) && (src![key] as unknown[]).includes('plur'))
  if (lists('disabledMcpjsonServers')) return false
  return lists('enabledMcpjsonServers') || sources.some(src => src?.enableAllProjectMcpServers === true)
}

export function isHomeDir(dir: string): boolean {
  const canonical = (d: string) => { try { return realpathSync(d) } catch { return resolve(d) } }
  return canonical(dir) === canonical(homedir())
}

function projectMcpJson(cwd: string): string | null {
  let cur = cwd
  for (;;) {
    const p = join(cur, '.mcp.json')
    if (existsSync(p) && hasPlurMcp(readConfig(p))) return p
    const parent = dirname(cur)
    if (parent === cur) return null
    cur = parent
  }
}

export function claudeCodePlurEntry(cwd: string): { scope: 'local' | 'project' | 'user'; path: string; config: Record<string, unknown> } | null {
  const userPath = claudeCodeUserConfigPath()
  const user = readConfig(userPath)
  const local = localScopePlur(user, cwd)
  if (local) return { scope: 'local', path: userPath, config: local }
  const project = projectMcpJson(cwd)
  if (project) return { scope: 'project', path: project, config: readConfig(project) }
  if (hasPlurMcp(user)) return { scope: 'user', path: userPath, config: user }
  return null
}

export function inspectClaudeCodeMcp(cwd: string = process.cwd()): ClaudeCodeMcpReport {
  const userPath = claudeCodeUserConfigPath()
  const legacySettingsEntry = hasPlurMcp(readConfig(claudeCodeGlobalSettingsPath()))
  const found = claudeCodePlurEntry(cwd)
  if (found) return { registered: true, scope: found.scope, path: found.path, legacySettingsEntry }
  return {
    registered: false, scope: null, path: null, legacySettingsEntry,
    fix: legacySettingsEntry
      ? `run \`plur init\` — it moves the plur entry from ${claudeCodeGlobalSettingsPath()} (which Claude Code does not read for MCP servers) to ${userPath}`
      : `run \`plur init\` — it registers the plur MCP server in ${userPath}, where Claude Code reads it`,
  }
}

function opencodePluginLocallyResolvable(pkg: string): boolean {
  const req = createRequire(import.meta.url)
  for (const dir of [opencodeConfigDir(), homedir()]) {
    try {
      req.resolve(pkg, { paths: [dir] })
      return true
    } catch { /* try next root */ }
  }
  return false
}

/**
 * Bounded npm registry check for whether `pkg` is published. Returns 'unknown'
 * when offline or when the registry does not answer — never hangs.
 */
export async function checkOpencodePluginPublished(
  pkg: string = PLUR_OPENCODE_PLUGIN,
  timeoutMs = 3000,
): Promise<OpencodePluginLookup> {
  if (offlineByEnv()) return { state: 'unknown' }
  const r = await npmLatest(pkg, { timeoutMs })
  if (r.state === 'ok') return { state: 'published' }
  if (r.state === 'missing') return { state: 'not-published', registry: { host: r.registry, reason: r.reason } }
  return { state: 'unknown', registry: { host: r.registry, reason: r.reason } }
}

/**
 * Build the opencode leg of the report; when the registry lookup is skipped or
 * cannot answer, report `unknown` — never a false yes or no.
 */
export async function buildOpencodeReport(skipNetworkCheck: boolean): Promise<OpencodeReport | null> {
  const dirExists = existsSync(opencodeConfigDir())
  const configPath = opencodeConfigPath()
  const snapshot = readOpencodeConfig(configPath)

  if (!dirExists && !snapshot.exists) return null

  let pluginResolvable: OpencodeReport['pluginResolvable'] = 'not-declared'
  let resolvedVia: OpencodeReport['resolvedVia'] = null
  let registry: OpencodeReport['registry']

  if (snapshot.pluginDeclared) {
    if (opencodePluginLocallyResolvable(PLUR_OPENCODE_PLUGIN)) {
      pluginResolvable = 'yes'
      resolvedVia = 'local install'
    } else if (skipNetworkCheck) {
      pluginResolvable = 'unknown'
    } else {
      const lookup = await checkOpencodePluginPublished(PLUR_OPENCODE_PLUGIN)
      registry = lookup.registry
      if (lookup.state === 'published') {
        pluginResolvable = 'yes'
        resolvedVia = 'npm registry'
      } else if (lookup.state === 'not-published') {
        pluginResolvable = 'no'
      } else {
        pluginResolvable = 'unknown'
      }
    }
  }

  return {
    configPath,
    exists: snapshot.exists,
    ok: snapshot.ok,
    pluginDeclared: snapshot.pluginDeclared,
    pluginLoadVerified: false,
    ...(snapshot.pluginDisabled ? { pluginDisabled: true } : {}),
    ...(snapshot.mcpPlurDisabled ? { mcpPlurDisabled: true } : {}),
    ...(snapshot.pluginUpgrade ? { pluginUpgrade: snapshot.pluginUpgrade } : {}),
    mcpPlurDeclared: snapshot.mcpPlurDeclared,
    mcpPlurMissingPaths: snapshot.mcpPlurMissingPaths,
    pluginResolvable,
    resolvedVia,
    ...(registry ? { registry } : {}),
  }
}

export function hookHarnesses(configs: Array<{ label: string; hasPlurHooks: boolean }>): string[] {
  const names = configs.filter(c => c.hasPlurHooks).map(c => c.label.replace(/\s*\(.*$/, ''))
  return [...new Set(names)]
}

export function readyLine(harnesses: string[], unwired: string[] = []): string {
  if (!unwired.length) {
    if (harnesses.includes('Claude Code')) return '✓ Healthy. plur is ready to use in Claude Code.'
    const where = harnesses.length ? harnesses.join(', ') : 'no harness'
    return `✓ Healthy. plur is ready to use in ${where}. Claude Code has no plur hooks — run \`plur init\` to add them.`
  }
  const where = harnesses.length ? harnesses.join(', ') : 'no editor'
  const names = unwired.join(', ')
  const fixes = unwired.map(n => `\`plur init --${n.toLowerCase()}\``).join(', ')
  return `⚠ plur is ready to use in ${where}, but NOT in ${names}: it is installed and PLUR is not wired into it. Fix: run ${fixes}.`
}
