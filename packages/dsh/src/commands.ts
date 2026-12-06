/**
 * The `/plur` and `/plur-memory` human commands, dispatched without a model turn.
 * Host contract: `CommandDefinition` from `@deepseek-ai/dsh-commands` — the
 * executable field is **`handler`** and it returns a `CommandResult` union
 * discriminated on `kind`. Any other shape throws inside Cordis's child fiber,
 * so the command silently fails to register.
 * @module
 */
import type { Context } from '@deepseek-ai/cordis'
import type { CommandDefinition, CommandResult } from '@deepseek-ai/dsh-commands'
import type { Config } from './config.js'
import type { Counters } from './counters.js'
import type { SettingSources } from './settings.js'
import type { ViewerController } from './viewer.js'

/** The registry slice we use, structurally, so a host without it is fine. */
interface CommandRegistryLike {
  register?: (definition: CommandDefinition) => () => void
}

/** Where a setting came from, for `/plur`; nothing when it is the plugin config itself. */
const from = (source: string | undefined): string =>
  source === undefined || source === 'plugin config' ? '' : ` (from ${source})`

/** How the scope is described when it is derived rather than configured. */
const DERIVED_SCOPE = 'derived per workspace (.plur.yaml, else project:<dir>)'

/**
 * Register the commands.
 *
 * @param ctx - the Cordis context whose scope owns the registration.
 * @param deps - config, counters, and the viewer controller.
 * @returns a disposer for every command registered.
 */
export function registerCommands(
  ctx: Context,
  deps: { config: Config; counters: Counters; viewer?: ViewerController; sources?: SettingSources; firstTurn?: () => string; semanticSearchProblem?: () => Promise<string | null> },
): () => void {
  const commands = (ctx as { commands?: CommandRegistryLike }).commands
  if (typeof commands?.register !== 'function') return () => {}
  const register = commands.register.bind(commands)

  const definitions: CommandDefinition[] = [
    {
      name: 'plur',
      description: 'PLUR memory status and diagnostics.',
      handler: async (): Promise<CommandResult> => {
        const semantic = await deps.semanticSearchProblem?.()
        const snapshot = deps.counters.snapshot()
        return {
          kind: 'success',
          text: [
            // config.scope is unset in the default configuration, because the
            // scope is derived per workspace; describe that instead of
            // printing "undefined".
            `scope: ${deps.config.scope ?? DERIVED_SCOPE}${from(deps.sources?.scope)}`,
            ...(deps.config.path ? [`store: ${deps.config.path}${from(deps.sources?.path)}`] : []),
            `injection: ${deps.config.injectionMode}`,
            ...(deps.firstTurn ? [`first-turn: ${deps.firstTurn()}`] : []),
            `auto-learn: ${deps.config.autoLearn}`,
            ...(semantic ? [`search: ${semantic}`] : []),
            ...Object.entries(snapshot).map(([key, value]) => `${key}: ${value}`),
          ].join('\n'),
        }
      },
    },
  ]

  if (deps.config.viewerEnabled !== false) {
    definitions.push({
      name: 'plur-memory',
      description: 'Open the PLUR memory viewer in a browser.',
      handler: async (): Promise<CommandResult> => {
        if (!deps.viewer) {
          return { kind: 'error', text: 'The memory viewer is unavailable: PLUR is not installed.' }
        }
        try {
          const url = await deps.viewer.open()
          return { kind: 'success', text: `PLUR memory viewer: ${url}\n(local to this machine, read-only, shows every scope in the store)` }
        } catch (error: unknown) {
          // A viewer that cannot start reports why. It must settle as a result,
          // never throw: the host records a thrown handler as kind:'error' but
          // the user gets no reason.
          return {
            kind: 'error',
            text: `Could not start the memory viewer: ${error instanceof Error ? error.message : String(error)}`,
          }
        }
      },
    })
  }

  const disposers: Array<() => void> = []
  for (const definition of definitions) {
    // Registered one at a time so one bad definition cannot take out the rest.
    try {
      disposers.push(register(definition))
    } catch {
      // A host that rejects one command must not stop the others mounting.
    }
  }
  return () => { for (const dispose of disposers) { try { dispose() } catch { /* already gone */ } } }
}
