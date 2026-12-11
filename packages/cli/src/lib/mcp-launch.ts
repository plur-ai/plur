import { existsSync, readFileSync } from 'fs'
import { dirname, join, resolve } from 'path'
import { homedir, platform } from 'os'
import { olderOrEqual, parseSemver, plurNpxPin } from '@plur-ai/core'
import { CLI_VERSION } from '../version.js'

/**
 * Shared MCP server launch entry builders, path predicates, and launch
 * classification used across JSON (Claude / Cursor / Antigravity), Codex
 * (`config.toml`), and OpenCode (`opencode.json[c]`) config handlers.
 */

export interface McpServerEntry {
  command: string
  args: string[]
  env?: Record<string, string>
}

export interface McpLaunchCandidate {
  command?: unknown
  args?: unknown
  cwd?: string
  url?: unknown
}

export interface ClassifyMcpLaunchOptions {
  /** Normalize full paths to `npx[.cmd|.exe]` and `cmd[.exe]` before pin detection. */
  normalizeNpxWrapper?: boolean
  /** Inspect sibling `package.json` on node-form entries to detect older/newer installs. */
  checkNodePackageVersion?: boolean
  /** Match `plur-mcp.meta.json`'s recorded entrypoint in addition to `MCP_JS_ENTRY`. */
  matchRecordedEntry?: boolean
}

export type McpLaunchClassification =
  | {
      kind: 'npx'
      pin: string
      relation: 'latest' | 'older-or-equal' | 'newer'
      shape: 'npx-dash-y' | 'other'
    }
  | { kind: 'win32-cmd-shim' }
  | { kind: 'posix-shim' }
  | {
      kind: 'node-entry'
      script: string
      win32Owned: boolean
      relation: 'current' | 'upgrade' | 'newer'
    }
  | { kind: 'custom' }

/** The MCP server's js entry as npm installs it: in @plur-ai/plur, or in the older @plur-ai/mcp. Forward slashes. */
export const MCP_JS_ENTRY = /\/@plur-ai\/(?:plur\/)?mcp\/dist\/index\.js$/i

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
export function recordedMcpJsEntry(): string | null {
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

/** True for bare PATH-resolved commands (`node`, `node.exe`); user-written, so init never pins or replaces them. */
export function isPathResolvedCommand(command: string): boolean {
  return !/[\\/]/.test(command)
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

/** True when PLUR's Windows node-form entry has missing or changed paths (working or PATH-resolved entries are never rewritten). */
export function nodeEntryNeedsHealing(entry: McpServerEntry): boolean {
  if (isPathResolvedCommand(entry.command)) return false
  if (missingNodeEntryPaths(entry).length > 0) return true
  const resolvedNow = findMcpJsEntry()
  return resolvedNow !== null && !sameWin32Path(resolvedNow, entry.args[0])
}

/** Normalize full paths to `npx[.cmd|.exe]` or `cmd[.exe]` to their bare command names. */
export function normalizeNpxCommand(command: string): string {
  if (/(^|[/\\])npx(?:\.cmd|\.exe)?$/i.test(command)) return 'npx'
  if (/(^|[/\\])cmd(?:\.exe)?$/i.test(command)) return 'cmd.exe'
  return command
}

/** Compare an installed `@plur-ai/mcp` node entrypoint's sibling `package.json` against `cliVersion`. */
function nodePackageRelation(script: string, cwd: string | undefined, cliVersion: string): 'current' | 'upgrade' | 'newer' {
  // Read metadata, never execute the old server to decide whether to replace it.
  try {
    const js = resolve(cwd ?? process.cwd(), script)
    const pkg = JSON.parse(readFileSync(join(dirname(dirname(js)), 'package.json'), 'utf8')) as { name?: unknown; version?: unknown }
    if (pkg.name === '@plur-ai/mcp' && typeof pkg.version === 'string' && parseSemver(pkg.version)) {
      if (!olderOrEqual(pkg.version, cliVersion)) return 'newer'
      if (!olderOrEqual(cliVersion, pkg.version)) return 'upgrade'
    }
  } catch { /* missing/unreadable metadata: retain the existing path-repair rules */ }
  return 'current'
}

/**
 * Classify a configured `plur` MCP launch entry into one of PLUR's known launch
 * forms (pinned/racey `npx`, POSIX/Windows shim, node + JS entrypoint) or `custom`.
 */
export function classifyMcpLaunch(
  entry: McpLaunchCandidate,
  cliVersion: string = CLI_VERSION,
  opts: ClassifyMcpLaunchOptions = {},
): McpLaunchClassification {
  if (entry.url || typeof entry.command !== 'string') return { kind: 'custom' }
  const args = entry.args === undefined ? [] : entry.args
  if (!Array.isArray(args) || args.some(a => typeof a !== 'string')) return { kind: 'custom' }
  const stringArgs = args as string[]

  const npxCommand = opts.normalizeNpxWrapper ? normalizeNpxCommand(entry.command) : entry.command
  const pin = plurNpxPin({ command: npxCommand, args: stringArgs })
  if (pin !== null) {
    const relation = pin === 'latest'
      ? 'latest'
      : olderOrEqual(pin, cliVersion) ? 'older-or-equal' : 'newer'
    const shape = entry.command === 'npx' && stringArgs.length === 2
      && stringArgs[0] === '-y' && /^@plur-ai\/mcp(?:@|$)/.test(stringArgs[1])
      ? 'npx-dash-y'
      : 'other'
    return { kind: 'npx', pin, relation, shape }
  }

  if (stringArgs.length === 0) {
    if (isOwnWin32CmdShimCommand(entry.command)) return { kind: 'win32-cmd-shim' }
    const norm = entry.command.replace(/\\/g, '/').replace(/"/g, '')
    const shim = join(homedir(), '.plur', 'bin', 'plur-mcp').replace(/\\/g, '/')
    if (norm === shim) return { kind: 'posix-shim' }
  }

  if (stringArgs.length === 1) {
    const cleanCmd = entry.command.replace(/\\/g, '/').replace(/"/g, '')
    if (/(^|\/)node(?:\.exe)?$/i.test(cleanCmd)) {
      const script = stringArgs[0]
      const cleanScript = script.replace(/\\/g, '/').replace(/"/g, '')
      const recorded = opts.matchRecordedEntry !== false ? recordedMcpJsEntry() : null
      const matchesRecorded = recorded !== null && (
        platform() === 'win32'
          ? sameWin32Path(recorded, script)
          : recorded.replace(/\\/g, '/').replace(/"/g, '') === cleanScript
      )
      if (MCP_JS_ENTRY.test(cleanScript) || matchesRecorded) {
        const relation = opts.checkNodePackageVersion
          ? nodePackageRelation(script, entry.cwd, cliVersion)
          : 'current'
        return {
          kind: 'node-entry',
          script,
          win32Owned: platform() === 'win32',
          relation,
        }
      }
    }
  }

  return { kind: 'custom' }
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
  const shim = norm(join(homedir(), '.plur', 'bin', 'plur-mcp'))
  if (args.length === 0 && [shim, `${shim}.cmd`].includes(norm(entry.command))) return true
  return classifyMcpLaunch(entry).kind !== 'custom'
}
