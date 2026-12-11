/**
 * The five model-facing tools.
 *
 * dsh bills every registered tool's schema on every request, so this set is
 * deliberately small — the competitor registers thirteen, and `@plur-ai/mcp`
 * exposes ~40 for users who want the full surface. These five are the ones that
 * earn their place next to injection: a targeted lookup beyond what was already
 * shown, and the write paths a model genuinely needs.
 *
 * @module
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Config } from './config.js'
import { readScope } from './scope.js'
import type { Counters } from './counters.js'
import { guard, writable, type WriteQueue } from './guard.js'
import type { MemoryFor, PlurClient } from './client.js'

/** Dependencies shared by every tool. */
export interface ToolDeps {
  config: Config
  counters: Counters
  /** The ONE shared write queue, so tool writes cannot interleave with auto-learn. */
  queue: WriteQueue
  /**
   * Resolves the scope for the CALLING session.
   *
   * Takes the agent because dsh's default profile is a multi-session server:
   * resolving a shared or default scope here would read one project's memories
   * into another project's session, or write them there.
   */
  resolveScope: (agent?: CallerAgent) => Promise<string>
  /** The folder map's answer for the calling session (security audit 2026-11-06). */
  memoryFor: MemoryFor
  /** Cached serve-mark renderer from the engine when available. */
  serveMarkText?: (engram: object) => Promise<string>
}

/** The slice of the calling agent scope resolution needs. */
export interface CallerAgent {
  readonly id?: string
  readonly session?: { readonly header?: { readonly cwd?: string } }
}

/** Canonical tool value: one text payload, kept lossless-JSON. */
interface TextValue extends Record<string, unknown> {
  text: string
}

type ToolRunner = (
  exec: unknown,
  fn: (plur: PlurClient | undefined) => Promise<string>,
  gated?: boolean,
) => Promise<TextValue>

const TEXT_OUTPUT = {
  schema: {
    type: 'object' as const,
    properties: { text: { type: 'string' as const } },
    required: ['text'],
    additionalProperties: false,
  },
  render: (_args: unknown, value: unknown) => [
    { type: 'text' as const, text: String((value as TextValue | null)?.text ?? '') },
  ],
}

/**
 * Core's words for a memory that is waiting for review or was replaced. Loaded
 * once lazily when no engine renderer was injected; a core too old to have them
 * adds nothing.
 */
let fallbackMarker: Promise<(engram: object) => string> | undefined
function cachedFallbackMarker(): Promise<(engram: object) => string> {
  return (fallbackMarker ??= import('@plur-ai/core')
    .then(mod => (mod as { serveMarkText?: (engram: object) => string }).serveMarkText ?? (() => ''))
    .catch(() => () => ''))
}

const UNAVAILABLE = 'PLUR is unavailable right now; continuing without memory.'

/** Read the calling agent off the registry-supplied execution context. */
function callerOf(exec: unknown): CallerAgent | undefined {
  return (exec as { agent?: CallerAgent } | null | undefined)?.agent
}

/** Create the guarded, folder-gated tool runner shared by all five tools. */
function createGuardedRunner(deps: ToolDeps): ToolRunner {
  const { config, counters, memoryFor } = deps
  /** Run a tool body under the never-throw guard and shape the canonical value. */
  const body: ToolRunner = async (exec, fn, gated = true): Promise<TextValue> => {
    const out = await guard(async () => {
      // security audit 2026-11-06: an `off` folder gets the reason, never a read or write; plur_status stays ungated.
      if (!gated) return fn(undefined)
      const memory = await memoryFor(callerOf(exec))
      return memory.off ? memory.message : fn(memory.plur)
    }, {
      timeoutMs: config.timeoutMs,
      onError: () => counters.bump('errors_swallowed'),
    })
    return { text: out ?? UNAVAILABLE }
  }
  return body
}

function buildRecallTool(deps: ToolDeps, body: ToolRunner) {
  const { config, resolveScope, serveMarkText } = deps
  return {
    name: 'plur_recall',
    description:
      'Search stored memory for engrams relevant to a query. The most relevant memories are already in your system prompt; use this for a targeted lookup beyond them.',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string', description: 'What to search memory for.' } },
      required: ['query'],
      additionalProperties: false,
    },
    output: TEXT_OUTPUT,
    execute: (args: unknown, exec: unknown) => body(exec, async (plur) => {
      const query = String((args as { query?: unknown } | null)?.query ?? '')
      const scope = await resolveScope(callerOf(exec))
      const results = (await plur?.recall?.(query, { ...readScope(scope, config.includeGlobal), limit: 10 })) ?? []
      if (results.length === 0) return 'No matching engrams.'
      if (serveMarkText) {
        const lines = await Promise.all(results.map(async r => `[${r.id}] ${r.statement}${await serveMarkText(r)}`))
        return lines.join('\n')
      }
      const mark = await cachedFallbackMarker()
      return results.map(r => `[${r.id}] ${r.statement}${mark(r)}`).join('\n')
    }),
  }
}

function buildLearnTool(deps: ToolDeps, body: ToolRunner) {
  const { counters, resolveScope, queue } = deps
  return {
    name: 'plur_learn',
    description:
      'Store a correction, preference, or durable fact so it is remembered in later sessions. Use when the user corrects you or states how they want things done.',
    parameters: {
      type: 'object',
      properties: {
        statement: { type: 'string', description: 'The assertion to remember.' },
        domain: { type: 'string', description: 'Optional dotted domain, e.g. software.deployment.' },
      },
      required: ['statement'],
      additionalProperties: false,
    },
    output: TEXT_OUTPUT,
    execute: (args: unknown, exec: unknown) => body(exec, async (plur) => {
      const input = args as { statement?: unknown; domain?: unknown } | null
      const statement = String(input?.statement ?? '').trim()
      if (!statement) return 'Nothing to store: statement was empty.'
      const scope = await resolveScope(callerOf(exec))
      // Distinguish a completed write from one swallowed by the write queue.
      const ok = await queue(async () => {
        if (!(await writable(plur, 'learn'))) return false
        await plur!.learn!(statement, {
          scope,
          domain: input?.domain === undefined ? undefined : String(input.domain),
        })
        return true
      })
      if (ok !== true) return 'Could not store that — the memory store did not accept the write.'
      counters.bump('learn_captured')
      return 'Stored.'
    }),
  }
}

function buildForgetTool(deps: ToolDeps, body: ToolRunner) {
  const { resolveScope, queue } = deps
  return {
    name: 'plur_forget',
    description:
      'Retire an engram that is wrong or out of date, by its ID. Memory you can correct is the point; do not leave a known-wrong memory in place.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The engram ID, e.g. ENG-2026-08-14-017.' },
        reason: { type: 'string', description: 'Why it is being retired.' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    output: TEXT_OUTPUT,
    execute: (args: unknown, exec: unknown) => body(exec, async (plur) => {
      const input = args as { id?: unknown; reason?: unknown } | null
      const id = String(input?.id ?? '').trim()
      if (!id) return 'Nothing to retire: id was empty.'
      const scope = await resolveScope(callerOf(exec))
      let refused: string | undefined
      const ok = await queue(async () => {
        if (!(await writable(plur, 'forget'))) return false
        // force: an explicit forget by the user, like `plur forget` and MCP plur_forget.
        try {
          await plur!.forget!(id, input?.reason === undefined ? undefined : String(input.reason), { scope, force: true })
        } catch (err) {
          if ((err as { code?: unknown })?.code !== 'memory-locked') throw err
          refused = (err as Error).message
          return false
        }
        return true
      })
      if (refused !== undefined) return refused
      return ok === true ? 'Retired.' : `Could not retire ${id} — the memory store did not accept the write.`
    }),
  }
}

function buildFeedbackTool(deps: ToolDeps, body: ToolRunner) {
  const { resolveScope, queue } = deps
  return {
    name: 'plur_feedback',
    description:
      'Rate whether a memory shown to you was useful. This trains what surfaces next time, so rate honestly when an injected memory helped or misled.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The engram ID being rated.' },
        signal: { type: 'string', enum: ['positive', 'negative'] },
      },
      required: ['id', 'signal'],
      additionalProperties: false,
    },
    output: TEXT_OUTPUT,
    execute: (args: unknown, exec: unknown) => body(exec, async (plur) => {
      const input = args as { id?: unknown; signal?: unknown } | null
      const id = String(input?.id ?? '').trim()
      if (!id) return 'Nothing to rate: id was empty.'
      const scope = await resolveScope(callerOf(exec))
      const ok = await queue(async () => {
        if (!(await writable(plur, 'feedback'))) return false
        await plur!.feedback!(id, input?.signal === 'negative' ? 'negative' : 'positive', scope)
        return true
      })
      return ok === true ? 'Recorded.' : `Could not record feedback on ${id}.`
    }),
  }
}

function buildStatusTool(deps: ToolDeps, body: ToolRunner) {
  const { config, counters, resolveScope } = deps
  return {
    name: 'plur_status',
    description:
      'Report memory-system health and this session\'s memory activity counters. Use when asked why something was or was not remembered.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: TEXT_OUTPUT,
    execute: (_args: unknown, exec: unknown) => body(exec, async () => {
      const scope = await resolveScope(callerOf(exec))
      const snapshot = counters.snapshot()
      return [
        `scope: ${scope}`,
        `injection: ${config.injectionMode}`,
        ...Object.entries(snapshot).map(([key, value]) => `${key}: ${value}`),
      ].join('\n')
    }, false),
  }
}

/**
 * Register the model-facing surface.
 *
 * @param ctx - the Cordis context whose scope owns these registrations.
 * @param deps - config, counters, the PLUR client, and scope resolution.
 * @returns one disposer per registered tool, in registration order.
 */
export function registerTools(ctx: Context, deps: ToolDeps): Array<() => void> {
  const body = createGuardedRunner(deps)
  const definitions = [
    buildRecallTool(deps, body),
    buildLearnTool(deps, body),
    buildForgetTool(deps, body),
    buildFeedbackTool(deps, body),
    buildStatusTool(deps, body),
  ]

  // Registration is guarded: a host that rejects a definition — a duplicate name
  // after a hot reload, a schema the registry stops accepting — must not abort
  // plugin mount and take the user's agent down at startup.
  return definitions.map(definition => {
    try {
      return ctx.tools.register(definition as never)
    } catch {
      deps.counters.bump('errors_swallowed')
      return () => {}
    }
  })
}
