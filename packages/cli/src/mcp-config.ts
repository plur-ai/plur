import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs'
import { credentialFileMode } from '@plur-ai/core'
import { CLI_VERSION } from './version.js'
import { olderOrEqual, plurNpxPin } from '@plur-ai/core'

export { plurNpxPin }
import { join, dirname } from 'path'
import { homedir, platform } from 'os'

/**
 * Shared logic for managing the `plur` MCP server registration in
 * Claude Code and Claude Desktop config files.
 *
 * Used by `plur init` (write) and `plur doctor` (read + verify).
 */

export interface McpServerEntry {
  command: string
  args: string[]
  env?: Record<string, string>
}

export interface ConfigFile {
  /** Human-readable label for `plur doctor` output. */
  label: string
  /** Absolute path to the config file. */
  path: string
  /** Whether this config exists on disk right now. */
  exists: boolean
  /**
   * - 'claude-code': mcpServers + hooks (nested {matcher, hooks:[]} shape).
   * - 'claude-desktop' / Cursor mcp.json: mcpServers only.
   * - 'cursor-hooks': Cursor's hooks.json, flat {event: [{command,...}]} shape.
   * - 'codex-hooks': ~/.codex/hooks.json — nested shape under top-level `hooks`; own parser.
   * - 'codex-toml': Codex config.toml — read-only; doctor only greps `[mcp_servers.plur]`.
   * - 'agy-hooks': Antigravity hooks.json; PLUR owns only the 'plur-memory' key.
   * - 'claude-user': ~/.claude.json — user (`mcpServers`) and local
   *   (`projects[folder].mcpServers`) MCP servers; no hooks.
   */
  kind: 'claude-code' | 'claude-desktop' | 'cursor-hooks' | 'codex-hooks' | 'codex-toml' | 'agy-hooks' | 'claude-user'
}

/** Locate the local MCP shim (`~/.plur/bin/plur-mcp[.cmd]`) installed by `plur init`, or null. */
export function findMcpShim(): string | null {
  const name = platform() === 'win32' ? 'plur-mcp.cmd' : 'plur-mcp'
  const path = join(homedir(), '.plur', 'bin', name)
  return existsSync(path) ? path : null
}

/** Return the `@plur-ai/mcp` JS entrypoint recorded in `plur-mcp.meta.json` if it still exists, else null. */
export function findMcpJsEntry(): string | null {
  const recorded = recordedMcpJsEntry()
  return recorded && existsSync(recorded) ? recorded : null
}

/** The entry path plur-mcp.meta.json records, whether or not it still exists. */
function recordedMcpJsEntry(): string | null {
  try {
    const meta = JSON.parse(readFileSync(join(homedir(), '.plur', 'bin', 'plur-mcp.meta.json'), 'utf8')) as { entrypoint?: unknown }
    if (typeof meta.entrypoint === 'string' && meta.entrypoint.length > 0) return meta.entrypoint
  } catch { /* no metadata — caller falls back */ }
  return null
}

/**
 * Build the `plur` MCP server entry: local shim on POSIX, `node.exe` + JS entrypoint on Windows
 * (never the `.cmd` shim), else pinned `npx` (`cmd.exe /c npx` on Windows, `/bin/sh -lc` on POSIX).
 */
export function buildMcpServerEntry(opts?: { env?: Record<string, string> }): McpServerEntry {
  if (platform() === 'win32') {
    // Windows never launches the `.cmd` shim directly (Node spawn EINVAL); use node.exe + JS entry.
    const entrypoint = findMcpJsEntry()
    if (entrypoint) {
      return { command: process.execPath, args: [entrypoint], ...(opts?.env ? { env: opts.env } : {}) }
    }
  } else {
    const shim = findMcpShim()
    if (shim) {
      return { command: shim, args: [], ...(opts?.env ? { env: opts.env } : {}) }
    }
  }
  // Pin this CLI's exact release version, never @latest (avoids npx cache races / rewritten signed binaries).
  const version = /^\d+\.\d+\.\d+([.-][0-9A-Za-z.]+)?$/.test(CLI_VERSION) ? CLI_VERSION : null
  if (version === null) {
    throw new Error(`plur: cannot pin the npx MCP entry to CLI version ${JSON.stringify(CLI_VERSION)} (not a release version)`)
  }
  const spec = `@plur-ai/mcp@${version}`
  if (platform() === 'win32') {
    return {
      command: 'cmd.exe',
      args: ['/c', 'npx', '-y', spec],
      ...(opts?.env ? { env: opts.env } : {}),
    }
  }
  return {
    command: '/bin/sh',
    args: ['-lc', `exec npx -y ${spec}`],
    ...(opts?.env ? { env: opts.env } : {}),
  }
}

/**
 * Locate the Claude Desktop config file for the current platform.
 */
export function claudeDesktopConfigPath(): string {
  const p = platform()
  if (p === 'darwin') {
    return join(homedir(), 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
  }
  if (p === 'win32') {
    const appData = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming')
    return join(appData, 'Claude', 'claude_desktop_config.json')
  }
  return join(homedir(), '.config', 'Claude', 'claude_desktop_config.json')
}

/**
 * Locate the Claude Code global settings.json file.
 */
export function claudeCodeGlobalSettingsPath(): string {
  return join(homedir(), '.claude', 'settings.json')
}

/** Claude Code's user config (`~/.claude.json`), where user- and project-scoped MCP servers live. */
export function claudeCodeUserConfigPath(): string {
  return join(homedir(), '.claude.json')
}

/** Locate the project-level Cursor MCP config file. */
export function cursorProjectMcpConfigPath(cwd: string = process.cwd()): string {
  return join(cwd, '.cursor', 'mcp.json')
}

/** Locate the project-level Cursor hooks config file. */
export function cursorProjectHooksConfigPath(cwd: string = process.cwd()): string {
  return join(cwd, '.cursor', 'hooks.json')
}

/** Locate Codex's home directory (`CODEX_HOME` or `~/.codex`). */
export function codexHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.CODEX_HOME || join(homedir(), '.codex')
}

/** Locate Codex's `hooks.json` (kept separate from hand-edited `config.toml`). */
export function codexHooksConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(codexHome(env), 'hooks.json')
}

/** Codex's main config file — read (not written) by `plur doctor` to check MCP registration. */
export function codexConfigTomlPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(codexHome(env), 'config.toml')
}

/** Antigravity CLI's global config directory (PLUR never writes to `~/.gemini/antigravity-cli`). */
export function agyConfigDir(): string {
  return join(homedir(), '.gemini', 'config')
}

/** Antigravity's global hooks config — a map of named hook sets. */
export function agyHooksConfigPath(): string {
  return join(agyConfigDir(), 'hooks.json')
}

/** Antigravity's global MCP config (`{ mcpServers: { ... } }`). */
export function agyMcpConfigPath(): string {
  return join(agyConfigDir(), 'mcp_config.json')
}

/** Locate the static PLUR rules file `plur init --cursor` writes once, at install time. */
export function cursorRulesPath(cwd: string = process.cwd()): string {
  return join(cwd, '.cursor', 'rules', 'plur-memory.mdc')
}

/** Per-session dynamic Cursor context rule (separate from `cursorRulesPath()` so hooks never clobber static rules). */
export function cursorContextRulePath(cwd: string = process.cwd()): string {
  return join(cwd, '.cursor', 'rules', 'plur-context.mdc')
}

/** Separate Cursor reminder rule file so nudges never overwrite recalled memory in `cursorContextRulePath()`. */
export function cursorReminderRulePath(cwd: string = process.cwd()): string {
  return join(cwd, '.cursor', 'rules', 'plur-reminder.mdc')
}

/** Keeps the two files above out of git in a folder `plur init --cursor` has not set up. */
export function cursorRulesIgnorePath(cwd: string = process.cwd()): string {
  return join(cwd, '.cursor', 'rules', '.gitignore')
}

/**
 * List all known config files (existing or not) so the doctor command
 * can report on each.
 */
export function knownConfigFiles(cwd: string = process.cwd()): ConfigFile[] {
  const projectSettings = join(cwd, '.claude', 'settings.json')
  const projectMcp = join(cwd, '.mcp.json')
  const globalSettings = claudeCodeGlobalSettingsPath()
  const userConfig = claudeCodeUserConfigPath()
  const desktop = claudeDesktopConfigPath()
  const cursorMcp = cursorProjectMcpConfigPath(cwd)
  const cursorHooks = cursorProjectHooksConfigPath(cwd)
  const codexHooks = codexHooksConfigPath()
  const codexToml = codexConfigTomlPath()
  const agyHooks = agyHooksConfigPath()
  const agyMcp = agyMcpConfigPath()

  return [
    { label: 'Claude Code (project)', path: projectSettings, exists: existsSync(projectSettings), kind: 'claude-code' },
    { label: 'Claude Code (.mcp.json)', path: projectMcp, exists: existsSync(projectMcp), kind: 'claude-desktop' },
    { label: 'Claude Code (global)', path: globalSettings, exists: existsSync(globalSettings), kind: 'claude-code' },
    { label: 'Claude Code (~/.claude.json)', path: userConfig, exists: existsSync(userConfig), kind: 'claude-user' },
    { label: 'Claude Desktop', path: desktop, exists: existsSync(desktop), kind: 'claude-desktop' },
    { label: 'Cursor (.cursor/mcp.json)', path: cursorMcp, exists: existsSync(cursorMcp), kind: 'claude-desktop' },
    { label: 'Cursor (.cursor/hooks.json)', path: cursorHooks, exists: existsSync(cursorHooks), kind: 'cursor-hooks' },
    { label: 'Codex (~/.codex/hooks.json)', path: codexHooks, exists: existsSync(codexHooks), kind: 'codex-hooks' },
    { label: 'Codex (~/.codex/config.toml)', path: codexToml, exists: existsSync(codexToml), kind: 'codex-toml' },
    { label: 'Antigravity (~/.gemini/config/hooks.json)', path: agyHooks, exists: existsSync(agyHooks), kind: 'agy-hooks' },
    { label: 'Antigravity (~/.gemini/config/mcp_config.json)', path: agyMcp, exists: existsSync(agyMcp), kind: 'claude-desktop' },
  ]
}

/** Read a JSON config file for read-only consumers (returns `{}` if missing or unparseable). */
export function readConfig(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {}
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return {}
  }
}

export interface ConfigReadResult {
  config: Record<string, unknown>
  /** false when the file EXISTS but is not a JSON object — merging into the coerced {} and writing back would destroy the user's other entries. */
  ok: boolean
}

/** Read a JSON config before modifying: missing → `ok: true`; existing non-object or invalid JSON is refused (`ok: false`), never overwritten. */
export function readConfigForWrite(path: string): ConfigReadResult {
  if (!existsSync(path)) return { config: {}, ok: true }
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'))
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { config: parsed as Record<string, unknown>, ok: true }
    }
  } catch { /* fall through to the refusal */ }
  return { config: {}, ok: false }
}

/**
 * Write a JSON config file, creating parent directories if needed.
 */
export function writeConfig(path: string, data: Record<string, unknown>): void {
  mkdirSync(dirname(path), { recursive: true })
  const text = JSON.stringify(data, null, 2) + '\n'
  writeFileSync(path, text, { mode: credentialFileMode(path, text) })
}

/**
 * Check whether the `plur` MCP server is registered in a config object.
 */
export function hasPlurMcp(config: Record<string, unknown>): boolean {
  const servers = (config.mcpServers ?? {}) as Record<string, unknown>
  return 'plur' in servers
}

/**
 * The `plur` MCP entry a config file actually declares, so doctor probes what the
 * user launches rather than `buildMcpServerEntry`'s recommended reconstruction.
 * Returns null when the entry has no `command` (nothing runnable to probe).
 */
export function readPlurMcpEntry(config: Record<string, unknown>): McpServerEntry | null {
  const servers = (config.mcpServers ?? {}) as Record<string, unknown>
  const entry = servers.plur as { command?: unknown; args?: unknown; env?: unknown } | undefined
  if (!entry || typeof entry.command !== 'string' || entry.command.length === 0) return null
  const args = Array.isArray(entry.args) ? entry.args.filter((a): a is string => typeof a === 'string') : []
  const env = entry.env && typeof entry.env === 'object'
    ? Object.fromEntries(
        Object.entries(entry.env as Record<string, unknown>)
          .filter(([, v]) => typeof v === 'string') as [string, string][],
      )
    : undefined
  return { command: entry.command, args, ...(env && Object.keys(env).length > 0 ? { env } : {}) }
}

/**
 * Detect a `datacore` MCP server entry — used by doctor to surface the
 * "plur ≠ datacore" collision warning.
 */
export function hasDatacoreMcp(config: Record<string, unknown>): boolean {
  const servers = (config.mcpServers ?? {}) as Record<string, unknown>
  return 'datacore' in servers
}

/**
 * Merge the `plur` MCP server entry into a config object. Idempotent.
 * Returns true if a change was made, false if `plur` was already present.
 */
export function mergePlurMcp(config: Record<string, unknown>, opts?: { env?: Record<string, string> }): boolean {
  const servers = (config.mcpServers ?? {}) as Record<string, McpServerEntry>
  if ('plur' in servers) return false
  servers.plur = buildMcpServerEntry(opts)
  config.mcpServers = servers
  return true
}

/** Upgrade or heal an existing PLUR-owned MCP entry (custom commands and newer pins are never touched). */
export function upgradePlurMcpEntry(config: Record<string, unknown>, opts?: { env?: Record<string, string> }): boolean {
  return healPlurMcpEntry(config, opts) !== null
}

/** Heal a PLUR-owned MCP entry (stale npx pin, Windows `.cmd` shim, or stale node.exe path), returning a status message or null. */
export function healPlurMcpEntry(config: Record<string, unknown>, opts?: { env?: Record<string, string> }): string | null {
  const servers = (config.mcpServers ?? {}) as Record<string, McpServerEntry | undefined>
  const existing = servers.plur
  if (!existing) return null
  const ownNodeEntry = isOwnWin32NodeEntry(existing)
  const npxPin = plurNpxPin(existing)
  const racey = npxPin === 'latest'
  const oldPin = npxPin !== null && npxPin !== 'latest' && olderOrEqual(npxPin, CLI_VERSION) ? npxPin : null
  const cmdShim = isOwnWin32CmdShimEntry(existing)
  if (!racey && !oldPin && !cmdShim && !ownNodeEntry) return null
  if (ownNodeEntry && !nodeEntryNeedsHealing(existing)) return null
  const effectiveOpts = opts ?? (existing.env ? { env: existing.env } : undefined)
  const recommended = buildMcpServerEntry(effectiveOpts)
  if (recommended.command === existing.command &&
      JSON.stringify(recommended.args) === JSON.stringify(existing.args ?? [])) return null
  // Field-level merge: update only launch fields and merge env so user-set keys are never lost.
  servers.plur = {
    ...existing,
    command: recommended.command,
    args: recommended.args,
    ...(recommended.env ? { env: { ...(existing.env ?? {}), ...recommended.env } } : {}),
  }
  config.mcpServers = servers as Record<string, unknown>
  if (racey) return 'upgraded stale npx entry'
  if (oldPin) {
    const newPin = plurNpxPin(recommended)
    return newPin !== null && newPin !== 'latest'
      ? `updated the npx pin ${oldPin} → ${newPin}`
      : `replaced the pinned npx entry (${oldPin}) with the installed MCP server`
  }
  const now = recommended.command.toLowerCase() === 'cmd.exe'
    ? 'the pinned cmd.exe /c npx fallback (@plur-ai/mcp\'s js entry could not be resolved)'
    : 'node.exe + @plur-ai/mcp'
  if (cmdShim) return `healed the old plur-mcp.cmd entry (current Node cannot start a .cmd); now ${now}`
  return `repaired the node.exe entry (the node binary or @plur-ai/mcp path it named was stale); now ${now}`
}

/** True only for PLUR's own Windows `~/.plur/bin/plur-mcp.cmd` entry (custom commands are never touched). */
export function isOwnWin32CmdShimEntry(entry: McpServerEntry): boolean {
  return isOwnWin32CmdShimCommand(entry.command ?? '') && (entry.args ?? []).length === 0
}

/** True when `command` targets PLUR's old Windows `plur-mcp.cmd` shim (used by `plur doctor`). */
export function isOwnWin32CmdShimCommand(command: string): boolean {
  if (platform() !== 'win32') return false
  return command.replace(/\\/g, '/').replace(/"/g, '').toLowerCase().endsWith('/.plur/bin/plur-mcp.cmd')
}

/** Windows paths compare without regard to slash style, quotes or case. */
export function sameWin32Path(a: string, b: string): boolean {
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/"/g, '').toLowerCase()
  return norm(a) === norm(b)
}

/** True only for PLUR's Windows `{ command: node, args: [<mcp js entry>] }` entry (user entries are never rewritten). */
export function isOwnWin32NodeEntry(entry: McpServerEntry): boolean {
  if (platform() !== 'win32') return false
  const args = entry.args ?? []
  if (typeof entry.command !== 'string' || args.length !== 1 || typeof args[0] !== 'string') return false
  const command = entry.command.replace(/\\/g, '/').replace(/"/g, '').toLowerCase()
  if (!/(^|\/)node(\.exe)?$/.test(command)) return false
  const script = args[0].replace(/\\/g, '/').replace(/"/g, '').toLowerCase()
  if (MCP_JS_ENTRY.test(script)) return true
  const recorded = recordedMcpJsEntry()
  return recorded !== null && sameWin32Path(recorded, args[0])
}

/** Return missing binary/script paths in a PLUR Windows node-form entry (empty if healthy or not ours). */
export function missingNodeEntryPaths(entry: McpServerEntry): string[] {
  if (!isOwnWin32NodeEntry(entry)) return []
  const paths = isPathResolvedCommand(entry.command) ? [entry.args[0]] : [entry.command, entry.args[0]]
  return paths.filter((p) => !existsSync(p))
}

/** True for bare PATH-resolved commands (`node`, `node.exe`); user-written, so init never pins or replaces them. */
export function isPathResolvedCommand(command: string): boolean {
  return !/[\\/]/.test(command)
}

/** True when PLUR's Windows node-form entry has missing or changed paths (working or PATH-resolved entries are never rewritten). */
function nodeEntryNeedsHealing(entry: McpServerEntry): boolean {
  if (isPathResolvedCommand(entry.command)) return false
  if (missingNodeEntryPaths(entry).length > 0) return true
  const resolvedNow = findMcpJsEntry()
  return resolvedNow !== null && !sameWin32Path(resolvedNow, entry.args[0])
}

/**
 * Does this entry launch PLUR's MCP server the way PLUR writes it, on any
 * platform: the `plur-mcp` shim of this home, a node binary on the installed
 * server's js entry, or an npx entry ({@link plurNpxPin})?
 */
export function isPlurLaunch(entry: { command?: unknown; args?: unknown }): boolean {
  if (typeof entry.command !== 'string') return false
  const args = Array.isArray(entry.args) ? entry.args : []
  if (args.some(a => typeof a !== 'string')) return false
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/"/g, '')
  const command = norm(entry.command)
  const shim = norm(join(homedir(), '.plur', 'bin', 'plur-mcp'))
  if (args.length === 0 && [shim, `${shim}.cmd`].includes(command)) return true
  if (args.length === 1 && /(^|\/)node(\.exe)?$/i.test(command)) {
    const script = norm(args[0] as string)
    const recorded = recordedMcpJsEntry()
    return MCP_JS_ENTRY.test(script) || (recorded !== null && norm(recorded) === script)
  }
  return plurNpxPin({ command: entry.command, args: args as string[] }) !== null
}

/**
 * Register or heal the `plur` MCP server entry in a standard
 * `{ mcpServers: { plur: ... } }` JSON file (Claude Desktop, Cursor, Antigravity).
 * Refuses unparseable/non-object files untouched.
 */
export function installJsonMcpServer(
  path: string,
  opts: {
    rerunCmd: string
    env?: Record<string, string>
    /** Env key/value pairs that must also be present on a pre-existing `plur` entry. */
    requiredEnv?: Record<string, string>
    /** Append ` in <path>` to non-error status messages. */
    includePathInStatus?: boolean
  },
): string {
  const { config, ok } = readConfigForWrite(path)
  if (!ok) {
    return `skipped — ${path} exists but is not valid JSON; writing would discard your other MCP servers. Fix it by hand, then re-run \`${opts.rerunCmd}\``
  }
  const suffix = opts.includePathInStatus ? ` in ${path}` : ''
  const entryOpts = opts.env ? { env: opts.env } : undefined
  if (!hasPlurMcp(config)) {
    mergePlurMcp(config, entryOpts)
    writeConfig(path, config)
    return `registered${suffix}`
  }
  const healed = healPlurMcpEntry(config, entryOpts)
  const servers = (config.mcpServers ?? {}) as Record<string, { env?: Record<string, string> }>
  const existing = servers.plur
  const missingEntries = Object.entries(opts.requiredEnv ?? {})
    .filter(([k, v]) => existing?.env?.[k] !== v)
  if (missingEntries.length > 0) {
    const patch = Object.fromEntries(missingEntries)
    servers.plur = { ...existing, env: { ...(existing?.env ?? {}), ...patch } }
    config.mcpServers = servers
    writeConfig(path, config)
    const desc = missingEntries.map(([k, v]) => `${k}=${v}`).join(', ')
    return healed
      ? `${healed} (and set ${desc})${suffix}`
      : `patched (added missing ${desc} to an existing entry)${suffix}`
  }
  if (healed) {
    writeConfig(path, config)
    return `${healed}${suffix}`
  }
  return `already registered${suffix}`
}

/** The MCP server's js entry as npm installs it: in @plur-ai/plur, or in the older @plur-ai/mcp. Forward slashes. */
export const MCP_JS_ENTRY = /\/@plur-ai\/(?:plur\/)?mcp\/dist\/index\.js$/i
