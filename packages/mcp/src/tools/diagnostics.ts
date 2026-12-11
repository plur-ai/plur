import {
  PLUR_PACKAGE,
  checkForUpdate, describeHeldClaims, dropProfileOf,
  formatUpdateCheckFailure, generateProfile, getCachedUpdateCheck,
  getProfileForInjection, historyQuotes, listHistoryMonths,
  loadProfileCache, minorVersionsBehind, readHistory, renderProvenanceSummary,
  selectModelForOperation, semanticSearchProblem, summariseProvenance,
  updateCheckOffline, withoutForgottenText,
  type HistoryEvent, type Receipt,
} from '@plur-ai/core'
import { VERSION } from '../version.js'
import { defineTool, type RegisteredToolDefinition } from './define.js'
import { HINTS_INPUT, llmEndpointProps } from './schemas.js'
import {
  _memoryOff, _resolveInjectionSession, activeToolProfile, mcpCanary,
} from './session-state.js'
import {
  folderMapStatus, hintsOf, makeAgentLlm, redactStoreErrors,
  refuseLocalFileInRemoteOnly,
} from './shared-helpers.js'

interface StatusArgs {
  domain?: string
  created_after?: string
  check_updates?: boolean
}

interface ProvenanceArgs {
  id?: string
  search?: string
  format?: string
}

interface ExtensionArgs {
  name?: string
  operation?: string
  args?: Record<string, unknown>
  session_id?: string
  hints?: Record<string, unknown>
}

interface ReceiptArgs {
  days?: number
  session_id?: string
}

interface HistoryArgs {
  engram_id?: string
  limit?: number
}

interface ProfileArgs {
  scope?: string
  llm_base_url?: string
  llm_api_key?: string
  llm_model?: string
  force_regenerate?: boolean
}

/**
 * One-line, honest framing of a Receipt for the calling agent — carries the
 * same guardrail the CLI renders, so an agent never presents the coverage-style
 * activation_rate as an effectiveness score.
 */
function receiptSummary(r: Receipt): string {
  if (r.coverage.source === 'none') {
    return r.window.windowed
      ? `No retrievals recorded in the last ${r.window.requested_days} days.`
      : 'No retrieval history yet — logging begins once memory is used.'
  }
  const since = r.window.windowed
    ? `the last ${r.window.requested_days} days`
    : `${r.coverage.complete_from}`
  const pct = Math.round(r.retrieved.activation_rate * 100)
  return (
    `Since ${since}, ${r.retrieved.taught_pairs} times a memory the user taught was ` +
    `retrieved into context (across ${r.retrieved.retrievals} retrievals in ` +
    `${r.window.sessions} sessions; ${r.retrieved.engrams} distinct engrams). ` +
    `Activation ${pct}% is store COVERAGE over the logging window, not a quality ` +
    `score — it is expected to be low and to fall as more engrams are added.`
  )
}

const DIAGNOSTICS_TOOLS: RegisteredToolDefinition[] = [
  defineTool<StatusArgs>({
    name: 'plur_status',
    adminUngated: true,
    cursorCore: true,
    description: 'Use this for a quick snapshot of the store as it is now (version, engram, episode and pack counts, storage root) — not plur_doctor, which diagnoses why something is broken, and not plur_receipt, which counts what memory retrieved for you over time. Returns system health — running version, engram count, episode count, pack count, storage root. Optionally filter engram counts by domain prefix and/or creation date.',
    annotations: { title: 'Status', readOnlyHint: true, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        domain: { type: 'string', description: 'Only count engrams whose domain starts with this prefix (e.g. "meridian")' },
        created_after: { type: 'string', description: 'ISO-8601 date (YYYY-MM-DD). Only count engrams learned on or after this date.' },
        check_updates: { type: 'boolean', description: 'If true, ask npm (through the user\'s npm registry settings) whether a newer PLUR is published and report it as update_available. When the registry cannot be reached, update_check names it and why, and no update is advertised. PLUR also checks once at start; if that check could not connect, PLUR is offline and this answers from the earlier result (update_check: "offline") without a new request.' },
      },
    },
    handler: async (args, plur) => {
      const status = await plur.status({
        domain: args.domain,
        created_after: args.created_after,
      })
      const not_checked = _memoryOff(args)
      const check_updates = args.check_updates === true && !not_checked
      if (check_updates) await checkForUpdate(PLUR_PACKAGE, VERSION)
      const versionCheck = not_checked ? null : getCachedUpdateCheck(PLUR_PACKAGE)
      const update_offline = check_updates && updateCheckOffline()
      const tool_profile = activeToolProfile(args)
      return {
        version: VERSION,
        tool_profile,
        ...(tool_profile !== 'full' ? {
          tool_surface_note:
            `Tool profile "${tool_profile}": most plur_* operations are not top-level tools — call them ` +
            'as plur_admin { action: "<name>", args: {...} }; send { action: "help" } for the list. ' +
            'A name-lookup miss means a tool moved there, not that the MCP is down.',
        } : {}),
        engram_count: status.engram_count,
        remote_cached_engram_count: status.remote_cached_engram_count,
        episode_count: status.episode_count,
        pack_count: status.pack_count,
        storage_root: status.storage_root,
        ...(semanticSearchProblem() ? { semantic_search: semanticSearchProblem() } : {}),
        locked_count: status.locked_count,
        tension_count: status.tension_count,
        versioned_engram_count: status.versioned_engram_count ?? 0,
        outbox_count: status.outbox_count ?? 0,
        outbox_needs_action: status.outbox_needs_action ?? 0,
        ...(status.outbox_attention ? { outbox_attention: status.outbox_attention } : {}),
        ...(status.held_server_claims ? { held_server_claims: describeHeldClaims(status.held_server_claims) } : {}),
        history_events: status.history_events ?? {
          co_injection: 0,
          injection_outcome: 0,
          outcome_positive: 0,
          outcome_negative: 0,
        },
        ...(status.upkeep ? { schema: status.upkeep.schema } : {}),
        ...(status.upkeep && Object.keys(status.upkeep.leftovers).length > 0 ? { leftover_files: status.upkeep.leftovers } : {}),
        ...(status.upkeep?.config.issues.length ? { config_issues: status.upkeep.config.issues } : {}),
        ...(status.index_error ? { index_error: status.index_error } : {}),
        ...(status.store_errors ? { store_errors: redactStoreErrors(status.store_errors) } : {}),
        ...(status.spread_drops ? { spread_drops: status.spread_drops } : {}),
        ...(versionCheck?.updateAvailable && versionCheck.latest ? {
          update_available: {
            current: versionCheck.current,
            latest: versionCheck.latest,
            behind: minorVersionsBehind(versionCheck.current, versionCheck.latest),
          },
        } : {}),
        ...(update_offline ? {
          update_check: `offline: ${formatUpdateCheckFailure(versionCheck) ?? 'the update check could not connect earlier in this process.'} PLUR makes no further network attempt in this process. Restart PLUR once the registry can be reached to check again.`,
        } : versionCheck?.failure ? {
          update_check: formatUpdateCheckFailure(versionCheck),
        } : {}),
        ...(not_checked && args.check_updates === true ? { update_check: `not checked: ${not_checked}` } : {}),
        capabilities: await mcpCanary.status(),
        ...folderMapStatus(plur.storageRoot),
      }
    },
  }),

  defineTool<ProvenanceArgs>({
    name: 'plur_provenance',
    folderGated: true,
    cursorCore: false,
    description:
      'Where a memory came from: who asserted it, whether a person stated it or a model worked it out, when, what it came from, and whether you may reuse it. ' +
      'Read-only. Accepts an engram id or a search term — nobody remembers ids. ' +
      'IMPORTANT when relaying to the user: report the `not_recorded` list as prominently as the rest. ' +
      'A memory written before provenance was captured genuinely cannot say who asserted it, and presenting the record as complete would make it look more authoritative than it is. ' +
      'Nothing here is guessed. Prefer relaying `summary`; ask for format "record" only when a machine-readable document is actually needed. ' +
      'NOT plur_receipt: this describes the origin of ONE memory; plur_receipt counts how the whole store is being used.',
    annotations: { title: 'Where a memory came from', readOnlyHint: true, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Exact engram id, e.g. ENG-2026-08-21-086' },
        search: { type: 'string', description: 'Find the engram by what it says, if you do not know its id' },
        format: {
          type: 'string',
          enum: ['summary', 'record'],
          description: 'summary (default) is prose a person can read. record is the JSON-LD document, for machines.',
        },
      },
    },
    handler: async (args, plur) => {
      let id = args.id
      let matchedStatement: string | undefined
      let matchCount = 0
      const ellipsise = (t: string, n: number) => {
        const chars = Array.from(t)
        return chars.length > n ? `${chars.slice(0, n).join('')}…` : t
      }
      let alternatives: Array<{ id: string; statement: string }> = []

      if (!id && typeof args.search === 'string' && args.search.length) {
        const LIST = 3
        const matches = await plur.recall(args.search, { limit: 25, remote: false, include_replaced: true })
        if (!matches.length) {
          return {
            found: false,
            message: `Nothing matched "${ellipsise(args.search, 200)}". Try different words, or pass an exact id.`,
          }
        }
        id = matches[0].id
        matchedStatement = matches[0].statement
        matchCount = matches.length
        alternatives = matches.slice(1, LIST).map((m: { id: string; statement: string }) =>
          ({ id: m.id, statement: ellipsise(m.statement, 80) }))
      }

      if (!id) {
        return { found: false, message: 'Pass either an engram id or a search term.' }
      }

      const record = await plur.provenanceFor(id, { mode: 'portable' })
      if (!record) {
        const held = (await plur.quarantinedEngrams()).find(q => q.id === id)
        return {
          found: false,
          message: held
            ? `${id} is quarantined: its record in ${held.file} is not valid (${held.reason}). It is kept in the file and not read.`
            : `No engram with id ${ellipsise(id, 200)}.`,
        }
      }

      // An unknown format is always refused rather than falling through to prose.
      if (args.format !== undefined && args.format !== 'summary' && args.format !== 'record') {
        return {
          found: false,
          message: `Unknown format "${String(args.format)}". Use "summary" for prose or "record" for the JSON-LD document.`,
        }
      }

      const summary = summariseProvenance(record as Record<string, unknown>)

      if (args.format === 'record') {
        return {
          found: true,
          engram_id: id,
          record,
          ...summary.fields,
          not_recorded: summary.missing,
          complete: summary.complete,
        }
      }

      return {
        found: true,
        engram_id: id,
        ...(matchedStatement ? { matched: matchedStatement.slice(0, 200) } : {}),
        summary: renderProvenanceSummary(summary),
        ...summary.fields,
        not_recorded: summary.missing,
        complete: summary.complete,
        ...(matchCount > 1
          ? {
              note: `${matchCount} engrams matched "${String(args.search)}"; this is the closest.`
                + (matchCount - 1 > alternatives.length
                  ? ` Showing ${alternatives.length} of the other ${matchCount - 1}.`
                  : ''),
              match_count: matchCount,
              other_matches: alternatives,
            }
          : {}),
      }
    },
  }),

  defineTool<ExtensionArgs>({
    name: 'plur_extension',
    folderGated: true,
    cursorCore: false,
    description: 'Ask an installed extension to do one of the operations it offers. Without arguments: which extensions run and what each offers. An extension can save drafts the owner reviews; it cannot delete, reword or move a memory.',
    annotations: { title: 'Extension', destructiveHint: false, idempotentHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'The extension' },
        operation: { type: 'string', description: 'One of its operations' },
        args: { type: 'object', description: 'Arguments for the operation' },
        session_id: { type: 'string', description: 'Session this belongs to (optional)' },
        hints: HINTS_INPUT,
      },
    },
    handler: async (args, plur) => {
      if (!args.name) return { extensions: await plur.describeExtensions() }
      if (!args.operation) throw new Error('Name an operation. Call plur_extension without arguments to list them.')
      const session_id = _resolveInjectionSession(args)
      const answer = await plur.callExtension(args.name, args.operation, args.args ?? {}, { ...(session_id ? { session_id } : {}), ...hintsOf(args) })
      return { extension: args.name, operation: args.operation, answer }
    },
  }),

  defineTool<ReceiptArgs>({
    name: 'plur_receipt',
    folderGated: true,
    cursorCore: true,
    description:
      'Use this to show the user what their memory retrieved for them over time — not plur_status (the store as it is now) or plur_doctor (diagnosing faults). Counted report of what your memory retrieved for you: engrams stored, how many were retrieved and how often, which are most relied on, and how much of the store is dormant. Local and read-only; every figure is directly counted, never estimated. IMPORTANT when relaying to the user: `activation_rate` is COVERAGE over the logging window (≈ how much of the store was surfaced), NOT a quality or effectiveness score — it is naturally low and FALLS as more engrams are added, so never present it as "memory is N% effective". A `summary` line is included; prefer relaying that. NOT plur_provenance: this counts usage across the whole store; plur_provenance says where a single memory came from.',
    annotations: { title: 'Memory receipt', readOnlyHint: true, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        days: { type: 'number', description: 'Restrict to the last N days (integer). Omit for all recorded history.' },
        session_id: { type: 'string', description: 'Count what extensions did (`extensions`) in this session. Default: the open session, when there is exactly one.' },
      },
    },
    handler: async (args, plur) => {
      const days = typeof args.days === 'number' && Number.isFinite(args.days) && args.days >= 1
        ? Math.floor(args.days)
        : undefined
      const session_id = _resolveInjectionSession(args)
      const receipt = await plur.receipt({ ...(days ? { days } : {}), ...(session_id ? { session_id } : {}) })
      const said = await plur.extensionReceiptSections(session_id ? { session_id } : {})
      return { summary: receiptSummary(receipt), ...receipt, ...(Object.keys(said).length ? { extension_notes: said } : {}) }
    },
  }),

  defineTool<HistoryArgs>({
    name: 'plur_history',
    folderGated: true,
    cursorCore: false,
    description: 'View the event-sourced history of an engram or all recent history — shows creation, updates, feedback, and evolution events',
    annotations: { title: 'History', readOnlyHint: true, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        engram_id: { type: 'string', description: 'Filter history for a specific engram ID. If omitted, returns recent history across all engrams.' },
        limit: { type: 'number', description: 'Max events to return (default 50)' },
      },
    },
    handler: async (args, plur) => {
      const engramId = args.engram_id
      const limit = args.limit ?? 50

      if (engramId) {
        const events = withoutForgottenText(plur.getEngramHistory(engramId), await plur.forgottenAmong([engramId]))
        return {
          engram_id: engramId,
          events: events.slice(-limit),
          total: events.length,
        }
      }

      refuseLocalFileInRemoteOnly(plur, 'Reading the history of this machine\'s store')
      const status = await plur.status()
      const months = listHistoryMonths(status.storage_root)
      const allEvents: HistoryEvent[] = []
      for (const month of months.reverse()) {
        const events = readHistory(status.storage_root, month)
        allEvents.push(...events)
        if (allEvents.length >= limit) break
      }
      const recent = allEvents.slice(-limit)
      return {
        events: withoutForgottenText(recent, await plur.forgottenAmong(recent.flatMap(e => [e.engram_id, ...historyQuotes(e)]))),
        total: allEvents.length,
      }
    },
  }),

  defineTool<ProfileArgs>({
    name: 'plur_profile',
    folderGated: true,
    cursorCore: false,
    description: 'Generate or retrieve a cognitive profile — a narrative summary synthesized from stored engrams. Cached for 24h.',
    annotations: { title: 'Cognitive profile', readOnlyHint: false, idempotentHint: true, openWorldHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        scope: { type: 'string', description: 'Filter engrams by scope' },
        ...llmEndpointProps({ baseUrl: 'OpenAI-compatible API base URL', model: 'Model name' }),
        force_regenerate: { type: 'boolean', description: 'Force regeneration (default false)' },
      },
    },
    handler: async (args, plur) => {
      refuseLocalFileInRemoteOnly(plur, 'The cognitive profile (kept in this machine\'s store)')
      const status = await plur.status()
      const storagePath = status.storage_root
      dropProfileOf(storagePath, await plur.forgottenAmong(loadProfileCache(storagePath)?.engram_ids ?? []))
      if (!args.force_regenerate) {
        const cached = getProfileForInjection(storagePath)
        if (cached) return { profile: cached, source: 'cache' }
      }
      if (!args.llm_base_url || !args.llm_api_key) {
        const cached = getProfileForInjection(storagePath)
        if (cached) return { profile: cached, source: 'stale_cache' }
        return { profile: null, error: 'No cached profile. Provide llm_base_url and llm_api_key.' }
      }
      const model = args.llm_model ?? selectModelForOperation('profile', status.config?.llm)
      const llm = makeAgentLlm(plur, args.llm_base_url, args.llm_api_key, model)
      const engrams = await plur.withoutWithheld(await plur.list({ scope: args.scope, include_replaced: false }))
      const profile = await generateProfile(engrams, llm, storagePath, status.config?.profile?.cache_ttl_hours ?? 24)
      return { profile, source: 'generated', engram_count: engrams.length, model }
    },
  }),
]

export function diagnosticsTools(): RegisteredToolDefinition[] {
  return DIAGNOSTICS_TOOLS
}
