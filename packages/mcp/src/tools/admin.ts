import { logger } from '@plur-ai/core'
import { FOLDER_SCOPE, SERVER_STATE, type ToolDefinition, type ToolProfile } from './types.js'
import { defineTool, type RegisteredToolDefinition } from './define.js'
import { validateToolArgs } from './validate.js'
import { activeToolProfile } from './session-state.js'
import { learnTools } from './learn.js'
import { recallTools } from './recall.js'
import { mutateTools } from './mutate.js'
import { sessionStartTool } from './session-start.js'
import { sessionEndTool } from './session-end.js'
import { sessionScopeTools } from './session-scope.js'
import { diagnosticsTools } from './diagnostics.js'
import { doctorTool, type ToolSurfaceDescription } from './doctor.js'
import { syncStoreTools } from './sync-stores.js'
import { packTools } from './packs.js'
import { episodesMetaTools } from './episodes-meta.js'

/**
 * Deprecated MCP tool name aliases retained for one minor release (0.26 -> removed in 0.27).
 * Maps legacy inverted names to their canonical noun-first `plur_<family>_<verb>` names.
 */
export const DEPRECATED_TOOL_ALIASES: Readonly<Record<string, string>> = {
  plur_meta_engrams: 'plur_meta_list',
  plur_extract_meta: 'plur_meta_extract',
  plur_validate_meta: 'plur_meta_validate',
  plur_suggest_scope: 'plur_scopes_suggest',
  plur_episode_to_engram: 'plur_episodes_promote',
}

/** Resolve a legacy MCP tool alias to its canonical name. */
export function resolveToolAlias(name: string): { canonical: string; deprecated: boolean } {
  if (Object.prototype.hasOwnProperty.call(DEPRECATED_TOOL_ALIASES, name)) {
    return { canonical: DEPRECATED_TOOL_ALIASES[name], deprecated: true }
  }
  return { canonical: name, deprecated: false }
}

/**
 * Tools that were removed, with what replaces them. A call to a removed name
 * (directly or through plur_admin) gets an answer that says exactly what to
 * call instead, never a bare "Unknown tool" (promise TOOL-1).
 */
export const REMOVED_TOOLS: Readonly<Record<string, { removedIn: string; use: string; how: string }>> = {
  plur_recall_hybrid: {
    removedIn: '0.25.0',
    use: 'plur_recall',
    how: 'same arguments; its mode defaults to hybrid',
  },
  plur_packs_discover: {
    removedIn: '0.25.1',
    use: 'plur_packs_install',
    how: 'install packs from a local directory path or https:// .tar.gz archive URL',
  },
}

/** The error answer for a call to a removed tool, or undefined when the name was never removed. */
export function removedToolAnswer(name: string): { error: string; success: false; replacement: string; hint: string } | undefined {
  // Own keys only: a name like "constructor" must not match Object's prototype.
  if (!Object.prototype.hasOwnProperty.call(REMOVED_TOOLS, name)) return undefined
  const r = REMOVED_TOOLS[name]
  return {
    error: `Tool "${name}" was removed in ${r.removedIn}.`,
    success: false,
    replacement: r.use,
    hint: `Call ${r.use} instead (${r.how}).`,
  }
}

function getAllToolDefinitions(): RegisteredToolDefinition[] {
  return [
    ...learnTools(),
    ...recallTools(),
    ...mutateTools(),
    ...episodesMetaTools(),
    ...packTools(),
    ...syncStoreTools(),
    ...diagnosticsTools(),
    doctorTool((args) => describeToolSurface(activeToolProfile(args))),
    sessionStartTool(),
    ...sessionScopeTools(),
    sessionEndTool(),
  ]
}

const REGISTERED_TOOLS: readonly RegisteredToolDefinition[] = getAllToolDefinitions()

// Cursor caps a workspace at ~40 MCP tools, so its profile exposes the day-to-day tools plus every
// `destructiveHint: true` tool; everything else goes through plur_admin (14 core tools + plur_admin = 15).
// Destructive tools are kept OUT of plur_admin's dispatch (enforced in the handler): its single static annotation
// cannot signal per-action risk to clients that gate confirmations on annotations. Every tool that retires,
// deletes or overwrites memory is destructive (forget, packs_uninstall, tensions_purge, tensions resolve,
// validate_meta, report_failure); plur_rescope (leaves a copy) and plur_learn_batch (never overwrites) are not.
// Derived from the single tool registry so server.ts and plur://guide never drift.
export const CURSOR_CORE_TOOL_NAMES: ReadonlySet<string> = new Set(
  REGISTERED_TOOLS.filter(t => t.cursorCore).map(t => t.name),
)

export const REGISTERED_FOLDER_GATED_TOOLS: ReadonlySet<string> = new Set(
  REGISTERED_TOOLS.filter(t => t.folderGated).map(t => t.name),
)

export const REGISTERED_ADMIN_UNGATED_TOOLS: ReadonlySet<string> = new Set(
  REGISTERED_TOOLS.filter(t => t.adminUngated).map(t => t.name),
)

/**
 * One line of a tool's description, for plur_admin's `help` action.
 * Cuts at the first newline, then backs off to a sentence boundary when the
 * line runs long — the full detail stays on the tool definition itself.
 */
function summarizeToolDescription(description: string): string {
  const line = description.split('\n', 1)[0].trim()
  if (line.length <= 200) return line
  const cut = line.lastIndexOf('. ', 200)
  return cut > 40 ? line.slice(0, cut + 1) : `${line.slice(0, 199)}…`
}

/**
 * plur_admin's action inventory clause, grouped by name family. GENERATED from the dispatcher's action list, never
 * hand-maintained (it is the only place a tools/list reader learns the surface). If too long it degrades to family
 * names + counts pointing at `help` — a truncated list would read as complete.
 */
function describeActionInventory(actions: string[]): string {
  const families = new Map<string, string[]>()
  for (const name of actions) {
    const family = name.replace(/^plur_/, '').split('_', 1)[0]
    families.set(family, [...(families.get(family) ?? []), name])
  }
  const sorted = [...families.entries()].sort((a, b) => a[0].localeCompare(b[0]))
  const grouped: string[] = []
  const misc: string[] = []
  for (const [family, members] of sorted) {
    if (members.length > 1) grouped.push(`${family}: ${members.join(', ')}`)
    else misc.push(members[0])
  }
  if (misc.length > 0) grouped.push(`other: ${misc.join(', ')}`)
  const full = `Actions, grouped — ${grouped.join(' · ')}.`
  if (full.length <= 1500) return full
  const counted = sorted.map(([family, members]) => `${family} (${members.length})`).join(', ')
  return `${actions.length} actions in groups ${counted} — the full list is in { action: "help" }.`
}

interface AdminDispatchArgs {
  action: string
  args?: Record<string, unknown>
  [FOLDER_SCOPE]?: unknown
  [SERVER_STATE]?: unknown
}

const ADMIN_INPUT_SCHEMA = {
  type: 'object' as const,
  properties: {
    action: { type: 'string', description: 'Which underlying plur_* tool to invoke, or "help" to list every action with its description and argument schema' },
    args: { type: 'object', description: "Arguments for the chosen action, matching that tool's normal input schema", additionalProperties: true },
  },
  required: ['action'],
}

function buildAdminDispatchTool(all: readonly ToolDefinition[]): ToolDefinition {
  const byName = new Map(all.map(t => [t.name, t] as const))
  const adminActions = all.map(t => t.name).filter(n => !CURSOR_CORE_TOOL_NAMES.has(n)).sort()
  const exampleAction = adminActions.includes('plur_packs_list') ? 'plur_packs_list' : adminActions[0]
  const exampleArgs = '{}'

  return defineTool<AdminDispatchArgs>({
    name: 'plur_admin',
    adminUngated: true,
    cursorCore: false,
    description:
      `Gateway to the ${adminActions.length} PLUR operations that are not top-level tools under the ` +
      "current profile (collapsed into one dispatch tool so Cursor's ~40-tool-per-workspace limit is " +
      'not exhausted by PLUR alone). A plur_* name missing from tools/list means it moved HERE — not ' +
      'that the MCP is unavailable. Calling convention: { action: "<tool name>", args: { ...that ' +
      "tool's normal arguments } } — same arguments, same validation, same result as a direct call. " +
      `Example: { action: "${exampleAction}", args: ${exampleArgs} }. Send { action: "help" } for ` +
      `every action's one-line description and argument schema. ${describeActionInventory(adminActions)}`,
    annotations: { title: 'Admin dispatch', readOnlyHint: false },
    inputSchema: ADMIN_INPUT_SCHEMA,
    handler: async (args, plur) => {
      const action = args.action
      if (action === 'help') {
        return {
          calling_convention:
            'plur_admin { action: "<tool name>", args: { ... } } — same arguments, same validation, ' +
            'same result as calling that tool directly. A tools/list miss on one of these names means ' +
            'it is consolidated here, NOT that the MCP is unavailable.',
          actions: adminActions.map(name => {
            const t = byName.get(name)!
            return { action: name, description: summarizeToolDescription(t.description), args_schema: t.inputSchema }
          }),
          standalone_tools: all.map(t => t.name).filter(n => CURSOR_CORE_TOOL_NAMES.has(n)).sort(),
          standalone_note:
            'standalone_tools are exposed as top-level tools in every profile — call them directly, ' +
            'never through plur_admin (destructive ones are refused here so their risk annotations ' +
            'stay visible to your client).',
        }
      }
      const direct = byName.get(action)
      const alias = direct ? null : resolveToolAlias(action)
      const target = direct ?? (alias?.deprecated ? byName.get(alias.canonical) : undefined)
      if (!target) {
        const removed = removedToolAnswer(action)
        if (removed) return { ...removed, _isError: true }
        return { error: `Unknown action "${action}". Valid actions: help, ${adminActions.join(', ')}`, success: false, _isError: true }
      }
      if (alias?.deprecated) {
        logger.warning(`[plur:deprecated] MCP tool "${action}" was renamed to "${alias.canonical}" in 0.26 and will be removed in 0.27.`)
      }
      // Destructive tools are never dispatched through plur_admin; call them directly with their own annotations.
      if (target.annotations?.destructiveHint === true) {
        return {
          error: `"${action}" is a destructive operation and cannot be dispatched via plur_admin — call the ${action} tool directly (it is exposed in every profile) so your client sees its destructiveHint annotation.`,
          success: false,
          _isError: true,
        }
      }
      const innerArgs = args.args ?? {}
      const validated = validateToolArgs(target, innerArgs)
      if (!validated.ok) {
        const inner = String(validated.errorPayload.error)
        return { ...validated.errorPayload, error: inner.startsWith(`${action}:`) ? inner : `${action}: ${inner}` }
      }
      try {
        const data: Record<PropertyKey, unknown> = { ...validated.data }
        if (args[FOLDER_SCOPE] !== undefined) data[FOLDER_SCOPE] = args[FOLDER_SCOPE]
        if (args[SERVER_STATE] !== undefined) data[SERVER_STATE] = args[SERVER_STATE]
        return await target.handler(data as Record<string, unknown>, plur)
      } catch (err: unknown) {
        const message = (err as Error)?.message ?? String(err)
        throw new Error(message.startsWith(`${action}:`) ? message : `${action}: ${message}`)
      }
    },
  })
}

/**
 * The tool surface as the client actually sees it: always matches what tools/list exposes for the active profile.
 */
export function describeToolSurface(profile: ToolProfile = activeToolProfile()): ToolSurfaceDescription {
  const all = REGISTERED_TOOLS
  const exposed = getToolDefinitions(profile)
  const standalone = exposed.map(t => t.name).sort()
  const admin_actions = profile === 'full'
    ? []
    : all.map(t => t.name).filter(n => !CURSOR_CORE_TOOL_NAMES.has(n)).sort()
  return {
    profile,
    standalone,
    admin_actions,
    note: admin_actions.length === 0
      ? 'All tools are exposed directly under this profile.'
      : `Only the ${standalone.length} tools in "standalone" are callable by name. Everything in "admin_actions" is reachable as plur_admin { action: "<name>", args: {...} } — same arguments, same validation, same result. A name-lookup miss on one of those means it moved, NOT that the MCP is unavailable. Call plur_admin { action: "help" } for each action's description and argument schema. Set PLUR_TOOL_PROFILE=full to expose all tools directly.`,
  }
}

const LEAN_TOOLS: readonly ToolDefinition[] = [
  ...REGISTERED_TOOLS.filter(t => CURSOR_CORE_TOOL_NAMES.has(t.name)),
  buildAdminDispatchTool(REGISTERED_TOOLS),
]

/** A caller's own copy: what it changes in a description, a schema or the annotations stays with that caller. */
function ownCopy(tool: ToolDefinition): ToolDefinition {
  return {
    ...tool,
    inputSchema: structuredClone(tool.inputSchema),
    ...(tool.annotations ? { annotations: { ...tool.annotations } } : {}),
  }
}

export function getToolDefinitions(profile: ToolProfile = 'lean'): ToolDefinition[] {
  if (profile === 'full') return REGISTERED_TOOLS.map(ownCopy)
  // 'lean' and 'cursor' are identical: 14 core tools + plur_admin dispatch (15 exposed)
  return LEAN_TOOLS.map(ownCopy)
}
