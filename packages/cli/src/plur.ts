import { CLI_VERSION } from './version.js'
import { plurRoot, Plur, commandFolderPolicy, commandFolders, folderMapProblem, resolveFolderPolicy, AGENT_ENV_MARKERS, agentEnvironmentMarker, ownerTerminalState, type LlmFunction, type ProjectConfig } from '@plur-ai/core'
import type { OutputOptions } from './output.js'

export interface GlobalFlags extends OutputOptions {
  path?: string
  fast?: boolean
}

/** Parse global flags from argv, return remaining positional args + flags. */
/**
 * Split `--flag=value` into `--flag` and `value` for every command at once
 * (parsers expect a separate value and would silently drop it). Only the first
 * `=` splits; positional arguments and the `--` separator pass through.
 */
export function expandEqualsFlags(argv: string[]): string[] {
  const out: string[] = []
  let seenSeparator = false
  for (const arg of argv) {
    if (arg === '--') { seenSeparator = true; out.push(arg); continue }
    const m = seenSeparator ? null : /^(--[A-Za-z][A-Za-z0-9-]*)=([\s\S]*)$/.exec(arg)
    if (m) { out.push(m[1], m[2]) } else { out.push(arg) }
  }
  return out
}

/** Long flags every command understands. */
const GLOBAL_NAMES = ['--json', '--quiet', '--fast', '--path', '--help', '--version']

/** Edit distance, for catching a near miss like `--pathh`. */
function editDistance(a: string, b: string): number {
  const rows = Array.from({ length: a.length + 1 }, (_, i) =>
    Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)))
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      rows[i][j] = a[i - 1] === b[j - 1]
        ? rows[i - 1][j - 1]
        : 1 + Math.min(rows[i - 1][j], rows[i][j - 1], rows[i - 1][j - 1])
    }
  }
  return rows[a.length][b.length]
}

export function parseGlobalFlags(rawArgv: string[]): {
  flags: GlobalFlags; args: string[]; error?: string
} {
  const argv = expandEqualsFlags(rawArgv)
  const flags: GlobalFlags = {}
  const args: string[] = []
  let error: string | undefined
  let i = 0
  while (i < argv.length) {
    const arg = argv[i]
    // `--` ends option parsing. Everything after it
    // is passed to the command verbatim, `--` included so the command can see
    // where values start: a statement such as "--path=/elsewhere …" must never
    // select — or create — a store, and "--json" after `--` is a value.
    if (arg === '--') { args.push(...argv.slice(i)); break }
    if (arg === '--json') { flags.json = true; i++ }
    else if (arg === '--quiet') { flags.quiet = true; i++ }
    else if (arg === '--fast') { flags.fast = true; i++ }
    else if (arg === '--path') {
      // A missing value must not leave --path unset, or the command would
      // silently run against the DEFAULT store instead of the one named.
      const value = argv[i + 1]
      if (value === undefined || /^--[A-Za-z]/.test(value)) {
        error = error ?? `--path needs a directory, but the next argument was ${value ?? '(nothing)'}.`
        i += 1
      } else if (flags.path !== undefined && flags.path !== value) {
        // security audit 2026-11-06: a later --path (maybe a flag value) must not override the first
        error = error ?? `--path was given twice with different directories (${flags.path} and ${value}); `
          + 'refusing to guess which store you meant.'
        i += 2
      } else { flags.path = value; i += 2 }
    }
    else {
      // A near miss on `--path` is caught for EVERY command, whether or not it
      // declares its own flags: a mistyped `--path` would pass through as a
      // positional argument and the command would run against the user's real
      // store. Every other global flag mistyped is merely ignored.
      //
      // ONLY `--path`, and only ONE edit. A wider net rejects legitimate
      // command flags (`--batch` and `--date` are two edits from `--path`).
      // This runs before the command is loaded and cannot consult what it
      // declares, so the distance must be tight enough that no declared flag
      // falls inside it; test/known-flags.test.ts sweeps every flag literal in
      // this package against this check.
      if (/^--[A-Za-z]/.test(arg) && !GLOBAL_NAMES.includes(arg) && editDistance(arg, '--path') <= 1) {
        error = error ?? `Unrecognised flag ${arg} — did you mean --path? `
          + 'Left as it is, this command would run against your default store rather than the one you named.'
      }
      args.push(arg); i++
    }
  }
  return { flags, args, error }
}

/**
 * The most recent Plur built in this process.
 *
 * The CLI entrypoint needs a handle on it to drain background index work
 * before exiting, and commands construct their own instance rather than
 * receiving one. Last-wins is the working assumption: a CLI process runs one
 * command, and the commands that build more than one build them against the
 * same store — `import` with `--store` routes through createPlur precisely
 * so this stays true.
 */
// On globalThis: the build gives the dispatcher and the commands a copy of
// this module each, and both must see the one instance.
const LAST = Symbol.for('@plur-ai/cli/last-instance')
const shared = globalThis as { [LAST]?: Plur }

/** The last Plur constructed in this process, or null if none was. */
export function getLastPlurInstance(): Plur | null {
  return shared[LAST] ?? null
}

/**
 * Create Plur instance from flags.
 * `readonly: true`: reads work, mutations throw `ReadonlyStoreError`, recall
 * skips activation refresh; pure queries pass it so they cannot mutate the store.
 * `autoDiscover: false` skips registering a `<cwd>/.plur` store in config.yaml;
 * the folder question passes it so asking changes nothing.
 */
/**
 * Who the CLI writes for (overhaul D2, audit S1). The pinning policy
 * (`pinning.agents`) restricts an agent, never the owner. A person at a
 * terminal is the owner. The CLI is an agent when:
 *   - it runs a `hook-*` command (an editor runs those inside an agent
 *     session — set by the entry point through {@link setCliActor});
 *   - `PLUR_ACTOR=agent` is set (a wrapper driving the CLI for an agent);
 *   - an agent environment is detected ({@link agentEnvironmentMarker}) —
 *     an agent's shell tool runs the CLI with its harness's variables;
 *   - stdin is not a terminal — an agent's shell tool, a pipe, a script.
 * `PLUR_ACTOR=owner` overrides the last two. An agent can set it too, so the
 * commands that grant pins or apply journalled changes under a restrictive
 * policy also need a confirmation typed at a terminal (lib/pin-confirm.ts).
 */
let cliActor: 'owner' | 'agent' = 'owner'
export function setCliActor(actor: 'owner' | 'agent'): void { cliActor = actor }

// The agent-harness variables and their detection live in core, with the
// owner check that also reads them (packages/core/src/owner-gate.ts).
export { AGENT_ENV_MARKERS, agentEnvironmentMarker }

export function resolveCliActor(env: NodeJS.ProcessEnv = process.env, stdinIsTTY: boolean = ownerTerminalState({ env }).stdin): 'owner' | 'agent' {
  if (env.PLUR_ACTOR === 'agent' || cliActor === 'agent') return 'agent'
  if (env.PLUR_ACTOR === 'owner') return 'owner'
  if (agentEnvironmentMarker(env)) return 'agent'
  return stdinIsTTY ? 'owner' : 'agent'
}

export function createPlur(flags: GlobalFlags, options?: { readonly?: boolean; autoDiscover?: boolean; extensionLlm?: LlmFunction }): Plur {
  const root = plurRoot(flags.path)
  // Every command is bound to the folder it runs in, so `plur learn`,
  // `recall`, `inject`, `capture`, `import` … obey a remote-only folder
  // exactly as the hooks and the MCP server do. Hooks re-bind to the folder
  // their payload names, failing closed (bindHookFolder).
  //
  // Only the commands that work in every folder get here where memory is off,
  // or with a folder map that cannot be read (lib/command-access.ts): they
  // run unbound, and register no store of that folder. A hook is bound
  // closed instead: it may have no folder in its payload to re-bind to.
  // Binding only looks: it never imports a legacy trust.yaml.
  let dirs: string[] = []
  let off = true
  try {
    dirs = commandFolders()
    off = folderMapProblem(root) !== null || dirs.some(d => resolveFolderPolicy(d, { root, readOnly: true }).mode === 'off')
  } catch { /* off: nothing of this folder is registered */ }
  const autoDiscover = off ? false : options?.autoDiscover
  const instance = shared[LAST] = new Plur({
    path: root,
    readonly: options?.readonly,
    actor: resolveCliActor(),
    configExtensions: true,
    ...(options?.extensionLlm ? { extensionLlm: options.extensionLlm } : {}),
    runtime: { name: 'plur-cli', version: CLI_VERSION },
    ...(autoDiscover !== undefined ? { autoDiscover } : {}),
  })
  try {
    const { dir, policy } = commandFolderPolicy(d => instance.resolveFolderPolicy(d, { readOnly: true }), dirs)
    const unreadable = policy.reason === 'malformed-map' || policy.reason === 'resolver-error'
    if (!unreadable || cliActor === 'agent') instance.bindFolderPolicy(dir, policy)
  } catch (err) {
    if (cliActor === 'agent') instance.bindFolderUnresolved(dirs[0] ?? '.', (err as Error)?.message ?? String(err))
  }
  return instance
}

/** Give extensions' observers a moment before a process that exits on its own terms ends. At once when none runs. */
export async function settleExtensions(maxMs = 1_000): Promise<void> {
  await getLastPlurInstance()?.extensionsSettled(maxMs)
}

// The trust command a notice tells the user to run is core's (project-remote.ts),
// built with core's one shell module; re-exported here for the CLI's callers.
export { trustCommand } from '@plur-ai/core'
