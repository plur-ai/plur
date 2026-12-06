import { spawnSync } from 'child_process'
import { shellArg } from '@plur-ai/core/shell'
import { cmdExeSpawn } from './command-spawn.js'

/** What a POSIX shell reads specially in an unquoted word. */
const SH_SPECIAL = /[\s'"`$&;|<>()\\*?[\]{}!#]/
/** What it still reads specially (or what ends the string) inside double quotes. */
const SH_SPECIAL_IN_DOUBLE_QUOTES = /["`$\\!]/

/**
 * A path as one word of a command that sh or bash runs. A path that
 * already ran keeps the form earlier versions wrote, bare or (with a space) in double
 * quotes, so re-running init does not rewrite a working hook and Codex does
 * not ask to trust it again. Any other path is single-quoted (#1483).
 */
export function shPath(path: string): string {
  if (!SH_SPECIAL.test(path)) return path
  if (!SH_SPECIAL.test(path.replace(/\s/g, ''))) return `"${path}"`
  return shellArg(path, 'linux', { shell: 'sh' }) ?? `'${path.replace(/'/g, `'\\''`)}'`
}

/**
 * The body of a POSIX launcher script: `node <entrypoint>` with the caller's
 * arguments, or `fallback` with them once the entry point is gone.
 */
export function posixLauncher(nodeBin: string, entrypoint: string, fallback?: string): string {
  const word = (p: string) => SH_SPECIAL_IN_DOUBLE_QUOTES.test(p) ? shPath(p) : `"${p}"`
  const orElse = fallback ? `[ -f ${word(entrypoint)} ] || exec ${fallback} "$@"\n` : ''
  return `#!/bin/sh\n${orElse}exec ${word(nodeBin)} ${word(entrypoint)} "$@"\n`
}

/**
 * The command prefix every PLUR hook entry starts with on darwin/linux,
 * given the shim path `plur init` installed. Windows uses
 * `windowsHookCommand` and `claudeHookSpec` instead.
 */
export function hookCommandPrefix(binPath: string): string {
  return shPath(binPath)
}

/** The editors whose hooks are a single command string. */
export type StringHookHost = 'codex' | 'cursor' | 'agy'

/** What cmd, PowerShell or Git Bash reads specially in an unquoted path. */
const WINDOWS_SPECIAL = /[\s'()&$`;,{}%^!]/

/**
 * Windows hook commands never rely on shell quoting: editors use different
 * shells (pwsh, PowerShell, `cmd /C` with escaped quotes) and a quoted path
 * breaks in some. Use the unquoted forward-slash shim path, or its 8.3 short
 * name if the path has whitespace or a character one of those shells reads
 * specially (a short name keeps `( ) ' & $`: `JOHN(W~1`, #1465). Without a
 * usable short name, fall back to `& "<path>"` for PowerShell editors and the
 * plain path for Antigravity; `fallback: true` marks it for `plur doctor`.
 */
export function windowsHookCommand(
  shimPath: string,
  host: StringHookHost,
  shortPath: (p: string) => string | null = resolveShortPath,
): { command: string; fallback: boolean } {
  const fwd = (p: string) => p.replace(/\\/g, '/')
  if (!WINDOWS_SPECIAL.test(shimPath)) return { command: fwd(shimPath), fallback: false }
  const short = shortPath(shimPath)
  if (short && !WINDOWS_SPECIAL.test(short)) return { command: fwd(short), fallback: false }
  if (host === 'agy') return { command: fwd(shimPath), fallback: true }
  // PowerShell expands `$` and backticks in double quotes, so such a path is single-quoted.
  const path = fwd(shimPath)
  return { command: /[$`]/.test(path) ? `& '${path.replace(/'/g, "''")}'` : `& "${path}"`, fallback: true }
}

/**
 * The Windows 8.3 short form of an existing path, from `cmd`'s `%~s`
 * modifier. Null when it cannot be had: not on Windows, `cmd.exe` missing,
 * or the command failed. The caller also treats a result that still
 * contains whitespace as unavailable (short names disabled on the volume).
 */
export function resolveShortPath(path: string): string | null {
  try {
    // Verbatim arguments: Node's own quoting would backslash-escape the inner
    // quotes, which cmd does not understand.
    const spec = cmdExeSpawn(`for %I in ("${path}") do @echo %~sI`)
    const r = spawnSync(spec.file, spec.args, {
      encoding: 'utf8', timeout: 5000, windowsVerbatimArguments: true, stdio: ['ignore', 'pipe', 'ignore'],
    })
    const out = r.status === 0 && typeof r.stdout === 'string' ? r.stdout.trim() : ''
    return out.length > 0 ? out : null
  } catch {
    return null
  }
}

/**
 * The first Claude Code release with exec-form hooks: anthropics/claude-code
 * CHANGELOG.md, 2.1.139 — "Added hook `args: string[]` field (exec form)
 * that spawns the command directly without a shell". An older Claude Code
 * ignores `args` and would run `node.exe` with no script.
 */
export const CLAUDE_EXEC_FORM_MIN = '2.1.139'

/** The `X.Y.Z` in `claude --version` output, or null. */
export function parseClaudeVersion(output: string): string | null {
  return /(\d+)\.(\d+)\.(\d+)/.exec(output)?.[0] ?? null
}

/**
 * Should Claude Code's hooks on Windows use the exec form? Yes when the
 * installed Claude Code is known to support it (>= CLAUDE_EXEC_FORM_MIN);
 * no when it is known to be older. When the version is unknown (`claude`
 * not on PATH at init time), the unquoted short-path string is preferred,
 * because it runs in every shell Claude Code may use (Git Bash or
 * PowerShell) and in any version; exec form is used only when that string
 * would itself be the fallback (no 8.3 short name).
 */
export function useClaudeExecForm(versionOutput: string | null, stringIsFallback: boolean): boolean {
  const version = versionOutput === null ? null : parseClaudeVersion(versionOutput)
  if (version === null) return stringIsFallback
  const [a, b, c] = version.split('.').map(Number)
  const [x, y, z] = CLAUDE_EXEC_FORM_MIN.split('.').map(Number)
  return a !== x ? a > x : b !== y ? b > y : c >= z
}

/**
 * `claude --version` output, or null when it cannot be had. On Windows the
 * `claude` on PATH may be an npm `.cmd` shim, which Node cannot spawn
 * directly, so it runs through `cmd.exe`.
 */
export function claudeVersionOutput(plat: NodeJS.Platform = process.platform): string | null {
  try {
    const spec = plat === 'win32' ? cmdExeSpawn('claude --version') : { file: 'claude', args: ['--version'], windowsVerbatimArguments: false }
    const r = spawnSync(spec.file, spec.args, { encoding: 'utf8', timeout: 10000, windowsVerbatimArguments: spec.windowsVerbatimArguments, stdio: ['ignore', 'pipe', 'ignore'] })
    return r.status === 0 && typeof r.stdout === 'string' && r.stdout.trim() ? r.stdout : null
  } catch {
    return null
  }
}

/** What `claudeHookSpec` needs to build a Claude Code hook. */
export interface ClaudeHookContext {
  plat: NodeJS.Platform
  /** The darwin/linux command prefix (quoted shim path, or the npx fallback). */
  shellCmd: string
  /** The node binary running init (`process.execPath`). */
  node: string
  /** The CLI's js entry, or null when it could not be resolved. */
  cliEntry: string | null
  /** Windows: use the exec form (default true); see useClaudeExecForm. */
  execForm?: boolean
  /** Windows, when `execForm` is false: the unquoted string prefix (windowsHookCommand). */
  stringCmd?: string
}

/**
 * The launch part of one Claude Code hook. darwin/linux: the shell string
 * `<shim> <subcommand> [args]`. Windows: the documented exec form (no shell;
 * `command` must be a real executable): `node.exe <CLI js entry> <subcommand>`,
 * or the npx fallback via `cmd.exe` without a js entry. With `execForm: false`
 * (old or unknown Claude Code) the unquoted short-path string instead.
 */
export function claudeHookSpec(ctx: ClaudeHookContext, sub: string, ...extra: string[]): { command: string; args?: string[] } {
  if (ctx.plat !== 'win32') return { command: [ctx.shellCmd, sub, ...extra].join(' ') }
  if (ctx.execForm === false && ctx.stringCmd) return { command: [ctx.stringCmd, sub, ...extra].join(' ') }
  if (ctx.cliEntry) return { command: ctx.node, args: [ctx.cliEntry, sub, ...extra] }
  return { command: 'cmd.exe', args: ['/c', ...ctx.shellCmd.split(/\s+/), sub, ...extra] }
}

export {
  isPlurHookSpec,
  isThisMachinesPlurHookSpec,
  recordedCliEntries,
  isPlurHookCommand,
  matchesPlurHookLauncher,
  MAX_HOOK_COMMAND_LENGTH,
  PLUR_SETTINGS_SUBCOMMANDS,
  RECORDED_ENTRIES_MAX,
  nextRecordedEntries,
} from '@plur-ai/gateway/harness'
